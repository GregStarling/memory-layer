/**
 * One random history runs through every adapter, and after each operation all of them
 * must show the same: result or error class, the things it names or makes, new events,
 * and the lists of what is current, in the order they are given. At each `look` and at the
 * end every read of the storage contract is compared, from each scope of the history and at
 * each scope level. coverage.test.ts proves that: it breaks every read and every write.
 *
 * What is not compared is listed in differential.ts, in two tables: DOCUMENTED, with the
 * place in the contract that allows it, and BREAKS, which are faults. Each break is
 * pinned below by its shrunk counterexample.
 *
 * The default run is a quick look at a few new histories a day, after one fixed history
 * that has every operation and every field in it. PROPERTY_RUNS=1000 looks harder.
 * POSTGRES_TEST_URL adds Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MEMORY, POSTGRES_ENABLED, SQLITE, WRAPPED, openPostgres } from './backends.js';
import type { Backend } from './backends.js';
import { BREAKS, FIXED, DOCUMENTED, compare } from './differential.js';
import type { Break } from './differential.js';
import { EVERYTHING } from './everything.js';
import { check, genText, overHistories, pinned } from './kit.js';
import type { History, HistoryOptions } from './kit.js';

let postgres: Awaited<ReturnType<typeof openPostgres>> | null = null;
beforeAll(async () => {
  if (POSTGRES_ENABLED) postgres = await openPostgres();
}, 60_000);
afterAll(async () => {
  await postgres?.close();
});

const PAIRS: ReadonlyArray<{ name: string; pair: () => readonly Backend[]; breaks: readonly Break[]; enabled: boolean }> = [
  { name: 'memory/sqlite', pair: () => [MEMORY, SQLITE], breaks: BREAKS, enabled: true },
  { name: 'memory/postgres', pair: () => [MEMORY, postgres!], breaks: BREAKS, enabled: POSTGRES_ENABLED },
  // The same adapter twice, so none of its own faults can show.
  { name: 'memory/wrapped', pair: () => [MEMORY, WRAPPED], breaks: BREAKS.filter(({ on }) => on.includes('wrapped')), enabled: true },
];
const TIMEOUT = 3_600_000;

describe.each(PAIRS)('$name', ({ name, pair, breaks, enabled }) => {
  const agree = (title: string, runs: number, options: HistoryOptions, examples: readonly History[] = []): void => {
    it.skipIf(!enabled)(title, { timeout: TIMEOUT }, () =>
      check({ name: `${name}: ${title}`, runs, examples, ...overHistories(options), test: (history) => compare(pair(), history, breaks) }));
  };
  agree('agree on histories of plain words', 24, { max: 20 }, [EVERYTHING]);
  agree('agree on histories of odd text', 12, { max: 14, text: genText }, [
    [{ op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'tangoe' }],
    [{ op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: '--tangoe\u0301' }],
  ]);
  // Every scope differs from A in one field only. The two of EVERYTHING differ in the tenant.
  agree('agree on scopes that are nearly the same', 6, { max: 14, scopes: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] });

  if (name !== 'memory/wrapped') {
    for (const known of FIXED) {
      agree(`regression: ${known.id}`, 0, {}, [known.history]);
    }
    agree('reject dangling evidence without keeping a partial batch', 8, {
      scopes: ['A'], max: 12, dangling: 0.4,
      weights: { turn: 2, fact: 2, evidence: 4, candidate: 1 },
    }, [[
      { op: 'fact', as: 'f1', scope: 'A', text: 'one' },
      { op: 'batch', items: [
        { op: 'evidence', as: 'e1', scope: 'A', fact: 'f1', text: 'valid' },
        { op: 'evidence', as: 'e2', scope: 'A', fact: 'f0', text: 'missing' },
      ] },
    ]]);
  }

  const own = breaks.filter(({ kind }) => kind.startsWith(name));
  for (const known of own) {
    const others = breaks.filter((other) => other !== known);
    it.skipIf(!enabled).fails(`${known.id}: ${known.reason}`, { timeout: TIMEOUT }, () =>
      pinned({
        name: known.id,
        kind: known.kind,
        examples: [known.history],
        runs: 0,
        ...overHistories(),
        test: (history) => compare(pair(), history, others),
      }));
  }

  it.skipIf(!enabled)('hides each known break, and nothing else, from the comparisons above', { timeout: TIMEOUT }, async () => {
    for (const known of own) await compare(pair(), known.history, breaks);
  });
});

describe('the tables', () => {
  it('give a reference for everything that is not compared', () => {
    for (const { reference } of DOCUMENTED) expect(reference).toMatch(/^contracts\/\w+\.ts, /);
    const cases = [...FIXED, ...BREAKS];
    for (const { source } of cases) expect(source).toMatch(/^adapters\//);
    expect(new Set(cases.map(({ id }) => id)).size).toBe(cases.length);
  });
});
