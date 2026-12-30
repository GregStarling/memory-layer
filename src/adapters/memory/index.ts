import {
  normalizeScope,
  scopeValues,
  type MemoryScope,
  type ScopeLevel,
} from '../../contracts/identity.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { ResourceNotFoundError } from '../../contracts/errors.js';
import { normalizeTemporalId } from '../../contracts/temporal.js';
import type {
  MemoryEventRecord,
  NewMemoryEventRecord,
  TemporalId,
} from '../../contracts/temporal.js';
import type {
  KnowledgeEvidence,
  KnowledgeMemory,
  SearchOptions,
  SearchResult,
  Turn,
} from '../../contracts/types.js';
import { emitMemoryEvent, type TelemetryOptions } from '../../core/telemetry.js';
import { answersOf } from '../../core/upkeep.js';
import { nowSeconds } from '../../core/validation.js';
import type {
  BeliefEvent,
  BeliefProgram,
  BeliefRead,
  BeliefReads,
  BeliefRuling,
  Copy,
  LegacyRow,
  StoreReplies,
  StoreReply,
  StoreRequest,
} from '../../contracts/belief.js';
import { BeliefMap, type WrittenRequest } from '../../core/belief/map-store.js';
import { run } from '../../core/belief/program.js';
import { adopt, isDerived, sourcesOf } from '../../core/belief/adopt.js';
import { retirement } from '../../core/belief/retire.js';
import { createInMemoryEmbeddingAdapter } from './embeddings.js';
import {
  createJournal,
  createShelf,
  createTable,
  createTableStore,
  matching,
  own,
  within,
} from './tables.js';
import {
  ASSOCIATIONS,
  eventRow,
  EVENTS,
  FACTS,
  HANDOFFS,
  insertFacts,
  methodsOf,
  patchFacts,
  PLAYBOOKS,
  READS,
  readWatermark,
  retireFact,
  shownTo,
  SUMMARIES,
  TURNS,
  UNLOGGED_WRITES,
  WATERMARKS,
  WORK_ITEMS,
  WRITES,
  type Operation,
  type TableRequest,
  type Where,
} from '../shared/domain/index.js';
import { copyOf, linkOf, wordsOf, type CarrierRow } from '../shared/carriers.js';
import { boundedLimit } from '../shared/input.js';
import { turnsBehind, wordsBehind } from '../shared/withdrawn.js';
import {
  applyEvent,
  beliefRecord,
  changeAfter,
  inIdOrder,
  madeAfter,
  record,
  type Change,
  wholeChange,
  type Images,
} from '../shared/recorder.js';
import {
  resolvePaginationOptions,
  resolveSearchOptions,
  scoreLexical,
} from '../shared/search.js';
import { newSecret, signWith } from '../shared/sign.js';
import { eventVisibilityClass } from '../shared/visibility.js';
import { containing, formsIn } from '../shared/words.js';

/** The number of the watermark that follows the log. */
const LOG_MARK = 1;

const byRank = <T extends { id: number }>(a: SearchResult<T>, b: SearchResult<T>): number =>
  b.rank - a.rank || a.item.id - b.item.id;

/** An event of this store, which always knows when it was written. */
type StoredEvent = MemoryEventRecord & { recorded_at: number };

/** The scope, and anything else that tells two things apart, as one key. */
const keyOf = (scope: MemoryScope, ...rest: string[]): string =>
  JSON.stringify([...scopeValues(scope), ...rest]);

const isStanding = (fact: KnowledgeMemory): boolean =>
  fact.superseded_by_id === null && fact.retired_at === null;

export function createInMemoryAdapter(telemetry?: TelemetryOptions): StorageAdapter {
  const journal = createJournal();
  const { transaction } = journal;
  const secret = newSecret();

  /** Every event so far. The one with id n is at n - 1. */
  const events: StoredEvent[] = [];
  /** The last answer of `listEntitiesAt`, whose pages are asked for one by one. */
  let listing: { of: string; images: Record<string, unknown>[] } | null = null;
  /** The last event of each tenant. */
  const heads = createShelf<string, StoredEvent>(journal);

  function append(input: NewMemoryEventRecord): MemoryEventRecord {
    const scope = normalizeScope(input);
    const now = nowSeconds();
    const head = heads.get(scope.tenant_id);
    const mark = journal.once(scope.tenant_id, () => madeAfter(head?.event_id ?? 0));
    const event = own<StoredEvent>({
      ...eventRow(input, mark),
      event_id: String(events.length + 1),
      recorded_at: Math.max(now, head?.recorded_at ?? 0),
    });
    events.push(event);
    journal.note(() => {
      events.pop();
      listing = null;
    });
    heads.put(scope.tenant_id, event);
    const watermark = watermarks.get(LOG_MARK)!;
    // The belief rows that follow a change which its caller dated ahead do not move it back.
    const least = event.entity_kind === 'belief' ? watermark.updated_at : 0;
    watermarks.change(watermark, {
      last_event_id: event.event_id,
      updated_at: Math.max(event.created_at, event.recorded_at, least),
    });
    return event;
  }

  /** The facts of each tenant that were inserted since a program last ran, and not by one. */
  const waiting = new Map<string, number[]>();
  /** The scope of the program that is running, in which its commit is logged. */
  let programScope: MemoryScope | null = null;

  function log(change: Change): string {
    const { event_id: id, tenant_id: tenant, entity_id: entity } = append(record(change));
    if (change.type === 'knowledge.created' && !programScope) {
      const ids = waiting.get(tenant) ?? [];
      waiting.set(tenant, ids);
      ids.push(Number(entity));
      journal.note(() => ids.pop());
    }
    return id;
  }

  const { rowsOf, answer: answerFromTables } = createTableStore(journal, (changes) =>
    changes.map(log),
  );
  const turns = rowsOf(TURNS);
  const summaries = rowsOf(SUMMARIES);
  const facts = rowsOf(FACTS);
  const watermarks = rowsOf(WATERMARKS);
  watermarks.insert((id) => ({
    id,
    projection_name: 'temporal',
    last_event_id: '0',
    updated_at: nowSeconds(),
    cutover_at: nowSeconds(),
    metadata: null,
  }));

  const answer = (request: TableRequest): unknown =>
    request.op === 'select' && request.table === EVENTS
      ? eventsWhere(request.where, request.limit)
      : answerFromTables(request);
  const read = <T>(operation: () => Operation<T>): T => run(operation(), answer);
  const write = <T>(operation: () => Operation<T>): T => transaction(() => read(operation));

  /** Events in the order they were written, from the one after the cursor on. */
  function eventsWhere({ tests = [], ...where }: Where, limit = Infinity): StoredEvent[] {
    const [, , cursor = 0] = tests.find(([, is]) => is === '>') ?? [];
    const matches = matching({ ...where, tests: tests.filter(([, is]) => is !== '>') });
    const needsClass = where.level || tests.some(([field]) => field === 'visibility_class');
    const found: StoredEvent[] = [];
    for (let i = Number(cursor); i < events.length && found.length < limit; i += 1) {
      const { payload } = events[i];
      const more = needsClass && { visibility_class: eventVisibilityClass(payload) };
      if (matches(more ? { ...events[i], ...more } : events[i])) found.push(events[i]);
    }
    return found;
  }

  /** The events of a tenant that come after the one with this id. */
  function* eventsAfter(id: number, tenant: string): Generator<StoredEvent> {
    for (let i = id; i < events.length; i += 1)
      if (events[i].tenant_id === tenant) yield events[i];
  }

  /** Each event with the first one of its change. */
  const moments = (ids: TemporalId[]): StoreReplies['moments'] =>
    ids.flatMap((of) => {
      const event = events[Number(of) - 1];
      if (!event) return [];
      const [first] = eventsAfter(changeAfter(event) ?? Number(of) - 1, event.tenant_id);
      return { of, at: { event: first.event_id, time: first.recorded_at } };
    });

  /** Runs a search and reports it. */
  function searched<T>(
    entity: 'turn' | 'knowledge',
    scope: MemoryScope,
    query: string,
    find: () => SearchResult<T>[],
    level?: ScopeLevel,
  ): SearchResult<T>[] {
    const startedAt = Date.now();
    const results = find();
    emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
      entity,
      query,
      resultCount: results.length,
      ...(level && { scopeLevel: level }),
    });
    return results;
  }

  function findFacts(
    where: Where,
    query: string,
    options?: SearchOptions,
  ): SearchResult<KnowledgeMemory>[] {
    const resolved = resolveSearchOptions(options);
    const groups = resolved.everyWord ? formsIn(query) : [];
    const hasWords = resolved.everyWord ? containing(groups) : () => true;
    const asked = resolved.everyWord ? groups.flat().join(' ') : query;
    return facts
      .all()
      .filter(matching({ ...where, tests: shownTo(resolved) }))
      .filter((fact) => hasWords({ content: fact.fact }))
      .map((item) => ({ item, rank: scoreLexical(asked, item.fact) }))
      .filter((result) => result.rank > 0)
      .sort(byRank)
      .slice(0, resolved.limit);
  }

  /** The belief rows of each tenant, frozen and undone like every other row. */
  const beliefs = new Map<string, BeliefMap>();

  function createBeliefs(tenant: string): BeliefMap {
    const map = new BeliefMap({
      record(batch, ids) {
        const event = append(
          beliefRecord(programScope!, batch, ids, nowSeconds()),
        ) as StoredEvent;
        return { event: event.event_id, time: event.recorded_at };
      },
      insertFact: (row) => read(() => insertFacts([row]))[0],
      patchFact(id, patch) {
        const before = facts.get(id);
        if (before?.tenant_id !== tenant) {
          throw new ResourceNotFoundError(`Fact ${id} does not exist`);
        }
        return read(() => patchFacts([before], () => patch))[0];
      },
      written: (request) => writtenIn(tenant, request),
      note: journal.note,
      keep: own,
    });
    beliefs.set(tenant, map);
    return map;
  }

  function writtenIn(tenant: string, request: WrittenRequest): number[] | Copy[] {
    const isOwn = (row: { tenant_id: string } | null) => row?.tenant_id === tenant;
    if (request.op === 'links') {
      const asked = new Set(request.facts);
      return rowsOf(ASSOCIATIONS)
        .all()
        .filter(isOwn)
        .map(linkOf)
        .filter((link) => link.facts!.some((id) => asked.has(id)));
    }
    const { kind } = request;
    const { all, get } = {
      fact: facts,
      turn: turns,
      summary: summaries,
      playbook: rowsOf(PLAYBOOKS),
      work_item: rowsOf(WORK_ITEMS),
      handoff: rowsOf(HANDOFFS),
    }[kind] as Pick<ReturnType<typeof createTable<CarrierRow>>, 'all' | 'get'>;
    if (request.op === 'copies') {
      const rows = request.ids.map(get).filter((row) => row !== null);
      return rows.filter(isOwn).map((row) => copyOf(kind, row, wordsOf(kind, row)));
    }
    const holds = containing(request.groups);
    return all()
      .filter((row) => isOwn(row) && (kind !== 'fact' || isStanding(facts.get(row.id)!)))
      .filter((row) => holds({ content: wordsOf(kind, row) }))
      .map(({ id }) => id);
  }

  const evidenceOf = (factId: number): KnowledgeEvidence[] =>
    read(() => READS.listKnowledgeEvidenceForKnowledge(factId));

  function openBeliefs(tenant: string): (request: StoreRequest) => StoreReply {
    const map = beliefs.get(tenant) ?? createBeliefs(tenant);
    // The head is that of the tenant's log, which other writes move too.
    const last = heads.get(tenant);
    map.head = own({
      ...map.head,
      last_event_id: last?.event_id ?? '0',
      last_recorded_at: last?.recorded_at ?? 0,
    });
    return (request) =>
      request.op === 'moments' ? moments(request.events) : map.answer(request);
  }

  function placeOf({
    turn_id,
    working_memory_id,
    start_offset: start,
    end_offset: end,
  }: KnowledgeEvidence) {
    const turn = turn_id === null ? null : turns.get(turn_id);
    const summary = working_memory_id === null ? null : summaries.get(working_memory_id);
    const [kind, found] = turn ? (['turn', turn] as const) : (['summary', summary] as const);
    const stretch = start !== null && end !== null ? { start, end } : {};
    return found ? [{ ref: { kind, id: found.id, ...stretch }, saidAt: found.created_at }] : [];
  }

  /** Facts without a node. Their words count from when they were said, not when they were stored. */
  function unrecorded(tenant: string): LegacyRow[] {
    return (waiting.get(tenant) ?? []).map((id) => {
      const row = facts.get(id)!;
      const premises = sourcesOf(row).filter((source) => facts.get(source));
      if (isDerived(row)) return { row, premises, saidAt: row.created_at };
      const told = turnsBehind(row).flatMap((turn) => turns.get(turn)?.created_at ?? []);
      const saidAt = Math.min(row.created_at, told.length > 0 ? Math.max(...told) : Infinity);
      return { row, saidAt, evidence: evidenceOf(id).flatMap(placeOf) };
    });
  }

  function adoptWaiting(scope: MemoryScope): void {
    const rows = unrecorded(scope.tenant_id);
    if (rows.length === 0) return;
    const ids = waiting.get(scope.tenant_id)!;
    waiting.delete(scope.tenant_id);
    journal.note(() => waiting.set(scope.tenant_id, ids));
    runBeliefProgram(() => adopt(scope, rows), scope);
  }

  function runBeliefProgram<T>(program: BeliefProgram<T>, scope: MemoryScope): T {
    return transaction(() => {
      adoptWaiting(scope);
      programScope = normalizeScope(scope);
      try {
        return run(program(), openBeliefs(scope.tenant_id));
      } finally {
        programScope = null;
      }
    });
  }

  function readBeliefs(
    request: BeliefRead,
    { tenant_id: tenant }: MemoryScope,
  ): BeliefReads[BeliefRead['op']] {
    if (request.op === 'raw') return unrecorded(tenant);
    if (request.op !== 'commits')
      return openBeliefs(tenant)(request) as BeliefReads[BeliefRead['op']];
    const commits: BeliefReads['commits'] = [];
    for (
      let i = Number(request.after);
      i < events.length && commits.length < request.limit;
      i++
    ) {
      const { tenant_id, entity_kind, event_id, payload } = events[i];
      if (tenant_id === tenant && entity_kind === 'belief') {
        commits.push({ event_id, ...(payload as BeliefEvent['payload']) });
      }
    }
    return commits;
  }

  return {
    ...methodsOf({ ...READS, ...UNLOGGED_WRITES }, read),
    ...methodsOf(WRITES, write),

    searchTurns(scope, query, options) {
      const { activeOnly, limit } = resolveSearchOptions(options);
      return searched('turn', scope, query, () =>
        turns
          .all()
          .filter(within(scope))
          .filter((turn) => !activeOnly || turn.archived_at === null)
          .map((item) => ({ item, rank: scoreLexical(query, item.content) }))
          .filter((result) => result.rank > 0)
          .sort(byRank)
          .slice(0, limit),
      );
    },

    findTurnsByWords(scope, { groups, limit, endAt = Infinity, role }) {
      boundedLimit(limit);
      const matches = containing(groups);
      const isHere = within(scope);
      const found: Turn[] = [];
      const stored = groups.length > 0 ? turns.all() : [];
      for (let i = stored.length - 1; i >= 0 && found.length < limit; i -= 1) {
        const turn = stored[i];
        if (!isHere(turn) || turn.created_at > endAt) continue;
        if ((!role || turn.role === role) && matches(turn)) found.push(turn);
      }
      return found;
    },

    findRulings: (scope, keys) =>
      (beliefs.get(scope.tenant_id)?.answer({ op: 'rulings', keys }) ?? []) as BeliefRuling[],

    listDueKnowledge(scope, ...asked) {
      return answersOf(this.getActiveKnowledgeMemory(scope)).listDueKnowledge(...asked);
    },

    countKnowledge(scope) {
      return answersOf(this.getActiveKnowledgeMemory(scope)).countKnowledge();
    },

    searchKnowledge(scope, query, options) {
      return searched('knowledge', scope, query, () => findFacts({ scope }, query, options));
    },

    searchKnowledgeCrossScope(scope, level, query, options) {
      return searched(
        'knowledge',
        scope,
        query,
        () => findFacts({ scope, level }, query, options),
        level,
      );
    },

    retireKnowledgeMemory(id, retiredAt = nowSeconds(), { reason = 'caller' } = {}) {
      transaction(() => {
        const isAsked = reason === 'caller';
        const fact = facts.get(id);
        if (fact && isAsked) adoptWaiting(fact);
        const retired = read(() => retireFact(id, retiredAt, reason));
        if (!retired || !isAsked) return;
        const heard = wordsBehind(retired, evidenceOf(id));
        runBeliefProgram(() => retirement(retired, heard), retired);
      });
    },

    insertMemoryEvent: append,

    resolveCut(scope, at) {
      const { tenant_id: tenant } = normalizeScope(scope);
      const time = typeof at === 'number' ? at : Infinity;
      let last =
        typeof at === 'number' ? events.length : Math.min(events.length, Number(at.event));
      const isAsked = (event: StoredEvent): boolean =>
        event.tenant_id === tenant && event.recorded_at <= time;
      while (last > 0 && !isAsked(events[last - 1])) last -= 1;
      const whole = wholeChange(last > 0 ? eventsAfter(last - 1, tenant) : []);
      if (typeof at !== 'number') return whole;
      const closed = at < Math.max(nowSeconds(), heads.get(tenant)?.recorded_at ?? 0);
      return {
        ...whole,
        closed,
        exact: closed,
        ...(!closed && { reason: 'That second is not over yet.' }),
      };
    },

    listEntitiesAt(scope, kind, cut, page) {
      const { limit, offset, cursor } = resolvePaginationOptions(page);
      const end = Math.min(Number(normalizeTemporalId(cut)), events.length);
      const of = keyOf(scope, kind, String(end));
      if (listing?.of !== of) {
        const isOurs = within(scope);
        const images: Images = new Map();
        for (let i = 0; i < end; i += 1) {
          if (events[i].entity_kind === kind && isOurs(events[i])) applyEvent(images, events[i]);
        }
        listing = { of, images: inIdOrder(images) };
      }
      const start = cursor || offset;
      const items = listing.images.slice(start, start + limit);
      const hasMore = listing.images.length > start + limit;
      return { items, hasMore, nextCursor: hasMore ? start + limit : null };
    },

    getTemporalWatermark(projectionName = 'temporal', scope) {
      const watermark = read(() => readWatermark(projectionName));
      if (!watermark || !scope) return watermark;
      const head = heads.get(normalizeScope(scope).tenant_id);
      return (
        head && {
          ...watermark,
          last_event_id: head.event_id,
          updated_at: head.recorded_at,
        }
      );
    },

    runBeliefProgram,
    readBeliefs,

    sign: (scope, texts) => signWith(secret, scope, texts),

    transaction,

    close() {},
  };
}

export function createInMemoryAdapterWithEmbeddings(
  telemetry?: TelemetryOptions,
): StorageAdapter & {
  embeddings: import('../../contracts/embedding.js').EmbeddingAdapter;
} {
  const adapter = createInMemoryAdapter(telemetry);
  const embeddings = createInMemoryEmbeddingAdapter(adapter);
  return Object.assign(adapter, { embeddings });
}
