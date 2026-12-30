/**
 * The input fields of the storage contract that operations have no short name for,
 * each with a generator. The types are taken from the contract, so a field added to
 * an input there is a type error here until it is generated too. An editor shows it, and
 * so does tsc with a config that includes tests; the tsconfig.json of the project does not.
 *
 * coverage.test.ts drops each of these fields and shows that the comparison notices.
 */
import type { ContextContract, ContextEscalationPolicy, ContextInvariant } from '../../contracts/context-contract.js';
import type { NewHandoffInput, NewWorkClaimInput, WorkItemPatch } from '../../contracts/coordination.js';
import type { NormalizedMemoryScope } from '../../contracts/identity.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type { NewMemoryEventRecord, NewSessionStateProjection, NewTemporalProjectionWatermark } from '../../contracts/temporal.js';
import {
  COMPACTION_STATES, COMPACTION_TRIGGERS, EVIDENCE_SOURCE_TYPES, FACT_CONFIDENCES, FACT_SOURCES, FACT_TYPES, GROUNDING_STRENGTHS, KNOWLEDGE_AUDIT_DECISIONS,
  KNOWLEDGE_CLASSES, SUPPORT_POLARITIES, TURN_ROLES, VERIFICATION_STATUSES, WORK_ITEM_KINDS,
} from '../../contracts/types.js';
import type {
  ContextMonitorUpsert, NewAssociation, NewCompactionLog, NewKnowledgeCandidate, NewKnowledgeEvidence, NewKnowledgeMemory, NewKnowledgeMemoryAudit, NewPlaybook,
  NewPlaybookRevision, NewSourceDocument, NewTurn, NewWorkingMemory, NewWorkItem,
} from '../../contracts/types.js';
import type { Rng } from './kit.js';

/** Every history starts here. Written times are offsets in seconds from it. */
export const T0 = 1_700_000_000;

/** The fields that operations have a name of their own for, by the storage method they are given to. */
export const NAMED = {
  insertTurn: ['session_id', 'role', 'content', 'priority', 'token_estimate', 'created_at'],
  insertWorkingMemory: ['session_id', 'summary', 'topic_tags', 'turn_id_start', 'turn_id_end', 'expires_at'],
  insertCompactionLog: ['session_id', 'turn_id_start', 'turn_id_end', 'working_memory_id', 'model_call_made', 'error', 'created_at'],
  insertKnowledgeMemory: [
    'fact', 'fact_type', 'knowledge_state', 'knowledge_class', 'visibility_class', 'trust_score', 'tags', 'created_at', 'valid_from', 'valid_until', 'slot_key', 'rationale', 'is_negated',
    'source_turn_ids', 'source_working_memory_id', 'retired_at', 'superseded_at',
  ],
  updateKnowledgeMemory: ['knowledge_state', 'trust_score', 'verification_notes', 'confirmation_count', 'disputed_at', 'successful_use_count'],
  insertKnowledgeCandidate: ['working_memory_id', 'fact', 'trust_score', 'created_at', 'promoted_knowledge_id'],
  insertKnowledgeEvidence: ['knowledge_memory_id', 'knowledge_candidate_id', 'working_memory_id', 'turn_id', 'excerpt', 'created_at'],
  insertKnowledgeMemoryAudit: ['working_memory_id', 'fact', 'created_knowledge_id', 'related_knowledge_id', 'created_at'],
  insertWorkItem: ['session_id', 'visibility_class', 'title', 'detail', 'status', 'source_working_memory_id', 'created_at'],
  updateWorkItem: ['title', 'detail', 'status', 'visibility_class'],
  claimWorkItem: ['work_item_id', 'actor', 'session_id', 'lease_seconds', 'visibility_class', 'claimed_at'],
  createHandoff: ['work_item_id', 'from_actor', 'to_actor', 'session_id', 'summary', 'context_bundle_ref', 'expires_at', 'visibility_class', 'created_at'],
  insertPlaybook: ['visibility_class', 'title', 'instructions', 'tags', 'status', 'source_working_memory_id', 'created_at'],
  updatePlaybook: ['title', 'instructions', 'status', 'rationale'],
  insertPlaybookRevision: ['playbook_id', 'instructions', 'created_at'],
  insertAssociation: ['visibility_class', 'source_kind', 'source_id', 'target_kind', 'target_id', 'association_type', 'confidence', 'created_at'],
  upsertSessionState: ['session_id', 'currentObjective', 'updatedAt'],
  insertSourceDocument: ['title', 'content_hash'],
  updateSourceDocument: ['status', 'fact_count', 'processed_at', 'content_hash'],
  upsertContextMonitor: ['active_turn_count'],
  upsertNamedContextContract: ['tokenBudget'],
  upsertContextInvariant: ['id', 'title', 'instruction'],
  insertMemoryEvent: ['session_id', 'entity_kind', 'entity_id', 'event_type', 'created_at'],
  upsertTemporalWatermark: ['projection_name', 'last_event_id'],
} as const satisfies Partial<Record<keyof StorageAdapter, readonly string[]>>;

/** What is left of an input without its scope and the fields that have a name of their own. */
type Rest<Input, Method extends keyof typeof NAMED> = Omit<Input, keyof NormalizedMemoryScope | (typeof NAMED)[Method][number]>;
type Nothing<T> = [keyof T] extends [never] ? true : never;
export type Makers<T> = { readonly [K in keyof T]-?: (rng: Rng) => Exclude<T[K], undefined> };

export type TurnRest = Rest<NewTurn, 'insertTurn'>;
export type SummaryRest = Rest<NewWorkingMemory, 'insertWorkingMemory'>;
export type LogRest = Rest<NewCompactionLog, 'insertCompactionLog'>;
export type FactRest = Rest<NewKnowledgeMemory, 'insertKnowledgeMemory'>;
export type FactPatchRest = Rest<Parameters<StorageAdapter['updateKnowledgeMemory']>[1], 'updateKnowledgeMemory'>;
export type CandidateRest = Rest<NewKnowledgeCandidate, 'insertKnowledgeCandidate'>;
export type EvidenceRest = Rest<NewKnowledgeEvidence, 'insertKnowledgeEvidence'>;
export type AuditRest = Rest<NewKnowledgeMemoryAudit, 'insertKnowledgeMemoryAudit'>;
export type WorkRest = Rest<NewWorkItem, 'insertWorkItem'>;
export type PlaybookRest = Rest<NewPlaybook, 'insertPlaybook'>;
export type PlaybookPatchRest = Rest<Parameters<StorageAdapter['updatePlaybook']>[1], 'updatePlaybook'>;
export type RevisionRest = Rest<NewPlaybookRevision, 'insertPlaybookRevision'>;
export type LinkRest = Rest<NewAssociation, 'insertAssociation'>;
export type StateRest = Rest<NewSessionStateProjection, 'upsertSessionState'>;
export type DocRest = Rest<NewSourceDocument, 'insertSourceDocument'>;
export type MonitorRest = Rest<ContextMonitorUpsert, 'upsertContextMonitor'>;
export type ContractRest = Rest<ContextContract, 'upsertNamedContextContract'>;
export type InvariantRest = Rest<ContextInvariant, 'upsertContextInvariant'>;
export type EventRest = Rest<NewMemoryEventRecord, 'insertMemoryEvent'>;
export type WatermarkRest = Rest<NewTemporalProjectionWatermark, 'upsertTemporalWatermark'>;
/** These have names for all their fields, which a new one would end. */
export const NOTHING_LEFT: [
  Nothing<Rest<NewWorkClaimInput, 'claimWorkItem'>>, Nothing<Rest<NewHandoffInput, 'createHandoff'>>, Nothing<Rest<WorkItemPatch, 'updateWorkItem'>>,
  Nothing<Rest<Parameters<StorageAdapter['updateSourceDocument']>[1], 'updateSourceDocument'>>,
] = [true, true, true, true];

const from = <T>(items: readonly T[]) => (rng: Rng): T => rng.pick(items);
/** Mostly short words. The last one has what tends to break quoting and encoding. */
const text = from(['a', 'b', 'c d', 'é "x\'']);
const texts = from([['a'], ['b', 'a'], ['é "x\'', 'c d']]);
const time = (rng: Rng): number => T0 + rng.pick([0, 1, 2, -5, 3600]);
const share = from([0, 0.25, 0.75, 1]);
const count = (rng: Rng): number => rng.int(9);
const yes = from([true, false]);
const orNull = <T>(make: (rng: Rng) => T) => (rng: Rng): T | null => (rng.chance(0.2) ? null : make(rng));

export const TURN: Makers<TurnRest> = { actor: text };
export const SUMMARY: Makers<SummaryRest> = {
  key_entities: texts, turn_count: count, compaction_trigger: from(COMPACTION_TRIGGERS),
  episode_recap: orNull((rng) => ({
    objective: text(rng), actions: texts(rng), outcomes: texts(rng), artifacts: texts(rng), unresolvedItems: texts(rng), sourceType: rng.pick(['episodic', 'mixed'] as const),
    sources: [{ type: 'turn' as const, id: 1, excerpt: rng.pick([null, 'a']) }],
  })),
};
export const LOG: Makers<LogRest> = {
  trigger_type: from(COMPACTION_TRIGGERS), turns_compacted: count, tokens_compacted_estimate: count, active_turn_count_before: count, active_turn_count_after: count, duration_ms: count,
};
export const FACT: Makers<FactRest> = {
  fact_subject: orNull(text), fact_attribute: orNull(text), fact_value: orNull(text), normalized_fact: orNull(text), source: from(FACT_SOURCES), confidence: from(FACT_CONFIDENCES),
  confidence_score: share, grounding_strength: from(GROUNDING_STRENGTHS), evidence_count: count, verification_status: from(VERIFICATION_STATUSES), verification_notes: orNull(text),
  last_verified_at: orNull(time), next_reverification_at: orNull(time), last_confirmed_at: orNull(time), confirmation_count: count, source_system_id: orNull(text), source_scope_id: orNull(text),
  source_collaboration_id: orNull(text), successful_use_count: count, failed_use_count: count, disputed_at: orNull(time), dispute_reason: orNull(text), contradiction_score: share,
};
export const FACT_PATCH: Makers<FactPatchRest> = {
  knowledge_class: from(KNOWLEDGE_CLASSES), verification_status: from(VERIFICATION_STATUSES), last_verified_at: orNull(time), next_reverification_at: orNull(time), last_confirmed_at: orNull(time),
  dispute_reason: orNull(text), contradiction_score: share, superseded_at: orNull(time), failed_use_count: count,
};
export const CANDIDATE: Makers<CandidateRest> = {
  fact_type: from(FACT_TYPES), knowledge_class: from(KNOWLEDGE_CLASSES), normalized_fact: text, slot_key: orNull(text), confidence: from(FACT_CONFIDENCES), source_summary: yes, source_turns: yes,
  grounding_strength: from(GROUNDING_STRENGTHS), evidence_count: count, state: from(['candidate', 'provisional'] as const),
};
export const EVIDENCE: Makers<EvidenceRest> = {
  source_type: from(EVIDENCE_SOURCE_TYPES), support_polarity: from(SUPPORT_POLARITIES), speaker_role: orNull(from(TURN_ROLES)), actor: orNull(text), start_offset: orNull(count), end_offset: orNull(count),
  is_explicit: yes, explicitness_score: share, outcome: from(['success', 'failure', 'neutral', null] as const),
};
export const AUDIT: Makers<AuditRest> = {
  fact_type: from(FACT_TYPES), fact_subject: orNull(text), fact_attribute: orNull(text), fact_value: orNull(text), normalized_fact: orNull(text), slot_key: orNull(text), is_negated: yes,
  confidence: from(FACT_CONFIDENCES), confidence_score: share, verification_status: from(VERIFICATION_STATUSES), source_text: orNull(text), decision: from(KNOWLEDGE_AUDIT_DECISIONS), detail: orNull(text),
};
export const WORK: Makers<WorkRest> = { kind: from(WORK_ITEM_KINDS) };
export const PLAYBOOK: Makers<PlaybookRest> = {
  description: text, references: texts, templates: texts, scripts: texts, assets: texts, rationale: orNull(text), source_session_id: orNull(from(['s1', 's2'])),
};
export const PLAYBOOK_PATCH: Makers<PlaybookPatchRest> = { description: text, references: texts, templates: texts, scripts: texts, assets: texts, tags: texts };
export const REVISION: Makers<RevisionRest> = { revision_reason: text, source_session_id: orNull(from(['s1', 's2'])) };
export const LINK: Makers<LinkRest> = { provenance: from(['extracted', 'inferred', 'ambiguous'] as const), auto_generated: yes };
export const STATE: Makers<StateRest> = {
  blockers: texts, assumptions: texts, pendingDecisions: texts, activeTools: texts, recentOutputs: texts, source_event_id: orNull(from([1, '2'])),
};
export const DOC: Makers<DocRest> = {
  mime_type: from(['text/plain', 'text/html']), url: orNull(from(['http://localhost/a'])), metadata: from<Record<string, string>>([{}, { a: 'b' }, { 'é "x\'': '1' }]), status: from(['pending', 'processed', 'failed'] as const),
  token_estimate: count,
};
export const MONITOR: Makers<MonitorRest> = { compaction_state: from(COMPACTION_STATES), last_compaction_at: orNull(time), active_token_estimate: count, compaction_score: share };
export const CONTRACT: Makers<ContractRest> = {
  name: text, view: from(['local_only', 'workspace_shared'] as const), crossScopeLevel: from(['scope', 'tenant'] as const), maxKnowledgeItems: count, maxRecentSummaries: count,
  knowledgeClasses: from([['identity' as const], ['procedure' as const, 'strategy' as const]]), minimumTrustScore: share, includeCoordinationState: yes,
};
export const INVARIANT: Makers<InvariantRest> = { severity: from(['critical', 'important', 'advisory'] as const), scopeLevel: from(['scope', 'workspace', 'tenant'] as const) };
export const POLICY: Makers<ContextEscalationPolicy> = {
  defaultDecision: from(['allow', 'review', 'deny'] as const), byChange: from([{}, { widen_scope: 'deny' as const }]), maxView: from(['local_only', 'workspace_shared'] as const),
  maxScopeLevel: from(['scope', 'tenant'] as const), maxTokenBudget: count, minimumAllowedTrustScore: share,
};
export const EVENT: Makers<EventRest> = {
  actor_id: orNull(text), actor_kind: orNull(from(['agent', 'human'])), actor_system_id: orNull(text), actor_display_name: orNull(text), actor_metadata: orNull(from([{ a: 1 }, { b: [null, 'é'] }])),
  // The visibility of an event is that of the thing in its payload.
  payload: from<Record<string, unknown>>([{}, { after: { visibility_class: 'tenant', note: 'a' } }, { after: { visibility_class: 'workspace' } }]), causation_id: orNull(text), correlation_id: orNull(text),
};
export const WATERMARK: Makers<WatermarkRest> = { updated_at: time, cutover_at: orNull(time), metadata: orNull(from([{ a: 1 }, { b: { c: null } }])) };

/** The rest, by the storage method it is given to. */
export const REST: { readonly [Method in keyof typeof NAMED]?: object } = {
  insertTurn: TURN, insertWorkingMemory: SUMMARY, insertCompactionLog: LOG, insertKnowledgeMemory: FACT, updateKnowledgeMemory: FACT_PATCH, insertKnowledgeCandidate: CANDIDATE,
  insertKnowledgeEvidence: EVIDENCE, insertKnowledgeMemoryAudit: AUDIT, insertWorkItem: WORK, insertPlaybook: PLAYBOOK, updatePlaybook: PLAYBOOK_PATCH, insertPlaybookRevision: REVISION,
  insertAssociation: LINK, upsertSessionState: STATE, insertSourceDocument: DOC, upsertContextMonitor: MONITOR, upsertNamedContextContract: CONTRACT, upsertContextInvariant: INVARIANT,
  insertMemoryEvent: EVENT, upsertTemporalWatermark: WATERMARK,
};

/** Some of the fields, or with a `chance` of 1 all of them. */
export function some<T>(rng: Rng, makers: Makers<T>, chance = 0.25): Partial<T> {
  const picked = (Object.keys(makers) as Array<keyof T>).filter(() => rng.chance(chance));
  return Object.fromEntries(picked.map((key) => [key, makers[key](rng)])) as Partial<T>;
}
