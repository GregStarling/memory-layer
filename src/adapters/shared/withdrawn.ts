import type { Ref } from '../../contracts/belief.js';
import type { KnowledgeEvidence, KnowledgeMemory } from '../../contracts/types.js';

/** The turns a fact came from. A derived fact names other facts in their place. */
export const turnsBehind = (fact: KnowledgeMemory): number[] =>
  fact.fact_subject?.startsWith('derived:') ? [] : fact.source_turn_ids;

/** Where a fact was said: the stretches that evidence was found in, or else the whole of its turns. */
export function wordsBehind(fact: KnowledgeMemory, evidence: KnowledgeEvidence[]): Ref[] {
  const stretches = evidence.flatMap(
    ({ turn_id: id, start_offset: start, end_offset: end, support_polarity }) =>
      id === null || support_polarity !== 'supports'
        ? []
        : [{ kind: 'turn' as const, id, ...(start !== null && end !== null && { start, end }) }],
  );
  stretches.sort((a, b) => a.id - b.id);
  return stretches.length > 0 ? stretches : turnsBehind(fact).map((id) => ({ kind: 'turn', id }));
}
