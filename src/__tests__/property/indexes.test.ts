/**
 * After every operation of a random history, whatever it was, what SQLite keeps for ranking and
 * for word search is what its rows say. So an index can be neither wrong nor behind.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import { ranksOf, wordIndexOf } from '../helpers/indexes.js';
import { SQLITE, Session, scopesOf, withClock } from './backends.js';
import { EVERYTHING } from './everything.js';
import { LEVELS, SCOPES, check, findFailure, genText, overHistories, violated } from './kit.js';
import type { History, Property } from './kit.js';

const inStep =
  (sabotage?: string) =>
  async (history: History): Promise<void> => {
    const directory = mkdtempSync(join(tmpdir(), 'indexes-'));
    const path = join(directory, 'memory.db');
    const store = createSQLiteAdapter(path);
    const raw = new Database(path);
    try {
      if (sabotage) raw.exec(sabotage);
      await withClock(async (clock) => {
        const session = new Session(SQLITE, store, scopesOf(history));
        for (const op of history) {
          if (op.op === 'wait') clock.set(clock.now + op.seconds);
          else await session.apply(op);
          same('facts by word', wordIndexOf(raw, 'fact'));
          same('turns by word', wordIndexOf(raw, 'turn'));
          for (const name of session.scopes) {
            for (const level of LEVELS) same('facts by rank', await ranksOf(store, SCOPES[name], level));
          }
        }
      });
    } finally {
      raw.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };

function same(kind: string, { held, wanted }: { held: unknown; wanted: unknown }): void {
  const [left, right] = [held, wanted].map((side) => JSON.stringify(side));
  if (left !== right) violated(kind, `held ${left}\nwanted ${right}`);
}

/** Mostly what makes, changes and takes away facts and turns. */
const WEIGHTS = {
  wait: 3,
  turn: 6,
  archive: 3,
  summary: 3,
  log: 2,
  fact: 12,
  updateFact: 6,
  touch: 5,
  touchAll: 5,
  retire: 5,
  supersede: 4,
  candidate: 2,
  promote: 2,
  batch: 4,
  atomic: 4,
  caught: 3,
};
const property = (test: Property<History>['test'], runs: number): Property<History> => ({
  name: 'indexes are in step',
  runs,
  ...overHistories({ max: 30, weights: WEIGHTS }),
  test,
});

describe('the indexes of a SQLite file', () => {
  it('say what the rows say, after every operation', { timeout: 3_600_000 }, () =>
    check({ ...property(inStep(), 25), examples: [EVERYTHING] }),
  );

  it('say so of any text', { timeout: 3_600_000 }, () =>
    check({
      ...property(inStep(), 10),
      ...overHistories({ max: 14, weights: WEIGHTS, text: genText }),
    }),
  );

  it.each([
    [
      'facts by word',
      "CREATE TRIGGER fault AFTER INSERT ON word_count BEGIN UPDATE word_count SET most = 9 WHERE shelf IN (SELECT shelf FROM word_shelf WHERE kind = 'fact'); END",
    ],
    [
      'turns by word',
      "CREATE TRIGGER fault AFTER INSERT ON turns BEGIN UPDATE word_index SET through = new.id WHERE kind = 'turn'; END",
    ],
  ])('notices a fault in the %s', { timeout: 600_000 }, async (kind, sql) => {
    const failure = await findFailure({ ...property(inStep(sql), 50), maxShrinks: 0 });
    expect(failure?.kind).toBe(kind);
  });
});
