import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMemoryWithAsyncAdapter } from '../../composition/quick.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { MemoryManager } from '../../core/manager.js';
import { closeStores, SCOPE, STORES, withStore } from '../belief-past.js';

const START = 1_700_000_000;
const HOUR = 3_600;
const DAY = 24 * HOUR;

const EVERY_TURN = {
  softTurnThreshold: 1,
  hardTurnThreshold: 1,
  softRetainTurns: 0,
  hardRetainTurns: 0,
  softScoreThreshold: 0,
  hardScoreThreshold: 0,
  floorTurns: 0,
  floorTokens: 0,
};

const remember = (asyncAdapter: AsyncStorageAdapter, scope: MemoryScope = SCOPE): MemoryManager =>
  createMemoryWithAsyncAdapter({
    asyncAdapter,
    scope,
    sessionId: 's',
    summarizer: 'extractive',
    extractor: 'regex',
    embeddingGenerator: false,
    closeAdapter: false,
    policies: { monitor: EVERY_TURN },
  });

/** Seconds after the start. Postgres dates its events by a clock of its own. */
const at = (seconds: number) => vi.setSystemTime((START + seconds) * 1000);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
});
afterEach(() => void vi.useRealTimers());
afterAll(closeStores);

const OWN_CLOCK = STORES.filter(({ name }) => name !== 'postgres');

describe.each(OWN_CLOCK)('the clock and the past on $name', (driver) => {
  describe('P2: an event of another scope of the tenant', () => {
    const summaries = ({
      workingMemory,
      recentSummaries,
    }: Awaited<ReturnType<MemoryManager['getContext']>>) =>
      [workingMemory, ...recentSummaries].flatMap((row) => row?.id ?? []);
    async function lived(adapter: AsyncStorageAdapter) {
      const memory = remember(adapter);
      await memory.processTurn('user', 'The port of Harbor is 9090.', 'one');
      await remember(adapter, { ...SCOPE, scope_id: 'other' }).learnFact(
        'Lunch is at noon',
        'reference',
      );
      const { watermarkEventId } = await memory.temporal.captureSnapshot();
      const live = summaries(await memory.getContext(undefined, { inspectOnly: true }));
      const branched = async () => {
        const branch = await memory.belief.branch({ at: { event: watermarkEventId! } });
        return { exact: branch.exact, shown: summaries(await branch.getContext()) };
      };
      return { memory, live, branched };
    }

    it('a branch at the watermark of a snapshot shows the summary of that time, while nothing follows', () =>
      withStore(driver, async ({ adapter }) => {
        const { live, branched } = await lived(adapter);
        expect(live).toHaveLength(1);
        expect(await branched()).toEqual({ exact: true, shown: live });
      }));

    // It takes the time of the next event of its own scope for the time of the cut, however late.
    it('and still shows it after an event here twenty days later', () =>
      withStore(driver, async ({ adapter }) => {
        const { memory, live, branched } = await lived(adapter);
        at(20 * DAY);
        await memory.learnFact('Long meetings are discouraged', 'preference');
        expect(await branched()).toEqual({ exact: true, shown: live });
      }),
    );
  });

  describe('P8: the clock was a day ahead for one write', () => {
    async function lived(adapter: AsyncStorageAdapter) {
      const memory = remember(adapter);
      await memory.learnFact('Lunch is at noon', 'reference');
      at(DAY);
      await memory.processTurn('user', 'What time is it?', 'one');
      at(HOUR);
      const { id } = await memory.learnFact('The database is Redis', 'reference');
      at(5 * HOUR);
      return { memory, id };
    }

    it('what was learned since is in use', () =>
      withStore(driver, async ({ adapter }) => {
        const { id } = await lived(adapter);
        expect((await adapter.getActiveKnowledgeMemory(SCOPE)).map((fact) => fact.id)).toContain(
          id,
        );
      }));

    // The time of the log never falls, so all that follows is recorded at the wrong hour.
    it('and no result that omits it during clock regression is called exact', () =>
      withStore(driver, async ({ adapter }) => {
        const { memory, id } = await lived(adapter);
        for (const hours of [2, 5]) {
          const { exact, facts } = await memory.temporal.getFactsAt(START + hours * HOUR);
          expect(exact && !facts.some((fact) => fact.id === id)).toBe(false);
        }
      }),
    );
  });

  describe('P4: the clock stands a second behind the log', () => {
    async function asked(adapter: AsyncStorageAdapter, seconds: number) {
      at(10);
      const row = await adapter.insertKnowledgeMemory({
        ...SCOPE,
        fact: 'Lunch is at noon',
        fact_type: 'reference',
        knowledge_state: 'trusted',
        source: 'user_stated',
        confidence: 'high',
      });
      at(seconds);
      const [first] = await remember(adapter).belief.when({ kind: 'fact', id: row.id });
      return { exact: first.exact, from: first.from.event };
    }

    it('when names the event that stored a fact', () =>
      withStore(driver, async ({ adapter }) => {
        expect(await asked(adapter, 11)).toEqual({ exact: true, from: '1' });
      }));

    // The log of the row is read up to the time of the clock and not up to its end.
    it('and still names it when the clock is behind', () =>
      withStore(driver, async ({ adapter }) => {
        expect((await asked(adapter, 9)).from).toBe('1');
      }),
    );
  });
});
