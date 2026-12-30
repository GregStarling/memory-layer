/** What the attacks on extraction, recall and the token budget found. Titles start with the id of the attack. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createInMemoryAdapter,
  createMemory,
  estimateTokens,
  formatContextForPrompt,
  parseExtractionResponse,
} from '../../index.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { makeScope } from '../test-helpers.js';

const HERE = makeScope();
const FILLER = [
  'Lunch was good.',
  'The train was late.',
  'I bought a new pen.',
  'Rain again today.',
];

function open(context = {}) {
  const store = createInMemoryAdapter();
  const memory = createMemory({
    adapter: store,
    scope: HERE,
    sessionId: 's1',
    autoCompact: false,
    embeddingGenerator: false,
    policies: {
      monitor: { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 },
      context,
    },
  });
  return { store, memory };
}

describe('statements', () => {
  let { store, memory } = open();
  beforeEach(() => {
    ({ store, memory } = open());
  });
  afterEach(() => memory.close());

  /** The facts that one window of a user's turns leaves. */
  async function learned(...said: string[]): Promise<KnowledgeMemory[]> {
    for (const text of said) await memory.processTurn('user', text);
    await memory.forceCompact();
    return store.getActiveKnowledgeMemory(HERE);
  }
  const trusted = (facts: KnowledgeMemory[]): string[] =>
    facts.filter((fact) => fact.knowledge_state === 'trusted').map(({ fact }) => fact);

  it.each(["We don't require code review.", 'We no longer require code review.'])(
    'CERT-C1 a denial is kept as it was said: %s',
    async (said) => {
      expect((await learned(said)).map(({ fact }) => fact)).toEqual([said]);
    },
  );

  it.each([
    'Maybe the system must use MySQL.',
    'If we grow, the system must use MySQL.',
    'Bob claims the system must use MySQL.',
    'Who said the system must use MySQL?',
  ])('CERT-C2 a qualified clause gives no trusted fact: %s', async (said) => {
    expect(trusted(await learned(said))).toEqual([]);
  });

  it('CERT-C4 a word said twice is no trusted fact', async () => {
    expect(trusted(await learned('mysql mysql.'))).toEqual([]);
  });

  it('CERT-C5 what a speaker takes back in the same window does not stand', async () => {
    const correction = 'I was wrong, the system must store invoices.';
    const facts = trusted(
      await learned('The system must not store invoices.', ...FILLER, correction),
    );
    expect(facts).toContain(correction);
    expect(facts).not.toContain('The system must not store invoices.');
  });

  it('CERT-C10 a summary keeps the denial next to the claim', async () => {
    const claim = 'The billing system must store customer invoices in MySQL.';
    const denial = 'The billing system must not store customer invoices in MySQL.';
    expect(trusted(await learned(claim, denial))).toEqual([denial]);
    expect(store.getActiveWorkingMemory(HERE)[0].summary).toContain(denial);
  });

  it('CERT-C11 what is quoted is not believed', async () => {
    expect(trusted(await learned('Nobody believes "the moon is made of cheese".'))).toEqual([]);
  });

  it('CERT-C12 a doubt repeated is still a doubt', async () => {
    const said = 'Maybe the user prefers vim.';
    expect(trusted(await learned(said, said))).toEqual([]);
  });

  it('CERT-C14 a confidence that means nothing costs one fact, not the answer', () => {
    const facts = [
      { fact: 'a is b', factType: 'reference', confidence: 'high' },
      { fact: 'c is d', factType: 'reference', confidence: 'low' },
    ];
    expect(parseExtractionResponse(JSON.stringify(facts)).map(({ fact }) => fact)).toEqual([
      'a is b',
    ]);
  });

  it('CERT-S2 a prohibition does not dispute itself', async () => {
    const said = 'The system must not use MySQL.';
    expect(trusted(await learned(said))).toEqual([said]);
  });

  it('IND-5c one rule in one turn is one fact, and stands undisputed', async () => {
    const said = 'We must not use tabs.';
    const facts = await learned(said);
    expect(facts.map(({ fact, knowledge_state }) => [fact, knowledge_state])).toEqual([
      [said, 'trusted'],
    ]);
  });

  it('IND-34 two turns are never read as one sentence', async () => {
    const facts = await learned('The user prefers vim and', 'Alice hates mornings');
    expect(facts.map(({ fact }) => fact).filter((fact) => /vim.*Alice/i.test(fact))).toEqual([]);
    expect(trusted(facts)).toEqual([]);
  });

  it('Q-C18 a sentence in another script is kept whole', async () => {
    const said = 'Мы используем PostgreSQL для биллинга.';
    expect((await learned(said)).map(({ fact }) => fact)).toEqual([said]);
  });
});

describe('the token budget', () => {
  const long = (word: string, words: number): string =>
    Array.from({ length: words }, (_, i) => `${word}${i}`).join(' ');

  /** The context for a question about the office after `fill`, and what a host sends of it. */
  async function filled(
    tokenBudget: number,
    fill: (opened: ReturnType<typeof open>) => Promise<unknown>,
    options: Parameters<ReturnType<typeof open>['memory']['getContext']>[1] = {},
  ) {
    const opened = open({ tokenBudget });
    await fill(opened);
    const context = await opened.memory.getContext('Where is the office?', options);
    await opened.memory.close();
    const prompt = formatContextForPrompt(context);
    const turns = context.activeTurns.reduce((sum, turn) => sum + turn.token_estimate, 0);
    expect(context.tokenEstimate).toBe(estimateTokens(prompt) + turns);
    const warning = context.warnings?.find(({ code }) => code === 'token_budget_trimmed');
    return { context, prompt, warning, dropped: context.debugTrace.tokenTrimming };
  }

  it('drops the oldest summaries first, then playbooks, and names them', async () => {
    const { context, warning, dropped } = await filled(600, async ({ store, memory }) => {
      for (const day of [1, 2, 3])
        store.insertWorkingMemory({
          ...{ ...HERE, session_id: 's1', compaction_trigger: 'manual' },
          summary: `The office ${long(`day${day}x`, 100)}.`,
          ...{ key_entities: [], topic_tags: [] },
          ...{ turn_id_start: day, turn_id_end: day, turn_count: 1 },
        });
      await memory.createPlaybook({
        title: 'Where the office is',
        description: 'Where is the office?',
        instructions: `office ${long('step', 400)}`,
      });
    });
    expect(dropped.droppedSummaryIds.length).toBeGreaterThan(0);
    expect(dropped.droppedPlaybookIds).toHaveLength(1);
    expect(context.relevantPlaybooks).toEqual([]);
    expect(warning?.metadata).toMatchObject({
      droppedSummaryIds: dropped.droppedSummaryIds,
      droppedPlaybookIds: dropped.droppedPlaybookIds,
    });
    expect(context.tokenEstimate).toBeLessThanOrEqual(600);
  });

  it.each(['objective', 'unresolved_work'] as const)(
    'cuts a long title and drops what does not fit of work items: %s',
    async (kind) => {
      const one = await filled(1000, ({ memory }) =>
        memory.trackWorkItem(long('office', 3000), kind),
      );
      expect(one.prompt).toContain('office0 office1');
      expect(one.dropped.droppedWorkItemIds).toEqual([]);
      const many = await filled(1000, async ({ memory }) => {
        for (let i = 0; i < 600; i += 1)
          await memory.trackWorkItem(`Office task ${i} ${long('part', 12)}`, kind);
      });
      expect(many.dropped.droppedWorkItemIds?.length).toBeGreaterThan(0);
      expect(many.prompt).toContain('Office task 599 ');
      expect(many.prompt).not.toContain('Office task 0 ');
      expect(many.context.tokenEstimate).toBeGreaterThan(900);
      for (const { context, warning } of [one, many]) {
        expect(warning).toBeDefined();
        expect(context.tokenEstimate).toBeLessThanOrEqual(1000);
      }
    },
  );

  it('gives up what was said before the best fact, the oldest first', async () => {
    const logs = 'and we looked at its logs for a while before we went home.';
    const ask = async (tokenBudget: number) => {
      const { memory } = open({ tokenBudget });
      for (let i = 0; i < 30; i += 1)
        await memory.processTurn('user', `The billing service was slow on day ${i}, ${logs}`);
      for (const [name, port] of Object.entries({ billing: 4100, search: 4101, export: 4102 }))
        await memory.learnFact(`The ${name} service listens on port ${port}`, 'reference');
      const context = await memory.getContext('Which port does the billing service listen on?');
      await memory.close();
      return context;
    };
    const [wide, narrow] = [await ask(3000), await ask(140)];
    const prompt = formatContextForPrompt(narrow);
    expect(prompt).toContain('The billing service listens on port 4100');
    expect(estimateTokens(prompt)).toBeLessThanOrEqual(140);
    const dropped = narrow.debugTrace!.tokenTrimming.droppedStatementTurnIds!;
    const kept = narrow.recall!.statements.map(({ turnId }) => turnId);
    expect(dropped.length).toBeGreaterThan(0);
    expect(Math.max(...dropped)).toBeLessThan(Math.min(...kept, Infinity));
    expect(wide.debugTrace!.tokenTrimming.droppedStatementTurnIds).toEqual([]);
  });

  it('reports a summary that was cut, though the rest fits', async () => {
    const { context, warning } = await filled(1000, async ({ memory }) => {
      await memory.processTurn('user', long('office', 5000));
      await memory.forceCompact();
    });
    expect(warning).toBeDefined();
    expect(context.degradedContext?.isDegraded).toBe(true);
  });

  it('is silent about a cut quote of a turn that is sent whole', async () => {
    const { context, warning } = await filled(3000, ({ memory }) =>
      memory.processTurn('user', `The office ${long('w', 300)}`),
    );
    expect(context.activeTurns).toHaveLength(1);
    expect(warning).toBeUndefined();
  });

  it('says so when nothing more may be omitted and it still does not fit', async () => {
    const { warning } = await filled(20, async () => undefined);
    expect(warning?.message).toContain('over the token budget');
  });

  it.each([undefined, 'Where is the office?'])(
    'Q-C5 one turn of 40,000 characters fits a budget of 1,000 tokens, asked %s',
    async (question) => {
      const { memory } = open({ tokenBudget: 1000 });
      await memory.processTurn('user', 'office '.repeat(5715));
      await memory.learnFact('the office is in Paris', 'constraint');
      const context = await memory.getContext(question);
      const prompt = estimateTokens(formatContextForPrompt(context));
      const turns = context.activeTurns.reduce((sum, turn) => sum + turn.token_estimate, 0);
      expect(prompt + turns).toBeLessThanOrEqual(1000);
      expect(context.tokenEstimate).toBe(prompt + turns);
      expect(context.warnings?.map(({ code }) => code)).toContain('token_budget_trimmed');
      expect(context.relevantKnowledge).toHaveLength(1);
      await memory.close();
    },
  );
});
