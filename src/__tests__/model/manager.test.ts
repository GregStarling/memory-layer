/**
 * Two managers at once, stopped at every call of the store and of a model. What they are told and
 * what they leave has to be what they would leave one after the other. And one that stops for ever
 * at any of these calls, after which another does the same again.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { createMemoryManager, type MemoryManagerConfig } from '../../index.js';
import { openPostgres, POSTGRES_ENABLED, withClock } from '../property/backends.js';
import type { Callers } from '../property/interleave.js';
import { IS_COMPLETE } from './explore.js';
import { gated, OPEN, takeTurns } from './gate.js';
import { openWriters } from './postgres.js';
import { everySchedule, type Pick } from './schedules.js';
import { begin, CASES, done, leftIn, processOn, type Case, type Known } from './workflows.js';

vi.setConfig({ testTimeout: 60 * 60_000, hookTimeout: 120_000 });

let tenants = 0;
interface End {
  told: string;
  left: string;
}
/** One schedule in a tenant of its own: what is there, what is done, what is told and left. */
async function endOf(
  open: () => AsyncStorageAdapter,
  one: Case,
  run: (tenant: string, known: Known) => Promise<string[]>,
): Promise<End> {
  const tenant = `case ${(tenants += 1)}`;
  const known = await begin(processOn(open(), tenant), one);
  const told = await run(tenant, known);
  return {
    told: told.join(' and '),
    left: await leftIn(processOn(open(), tenant)),
  };
}
const textOf = ({ told, left }: End): string => `${told}: ${left}`;

/** Compares every schedule with the two that have no switch. */
async function agree(
  one: Case,
  open: () => AsyncStorageAdapter,
  race: (tenant: string, known: Known, pick: Pick) => Promise<string[]>,
  switches: number,
  count: { schedules: number },
): Promise<void> {
  const serial = new Set<string>();
  for (const first of [0, 1]) {
    const end = await endOf(open, one, async (tenant, known) => {
      const told: string[] = [];
      for (const place of [first, 1 - first]) {
        told[place] = await done(one.do[place], processOn(open(), tenant), known);
      }
      return told;
    });
    expect(textOf(end)).toMatch(/^(done|\{"shown.*\}) and (done|\{"shown.*\}): \{/);
    serial.add(textOf(end));
  }

  const others = new Set<string>();
  count.schedules += await everySchedule(
    async (pick) => {
      const end = await endOf(open, one, (tenant, known) => race(tenant, known, pick));
      if (!serial.has(textOf(end))) others.add(textOf(end));
    },
    { switches },
  );
  expect([...others], `one of ${[...serial].join('\n')}`).toEqual([]);
}

const title = ({ seed, do: [one, other] }: Case): string => `${one} || ${other} (${seed})`;
const byTitle = CASES.map((one) => [title(one), one] as const);

describe.each([
  { name: 'memory', make: (): StorageAdapter => createInMemoryAdapter(), isAlways: true },
  { name: 'SQLite', make: () => createSQLiteAdapter(':memory:'), isAlways: false },
])('managers on $name', ({ name, make, isAlways }) => {
  const switches = IS_COMPLETE ? 2 : 1;
  const count = { schedules: 0 };
  let store: StorageAdapter;
  beforeAll(() => void (store = make()));
  afterAll(() => {
    store.close();
    console.log(
      `managers on ${name}: ${count.schedules} schedules, at most ${switches} switches forced`,
    );
  });
  const open = () => gated(store, OPEN);
  const cases = byTitle.filter((_, i) => IS_COMPLETE || isAlways || i % 5 === 0);

  it.each(cases)('end as one after the other: %s', (_title, one) =>
    withClock(async () => {
      const race = async (tenant: string, known: Known, pick: Pick): Promise<string[]> => {
        const told: string[] = [];
        const callers = one.do.map((does, place) => async (gate: typeof OPEN) => {
          const process = processOn(gated(store, gate), tenant, gate);
          told[place] = await done(does, process, known);
        });
        await takeTurns(callers, pick);
        return told;
      };
      await agree(one, open, race, switches, count);
    }),
  );

  const alone: Case[] = [
    { seed: 'talk', do: ['compacts', 'compacts'] },
    { seed: 'both', do: ['extracts', 'extracts'] },
    { seed: 'nothing', do: ['learns', 'learns'] },
    { seed: 'nothing', do: ['ingests', 'ingests'] },
    { seed: 'known', do: ['corrects', 'corrects'] },
    { seed: 'known', do: ['forgets', 'forgets'] },
    { seed: 'old', do: ['maintains', 'maintains'] },
  ];
  it.each(alone.map((one) => [one.do[0], one] as const))(
    'finishes what another began and stopped in: %s',
    (_title, one) =>
      withClock(async () => {
        const [does] = one.do;
        const finished = async (stopAt: number): Promise<{ end: string; isOver: boolean }> => {
          let steps = 0;
          const end = await endOf(open, one, async (tenant, known) => {
            const first = async (gate: typeof OPEN): Promise<void> => {
              await done(does, processOn(gated(store, gate), tenant, gate), known);
            };
            await takeTurns([first], () => ((steps += 1) > stopAt ? null : 0));
            return [await done(does, processOn(open(), tenant), known)];
          });
          return { end: textOf(end), isOver: steps <= stopAt };
        };
        // Stopped before it began, and not at all: done once, and twice.
        const { end: once } = await finished(0);
        const { end: twice } = await finished(Infinity);
        for (let stopAt = 1; ; stopAt += 1) {
          const { end, isOver } = await finished(stopAt);
          expect([once, twice], `stopped after ${stopAt} steps`).toContain(end);
          if (isOver) break;
          count.schedules += 1;
        }
      }),
  );
});

describe.skipIf(!POSTGRES_ENABLED)('managers on Postgres', () => {
  // One pair that is quick, unless all are asked for.
  const chosen = byTitle.filter(([name]) => IS_COMPLETE || name === 'looksBack || forgets (known)');
  let postgres: Awaited<ReturnType<typeof openPostgres>>;
  let store: AsyncStorageAdapter;
  let callers: Callers;
  const count = { schedules: 0 };
  beforeAll(async () => {
    postgres = await openPostgres();
    store = (await postgres.open()) as AsyncStorageAdapter;
    callers = await openWriters(postgres.pool, 2);
  });
  afterAll(async () => {
    console.log(`managers on Postgres: ${count.schedules} schedules, at most 1 switch forced`);
    callers?.close();
    await postgres?.close();
  });

  it.each(chosen)('end as one after the other, at every statement: %s', (_title, one) =>
    withClock(async () => {
      const race = async (tenant: string, known: Known, pick: Pick): Promise<string[]> => {
        const calls = one.do.map(
          (does) => (own: unknown) =>
            done(does, processOn(own as AsyncStorageAdapter, tenant), known),
        );
        const results = await callers.race(calls, pick);
        return results.map((result) => (result as PromiseFulfilledResult<string>).value);
      };
      await agree(one, () => store, race, 1, count);
    }),
  );
});

describe('a turn that is said while another process compacts', () => {
  const scope = { tenant_id: 't', system_id: 's', scope_id: 'x' };
  const POLICY = {
    ...{ softTurnThreshold: 3, hardTurnThreshold: 3, softRetainTurns: 1, hardRetainTurns: 1 },
    ...{ softScoreThreshold: 1, hardScoreThreshold: 1, floorTurns: 1, floorTokens: 1 },
  };

  // It used to fail with TurnsTaken: who called again said it twice, and the circuit breaker counted
  // it against the summarizer.
  it(
    'is stored once, and its call compacts what the other has left',
    { timeout: 60_000 },
    async () => {
      const adapter = createInMemoryAdapter();
      const summary = { summary: 'All of it', key_entities: [], topic_tags: [] };
      let annAsks = (): void => undefined;
      let bobIsDone = (): void => undefined;
      const annHasRead = new Promise<void>((resolve) => (annAsks = resolve));
      const bobHasCompacted = new Promise<void>((resolve) => (bobIsDone = resolve));
      const manager = (
        summarizer: () => Promise<typeof summary>,
        circuitBreaker?: MemoryManagerConfig['circuitBreaker'],
      ) =>
        createMemoryManager({
          ...{ adapter, scope, sessionId: 'z', monitorPolicy: POLICY, summarizer },
          circuitBreaker,
        });

      const ann = manager(
        async () => {
          annAsks();
          await bobHasCompacted;
          return summary;
        },
        { summarizer: { failureThreshold: 1 } },
      );
      let said: Promise<unknown> = Promise.resolve();
      const bob = manager(async () => {
        said = ann.processTurn('user', 'four');
        said.catch(() => undefined);
        await annHasRead;
        return summary;
      });
      const turn = { ...scope, session_id: 'z', actor: 'user', role: 'user' as const };
      adapter.insertTurns(
        ['one', 'two', 'three'].map((content) => ({ ...turn, content, token_estimate: 1 })),
      );
      await bob.forceCompact();
      bobIsDone();

      await expect(said).resolves.toMatchObject({ content: 'four' });
      const stored = adapter.getActiveTurns(scope, 'z').map(({ content }) => content);
      expect(stored).toEqual(['four']);
      expect((await ann.getRuntimeDiagnostics()).circuitBreakers.summarizer.failures).toBe(0);
    },
  );
});

describe('a branch at each event of a correction', () => {
  it('knows the claim before it or after it, and never both or none', async () => {
    const store = createInMemoryAdapter();
    const process = processOn(gated(store, OPEN), 'cuts');
    const known = await begin(process, { seed: 'known', do: ['corrects', 'corrects'] });
    await done('corrects', process, known);
    const { events } = store.listMemoryEvents(process.scope, { cursor: known.event });
    expect(events.length).toBeGreaterThan(1);
    const shown = new Set<string>();
    for (const { event_id: event } of events) {
      shown.add(await done('looksBack', process, { ...known, event }));
    }
    for (const answer of shown) expect(JSON.parse(answer).shown).toHaveLength(1);
  });
});
