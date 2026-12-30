import { cleanText } from '../../adapters/shared/input.js';
import { byCreatedAtThenId, crossScopeVisiblePredicate } from '../../adapters/shared/ordering.js';
import {
  resolvePaginationOptions,
  resolveSearchOptions,
  scoreLexical,
} from '../../adapters/shared/search.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type {
  BeliefCapability,
  BeliefRead,
  BeliefReads,
  Cut,
  MemoryBranch,
  MemoryView,
  Principal,
  Ref,
  Standing,
  StoreRequest,
} from '../../contracts/belief.js';
import { ResourceNotFoundError, ValidationError } from '../../contracts/errors.js';
import { normalizeScope } from '../../contracts/identity.js';
import type { MemoryScope, NormalizedMemoryScope, ScopeLevel } from '../../contracts/identity.js';
import { compareTemporalIds, normalizeTemporalId } from '../../contracts/temporal.js';
import type { MemoryEventEntityKind } from '../../contracts/temporal.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import type { CapabilityContext, Past } from '../capabilities/context.js';
import type { MemoryContext } from '../context.js';
import { lastRulingId } from '../readable.js';
import { matchesKnowledgeSearchOptions } from '../retrieval.js';
import { isStanding, lastEventAt, resolvePast, storeOfPast } from '../temporal.js';
import type { LogCut, PastState } from '../temporal.js';
import { nowSeconds } from '../validation.js';
import { admit } from './admit.js';
import { standingOf as standingByRow } from './adopt.js';
import { refKey } from './commit.js';
import { assertion, catchUp, factLike } from './correct.js';
import { ABOVE, BranchStore, openStore, type PastStore } from './branch-store.js';
import { ask, runAsync, type Program } from './program.js';
import { isSeen, isWords, refOf, type Reader } from './report.js';
import { rulingsUpTo } from './rule.js';
import { receiptOf } from './shown.js';
import { overlaps } from './stand.js';

/** The parts of a manager that rulings use. */
export type BeliefContext = Pick<
  CapabilityContext,
  'asyncAdapter' | 'config' | 'onEvent' | 'emitKnowledgeChange' | 'maybeEmbedKnowledge'
>;

export interface BranchContext extends Pick<
  CapabilityContext,
  'asyncAdapter' | 'config' | 'openPast'
> {
  /** Who works on the branch. */
  principal: Principal;
  /** The widest level that their key may ask for. */
  keyLevel?: ScopeLevel;
  /** `memory.belief` of the same principal, on another store. */
  beliefsOn(
    store: BeliefContext,
  ): Pick<BeliefCapability<MemoryContext>, 'correct' | 'forget' | 'why' | 'blame'>;
}

/** A place in the log, and the time that counts as the present there. */
export interface Point {
  cut: LogCut;
  at: number;
  exact: boolean;
}

/**
 * Finds a cut in the log. Without one it is the present. A cut inside a change is that after the
 * change, because nobody has ever seen a part of it.
 */
export async function pointAt(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  at?: Cut,
): Promise<Point> {
  if (at && 'time' in at) {
    const { eventId, undated, exact } = await resolvePast(adapter, scope, at.time);
    return { cut: { eventId, undated }, at: Math.floor(at.time), exact };
  }
  const head = await adapter.getTemporalWatermark('temporal', scope);
  const last = head?.last_event_id ?? '0';
  const now = Math.max(nowSeconds(), head?.updated_at ?? 0);
  if (!at) return { cut: { eventId: last }, at: now, exact: true };
  const asked = normalizeTemporalId(at.event);
  if (compareTemporalIds(asked, last) > 0)
    throw new ValidationError(`Belief: there is no event ${asked} yet`);
  const found = await adapter.resolveCut?.(scope, { event: asked });
  const eventId = found ? (found.eventId ?? '0') : asked;
  // A tenant watermark can be in another scope. The next local event may be days later.
  const moments = await adapter.readBeliefs?.({ op: 'moments', events: [eventId] }, scope);
  let time = (moments as BeliefReads['moments'] | undefined)?.[0]?.at.time;
  if (time === undefined) {
    const cursor = String(BigInt(eventId) - (eventId === '0' ? 0n : 1n));
    const [event] = (await adapter.listMemoryEvents(scope, { cursor, limit: 1 })).events;
    time = event?.event_id === eventId ? (event.recorded_at ?? event.created_at) : now;
  }
  const isLogged = head?.cutover_at != null && time >= head.cutover_at;
  return { cut: { eventId }, at: time, exact: isLogged && (found?.exact ?? true) };
}

const ROWS = {
  fact: ['getKnowledgeMemoryById', 'knowledge_memory'],
  summary: ['getWorkingMemoryById', 'working_memory'],
  playbook: ['getPlaybookById', 'playbook'],
  association: ['getAssociationById', 'association'],
  work_item: ['getWorkItemById', 'work_item'],
  handoff: ['getHandoffById', 'handoff'],
  document: ['getSourceDocumentById', 'source_document'],
  turn: ['getTurnById', 'turn'],
} as const satisfies Record<Ref['kind'], [keyof AsyncStorageAdapter, MemoryEventEntityKind]>;

/** The row that is referred to as it was, or null when it was not there. */
export async function rowThen(adapter: AsyncStorageAdapter, store: PastStore, { kind, id }: Ref) {
  const [getter, entity] = ROWS[kind];
  const row = id < ABOVE ? await adapter[getter](id) : null;
  return row && store.rowAt(entity, row as MemoryScope & { id: number });
}

/** The event that first tells of a row. Nothing can have come of it before. */
export async function firstEventOf(
  store: PastStore,
  kind: Ref['kind'],
  row: MemoryScope & { id: number },
) {
  for await (const { event_id: event } of store.eventsOf(ROWS[kind][1], row)) return event;
  return '0';
}

/** What programs run on, and the facts that they have changed. */
export type Beliefs = Pick<BranchStore, 'run' | 'changed'> & Partial<Pick<BranchStore, 'isAhead'>>;

/**
 * The calls that `memory.belief` makes of an adapter, answered from the past and from what was
 * changed there. It has no others, so nothing can be written to the store.
 */
function adapterOver(
  adapter: AsyncStorageAdapter,
  store: PastStore,
  beliefs: Beliefs,
): AsyncStorageAdapter {
  const { changed } = beliefs;
  const getters = (Object.keys(ROWS) as Ref['kind'][]).map((kind) => [
    ROWS[kind][0],
    async (id: number) =>
      (kind === 'fact' && changed.get(id)) || rowThen(adapter, store, { kind, id }),
  ]);
  const over: Partial<AsyncStorageAdapter> = {
    ...(Object.fromEntries(getters) as Partial<AsyncStorageAdapter>),
    runBeliefProgram: (program) => beliefs.run(program),
    // Asked only for a fact without a record, and here every fact that was there gets one.
    listKnowledgeEvidenceForKnowledge: async () => [],
    async searchKnowledgeCrossScope(scope, level, query, options) {
      const resolved = resolveSearchOptions(options);
      // The index holds what stands today. What was there and fell is missing, and what is new takes places.
      const touched = await store.touchedLater(level);
      const wider = { ...options, limit: resolved.limit + touched.size };
      const found = (await adapter.searchKnowledgeCrossScope(scope, level, query, wider)).map(
        ({ item }) => item,
      );
      const later = await store.read({ op: 'facts', ids: [...touched] });
      const fell = later.filter((row) => scoreLexical(query, row.fact) > 0);
      const then = await store.factsAt([...new Set([...found, ...fell].map((row) => row.id))]);
      const made = [...changed.values()].filter(
        (row) => row.id > ABOVE && crossScopeVisiblePredicate(row, scope, level),
      );
      return [...then.map((row) => changed.get(row.id) ?? row), ...made]
        .filter((row) => isStanding(row) && matchesKnowledgeSearchOptions(row, resolved))
        .map((item) => ({ item, rank: scoreLexical(query, item.fact) }))
        .filter(({ rank }) => rank > 0)
        .sort((a, b) => b.rank - a.rank || latestUsed(a.item, b.item))
        .slice(0, resolved.limit);
    },
  };
  return over as AsyncStorageAdapter;
}

/** The order of facts that match equally well, in every store. */
const latestUsed = (a: KnowledgeMemory, b: KnowledgeMemory): number =>
  b.last_accessed_at - a.last_accessed_at || a.id - b.id;

/** `memory.belief` on beliefs that are not those of the store. Nobody is told of what happens there. */
export const beliefsOver = (ctx: BranchContext, store: PastStore, beliefs: Beliefs) =>
  ctx.beliefsOn({
    asyncAdapter: adapterOver(ctx.asyncAdapter, store, beliefs),
    config: { ...ctx.config, logger: undefined, onEvent: undefined },
    onEvent: () => undefined,
    emitKnowledgeChange: () => undefined,
    maybeEmbedKnowledge: async () => undefined,
  });

const STRONGEST: Standing[] = [
  'trusted',
  'provisional',
  'candidate',
  'disputed',
  'superseded',
  'rejected',
];

/** How a thing stands, or null when nothing is recorded for it or the reader may not see it. */
function* standingOf(ref: Ref, reader: Reader): Program<Standing | null> {
  yield* catchUp(reader, ref.kind === 'fact' ? [ref.id] : []);
  const nodes = (yield* ask({ op: 'find', by: 'ref', keys: [refKey(ref)] })).filter(
    (node) =>
      (node.kind === 'source') === isWords(ref.kind) &&
      isSeen(node, reader) &&
      overlaps(node, ref.start ?? null, ref.end ?? null),
  );
  return STRONGEST.find((standing) => nodes.some((node) => node.standing === standing)) ?? null;
}

/** The past with the facts of another account of it, where null stands for one that is not there. */
export function withFacts(
  state: PastState,
  rows: ReadonlyMap<number, KnowledgeMemory | null>,
): PastState {
  const kept = state.knowledge.filter(({ id }) => !rows.has(id));
  return {
    ...state,
    knowledge: [...kept, ...rows.values()].filter((row) => row !== null).sort(byCreatedAtThenId),
  };
}

/** The rulings that recall asks for, as they are there. */
export const rulingsOver =
  (beliefs: Pick<Beliefs, 'run'>): NonNullable<PastState['findRulings']> =>
  (_, keys) =>
    beliefs.run(() => ask({ op: 'rulings', keys }));

/** What is believed there. */
export const nodesOver =
  (beliefs: Pick<Beliefs, 'run'>): NonNullable<PastState['readBeliefs']> =>
  (request) =>
    beliefs.run(() => ask(request as StoreRequest)) as Promise<BeliefReads[BeliefRead['op']]>;

/** A state of the past with what was believed at its cut. */
export async function withBeliefs(
  state: PastState,
  adapter: AsyncStorageAdapter,
  scope: NormalizedMemoryScope,
  { cut, at }: Pick<Point, 'cut' | 'at'>,
): Promise<PastState> {
  const { findRulings } = state;
  if (!adapter.readBeliefs || !findRulings) return state;
  const beliefs = new BranchStore(openStore(adapter, scope, cut), at);
  const readBeliefs: PastState['readBeliefs'] = (request) =>
    request.op === 'find' ? beliefs.nodesThen(request) : nodesOver(beliefs)(request, scope);
  const last = await lastRulingId(adapter, scope);
  const rulings = await runAsync(rulingsUpTo(last), (request) =>
    findRulings(scope, (request as Extract<StoreRequest, { op: 'rulings' }>).keys),
  );
  return { ...state, readBeliefs, isRuled: rulings.length > 0 };
}

/** A view of a past: `held` gives its rows, `beliefs` what is believed there. */
export function viewOf(
  { config }: BranchContext,
  { at, exact }: Point,
  cut: string,
  held: () => Promise<Past>,
  { standing, why }: Pick<MemoryView, 'standing' | 'why'>,
): MemoryView<MemoryContext> {
  const { scope, crossScopeLevel: level = 'scope' } = config;
  return {
    cut,
    exact,
    standing,
    why,
    async getContext(question) {
      const { state, contextOf } = await held();
      return contextOf(state, question);
    },
    async search(query, options) {
      const { limit } = resolveSearchOptions(options);
      const { state } = await held();
      const all = { limit: Infinity };
      const found = await storeOfPast(state, at).searchKnowledgeCrossScope(
        scope,
        level,
        query,
        all,
      );
      return found
        .filter(({ item }) => matchesKnowledgeSearchOptions(item, options ?? {}))
        .slice(0, limit);
    },
    async facts(page) {
      const { limit, offset, cursor } = resolvePaginationOptions(page);
      const { state } = await held();
      const facts = await storeOfPast(state, at).getActiveKnowledgeCrossScope(scope, level);
      const rest = facts.filter(({ id }) => id > cursor).sort((a, b) => a.id - b.id);
      const items = rest.slice(offset, offset + limit);
      const hasMore = rest.length > offset + limit;
      return { items, hasMore, nextCursor: hasMore ? items.at(-1)!.id : null };
    },
  };
}

/** Who reads on a branch or a replay. */
export const readerOf = ({ config, keyLevel }: BranchContext) => ({
  ...normalizeScope(config.scope),
  keyLevel,
});

/**
 * Beliefs as a view asks about them. A row that a host has stored is shown before a program judges
 * it. Where one waits for that, facts stand as the rows say until something is changed there.
 */
export function questionsTo(
  ctx: BranchContext,
  store: PastStore,
  beliefs: Beliefs,
  isChanged = () => false,
): Pick<MemoryView, 'standing' | 'why'> {
  const reader = readerOf(ctx);
  return {
    async standing(ref) {
      try {
        const standing = await beliefs.run(() => standingOf(ref, reader));
        if (standing === null || ref.kind !== 'fact' || isChanged() || !beliefs.isAhead)
          return standing;
        return standingByRow((await store.factsAt([ref.id]))[0]);
      } catch (error) {
        if (error instanceof ResourceNotFoundError) return null;
        throw error;
      }
    },
    why: (ref) => beliefsOver(ctx, store, beliefs).why(ref),
  };
}

/** Memory as it stood at a cut, to be changed without the store being any the wiser. */
export const createBranch = async (
  ctx: BranchContext,
  { at }: { at?: Cut } = {},
): Promise<MemoryBranch<MemoryContext>> =>
  branchAt(ctx, await pointAt(ctx.asyncAdapter, normalizeScope(ctx.config.scope), at));

export async function branchAt(
  ctx: BranchContext,
  point: Point,
): Promise<MemoryBranch<MemoryContext>> {
  const { asyncAdapter, config, principal } = ctx;
  const scope = normalizeScope(config.scope);
  const cut = (await lastEventAt(asyncAdapter, scope, point.cut)) ?? '0';
  const store = openStore(asyncAdapter, scope, point.cut);
  const beliefs = new BranchStore(store, point.at);
  const ruled = beliefsOver(ctx, store, beliefs);
  let past: Promise<Past> | undefined;
  /** Until something is changed the rows are those of the store, as `getContextAt` shows them. */
  let isChanged = false;

  async function held(): Promise<Past> {
    const { state, contextOf } = await (past ??= ctx.openPast(point.cut, point.at));
    if (!isChanged) return { contextOf, state };
    const findRulings = state.findRulings && rulingsOver(beliefs);
    const over = { findRulings, readBeliefs: nodesOver(beliefs), isRuled: true };
    return { contextOf, state: { ...withFacts(state, beliefs.changed), ...over } };
  }
  async function changing<T>(change: Promise<T>, dryRun = false): Promise<T> {
    const result = await change;
    isChanged ||= !dryRun;
    return result;
  }

  const view = viewOf(
    ctx,
    point,
    cut,
    held,
    questionsTo(ctx, store, beliefs, () => isChanged),
  );
  return {
    ...view,

    async getContext(question) {
      const context = await view.getContext(question);
      if (isChanged) return context;
      const receipt = receiptOf(
        context,
        { cut, askedAt: point.at, question },
        config.contextPolicy,
      );
      return { ...context, receipt };
    },

    correct: (ref, options) => changing(ruled.correct(ref, options), options.dryRun),
    forget: (ref, options) => changing(ruled.forget(ref, options), options.dryRun),

    async assert(fact, by) {
      cleanText(fact, 'fact');
      const text = config.redactText ? config.redactText({ kind: 'fact', text: fact }) : fact;
      const claim = factLike(scope, text, 'infer');
      const statement = assertion(by, config.sessionId);
      const { row } = await changing(
        beliefs.run(() => admit({ scope, principal, statement, claim, role: 'for' })),
      );
      return { kind: 'fact', id: row!.id };
    },

    async diff() {
      return beliefs
        .turned()
        .filter(({ node }) => node.kind !== 'source' && isSeen(node, readerOf(ctx)))
        .map(({ node, before }) => ({ ref: refOf(node), before, after: node.standing }));
    },
  };
}
