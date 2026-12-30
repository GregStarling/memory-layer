import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { SearchHits } from '../contracts/belief.js';
import type {
  ActorRef,
  HandoffQuery,
  HandoffRecord,
  WorkClaim,
  WorkClaimQuery,
} from '../contracts/coordination.js';
import {
  matchesScope,
  normalizeScope,
  scopeValues,
  type MemoryScope,
  type ScopeLevel,
} from '../contracts/identity.js';
import { compareTemporalIds } from '../contracts/temporal.js';
import type {
  TemporalId,
  MemoryEventEntityKind,
  MemoryEventQuery,
  MemoryEventRecord,
  ResolvedCut,
  TimelineResult,
} from '../contracts/temporal.js';
import type { TemporalQueryOptions, FactsAtResult } from '../contracts/temporal-query.js';
import type { MemoryContext } from './context.js';
import type { ContextStore } from './context-store.js';
import type {
  Association,
  KnowledgeMemory,
  PaginatedResult,
  Playbook,
  SearchOptions,
  SearchResult,
  TimeRange,
  Turn,
  WorkItem,
  WorkingMemory,
} from '../contracts/types.js';
import { ValidationError } from '../contracts/errors.js';
import {
  byCreatedAtThenId,
  containing,
  crossScopeVisiblePredicate,
  scoreLexical,
} from '../adapters/shared/index.js';
import { applyEvent, inIdOrder, type Images } from '../adapters/shared/recorder.js';

/** What a scope holds that a context can be made of. */
export interface TemporalContextState {
  turns: Turn[];
  workingMemory: WorkingMemory[];
  knowledge: KnowledgeMemory[];
  workItems: WorkItem[];
  workClaims: WorkClaim[];
  handoffs: HandoffRecord[];
  associations: Association[];
  playbooks: Playbook[];
}

/** All of it at one time, with the turns and summaries of every session. */
export interface PastState extends TemporalContextState {
  /** What had been ruled by then. Absent where the store cannot look that up. */
  findRulings?: ContextStore['findRulings'];
  /** How things stood then. Absent where the store cannot look that up. */
  readBeliefs?: ContextStore['readBeliefs'];
  /** Whether anything had been ruled by then. If not, all texts are whole. */
  isRuled?: boolean;
}

/** Which events count as the log of a time. */
export interface LogCut {
  /** Every event up to this one, '0' before the first one. */
  eventId: TemporalId;
  /** After it and up to `through` nobody recorded when: the events dated up to `at` count too. */
  undated?: { through: TemporalId; at: number };
}

/** Where a time falls in the log. */
export interface PastCut extends LogCut {
  /** Since when the log holds everything. */
  cutoverAt: number | null;
  /** False before that, when only the dates of today's rows tell something. */
  isLogged: boolean;
  /** Fact validity also depends on calendar time, which may disagree with the log. */
  clockAhead?: boolean;
  exact: boolean;
  /** Why the answer is not exact. */
  reason?: string;
}

const isUpTo = (id: TemporalId, end: TemporalId): boolean => compareTemporalIds(id, end) <= 0;

/** After this event none counts. */
const endOf = (cut: LogCut): TemporalId => cut.undated?.through ?? cut.eventId;

export const isCounted = (
  event: Pick<MemoryEventRecord, 'event_id' | 'created_at'>,
  { eventId, undated }: LogCut,
): boolean =>
  isUpTo(event.event_id, eventId) ||
  (undated !== undefined &&
    isUpTo(event.event_id, undated.through) &&
    event.created_at <= undated.at);

export function normalizeWorkClaimAt(claim: WorkClaim, asOf: number): WorkClaim {
  if (claim.status !== 'active' || claim.expires_at > asOf) {
    return claim;
  }
  return {
    ...claim,
    status: 'expired',
    released_at: claim.released_at ?? claim.expires_at,
    release_reason: claim.release_reason ?? 'expired',
  };
}

export function normalizeHandoffAt(handoff: HandoffRecord, asOf: number): HandoffRecord {
  if (handoff.status !== 'pending' || handoff.expires_at == null || handoff.expires_at > asOf) {
    return handoff;
  }
  return {
    ...handoff,
    status: 'expired',
    decision_reason: handoff.decision_reason ?? 'expired',
  };
}

/** Every event of a query, oldest first, read in pages of its limit, or of the largest size. */
export async function* eachEvent(
  list: (query: MemoryEventQuery) => Promise<TimelineResult>,
  query: MemoryEventQuery = {},
): AsyncGenerator<MemoryEventRecord> {
  let cursor = query.cursor;
  for (;;) {
    // Large pages, because a store may sort the whole scope for each.
    const page = await list({ ...query, cursor, limit: query.limit ?? 5000 });
    yield* page.events;
    if (page.nextCursor == null) return;
    if (cursor != null && compareTemporalIds(page.nextCursor, cursor) <= 0) {
      throw new ValidationError('Memory validation: event pagination cursor did not advance');
    }
    cursor = page.nextCursor;
  }
}

/** The events of a query that count at the cut, oldest first. */
export async function* eventsUpTo(
  list: (query: MemoryEventQuery) => Promise<TimelineResult>,
  cut: LogCut,
  query?: MemoryEventQuery,
): AsyncGenerator<MemoryEventRecord> {
  const end = endOf(cut);
  for await (const event of eachEvent(list, query)) {
    if (!isUpTo(event.event_id, end)) return;
    if (isCounted(event, cut)) yield event;
  }
}

/** Finds the events that a question about a time may read. */
export async function resolvePast(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  time: number,
): Promise<PastCut> {
  const at = Math.floor(time);
  const watermark =
    (await adapter.getTemporalWatermark('temporal', scope)) ??
    (await adapter.getTemporalWatermark('temporal'));
  const cutoverAt = watermark?.cutover_at ?? null;
  const found: ResolvedCut = (await adapter.resolveCut?.(scope, at)) ?? {
    eventId: null,
    undatedThrough: watermark?.last_event_id,
    closed: false,
    exact: false,
    reason: 'this store does not say when it recorded an event',
  };
  const through = found.undatedThrough;
  const cut = {
    eventId: found.eventId ?? '0',
    undated: through === undefined ? undefined : { through, at },
    cutoverAt,
  };
  if (cutoverAt === null || at < cutoverAt) {
    return { ...cut, isLogged: false, exact: false, reason: 'the log did not hold everything yet' };
  }
  // Snapshot exactness is defined by log order. Moving the wall clock cannot reopen a cut.
  const last = watermark?.updated_at ?? 0;
  const clockAhead = last > Math.floor(Date.now() / 1000) && at < last;
  return { ...cut, isLogged: true, exact: found.exact, reason: found.reason, clockAhead };
}

/** The last event of the scope that counts or, where all up to it do, of its tenant. */
export async function lastEventAt(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  cut: LogCut,
): Promise<TemporalId | null> {
  let last = cut.eventId;
  if (cut.undated) {
    const later = eventsUpTo((query) => adapter.listMemoryEvents(scope, query), cut, {
      cursor: last,
    });
    for await (const event of later) last = event.event_id;
  }
  return last === '0' ? null : last;
}

/**
 * What `listEntitiesAt` lists, read from the events themselves: for an adapter without it, and
 * for a store that is still building its index.
 * @experimental
 */
export async function entitiesFromLog(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  kind: MemoryEventEntityKind,
  cut: TemporalId | LogCut,
): Promise<Record<string, unknown>[]> {
  const images: Images = new Map();
  const events = eventsUpTo(
    (query) => adapter.listMemoryEvents(scope, query),
    typeof cut === 'string' ? { eventId: cut } : cut,
    { entityKind: kind },
  );
  for await (const event of events) applyEvent(images, event);
  return inIdOrder(images);
}

async function entitiesAt<T>(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  kind: MemoryEventEntityKind,
  cut: LogCut,
): Promise<T[]> {
  if (!adapter.listEntitiesAt || cut.undated)
    return (await entitiesFromLog(adapter, scope, kind, cut)) as T[];
  const pages: Record<string, unknown>[][] = [];
  let cursor: number | undefined;
  do {
    const page: PaginatedResult<Record<string, unknown>> = await adapter.listEntitiesAt(
      scope,
      kind,
      cut.eventId,
      { limit: 5000, cursor },
    );
    pages.push(page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return pages.flat() as T[];
}

type Shared = Parameters<typeof crossScopeVisiblePredicate>[0];

/** Reads what a scope held at the cut, and what others up to the level shared with it then. */
async function visibleAt(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  level: ScopeLevel,
  cut: LogCut,
  entityKind?: MemoryEventEntityKind,
): Promise<<T extends Shared>(kind: MemoryEventEntityKind) => Promise<T[]>> {
  const nameOf = (of: MemoryScope): string => scopeValues(of).join('\0');
  /** Per kind, the other scopes that shared something of it. */
  const others = new Map<MemoryEventEntityKind, Map<string, MemoryScope>>();
  if (level !== 'scope') {
    const shared = eventsUpTo(
      (query) => adapter.listMemoryEventsCrossScope(scope, level, query),
      cut,
      { entityKind },
    );
    for await (const event of shared) {
      const scopes = others.get(event.entity_kind) ?? new Map<string, MemoryScope>();
      others.set(event.entity_kind, scopes.set(nameOf(event), normalizeScope(event)));
    }
  }
  // Each scope is asked for its own, because the event that hides a thing is not shown to others.
  return async <T extends Shared>(kind: MemoryEventEntityKind) => {
    const scopes = new Map(others.get(kind)).set(nameOf(scope), scope);
    const found = await Promise.all(
      [...scopes.values()].map((of) => entitiesAt<T>(adapter, of, kind, cut)),
    );
    return found.flat().filter((item) => crossScopeVisiblePredicate(item, scope, level));
  };
}

const byUpdatedAtThenId = (
  a: { updated_at: number; id: number },
  b: { updated_at: number; id: number },
): number => a.updated_at - b.updated_at || a.id - b.id;

/**
 * The state that the events up to the cut left behind, with leases as they stood at the time. With
 * a session, the work items of others are left out.
 */
export async function stateAt(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  cut: LogCut,
  at: number,
  { sessionId, level = 'scope' }: { sessionId?: string; level?: ScopeLevel },
): Promise<PastState> {
  const visible = await visibleAt(adapter, scope, level, cut);
  const own = <T>(kind: MemoryEventEntityKind): Promise<T[]> =>
    entitiesAt<T>(adapter, scope, kind, cut);
  return {
    turns: (await own<Turn>('turn')).sort(byCreatedAtThenId),
    workingMemory: (await own<WorkingMemory>('working_memory')).sort(byCreatedAtThenId),
    knowledge: (await visible<KnowledgeMemory>('knowledge_memory')).sort(byCreatedAtThenId),
    workItems: (await visible<WorkItem>('work_item'))
      .filter(
        (item) => item.session_id == null || item.session_id === (sessionId ?? item.session_id),
      )
      .sort(byUpdatedAtThenId),
    workClaims: (await visible<WorkClaim>('work_claim'))
      .map((claim) => normalizeWorkClaimAt(claim, at))
      .sort((a, b) => a.claimed_at - b.claimed_at || a.id - b.id),
    handoffs: (await visible<HandoffRecord>('handoff'))
      .map((handoff) => normalizeHandoffAt(handoff, at))
      .sort(byCreatedAtThenId),
    associations: (await visible<Association>('association')).sort(byCreatedAtThenId),
    // Logs from before Phase 2 have playbooks without a revision_count.
    playbooks: (await visible<Playbook>('playbook'))
      .map((playbook) => ({ ...playbook, revision_count: playbook.revision_count ?? 0 }))
      .sort(byUpdatedAtThenId),
    ...(adapter.findRulings && {
      findRulings: async (within, keys) =>
        (await adapter.findRulings!(within, keys)).filter((ruling) =>
          isCounted({ ...ruling, created_at: ruling.ruled_at }, cut),
        ),
    }),
  };
}

export const isStanding = (fact: KnowledgeMemory): boolean =>
  fact.superseded_by_id === null && fact.retired_at === null;

type Actor = Pick<ActorRef, 'actor_kind' | 'actor_id'>;
const isActor = (a: Actor, b: Actor): boolean =>
  a.actor_kind === b.actor_kind && a.actor_id === b.actor_id;

const textOfPlaybook = ({ title, description, instructions }: Playbook): string =>
  `${title} ${description} ${instructions}`;

/** What the searches of the time gave for each text that they could find. */
type RanksThen = Record<'facts' | 'playbooks', ReadonlyMap<string, number>>;

const placed = (id: number, text: string): string => `${id} ${text}`;

/** The ranks of a search, with 0 for what was there and not found. */
export function ranksThen({ knowledge, playbooks }: PastState, found: SearchHits): RanksThen {
  const ranks = (texts: [id: number, text: string][], hits: [number, number][]) => {
    const rankOf = new Map(hits);
    return new Map(texts.map(([id, text]) => [placed(id, text), rankOf.get(id) ?? 0]));
  };
  return {
    facts: ranks(
      knowledge.filter(isStanding).map(({ id, fact }) => [id, fact]),
      found.facts,
    ),
    playbooks: ranks(
      playbooks.map((item) => [item.id, textOfPlaybook(item)]),
      found.playbooks,
    ),
  };
}

/**
 * A state of the past as a store from which a context is made. A search ranks as it did then,
 * if that is known. What was not there to be found then is ranked by the words it shares.
 */
export function storeOfPast(state: PastState, at: number, then?: RanksThen): ContextStore {
  type Admits = (item: Shared) => boolean;
  type Read<Args extends unknown[], T> = (admits: Admits, ...args: Args) => T;
  const local =
    <Args extends unknown[], T>(read: Read<Args, T>) =>
    async (scope: MemoryScope, ...args: Args) =>
      read((item) => matchesScope(item, scope), ...args);
  const shared =
    <Args extends unknown[], T>(read: Read<Args, T>) =>
    async (scope: MemoryScope, level: ScopeLevel, ...args: Args) =>
      read((item) => crossScopeVisiblePredicate(item, scope, level), ...args);

  const facts = (admits: Admits): KnowledgeMemory[] =>
    state.knowledge.filter((fact) => admits(fact) && isStanding(fact));
  const openItems = (admits: Admits): WorkItem[] =>
    state.workItems.filter((item) => admits(item) && item.status !== 'done');
  const itemsMade = (
    admits: Admits,
    { start_at = -Infinity, end_at = Infinity }: TimeRange,
  ): WorkItem[] =>
    state.workItems.filter(
      (item) => admits(item) && item.created_at >= start_at && item.created_at <= end_at,
    );
  const playbooks = (admits: Admits): Playbook[] =>
    state.playbooks.filter(
      (item) => admits(item) && (item.status === 'draft' || item.status === 'active'),
    );
  const claims = (admits: Admits, { actor }: WorkClaimQuery = {}): WorkClaim[] =>
    state.workClaims.filter(
      (claim) =>
        admits(claim) && claim.status === 'active' && (!actor || isActor(claim.actor, actor)),
    );
  const handoffs = (admits: Admits, { actor }: HandoffQuery = {}): HandoffRecord[] =>
    state.handoffs.filter(
      (handoff) =>
        admits(handoff) &&
        (!actor || isActor(handoff.from_actor, actor) || isActor(handoff.to_actor, actor)),
    );

  /** A search of one kind of thing: what has a rank, best first. */
  const searchOf =
    <T extends { id: number }>(
      itemsOf: (admits: Admits) => T[],
      textOf: (item: T) => string,
      usedAt: (item: T) => number,
      ranks?: ReadonlyMap<string, number>,
    ) =>
    (admits: Admits, query: string, { limit = 10 }: SearchOptions = {}): SearchResult<T>[] => {
      const rankOf = (item: T): number =>
        ranks?.get(placed(item.id, textOf(item))) ?? scoreLexical(query, textOf(item));
      return itemsOf(admits)
        .map((item) => ({ item, rank: rankOf(item) }))
        .filter(({ rank }) => rank > 0)
        .sort((a, b) => b.rank - a.rank || usedAt(b.item) - usedAt(a.item))
        .slice(0, limit);
    };
  const findFacts = searchOf(
    facts,
    (item) => item.fact,
    (item) => item.last_accessed_at,
    then?.facts,
  );
  const findPlaybooks = searchOf(
    playbooks,
    textOfPlaybook,
    (item) => item.updated_at,
    then?.playbooks,
  );
  const touching =
    (end: 'source' | 'target'): ContextStore['getAssociationsFrom'] =>
    async (kind, id, scope) =>
      state.associations.filter(
        (item) =>
          matchesScope(item, scope) && item[`${end}_kind`] === kind && item[`${end}_id`] === id,
      );

  return {
    getActiveTurns: async (scope, sessionId) =>
      state.turns.filter(
        (turn) =>
          matchesScope(turn, scope) &&
          turn.archived_at == null &&
          (sessionId == null || turn.session_id === sessionId),
      ),
    findTurnsByWords: async (scope, { groups, limit, endAt = Infinity, role }) =>
      state.turns
        .filter(
          (turn) =>
            matchesScope(turn, scope) && turn.created_at <= endAt && (!role || turn.role === role),
        )
        .filter(containing(groups))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit),
    getTurnsBeside: async (scope, { id, session_id: session }, count) => {
      const own = state.turns.filter(
        (turn) => turn.session_id === session && matchesScope(turn, scope),
      );
      return count < 0
        ? own
            .filter((turn) => turn.id < id)
            .sort((a, b) => b.id - a.id)
            .slice(0, -count)
        : own
            .filter((turn) => turn.id > id)
            .sort((a, b) => a.id - b.id)
            .slice(0, count);
    },
    findRulings: state.findRulings,
    readBeliefs: state.readBeliefs,
    findRetiredWithoutReason: async (scope, turnIds) =>
      state.knowledge.filter(
        (fact) =>
          fact.retired_at !== null &&
          !fact.retired_reason &&
          fact.superseded_by_id === null &&
          matchesScope(fact, scope) &&
          fact.source_turn_ids.some((id) => turnIds.includes(id)),
      ),
    getActiveWorkingMemory: async (scope, sessionId) =>
      state.workingMemory.filter(
        (item) =>
          matchesScope(item, scope) &&
          (sessionId == null || item.session_id === sessionId) &&
          (item.expires_at == null || item.expires_at > at),
      ),
    getActiveKnowledgeMemory: local(facts),
    getActiveKnowledgeCrossScope: shared(facts),
    searchKnowledge: local(findFacts),
    searchKnowledgeCrossScope: shared(findFacts),
    getActiveWorkItems: local(openItems),
    getActiveWorkItemsCrossScope: shared(openItems),
    getWorkItemsByTimeRange: local(itemsMade),
    getWorkItemsByTimeRangeCrossScope: shared(itemsMade),
    listWorkClaims: local(claims),
    listWorkClaimsCrossScope: shared(claims),
    listHandoffs: local(handoffs),
    listHandoffsCrossScope: shared(handoffs),
    searchPlaybooks: local(findPlaybooks),
    searchPlaybooksCrossScope: shared(findPlaybooks),
    getAssociationsFrom: touching('source'),
    getAssociationsTo: touching('target'),
  };
}

/** For a time before the log began: today's rows, as far as their own dates reach back. */
async function factsDatedAt(
  adapter: AsyncStorageAdapter,
  { scope, timestamp, level = 'scope' }: TemporalQueryOptions,
): Promise<KnowledgeMemory[]> {
  const ours = await adapter.getKnowledgeByTimeRange(scope, {});
  const shared = level === 'scope' ? [] : await adapter.getActiveKnowledgeCrossScope(scope, level);
  return [...ours, ...shared.filter((fact) => !matchesScope(fact, scope))].filter(
    (fact) => isDated(fact) || fact.created_at <= timestamp,
  );
}

const isDated = (fact: KnowledgeMemory): boolean =>
  fact.valid_from != null || fact.valid_until != null;

/** Neither retired nor replaced by then, and valid on that day. */
const isHeldAt =
  (timestamp: number) =>
  (fact: KnowledgeMemory): boolean =>
    (fact.retired_at == null || fact.retired_at > timestamp) &&
    (fact.superseded_by_id == null || (fact.superseded_at ?? 0) > timestamp) &&
    (fact.valid_from == null || fact.valid_from <= timestamp) &&
    (fact.valid_until == null || fact.valid_until > timestamp);

/** The facts that were held at a time and valid then, each once, oldest first. */
export async function factsAt(
  adapter: AsyncStorageAdapter,
  options: TemporalQueryOptions,
): Promise<FactsAtResult> {
  const { timestamp, scope, level = 'scope', knowledgeClass, fallbackToReplay } = options;
  const past = fallbackToReplay ? await resolvePast(adapter, scope, timestamp) : null;
  let facts: KnowledgeMemory[];
  if (!past) facts = await adapter.getActiveKnowledgeMemory(scope);
  else if (!past.isLogged) facts = await factsDatedAt(adapter, options);
  else {
    const visible = await visibleAt(adapter, scope, level, past, 'knowledge_memory');
    facts = await visible<KnowledgeMemory>('knowledge_memory');
  }
  return {
    facts: facts
      .filter(isHeldAt(timestamp))
      .filter((fact) => !knowledgeClass || fact.knowledge_class === knowledgeClass)
      .sort(byCreatedAtThenId),
    queryTimestamp: timestamp,
    usedFastPath: facts.every(isDated),
    exact: !!past?.exact && !past.clockAhead,
    reason: past?.clockAhead
      ? 'The clock is behind the event log. A fact may have been recorded later than its date.'
      : past ? past.reason : 'these are the facts of today',
  };
}

/**
 * The facts that were held at a time and valid then, each once.
 * @param _getContextAt No longer called: a context holds only the facts that were chosen for it.
 */
export async function getFactsAt(
  adapter: AsyncStorageAdapter,
  _getContextAt: (asOf: number) => Promise<MemoryContext>,
  options: TemporalQueryOptions,
): Promise<FactsAtResult> {
  return factsAt(adapter, options);
}
