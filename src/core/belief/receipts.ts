import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type {
  BeliefHead,
  BeliefReceipt,
  ContextReceipt,
  KeptAnswer,
} from '../../contracts/belief.js';
import {
  ConflictError,
  SchemaUpgradeRequiredError,
  ValidationError,
} from '../../contracts/errors.js';
import { matchesScope, normalizeScope, type MemoryScope } from '../../contracts/identity.js';
import { atomically, attempt, call, type Calls } from '../../contracts/native-sync.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { normalizeTemporalId, type TemporalId } from '../../contracts/temporal.js';
import type { NewTurn, Turn } from '../../contracts/types.js';
import { addNode, link, NO_KEYS, NO_SOURCE, open, placeAt } from './commit.js';
import { ask, type Program } from './program.js';

type Store = StorageAdapter | AsyncStorageAdapter;
/** Told why an answer is stored without its receipt. */
type OnLost = (error: unknown) => void;

/** Whether both are of the same context, however often one was copied. */
export const isSame = (a: ContextReceipt, b: ContextReceipt): boolean =>
  a.digest === b.digest &&
  a.cut === b.cut &&
  a.askedAt === b.askedAt &&
  a.question === b.question;

function toReceipt(row: BeliefReceipt): ContextReceipt {
  const {
    receipt_id: id,
    question,
    asked_at: askedAt,
    policy_hash: policyHash,
    digest,
  } = row;
  const label = row.label ?? undefined;
  return {
    id,
    question,
    askedAt,
    policyHash,
    digest,
    ...row.context,
    ...(label && { label }),
  };
}

interface Occasion {
  turn?: number | null;
  outcome?: string | null;
  /** Of an answer that is kept, with what it was, what was seen and when to ask again. */
  label?: string | null;
  answer?: KeptAnswer;
  seen?: string | null;
  dueAt?: number | null;
}

/**
 * Keeps a receipt with the turn that answered it, with how the decision made of it turned out, or
 * with the answer that is to be kept.
 * A fact without a node is not given one here, where nothing is known of its origin. It is named
 * by the receipt, but no link leads to it.
 */
function* keepReceipt(
  home: MemoryScope,
  receipt: ContextReceipt,
  {
    turn = null,
    outcome = null,
    label = null,
    answer,
    seen = null,
    dueAt = null,
  }: Occasion,
): Program<ContextReceipt> {
  const facts = receipt.shown.flatMap(({ kind, id }) => (kind === 'fact' ? id : []));
  const draft = yield* open(home);
  const { graph, scope } = draft;
  const known = yield* graph.find(
    'ref',
    facts.map((id) => `fact:${id}`),
  );
  const claims = known.flatMap((node) => (node.kind === 'claim' ? node.node_id : []));
  if (turn !== null && claims.length > 0) {
    const answer = addNode(draft, {
      ...NO_KEYS,
      ...NO_SOURCE,
      kind: 'part',
      ...placeAt({ kind: 'turn', id: turn }),
      visibility_class: 'private',
    });
    yield* link(draft, answer, 'shown', claims);
  }
  const used = outcome === null ? [] : yield* ask({ op: 'facts', ids: facts });
  const { cut, shown, sessionId, options, found } = receipt;
  const id = draft.nextId--;
  const { ids } = yield* ask({
    op: 'commit',
    batch: {
      nodes: graph.change.nodes,
      supports: graph.change.supports,
      receipts: [
        {
          receipt_id: id,
          home_scope: scope,
          turn_id: turn,
          label: label ?? receipt.label ?? null,
          question: receipt.question,
          asked_at: receipt.askedAt,
          policy_hash: receipt.policyHash,
          digest: receipt.digest,
          context: { cut, shown, sessionId, options, found, ...answer },
          seen_digest: seen,
          due_at: dueAt,
          outcome,
          closed_at: null,
        },
      ],
      patches: used
        .filter((fact) => matchesScope(fact, scope))
        .map((fact) => ({
          id: fact.id,
          patch: {
            access_count: fact.access_count + 1,
            last_accessed_at: draft.now,
            successful_use_count:
              fact.successful_use_count + (outcome === 'good' ? 1 : 0),
          },
        })),
    },
  });
  return { ...receipt, id: ids.get(id)! };
}

const takeOver = async (
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
): Promise<void> => adapter.runBeliefProgram?.(function* () {}, scope);

/** Whether facts that an older version left still wait for their nodes. */
async function isWaiting(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
): Promise<boolean> {
  const head = (await adapter.readBeliefs?.({ op: 'head' }, scope)) as
    BeliefHead | undefined;
  return /^(facts|again) /.test(head?.upgrade_cursor ?? '');
}

/** Takes over all that an older version left, ahead of the first program that needs it. */
export async function finishTakeover(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
): Promise<void> {
  try {
    if (await isWaiting(adapter, scope)) await takeOver(adapter, scope);
  } catch (error) {
    if (!(error instanceof SchemaUpgradeRequiredError)) throw error;
  }
}

/**
 * Whether the store has a place for receipts. It first takes over new facts, in transactions of its
 * own. For the many of an older version, which can take half a minute, no answer waits.
 */
async function canKeep(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  onLost: OnLost,
): Promise<boolean> {
  if (!adapter.runBeliefProgram) return false;
  try {
    const isReady = !(await isWaiting(adapter, scope));
    if (isReady) await takeOver(adapter, scope);
    else onLost('the facts of an older version are not taken over yet');
    return isReady;
  } catch (error) {
    if (!(error instanceof SchemaUpgradeRequiredError)) onLost(error);
    return false;
  }
}

/** Counts the use of the facts of the scope itself. Those of others are not ours to change. */
function* countUse(
  store: Store,
  scope: MemoryScope,
  { shown }: ContextReceipt,
): Calls<void> {
  const own: number[] = [];
  for (const { kind, id } of shown) {
    const fact = kind === 'fact' ? yield* call(store.getKnowledgeMemoryById(id)) : null;
    if (fact && matchesScope(fact, scope)) own.push(id);
  }
  if (own.length > 0) yield* call(store.touchKnowledgeMemories(own));
}

/** Stores turns that belong together, and with the last one, an answer, what that was built from. */
export async function storeTurns(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  turns: NewTurn[],
  receipt: ContextReceipt | null,
  onLost: OnLost,
): Promise<Turn[]> {
  const isKept = receipt !== null && (await canKeep(adapter, scope, onLost));
  return atomically(adapter, function* (store) {
    const stored: Turn[] = [];
    for (const turn of turns) stored.push(yield* call(store.insertTurn(turn)));
    if (!receipt) return stored;
    yield* countUse(store, scope, receipt);
    const answer = { turn: stored.at(-1)!.id };
    const keepIt = () =>
      store.runBeliefProgram!(() => keepReceipt(scope, receipt, answer), scope);
    // A receipt that no store can hold is given up. What else goes wrong takes back the turn too.
    const unlessRefused = (error: unknown): void => {
      if (!(error instanceof ValidationError || error instanceof TypeError)) throw error;
      onLost(error);
    };
    if (isKept) yield* call(attempt(keepIt, unlessRefused));
    return stored;
  });
}

/** Keeps the receipt of a decision that is no turn. */
export function* decide(
  home: MemoryScope,
  receipt: ContextReceipt,
  outcome: string,
): Program<ContextReceipt> {
  const scope = normalizeScope(home);
  const { last_event_id: to } = yield* ask({ op: 'head' });
  const after = normalizeTemporalId(receipt.cut);
  const stored = yield* ask({ op: 'receipts', scope, after, to, digest: receipt.digest });
  if (stored.some((row) => isSame(toReceipt(row), receipt))) {
    throw new ConflictError('Memory validation: this receipt is stored already');
  }
  return yield* keepReceipt(home, receipt, { outcome });
}

/** The receipts that a scope stored after one event and up to another. */
export async function receiptsBetween(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  after: TemporalId,
  to: TemporalId,
): Promise<ContextReceipt[]> {
  const request = { op: 'receipts', scope: normalizeScope(scope), after, to } as const;
  const rows = await adapter.readBeliefs!(request, scope);
  return (rows as BeliefReceipt[]).map(toReceipt);
}

/** Keeps an answer under a label, in place of those that it `replaces`. */
export function* keepAnswer(
  home: MemoryScope,
  receipt: ContextReceipt,
  kept: { label: string; answer: KeptAnswer; seen: string | null; dueAt: number | null },
  replaces: (row: BeliefReceipt) => boolean,
): Program<void> {
  const before = yield* ask({ op: 'kept', scope: normalizeScope(home) });
  yield* keepReceipt(home, receipt, kept);
  const ids = before.filter(replaces).map(({ receipt_id: id }) => id);
  yield* ask({ op: 'look', ids, now: { closed_at: receipt.askedAt } });
}
