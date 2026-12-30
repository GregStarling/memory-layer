/**
 * What Postgres keeps for ranking and for word search is what its rows say, after every operation
 * of a random history. And it finds what SQLite finds: the same rows with the same ranks in the
 * same order, for questions of any number of words.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { containing } from '../../adapters/shared/words.js';
import { scopeValues } from '../../contracts/identity.js';
import { postgresIndexOf, ranksOf } from '../helpers/indexes.js';
import {
  POSTGRES_ENABLED,
  SQLITE,
  Session,
  openPostgres,
  scopesOf,
  withClock,
  withSession,
} from './backends.js';
import { BREAKS, avoiding } from './differential.js';
import { EVERYTHING } from './everything.js';
import {
  LEVELS,
  SCOPES,
  WORDS,
  check,
  findFailure,
  genText,
  overHistories,
  violated,
} from './kit.js';
import type { History, Property } from './kit.js';

let postgres: Awaited<ReturnType<typeof openPostgres>>;
beforeAll(async () => {
  if (POSTGRES_ENABLED) postgres = await openPostgres();
}, 60_000);
afterAll(async () => {
  await postgres?.close();
}, 60_000);

/** Mostly what makes, changes and takes away facts and turns. */
const WEIGHTS = {
  wait: 2,
  turn: 8,
  archive: 2,
  summary: 2,
  log: 1,
  fact: 16,
  updateFact: 5,
  touch: 4,
  touchAll: 3,
  retire: 5,
  supersede: 3,
  playbook: 3,
  batch: 5,
  atomic: 4,
  caught: 3,
};
const QUESTIONS = [
  WORDS.join(' '),
  `${WORDS[0]} ${WORDS[1]}`,
  `${WORDS[2]} ${WORDS[2]} ${WORDS[4]} nothing`,
  `${WORDS[3]}, ${WORDS[5]} ${WORDS[0]}?`,
];

/** Of one group whose words may stand in one turn, too. */
const GROUPS = [
  [[WORDS[0], WORDS[1], WORDS[2]]],
  [[`${WORDS[0]} ${WORDS[1]}`, WORDS[0]]],
  [[WORDS[0], WORDS[3]], [WORDS[1]]],
];

function same(kind: string, { held, wanted }: { held: unknown; wanted: unknown }): void {
  const [left, right] = [held, wanted].map((side) => JSON.stringify(side));
  if (left !== right) violated(kind, `held ${left}\nwanted ${right}`);
}

/** The turns with a word of each group, each once, the newest first. */
async function turnsByWords({
  store,
  scopes,
}: Session): Promise<{ held: unknown; wanted: unknown }> {
  const [held, wanted]: unknown[][] = [[], []];
  for (const name of scopes) {
    const { rows } = await postgres.pool.query(
      `SELECT id::int, content FROM turns WHERE tenant_id = $1 AND system_id = $2 AND workspace_id = $3
         AND collaboration_id = $4 AND scope_id = $5 ORDER BY id DESC`,
      scopeValues(SCOPES[name]),
    );
    for (const groups of GROUPS) {
      const ids = rows.filter(containing(groups)).map(({ id }) => id);
      for (const limit of [2, 100]) {
        const found = await store.findTurnsByWords!(SCOPES[name], { groups, limit });
        held.push([name, groups, limit, found.map(({ id }) => id)]);
        wanted.push([name, groups, limit, ids.slice(0, limit)]);
      }
    }
  }
  return { held, wanted };
}

/** Every hit of the questions, at each level, by the label of the row. */
async function answersOf({ store, labels, scopes }: Session): Promise<string[]> {
  const found: string[] = [];
  for (const name of scopes) {
    const scope = SCOPES[name];
    for (const question of QUESTIONS) {
      for (const limit of [1, 3, 100]) {
        const all = { limit, activeOnly: false, includeProvisional: true, includeDisputed: true };
        for (const options of [{ limit }, all, { ...all, everyWord: true }]) {
          const list = (
            what: string,
            kind: 'fact' | 'turn' | 'playbook',
            hits: ReadonlyArray<{ item: { id: number }; rank: number }>,
          ) =>
            found.push(
              JSON.stringify([
                name,
                what,
                question,
                options,
                hits.map(({ item, rank }) => [labels.ref(kind, item.id), rank]),
              ]),
            );
          list('turns', 'turn', await store.searchTurns(scope, question, options));
          list('facts', 'fact', await store.searchKnowledge(scope, question, options));
          list('playbooks', 'playbook', await store.searchPlaybooks(scope, question, options));
          for (const level of LEVELS)
            list(
              level,
              'fact',
              await store.searchKnowledgeCrossScope(scope, level, question, options),
            );
        }
      }
    }
  }
  return found;
}

const inStep =
  (sabotage?: string) =>
  (history: History): Promise<void> =>
    withClock((clock) =>
      withSession(postgres, scopesOf(history), async (session) => {
        for (const op of history) {
          if (op.op === 'wait') clock.set(clock.now + op.seconds);
          else await session.apply(op);
          if (sabotage) await postgres.pool.query(sabotage);
          same('facts by word', await postgresIndexOf(postgres.pool, 'fact'));
          same('turns by word', await postgresIndexOf(postgres.pool, 'turn'));
          same('turns with words of every group', await turnsByWords(session));
          for (const name of session.scopes)
            for (const level of LEVELS)
              same('facts by rank', await ranksOf(session.store, SCOPES[name], level));
        }
      }),
    );

/** Where the two differ for another reason: Postgres takes a turn without text, and a successor that does not exist. */
const APART = BREAKS.filter(
  ({ id, on }) =>
    id === 'memory-dangling-references' || on.includes('sqlite') !== on.includes('postgres'),
);

const asSQLite = (original: History): Promise<void> => {
  const history = avoiding(APART, original);
  return withClock((clock) =>
    withSession(SQLITE, scopesOf(history), (first) =>
      withSession(postgres, scopesOf(history), async (second) => {
        for (const op of history) {
          if (op.op === 'wait') clock.set(clock.now + op.seconds);
          else for (const session of [first, second]) await session.apply(op);
        }
        const [wanted, held] = [await answersOf(first), await answersOf(second)];
        held.forEach((answer, i) => same('search', { held: answer, wanted: wanted[i] }));
      }),
    ),
  );
};

const property = (
  test: Property<History>['test'],
  runs: number,
  text?: typeof genText,
): Property<History> => ({
  name: 'Postgres indexes',
  runs,
  ...overHistories({ max: 24, weights: WEIGHTS, ...(text && { text }) }),
  test,
});

describe.skipIf(!POSTGRES_ENABLED)('the indexes of a Postgres schema', () => {
  it('say what the rows say, after every operation', { timeout: 3_600_000 }, () =>
    check({ ...property(inStep(), 8), examples: [EVERYTHING] }),
  );

  it('say so of any text', { timeout: 3_600_000 }, () => check(property(inStep(), 4, genText)));

  it(
    'find what SQLite finds, in the same order and with the same ranks',
    { timeout: 3_600_000 },
    () => check({ ...property(asSQLite, 12), examples: [EVERYTHING] }),
  );

  it('find the same in any text', { timeout: 3_600_000 }, () =>
    check({
      ...property(asSQLite, 6, genText),
      // A missing source must not leave an extra row in the ranking corpus.
      examples: [[
        { op: 'fact', as: 'f6', scope: 'A', text: 'a' },
        { op: 'fact', as: 'f7', scope: 'A', text: 'bravo' },
        { op: 'fact', as: 'f8', scope: 'A', text: 'a', summary: 'm2' },
      ]],
    }),
  );

  it.each([
    [
      'facts by word',
      `UPDATE word_count SET holders = holders + 1 WHERE shelf IN (SELECT shelf FROM word_shelf WHERE kind = 'fact')`,
    ],
    [
      'turns by word',
      `DELETE FROM word_entry WHERE word <> '' AND shelf IN (SELECT shelf FROM word_shelf WHERE kind = 'turn')`,
    ],
  ])('notices a fault in the %s', { timeout: 600_000 }, async (kind, sql) => {
    const failure = await findFailure({ ...property(inStep(sql), 20), maxShrinks: 0 });
    expect(failure?.kind).toBe(kind);
  });
});
