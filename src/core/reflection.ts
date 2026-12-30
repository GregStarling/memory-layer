import { scopeValues, type MemoryScope } from '../contracts/identity.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import type {
  ReflectOnKnowledgeOptions,
  KnowledgeReflectionResult,
  ReflectionFact,
  ReflectionPattern,
} from '../contracts/reflection.js';
import {
  createEnhancedRegexExtractor,
  extractFacts,
  normalizeExtractedFact,
  normalizeFactText,
  type Extractor,
  type NormalizedExtractedFact,
} from './extractor.js';
import { readable, withoutMarks } from './readable.js';
import { claimKeys, denies, rulingsOn } from './rulings.js';
import { discoverAliasCandidates } from './aliases.js';
import { groupBy } from './cluster.js';
import { inferKnowledgeClass } from './ontology.js';

/** Minimum interval (ms) between reflections for the same rate-limit key. */
const DEFAULT_RATE_LIMIT_MS = 60_000;
const MAX_RATE_LIMIT_ENTRIES = 1_024;

/** In-memory rate-limit tracker keyed by scope and rateLimitKey. */
const rateLimitTimestamps = new Map<string, number>();

function pruneRateLimitTimestamps(now: number): void {
  for (const [key, timestamp] of rateLimitTimestamps) {
    if (now - timestamp >= DEFAULT_RATE_LIMIT_MS) {
      rateLimitTimestamps.delete(key);
    }
  }

  while (rateLimitTimestamps.size > MAX_RATE_LIMIT_ENTRIES) {
    const oldestKey = rateLimitTimestamps.keys().next().value;
    if (oldestKey == null) break;
    rateLimitTimestamps.delete(oldestKey);
  }
}

/**
 * Detect recurring patterns across knowledge facts by clustering on
 * shared subjects.
 */
function detectPatterns(
  knowledge: KnowledgeMemory[],
  newFacts: ReflectionFact[],
): ReflectionPattern[] {
  const bySubject = groupBy(knowledge, (km) => [
    (km.fact_subject ?? 'unknown').toLowerCase(),
  ]);
  const texts = newFacts.map(({ fact }) => fact.toLowerCase());
  return [...bySubject]
    .filter(([, facts]) => facts.length >= 3)
    .map(([subject, facts]) => ({
      name: `recurring_${subject}`,
      description: `Subject "${subject}" appears in ${facts.length} knowledge facts`,
      occurrences: facts.length,
      // The new facts that name the subject as well.
      relatedFactIndices: texts.flatMap((text, i) =>
        subject !== 'unknown' && text.includes(subject) ? [i] : [],
      ),
    }));
}

/** Those that memory neither holds, in whatever words, nor was told not to hold. */
async function novelFacts(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  extracted: NormalizedExtractedFact[],
  existing: KnowledgeMemory[],
): Promise<NormalizedExtractedFact[]> {
  const held = new Set(
    existing.flatMap(
      ({ fact, normalized_fact: normalized, slot_key: slot }) => [
        normalizeFactText(fact),
        ...(normalized ? [normalized] : []),
        ...(slot ? [slot] : []),
      ],
    ),
  );
  const rulings = await rulingsOn(adapter, scope, extracted.flatMap(claimKeys));
  return extracted.filter(
    (fact) =>
      !claimKeys(fact).some((key) => held.has(key)) &&
      !rulings.some((ruling) => denies(ruling, fact)),
  );
}

const nothingFound = (
  sessionsAnalyzed: number,
  sourceMemoryIds: number[],
): KnowledgeReflectionResult => ({
  newFacts: [],
  patternsFound: [],
  sessionsAnalyzed,
  sourceMemoryIds,
});

/**
 * Reflect on knowledge by reading recent working memory summaries, active
 * knowledge, and active playbooks. Runs the extractor over combined text
 * to find recurring themes, implicit constraints, emerging strategies,
 * and cross-session connections.
 *
 * Produces new knowledge tagged source='reflection' with provisional trust.
 * Clearly separated from the episodic reflect() API which synthesises
 * existing memories rather than inferring new facts.
 */
export async function reflectOnKnowledge(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  options: ReflectOnKnowledgeOptions = {},
  extractor?: Extractor,
): Promise<KnowledgeReflectionResult> {
  const now = Date.now();
  pruneRateLimitTimestamps(now);

  // Use options.scope when provided, falling back to the positional scope parameter
  const effectiveScope = options.scope ?? scope;
  // The caller chooses the key, so it counts within the scope only.
  const rateLimitKey =
    options.rateLimitKey &&
    JSON.stringify([...scopeValues(effectiveScope), options.rateLimitKey]);

  if (rateLimitKey) {
    const lastRun = rateLimitTimestamps.get(rateLimitKey);
    if (lastRun && now - lastRun < DEFAULT_RATE_LIMIT_MS)
      return nothingFound(0, []);
  }

  const maxFacts = options.maxFacts ?? 10;
  const includePlaybooks = options.includePlaybooks ?? true;
  const extract = extractor ?? createEnhancedRegexExtractor();

  // Gather source material
  const reads = readable(adapter);
  const [activeKnowledge, workingMemories, playbooks] = await Promise.all([
    adapter.getActiveKnowledgeMemory(effectiveScope),
    reads.getActiveWorkingMemory(effectiveScope),
    includePlaybooks
      ? reads.getActivePlaybooks(effectiveScope)
      : Promise.resolve([]),
  ]);

  const sourceMemoryIds = activeKnowledge.map((km) => km.id);

  // Working memory summaries (most recent first, limited to avoid overwhelming)
  const recentSummaries = workingMemories
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 20);
  const summaryParts = [
    ...recentSummaries.map((wm) => wm.summary),
    ...activeKnowledge.map((km) => km.fact),
    ...playbooks.map((pb) => `${pb.title}: ${pb.description}`),
  ];

  if (summaryParts.length === 0)
    return nothingFound(recentSummaries.length, sourceMemoryIds);

  // Deduplicate entities and tags
  const uniqueEntities = [
    ...new Set(recentSummaries.flatMap((wm) => wm.key_entities)),
  ];
  const uniqueTags = [
    ...new Set([
      ...recentSummaries.flatMap((wm) => wm.topic_tags),
      ...playbooks.flatMap((pb) => pb.tags),
    ]),
  ];

  // Run extractor over combined text
  const combinedSummary = withoutMarks(summaryParts.join('\n'));
  const extracted = await extractFacts(
    extract,
    combinedSummary,
    uniqueEntities,
    uniqueTags,
  );

  // Normalize and deduplicate against existing knowledge
  const normalized = extracted.map(normalizeExtractedFact);
  const novel = await novelFacts(
    adapter,
    effectiveScope,
    normalized,
    activeKnowledge,
  );

  // Convert to ReflectionFacts, capped at maxFacts
  const newFacts: ReflectionFact[] = novel.slice(0, maxFacts).map((fact) => ({
    fact: fact.fact,
    factType: fact.factType,
    knowledgeClass: inferKnowledgeClass(fact.factType),
    knowledgeState: 'provisional' as const,
    confidence: fact.confidence,
    confidenceScore:
      fact.confidence === 'high'
        ? 0.7
        : fact.confidence === 'medium'
          ? 0.5
          : 0.3,
    groundingStrength: 'weak' as const,
    evidenceSource: 'reflection' as const,
    sourceMemoryIds,
  }));

  // Detect patterns across existing knowledge
  const patternsFound = detectPatterns(activeKnowledge, newFacts);

  // Discover potential alias candidates from entity name similarity
  const aliasCandidates = discoverAliasCandidates(activeKnowledge, {
    existingAliases: options.existingAliases,
  });

  // Update rate limit timestamp
  if (rateLimitKey) {
    rateLimitTimestamps.delete(rateLimitKey);
    rateLimitTimestamps.set(rateLimitKey, now);
  }

  return {
    newFacts,
    patternsFound,
    sessionsAnalyzed: recentSummaries.length,
    sourceMemoryIds,
    aliasCandidates: aliasCandidates.length > 0 ? aliasCandidates : undefined,
  };
}

/**
 * Exposed for testing: reset the in-memory rate-limit tracker.
 */
export function resetRateLimits(): void {
  rateLimitTimestamps.clear();
}
