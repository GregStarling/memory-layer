import { normalizeScope } from '../../../contracts/identity.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../../../contracts/types.js';
import type { Table, Test } from '../domain/port.js';
import { rowOf, SCOPE_COLUMNS } from '../domain/rows.js';

export const FACTS: Table<KnowledgeMemory> = {
  name: 'knowledge_memory',
  order: 'created_at',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    fact: 'text',
    fact_type: 'text',
    knowledge_state: 'text',
    knowledge_class: 'text',
    fact_subject: 'text',
    fact_attribute: 'text',
    fact_value: 'text',
    normalized_fact: 'text',
    slot_key: 'text',
    is_negated: 'flag',
    source: 'text',
    confidence: 'text',
    confidence_score: 'number',
    grounding_strength: 'text',
    evidence_count: 'number',
    trust_score: 'number',
    verification_status: 'text',
    verification_notes: 'text',
    last_verified_at: 'number',
    next_reverification_at: 'number',
    last_confirmed_at: 'number',
    confirmation_count: 'number',
    source_system_id: 'text',
    source_scope_id: 'text',
    source_collaboration_id: 'text',
    source_working_memory_id: 'number',
    source_turn_ids: 'numbers',
    successful_use_count: 'number',
    failed_use_count: 'number',
    disputed_at: 'number',
    dispute_reason: 'text',
    contradiction_score: 'number',
    superseded_at: 'number',
    superseded_by_id: 'number',
    retired_at: 'number',
    retired_reason: 'text',
    visibility_class: 'text',
    valid_from: 'number',
    valid_until: 'number',
    rationale: 'text',
    tags: 'list',
    created_at: 'number',
    last_accessed_at: 'number',
    access_count: 'number',
    schema_version: 'number',
  },
};

/** Neither replaced nor retired. */
export const IS_STANDING: readonly Test[] = [
  ['superseded_by_id', 'null'],
  ['retired_at', 'null'],
];

/** The row of a new fact. */
export function factRow(
  input: NewKnowledgeMemory & Partial<Pick<KnowledgeMemory, 'retired_reason'>>,
  id: number,
  createdAt: number,
): KnowledgeMemory {
  const { system_id, scope_id, collaboration_id } = normalizeScope(input);
  return {
    ...rowOf(FACTS, input, {
      visibility_class: 'private',
      knowledge_state: 'trusted',
      knowledge_class: 'project_fact',
      is_negated: false,
      confidence_score: 0.5,
      grounding_strength: 'moderate',
      evidence_count: Math.max(1, input.source_turn_ids?.length ?? 0),
      trust_score: input.confidence_score ?? 0.5,
      verification_status: 'unverified',
      confirmation_count: 0,
      source_system_id: system_id,
      source_scope_id: scope_id,
      source_collaboration_id: collaboration_id,
      source_turn_ids: [],
      successful_use_count: 0,
      failed_use_count: 0,
      contradiction_score: 0,
      tags: [],
    }),
    id,
    superseded_by_id: null,
    created_at: createdAt,
    last_accessed_at: createdAt,
    access_count: 1,
    schema_version: 1,
  } as KnowledgeMemory;
}
