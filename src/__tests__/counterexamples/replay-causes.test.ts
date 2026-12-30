/** Replay must agree with learning the remaining statements from scratch. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMemoryWithAsyncAdapter } from '../../composition/quick.js';
import type { Ref, Standing } from '../../contracts/belief.js';
import { closeStores, SCOPE, STORES, withStore } from '../belief-past.js';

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

type Statement = [actor: string, fact: string, teach?: boolean];

afterAll(closeStores);

for (const driver of STORES) {
  describe.skipIf(!driver.enabled)(`replay causes on ${driver.name}`, { timeout: 60_000 }, () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
    afterEach(() => void vi.useRealTimers());

    // The omitted and original histories run in independent stores. Postgres uses its own clock.
    function tell<T>(
      history: Statement[],
      target: string,
      gap: number,
      check: (state: Standing, ref: Ref, turns: Ref[], memory: ReturnType<typeof createMemoryWithAsyncAdapter>) => Promise<T>,
      batch = 1,
    ) {
      return withStore(driver, async ({ adapter }) => {
        const memory = createMemoryWithAsyncAdapter({
          asyncAdapter: adapter,
          scope: SCOPE,
          sessionId: 'session',
          summarizer: 'extractive',
          extractor: 'regex',
          embeddingGenerator: false,
          closeAdapter: false,
          policies: { monitor: { ...EVERY_TURN, floorTurns: batch } },
        });
        const turns: Ref[] = [];
        let at = 1_800_000_000;
        for (const [actor, fact, teach] of history) {
          vi.setSystemTime((at += gap) * 1000);
          if (teach) {
            const principal = { id: actor, voice: 'person' } as const;
            const row = await memory.learnFact(fact, 'reference', 'high', null, { principal });
            turns.push({ kind: 'fact', id: row.id });
          } else {
            const turn = await memory.processTurn('user', fact, actor);
            turns.push({ kind: 'turn', id: turn.id });
          }
        }
        const facts = await adapter.getKnowledgeByTimeRange(SCOPE, {});
        const row = facts.find(({ fact }) => fact === target);
        expect(row).toBeDefined();
        const ref = { kind: 'fact', id: row!.id } as const;
        const { standing } = await memory.belief.why(ref);
        return check(standing, ref, turns, memory);
      });
    }

    it('P9: removing the only turn leaves no punctuation-only summary', async () => {
      const target = 'The port of Harbor is 9090.';
      await tell([['one', target]], target, 60, async (_, _ref, turns, memory) => {
        await memory.getContext('Which port?');
        await memory.processTurn('assistant', 'Noted.');
        const { control, decisions } = await memory.belief.replay({
          without: [turns[0]],
          decide: ({ workingMemory, recentSummaries }) =>
            [workingMemory, ...recentSummaries].flatMap((row) => row?.summary ?? []),
          samples: 5,
        });
        expect(control).toBe('reproduced');
        expect(decisions[0].before).toEqual([target]);
        expect(decisions[0].after).toEqual([]);
      });
    });

    const live = (history: Statement[], target: string, gap: number) =>
      tell(history, target, gap, async (standing) => standing);

    for (const [left, right] of [['PostgreSQL', 'MySQL'], ['MySQL', 'PostgreSQL']]) {
      it(`P7: a conflicting lesson quotes its own words about ${right}`, async () => {
        const earlier = `The database is ${left}.`;
        const taught = `The database is ${right}`;
        const history: Statement[] = [['one', earlier], ['two', taught, true]];
        await tell(history, earlier, 60, async (standing, ref, turns, { belief }) => {
          expect(standing).toBe('disputed');
          const { against } = await belief.why(ref);
          expect(against).toMatchObject([{ origin: 'two', ref: turns[1], text: taught }]);
        });
      });

      it(`P5: changing back to ${left} makes the last turn decisive`, async () => {
        const target = `The database is ${left}.`;
        const history: Statement[] = [
          ['one', target],
          ['two', `The database is ${right}.`],
          ['two', target],
        ];
        const firstMissing = await live(history.slice(1), target, 60);
        const lastMissing = await live(history.slice(0, 2), target, 60);
        expect([firstMissing, lastMissing]).toEqual(['trusted', 'disputed']);
        await tell(history, target, 60, async (now, ref, turns, { belief }) => {
          expect(now).toBe('trusted');
          for (const index of [0, 2]) {
            const report = await belief.replay({ without: [turns[index]] });
            expect(report.control).toBe('reproduced');
            const change = report.standings.find(({ ref: r }) => r.kind === 'fact' && r.id === ref.id);
            if (index === 0) expect(change).toBeUndefined();
            else expect(change).toMatchObject({ before: now, after: lastMissing });
          }
          const { sets, grade, claim } = await belief.smallestChange({ ref });
          expect([grade, claim]).toEqual(['demonstrated', 'smallest']);
          expect(sets.map((set) => set.map(({ id }) => id))).toEqual([[turns[2].id]]);
        });
      });
    }

    it('each independent source still counts when a compaction learns several at once', async () => {
      const target = 'The port of Harbor is 9090.';
      for (const count of [2, 3]) {
        const history: Statement[] = Array.from({ length: count }, (_, i) => [`source-${i}`, target]);
        await tell(history, target, 60, async (now, ref, turns, { belief }) => {
          expect(now).toBe('trusted');
          const { sets } = await belief.why(ref);
          expect(sets).toHaveLength(count);
          for (const kept of turns) {
            const report = await belief.replay({ without: turns.filter((turn) => turn !== kept) });
            expect(report.control).toBe('reproduced');
            const change = report.standings.find(({ ref: r }) => r.kind === 'fact' && r.id === ref.id);
            expect(change).toBeUndefined();
          }
        }, count);
      }
    });

    for (const gap of [0, 60]) {
      it(`P1, P6: an earlier rival cannot hide a denial, ${gap} seconds apart`, async () => {
        for (const port of [9090, 8080]) {
          const target = `The port of Harbor is ${port}.`;
          const rival = `The port of Harbor is ${port === 9090 ? 8080 : 9090}`;
          const words: Statement[] = [
            ['one', target],
            ['one', `The port of Harbor is not ${port}.`],
          ];
          const expected = await live(words, target, gap);
          expect(expected).toBe('disputed');
          for (const index of [0, 1]) {
            const history = [...words];
            history.splice(index, 0, ['two', index === 0 ? rival : rival + '.', index === 0]);
            await tell(history, target, gap, async (now, ref, turns, { belief }) => {
              const report = await belief.replay({ without: [turns[index]] });
              expect(report.control).toBe('reproduced');
              const change = report.standings.find(({ ref: r }) => r.kind === 'fact' && r.id === ref.id);
              expect(change ? change.after : now).toBe(expected);
            });
          }
        }
      });
    }
  });
}
