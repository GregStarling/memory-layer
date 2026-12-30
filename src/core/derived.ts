import { storableText } from '../adapters/shared/input.js';
import { isBaseVisible } from '../adapters/shared/visibility.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { MemoryScope } from '../contracts/identity.js';
import { call } from '../contracts/native-sync.js';
import type { Calls } from '../contracts/native-sync.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../contracts/types.js';
import type { KnowledgeReflectionResult, ReflectionFact } from '../contracts/reflection.js';
import type {
  BuiltInDerivedOutputType,
  DerivedOutput,
  DerivedOutputType,
  DeriveOptions,
} from '../contracts/derived.js';
import { ValidationError } from '../contracts/errors.js';
import { conclude, learning, learningNow } from './learn.js';
import type { Store } from './learn.js';
import { groupBy } from './cluster.js';

/**
 * Registry of derivation handlers. Each handler inspects reflection results
 * and active knowledge to produce typed draft outputs. Custom handlers can
 * be registered to extend the pipeline with new derivation types.
 */
export type DerivationHandler = (input: DerivationInput) => DerivedOutput[];

export interface DerivationInput {
  reflectionResult: KnowledgeReflectionResult;
  activeKnowledge: KnowledgeMemory[];
}

// --- Built-in derivation handlers ---

function derivePlaybookCandidates(input: DerivationInput): DerivedOutput[] {
  const outputs: DerivedOutput[] = [];
  const { reflectionResult, activeKnowledge } = input;

  // Look for recurring patterns with enough occurrences to suggest a workflow
  for (const pattern of reflectionResult.patternsFound) {
    if (pattern.occurrences < 3) continue;

    // Gather the related facts from the reflection
    const relatedFacts = pattern.relatedFactIndices
      .filter((i) => i < reflectionResult.newFacts.length)
      .map((i) => reflectionResult.newFacts[i]);

    const seenIn = activeKnowledge
      .filter(
        ({ fact_subject: of }) => pattern.name === `recurring_${of?.toLowerCase() ?? 'unknown'}`,
      )
      .map((fact) => fact.id);
    const sourceIds = seenIn.length > 0 ? seenIn : collectSourceIds(relatedFacts, reflectionResult);

    outputs.push({
      type: 'playbook_candidate',
      content: `Playbook: ${pattern.name}\n${pattern.description}\nSteps derived from ${pattern.occurrences} recurring observations.`,
      confidence: Math.min(0.8, 0.3 + pattern.occurrences * 0.1),
      sourceKnowledgeIds: sourceIds,
      rationale: `Pattern "${pattern.name}" recurs ${pattern.occurrences} times across knowledge base, suggesting a repeatable workflow.`,
    });
  }

  // Also look for clusters of procedure-class knowledge (decisions that form a workflow)
  const procedures = activeKnowledge.filter(
    (km) => km.knowledge_class === 'procedure' && km.knowledge_state === 'trusted',
  );
  if (procedures.length >= 3) {
    for (const [subject, items] of bySubject(procedures)) {
      if (items.length < 3) continue;
      outputs.push({
        type: 'playbook_candidate',
        content: `Playbook: ${subject} workflow\n${items.map((km) => `- ${km.fact}`).join('\n')}`,
        confidence: Math.min(0.8, 0.3 + items.length * 0.1),
        sourceKnowledgeIds: items.map((km) => km.id),
        rationale: `${items.length} trusted procedure facts about "${subject}" form a potential workflow.`,
      });
    }
  }

  return outputs;
}

function deriveCodingRules(input: DerivationInput): DerivedOutput[] {
  const outputs: DerivedOutput[] = [];
  const { activeKnowledge } = input;

  // Constraints that are trusted and corroborated make strong coding rule candidates
  const constraints = activeKnowledge.filter(
    (km) =>
      km.knowledge_class === 'constraint' &&
      km.knowledge_state === 'trusted' &&
      km.evidence_count >= 2,
  );

  for (const [subject, items] of bySubject(constraints)) {
    if (items.length < 2) continue;
    outputs.push({
      type: 'coding_rule',
      content: `Rule: ${subject}\n${items.map((km) => `- ${km.fact}`).join('\n')}`,
      confidence: Math.min(0.85, 0.4 + items.length * 0.1),
      sourceKnowledgeIds: items.map((km) => km.id),
      rationale: `${items.length} corroborated constraints about "${subject}" suggest a codifiable rule.`,
    });
  }

  // Individual high-confidence constraints also qualify
  for (const km of constraints) {
    if (km.trust_score >= 0.8 && km.evidence_count >= 3) {
      outputs.push({
        type: 'coding_rule',
        content: km.fact,
        confidence: Math.min(0.9, km.trust_score),
        sourceKnowledgeIds: [km.id],
        rationale: `Highly trusted constraint (trust=${km.trust_score.toFixed(2)}, evidence=${km.evidence_count}) suitable as a coding rule.`,
      });
    }
  }

  return outputs;
}

function deriveAntiPatterns({ activeKnowledge }: DerivationInput): DerivedOutput[] {
  const negatedConstraints = activeKnowledge.filter(
    (km) =>
      km.is_negated && km.knowledge_class === 'constraint' && km.knowledge_state === 'trusted',
  );
  const disputed = activeKnowledge.filter(
    (km) => km.knowledge_state === 'disputed' && km.contradiction_score > 0.5,
  );
  return [
    ...negatedConstraints.map((km) => ({
      type: 'anti_pattern' as const,
      content: km.fact,
      confidence: Math.min(0.8, km.trust_score),
      sourceKnowledgeIds: [km.id],
      rationale: `Negated constraint indicates a known anti-pattern to avoid.`,
    })),
    ...disputed.map((km) => ({
      type: 'anti_pattern' as const,
      content: `Disputed: ${km.fact}${km.dispute_reason ? ` (${km.dispute_reason})` : ''}`,
      confidence: Math.min(0.7, km.contradiction_score),
      sourceKnowledgeIds: [km.id],
      rationale: `High contradiction score (${km.contradiction_score.toFixed(2)}) indicates a pattern that has caused problems.`,
    })),
  ];
}

function deriveProjectSummaries(input: DerivationInput): DerivedOutput[] {
  const outputs: DerivedOutput[] = [];
  const { activeKnowledge } = input;

  // Hub facts: trusted knowledge with high evidence counts across multiple classes
  const trustedFacts = activeKnowledge.filter(
    (km) => km.knowledge_state === 'trusted' && km.trust_score >= 0.7,
  );

  if (trustedFacts.length < 3) return outputs;

  // Group by knowledge class for a structured summary
  const byClass = groupBy(trustedFacts, (km) => [km.knowledge_class]);

  const shown = [...byClass.entries()].sort().map(([cls, items]) => {
    const best = [...items].sort((a, b) => b.trust_score - a.trust_score).slice(0, 5);
    return { cls, best };
  });

  outputs.push({
    type: 'project_summary',
    content: shown
      .map(({ cls, best }) => `${cls}:\n${best.map((km) => `  - ${km.fact}`).join('\n')}`)
      .join('\n'),
    confidence: Math.min(0.85, 0.5 + trustedFacts.length * 0.02),
    sourceKnowledgeIds: shown.flatMap(({ best }) => best.map((km) => km.id)),
    rationale: `Summary derived from ${trustedFacts.length} trusted facts across ${byClass.size} knowledge classes.`,
  });

  return outputs;
}

// --- Handler registry ---

const builtInHandlers: Record<BuiltInDerivedOutputType, DerivationHandler> = {
  playbook_candidate: derivePlaybookCandidates,
  coding_rule: deriveCodingRules,
  anti_pattern: deriveAntiPatterns,
  project_summary: deriveProjectSummaries,
};

const customHandlers = new Map<string, DerivationHandler>();

/**
 * Register a custom derivation handler. The type string can be a built-in
 * type (to override) or a new custom type for extensibility.
 */
export function registerDerivationHandler(type: string, handler: DerivationHandler): void {
  customHandlers.set(type, handler);
}

/**
 * Remove a previously registered custom derivation handler.
 */
export function unregisterDerivationHandler(type: string): void {
  customHandlers.delete(type);
}

/**
 * Reset all custom derivation handlers (for testing).
 */
export function resetDerivationHandlers(): void {
  customHandlers.clear();
}

/**
 * Options for materializing derived outputs into the trust pipeline.
 */
export interface MaterializeOptions {
  adapter: StorageAdapter;
  scope: MemoryScope;
}

/** The same on an asynchronous store, such as Postgres. @experimental */
export interface AsyncMaterializeOptions {
  asyncAdapter: AsyncStorageAdapter;
  scope: MemoryScope;
}

type Wanted = Pick<DeriveOptions, 'outputTypes' | 'maxOutputs'>;

/**
 * Produce typed draft outputs from reflection results and active knowledge.
 *
 * Each output is a candidate requiring confirmation before trust pipeline
 * promotion. The derive() function is clearly separated from the reflection
 * pass: reflection discovers patterns and facts, derivation materializes
 * them into actionable outputs.
 *
 * When `materialize` is provided, outputs are inserted into the storage
 * adapter as candidate-state knowledge facts, entering the trust pipeline
 * for downstream confirmation or rejection. With an `asyncAdapter` they are
 * promised, and come once they are stored.
 */
export function derive(
  reflectionResult: KnowledgeReflectionResult,
  activeKnowledge: KnowledgeMemory[],
  options?: Wanted,
  materialize?: MaterializeOptions,
): DerivedOutput[];
export function derive(
  reflectionResult: KnowledgeReflectionResult,
  activeKnowledge: KnowledgeMemory[],
  options: Wanted | undefined,
  materialize: AsyncMaterializeOptions,
): Promise<DerivedOutput[]>;
export function derive(
  reflectionResult: KnowledgeReflectionResult,
  activeKnowledge: KnowledgeMemory[],
  options?: Wanted,
  materialize?: MaterializeOptions | AsyncMaterializeOptions,
): DerivedOutput[] | Promise<DerivedOutput[]> {
  const outputTypes = options?.outputTypes ?? (Object.keys(builtInHandlers) as DerivedOutputType[]);
  const maxOutputs = options?.maxOutputs ?? 20;
  if (!Number.isFinite(maxOutputs) || maxOutputs <= 0) {
    throw new ValidationError("Memory validation: 'maxOutputs' must be a positive finite number");
  }

  const input: DerivationInput = { reflectionResult, activeKnowledge };
  const allOutputs: DerivedOutput[] = [];

  for (const type of outputTypes) {
    // Custom handlers take precedence over built-in
    const handler = customHandlers.get(type) ?? builtInHandlers[type as BuiltInDerivedOutputType];
    if (!handler) continue;
    allOutputs.push(...handler(input));
  }

  // Sort by confidence descending, cap at maxOutputs
  allOutputs.sort((a, b) => b.confidence - a.confidence);
  const results = deduplicateOutputs(allOutputs).slice(0, maxOutputs);

  if (!materialize) return results;
  const { scope } = materialize;
  const storing = (store: Store) => storeOutputs(store, scope, results);
  if ('asyncAdapter' in materialize) {
    return learning(materialize.asyncAdapter, scope, storing).then(() => results);
  }
  learningNow(materialize.adapter, scope, storing);
  return results;
}

/** So many facts at most are named as what one conclusion rests on. */
const MOST_PREMISES = 1000;

/**
 * Stores conclusions as candidates that stand as long as every fact they were drawn from does.
 * What one names that is not there, or may not be read, leaves it a guess of a model.
 */
function* storeOutputs(store: Store, scope: MemoryScope, outputs: DerivedOutput[]): Calls<void> {
  const tooMany = outputs.find((output) => output.sourceKnowledgeIds.length > MOST_PREMISES);
  if (tooMany) {
    throw new ValidationError(
      `Memory validation: a conclusion may rest on ${MOST_PREMISES} facts at most, ` +
        `and this '${tooMany.type}' names ${tooMany.sourceKnowledgeIds.length}`,
    );
  }
  for (const output of outputs) {
    const about = `derived:${output.type}`;
    const claim: NewKnowledgeMemory = {
      ...scope,
      fact: storableText(output.content),
      fact_type: 'entity',
      knowledge_class: 'project_fact',
      knowledge_state: 'candidate',
      source: 'manual',
      confidence: output.confidence >= 0.7 ? 'high' : 'medium',
      confidence_score: output.confidence,
      rationale: output.rationale,
      fact_subject: about,
      source_turn_ids: output.sourceKnowledgeIds,
      tags: [about],
    };
    const premises: number[] = [];
    const named = new Set(output.sourceKnowledgeIds);
    for (const id of named) {
      const row = yield* call(store.getKnowledgeMemoryById(id));
      if (row && isBaseVisible(row.visibility_class, row, scope)) premises.push(id);
    }
    yield* conclude(store, claim, premises, about, premises.length === named.size);
  }
}

// --- Helpers ---

const bySubject = (knowledge: KnowledgeMemory[]): Map<string, KnowledgeMemory[]> =>
  groupBy(knowledge, (km) => [km.fact_subject ?? 'general']);

/** What is not known to come from some of the facts was made from all that were read. */
function collectSourceIds(
  facts: ReflectionFact[],
  { sourceMemoryIds }: KnowledgeReflectionResult,
): number[] {
  const ids = new Set(facts.flatMap((fact) => fact.sourceMemoryIds));
  return ids.size > 0 ? [...ids] : sourceMemoryIds;
}

function deduplicateOutputs(outputs: DerivedOutput[]): DerivedOutput[] {
  const keyOf = ({ type, content }: DerivedOutput) =>
    `${type}\u0000${content.trim().toLowerCase()}`;
  return [...groupBy(outputs, (output) => [keyOf(output)]).values()].map(([first]) => first);
}
