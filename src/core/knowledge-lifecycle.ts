import { isKept } from '../adapters/shared/input.js';
import type { MaintenancePolicy } from '../contracts/policy.js';
import { DEFAULT_MAINTENANCE_POLICY } from '../contracts/policy.js';
import type { IdleKind, ReverificationCadence } from '../contracts/storage.js';
import { KNOWLEDGE_CLASSES, KNOWLEDGE_STATES, type KnowledgeMemory } from '../contracts/types.js';

function daysToSeconds(days: number): number {
  return Math.max(0, Math.floor(days * 24 * 60 * 60));
}

export function resolveMaintenancePolicy(policy?: MaintenancePolicy): Required<MaintenancePolicy> {
  return {
    ...DEFAULT_MAINTENANCE_POLICY,
    ...policy,
    classRetentionOverrides: {
      ...DEFAULT_MAINTENANCE_POLICY.classRetentionOverrides,
      ...(policy?.classRetentionOverrides ?? {}),
    },
  };
}

export function isTrustedCoreKnowledge(knowledge: Judged): boolean {
  return (
    knowledge.knowledge_state === 'trusted' &&
    ['identity', 'preference', 'constraint'].includes(knowledge.knowledge_class)
  );
}

function outcomeRetentionBonusDays({
  knowledge_class: held,
  successful_use_count: successes = 0,
  failed_use_count: failures = 0,
}: Judged & Partial<Uses>): number {
  if (held === 'strategy') return Math.min(180, successes * 30);
  if (held === 'anti_pattern') return Math.min(365, failures * 45);
  return held === 'procedure' ? Math.min(90, successes * 15) : 0;
}

type Judged = Pick<KnowledgeMemory, 'knowledge_state' | 'knowledge_class'>;
type Uses = Pick<KnowledgeMemory, 'successful_use_count' | 'failed_use_count'>;

export function getKnowledgeRetentionDays(
  knowledge: Judged & Partial<Uses>,
  policy: Required<MaintenancePolicy>,
): number {
  if (knowledge.knowledge_state === 'provisional') {
    return policy.provisionalRetentionDays;
  }
  if (knowledge.knowledge_state === 'disputed') {
    return policy.disputedRetentionDays;
  }
  if (isTrustedCoreKnowledge(knowledge)) {
    return Math.max(
      policy.trustedCoreRetentionDays,
      policy.classRetentionOverrides[knowledge.knowledge_class] ?? policy.trustedCoreRetentionDays,
    );
  }
  return (
    (policy.classRetentionOverrides[knowledge.knowledge_class] ??
      policy.knowledgeStaleAfterSeconds / 86400) + outcomeRetentionBonusDays(knowledge)
  );
}

export function getLifecycleReferenceTime(knowledge: KnowledgeMemory): number {
  return Math.max(
    knowledge.last_confirmed_at ?? 0,
    knowledge.last_verified_at ?? 0,
    knowledge.last_accessed_at ?? 0,
    knowledge.created_at,
  );
}

const livedBy = (fact: KnowledgeMemory): string =>
  JSON.stringify([
    ...[fact.knowledge_state, fact.knowledge_class, fact.verification_notes],
    ...[fact.evidence_count, fact.access_count, getLifecycleReferenceTime(fact)],
  ]);

/** Whether a fact stands, and nobody has judged, said or used it since it was read. */
export const isAsRead = (read: KnowledgeMemory, stored?: KnowledgeMemory | null): boolean =>
  stored?.retired_at === null &&
  stored.superseded_by_id === null &&
  livedBy(read) === livedBy(stored);

export const cadenceOf = (policy: Required<MaintenancePolicy>): ReverificationCadence => ({
  core: daysToSeconds(policy.trustedCoreRetentionDays),
  other: daysToSeconds(policy.reverificationCadenceDays),
});

export function computeNextReverificationAt(
  knowledge: KnowledgeMemory,
  cadence: ReverificationCadence,
): number | null {
  if (knowledge.knowledge_state === 'retired' || knowledge.knowledge_state === 'superseded') {
    return null;
  }
  const anchor = Math.max(
    knowledge.last_confirmed_at ?? 0,
    knowledge.last_verified_at ?? 0,
    knowledge.created_at,
  );
  return anchor + (isTrustedCoreKnowledge(knowledge) ? cadence.core : cadence.other);
}

const PASSING_CLASSES = ['project_fact', 'episodic_fact', 'procedure'];

/**
 * Whether a fact goes away with time, once it is old and hardly anybody has read it. The row of a
 * candidate does not say whether it is a guess or what 5.1.0 made of a trusted fact with time, so
 * it goes by its class, as it did there.
 */
function isPassing(knowledge: Judged & Partial<Pick<KnowledgeMemory, 'verification_notes'>>) {
  if (isKept({ verification_notes: null, ...knowledge })) return false;
  const isUnsure = ['provisional', 'disputed'].includes(knowledge.knowledge_state);
  return isUnsure || PASSING_CLASSES.includes(knowledge.knowledge_class);
}

export function isOver(
  knowledge: KnowledgeMemory,
  policy: Required<MaintenancePolicy>,
  now: number,
): boolean {
  return (
    isPassing(knowledge) &&
    now - getLifecycleReferenceTime(knowledge) >
      daysToSeconds(getKnowledgeRetentionDays(knowledge, policy)) &&
    knowledge.access_count <= policy.minKnowledgeAccessCount
  );
}

/** The kinds of facts that `isOver` holds for, or would hold for if a guess were provisional. */
export function idleKinds(policy: Required<MaintenancePolicy>, now: number): IdleKind[] {
  const kinds = KNOWLEDGE_CLASSES.flatMap((held) => [
    ...KNOWLEDGE_STATES.map((state) => ({ state, isGuess: false, held })),
    { state: 'provisional' as const, isGuess: true, held },
  ]);
  return kinds.flatMap(({ state, isGuess, held }) => {
    const kind = { knowledge_state: state, knowledge_class: held };
    if (!isPassing(kind)) return [];
    const before = now - daysToSeconds(getKnowledgeRetentionDays(kind, policy));
    const maxReads = policy.minKnowledgeAccessCount;
    return [
      { ...kind, before, maxReads, ...(isGuess && { knowledge_state: 'candidate', isGuess }) },
    ];
  });
}
