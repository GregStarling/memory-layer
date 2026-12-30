import type { AliasMap } from '../contracts/aliases.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import {
  ConflictError,
  ResourceNotFoundError,
  ScopeMismatchError,
  ValidationError,
} from '../contracts/errors.js';
import { matchesScope, normalizeScope } from '../contracts/identity.js';
import type { MemoryScope, NormalizedMemoryScope } from '../contracts/identity.js';
import { atomically, call, type Calls } from '../contracts/native-sync.js';
import type { EventHook, Logger } from '../contracts/observability.js';
import { DEFAULT_EXTRACTION_POLICY, type ExtractionPolicy } from '../contracts/policy.js';
import type { Voice } from '../contracts/statement.js';
import type {
  CompactionTrigger,
  EvidenceSourceType,
  FactConfidence,
  FactType,
  KnowledgeAuditDecision,
  KnowledgeMemory,
  NewKnowledgeEvidence,
  NewKnowledgeMemoryAudit,
  Turn,
  VerificationStatus,
  WorkingMemory,
} from '../contracts/types.js';
import { KEPT, storableText } from '../adapters/shared/input.js';
import { resolveAliases, type AliasResolution } from './aliases.js';
import { autoDetectAssociations, linkKnowledge } from './associations.js';
import { findInTurns, shareOf, sourceAt, tellingWords } from './belief/extract.js';
import type { Finding, Learned } from './belief/extract.js';
import { noteLines } from './belief/lines.js';
import { CALLER } from './belief/stand.js';
import {
  extractFacts,
  factsFromTurns,
  normalizeExtractedFact,
  normalizeFactText,
  storableFacts,
} from './extractor.js';
import type { ExtractedFact, Extractor, NormalizedExtractedFact } from './extractor.js';
import { learnFrom, learning, learnStated, rowFor, type Store } from './learn.js';
import { readable, withoutMarks } from './readable.js';
import { byClaim, claimIn, isFirm, readTurns, splitSentences, voiceOfRole } from './claims/statements.js';
import type { TurnStatements, VoiceOf } from './claims/statements.js';
import { emitMemoryEvent } from './telemetry.js';
import {
  assertCompactionTrigger,
  assertFactConfidence,
  assertFactType,
  assertMaxEntries,
  assertNonEmpty,
  assertStringArray,
  nowSeconds,
} from './validation.js';

export interface CompactionResult {
  workingMemory: WorkingMemory;
  compactionLog: import('../contracts/types.js').CompactionLog;
  archivedTurnIds: number[];
}

export interface SummarizerOutput {
  summary: string;
  key_entities: string[];
  topic_tags: string[];
  /** The lines of the summary and the turns each one rests on. @experimental */
  parts?: { text: string; turnIds: number[] }[];
}

export type Summarizer = (turns: Turn[]) => Promise<SummarizerOutput>;

export type KnowledgeVerifier = (
  fact: NormalizedExtractedFact,
  context: {
    workingMemory: WorkingMemory;
    sourceTurns: Turn[];
    relatedKnowledge: KnowledgeMemory[];
  },
) => Promise<
  | boolean
  | {
      approved?: boolean;
      confidence?: FactConfidence;
      confidenceScore?: number;
      /** @deprecated How a fact is verified follows from who said it. */
      verificationStatus?: VerificationStatus;
      notes?: string | null;
    }
>;

interface WorkflowTelemetry {
  logger?: Logger;
  onEvent?: EventHook;
}

// ---------------------------------------------------------------------------
// Compaction

const sortTurnsAscending = (turns: Turn[]): Turn[] => [...turns].sort((a, b) => a.id - b.id);

function assertTurnsMatchScope(turns: Turn[], scope: MemoryScope, sessionId: string): void {
  for (const turn of turns) {
    if (turn.session_id !== sessionId) {
      throw new ValidationError(
        `Memory validation: turn ${turn.id} session_id '${turn.session_id}' does not match '${sessionId}'`,
      );
    }
    if (!matchesScope(turn, scope)) {
      throw new ScopeMismatchError(
        `Memory validation: turn ${turn.id} does not belong to the requested scope`,
      );
    }
  }
}

interface CompactionInput extends WorkflowTelemetry {
  scope: MemoryScope;
  sessionId: string;
  summary: string;
  keyEntities: string[];
  topicTags: string[];
  turnsToArchive: Turn[];
  activeTurnCountBefore: number;
  activeTurnCountAfter: number;
  trigger: CompactionTrigger;
  durationMs: number;
  modelCallMade: boolean;
}

/** Another compaction has archived some of the turns since they were read. */
export class TurnsTaken extends ConflictError {}

function* writeCompaction(
  store: Store,
  scope: NormalizedMemoryScope,
  turns: Turn[],
  input: CompactionInput,
): Calls<CompactionResult> {
  const range = {
    ...scope,
    session_id: input.sessionId,
    turn_id_start: turns[0].id,
    turn_id_end: turns.at(-1)!.id,
  };
  const workingMemory = yield* call(
    store.insertWorkingMemory({
      ...range,
      summary: input.summary,
      key_entities: input.keyEntities,
      topic_tags: input.topicTags,
      turn_count: turns.length,
      compaction_trigger: input.trigger,
    }),
  );
  // Read after the first write, which waits for whoever else is compacting.
  const active = yield* call(store.getActiveTurns(scope, input.sessionId));
  const free = new Set(active.map(({ id }) => id));
  if (!turns.every(({ id }) => free.has(id))) {
    throw new TurnsTaken('Memory: some of these turns were compacted meanwhile');
  }
  const compactionLog = yield* call(
    store.insertCompactionLog({
      ...range,
      trigger_type: input.trigger,
      turns_compacted: turns.length,
      tokens_compacted_estimate: turns.reduce((sum, turn) => sum + turn.token_estimate, 0),
      working_memory_id: workingMemory.id,
      active_turn_count_before: input.activeTurnCountBefore,
      active_turn_count_after: input.activeTurnCountAfter,
      duration_ms: input.durationMs,
      model_call_made: input.modelCallMade,
    }),
  );
  const archivedAt = nowSeconds();
  for (const { id } of turns) yield* call(store.archiveTurn(id, archivedAt, compactionLog.id));
  return { workingMemory, compactionLog, archivedTurnIds: turns.map(({ id }) => id) };
}

/** The compaction that has taken the last of these turns, if none of them is left. */
async function compactionOf(
  adapter: AsyncStorageAdapter,
  turns: Turn[],
): Promise<CompactionResult | null> {
  const held = await Promise.all(turns.map(({ id }) => adapter.getTurnById(id)));
  const logId = held.every((turn) => turn?.archived_at != null) && held.at(-1)!.compaction_log_id;
  const compactionLog = logId ? await adapter.getCompactionLogById(logId) : null;
  const summaryId = compactionLog?.working_memory_id;
  const workingMemory = summaryId ? await adapter.getWorkingMemoryById(summaryId) : null;
  return compactionLog && workingMemory
    ? { workingMemory, compactionLog, archivedTurnIds: [] }
    : null;
}

/** Archives the turns under their summary, unless another call has compacted them already. */
export async function commitCompaction(
  adapter: AsyncStorageAdapter,
  input: CompactionInput,
): Promise<CompactionResult> {
  const scope = normalizeScope(input.scope);
  assertNonEmpty(input.sessionId, 'sessionId');
  assertNonEmpty(input.summary, 'summary');
  assertCompactionTrigger(input.trigger, 'trigger');
  assertStringArray(input.keyEntities, 'keyEntities');
  assertStringArray(input.topicTags, 'topicTags');
  assertMaxEntries(input.topicTags, 'topicTags', 5);
  const turns = sortTurnsAscending(input.turnsToArchive);
  if (turns.length === 0) {
    throw new ValidationError("Memory validation: 'turnsToArchive' must not be empty");
  }
  assertTurnsMatchScope(turns, scope, input.sessionId);

  let result: CompactionResult;
  try {
    result = await atomically(adapter, (store) => writeCompaction(store, scope, turns, input));
  } catch (error) {
    const earlier = error instanceof TurnsTaken ? await compactionOf(adapter, turns) : null;
    if (!earlier) throw error;
    return earlier;
  }
  emitMemoryEvent('compaction', scope, input, input.durationMs, {
    trigger: input.trigger,
    archivedTurnCount: turns.length,
    activeTurnCountBefore: input.activeTurnCountBefore,
    activeTurnCountAfter: input.activeTurnCountAfter,
    workingMemoryId: result.workingMemory.id,
    compactionLogId: result.compactionLog.id,
  });
  return result;
}

export async function compactTurns(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  sessionId: string,
  turnsToCompact: Turn[],
  summarize: Summarizer,
  trigger: CompactionTrigger,
  retainedTurnCount: number,
  { voiceOf, ...telemetry }: WorkflowTelemetry & { voiceOf?: VoiceOf } = {},
): Promise<CompactionResult> {
  assertCompactionTrigger(trigger, 'trigger');
  if (!Number.isInteger(retainedTurnCount) || retainedTurnCount < 0) {
    throw new ValidationError(
      `Memory validation: 'retainedTurnCount' must be a non-negative integer, got '${retainedTurnCount}'`,
    );
  }

  const orderedTurns = sortTurnsAscending(turnsToCompact);
  assertTurnsMatchScope(orderedTurns, scope, sessionId);
  const turnsToArchive = orderedTurns.slice(
    0,
    Math.max(0, orderedTurns.length - retainedTurnCount),
  );
  if (turnsToArchive.length === 0) {
    throw new ValidationError('Memory validation: no turns are eligible for compaction');
  }

  const startedAtMs = Date.now();
  const summary = await summarize(turnsToArchive);
  const durationMs = Date.now() - startedAtMs;

  const done = await commitCompaction(adapter, {
    scope,
    sessionId,
    summary: summary.summary,
    keyEntities: summary.key_entities,
    topicTags: summary.topic_tags,
    turnsToArchive,
    activeTurnCountBefore: orderedTurns.length,
    activeTurnCountAfter: orderedTurns.length - turnsToArchive.length,
    trigger,
    durationMs,
    modelCallMade: true,
    ...telemetry,
  });
  // Another call that took the turns first has noted its own summary.
  if (done.archivedTurnIds.length > 0) {
    const { id, summary: text } = done.workingMemory;
    const out = { kind: 'summary', id } as const;
    const { parts } = summary;
    await noteLines(adapter, { scope, out, text, turns: turnsToArchive, parts, voiceOf });
  }
  return done;
}

async function summaryIn(
  adapter: AsyncStorageAdapter,
  id: number,
  scope: MemoryScope,
): Promise<WorkingMemory> {
  const summary = await adapter.getWorkingMemoryById(id);
  if (!summary) {
    throw new ResourceNotFoundError(`Memory validation: working memory ${id} was not found`);
  }
  if (!matchesScope(summary, scope)) {
    throw new ScopeMismatchError(
      `Memory validation: working memory ${id} does not belong to the requested scope`,
    );
  }
  return summary;
}

/** The sentence of a text that says the fact, and how. */
function sentenceFor({ normalizedFact }: NormalizedExtractedFact, content: string) {
  const isIt = ({ text }: { text: string }): boolean =>
    [text, claimIn(text)].some((said) => normalizeFactText(said) === normalizedFact);
  const [{ statements }] = readTurns([{ role: 'user', actor: 'host', content }]);
  for (const { text, stance, start } of statements) {
    const said = splitSentences(text).find(isIt);
    if (said)
      return {
        stance,
        start: start + said.start,
        end: start + said.end,
      };
  }
  return undefined;
}

/**
 * Keeps a fact that the host takes from a summary. It was said when the summary was written, if
 * the summary says it. Otherwise it is kept, but nobody has stated it.
 */
export async function promoteToKnowledge(
  adapter: AsyncStorageAdapter,
  workingMemoryId: number,
  input: WorkflowTelemetry & {
    scope: MemoryScope;
    fact: string;
    factType: FactType;
    confidence: FactConfidence;
  },
): Promise<KnowledgeMemory> {
  assertNonEmpty(input.fact, 'fact');
  assertFactType(input.factType);
  assertFactConfidence(input.confidence);
  const scope = normalizeScope(input.scope);
  const summary = await summaryIn(adapter, workingMemoryId, scope);
  const read = normalizeExtractedFact(input);
  const said = sentenceFor(read, summary.summary);
  const [{ row: knowledge }] = await learnStated(adapter, scope, [
    {
      read,
      claim: rowFor(scope, read, {
        source: 'promoted_from_working',
        source_working_memory_id: workingMemoryId,
        verification_notes: said ? null : KEPT,
      }),
      statement: {
        ref: {
          kind: 'summary',
          id: workingMemoryId,
          start: said?.start,
          end: said?.end,
        },
        origin: CALLER.id,
        voice: CALLER.voice,
        occasion: summary.session_id,
        stance: said?.stance ?? 'attributed',
        saidAt: summary.created_at,
      },
    },
  ]);
  await adapter.markWorkingMemoryPromoted(workingMemoryId, knowledge.id);
  emitMemoryEvent('promotion', scope, input, 0, {
    workingMemoryId,
    knowledgeMemoryId: knowledge.id,
    factType: input.factType,
  });
  return knowledge;
}

// ---------------------------------------------------------------------------
// Extraction

/** The turns under a summary, archived or not. */
async function turnsUnder(
  adapter: AsyncStorageAdapter,
  { session_id: session, turn_id_start: start, turn_id_end: end, ...scope }: WorkingMemory,
): Promise<Turn[]> {
  const archived = await adapter.getArchivedTurnRange(session, start, end, scope);
  if (archived.length > 0) return sortTurnsAscending(archived);
  const active = await adapter.getActiveTurns(scope, session);
  return sortTurnsAscending(active.filter(({ id }) => id >= start && id <= end));
}

/**
 * An extractor that reads summaries cannot find what the summary left out. Those rules
 * and preferences are recovered from the turns. What it was shown and did not report is
 * its decision, and stays out.
 */
function recoverOmittedFacts(
  read: TurnStatements<Turn>[],
  voiceOf: VoiceOf,
  shown: string,
  extracted: NormalizedExtractedFact[],
): NormalizedExtractedFact[] {
  return factsFromTurns(read, { limit: Infinity, voiceOf })
    .filter(({ factType }) => factType === 'constraint' || factType === 'preference')
    .map(normalizeExtractedFact)
    .filter(
      ({ stance, sourceText }) =>
        isFirm(stance) &&
        shareOf(tellingWords(sourceText!), shown) < 0.6 &&
        !extracted.some((other) => shareOf(tellingWords(other.sourceText!), sourceText!) >= 0.6),
    );
}

const SOURCE_TYPES: Record<Voice, EvidenceSourceType> = {
  person: 'user_turn',
  operator: 'system_turn',
  model: 'assistant_turn',
  tool: 'tool_output',
  document: 'imported',
};

const evidenceAt = ({ turn, voice, role, text, start, end, score }: Finding) => ({
  turn_id: turn.id,
  source_type: SOURCE_TYPES[voice],
  support_polarity: role === 'against' ? ('contradicts' as const) : ('supports' as const),
  speaker_role: turn.role,
  actor: turn.actor,
  excerpt: storableText(text),
  start_offset: start,
  end_offset: end,
  is_explicit: score === 1,
  explicitness_score: score,
});

/** A fact on its way in: what a host's verifier says of it, and where it was said. */
interface Proposal {
  fact: NormalizedExtractedFact;
  findings: Finding[];
  approved: boolean;
  confidenceScore?: number;
  notes: string | null;
}

interface Extraction {
  workingMemory: WorkingMemory;
  scope: NormalizedMemoryScope;
  policy: Required<ExtractionPolicy>;
}

const DECISIONS: Record<Learned['outcome'], KnowledgeAuditDecision> = {
  learned: 'created',
  past: 'created',
  supported: 'duplicate',
  withheld: 'skipped_low_confidence',
  skipped: 'conflict',
};

/** Learns one fact, and writes down for `inspectKnowledge` what was found and decided. */
function* keepProposal(
  store: Store,
  { fact, findings, approved, confidenceScore, notes }: Proposal,
  { workingMemory, scope, policy }: Extraction,
): Calls<Learned | null> {
  const isSure = fact.confidence === 'high' || policy.minConfidenceForPromotion !== 'high';
  const claim = rowFor(scope, fact, {
    source: 'promoted_from_working',
    source_working_memory_id: workingMemory.id,
    source_turn_ids: findings.filter(({ role }) => role === 'for').map(({ turn }) => turn.id),
    grounding_strength: findings.some(({ score }) => score === 1) ? 'strong' : 'moderate',
    verification_notes: notes,
    valid_from: fact.valid_from,
    valid_until: fact.valid_until,
    rationale: fact.rationale,
    created_at: workingMemory.created_at,
    ...(confidenceScore !== undefined && { confidence_score: confidenceScore }),
  });
  const isFound = findings.some(({ role }) => role !== 'against');
  const learned =
    approved && isSure && findings.length > 0
      ? yield* learnFrom(store, {
          ...{ scope, claim, read: fact, onConflict: policy.conflictStrategy },
          said: findings.map((place) => ({ statement: sourceAt(place), role: place.role })),
        })
      : null;
  const { row = null, outcome = 'withheld', replaced = [], disputed = [] } = learned ?? {};
  const isKept = row !== null && outcome !== 'withheld' && outcome !== 'skipped';
  const evidence = findings
    .filter(({ role }) => role !== 'echo')
    .map((place) => ({ ...scope, working_memory_id: workingMemory.id, ...evidenceAt(place) }));

  if (outcome === 'learned' || outcome === 'past' || (approved && isSure && !isFound)) {
    const candidate = yield* call(
      store.insertKnowledgeCandidate({
        ...scope,
        working_memory_id: workingMemory.id,
        fact: fact.fact,
        fact_type: fact.factType,
        knowledge_class: claim.knowledge_class!,
        normalized_fact: fact.normalizedFact,
        slot_key: fact.slotKey,
        confidence: fact.confidence,
        source_summary: true,
        source_turns: isFound,
        grounding_strength: isFound ? claim.grounding_strength : 'weak',
        evidence_count: row?.evidence_count ?? 0,
        trust_score: row?.trust_score ?? 0,
        state: isKept ? 'provisional' : 'candidate',
        promoted_knowledge_id: isKept ? row.id : null,
      }),
    );
    yield* keepEvidence(
      store,
      evidence.map((item) => ({ ...item, knowledge_candidate_id: candidate.id })),
    );
  }
  if (isKept) {
    const known =
      outcome === 'supported' ? yield* call(store.listKnowledgeEvidenceForKnowledge(row.id)) : [];
    const heard = new Set(known.map(({ turn_id: turn }) => turn));
    const news = evidence.filter(({ turn_id: turn }) => !heard.has(turn));
    yield* keepEvidence(
      store,
      news.map((item) => ({ ...item, knowledge_memory_id: row.id })),
    );
    if (outcome === 'supported' && isFound && policy.touchDuplicates) {
      yield* call(store.touchKnowledgeMemory(row.id));
    }
  }
  // What is said for one fact is found again beside the other that it denies.
  const denials = evidence
    .filter(({ support_polarity: polarity }) => polarity === 'supports')
    .flatMap((item) =>
      disputed.map((id) => ({
        ...item,
        support_polarity: 'contradicts' as const,
        knowledge_memory_id: id,
      })),
    );
  yield* keepEvidence(store, denials);

  const changed = replaced[0] ?? disputed[0];
  yield* call(
    store.insertKnowledgeMemoryAudit({
      ...scope,
      working_memory_id: workingMemory.id,
      fact: fact.fact,
      fact_type: fact.factType,
      fact_subject: fact.subject,
      fact_attribute: fact.attribute,
      fact_value: fact.value,
      normalized_fact: fact.normalizedFact,
      slot_key: fact.slotKey,
      is_negated: fact.isNegated,
      source_text: fact.sourceText ?? fact.fact,
      confidence: fact.confidence,
      confidence_score: claim.confidence_score,
      verification_status: row?.verification_status ?? 'unverified',
      decision:
        replaced.length > 0 ? 'updated' : disputed.length > 0 ? 'conflict' : DECISIONS[outcome],
      created_knowledge_id: outcome === 'learned' || outcome === 'past' ? row!.id : null,
      related_knowledge_id: changed ?? (outcome === 'supported' ? row!.id : null),
      detail: notes ?? detailOf({ isSure, approved, isFound }, outcome),
    } satisfies NewKnowledgeMemoryAudit),
  );
  return learned;
}

function* keepEvidence(store: Store, evidence: NewKnowledgeEvidence[]): Calls<void> {
  if (evidence.length > 0) yield* call(store.insertKnowledgeEvidenceBatch(evidence));
}

function detailOf(
  { isSure, approved, isFound }: { isSure: boolean; approved: boolean; isFound: boolean },
  outcome: Learned['outcome'],
): string {
  if (!isSure) return 'Below the minimum confidence';
  if (!approved) return 'The verifier rejected it';
  if (!isFound) return 'Nobody said it in the turns';
  return {
    learned: 'New',
    past: 'Something said later has replaced it',
    supported: 'Known, and said again',
    withheld: 'Taken back since it was said, or said by memory itself',
    skipped: 'A fact on record speaks against it',
  }[outcome];
}

/** Stores the facts that the extractor finds under a summary, and marks the summary as read. */
export async function extractKnowledge(
  adapter: AsyncStorageAdapter,
  workingMemoryId: number,
  scope: MemoryScope,
  extractor: Extractor,
  options?: WorkflowTelemetry & {
    policy?: ExtractionPolicy;
    retry?: boolean;
    verifier?: KnowledgeVerifier;
    aliasMap?: AliasMap;
    voiceOf?: VoiceOf;
  },
): Promise<KnowledgeMemory[]> {
  const startedAt = Date.now();
  const normalizedScope = normalizeScope(scope);
  const policy = { ...DEFAULT_EXTRACTION_POLICY, ...options?.policy };
  const { maxFactsPerExtraction: limit } = policy;
  const voiceOf = options?.voiceOf ?? voiceOfRole;
  const workingMemory = await summaryIn(adapter, workingMemoryId, normalizedScope);
  const sourceTurns = await turnsUnder(adapter, workingMemory);
  // A compaction can stop between storing the summary and recording its sources.
  if (options?.retry && sourceTurns.length) {
    await noteLines(adapter, {
      scope: normalizedScope,
      out: { kind: 'summary', id: workingMemoryId },
      text: workingMemory.summary,
      turns: sourceTurns,
      voiceOf,
    });
  }
  const read = readTurns(sourceTurns);

  const shown = await readable(adapter, { voiceOf }).getWorkingMemoryById(workingMemoryId);
  const { key_entities: names, topic_tags: tags } = shown ?? { key_entities: [], topic_tags: [] };
  const summary = withoutMarks(shown?.summary ?? '');
  const isReworded = !extractor.fromTurns || sourceTurns.length === 0;
  const proposed: ExtractedFact[] = isReworded
    ? (await extractFacts(extractor, summary, names, tags)).slice(0, limit)
    : storableFacts(extractor.fromTurns!(read, { limit, voiceOf }));
  const extracted = proposed.map(normalizeExtractedFact);
  const omitted = isReworded ? recoverOmittedFacts(read, voiceOf, summary, extracted) : [];
  const { facts, resolutions } = resolveAliases(
    [...extracted, ...omitted.slice(0, Math.max(0, limit - extracted.length))],
    options?.aliasMap,
  );
  if (resolutions.length > 0) {
    options?.logger?.info(`Alias resolution applied ${resolutions.length} mapping(s)`, {
      resolutions,
    });
  }

  const said = isReworded ? read : byClaim(read);
  const followsOrders = policy.minimumEvidenceCountForTrusted <= 1;
  const relatedKnowledge = options?.verifier
    ? await adapter.getActiveKnowledgeMemory(normalizedScope)
    : [];
  const proposals: Proposal[] = [];
  for (const fact of facts) {
    if (!isWellFormed(fact, options?.logger)) continue;
    const found = await options?.verifier?.(fact, { workingMemory, sourceTurns, relatedKnowledge });
    const verdict = typeof found === 'object' ? found : { approved: found };
    proposals.push({
      fact: { ...fact, confidence: verdict.confidence ?? fact.confidence },
      findings: findInTurns(fact, said, { voiceOf, isReworded, followsOrders }),
      approved: verdict.approved ?? true,
      confidenceScore: verdict.confidenceScore,
      notes: verdict.notes ?? null,
    });
  }

  const extraction = { workingMemory, scope: normalizedScope, policy };
  const results = await learning(adapter, normalizedScope, function* (store) {
    const learned: (Learned | null)[] = [];
    for (const proposal of proposals) {
      learned.push(yield* keepProposal(store, proposal, extraction));
    }
    if (store.markWorkingMemoryExtracted) {
      yield* call(store.markWorkingMemoryExtracted(workingMemoryId, nowSeconds()));
    }
    return learned;
  });
  const news = results.flatMap((result) =>
    result?.outcome === 'learned'
      ? [{ fact: result.row!, replaced: result.replaced }]
      : (result?.left ?? []).map((fact) => ({ fact, replaced: [] })),
  );
  let linksCapped = 0;
  for (const { fact, replaced } of news) {
    for (const id of replaced) {
      await linkKnowledge(adapter, fact, id, 'supersedes', { confidence: 1 });
    }
    const alike = await factsLike(adapter, fact);
    await autoDetectAssociations(adapter, normalizedScope, fact, alike);
    if (alike.length === MOST_ALIKE) linksCapped += 1;
    await linkAliases(adapter, fact, resolutions);
  }

  emitMemoryEvent('extraction', normalizedScope, options, Date.now() - startedAt, {
    workingMemoryId,
    extractedCount: extracted.length,
    createdCount: news.length,
    // For so many of them there may be more to link to.
    ...(linksCapped > 0 && { linksCapped }),
  });
  return news.map(({ fact }) => fact);
}

/** An extractor that makes the same mistake each time must not keep the other facts from being read. */
function isWellFormed(fact: ExtractedFact, logger?: Logger): boolean {
  try {
    assertNonEmpty(fact.fact, 'fact');
    assertFactType(fact.factType);
    assertFactConfidence(fact.confidence);
    return true;
  } catch (error) {
    logger?.warn('memory.extraction.fact_refused', { error: String(error) });
    return false;
  }
}

/** So many facts are looked at for one that a new fact has to do with, so it gets no more links. */
const MOST_ALIKE = 20;
export const READS_FOR_LINKS = 400;

const factsLike = async (
  adapter: AsyncStorageAdapter,
  fact: MemoryScope & Pick<KnowledgeMemory, 'fact'>,
): Promise<KnowledgeMemory[]> => {
  const options = { limit: MOST_ALIKE, mostReads: READS_FOR_LINKS, includeProvisional: true };
  return (await adapter.searchKnowledge(fact, fact.fact, options)).map(({ item }) => item);
};

/** Ties a fact in which an alias was resolved to one that is about the name it stands for. */
async function linkAliases(
  adapter: AsyncStorageAdapter,
  fact: KnowledgeMemory,
  resolutions: AliasResolution[],
): Promise<void> {
  for (const { canonical } of resolutions) {
    const name = canonical.toLowerCase();
    if (!fact.fact.toLowerCase().includes(name)) continue;
    const about = (await factsLike(adapter, { ...fact, fact: canonical })).find(
      ({ id, fact_subject: subject, fact_value: value }) =>
        id !== fact.id && [subject?.toLowerCase(), value?.toLowerCase()].includes(name),
    );
    if (about) await linkKnowledge(adapter, fact, about.id, 'alias_resolution', { confidence: 1 });
  }
}
