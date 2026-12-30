import type { MemoryScope, NormalizedMemoryScope } from '../contracts/identity.js';
import type { ContextPolicy } from '../contracts/policy.js';
import type { KnowledgeMemory, SearchOptions, SearchResult } from '../contracts/types.js';
import { boundedLimit, isKept } from '../adapters/shared/input.js';

const tokenize = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];

/** The words that link a fact to what is being worked on. */
export const relevantWords = (texts: string[]): ReadonlySet<string> =>
  new Set(texts.flatMap(tokenize));

/** Which part of the words of a fact is among the relevant ones, from 0 to 1. */
export function objectiveLink(fact: string, relevant: ReadonlySet<string>): number {
  if (relevant.size === 0) return 0;
  const words = new Set(tokenize(fact));
  let matches = 0;
  for (const word of words) if (relevant.has(word)) matches += 1;
  return matches === 0 ? 0 : matches / words.size;
}

/** How lately and how often a fact was used, each from 0 to 1. */
export function usageScores(
  {
    last_accessed_at: usedAt,
    access_count: uses,
  }: Pick<KnowledgeMemory, 'last_accessed_at' | 'access_count'>,
  now: number,
): { recencyScore: number; importanceScore: number } {
  return {
    recencyScore: usedAt > 0 ? 1 / (1 + Math.max(0, now - usedAt) / 86400) : 0,
    importanceScore: Math.min(1, uses / 10),
  };
}

/** Similarities as shares of the best one, or of 1 if that is more. */
export function normalizeSemanticRanks(
  results: Array<{ knowledgeMemoryId: number; similarity: number }>,
): Map<number, number> {
  const highest = results.reduce((best, { similarity }) => Math.max(best, similarity), 1);
  return new Map(
    results.map(({ knowledgeMemoryId, similarity }) => [knowledgeMemoryId, similarity / highest]),
  );
}

/** What the score reads of a fact, or of the best that a cell could hold. */
export type RankedKnowledge = MemoryScope &
  Pick<
    KnowledgeMemory,
    | 'knowledge_state'
    | 'knowledge_class'
    | 'trust_score'
    | 'evidence_count'
    | 'contradiction_score'
    | 'verification_notes'
  >;

const DEFAULT_CLASS_IMPORTANCE: Record<KnowledgeMemory['knowledge_class'], number> = {
  identity: 1,
  constraint: 0.95,
  preference: 0.85,
  strategy: 0.8,
  procedure: 0.75,
  project_fact: 0.6,
  episodic_fact: 0.4,
  anti_pattern: 0.45,
};

export function getClassImportanceScore(
  knowledge: Pick<KnowledgeMemory, 'knowledge_class'>,
  policy?: Pick<Required<ContextPolicy>, 'classImportanceOverrides'>,
): number {
  const held = knowledge.knowledge_class;
  return policy?.classImportanceOverrides?.[held] ?? DEFAULT_CLASS_IMPORTANCE[held] ?? 0.5;
}

export function getEvidenceDensityScore(
  knowledge: Pick<KnowledgeMemory, 'evidence_count'>,
  policy: Pick<Required<ContextPolicy>, 'evidenceSaturationCount'>,
): number {
  return Math.min(1, knowledge.evidence_count / Math.max(1, policy.evidenceSaturationCount));
}

export function getScopeRelationScore(
  current: MemoryScope,
  candidate: MemoryScope,
  policy: Pick<
    Required<ContextPolicy>,
    'collaborationScopeScore' | 'systemScopeScore' | 'tenantScopeScore'
  >,
): number {
  if (candidate.tenant_id !== current.tenant_id) return 0;
  const collaboration = current.collaboration_id ?? '';
  const isOwn =
    candidate.system_id === current.system_id &&
    candidate.workspace_id === (current.workspace_id ?? 'default') &&
    candidate.collaboration_id === collaboration &&
    candidate.scope_id === current.scope_id;
  if (isOwn) return 1;
  if (collaboration.length > 0 && candidate.collaboration_id === collaboration) {
    return policy.collaborationScopeScore;
  }
  return candidate.system_id === current.system_id
    ? policy.systemScopeScore
    : policy.tenantScopeScore;
}

export function getLineageScore(currentScopeId: string, candidateScopeId: string): number {
  if (currentScopeId === candidateScopeId) return 1;
  const split = (value: string) => value.split(/[/:>|]/g).filter(Boolean);
  const currentParts = split(currentScopeId);
  const candidateParts = split(candidateScopeId);
  let shared = 0;
  while (
    shared < currentParts.length &&
    shared < candidateParts.length &&
    currentParts[shared] === candidateParts[shared]
  ) {
    shared += 1;
  }
  if (shared === 0) return 0;
  return shared / Math.max(currentParts.length, candidateParts.length);
}

/**
 * Whether a context without a view shows what this scope shares: the scope itself, one of the
 * same collaboration, or one whose name is close.
 */
export function isNearby(
  item: MemoryScope,
  scope: NormalizedMemoryScope,
  minimumLineageScore: number,
): boolean {
  return (
    item.scope_id === scope.scope_id ||
    (scope.collaboration_id.length > 0 && item.collaboration_id === scope.collaboration_id) ||
    getLineageScore(scope.scope_id, item.scope_id) >= minimumLineageScore
  );
}

/**
 * Blend the retrieval signals into a single ranking score.
 *
 * `lexicalScore` and `semanticScore` are expected in [0,1], higher = better, so
 * the weighted blend is comparable across storage backends (Phase 3.2 P2). The
 * lexical dimension is fed from `SearchResult.rank`, which every adapter now
 * normalizes to (0,1] via the shared rank normalizers / `scoreLexical`; before
 * Phase 3 the SQLite adapter clamped every lexical hit to a constant 1.0, which
 * made this dimension carry no ranking signal. No rescaling is applied here — the
 * (0,1] contract is upheld at the adapter boundary.
 */
export function rankKnowledge(input: {
  knowledge: RankedKnowledge;
  lexicalScore: number;
  semanticScore: number;
  recencyScore: number;
  importanceScore: number;
  policy: Required<ContextPolicy>;
  scope: MemoryScope;
  objectiveLinkScore?: number;
  preferLocalTrusted?: boolean;
  preferLineageMemory?: boolean;
}): {
  finalScore: number;
  trustScore: number;
  classImportanceScore: number;
  evidenceDensityScore: number;
  objectiveLinkScore: number;
  scopeRelationScore: number;
  lineageScore: number;
} {
  const { knowledge, policy } = input;
  const trustScore = knowledge.trust_score ?? 0;
  const classImportanceScore = getClassImportanceScore(knowledge, policy);
  const evidenceDensityScore = getEvidenceDensityScore(knowledge, policy);
  const objectiveLinkScore = input.objectiveLinkScore ?? 0;
  const scopeRelationScore = getScopeRelationScore(input.scope, knowledge, policy);
  const lineageScore =
    input.preferLineageMemory && knowledge.scope_id !== input.scope.scope_id
      ? getLineageScore(input.scope.scope_id, knowledge.scope_id)
      : 0;
  const localTrustedBonus =
    input.preferLocalTrusted &&
    trustScore >= policy.localTrustedThreshold &&
    knowledge.scope_id === input.scope.scope_id
      ? policy.localTrustedBonus
      : 0;
  const lineageBonus = input.preferLineageMemory ? lineageScore * policy.lineageWeight : 0;
  const unrelatedCrossScopePenalty =
    input.preferLineageMemory && knowledge.scope_id !== input.scope.scope_id
      ? (1 - lineageScore) * policy.unrelatedLineagePenalty
      : 0;
  const isGuess = knowledge.knowledge_state === 'provisional' && !isKept(knowledge);
  const provisionalPenalty = isGuess ? policy.provisionalPenalty : 0;

  const finalScore =
    input.lexicalScore * policy.lexicalWeight +
    input.semanticScore * policy.semanticWeight +
    input.recencyScore * policy.recencyWeight +
    input.importanceScore * policy.importanceWeight +
    trustScore * policy.trustWeight +
    classImportanceScore * policy.durabilityWeight +
    evidenceDensityScore * policy.evidenceWeight +
    objectiveLinkScore * policy.objectiveLinkWeight +
    scopeRelationScore * policy.scopeRelationWeight +
    localTrustedBonus +
    lineageBonus -
    unrelatedCrossScopePenalty -
    knowledge.contradiction_score * policy.contradictionPenalty -
    provisionalPenalty;

  return {
    finalScore,
    trustScore,
    classImportanceScore,
    evidenceDensityScore,
    objectiveLinkScore,
    scopeRelationScore,
    lineageScore,
  };
}

export function matchesKnowledgeSearchOptions(
  knowledge: KnowledgeMemory,
  options?: SearchOptions,
): boolean {
  if (!options) return true;
  const { knowledge_state: state, knowledge_class: held, trust_score: trust, tags } = knowledge;
  return (
    (options.includeProvisional || state !== 'provisional') &&
    (options.includeDisputed || state !== 'disputed') &&
    !(options.minimumTrustScore != null && trust < options.minimumTrustScore) &&
    (!options.knowledgeStates?.length || options.knowledgeStates.includes(state)) &&
    (!options.knowledgeClasses?.length || options.knowledgeClasses.includes(held)) &&
    (!options.tags?.length || options.tags.some((tag) => tags.includes(tag)))
  );
}

/** So many facts more are read than are shown, because guesses are among them. */
const ROOM_FOR_GUESSES = 40;

/**
 * Whether a search shows the fact: what was stored on purpose like a trusted one, and what an
 * extractor only guessed when somebody asks for guesses.
 */
export function isShown(knowledge: KnowledgeMemory, options: SearchOptions = {}): boolean {
  const asksForGuesses =
    options.includeProvisional === true || options.knowledgeStates?.includes('candidate') === true;
  const isGuess =
    knowledge.knowledge_state === 'candidate' && knowledge.source === 'promoted_from_working';
  if (matchesKnowledgeSearchOptions(knowledge, options) && (asksForGuesses || !isGuess))
    return true;
  const unconfirmed = { ...options, includeProvisional: true };
  return isKept(knowledge) && matchesKnowledgeSearchOptions(knowledge, unconfirmed);
}

/** The best of what a search shows. Guesses do not crowd out what was stored on purpose. */
export async function searchShown(
  search: (options: SearchOptions) => Promise<SearchResult<KnowledgeMemory>[]>,
  options: SearchOptions & { limit: number },
): Promise<SearchResult<KnowledgeMemory>[]> {
  const limit = boundedLimit(options.limit);
  const most = limit + ROOM_FOR_GUESSES;
  const found = await search({ ...options, includeProvisional: true, limit: most });
  const shown = found.filter(({ item }) => isShown(item, options));
  const isCrowded = shown.length < limit && found.length === most;
  const best = isCrowded
    ? (await search(options)).filter(({ item }) => isShown(item, options))
    : shown;
  return best.slice(0, limit);
}
