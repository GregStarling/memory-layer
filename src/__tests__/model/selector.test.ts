/**
 * The selector reads a cell page by page, and stops where nothing that is left can be better. Here
 * cells are longer than a page, which property/selection.test.ts seldom has. What it chooses has to
 * be what it chooses when every fact is read before the first choice.
 */
import { describe, expect, it } from 'vitest';
import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { answersFrom } from '../../adapters/shared/ranks.js';
import { normalizeScope } from '../../contracts/identity.js';
import { DEFAULT_CONTEXT_POLICY } from '../../contracts/policy.js';
import type { RankReply, RankRequest } from '../../contracts/ranking.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { run } from '../../core/belief/program.js';
import { selectKnowledge, type RankQuestion } from '../../core/select.js';

const NOW = 1_800_000_000;
const DAY = 86_400;
const SCOPE = normalizeScope({ tenant_id: 't', system_id: 's', scope_id: 'x' });

const ROW = createInMemoryAdapter().insertKnowledgeMemory({
  ...{ ...SCOPE, fact: 'something', fact_type: 'reference', knowledge_state: 'trusted' },
  ...{ knowledge_class: 'project_fact', source: 'user_stated', confidence: 'high' },
});

interface Case {
  /** How many facts each cell has, of which trust, and how many seconds lie between their uses. */
  cells: { trust: number; facts: number; apart: number }[];
  recencyWeight: number;
  diversityPenalty: number;
}
const CASES: Case[] = [7, 8, 9, 16, 24, 40].flatMap((facts) =>
  [
    { trust: 1, facts: 0, apart: 0 },
    { trust: 1, facts: 9, apart: 0 },
    { trust: 0.7, facts: 1, apart: 60 },
    { trust: 0.7, facts: 9, apart: 60 },
  ].flatMap((other) =>
    [0, 1, DAY].flatMap((apart) =>
      [0, 0.2, 3].flatMap((recencyWeight) =>
        [0, 0.1].map((diversityPenalty) => ({
          cells: [{ trust: 1, facts, apart }, other],
          ...{ recencyWeight, diversityPenalty },
        })),
      ),
    ),
  ),
);

const factsOf = ({ cells }: Case): KnowledgeMemory[] =>
  cells.flatMap(({ trust, facts, apart }, cell) =>
    Array.from({ length: facts }, (_, i) => ({
      ...{ ...ROW, id: cell * 100 + i + 1, trust_score: trust, last_accessed_at: NOW - i * apart },
      visibility_class: cell === 0 ? 'private' : 'workspace',
      slot_key: i % 3 === 0 ? 'db' : null,
    })),
  );

type Answers = (request: RankRequest) => RankReply;
/** The ids that are chosen. If all are to be read first, each is a hit that counts for nothing. */
function chosen(one: Case, readsAllFirst: boolean, answers: Answers = answersFrom(factsOf(one))) {
  const { recencyWeight, diversityPenalty } = one;
  const limits = { maxKnowledgeItems: 30, taskRelevantLimit: 30, maxPerFactType: 30 };
  const question: RankQuestion = {
    ...{ scope: SCOPE, now: NOW, isWide: false, relevant: new Set(), admits: () => true },
    policy: { ...DEFAULT_CONTEXT_POLICY, ...limits, recencyWeight, diversityPenalty },
    lexicalRanks: new Map(readsAllFirst ? factsOf(one).map(({ id }) => [id, 0]) : []),
    semanticRanks: new Map(),
  };
  return run(selectKnowledge(question), answers).taskRelevant.facts.map(({ id }) => id);
}

describe('a selector that stops reading', () => {
  it('chooses what it would with every fact read, however long a cell is', () => {
    for (const one of CASES) {
      expect(chosen(one, false), JSON.stringify(one)).toEqual(chosen(one, true));
    }
  });

  it('would not if a page did not begin with the facts that were used last', () => {
    const unsorted = (one: Case): Answers => {
      const answers = answersFrom(factsOf(one));
      return (request) => {
        if (request.op !== 'entries') return answers(request);
        const all = [...(answers({ ...request, after: null, limit: 1000 }) as { id: number }[])];
        all.reverse();
        const start = request.after ? all.findIndex(({ id }) => id === request.after!.id) + 1 : 0;
        return all.slice(start, start + request.limit) as RankReply;
      };
    };
    const isSame = (one: Case): boolean =>
      chosen(one, false, unsorted(one)).join() === chosen(one, true).join();
    expect(CASES.every(isSame)).toBe(false);
  });
});
