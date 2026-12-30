import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import { formatContextForPrompt } from '../../core/formatter.js';
import { createMemoryManager, type MemoryManagerConfig } from '../../core/manager.js';
import { createExtractiveSummarizer } from '../../summarizers/extractive.js';
import type { StorageAdapter } from '../../contracts/storage.js';

const HERE = { tenant_id: 't', system_id: 's', scope_id: 'life' };
const STORES: Array<[string, () => StorageAdapter]> = [
  ['in memory', () => createInMemoryAdapter()],
  ['SQLite', () => createSQLiteAdapter(':memory:')],
];

/** With the budget that `createMemory` gives a chat agent. */
const open = (
  adapter: StorageAdapter,
  sessionId = 'main',
  more: Partial<MemoryManagerConfig> = {},
) =>
  createMemoryManager({
    adapter,
    scope: HERE,
    sessionId,
    summarizer: createExtractiveSummarizer(),
    closeAdapter: false,
    contextPolicy: { tokenBudget: 4_000 },
    ...more,
  });

/** The statements that SQLite runs meanwhile, with the rows that each gives and how it finds them. */
async function statementsOf(body: () => unknown) {
  const { prepare } = Database.prototype;
  const seen: Array<{ sql: string; rows: number; plan: string }> = [];
  const spy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    sql: string,
  ) {
    const statement = prepare.call(this, sql);
    const { all } = statement;
    statement.all = (...params: unknown[]) => {
      const rows = all.apply(statement, params);
      const steps = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(...params);
      const plan = (steps as Array<{ detail: string }>).map(({ detail }) => detail).join('\n');
      seen.push({ sql, rows: rows.length, plan });
      return rows;
    };
    return statement;
  });
  try {
    await body();
  } finally {
    spy.mockRestore();
  }
  return seen;
}

describe('work as a history grows', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(STORES)(
    'what a person must not forget stays in the prompt beside many open to-dos: %s',
    async (_, create) => {
      const store = create();
      const memory = open(store);
      await memory.learnFact('I am allergic to peanuts.', 'constraint');
      await memory.learnFact('The database of project atlas is postgres.', 'decision');
      for (let i = 0; i < 400; i += 1)
        await memory.trackWorkItem(`Follow up on ticket ${i} of the backlog`, 'unresolved_work');
      const context = await memory.getContext('What is the database of project atlas?');
      const prompt = formatContextForPrompt(context);
      store.close();
      expect(prompt).toContain('postgres');
      expect(prompt).toContain('peanuts');
    },
  );

  it.each(STORES)(
    'four times as many to-dos take at most eight times the work: %s',
    async (_, create) => {
      const lettersFor = async (count: number): Promise<number> => {
        let letters = 0;
        const store = create();
        const memory = open(store, 'main', {
          tokenEstimator: (text) => {
            letters += text.length;
            return Math.ceil(text.length / 4);
          },
        });
        for (let i = 0; i < 30; i += 1)
          await memory.learnFact(`The colour of door ${i} is shade${i}.`, 'reference');
        for (let i = 0; i < count; i += 1)
          await memory.trackWorkItem(`Follow up on ticket ${i} of the backlog`, 'unresolved_work');
        letters = 0;
        await memory.getContext('What is the colour of door 7?');
        store.close();
        return letters;
      };
      expect((await lettersFor(1_200)) / (await lettersFor(300))).toBeLessThan(8);
    },
  );

  // One question to the event log for each ruling, and SQLite sorts every event of the scope for it.
  it('an export does not sort the whole event log for each correction (SQLite)', async () => {
    const store = createSQLiteAdapter(':memory:');
    const memory = open(store);
    for (let i = 0; i < 10; i += 1) {
      const { id } = await memory.learnFact(`The gadget${i} costs ${i} dollars.`, 'reference');
      const to = `The gadget${i} costs ${i + 50} dollars.`;
      await memory.belief.correct({ kind: 'fact', id }, { to, kind: 'wrong', reason: 'test' });
    }
    const pages = (await statementsOf(() => memory.exportBundle('all'))).filter(
      ({ sql, plan }) => sql.includes('memory_event_log') && plan.includes('TEMP B-TREE FOR ORDER'),
    );
    store.close();
    expect(pages.length).toBeLessThan(10);
  });

});
