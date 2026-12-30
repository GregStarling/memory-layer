/** Beliefs on a store that has no place for them. */
import type { Batch, BeliefProgram, StoreReplies } from '../../contracts/belief.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { MemoryScope } from '../../contracts/identity.js';
import { SchemaUpgradeRequiredError } from '../../contracts/errors.js';
import { getNativeSyncAdapter, inTransaction, later, now } from '../../contracts/native-sync.js';
import type { Calls } from '../../contracts/native-sync.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { BeliefMap } from '../../core/belief/map-store.js';
import { nowSeconds } from '../../core/validation.js';
import { own } from '../memory/tables.js';

type Store = StorageAdapter | AsyncStorageAdapter;

/** The belief rows of one tenant, and the facts that its running program has read or written. */
function createTenant() {
  const undo: Array<() => void> = [];
  const inserted: KnowledgeMemory[] = [];
  const rows = new Map<number, KnowledgeMemory>();
  /** Where facts went whose row was hidden and could not be shown again. */
  const moved = new Map<number, number>();
  const current = (id: number): number => (moved.has(id) ? current(moved.get(id)!) : id);
  const map: BeliefMap = new BeliefMap({
    // Not logged: the rows that the event would tell of are gone with the process.
    record: () => ({
      event: String(BigInt(map.head.last_event_id) + 1n),
      time: Math.max(nowSeconds(), map.head.last_recorded_at),
    }),
    // The facts are written through the adapter before the map is given the commit.
    insertFact: () => inserted.shift()!,
    patchFact: (id) => rows.get(current(id))!,
    current,
    note: (takeBack) => undo.push(takeBack),
    keep: own,
  });
  return { map, undo, inserted, rows, moved, current };
}
type Tenant = ReturnType<typeof createTenant>;
type FactPatch = NonNullable<Batch['patches']>[number]['patch'];

/** Whether the patch shows a row again that was hidden, for which the public methods have no way. */
function showsAgain(row: KnowledgeMemory, patch: FactPatch): boolean {
  const { retired_at: retiredAt, superseded_by_id: by } = { ...row, ...patch };
  const isHidden = row.retired_at !== null || row.superseded_by_id !== null;
  return isHidden && retiredAt === null && by === null && Object.keys(patch).length > 0;
}

/** Makes another row for a fact, and has the hidden one point to it. */
function* insertAgain(
  db: Store,
  tenant: Tenant,
  row: KnowledgeMemory,
  patch: FactPatch,
): Calls<number> {
  const {
    id,
    superseded_by_id: _by,
    access_count: _reads,
    last_accessed_at: _read,
    created_at: _made,
    ...held
  } = row;
  const { superseded_by_id: _none, ...state } = patch;
  const fact = (yield db.insertKnowledgeMemory({ ...held, ...state })) as KnowledgeMemory;
  yield db.supersedeKnowledgeMemory(id, fact.id);
  tenant.rows.set(fact.id, fact);
  tenant.moved.set(id, fact.id);
  tenant.undo.push(() => tenant.moved.delete(id));
  tenant.map.moveFact(id, fact.id);
  return fact.id;
}

/**
 * Writes the facts of a commit through the public methods, which keep less than a belief store.
 * Gives the new ids of facts that got another row.
 */
function* writeFacts(
  db: Store,
  tenant: Tenant,
  { facts = [], patches = [] }: Batch,
): Calls<Map<number, number>> {
  const moved = new Map<number, number>();
  for (const { id, patch } of patches) {
    const row = (yield db.getKnowledgeMemoryById(id)) as KnowledgeMemory;
    if (showsAgain(row, patch)) moved.set(id, yield* insertAgain(db, tenant, row, patch));
  }
  const ids = new Map(moved);
  const stored = (id: number): number => ids.get(id) ?? id;
  const replaced: NonNullable<Batch['patches']> = [];
  for (const { id, row } of facts) {
    const { superseded_by_id: by, ...input } = row;
    const fact = (yield db.insertKnowledgeMemory(input)) as KnowledgeMemory;
    ids.set(id, fact.id);
    tenant.inserted.push(fact);
    tenant.rows.set(fact.id, fact);
    if (by) replaced.push({ id, patch: { superseded_by_id: by } });
  }
  for (const { id, patch } of [...replaced, ...patches]) {
    if (moved.has(id)) continue;
    const target = stored(id);
    const { superseded_by_id: by, retired_at: retiredAt, ...rest } = patch;
    yield db.updateKnowledgeMemory(target, rest as Parameters<Store['updateKnowledgeMemory']>[1]);
    if (by) yield db.supersedeKnowledgeMemory(target, stored(by));
    // Nobody took the fact back, so this is no caller's retirement.
    if (retiredAt) yield db.retireKnowledgeMemory(target, retiredAt, { reason: 'maintenance' });
    tenant.rows.set(target, (yield db.getKnowledgeMemoryById(target)) as KnowledgeMemory);
  }
  return moved;
}

function* answerAll<T>(db: Store, tenant: Tenant, program: BeliefProgram<T>): Calls<T> {
  const steps = program();
  let step = steps.next();
  while (!step.done) {
    const request = step.value;
    if (request.op === 'facts') {
      for (const id of request.ids.map(tenant.current)) {
        tenant.rows.set(id, (yield db.getKnowledgeMemoryById(id)) as KnowledgeMemory);
      }
    }
    const moved =
      request.op === 'commit' ? yield* writeFacts(db, tenant, request.batch) : undefined;
    const reply = tenant.map.answer(request);
    step = steps.next(moved ? { ...(reply as StoreReplies['commit']), moved } : reply);
  }
  return step.value;
}

type Run = <T>(program: BeliefProgram<T>, scope: MemoryScope) => T;
type RunLater = <T>(program: BeliefProgram<T>, scope: MemoryScope, undoable: boolean) => Promise<T>;

function createProcessStore(adapter: Store, native: StorageAdapter | null, why: string) {
  console.warn(`memory-layer: ${why}. Beliefs are held in this process and are lost when it ends.`);
  const tenants = new Map<string, Tenant>();
  let queue: Promise<unknown> = Promise.resolve();

  function tenantOf({ tenant_id: id }: MemoryScope): Tenant {
    const tenant = tenants.get(id) ?? createTenant();
    tenants.set(id, tenant);
    return tenant;
  }
  function takeBack({ undo }: Tenant): void {
    while (undo.length > 0) undo.pop()!();
  }
  function forget({ undo, inserted, rows }: Tenant): void {
    undo.length = inserted.length = 0;
    rows.clear();
  }

  const runNow: Run = (program, scope) => {
    const tenant = tenantOf(scope);
    try {
      return native!.transaction(() => now(answerAll(native!, tenant, program)));
    } catch (error) {
      takeBack(tenant);
      throw error;
    } finally {
      forget(tenant);
    }
  };

  async function transact<T>(
    program: BeliefProgram<T>,
    scope: MemoryScope,
    undoable: boolean,
  ): Promise<T> {
    if (native) return runNow(program, scope);
    const store = adapter as AsyncStorageAdapter;
    const tenant = tenantOf(scope);
    try {
      const body = async () => later(answerAll(store, tenant, program));
      return undoable ? await store.transaction(body) : await inTransaction(store, body);
    } catch (error) {
      takeBack(tenant);
      throw error;
    } finally {
      forget(tenant);
    }
  }

  // One program at a time, as the head lock of a belief store would have it.
  const runLater: RunLater = (program, scope, undoable) => {
    const result = queue.then(() => transact(program, scope, undoable));
    queue = result.catch(() => undefined);
    return result;
  };
  return { runNow, runLater };
}

/** By the adapter behind the wrapper, as every manager wraps it anew. */
const processStores = new WeakMap<Store, ReturnType<typeof createProcessStore>>();
const notUpgraded = new WeakMap<Store, string>();

function processStoreOf(adapter: Store, native: StorageAdapter | null) {
  const own = native ?? adapter;
  const why = notUpgraded.get(own) ?? 'this storage adapter has no runBeliefProgram';
  const store = processStores.get(own) ?? createProcessStore(adapter, native, why);
  processStores.set(own, store);
  return store;
}

/**
 * Runs a program on the adapter's belief store. An adapter without one gets a store that
 * lasts as long as the process, and one warning: it keeps working, without durable lineage.
 * An `undoable` program is refused before it starts where a throw could not take back its writes.
 */
export function runBeliefs<T>(
  adapter: AsyncStorageAdapter,
  program: BeliefProgram<T>,
  scope: MemoryScope,
  undoable = false,
): Promise<T> {
  if (adapter.runBeliefProgram) return adapter.runBeliefProgram(program, scope);
  const { runLater } = processStoreOf(adapter, getNativeSyncAdapter(adapter));
  return runLater(program, scope, undoable);
}

/** A synchronous adapter that runs programs, if need be on the store of this process. */
export function withBeliefs(adapter: StorageAdapter): StorageAdapter {
  if (adapter.runBeliefProgram) return adapter;
  const { runNow } = processStoreOf(adapter, adapter);
  return Object.create(adapter, { runBeliefProgram: { value: runNow } }) as StorageAdapter;
}

const withoutBeliefs = new WeakMap<AsyncStorageAdapter, AsyncStorageAdapter>();

/**
 * Does what every release could do. A database whose upgrade is still to come refuses programs
 * before they write anything: then the work is done as on an adapter without a belief store.
 */
export async function evenBeforeUpgrade<T>(
  adapter: AsyncStorageAdapter,
  work: (adapter: AsyncStorageAdapter) => Promise<T>,
): Promise<T> {
  try {
    return await work(adapter);
  } catch (error) {
    if (!(error instanceof SchemaUpgradeRequiredError)) throw error;
    const plain = withoutBeliefs.get(adapter) ?? { ...adapter, runBeliefProgram: undefined };
    withoutBeliefs.set(adapter, plain);
    notUpgraded.set(plain, error.message);
    return work(plain);
  }
}
