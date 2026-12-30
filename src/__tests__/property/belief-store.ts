/**
 * Runs the random lives of the belief engine against a belief store, and reads back all that
 * the store holds in a form that does not depend on how it numbers things.
 *
 * A store is under test when its adapter has `runBeliefProgram`. The reference is the map of
 * the engine with the plainest possible host, which rules on a caller's retirement by its own
 * account of it, not by the program that adapters run. The stand-in is the in-memory adapter behind the
 * face of a database: asynchronous, with every request and reply copied on the way.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import pg from 'pg';
import { vi } from 'vitest';

import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { createPostgresAdapter } from '../../adapters/postgres/index.js';
import { runBeliefs } from '../../adapters/shared/beliefs.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type {
  Batch,
  BeliefNode,
  BeliefNotice,
  BeliefReceipt,
  BeliefRuling,
  BeliefSupport,
  Ref,
  StoreRequest,
} from '../../contracts/belief.js';
import { ProposalOnlyError, ResourceNotFoundError } from '../../contracts/errors.js';
import { normalizeScope, type MemoryScope } from '../../contracts/identity.js';
import type { Stance, Statement } from '../../contracts/statement.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type { MemoryEventRecord } from '../../contracts/temporal.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../../contracts/types.js';
import * as adopt from '../../core/belief/adopt.js';
import * as admit from '../../core/belief/admit.js';
import * as commit from '../../core/belief/commit.js';
import * as graph from '../../core/belief/graph.js';
import * as mapStore from '../../core/belief/map-store.js';
import { ask, run, type Program } from '../../core/belief/program.js';
import * as rule from '../../core/belief/rule.js';
import { openPostgres, plain, POSTGRES_ENABLED } from './backends.js';
import type { Plain } from './backends.js';
import { CONCLUDED, genLife, shrinkLife, World } from './belief-histories.js';
import type { Engine, Life, Step } from './belief-histories.js';
import { dropStretches } from './kit.js';
import type { MaybePromise, Rng } from './kit.js';

export const engine: Engine = { ...adopt, ...admit, ...commit, ...graph, ...mapStore, ...rule };

/**
 * Later than any clock that dates an event, so that the times of a life decide, and within
 * the 32 bits that 5.1.0 gave its dates on Postgres.
 */
const EPOCH = 2_000_000_000;

// ── Lives ───────────────────────────────────────────────────────────────────

/** A kept answer that showed some claims, or a fact that its caller takes back. */
type Extra =
  | { op: 'keep'; claims: number[]; label: boolean; closed: boolean; asks: number | null }
  | { op: 'retire'; claim: number; scope: number };
export type StoreStep = Step | Extra;
export type StoreLife = { turns: Life['turns']; steps: StoreStep[] };

function genExtra(rng: Rng, claims: number[]): Extra {
  if (rng.chance(0.4)) return { op: 'retire', claim: rng.pick(claims), scope: rng.chance(0.8) ? 0 : 1 };
  return {
    op: 'keep',
    claims: claims.filter(() => rng.chance(0.3)),
    label: rng.chance(0.85),
    closed: rng.chance(0.15),
    asks: rng.chance(0.5) ? rng.pick(claims) : null,
  };
}

export function genStoreLife(rng: Rng, longest = 30): StoreLife {
  const life = genLife(rng, longest);
  const steps: StoreStep[] = [...life.steps];
  const claims = life.steps.flatMap((step) => ('claim' in step ? [step.claim] : []));
  for (let left = rng.int(5); left > 0 && claims.length > 0; left -= 1) {
    steps.splice(rng.int(steps.length + 1), 0, genExtra(rng, claims));
  }
  return { turns: life.turns, steps };
}

export function* shrinkStoreLife(life: StoreLife): Iterable<StoreLife> {
  for (const steps of dropStretches(life.steps)) yield { ...life, steps };
  yield* shrinkLife(life as Life) as Iterable<StoreLife>;
}

// ── Stores ──────────────────────────────────────────────────────────────────

interface Kept {
  receipts: BeliefReceipt[];
  notices: BeliefNotice[];
}

/** A store under test, and what of it can only be seen beside the port. */
export interface Subject {
  run<T>(program: () => Program<T>, scope: MemoryScope): MaybePromise<T>;
  insert(row: NewKnowledgeMemory): MaybePromise<KnowledgeMemory>;
  fact(id: number): MaybePromise<KnowledgeMemory | null>;
  retire(id: number, at: number, reason: 'caller' | 'maintenance'): MaybePromise<void>;
  /** Null for a store that logs no events. */
  events(scope: MemoryScope): MaybePromise<MemoryEventRecord[] | null>;
  /** The receipts and notices, for which the port has no request. */
  kept(): MaybePromise<Kept>;
  /**
   * A print of everything the store holds, for a store where reading that is cheaper than a
   * dump. It reads by the way the dump reads, so equal prints mean equal dumps.
   */
  held?(): MaybePromise<string>;
  /** The connection of a store in a file, for a fault to be planted in. */
  db?: Database.Database;
  /** The same data, opened anew. */
  reopen(): MaybePromise<Subject>;
  close(): MaybePromise<void>;
}

export interface Driver {
  name: string;
  enabled: boolean;
  /** Histories compared by default. */
  runs: number;
  open(): MaybePromise<Subject>;
}

/** The maps that have taken a commit while a subject was running, to read what the port does not give. */
let watching: Set<mapStore.BeliefMap> | null = null;
const prototype = mapStore.BeliefMap.prototype as unknown as { commit(batch: Batch): unknown };
const committed = prototype.commit;
prototype.commit = function watched(this: mapStore.BeliefMap, batch) {
  watching?.add(this);
  return committed.call(this, batch);
};

function mapsKept(maps: Set<mapStore.BeliefMap>): Kept {
  return {
    receipts: [...maps].flatMap((map) => [...map.receipts.values()]),
    notices: [...maps].flatMap((map) => [...map.notices.values()]),
  };
}

function watched<T>(maps: Set<mapStore.BeliefMap>, body: () => T): T {
  watching = maps;
  try {
    return body();
  } finally {
    watching = null;
  }
}

/** Every event of a scope, whatever the page size. */
async function allEvents(store: StorageAdapter | AsyncStorageAdapter, scope: MemoryScope): Promise<MemoryEventRecord[]> {
  const events: MemoryEventRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listMemoryEvents(scope, { cursor, limit: 200 });
    events.push(...page.events);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return events;
}

/** The parts of a subject that any adapter gives. */
const adapterParts = (store: StorageAdapter | AsyncStorageAdapter) => ({
  insert: (row: NewKnowledgeMemory) => store.insertKnowledgeMemory(row),
  fact: (id: number) => store.getKnowledgeMemoryById(id),
  retire: (id: number, at: number, reason: 'caller' | 'maintenance') => store.retireKnowledgeMemory(id, at, { reason }),
  events: (scope: MemoryScope) => allEvents(store, scope),
});

function memorySubject(adapter: StorageAdapter = createInMemoryAdapter(), maps = new Set<mapStore.BeliefMap>()): Subject {
  return {
    ...adapterParts(adapter),
    run: (program, scope) => watched(maps, () => adapter.runBeliefProgram!(program, scope)),
    retire: (id, at, reason) => watched(maps, () => adapter.retireKnowledgeMemory(id, at, { reason })),
    kept: () => mapsKept(maps),
    reopen: () => memorySubject(adapter, maps),
    close: () => adapter.close(),
  };
}

/** Passes a program's requests and replies on as copies, as a wire to a database would. */
function* acrossAWire<T>(program: Program<T>): Program<T> {
  let step = program.next();
  while (!step.done) step = program.next(structuredClone(yield structuredClone(step.value)));
  return step.value;
}

function standInSubject(adapter: StorageAdapter = createInMemoryAdapter(), maps = new Set<mapStore.BeliefMap>()): Subject {
  const inner = memorySubject(adapter, maps);
  return {
    ...inner,
    run: async (program, scope) => inner.run(() => acrossAWire(program()), scope),
    insert: async (row) => inner.insert(row),
    fact: async (id) => inner.fact(id),
    retire: async (id, at, reason) => inner.retire(id, at, reason),
    reopen: () => standInSubject(adapter, maps),
  };
}

/**
 * What a caller's retirement has to write, worked out from the rows: the claim rejected and
 * each stretch of a turn or text it was said with withdrawn, not yet settled, in the scope of
 * the row. It speaks as a person, or as an operator where an operator had said the fact.
 */
function takenBack(map: mapStore.BeliefMap, row: KnowledgeMemory, now: number): BeliefRuling[] {
  const claim = [...map.nodes.values()].find((node) => node.kind === 'claim' && node.ref_kind === 'fact' && node.ref_id === row.id);
  if (!claim) return [];
  const words = [...map.supports.values()]
    .filter((support) => support.out_node === claim.node_id && support.role === 'for' && support.recipe === null)
    .flatMap((support) => support.inputs.map((id) => map.nodes.get(id)!))
    .filter((node) => node.kind === 'source');
  const voice = words.some((word) => word.voice === 'operator') ? 'operator' : 'person';
  const spoken = words.filter((word) => word.ref_kind !== 'fact');
  const stretches = new Map(spoken.map((node) => [`${node.ref_kind}:${node.ref_id}:${node.start_offset}:${node.end_offset}`, node]));
  const { node_id, ref_kind, ref_id, start_offset, end_offset, claim_key, slot_key, value_key } = claim;
  const about = [
    { act: 'reject' as const, node_id, ref_kind, ref_id, start_offset, end_offset, claim_key, slot_key, value_key },
    ...[...stretches.values()].map((word) => ({
      act: 'withdraw' as const,
      node_id: null,
      ref_kind: word.ref_kind,
      ref_id: word.ref_id,
      start_offset: word.start_offset < 0 ? null : word.start_offset,
      end_offset: word.start_offset < 0 ? null : word.end_offset,
      claim_key: null,
      slot_key: null,
      value_key: null,
    })),
  ];
  return about.map((ruling, i) => ({
    ...ruling,
    ruling_id: -1 - i,
    event_id: '0',
    home_scope: normalizeScope(row),
    reach: 'scope',
    ruled_at: now,
    by_principal: 'operator',
    by_voice: voice,
    reason: 'caller',
    refers_to: null,
    proposes: null,
    replacement: null,
    settled: false,
  }));
}

/** The engine's own map, with nothing around it but a list of facts. */
function referenceSubject(): Subject {
  const facts = new Map<number, KnowledgeMemory>();
  const maps = new Set<mapStore.BeliefMap>();
  let events = 0;
  const keep = (row: KnowledgeMemory) => (facts.set(row.id, row), row);
  const insert = (row: NewKnowledgeMemory) =>
    keep({ confirmation_count: 0, retired_at: null, ...row, id: facts.size + 1 } as KnowledgeMemory);
  const map = new mapStore.BeliefMap({
    record: () => ({ event: String((events += 1)), time: Math.floor(Date.now() / 1000) }),
    insertFact: insert,
    patchFact: (id, patch) => keep({ ...facts.get(id)!, ...patch }),
  });
  const apply = <T>(program: () => Program<T>): T =>
    watched(maps, () => run(program(), (request: StoreRequest) => structuredClone(map.answer(request))));
  const subject: Subject = {
    run: apply,
    insert,
    fact: (id) => facts.get(id) ?? null,
    retire(id, at, reason) {
      const row = facts.get(id);
      // The caller's word replaces the reason of maintenance, or none, and the date stays.
      const replaces = reason === 'caller' && (row?.retired_reason ?? 'maintenance') === 'maintenance';
      if (!row || (row.retired_at !== null && !replaces)) return;
      const retired = keep({ ...row, retired_at: row.retired_at ?? at, retired_reason: reason });
      const now = Math.max(Math.floor(Date.now() / 1000), map.head.last_recorded_at);
      const rulings = reason === 'caller' ? takenBack(map, retired, now) : [];
      if (rulings.length > 0) watched(maps, () => map.answer({ op: 'commit', batch: { rulings } }));
    },
    events: () => null,
    kept: () => mapsKept(maps),
    reopen: () => subject,
    close: () => undefined,
  };
  return subject;
}

/** An adapter of somebody else's, without a belief store: the in-memory one with that taken away. */
function fallbackSubject(): Subject {
  const adapter = Object.assign(wrapSyncAdapter(createInMemoryAdapter()), { runBeliefProgram: undefined });
  const subject: Subject = {
    ...adapterParts(adapter),
    run: (program, scope) => runBeliefs(adapter, program, scope),
    events: () => null,
    kept: () => ({ receipts: [], notices: [] }),
    reopen: () => subject,
    close: () => undefined,
  };
  return subject;
}

/** A new file of the store, migrated once. Every subject starts from a copy of it. */
let template: string | null = null;
let files = 0;

function sqliteTemplate(): string {
  if (template) return template;
  template = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'belief-store-')), 'new.db');
  createSQLiteAdapter(template).close();
  return template;
}

function newSQLiteSubject(): Subject {
  const file = path.join(path.dirname(sqliteTemplate()), `${(files += 1)}.db`);
  fs.copyFileSync(sqliteTemplate(), file);
  return sqliteSubject(file);
}

/** A new adapter on the file, and the connection that it gives to nobody. */
function openSQLite(file: string): { adapter: StorageAdapter; db: Database.Database } {
  const pragma = Database.prototype.pragma;
  let db!: Database.Database;
  Database.prototype.pragma = function (this: Database.Database, ...args) {
    db = this;
    return pragma.apply(this, args);
  };
  try {
    const adapter = createSQLiteAdapter(file);
    return { adapter, db };
  } finally {
    Database.prototype.pragma = pragma;
  }
}

function sqliteSubject(file: string): Subject {
  const { adapter, db } = openSQLite(file);
  // Read beside the port, by the table names of the plan, on the connection that writes, where
  // what was never committed shows too. Prepared past the statements that the adapter keeps.
  const prepare = (sql: string) => Database.prototype.prepare.call(db, sql) as Database.Statement;
  const receipts = prepare('SELECT *, CAST(event_id AS TEXT) AS event_id FROM belief_receipt');
  const notices = prepare('SELECT *, CAST(cause_event_id AS TEXT) AS cause_event_id FROM belief_notice');
  let tables: Database.Statement[] | undefined;
  const everyTable = () =>
    // The word index itself cannot be read back; the tables below it, which can, hold all of it.
    prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '*_words'`)
      .pluck()
      .all()
      .map((table) => prepare(`SELECT * FROM "${table}"`).raw());
  return {
    ...adapterParts(adapter),
    db,
    run: (program, scope) => adapter.runBeliefProgram!(program, scope),
    kept: () => ({ receipts: receipts.all() as BeliefReceipt[], notices: notices.all() as BeliefNotice[] }),
    held: () => JSON.stringify((tables ??= everyTable()).map((table) => table.all())),
    reopen() {
      adapter.close();
      return sqliteSubject(file);
    },
    close() {
      // The files go first: the log of a file that is gone is not copied back into it.
      for (const end of ['', '-wal', '-shm']) fs.rmSync(file + end, { force: true });
      adapter.close();
    },
  };
}

/** The numbers of a row as numbers: Postgres gives its big ones as text. */
function numbered<T extends object>(row: T): T {
  return Object.fromEntries(
    Object.entries(row).map(([key, held]) => [key, /(_id|_at)$/.test(key) && typeof held === 'string' && key !== 'event_id' && key !== 'cause_event_id' ? Number(held) : held]),
  ) as T;
}

let postgres: Awaited<ReturnType<typeof openPostgres>> | null = null;
/** Removes the files and the schema that the stores were kept in. */
export async function closeStores(): Promise<void> {
  if (template) fs.rmSync(path.dirname(template), { recursive: true, force: true });
  template = null;
  await postgres?.close();
  postgres = null;
}

async function postgresSubject(reopened = false): Promise<Subject> {
  postgres ??= await openPostgres();
  const adapter = (reopened ? createPostgresAdapter(postgres.pool) : await postgres.open()) as AsyncStorageAdapter;
  return {
    ...adapterParts(adapter),
    run: (program, scope) => adapter.runBeliefProgram!(program, scope),
    async kept() {
      // Once a vacuum has freed the rows of the last history, new ones may lie before older ones.
      const read = async (table: string, id: string) =>
        (await postgres!.pool.query(`SELECT * FROM ${table} ORDER BY ${id}`)).rows.map(numbered);
      const [receipts, notices] = await Promise.all([read('belief_receipt', 'receipt_id'), read('belief_notice', 'notice_id')]);
      return { receipts: receipts as BeliefReceipt[], notices: notices as BeliefNotice[] };
    },
    held: postgres.held,
    reopen: () => postgresSubject(true),
    close: () => undefined,
  };
}

const sqliteHasBeliefs = (): boolean => {
  const adapter = createSQLiteAdapter(':memory:');
  adapter.close();
  return typeof adapter.runBeliefProgram === 'function';
};

const postgresHasBeliefs = (): boolean =>
  typeof createPostgresAdapter(new pg.Pool({ max: 1 })).runBeliefProgram === 'function';

export const REFERENCE: Driver = { name: 'reference', enabled: true, runs: 0, open: referenceSubject };
export const MEMORY: Driver = { name: 'memory', enabled: true, runs: 2_000, open: () => memorySubject() };
export const FALLBACK: Driver = { name: 'fallback', enabled: true, runs: 300, open: fallbackSubject };
export const DRIVERS: readonly Driver[] = [
  MEMORY,
  { name: 'stand-in', enabled: true, runs: 300, open: () => standInSubject() },
  {
    name: 'sqlite',
    enabled: sqliteHasBeliefs(),
    runs: 300,
    open: newSQLiteSubject,
  },
  { name: 'postgres', enabled: POSTGRES_ENABLED && postgresHasBeliefs(), runs: 100, open: () => postgresSubject() },
];

// ── A world on a store ──────────────────────────────────────────────────────

/** Changes what a program asks of its store, to fail it or to plant a fault in the store. */
export type Tamper = <T>(program: Program<T>) => Program<T>;

export class Injected extends Error {}

/** Throws where the program would make its request number `at`, or ends it if it has fewer. */
export const failingAt = (at: number): Tamper =>
  function* failing<T>(program: Program<T>): Program<T> {
    let step = program.next();
    for (let asked = 0; ; asked += 1) {
      if (asked === at) throw new Injected();
      if (step.done) return step.value;
      step = program.next(yield step.value);
    }
  };

const altered = (change: (request: StoreRequest, reply: () => Program<unknown>) => Program<unknown>): Tamper =>
  function* tampered<T>(program: Program<T>): Program<T> {
    let step = program.next();
    while (!step.done) {
      const request = step.value;
      step = program.next((yield* change(request, () => ask(request as never) as Program<unknown>)) as never);
    }
    return step.value;
  };

const altersCommit = (change: (batch: Batch) => Batch): Tamper =>
  altered(function* (request, reply) {
    return request.op === 'commit' ? yield* ask({ op: 'commit', batch: change(request.batch) }) : yield* reply();
  });

export const FAULTS: Record<string, Tamper> = {
  'one support is skipped': altersCommit((batch) => ({ ...batch, supports: batch.supports?.slice(1) })),
  'the notices are dropped': altersCommit((batch) => ({ ...batch, notices: [] })),
};

/**
 * The planted fault of a store that commits without the lock on the head: each request has a
 * transaction of its own, so programs run into each other and a throw takes nothing back.
 */
function unlocked(subject: Subject): Subject {
  return {
    ...subject,
    async run<T>(program: () => Program<T>, scope: MemoryScope): Promise<T> {
      const steps = program();
      let step = steps.next();
      while (!step.done) {
        const request = step.value;
        await null;
        step = steps.next(await subject.run(() => ask(request as never) as Program<never>, scope));
      }
      return step.value;
    },
  };
}

export const withFault = (driver: Driver): Driver => planted(driver, unlocked);

/** A program that throws leaves its transaction open, with what it had written. */
export const leftOpen: Plant = (subject) => {
  const db = subject.db!;
  const apart = unlocked(subject);
  return {
    ...subject,
    async run(program, scope) {
      const mine = !db.inTransaction;
      if (mine) db.exec('BEGIN IMMEDIATE');
      const result = await apart.run(program, scope);
      if (mine) db.exec('COMMIT');
      return result;
    },
  };
};

/** A fault of a store, as whoever reads the store would meet it. */
export type Plant = (subject: Subject) => Subject;

export const planted = (driver: Driver, plant: Plant): Driver => ({
  ...driver,
  open: async () => plant(await driver.open()),
});

const lacksRulings = (hidden: (ruling: BeliefRuling) => boolean): Plant => {
  const without = altered(function* (request, reply) {
    const found = yield* reply();
    return request.op === 'rulings' ? (found as BeliefRuling[]).filter((ruling) => !hidden(ruling)) : found;
  });
  return (subject) => ({ ...subject, run: (program, scope) => subject.run(() => without(program()), scope) });
};

const logs = (change: (events: MemoryEventRecord[]) => MemoryEventRecord[]): Plant => (subject) => ({
  ...subject,
  async events(scope) {
    const found = await subject.events(scope);
    return found && change(found);
  },
});

/** Faults of a caller's retirement, which the comparison with the reference has to find. */
export const RULING_FAULTS: Record<string, Plant> = {
  "a caller's retirement writes no ruling": lacksRulings((ruling) => ruling.reason === 'caller'),
  "a caller's retirement withdraws no words": lacksRulings((ruling) => ruling.reason === 'caller' && ruling.act === 'withdraw'),
};

/** Faults of the log, which the law of events has to find. */
export const EVENT_FAULTS: Record<string, Plant> = {
  'a belief event lists no standing': logs((events) =>
    events.map((event) => (event.entity_kind === 'belief' ? { ...event, payload: { ...event.payload, standings: [] } } : event)),
  ),
  'a patched fact logs nothing': logs((events) => events.filter((event) => event.event_type !== 'knowledge.updated')),
};

/** What one life gathered, with the ids of the store. */
interface Rows {
  nodes: BeliefNode[];
  supports: BeliefSupport[];
  rulings: BeliefRuling[];
  facts: KnowledgeMemory[];
}

/** The steps that name a claim or a ruling, so what the store holds has to be read first. */
const NAMES_A_ROW = new Set<StoreStep['op']>(['putAway', 'retire', 'keep', 'derive', 'line', 'rule', 'undo', 'approve']);

/** The world of the engine's histories, on a store. */
export class StoreWorld extends World {
  /** Applied to the programs of the next steps. */
  tamper: Tamper | null = null;
  /** Null once a step has been taken, until the store is read again. */
  private seen: BeliefNode[] | null = [];
  private known: BeliefRuling[] | null = [];
  /** The rows that the step to be taken adopts. */
  private old: KnowledgeMemory[] | null = null;
  private pending: Promise<unknown>[] = [];
  private answers = 0;

  constructor(readonly subject: Subject, readonly life: StoreLife) {
    super(engine, life.turns);
    this.now = EPOCH;
    // All that the engine's world reads from its own map in the course of a step.
    Object.assign(this, { map: { nodes: new Map(), rulings: { get: (id: number) => this.known!.find((ruling) => ruling.ruling_id === id) } } });
  }

  private clock(): void {
    vi.setSystemTime(this.now * 1000);
  }

  private later<T>(done: MaybePromise<T>): T {
    if (done instanceof Promise) this.pending.push(done);
    return done as T;
  }

  override run<T>(program: Program<T>): T {
    this.clock();
    return this.later(this.subject.run(() => (this.tamper ? this.tamper(program) : program), this.row(0)));
  }

  override statement(turn: number, piece: number, stance?: Stance): Statement {
    const said = super.statement(turn, piece, stance);
    return { ...said, saidAt: EPOCH + this.life.turns[turn].at };
  }

  override nodes(): BeliefNode[] {
    return this.seen!;
  }

  override putAway(claim: number, scope = 0): void {
    const ref = this.ref(claim, scope);
    if (!ref) return;
    this.clock();
    this.later(this.subject.retire(ref.id, this.now, 'maintenance'));
  }

  override adopt(rows: Parameters<World['adopt']>[0]): KnowledgeMemory[] {
    const old = this.old!;
    // This version inserted them, so they are their host's words and conclusions.
    const legacy = old.map((row, i) => ({ row, saidAt: row.created_at, ...(rows[i].premise && i > 0 && { premises: [old[i - 1].id] }) }));
    this.run(engine.adopt(this.row(0), legacy, this.now));
    return old;
  }

  /** Puts in place what a step finds there, which is no part of its programs. True if it did. */
  async prepare(step: StoreStep): Promise<boolean> {
    if (step.op !== 'adopt' || this.old) return false;
    this.clock();
    this.old = [];
    for (const [i, { claim, state, retired, premise }] of step.rows.entries()) {
      // Said by the row itself, since a store may adopt it before the program does.
      const from = premise && i > 0 ? { ...CONCLUDED, source_turn_ids: [this.old[i - 1].id] } : {};
      const row = { ...this.row(claim), tags: [], ...from, knowledge_state: state, created_at: this.now - step.rows.length + i, retired_at: retired ? this.now : null, evidence_count: 9 };
      this.old.push(await this.subject.insert(row));
    }
    return true;
  }

  private retire(claim: number, scope: number): void {
    const ref = this.ref(claim, scope);
    if (!ref) return;
    this.clock();
    this.later(this.subject.retire(ref.id, this.now, 'caller'));
  }

  /** Records an answer that showed the current rows of some claims, as a receipt of it. */
  private showAnswer({ claims, label, closed, asks }: Extract<Extra, { op: 'keep' }>): void {
    const refs = claims.flatMap((claim) => this.ref(claim) ?? []);
    // A turn of its own, apart from those that statements come from.
    const turn = 1_000 + (this.answers += 1);
    const question = asks === null ? 'something else?' : `what of ${this.row(asks).fact}?`;
    this.run(keepReceipt(this.row(0), refs, { turn, question, label: label ? `answer ${turn}` : null, closed: closed ? this.now : null, now: this.now }));
  }

  private dispatch(step: StoreStep): void {
    if (step.op === 'retire') this.retire(step.claim, step.scope);
    else if (step.op === 'keep') this.showAnswer(step);
    else if (step.op === 'undo' || step.op === 'approve') {
      // These name the n-th ruling, whatever id the store gave it.
      const ruling = this.known![step.ruling]?.ruling_id;
      if (ruling !== undefined) super.take({ ...step, ruling: ruling - 1 });
    } else super.take(step);
  }

  /** Takes one step. A refused step changes nothing. */
  async step(step: StoreStep): Promise<void> {
    if (NAMES_A_ROW.has(step.op)) await this.refresh();
    await this.prepare(step);
    this.pending = [];
    try {
      this.dispatch(step);
      await this.done();
    } catch (error) {
      if (!(error instanceof ResourceNotFoundError || error instanceof ProposalOnlyError)) throw error;
    }
    this.old = null;
    this.forget();
  }

  /** Takes steps that do not wait for each other, as separate callers would. */
  async atOnce(steps: Step[]): Promise<void> {
    await this.refresh();
    this.pending = [];
    try {
      for (const step of steps) this.dispatch(step);
    } finally {
      // A step that cannot be taken throws while the programs of the others still run.
      await Promise.allSettled(this.pending);
    }
    await this.done();
    this.forget();
  }

  private async done(): Promise<void> {
    const failed = (await Promise.allSettled(this.pending)).find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async refresh(): Promise<void> {
    if (!this.seen) this.learn(await this.read(graphRows));
  }

  /** Reads the store again, for a test that looks at it between the steps or changed it past them. */
  async look(): Promise<void> {
    this.forget();
    await this.refresh();
  }

  private learn({ nodes, rulings }: Pick<Rows, 'nodes' | 'rulings'>): void {
    this.seen = nodes;
    this.known = rulings;
  }

  private forget(): void {
    this.seen = this.known = null;
  }

  /** Reading programs change nothing and are never tampered with. */
  private read<T>(program: () => Program<T>): MaybePromise<T> {
    this.clock();
    return this.subject.run(program, this.row(0));
  }

  async rows(): Promise<Rows> {
    const { nodes, supports, rulings } = await this.read(function* all() {
      const graph = yield* graphRows();
      return { ...graph, supports: yield* ask({ op: 'supports', out: graph.nodes.map((node) => node.node_id) }) };
    });
    this.learn({ nodes, rulings });
    const claims = nodes.filter((node) => node.kind === 'claim');
    const facts = await Promise.all(claims.map((node) => this.subject.fact(node.ref_id)));
    return { nodes, supports, rulings, facts: facts.filter((fact) => fact !== null) };
  }

  /** Recomputes what waits for the next commit, as any later write would. */
  async settle(): Promise<void> {
    const { now } = this;
    const scope = this.row(0);
    this.clock();
    await this.subject.run(function* nothing() {
      yield* engine.commit(yield* engine.open(scope, now));
    }, scope);
    this.forget();
  }

  /** Nodes whose cached standing is not what the sources give. */
  async wrong(): Promise<string[]> {
    const differing = await this.read(() => new engine.Graph().rebuild(100));
    return differing.map(({ node, standing }) => `${node.kind} ${node.claim_key}: ${node.standing}, rebuilt ${standing.standing}`);
  }

  /** The events of all scopes in their order, or null for a store that logs none. */
  async written(): Promise<MemoryEventRecord[] | null> {
    const scopes = [0, 1, 2].map((scope) => this.row(0, scope));
    const found = await Promise.all(scopes.map((scope) => this.subject.events(scope)));
    if (found.includes(null)) return null;
    return (found as MemoryEventRecord[][]).flat().sort((a, b) => Number(BigInt(a.event_id) - BigInt(b.event_id)));
  }

  async dump(): Promise<Dump> {
    return canonical(await this.rows(), await this.subject.kept(), await this.written());
  }
}

/** The nodes, a page at a time, and every ruling. */
function* graphRows(): Program<Pick<Rows, 'nodes' | 'rulings'>> {
  const nodes: BeliefNode[] = [];
  for (let after = 0; ; ) {
    const next = yield* ask({ op: 'page', after, limit: 25 });
    nodes.push(...next);
    if (next.length < 25) break;
    after = next.at(-1)!.node_id;
  }
  const { last_ruling_id: last } = yield* ask({ op: 'head' });
  return { nodes, rulings: yield* ask({ op: 'rulings', keys: Array.from({ length: last }, (_, i) => `ruling:${i + 1}`) }) };
}

function* keepReceipt(
  scope: MemoryScope,
  claims: Ref[],
  given: { turn: number; question: string; label: string | null; closed: number | null; now: number },
): Program<void> {
  const draft = yield* engine.open(scope, given.now);
  const shown: number[] = [];
  for (const ref of claims) {
    const claim = (yield* engine.nodesAt(draft.graph, ref)).find((node) => node.kind === 'claim');
    if (claim) shown.push(claim.node_id);
  }
  if (shown.length > 0) {
    const turn = engine.addNode(draft, { ...engine.NO_KEYS, ...engine.NO_SOURCE, kind: 'part', ref_kind: 'turn', ref_id: given.turn, start_offset: -1, end_offset: -1, visibility_class: 'private' });
    yield* engine.link(draft, turn, 'shown', shown);
  }
  const { nodes, supports } = draft.graph.change;
  yield* ask({
    op: 'commit',
    batch: {
      nodes: nodes.map(({ event_id: _, ...node }) => node),
      supports: supports.map(({ event_id: _, ...support }) => support),
      receipts: [{
        receipt_id: draft.nextId--,
        home_scope: draft.scope,
        turn_id: shown.length > 0 ? given.turn : null,
        label: given.label,
        question: given.question,
        asked_at: draft.now,
        policy_hash: 'policy',
        digest: 'digest',
        context: { cut: '0', shown: claims },
        due_at: null,
        outcome: null,
        seen_digest: null,
        closed_at: given.closed,
      }],
    },
  });
}

// ── Reading a store ─────────────────────────────────────────────────────────

export interface Dump {
  nodes: Plain;
  supports: Plain;
  rulings: Plain;
  facts: Plain;
  receipts: Plain;
  notices: Plain;
  events: Plain | null;
}

/** Each id by its place among those of its kind, so that stores may count as they like. */
function places(ids: Iterable<number | string | null>): (id: number | string | null) => number | null {
  const sorted = [...new Set([...ids].filter((id) => id !== null).map(Number))].sort((a, b) => a - b);
  const place = new Map(sorted.map((id, i) => [id, i + 1]));
  return (id) => (id === null ? null : (place.get(Number(id)) ?? -1));
}

const FACT_FIELDS = [
  'fact', 'knowledge_state', 'retired_at', 'retired_reason', 'disputed_at', 'dispute_reason', 'superseded_at', 'evidence_count',
  'confirmation_count', 'visibility_class', 'slot_key', 'normalized_fact', 'system_id', 'workspace_id',
] as const;

/** What of a fact every store has to hold alike, ids aside. */
export const shownOf = (row: KnowledgeMemory): Record<string, unknown> =>
  Object.fromEntries(FACT_FIELDS.map((key) => [key, row[key] ?? (key === 'visibility_class' ? 'private' : null)]));

function canonical({ nodes, supports, rulings, facts }: Rows, { receipts, notices }: Kept, events: MemoryEventRecord[] | null): Dump {
  const node = places(nodes.map((row) => row.node_id));
  const support = places(supports.map((row) => row.support_id));
  const ruling = places(rulings.map((row) => row.ruling_id));
  const receipt = places(receipts.map((row) => row.receipt_id));
  const notice = places(notices.map((row) => row.notice_id));
  const fact = places(facts.map((row) => row.id));
  const event = places(
    [...nodes, ...supports, ...rulings, ...receipts].map((row) => row.event_id).concat(notices.map((row) => row.cause_event_id)),
  );
  const ref = (kind: string | null, id: number | null) => (kind === 'fact' ? fact(id) : id);
  const factOf = (row: KnowledgeMemory) => ({
    id: fact(row.id),
    superseded_by_id: fact(row.superseded_by_id ?? null),
    ...shownOf(row),
  });
  const byId = <T>(rows: T[], id: (row: T) => number): T[] => [...rows].sort((a, b) => id(a) - id(b));
  return {
    nodes: plain(byId(nodes, (row) => row.node_id).map((row) => ({
      ...row, node_id: node(row.node_id), ref_id: ref(row.ref_kind, row.ref_id), witness: support(row.witness), event_id: event(row.event_id),
    }))),
    supports: plain(byId(supports, (row) => row.support_id).map((row) => ({
      ...row, support_id: support(row.support_id), out_node: node(row.out_node), event_id: event(row.event_id), inputs: row.inputs.map((id) => node(id)!).sort(),
    }))),
    rulings: plain(byId(rulings, (row) => row.ruling_id).map((row) => ({
      ...row, ruling_id: ruling(row.ruling_id), node_id: node(row.node_id), ref_id: ref(row.ref_kind, row.ref_id),
      replacement: node(row.replacement), refers_to: ruling(row.refers_to), event_id: event(row.event_id), settled: Boolean(row.settled),
    }))),
    facts: plain(byId(facts, (row) => row.id).map(factOf)),
    receipts: plain(byId(receipts, (row) => Number(row.receipt_id)).map((row) => ({
      receipt_id: receipt(row.receipt_id), turn_id: row.turn_id, label: row.label, question: row.question, closed_at: row.closed_at, event_id: event(row.event_id),
    }))),
    notices: plain(byId(notices, (row) => Number(row.notice_id)).map((row) => ({
      notice_id: notice(row.notice_id), receipt_id: receipt(row.receipt_id), cause_event_id: event(row.cause_event_id), state: row.state,
    }))),
    events: events && plain(events.map(({ entity_kind, event_type, entity_id, payload, system_id, workspace_id }) => {
      const where = { entity_kind, event_type, system_id, workspace_id };
      if (entity_kind === 'knowledge_memory') return { ...where, about: fact(entity_id), after: factOf(payload.after as KnowledgeMemory) };
      if (entity_kind !== 'belief') return where;
      const { rulings: ruled, standings } = payload as { rulings: number[]; standings: Array<{ node_id: number; witness: number | null }> };
      return { ...where, rulings: ruled.map(ruling), standings: standings.map((held) => ({ ...held, node_id: node(held.node_id), witness: support(held.witness) })) };
    })),
  };
}

/** Runs a life on a fresh store of the driver, with the clock of the life. */
export async function live<T>(driver: Driver, life: StoreLife, body: (world: StoreWorld) => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const subject = await driver.open();
  const world = new StoreWorld(subject, life);
  try {
    return await body(world);
  } finally {
    await world.subject.close();
    vi.useRealTimers();
  }
}

/** A life without what needs one program to have committed before the next starts. */
export const oneAtATime = (life: StoreLife): StoreLife => ({
  ...life,
  steps: life.steps.map((step) => (step.op === 'derive' ? { ...step, back: false } : step)),
});
