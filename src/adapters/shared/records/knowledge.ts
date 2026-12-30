import { ConflictError, ResourceNotFoundError } from '../../../contracts/errors.js';
import type { MemoryScope as Scope, ScopeLevel } from '../../../contracts/identity.js';
import { UPDATABLE_KNOWLEDGE, type KnowledgePatch } from '../../../contracts/storage.js';
import type {
  KnowledgeCandidate as Candidate,
  KnowledgeEvidence as Evidence,
  KnowledgeMemory as Fact,
  KnowledgeMemoryAudit as Audit,
  NewKnowledgeCandidate as NewCandidate,
  NewKnowledgeEvidence as NewEvidence,
  NewKnowledgeMemory as NewMemory,
  NewKnowledgeMemoryAudit as NewAudit,
  PaginationOptions,
  SearchOptions,
  TimeRange,
} from '../../../contracts/types.js';
import { isAsRead } from '../../../core/knowledge-lifecycle.js';
import {
  nowSeconds,
  validateNewKnowledgeCandidate,
  validateNewKnowledgeEvidence,
  validateNewKnowledgeMemory,
  validateNewKnowledgeMemoryAudit,
} from '../../../core/validation.js';
import { SUMMARIES } from './summaries.js';
import { TURNS } from './turns.js';
import { factRow, FACTS, IS_STANDING } from './facts.js';
import { boundedLimit, cleanText, dateOf } from '../input.js';
import { createdIn } from '../domain/coordination.js';
import { find, insertAll, recordAll, remove, select } from '../domain/port.js';
import type { Operation, Table, Test, Where } from '../domain/port.js';
import {
  addAll,
  alter,
  alterAll,
  change,
  existing,
  given,
  page,
  rowOf,
  SCOPE_COLUMNS,
} from '../domain/rows.js';

const CANDIDATES: Table<Candidate> = {
  name: 'knowledge_candidate',
  references: {
    working_memory_id: SUMMARIES,
    promoted_knowledge_id: FACTS,
  },
  order: 'created_at',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    working_memory_id: 'number',
    fact: 'text',
    fact_type: 'text',
    knowledge_class: 'text',
    normalized_fact: 'text',
    slot_key: 'text',
    confidence: 'text',
    source_summary: 'flag',
    source_turns: 'flag',
    grounding_strength: 'text',
    evidence_count: 'number',
    trust_score: 'number',
    state: 'text',
    promoted_knowledge_id: 'number',
    created_at: 'number',
  },
};

const EVIDENCE: Table<Evidence> = {
  name: 'knowledge_evidence',
  references: {
    knowledge_memory_id: FACTS,
    knowledge_candidate_id: CANDIDATES,
    working_memory_id: SUMMARIES,
    turn_id: TURNS,
  },
  isUnlogged: true,
  order: 'created_at',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    knowledge_memory_id: 'number',
    knowledge_candidate_id: 'number',
    working_memory_id: 'number',
    turn_id: 'number',
    source_type: 'text',
    support_polarity: 'text',
    speaker_role: 'text',
    actor: 'text',
    excerpt: 'text',
    start_offset: 'number',
    end_offset: 'number',
    is_explicit: 'flag',
    explicitness_score: 'number',
    outcome: 'text',
    created_at: 'number',
  },
};

const AUDITS: Table<Audit> = {
  name: 'knowledge_memory_audit',
  isUnlogged: true,
  order: 'id',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    working_memory_id: 'number',
    fact: 'text',
    fact_type: 'text',
    fact_subject: 'text',
    fact_attribute: 'text',
    fact_value: 'text',
    normalized_fact: 'text',
    slot_key: 'text',
    is_negated: 'flag',
    confidence: 'text',
    confidence_score: 'number',
    verification_status: 'text',
    source_text: 'text',
    decision: 'text',
    created_knowledge_id: 'number',
    related_knowledge_id: 'number',
    detail: 'text',
    created_at: 'number',
  },
};

/** Which facts a search may show, as `matchesKnowledgeSearchOptions` has it. */
export function shownTo(opts: Required<SearchOptions>): Test[] {
  const tests: Test[] = opts.activeOnly ? [...IS_STANDING] : [];
  if (!opts.includeProvisional) tests.push(['knowledge_state', '<>', 'provisional']);
  if (!opts.includeDisputed) tests.push(['knowledge_state', '<>', 'disputed']);
  if (opts.minimumTrustScore > 0) tests.push(['trust_score', '>=', opts.minimumTrustScore]);
  if (opts.knowledgeStates.length) tests.push(['knowledge_state', 'in', opts.knowledgeStates]);
  if (opts.knowledgeClasses.length) tests.push(['knowledge_class', 'in', opts.knowledgeClasses]);
  if (opts.tags.length) tests.push(['tags', 'has', opts.tags]);
  return tests;
}

const seen = (scope: Scope, level: ScopeLevel, tests: readonly Test[] = []) =>
  select(FACTS, { scope, level, tests: [...IS_STANDING, ...tests] });

const evidenceBy = (field: keyof Evidence) => (id: number) =>
  select(EVIDENCE, { tests: [[field, '=', id]] }, { newest: true });

const auditsOf = (where: Where, limit = 10) =>
  select(AUDITS, where, { newest: true, limit: boundedLimit(limit) });

export const knowledgeReads = {
  getKnowledgeMemoryById: (id: number) => find(FACTS, { id }),
  getExistingKnowledgeMemoryIds: (ids: number[]) => existing(FACTS, ids),

  /** The last used first, and of those used in the same second the newest. */
  getActiveKnowledgeMemory: (scope: Scope) =>
    select(FACTS, { scope, tests: IS_STANDING }, { by: 'last_accessed_at', newest: true }),

  getActiveKnowledgeMemoryPaginated: (scope: Scope, options?: PaginationOptions) =>
    page(FACTS, { scope, tests: IS_STANDING }, options),

  getActiveKnowledgeCrossScope: (scope: Scope, level: ScopeLevel) => seen(scope, level),

  getKnowledgeSince: (scope: Scope, level: ScopeLevel, since: number) =>
    seen(scope, level, [['created_at', '>=', since]]),

  getKnowledgeByTimeRange: (scope: Scope, range: TimeRange) =>
    select(FACTS, { scope, tests: createdIn(range) }),

  findRetiredWithoutReason: (scope: Scope, turnIds: number[]) =>
    select(
      FACTS,
      {
        scope,
        tests: [
          ['retired_at', 'set'],
          ['retired_reason', 'null'],
          ['superseded_by_id', 'null'],
          ['source_turn_ids', 'has', turnIds],
        ],
      },
      { by: 'id', via: 'idx_km_without_reason' },
    ),

  getKnowledgeCandidateById: (id: number) => find(CANDIDATES, { id }),

  listKnowledgeCandidates: (
    scope: Scope,
    { state }: { state?: Array<Candidate['state']> } = {},
  ) => select(CANDIDATES, { scope, tests: state && [['state', 'in', state]] }, { newest: true }),

  listKnowledgeEvidenceForKnowledge: evidenceBy('knowledge_memory_id'),
  listKnowledgeEvidenceForCandidate: evidenceBy('knowledge_candidate_id'),

  getRecentKnowledgeMemoryAudits: (scope: Scope, limit?: number) =>
    auditsOf({ scope }, limit),

  getKnowledgeMemoryAuditsForKnowledge: (scope: Scope, factId: number, limit?: number) =>
    auditsOf(
      {
        scope,
        either: [
          ['created_knowledge_id', '=', factId],
          ['related_knowledge_id', '=', factId],
        ],
      },
      limit,
    ),
};

type NewFact = NewMemory & Partial<Pick<Fact, 'retired_reason'>>;

/** Stores facts and logs them, in the order given. */
export function* insertFacts(inputs: NewFact[]): Operation<Fact[]> {
  const rows = inputs.map((input) => {
    validateNewKnowledgeMemory(input);
    cleanText(input.fact, 'fact');
    const { id: _, ...row } = factRow(input, 0, dateOf(input.created_at));
    return row;
  });
  // A missing source must not leave a fact in the search index. Check each tenant
  // once, before writing anything, including on stores without a foreign key.
  const linked = rows.filter((row) => row.source_working_memory_id != null);
  for (const tenant of new Set(linked.map((row) => row.tenant_id))) {
    const local = linked.filter((row) => row.tenant_id === tenant);
    const ids = new Set(local.map((row) => row.source_working_memory_id!));
    const tests: Test[] = [['tenant_id', '=', tenant], ['id', 'in', [...ids]]];
    const found = yield* select(SUMMARIES, { tests }, { by: null, only: 'id', lock: true });
    if (found.length !== ids.size) throw new ResourceNotFoundError('Missing source working memory');
  }
  const isDated = inputs.map((input) => input.created_at != null);
  return yield* addAll(FACTS, rows, 'knowledge.created', isDated);
}

/** Writes what `patchOf` gives for each of the facts, as they were just read, and logs it. */
export const patchFacts = (
  facts: Fact[],
  patchOf: (fact: Fact) => Partial<Fact>,
): Operation<Fact[]> =>
  alterAll(FACTS, facts, patchOf, { type: 'knowledge.updated', at: nowSeconds() });

/** Those of the facts that are there, of a tenant or of all, in the order of their ids and to be changed. */
export function factsBy(
  ids: number[],
  { tenant, lock = true }: { tenant?: string; lock?: boolean } = {},
): Operation<Fact[]> {
  const tests: Test[] = [['id', 'in', ids.filter(Number.isInteger)]];
  if (tenant !== undefined) tests.push(['tenant_id', '=', tenant]);
  return select(FACTS, { tests }, { by: 'id', lock });
}

/**
 * Retires a fact, and gives it as it was. Null if there is nothing to do: the date of a fact that is
 * retired stays, and the caller's word replaces the reason of maintenance, or none, never the reverse.
 * A store that keeps no reasons gives null for one.
 */
export const retireFact = (
  id: number,
  at: number,
  reason: Fact['retired_reason'],
): Operation<Fact | null> =>
  alter(
    FACTS,
    id,
    ({ retired_at: before, retired_reason: why }) =>
      before === null || (reason === 'caller' && (why ?? 'maintenance') === 'maintenance')
        ? { retired_at: before ?? at, retired_reason: reason }
        : null,
    { type: 'knowledge.retired', at },
  );

function storeCandidates(inputs: NewCandidate[]) {
  const rows = inputs.map((input) => {
    validateNewKnowledgeCandidate(input);
    return {
      ...rowOf(CANDIDATES, input, {
        source_summary: false,
        source_turns: true,
        grounding_strength: 'weak',
        evidence_count: 0,
        trust_score: 0,
        state: 'candidate',
      }),
      created_at: dateOf(input.created_at),
    };
  });
  return addAll(CANDIDATES, rows, 'knowledge_candidate.created');
}

function storeEvidence(inputs: NewEvidence[]) {
  const rows = inputs.map((input) => {
    validateNewKnowledgeEvidence(input);
    return {
      ...rowOf(EVIDENCE, input, { is_explicit: false, explicitness_score: 0 }),
      created_at: dateOf(input.created_at),
    };
  });
  return insertAll(EVIDENCE, rows);
}

const storeFacts = (rows: NewMemory[]) =>
  insertFacts(rows.map((row) => ({ ...row, retired_reason: null })));

function* touchKnowledgeMemories(ids: number[]): Operation<void> {
  const at = nowSeconds();
  const touch = ({ access_count: count }: Fact) => ({
    last_accessed_at: at,
    access_count: count + 1,
  });
  yield* alterAll(FACTS, yield* factsBy(ids), touch, { type: 'knowledge.touched', at });
}

export const knowledgeWrites = {
  insertKnowledgeMemories: storeFacts,
  *insertKnowledgeMemory(input: NewMemory) {
    return (yield* storeFacts([input]))[0];
  },

  *updateKnowledgeMemory(id: number, input: KnowledgePatch): Operation<Fact | null> {
    const patch = given(input, UPDATABLE_KNOWLEDGE);
    const [fact = null] = yield* patchFacts(yield* factsBy([id]), () => patch);
    return fact;
  },

  *updateKnowledgeMemories(patches: ReadonlyMap<number, KnowledgePatch>): Operation<void> {
    yield* patchFacts(yield* factsBy([...patches.keys()]), ({ id }) =>
      given(patches.get(id)!, UPDATABLE_KNOWLEDGE),
    );
  },

  touchKnowledgeMemories,
  touchKnowledgeMemory: (id: number) => touchKnowledgeMemories([id]),

  *retireKnowledgeMemories(facts: Fact[], at: number): Operation<number[]> {
    const read = new Map(facts.map((fact) => [fact.id, fact]));
    const stored = yield* factsBy([...read.keys()]);
    const going = stored.filter((fact) => isAsRead(read.get(fact.id)!, fact));
    const patch = { retired_at: at, retired_reason: 'maintenance' };
    yield* alterAll(FACTS, going, () => patch, { type: 'knowledge.retired', at });
    return going.map(({ id }) => id);
  },

  *supersedeKnowledgeMemory(oldId: number, newId: number): Operation<void> {
    const old = yield* find(FACTS, { id: oldId }, { lock: true });
    const passed = new Set<number>();
    for (let next: number | null = newId; next !== null && !passed.has(next); ) {
      if (next === oldId) {
        throw new ConflictError(`Superseding knowledge ${oldId} by ${newId} would make a loop`);
      }
      passed.add(next);
      next = (yield* find(FACTS, { id: next }))?.superseded_by_id ?? null;
    }
    if (!old) return;
    const at = nowSeconds();
    yield* change<Fact>(
      FACTS,
      old,
      { superseded_by_id: newId, superseded_at: at, knowledge_state: 'superseded' },
      { type: 'knowledge.superseded', refs: { new_id: newId }, at },
    );
  },

  insertKnowledgeCandidates: storeCandidates,
  *insertKnowledgeCandidate(input: NewCandidate) {
    return (yield* storeCandidates([input]))[0];
  },

  *promoteKnowledgeCandidate(id: number, input: NewMemory) {
    const row = yield* find(CANDIDATES, { id, scope: input }, { lock: true });
    if (!row) throw new ResourceNotFoundError('Candidate not found in scope');
    if (row.promoted_knowledge_id !== null || row.state !== 'candidate')
      throw new ConflictError('Knowledge candidate already promoted');
    const [fact] = yield* storeFacts([input]);
    const patch = { promoted_knowledge_id: fact.id, state: 'provisional' } as const;
    yield* change(CANDIDATES, row, patch, {
      type: 'knowledge_candidate.promoted', refs: { knowledge_memory_id: fact.id }, at: nowSeconds(),
    });
    return fact;
  },

  *deleteExpiredKnowledgeCandidates(scope: Scope, olderThan: number): Operation<number[]> {
    const tests: Test[] = [
      ['promoted_knowledge_id', 'null'],
      ['created_at', '<', olderThan],
    ];
    const expired = yield* select(CANDIDATES, { scope, tests }, { by: null, lock: true });
    if (expired.length === 0) return [];
    expired.sort((a, b) => a.id - b.id);
    const ids = expired.map(({ id }) => id);
    // The evidence goes with its candidate, also where it speaks for a fact.
    yield* remove(EVIDENCE, { tests: [['knowledge_candidate_id', 'in', ids]] });
    yield* remove(CANDIDATES, { tests: [['id', 'in', ids]] });
    const at = nowSeconds();
    yield* recordAll(
      expired.map((before) => ({ type: 'knowledge_candidate.expired', before, at })),
    );
    return ids;
  },

  insertKnowledgeEvidenceBatch: storeEvidence,
};

/** Single rows that no event tells of. */
export const unloggedKnowledgeWrites = {
  *insertKnowledgeEvidence(input: NewEvidence) {
    return (yield* storeEvidence([input]))[0];
  },

  *insertKnowledgeMemoryAudit(input: NewAudit) {
    validateNewKnowledgeMemoryAudit(input);
    const row = {
      ...rowOf(AUDITS, input, {
        is_negated: false,
        confidence_score: 0.5,
        verification_status: 'unverified',
      }),
      created_at: dateOf(input.created_at),
    };
    return (yield* insertAll(AUDITS, [row]))[0];
  },
};
