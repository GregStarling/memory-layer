/**
 * The models against each real store, in every order that the statements of callers can come in.
 * What two calls about a job are told and leave has to be one of the ends that coordination.ts has
 * for them, and who follows the log of events has to be given all of it, as stream.ts has it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { postgresIndexOf } from '../helpers/indexes.js';
import { insertAs510 } from '../helpers/postgres-5.1.0.js';
import { openPostgres, POSTGRES_ENABLED, withClock } from '../property/backends.js';
import type { Callers } from '../property/interleave.js';
import { IS_COMPLETE } from './explore.js';
import { callsOf, endOn, endsOf, nameOf, PAIRS, prepare, type Pair, type Store } from './pairs.js';
import { commute, openWriters, withinTransactions } from './postgres.js';
import { everySchedule } from './schedules.js';
import { letIn } from './sqlite.js';
import { withModelClock } from './store.js';

vi.setConfig({ testTimeout: 3 * 60 * 60_000, hookTimeout: 120_000 });

/** Every pair where all is explored, and else one of so many, with one that needs a lock. */
const LOCKED = PAIRS.findIndex((pair) => nameOf(pair) === 'held: ann releases || bob accepts');
const oneOf = (many: number): Pair[] =>
  PAIRS.filter((_, i) => IS_COMPLETE || i % many === LOCKED % many);

let tenants = 0;
/** Compares the ends of all schedules of these pairs. `run` gives the end of one after another. */
async function agree(
  store: string,
  pairs: Pair[],
  run: (pair: Pair, tenant: () => string) => AsyncIterable<string>,
): Promise<void> {
  const wrong: string[] = [];
  let schedules = 0;
  for (const pair of pairs) {
    const allowed = withModelClock(() => endsOf(pair));
    const reached = new Set<string>();
    for await (const end of run(pair, () => `pair ${(tenants += 1)}`)) {
      schedules += 1;
      reached.add(end);
    }
    for (const end of reached) if (!allowed.has(end)) wrong.push(`${nameOf(pair)} ends in ${end}`);
    if (reached.size < allowed.size) wrong.push(`${nameOf(pair)} never ends as the model says`);
  }
  console.log(`${store}: ${schedules} schedules of ${pairs.length} of ${PAIRS.length} pairs`);
  expect(wrong).toEqual([]);
}

describe('two calls about a job', () => {
  it('end in memory as the model says, one after the other', () =>
    withClock(() => {
      const store = createInMemoryAdapter();
      return agree('memory', PAIRS, async function* (pair, tenant) {
        for (const first of [0, 1]) {
          const things = await prepare(store, pair.start, tenant());
          const calls = callsOf(pair, things).map((call) => async () => call(store));
          const one = await Promise.allSettled([calls[first]()]);
          const other = await Promise.allSettled([calls[1 - first]()]);
          const results = first === 0 ? [...one, ...other] : [...other, ...one];
          yield await endOn(store, pair, things, results);
        }
      });
    }),
  );

  describe('on two connections to one SQLite file', () => {
    let dir: string;
    let stores: StorageAdapter[];
    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-'));
      stores = [1, 2].map(() => createSQLiteAdapter(path.join(dir, 'memory.db')));
    });
    afterAll(() => {
      for (const store of stores) store.close();
      fs.rmSync(dir, { recursive: true });
    });

    it('end as the model says, wherever one comes in between', () =>
      withClock(() =>
        agree('SQLite', oneOf(29), async function* (pair, tenant) {
          for (const first of [0, 1]) {
            for (let before = 1; ; before += 1) {
              const things = await prepare(stores[0], pair.start, tenant());
              const calls = callsOf(pair, things);
              const results = await letIn(
                () => calls[first](stores[0]),
                () => calls[1 - first](stores[1]),
                before,
              );
              if (!results) break;
              if (first === 1) results.reverse();
              yield await endOn(stores[0], pair, things, results);
            }
          }
        }),
      ),
    );
  });
});

const turn = (scope: MemoryScope, content: string) => ({
  ...{ ...scope, session_id: 'z', actor: 'ann', role: 'user' as const },
  ...{ content, token_estimate: 1 },
});

describe.skipIf(!POSTGRES_ENABLED)('Postgres, in every order of statements,', () => {
  let postgres: Awaited<ReturnType<typeof openPostgres>>;
  let store: Store;
  let callers: Callers;
  beforeAll(async () => {
    postgres = await openPostgres();
    store = await postgres.open();
    callers = await openWriters(postgres.pool, 3);
  });
  afterAll(async () => {
    callers?.close();
    await postgres?.close();
  });

  it('ends two calls about a job as the model says', () =>
    withClock(() =>
      agree('Postgres', oneOf(253), async function* (pair, tenant) {
        const reached: string[] = [];
        await everySchedule(
          async (pick) => {
            const things = await prepare(store, pair.start, tenant());
            const calls = callsOf(pair, things).map((call) => async (own: Store) => call(own));
            const results = await callers.race(calls, withinTransactions(pick));
            reached.push(await endOn(store, pair, things, results));
          },
          { commute },
        );
        yield* reached;
      }),
    ),
  );

  it.each([
    ['at later writes', true],
    ['at the first writes of a tenant', false],
  ])(
    'gives who follows the log every event once, in order, %s, though 5.1.0 writes too',
    async (_title, isKnown) => {
      const schedules = await everySchedule(
        async (pick) => {
          const scope = { tenant_id: `log ${(tenants += 1)}`, system_id: 's', scope_id: 'x' };
          if (isKnown) await store.insertTurn(turn(scope, 'before'));
          const given: string[] = [];
          const poll = async (from: Store): Promise<void> => {
            const { events } = await from.listMemoryEvents(scope, { cursor: given.at(-1) ?? '0' });
            given.push(...events.map(({ event_id: id }) => id));
          };
          const results = await callers.race<unknown>(
            [
              async (own) => own.insertTurn(turn(scope, 'now')),
              async (_own, pool) => insertAs510(pool, scope, 'an old process still writes'),
              async (own) => {
                for (let polls = IS_COMPLETE ? 2 : 1; polls > 0; polls -= 1) await poll(own);
              },
            ],
            withinTransactions(pick),
          );
          expect(results.filter(({ status }) => status === 'rejected')).toEqual([]);
          await poll(store);
          const { events } = await store.listMemoryEvents(scope, { limit: 100 });
          expect(given).toEqual(events.map(({ event_id: id }) => id));
          expect(events.length).toBe(isKnown ? 3 : 2);
          const times = events.map(({ recorded_at: at }) => at!);
          expect(times).toEqual([...times].sort((a, b) => a - b));
        },
        IS_COMPLETE ? { commute } : { switches: 1 },
      );
      console.log(`log on Postgres, ${isKnown ? 'later' : 'first'} writes: ${schedules} schedules`);
    },
  );

  it('calls a second exact only when nobody can still commit what was recorded in it', async () => {
    const scope = { tenant_id: 'late', system_id: 's', scope_id: 'x' };
    const [, answer] = await callers.race<unknown>(
      [
        async (own) => own.insertTurn(turn(scope, 'now')),
        async (own, pool) => {
          await pool.query('SELECT 1');
          const second = Math.floor(Date.now() / 1000);
          const isOver = (second + 1) * 1000 - Date.now() + 50;
          await new Promise((resolve) => setTimeout(resolve, isOver));
          return own.resolveCut!(scope, second);
        },
      ],
      // The other asks when all is written and nothing is committed.
      (ready) => {
        const writer = ready.find(({ place, does }) => place === 0 && !does.startsWith('COMMIT'));
        return (writer ?? ready.at(-1)!).place;
      },
    );
    const { events } = await store.listMemoryEvents(scope);
    expect(events).toHaveLength(1);
    expect(answer).toMatchObject({ value: { eventId: events[0].event_id, exact: true } });
  });

  it('never lets the time of the log fall, though the clock is set back', async () => {
    const scope = { tenant_id: 'set back', system_id: 's', scope_id: 'x' };
    await store.insertTurn(turn(scope, 'before'));
    // As if it had been later then.
    await postgres.pool.query(
      'UPDATE memory_head SET last_recorded_at = last_recorded_at + 100 WHERE tenant_id = $1',
      [scope.tenant_id],
    );
    await store.insertTurn(turn(scope, 'now'));
    await insertAs510(postgres.pool, scope, 'an old process still writes');
    const { events } = await store.listMemoryEvents(scope);
    const [before, now, old] = events.map(({ recorded_at: at }) => at!);
    expect(now).toBeGreaterThanOrEqual(before + 100);
    expect(old).toBeGreaterThanOrEqual(now);
  });
});

describe.skipIf(!POSTGRES_ENABLED)('the word index of Postgres while 5.1.0 writes too', () => {
  let postgres: Awaited<ReturnType<typeof openPostgres>>;
  let store: Store;
  let callers: Callers;
  beforeAll(async () => {
    postgres = await openPostgres();
    store = await postgres.open();
    callers = await openWriters(postgres.pool, 2);
  });
  afterAll(async () => {
    callers?.close();
    await postgres?.close();
  });

  // Of the two facts the first is in the index, and the second waits.
  it.each([
    ['changes a text that waits', `UPDATE knowledge_memory SET fact = 'a crane' WHERE id = $2`],
    ['changes a text that is in it', `UPDATE knowledge_memory SET fact = 'a crane' WHERE id = $1`],
    ['deletes a text that waits', 'DELETE FROM knowledge_memory WHERE id = $2'],
    ['deletes a text that is in it', 'DELETE FROM knowledge_memory WHERE id = $1'],
  ])('has every text as it is, once nothing waits: %s', async (does, sql) => {
    const schedules = await everySchedule(
      async (pick) => {
        const scope = { tenant_id: `words ${(tenants += 1)}`, system_id: 's', scope_id: 'x' };
        await insertAs510(postgres.pool, scope, 'a heron');
        await store.insertTurn(turn(scope, 'takes in what waits'));
        await insertAs510(postgres.pool, scope, 'another heron');
        const { rows } = await postgres.pool.query(
          'SELECT array_agg(id ORDER BY id) AS ids FROM knowledge_memory WHERE tenant_id = $1',
          [scope.tenant_id],
        );
        const results = await callers.race<unknown>(
          [
            async (own) => own.insertTurn(turn(scope, 'now')),
            async (_own, pool) => {
              await pool.query('BEGIN');
              await pool.query(`WITH given AS (SELECT $1::bigint, $2::bigint) ${sql}`, rows[0].ids);
              await pool.query('COMMIT');
            },
          ],
          withinTransactions(pick),
        );
        expect(results.filter(({ status }) => status === 'rejected')).toEqual([]);
        await store.insertTurn(turn(scope, 'takes in the rest'));
        const { held, wanted } = await postgresIndexOf(postgres.pool, 'fact');
        expect(held).toEqual(wanted);
      },
      { switches: IS_COMPLETE ? Infinity : 1 },
    );
    console.log(`words on Postgres, 5.1.0 ${does}: ${schedules} schedules`);
  });
});
