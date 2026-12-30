import type { BeliefProgram, BeliefRead, BeliefReads, BeliefRuling } from './belief.js';
import { ConflictError } from './errors.js';
import type { MemoryScope, ScopeLevel } from './identity.js';
import type {
  ActorRef,
  HandoffQuery,
  HandoffRecord,
  NewHandoffInput,
  NewWorkClaimInput,
  WorkClaim,
  WorkClaimQuery,
  WorkItemPatch,
} from './coordination.js';
import type { RankProgram } from './ranking.js';
import type { TemporalId } from './temporal-id.js';
import type {
  MemoryEventEntityKind,
  MemoryEventQuery,
  MemoryEventRecord,
  NewMemoryEventRecord,
  NewSessionStateProjection,
  NewTemporalProjectionWatermark,
  ResolvedCut,
  SessionStateProjection,
  TemporalProjectionWatermark,
  TimelineResult,
} from './temporal.js';

/** What `updateKnowledgeMemory` takes from a patch, whatever else is in it. @experimental */
export const UPDATABLE_KNOWLEDGE = [
  'knowledge_state',
  'knowledge_class',
  'trust_score',
  'verification_status',
  'verification_notes',
  'last_verified_at',
  'next_reverification_at',
  'last_confirmed_at',
  'confirmation_count',
  'disputed_at',
  'dispute_reason',
  'contradiction_score',
  'superseded_at',
  'successful_use_count',
  'failed_use_count',
] as const satisfies ReadonlyArray<keyof KnowledgeMemory>;
/** @experimental */
export type KnowledgePatch = Partial<Pick<KnowledgeMemory, (typeof UPDATABLE_KNOWLEDGE)[number]>>;

/**
 * After how many seconds a fact is looked at again, counted from when it was stored, confirmed
 * or verified last: a trusted identity, preference or constraint, and any other.
 * @experimental
 */
export interface ReverificationCadence {
  core: number;
  other: number;
}

/**
 * Facts of a state and class that nobody has stored, confirmed, verified or read since a time,
 * and that were read so many times at most.
 * @experimental
 */
export interface IdleKind extends Pick<KnowledgeMemory, 'knowledge_state' | 'knowledge_class'> {
  before: number;
  maxReads: number;
  /** Asks only for what was heard in turns. A store that cannot tell gives the others too. */
  isGuess?: boolean;
}

/** @experimental */
export interface KnowledgeCount extends Pick<
  KnowledgeMemory,
  'knowledge_state' | 'knowledge_class'
> {
  facts: number;
  /** The sums of their trust scores and evidence counts. */
  trust: number;
  evidence: number;
}

/** All that is given has to be true of a fact. @experimental */
export interface KnowledgeFilter {
  states?: KnowledgeMemory['knowledge_state'][];
  /** Stored at this time or before. */
  madeBy?: number;
  mostEvidence?: number;
  /** Never read, and no association leads to it or from it. */
  isOrphan?: boolean;
}

/**
 * Thrown by storage adapters when an insert violates a unique constraint.
 *
 * Callers that expect duplicate-key collisions (e.g. autoDetectAssociations
 * attempting to insert an already-present edge) should catch this exact
 * class rather than sniffing error codes or messages across adapters.
 */
export class UniqueConstraintError extends ConflictError {
  readonly kind = 'UniqueConstraintError' as const;
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
  }
}
import type {
  Association,
  AssociationTargetKind,
  CompactionLog,
  ContextMonitor,
  ContextMonitorUpsert,
  KnowledgeCandidate,
  KnowledgeEvidence,
  KnowledgeMemory,
  KnowledgeMemoryAudit,
  NewAssociation,
  NewCompactionLog,
  NewKnowledgeCandidate,
  NewKnowledgeEvidence,
  NewKnowledgeMemory,
  NewKnowledgeMemoryAudit,
  NewPlaybook,
  NewPlaybookRevision,
  NewSourceDocument,
  NewWorkItem,
  NewTurn,
  NewWorkingMemory,
  PaginationOptions,
  PaginatedResult,
  Playbook,
  PlaybookRevision,
  SearchOptions,
  SearchResult,
  SourceDocument,
  SourceDocumentPatch,
  TimeRange,
  Turn,
  TurnWordQuery,
  WorkItem,
  WorkItemRange,
  WorkingMemory,
} from './types.js';
import type {
  ContextContract,
  ContextInvariant,
  ContextEscalationPolicy,
  PersistedGovernanceState,
} from './context-contract.js';

/**
 * Storage contract implemented identically by the in-memory, SQLite, and
 * Postgres adapters. Cross-cutting behavioral contracts (Phase 3 parity):
 *
 * - **Result ordering (P3).** Every list/range read has ONE canonical ordering,
 *   declared per-method below and identical across all three adapters. The
 *   default for the methods that previously diverged is `created_at ASC, then
 *   id ASC` (`id` is the stable tie-break because `created_at` may be
 *   caller-supplied and thus non-monotonic). Search methods order by `rank`
 *   DESC, then `id` ASC.
 *
 * - **Search rank (P2).** `SearchResult.rank` is in (0,1], higher = better, on
 *   every adapter (see {@link SearchResult}).
 *
 * - **Cross-scope visibility (P6).** Every `*CrossScope` read (and the
 *   cross-scope temporal reads `getKnowledgeSince`) applies the base
 *   visibility gate `shared/visibility.isBaseVisible(visibility_class, item,
 *   queryScope)` in addition to scope-level widening: an item surfaces only if
 *   it is within the requested breadth AND its visibility_class permits the
 *   reader. A `private` record never surfaces outside its own scope; a
 *   `shared_collaboration` record only within its collaboration_id; a
 *   `workspace` record only within its workspace; a `tenant` record anywhere in
 *   the tenant. This holds independent of any context `view`.
 *
 * - **Field parity (P5) / triple-sync (P8).** Every field of a contract input is
 *   persisted (including caller-supplied `created_at`), and any signature change
 *   here must be mirrored in async-storage.ts, sync-to-async.ts, and the
 *   temporal replay adapter.
 *
 * - **What a store does in its own way.** Postgres takes `recorded_at` from the clock of its
 *   server. Postgres takes a turn without text, as of a model that only calls a tool; the others
 *   refuse it. Postgres keeps about seven digits of `priority` and `trust_score`. PostgreSQL
 *   rejects fractional creation dates. Its summaries keep their original default of no expiry.
 *   SQLite and memory give new summaries a day by default. All three stores require existing
 *   parents for evidence and candidates. Other foreign keys depend on the underlying schema.
 */
export interface StorageAdapter {
  insertTurn(input: NewTurn): Turn;
  insertTurns(inputs: NewTurn[]): Turn[];
  getTurnById(id: number): Turn | null;
  getActiveTurns(scope: MemoryScope, sessionId?: string): Turn[];
  getActiveTurnsPaginated(
    scope: MemoryScope,
    options?: PaginationOptions,
  ): PaginatedResult<Turn>;
  /** Ordered `created_at` ASC, then `id` ASC (P3). */
  getTurnsByTimeRange(scope: MemoryScope, range: TimeRange): Turn[];
  searchTurns(
    scope: MemoryScope,
    query: string,
    options?: SearchOptions,
  ): SearchResult<Turn>[];
  /**
   * The last stored turns of exactly this scope, archived ones included, that
   * contain the given words. Ordered `id` DESC and never ranked, so the cost depends
   * on `limit` and not on how many turns match. Optional: without it, recall falls
   * back to `searchTurns`.
   */
  findTurnsByWords?(scope: MemoryScope, query: TurnWordQuery): Turn[];
  /**
   * The turns of exactly this scope that were stored next after a turn of a session, or before it
   * if `count` is negative. At most that many, the nearest first.
   * @experimental
   */
  getTurnsBeside?(
    scope: MemoryScope,
    turn: Pick<Turn, 'id' | 'session_id'>,
    count: number,
  ): Turn[];
  /**
   * The rulings of the tenant on any of these keys, written as in `StoreRequest`. Ordered `id` ASC.
   * Optional: without it nobody could tell what was taken back, so `getContext` recalls nothing.
   * @experimental
   */
  findRulings?(scope: MemoryScope, keys: string[]): BeliefRuling[];
  /**
   * The facts of exactly this scope that were retired without a reason, as 5.1.0 did, and that name
   * any of these ids in `source_turn_ids`. Ordered `id` ASC. Optional.
   * @experimental
   */
  findRetiredWithoutReason?(scope: MemoryScope, turnIds: number[]): KnowledgeMemory[];
  archiveTurn(id: number, archivedAt: number, compactionLogId: number): void;
  getArchivedTurnRange(
    sessionId: string,
    startId: number,
    endId: number,
    scope: MemoryScope,
  ): Turn[];

  insertWorkingMemory(input: NewWorkingMemory): WorkingMemory;
  getWorkingMemoryById(id: number): WorkingMemory | null;
  getExistingWorkingMemoryIds?(ids: number[]): number[];
  /** Ordered `created_at` ASC, then `id` ASC (P3). */
  getWorkingMemoryBySession(sessionId: string, scope: MemoryScope): WorkingMemory[];
  getActiveWorkingMemory(scope: MemoryScope, sessionId?: string): WorkingMemory[];
  getLatestWorkingMemory(scope: MemoryScope, sessionId?: string): WorkingMemory | null;
  /** Ordered `created_at` ASC, then `id` ASC (P3). */
  getWorkingMemoryByTimeRange(scope: MemoryScope, range: TimeRange): WorkingMemory[];
  expireWorkingMemory(id: number): void;
  markWorkingMemoryPromoted(id: number, knowledgeMemoryId: number): void;

  insertKnowledgeMemory(input: NewKnowledgeMemory): KnowledgeMemory;
  insertKnowledgeMemories(inputs: NewKnowledgeMemory[]): KnowledgeMemory[];
  insertKnowledgeCandidate(input: NewKnowledgeCandidate): KnowledgeCandidate;
  insertKnowledgeCandidates(inputs: NewKnowledgeCandidate[]): KnowledgeCandidate[];
  getKnowledgeCandidateById(id: number): KnowledgeCandidate | null;
  listKnowledgeCandidates(
    scope: MemoryScope,
    options?: { state?: Array<KnowledgeCandidate['state']> },
  ): KnowledgeCandidate[];
  insertKnowledgeEvidence(input: NewKnowledgeEvidence): KnowledgeEvidence;
  insertKnowledgeEvidenceBatch(inputs: NewKnowledgeEvidence[]): KnowledgeEvidence[];
  listKnowledgeEvidenceForKnowledge(knowledgeId: number): KnowledgeEvidence[];
  listKnowledgeEvidenceForCandidate(candidateId: number): KnowledgeEvidence[];
  promoteKnowledgeCandidate(
    candidateId: number,
    input: NewKnowledgeMemory,
  ): KnowledgeMemory;
  deleteExpiredKnowledgeCandidates(scope: MemoryScope, olderThan: number): number[];
  getKnowledgeMemoryById(id: number): KnowledgeMemory | null;
  getExistingKnowledgeMemoryIds?(ids: number[]): number[];
  getActiveKnowledgeMemory(scope: MemoryScope): KnowledgeMemory[];
  getActiveKnowledgeMemoryPaginated(
    scope: MemoryScope,
    options?: PaginationOptions,
  ): PaginatedResult<KnowledgeMemory>;
  /** Ordered `created_at` ASC, then `id` ASC (P3, F6(d) pinned); base visibility gate (P6). */
  getActiveKnowledgeCrossScope(scope: MemoryScope, level: ScopeLevel): KnowledgeMemory[];
  /** Ordered `created_at` ASC, then `id` ASC (P3, F6(d) pinned); base visibility gate (P6). */
  getKnowledgeSince(
    scope: MemoryScope,
    level: ScopeLevel,
    since: number,
  ): KnowledgeMemory[];
  /** Ordered `created_at` ASC, then `id` ASC (P3). */
  getKnowledgeByTimeRange(scope: MemoryScope, range: TimeRange): KnowledgeMemory[];
  searchKnowledge(
    scope: MemoryScope,
    query: string,
    options?: SearchOptions,
  ): SearchResult<KnowledgeMemory>[];
  searchKnowledgeCrossScope(
    scope: MemoryScope,
    level: ScopeLevel,
    query: string,
    options?: SearchOptions,
  ): SearchResult<KnowledgeMemory>[];
  insertKnowledgeMemoryAudit(input: NewKnowledgeMemoryAudit): KnowledgeMemoryAudit;
  getRecentKnowledgeMemoryAudits(
    scope: MemoryScope,
    limit?: number,
  ): KnowledgeMemoryAudit[];
  getKnowledgeMemoryAuditsForKnowledge(
    scope: MemoryScope,
    knowledgeId: number,
    limit?: number,
  ): KnowledgeMemoryAudit[];
  updateKnowledgeMemory(id: number, patch: KnowledgePatch): KnowledgeMemory | null;
  touchKnowledgeMemory(id: number): void;
  touchKnowledgeMemories(ids: number[]): void;
  /**
   * `caller`, the default, means that somebody took the fact back: it stays out until it is
   * said again. `maintenance` only puts it away. The reason is kept in `retired_reason`; `caller`
   * replaces `maintenance` there, and the null of a fact that an older version retired.
   * On a store with beliefs `caller` also rules in the row's scope: the claim is rejected and
   * its words are withdrawn. What was drawn from it falls at the tenant's next commit. The
   * ruling speaks as a person, so a person who says the fact again ends it and a model does not;
   * it speaks as an operator when one of those who said the fact was an operator.
   */
  retireKnowledgeMemory(
    id: number,
    retiredAt?: number,
    /** @experimental */
    options?: { reason?: 'caller' | 'maintenance' },
  ): void;
  supersedeKnowledgeMemory(oldId: number, newId: number): void;

  insertWorkItem(input: NewWorkItem): WorkItem;
  getWorkItemById(id: number): WorkItem | null;
  getExistingWorkItemIds?(ids: number[]): number[];
  /** Ordered `created_at` ASC, then `id` ASC (P3). */
  getActiveWorkItems(scope: MemoryScope): WorkItem[];
  /** Ordered `created_at` ASC, then `id` ASC (P3); base visibility gate (P6). */
  getActiveWorkItemsCrossScope(scope: MemoryScope, level: ScopeLevel): WorkItem[];
  /** Ordered `created_at` ASC, then `id` ASC (P3). */
  /** With a `status` a store may leave out the items of any other. */
  getWorkItemsByTimeRange(scope: MemoryScope, range: WorkItemRange): WorkItem[];
  /** Ordered `created_at` ASC, then `id` ASC (P3); base visibility gate (P6). */
  getWorkItemsByTimeRangeCrossScope(
    scope: MemoryScope,
    level: ScopeLevel,
    range: TimeRange,
  ): WorkItem[];
  updateWorkItemStatus(id: number, status: WorkItem['status']): void;
  updateWorkItem(
    id: number,
    patch: WorkItemPatch,
    options?: { expectedVersion?: number },
  ): WorkItem | null;
  deleteWorkItem(id: number): void;
  claimWorkItem(input: NewWorkClaimInput): WorkClaim;
  renewWorkClaim(claimId: number, actor: ActorRef, leaseSeconds?: number): WorkClaim | null;
  releaseWorkClaim(claimId: number, actor: ActorRef, reason?: string): WorkClaim | null;
  getWorkClaimById(claimId: number): WorkClaim | null;
  getActiveWorkClaim(workItemId: number): WorkClaim | null;
  listWorkClaims(scope: MemoryScope, options?: WorkClaimQuery): WorkClaim[];
  listWorkClaimsCrossScope(
    scope: MemoryScope,
    level: ScopeLevel,
    options?: WorkClaimQuery,
  ): WorkClaim[];
  /**
   * Transition every active claim in `scope` whose lease has expired
   * (`expires_at <= now`) to `expired`, writing the expiry and emitting exactly
   * one `work_claim.expired` event per claim (Phase 2.5 "reaper").
   *
   * This is the ONLY read/list-independent expiry write path besides
   * claim/renew/release. Read paths (`getActiveWorkClaim`, `listWorkClaims`,
   * `listWorkClaimsCrossScope`) compute *effective* status without writing;
   * this method is called from the maintenance pipeline to make expiry durable.
   *
   * Transactional: all expiries + their events commit atomically or not at all.
   * Returns the ids of the claims that were expired by this call.
   */
  expireStaleClaims(scope: MemoryScope, now: number): number[];
  createHandoff(input: NewHandoffInput): HandoffRecord;
  getHandoffById(handoffId: number): HandoffRecord | null;
  acceptHandoff(handoffId: number, actor: ActorRef, reason?: string): HandoffRecord | null;
  rejectHandoff(handoffId: number, actor: ActorRef, reason?: string): HandoffRecord | null;
  cancelHandoff(handoffId: number, actor: ActorRef, reason?: string): HandoffRecord | null;
  listHandoffs(scope: MemoryScope, options?: HandoffQuery): HandoffRecord[];
  listHandoffsCrossScope(
    scope: MemoryScope,
    level: ScopeLevel,
    options?: HandoffQuery,
  ): HandoffRecord[];
  /**
   * Transition every pending handoff in `scope` whose lease has expired
   * (`expires_at != null && expires_at <= now`) to `expired`, writing the expiry
   * and emitting exactly one `handoff.expired` event per handoff (Phase 2.5
   * "reaper", handoff analogue of {@link expireStaleClaims}).
   *
   * Read paths (`getHandoffById`, `listHandoffs`, `listHandoffsCrossScope`)
   * compute *effective* status without writing; this is the ONLY read/list-
   * independent expiry write path for handoffs. Called from the maintenance
   * pipeline to make handoff expiry durable.
   *
   * Transactional: all expiries + their events commit atomically or not at all.
   * Returns the ids of the handoffs that were expired by this call.
   */
  expireStaleHandoffs(scope: MemoryScope, now: number): number[];

  upsertContextMonitor(input: ContextMonitorUpsert): ContextMonitor;
  getContextMonitor(scope: MemoryScope): ContextMonitor | null;

  insertCompactionLog(input: NewCompactionLog): CompactionLog;
  getCompactionLogById(id: number): CompactionLog | null;
  getRecentCompactionLogs(scope: MemoryScope, limit?: number): CompactionLog[];

  insertPlaybook(input: NewPlaybook): Playbook;
  getPlaybookById(id: number): Playbook | null;
  getExistingPlaybookIds?(ids: number[]): number[];
  getActivePlaybooks(scope: MemoryScope): Playbook[];
  /** Ordered `created_at` ASC, then `id` ASC (P3, F6(d) pinned); base visibility gate (P6). */
  getActivePlaybooksCrossScope(scope: MemoryScope, level: ScopeLevel): Playbook[];
  searchPlaybooks(
    scope: MemoryScope,
    query: string,
    options?: SearchOptions,
  ): SearchResult<Playbook>[];
  searchPlaybooksCrossScope(
    scope: MemoryScope,
    level: ScopeLevel,
    query: string,
    options?: SearchOptions,
  ): SearchResult<Playbook>[];
  updatePlaybook(
    id: number,
    patch: {
      title?: string;
      description?: string;
      instructions?: string;
      references?: string[];
      templates?: string[];
      scripts?: string[];
      assets?: string[];
      tags?: string[];
      rationale?: string | null;
      status?: Playbook['status'];
    },
  ): Playbook | null;
  recordPlaybookUse(id: number): void;
  insertPlaybookRevision(input: NewPlaybookRevision): PlaybookRevision;
  getPlaybookRevisions(playbookId: number): PlaybookRevision[];

  insertAssociation(input: NewAssociation): Association;
  getAssociationById(id: number): Association | null;
  getAssociationsFrom(
    kind: AssociationTargetKind,
    id: number,
    scope: MemoryScope,
  ): Association[];
  getAssociationsTo(
    kind: AssociationTargetKind,
    id: number,
    scope: MemoryScope,
  ): Association[];
  /** With a `type` a store may leave out those of any other. */
  listAssociations(
    scope: MemoryScope,
    type?: Association['association_type'],
  ): Association[];
  deleteAssociation(id: number): void;

  insertMemoryEvent(input: NewMemoryEventRecord): MemoryEventRecord;
  listMemoryEvents(scope: MemoryScope, query?: MemoryEventQuery): TimelineResult;
  listMemoryEventsCrossScope(
    scope: MemoryScope,
    level: ScopeLevel,
    query?: MemoryEventQuery,
  ): TimelineResult;
  getMemoryEventsByEntity(
    scope: MemoryScope,
    entityKind: MemoryEventEntityKind,
    entityId: string,
    query?: Omit<MemoryEventQuery, 'entityKind' | 'entityId'>,
  ): TimelineResult;
  getMemoryEventsBySession(
    scope: MemoryScope,
    sessionId: string,
    query?: Omit<MemoryEventQuery, 'sessionId'>,
  ): TimelineResult;
  /**
   * What a host stored, or a version before 6.0.0, whose last state stays as it was at `updatedAt`.
   * This version stores none: `getContext().sessionState` is worked out from the session.
   */
  getSessionState(scope: MemoryScope, sessionId: string): SessionStateProjection | null;
  upsertSessionState(input: NewSessionStateProjection): SessionStateProjection;
  /** With a scope, the last event is that of its tenant, and null before the first one. */
  getTemporalWatermark(
    projectionName?: string,
    /** @experimental */
    scope?: MemoryScope,
  ): TemporalProjectionWatermark | null;
  upsertTemporalWatermark(
    input: NewTemporalProjectionWatermark,
  ): TemporalProjectionWatermark;

  insertSourceDocument(input: NewSourceDocument): SourceDocument;
  getSourceDocumentById(id: number): SourceDocument | null;
  getSourceDocumentByHash(contentHash: string, scope: MemoryScope): SourceDocument | null;
  listSourceDocuments(
    scope: MemoryScope,
    options?: PaginationOptions,
  ): PaginatedResult<SourceDocument>;
  updateSourceDocument(id: number, patch: SourceDocumentPatch): SourceDocument | null;
  getScopeConfig(scope: MemoryScope, key: string): string | null;
  setScopeConfig(scope: MemoryScope, key: string, value: string): void;

  // Context governance persistence (optional)
  getGovernanceState?(scope: MemoryScope): PersistedGovernanceState | null;
  upsertDefaultContextContract?(scope: MemoryScope, contract: ContextContract | null): void;
  upsertNamedContextContract?(
    scope: MemoryScope,
    name: string,
    contract: ContextContract,
  ): void;
  deleteNamedContextContract?(scope: MemoryScope, name: string): boolean;
  upsertContextInvariant?(scope: MemoryScope, invariant: ContextInvariant): void;
  deleteContextInvariant?(scope: MemoryScope, invariantId: string): boolean;
  upsertContextEscalationPolicy?(scope: MemoryScope, policy: ContextEscalationPolicy): void;

  // Learning that was not finished (optional)
  /**
   * Summaries of exactly this scope that no extraction has read yet, expired ones included.
   * Ordered `created_at` ASC, then `id` ASC (P3).
   * @experimental
   */
  listUnextractedWorkingMemory?(scope: MemoryScope, limit: number): WorkingMemory[];
  /** Marking twice keeps the first time. @experimental */
  markWorkingMemoryExtracted?(id: number, at: number): void;

  // The past, cut by event id (optional)
  /**
   * Which changes of the scope's tenant had begun at a time, or by an event. Each counts as a
   * whole, whatever part of it was recorded later.
   * @experimental
   */
  resolveCut?(scope: MemoryScope, at: number | { event: TemporalId }): ResolvedCut;
  /**
   * Every entity of exactly this scope as its last event up to the cut left it. Deleted ones
   * are left out. Ordered by entity id as text; `cursor` takes the last `nextCursor` and means
   * nothing else.
   * @experimental
   */
  listEntitiesAt?(
    scope: MemoryScope,
    kind: MemoryEventEntityKind,
    cut: TemporalId,
    page?: PaginationOptions,
  ): PaginatedResult<Record<string, unknown>>;

  // Beliefs (optional)
  /**
   * Runs the program in one transaction that locks the tenant's head first. A throw, in the
   * program or in the store, leaves nothing behind.
   * @experimental
   */
  runBeliefProgram?<T>(program: BeliefProgram<T>, scope: MemoryScope): T;
  /**
   * Answers one question about the beliefs of a tenant as they are now, and changes nothing: it
   * takes no lock and gives no fact its node.
   * @experimental
   */
  readBeliefs?(request: BeliefRead, scope: MemoryScope): BeliefReads[BeliefRead['op']];

  // Exports (optional)
  /**
   * Signs each text for the tenant, with a secret that belongs to the store and never leaves it, so
   * that the store knows its own exports again. Null if it has none. Writes nothing.
   * @experimental
   */
  sign?(scope: MemoryScope, texts: string[]): string[] | null;

  // Bounded reads (optional)
  /**
   * Runs the program on the facts that `getActiveKnowledgeCrossScope` would list, or
   * `getActiveKnowledgeMemory` for the level `scope`. Without it all of them are loaded.
   * @experimental
   */
  runRankProgram?<T>(scope: MemoryScope, level: ScopeLevel, program: RankProgram<T>): T;
  /**
   * Standing facts to look at again, the longest due first: on their `next_reverification_at`
   * or, when they have none, on the day that the cadence gives. Never one with `NEVER_JUDGED`.
   * @experimental
   */
  listDueKnowledge?(
    scope: MemoryScope,
    cadence: ReverificationCadence,
    now: number,
    limit: number,
  ): KnowledgeMemory[];
  /**
   * Some of the standing facts that are not due, and whose `next_reverification_at` is not the day
   * that the cadence gives.
   * @experimental
   */
  listMisdatedKnowledge?(
    scope: MemoryScope,
    cadence: ReverificationCadence,
    now: number,
    limit: number,
  ): KnowledgeMemory[];
  /**
   * Standing facts of a kind that were not stored on purpose, the longest unused first: those
   * behind the one given.
   * @experimental
   */
  listIdleKnowledge?(
    scope: MemoryScope,
    kind: IdleKind,
    after: KnowledgeMemory | null,
    limit: number,
  ): KnowledgeMemory[];
  /** The standing facts of each state and class, taken together. @experimental */
  countKnowledge?(scope: MemoryScope): KnowledgeCount[];
  /** The standing facts that a filter leaves, the last used first. @experimental */
  filterKnowledge?(
    scope: MemoryScope,
    filter: KnowledgeFilter,
    limit?: number,
  ): KnowledgeMemory[];
  /** Updates several facts at once. @experimental */
  updateKnowledgeMemories?(patches: ReadonlyMap<number, KnowledgePatch>): void;
  /**
   * Retires facts for `maintenance`, all at once, and gives the ids of those that it retired. One
   * that no longer stands, or that somebody has judged, said or used since it was read, is left.
   * @experimental
   */
  retireKnowledgeMemories?(facts: KnowledgeMemory[], retiredAt: number): number[];
  /**
   * Looks at so many associations behind the cursor, and gives those of which an end is gone.
   * @experimental
   */
  listBrokenAssociations?(
    scope: MemoryScope,
    page: { cursor: number; limit: number },
  ): PaginatedResult<Association>;

  transaction<T>(fn: () => T): T;
  close(): void;
}
