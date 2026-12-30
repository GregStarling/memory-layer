import { matchesScope, normalizeScope, type NormalizedMemoryScope } from '../contracts/identity.js';
import type { ContextPolicy } from '../contracts/policy.js';
import type { LinkedFacts, RankCell, RankEntry, RankProgram } from '../contracts/ranking.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { isKept } from '../adapters/shared/input.js';
import { isBefore } from '../adapters/shared/ranks.js';
import { normalizeFactText } from './extractor.js';
import type { KnowledgeCopies, KnowledgeSelectionReason } from './memory-context.js';
import { objectiveLink, rankKnowledge, usageScores } from './retrieval.js';

type Placed = Omit<RankCell, 'key'>;
type Program<T> = ReturnType<RankProgram<T>>;

/** What is asked of the facts, and which of them may answer. */
export interface RankQuestion {
  scope: NormalizedMemoryScope;
  policy: Required<ContextPolicy>;
  /** The words of the question, of the last summary and of the objectives. */
  relevant: ReadonlySet<string>;
  lexicalRanks: ReadonlyMap<number, number>;
  semanticRanks: ReadonlyMap<number, number>;
  now: number;
  /** Whether facts of other scopes are asked too. */
  isWide: boolean;
  /** Cells are asked as well, with the highest trust in them: more trust must never keep a fact out. */
  admits(fact: Placed): boolean;
  /** Facts made later are left out. */
  asOf?: number;
  /** Whether to score every fact, so that all those left out can be listed. */
  readsAll?: boolean;
}

type Scores = Omit<
  KnowledgeSelectionReason,
  'knowledgeMemoryId' | 'bucket' | 'diversityPenalty' | 'finalScore' | 'explanation'
>;

interface Candidate extends Scores {
  /** What it says, if other scopes may say it too. */
  claim: string | null;
  item: RankEntry & Placed;
  baseScore: number;
}

export interface Chosen {
  facts: KnowledgeMemory[];
  reasons: KnowledgeSelectionReason[];
}

export interface KnowledgeSelection {
  trustedCore: Chosen;
  /** Trusted facts and what was stored on purpose. */
  taskRelevant: Chosen;
  provisional: Chosen;
  disputed: Chosen;
  /** The facts that were scored, best first. */
  considered: Array<RankEntry & Placed>;
  /** Where else facts that were chosen are held. Such a copy takes no place of its own. */
  copies: KnowledgeCopies;
}

/** What is left to read of a cell. */
interface Unread {
  cell: RankCell;
  after: RankEntry | null;
  limit: number;
  /** No fact in it scores more that is in one of the `askedSlots`, and no other fact. */
  bounds: { inSlots: number; elsewhere: number };
}

const FIRST_PAGE = 8;
const LONGEST_PAGE = 1024;
/** So many are shown of what was stored on purpose, guessed, or disputed, however much is trusted. */
const FEW = 4;
/** After so many entries the store is asked for the facts that are linked the most. */
const FIRST_LOOK = 64;
const TRUSTED_CORE = new Set(['identity', 'constraint', 'preference']);

/**
 * Chooses the facts of a context, each time the best of those that are left, exactly as if every
 * fact had been scored. Cells are read best first, and only while one could still hold a better
 * fact than the best one known. Of two that score the same, the one used last comes first, then
 * the newest.
 */
export function* selectKnowledge(question: RankQuestion): Program<KnowledgeSelection> {
  const { policy, relevant, lexicalRanks, semanticRanks } = question;
  const candidates: Candidate[] = [];
  const met = new Set<number>();
  const taken = new Set<number>();
  const unread = new Set<Unread>();
  /** The facts chosen, by what they say. */
  const said = new Map<string | null, number>();

  function score(fact: Placed, objectiveLinkScore: number, id = 0) {
    const signals = {
      lexicalScore: lexicalRanks.get(id) ?? 0,
      semanticScore: semanticRanks.get(id) ?? 0,
      ...usageScores(fact, question.now),
    };
    const { trustScore, classImportanceScore, finalScore } = rankKnowledge({
      knowledge: fact,
      ...signals,
      objectiveLinkScore,
      policy,
      scope: question.scope,
      preferLocalTrusted: true,
      preferLineageMemory: question.isWide,
    });
    return { ...signals, trustScore, classImportanceScore, baseScore: finalScore };
  }

  function meet(item: RankEntry & Placed): void {
    if (met.has(item.id) || item.created_at > (question.asOf ?? Infinity)) return;
    if (!question.admits(item)) return;
    met.add(item.id);
    const claim = question.isWide ? normalizeFactText(item.fact) : null;
    candidates.push({ item, claim, ...score(item, objectiveLink(item.fact, relevant), item.id) });
  }

  // With a weight below zero the best numbers in a cell do not make its best score.
  const isBounded = [
    policy.recencyWeight,
    policy.importanceWeight,
    policy.trustWeight,
    policy.evidenceWeight,
    policy.objectiveLinkWeight,
    policy.contradictionPenalty,
    policy.localTrustedBonus,
    policy.diversityPenalty,
  ].every((weight) => weight >= 0);
  let entriesRead = 0;
  let nextLook = isBounded && relevant.size > 0 ? FIRST_LOOK : Infinity;
  /** How much an unread fact can be linked, in one of the slots and elsewhere. */
  let askedSlots: string[] = [];
  const anyLink = relevant.size > 0 ? 1 : 0;
  const mostLinked = { inSlots: anyLink, elsewhere: anyLink };
  /** The hits of the question are met first, so what is unread has no score as a hit. */
  function boundsOf({ cell, after }: Pick<Unread, 'cell' | 'after'>): Unread['bounds'] {
    const best = { ...cell, last_accessed_at: (after ?? cell).last_accessed_at };
    const boundFor = (link: number) => (isBounded ? score(best, link).baseScore : Infinity);
    return { inSlots: boundFor(mostLinked.inSlots), elsewhere: boundFor(mostLinked.elsewhere) };
  }

  function* readOn(part: Unread): Program<void> {
    const { cell, after, limit } = part;
    const entries = (yield { op: 'entries', cell, after, limit }) as RankEntry[];
    entriesRead += entries.length;
    for (const entry of entries) meet({ ...cell, ...entry });
    if (entries.length < limit) {
      unread.delete(part);
      return;
    }
    part.after = entries[limit - 1];
    part.limit = Math.min(limit * 2, LONGEST_PAGE);
    part.bounds = boundsOf(part);
  }

  /** Meets the facts that are linked the most, and tells how much the others can be. */
  function* readLinked(without: string[]): Program<number> {
    const words = [...relevant];
    // Twice as many as were read, so that one look is often enough for words that few facts have.
    const linked = yield { op: 'linked', words, without, limit: 2 * entriesRead };
    const { ids, most } = linked as LinkedFacts;
    const unmet = ids.filter((id) => !met.has(id));
    for (const fact of (yield { op: 'facts', ids: unmet }) as KnowledgeMemory[]) meet(fact);
    return most;
  }

  /** The facts of a slot that was taken are often linked alike, so the others are asked for apart. */
  function* lowerBounds(slots: string[]): Program<void> {
    askedSlots = slots;
    const most = yield* readLinked([]);
    mostLinked.inSlots = most;
    const isOpen = most > 0 && most < 1 && slots.length > 0;
    mostLinked.elsewhere = isOpen ? yield* readLinked(slots) : most;
    nextLook = most > 0 ? 2 * nextLook : Infinity;
    for (const part of unread) part.bounds = boundsOf(part);
  }

  /** What a choice has taken so far, for a second one that goes on with it. */
  const nothingYet = () => ({
    countOfType: new Map<string, number>(),
    penaltyOfSlot: new Map<string, number>(),
  });

  function* choose(
    bucket: KnowledgeSelectionReason['bucket'],
    limit: number,
    belongs: (item: Placed) => boolean,
    { countOfType, penaltyOfSlot } = nothingYet(),
  ): Program<KnowledgeSelectionReason[]> {
    const reasons: KnowledgeSelectionReason[] = [];
    const typePenalty = ({ fact_type: type }: Placed): number => {
      const count = countOfType.get(type) ?? 0;
      return count < policy.maxPerFactType ? count * policy.diversityPenalty : Infinity;
    };

    while (reasons.length < limit) {
      let best: { candidate: Candidate; score: number; penalty: number } | null = null;
      let compared = 0;
      for (;;) {
        for (; compared < candidates.length; compared += 1) {
          const candidate = candidates[compared];
          const { item } = candidate;
          if (!belongs(item) || taken.has(item.id) || said.has(candidate.claim)) continue;
          const penalty = typePenalty(item) + (penaltyOfSlot.get(item.slot_key ?? '') ?? 0);
          const final = candidate.baseScore - penalty;
          if (final === -Infinity) continue;
          if (
            !best ||
            final > best.score ||
            (final === best.score && isBefore(item, best.candidate.item))
          )
            best = { candidate, score: final, penalty };
        }
        let next: Unread | null = null;
        let highest = best?.score ?? -Infinity;
        const penalties = askedSlots.map((slot) => penaltyOfSlot.get(slot) ?? 0);
        const leastInSlots = penalties.length > 0 ? Math.min(...penalties) : 0;
        for (const part of unread) {
          if (!belongs(part.cell)) continue;
          const penalty = typePenalty(part.cell);
          const { inSlots, elsewhere } = part.bounds;
          const bound = Math.max(elsewhere - penalty, inSlots - (penalty + leastInSlots));
          const start = part.after ?? { ...part.cell, id: Infinity };
          if (
            bound > highest ||
            (bound === highest && !next && best && isBefore(start, best.candidate.item))
          ) {
            next = part;
            highest = bound;
          }
        }
        if (!next) break;
        yield* entriesRead < nextLook ? readOn(next) : lowerBounds([...penaltyOfSlot.keys()]);
      }
      if (!best) break;

      const { candidate, penalty } = best;
      const { item, claim, baseScore: _, ...scores } = candidate;
      const { fact_type: type, slot_key: slot } = item;
      taken.add(item.id);
      if (claim !== null) said.set(claim, item.id);
      countOfType.set(type, (countOfType.get(type) ?? 0) + 1);
      if (slot) penaltyOfSlot.set(slot, (penaltyOfSlot.get(slot) ?? 0) + policy.diversityPenalty);
      reasons.push({
        knowledgeMemoryId: item.id,
        bucket,
        ...scores,
        diversityPenalty: penalty,
        finalScore: best.score,
        explanation: `${bucket}:${item.knowledge_state}:${item.knowledge_class}`,
      });
    }
    return reasons;
  }

  const hits = new Set([...lexicalRanks.keys(), ...semanticRanks.keys()]);
  for (const fact of (yield { op: 'facts', ids: [...hits] }) as KnowledgeMemory[]) meet(fact);
  for (const cell of (yield { op: 'cells' }) as RankCell[]) {
    if (question.admits(cell)) {
      const part = { cell, after: null, limit: FIRST_PAGE };
      unread.add({ ...part, bounds: boundsOf(part) });
    }
  }

  const { maxKnowledgeItems, trustedCoreLimit, taskRelevantLimit } = policy;
  const isTrusted = (item: Placed): boolean => item.knowledge_state === 'trusted';
  const isCore = (item: Placed): boolean => TRUSTED_CORE.has(item.knowledge_class);
  // One place at least is for what the question finds.
  const places = Math.min(
    trustedCoreLimit,
    Math.max(3, Math.floor(maxKnowledgeItems / 2)),
    maxKnowledgeItems - (hits.size > 0 ? 1 : 0),
  );
  const core = yield* choose('trusted_core', places, (item) => isTrusted(item) && isCore(item));
  // What was stored on purpose takes the places in the core that trusted facts leave.
  const kept = yield* choose(
    'provisional',
    places - core.length,
    (item) => isKept(item) && isCore(item),
  );
  const isStated = (item: Placed): boolean => isTrusted(item) || isKept(item);
  const free = maxKnowledgeItems - core.length - kept.length;
  const room = Math.min(taskRelevantLimit, Math.max(0, free));
  // What the question finds comes before what has nothing to do with it.
  const taking = nothingYet();
  const task = yield* choose(
    'task_relevant',
    room,
    (item) => isStated(item) && 'id' in item && hits.has(item.id as number),
    taking,
  );
  task.push(...(yield* choose('task_relevant', room - task.length, isStated, taking)));
  const shown = candidates.filter(({ item }) => taken.has(item.id) && isKept(item)).length;
  const more = yield* choose('provisional', FEW - shown, isKept);
  const provisional = yield* choose(
    'provisional',
    FEW,
    (item) => item.knowledge_state === 'provisional' && !isKept(item),
  );
  const disputed = yield* choose('disputed', FEW, (item) => item.knowledge_state === 'disputed');
  if (question.readsAll) for (const part of unread) while (unread.has(part)) yield* readOn(part);

  const rows = (yield { op: 'facts', ids: [...taken] }) as KnowledgeMemory[];
  const byId = new Map(rows.map((fact) => [fact.id, fact]));
  const chosen = (reasons: KnowledgeSelectionReason[]): Chosen => ({
    facts: reasons.map(({ knowledgeMemoryId: id }) => byId.get(id)!),
    reasons,
  });
  const copies: KnowledgeCopies = {};
  for (const { item, claim } of candidates) {
    const id = said.get(claim);
    const held = id !== undefined && byId.get(id);
    if (held && !matchesScope(held, item)) (copies[held.id] ??= []).push(normalizeScope(item));
  }
  return {
    copies,
    trustedCore: chosen(core),
    taskRelevant: chosen([...kept, ...task, ...more]),
    provisional: chosen(provisional),
    disputed: chosen(disputed),
    considered: candidates.sort((a, b) => b.baseScore - a.baseScore).map(({ item }) => item),
  };
}
