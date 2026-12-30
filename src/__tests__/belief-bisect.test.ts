/** Bisect: the event at which an answer of the past changes, held against trying every event. */
import { afterAll, describe, expect, it } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { BisectResult, Cut, MemoryView, Ref } from '../contracts/belief.js';
import { ValidationError } from '../contracts/errors.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { MemoryEventRecord } from '../contracts/temporal.js';
import { bisect } from '../core/belief/bisect.js';
import type { BisectContext } from '../core/belief/bisect.js';
import type { MemoryContext } from '../core/context.js';
import { claimOf, closeStores, memoryOn, SCOPE, STORES, tell, withStore } from './belief-past.js';
import type { StoredDriver } from './belief-past.js';
import { check, dropStretches, violated } from './property/kit.js';
import type { Property, Rng } from './property/kit.js';

const TIMEOUT = 3_600_000;
afterAll(closeStores);

type View = MemoryView<MemoryContext>;
const ELSEWHERE: MemoryScope = { ...SCOPE, tenant_id: 'other' };
const PLANTED = 'the database is mysql';
const FILLER = [
  'lunch is at noon',
  'the office is in paris',
  'ilse waters the plants',
  'the retro is on friday',
];

/** Something is said, denied or taken back, about the claim that is planted or about something else. */
interface Step {
  op: 'say' | 'deny' | 'forget' | 'restore' | 'elsewhere';
  /** Which other claim, or null for the planted one. */
  about: number | null;
  who: number;
}

const isHeld = async (view: View): Promise<boolean> =>
  (await view.facts({ limit: 100 })).items.some((row) => row.fact === PLANTED);
const eventsOf = async (
  adapter: AsyncStorageAdapter,
  scope = SCOPE,
): Promise<MemoryEventRecord[]> => (await adapter.listMemoryEvents(scope, { limit: 5_000 })).events;
const wordsOf = ({ cause }: Pick<BisectResult, 'cause'>) => cause && [cause.origin, cause.text];

/** Lives the steps, and gives for each what was said in it and up to which event it went. */
async function lived(adapter: AsyncStorageAdapter, steps: Step[]) {
  const memory = memoryOn(adapter);
  const facts = new Map<string, Ref>();
  const rulings = new Map<string, number>();
  const told: { last: string; words: string[] | null }[] = [];
  for (const { op, about, who } of steps) {
    const text = about === null ? PLANTED : FILLER[about];
    let words: string[] | null = null;
    if (op === 'elsewhere') await tell(adapter, 'eve', text, { scope: ELSEWHERE });
    else if (op === 'say' || op === 'deny') {
      facts.set(
        text,
        (
          await tell(adapter, `person ${who}`, text, {
            stance: op === 'say' ? 'asserted' : 'denied',
          })
        ).fact,
      );
      words = [`person ${who}`, text];
    } else if (op === 'forget' && facts.has(text))
      rulings.set(text, (await memory.belief.forget(facts.get(text)!, { reason: 'no' })).rulingId);
    else if (op === 'restore' && rulings.has(text)) {
      await memory.belief.restore(rulings.get(text)!, { reason: 'yes' });
      rulings.delete(text);
    }
    told.push({
      last: (await adapter.getTemporalWatermark('temporal', SCOPE))?.last_event_id ?? '0',
      words,
    });
  }
  return { memory, told };
}

function* shrink(steps: Step[]): Iterable<Step[]> {
  yield* dropStretches(steps);
}

const filler = (rng: Rng): Step => ({
  op: rng.pick(['say', 'say', 'deny', 'forget', 'elsewhere']),
  about: rng.int(FILLER.length),
  who: rng.int(4),
});

/** Many things happen, and one of them is that somebody says what is asked about. */
const oneFlip = (driver: StoredDriver): Property<Step[]> => ({
  name: 'bisect finds the one event that changed the answer, and whose words it was',
  runs: driver.name === 'memory' ? 200 : 40,
  shrink,
  generate(rng) {
    const steps = Array.from({ length: rng.int(20) }, () => filler(rng));
    steps.splice(rng.int(steps.length + 1), 0, { op: 'say', about: null, who: rng.int(4) });
    return steps;
  },
  test: (steps) =>
    withStore(driver, async ({ adapter, digest }) => {
      const at = steps.findIndex((step) => step.about === null);
      if (at < 0) return;
      const { memory, told } = await lived(adapter, steps);
      const planted = (await eventsOf(adapter)).find(
        (event) =>
          event.event_type === 'knowledge.created' &&
          (event.payload.after as { fact: string }).fact === PLANTED,
      )!;
      const held = await digest();
      const ends: [Cut, Cut] = [{ event: '0' }, { event: told.at(-1)!.last }];
      const found = await memory.belief.bisect({ good: ends[0], bad: ends[1], test: isHeld });
      const [first] = (await eventsOf(adapter)).filter((event) => event.causation_id === planted.causation_id);
      if (found.event !== first.event_id || found.time !== first.recorded_at)
        violated('another event', JSON.stringify([found, planted]));
      if (found.turnedBy !== 'event') violated('says that nobody did it', JSON.stringify(found));
      if (found.before || !found.after) violated('the wrong way round', JSON.stringify(found));
      if (JSON.stringify(wordsOf(found)) !== JSON.stringify(told[at].words))
        violated('other words', JSON.stringify(found.cause));
      const back = await memory.belief.bisect({ good: ends[1], bad: ends[0], test: isHeld });
      if (JSON.stringify(back) !== JSON.stringify(found))
        violated('differs with the ends exchanged', JSON.stringify(back));
      if ((await digest()) !== held) violated('writes');
    }),
});

/** The claim comes and goes. Every event is tried, so that all changes are known. */
const manyFlips = (driver: StoredDriver, seen = { several: 0, sure: 0 }): Property<Step[]> => ({
  name: 'bisect finds an event at which the answer does change, and calls it the only one if it is',
  runs: driver.name === 'memory' ? 500 : 40,
  shrink,
  generate: (rng) =>
    Array.from({ length: 1 + rng.int(16) }, () =>
      rng.chance(0.8)
        ? {
            op: rng.pick(['say', 'deny', 'forget', 'forget', 'restore'] as const),
            about: null,
            who: rng.int(3),
          }
        : filler(rng),
    ),
  test: (steps) =>
    withStore(driver, async ({ adapter }) => {
      const { memory, told } = await lived(adapter, steps);
      const answers = [{ event: '0', isUp: false }];
      for (const { event_id: event } of await eventsOf(adapter))
        answers.push({ event, isUp: await isHeld(await memory.belief.branch({ at: { event } })) });
      const flips = answers.filter(({ isUp }, i) => i > 0 && isUp !== answers[i - 1].isUp);
      const search = memory.belief.bisect({
        good: { event: '0' },
        bad: { event: answers.at(-1)!.event },
        test: isHeld,
      });
      const found = await search.catch((error: unknown) => {
        if (!(error instanceof ValidationError)) throw error;
        return null;
      });
      if (!found) {
        if (answers.at(-1)!.isUp) violated('finds none', JSON.stringify(answers));
        return;
      }
      const flip = flips.find(({ event }) => event === found.event);
      if (!flip || flip.isUp !== found.after || found.before === found.after)
        violated('no change there', JSON.stringify([found, answers]));
      if (found.onlyFlip === true && flips.length > 1)
        violated('not the only one', JSON.stringify([found, answers]));
      const { words } = told.find(({ last }) => Number(last) >= Number(found.event))!;
      if (JSON.stringify(wordsOf(found)) !== JSON.stringify(words))
        violated('other words', JSON.stringify([found.cause, words]));
      seen.several += flips.length > 1 ? 1 : 0;
      seen.sure += found.onlyFlip === true ? 1 : 0;
    }),
});

for (const driver of STORES) {
  describe.runIf(driver.enabled)(`bisect on ${driver.name}`, { timeout: 60_000 }, () => {
    it('finds the planted event in every history with one change', { timeout: TIMEOUT }, () =>
      check(oneFlip(driver)),
    );

    it('finds a real change in every history with several', { timeout: TIMEOUT }, async () => {
      const seen = { several: 0, sure: 0 };
      await check(manyFlips(driver, seen));
      if (driver.name === 'memory' && !process.env.PROPERTY_RUNS)
        expect(seen.several).toBeGreaterThanOrEqual(200);
    });

    it('names the words that took the place of a claim, and nobody for a retirement', () =>
      withStore(driver, async ({ adapter }) => {
        const { fact } = await tell(adapter, 'ann', PLANTED);
        const memory = memoryOn(adapter);
        const good: Cut = {
          event: (await adapter.getTemporalWatermark('temporal', SCOPE))!.last_event_id,
        };
        const now = async (): Promise<Cut> => ({
          event: (await adapter.getTemporalWatermark('temporal', SCOPE))!.last_event_id,
        });
        const { rulingId } = await memory.belief.correct(fact, {
          kind: 'wrong',
          to: 'the database is postgres',
          reason: 'a slip',
        });
        const corrected = await memory.belief.bisect({ good, bad: await now(), test: isHeld });
        expect(corrected).toMatchObject({
          before: true,
          after: false,
          cause: { origin: 'operator', text: 'the database is postgres' },
        });
        const between = await now();
        await memory.belief.restore(rulingId, { reason: 'it was right' });
        expect(
          await memory.belief.bisect({ good: between, bad: await now(), test: isHeld }),
        ).toMatchObject({ after: true, cause: null });
        const standing = async (view: View) => (await view.standing(fact)) === 'trusted';
        expect(await memory.belief.bisect({ good, bad: between, test: standing })).toMatchObject({
          before: true,
          cause: { text: 'the database is postgres' },
        });
      }));

    it('names the turn when that alone changed what is shown', () =>
      withStore(driver, async ({ adapter }) => {
        const memory = memoryOn(adapter, { voiceOf: () => 'tool' });
        for (const text of ['good morning', 'the build is red', 'thanks'])
          await memory.processTurn('user', text, 'ci');
        const test = async (view: View) =>
          (await view.getContext()).activeTurns.some((turn) => turn.content.includes('red'));
        const { cause, before } = await memory.belief.bisect({
          good: { event: '0' },
          bad: { time: Date.now() / 1000 + 5 },
          test,
        });
        expect(before).toBe(false);
        expect(cause).toMatchObject({
          origin: 'ci',
          voice: 'tool',
          text: 'the build is red',
          occasion: 's',
          ref: { kind: 'turn' },
        });
      }));

    it('blames nobody who spoke after the answer had changed by the passing of time', () =>
      withStore(driver, async ({ adapter }) => {
        const memory = memoryOn(adapter);
        const lasting = async (seconds: number) => {
          const now = Math.floor(Date.now() / 1000);
          await adapter.insertWorkingMemory({
            ...SCOPE,
            session_id: 's',
            summary: 'the code is 4471',
            key_entities: [],
            topic_tags: [],
            turn_id_start: 1,
            turn_id_end: 1,
            turn_count: 1,
            compaction_trigger: 'manual',
            expires_at: now + seconds,
          });
        };
        const last = async (): Promise<Cut> => ({
          event: (await adapter.getTemporalWatermark('temporal', SCOPE))!.last_event_id,
        });
        const isShown = async (view: View) => (await view.getContext()).workingMemory !== null;
        await lasting(2);
        const good = await last();
        expect(await isShown(await memory.belief.branch({ at: good }))).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 3_100));
        expect(await isShown(await memory.belief.branch())).toBe(false);
        await memory.processTurn('user', 'lunch is at noon', 'eve');
        const turn = async (): Promise<Cut> => ({
          event: (await eventsOf(adapter)).findLast((event) => event.event_type === 'turn.created')!
            .event_id,
        });
        const bystander = await turn();
        const byTime = {
          ...bystander,
          turnedBy: 'time',
          cause: null,
          before: true,
          after: false,
          onlyFlip: 'unknown',
        };
        expect(await memory.belief.bisect({ good, bad: bystander, test: isShown })).toMatchObject({
          ...byTime,
          probes: 2,
        });
        await memory.processTurn('user', 'the office is in paris', 'bob');
        expect(
          await memory.belief.bisect({ good, bad: await last(), test: isShown }),
        ).toMatchObject(byTime);
        // Who does change the answer is named, however long ago the last thing happened.
        await lasting(100);
        const again = await last();
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        await memory.processTurn('user', 'the build is red', 'ann');
        const isRed = async (view: View) =>
          (await view.getContext()).activeTurns.some((turn) => turn.content.includes('red'));
        expect(
          await memory.belief.bisect({ good: again, bad: await turn(), test: isRed }),
        ).toMatchObject({ turnedBy: 'event', cause: { origin: 'ann' }, onlyFlip: true });
      }));
  });
}

describe('the test of a bisect', () => {
  const [MEMORY] = STORES;
  const told = async <T>(
    body: (memory: ReturnType<typeof memoryOn>, ends: { good: Cut; bad: Cut }) => Promise<T>,
  ) =>
    withStore(MEMORY, async ({ adapter }) => {
      for (const fact of [...FILLER, PLANTED, 'the last word']) await tell(adapter, 'ann', fact);
      return body(memoryOn(adapter), {
        good: { event: '0' },
        bad: { event: (await eventsOf(adapter)).at(-1)!.event_id },
      });
    });

  it('invalid requests explain missing arguments without changing memory', () =>
    told(async ({ belief }, { good, bad }) => {
      const ref = { kind: 'fact', id: 1 } as const;
      const before = await belief.verify();
      await check({
        name: 'a missing argument gives a validation error',
        runs: 30,
        generate: (rng) => ({ call: rng.int(7), missing: rng.pick([undefined, null]) }),
        test: async ({ call, missing }) => {
          const options = missing as never;
          const requests = [
            () => belief.correct(ref, options),
            () => belief.forget(ref, options),
            () => belief.confirm(1, options),
            () => belief.restore(1, options),
            () => belief.bisect({ good, bad, test: options }),
            () => belief.smallestChange(ref as never),
            () => belief.smallestChange({ receipt: {} } as never),
          ];
          await expect(requests[call]()).rejects.toThrow(ValidationError);
          expect(await belief.verify()).toEqual(before);
        },
      });
    }));

  it('without good, bad or test says what is missing', () =>
    told(async (memory, { good }) => {
      const without = (options?: object) => memory.belief.bisect(options as never);
      await expect(without()).rejects.toThrow(ValidationError);
      await expect(without()).rejects.toThrow('bisect needs good, bad, test');
      await expect(without({ good, test: isHeld })).rejects.toThrow('bisect needs bad');
    }));

  it('that throws ends the search with an error that names the cut', () =>
    told(async (memory, ends) => {
      const cause = new Error('no such table');
      let view: View;
      const test = async (given: View) => {
        view = given;
        if (await isHeld(given)) throw cause;
        return false;
      };
      const error = await memory.belief
        .bisect({ ...ends, test })
        .catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({ cause, details: { event: view!.cut } });
      expect((error as Error).message).toContain(`event ${view!.cut}`);
    }));

  it('names nothing that lies beyond the key of who asks', () =>
    withStore(MEMORY, async ({ adapter }) => {
      const next = { ...SCOPE, scope_id: 'next' };
      await tell(adapter, 'ann', FILLER[0]);
      await adapter.insertKnowledgeMemory({
        ...claimOf(PLANTED, next),
        visibility_class: 'workspace',
      });
      const { belief } = memoryOn(adapter, { crossScopeLevel: 'workspace' });
      const narrow = belief.as({ id: 'bob', voice: 'person' }, 'scope', { keyLevel: 'scope' });
      const bad = { event: (await eventsOf(adapter, next)).at(-1)!.event_id };
      expect(await narrow.bisect({ good: { event: '0' }, bad, test: isHeld })).toMatchObject({
        ...bad,
        turnedBy: 'event',
        cause: null,
        after: true,
      });
    }));

  it('that answers the same everywhere finds nothing', () =>
    told((memory, ends) =>
      expect(memory.belief.bisect({ ...ends, test: () => true })).rejects.toThrow(
        'the test answers true at every cut',
      ),
    ));

  it('is asked again on both sides, so that one that does not depend on memory is found out', () =>
    told(async (memory, ends) => {
      const asked: string[] = [];
      const { event, probes } = await memory.belief.bisect({
        ...ends,
        test: (view) => (asked.push(view.cut), isHeld(view)),
      });
      const { cut } = await memory.belief.branch({ at: { event } });
      expect(asked.slice(-1)).toEqual([cut]);
      expect(asked).toHaveLength(probes + 2);
      let isFirst = true;
      const wavering = async (view: View) => {
        if (!(await isHeld(view))) return false;
        const answer = isFirst;
        isFirst = false;
        return answer;
      };
      await expect(memory.belief.bisect({ ...ends, test: wavering })).rejects.toThrow(
        'does not always answer the same',
      );
    }));

  it('may change its answer by the passing of time alone', () =>
    withStore(MEMORY, async ({ adapter }) => {
      const now = Math.floor(Date.now() / 1000);
      await adapter.insertWorkingMemory({
        ...SCOPE,
        session_id: 's',
        summary: 'the code is 4471 today',
        key_entities: [],
        topic_tags: [],
        turn_id_start: 1,
        turn_id_end: 1,
        turn_count: 1,
        compaction_trigger: 'manual',
        expires_at: now + 100,
      });
      const test = async (view: View) => (await view.getContext()).workingMemory !== null;
      const found = await memoryOn(adapter).belief.bisect({
        good: { time: now + 50 },
        bad: { time: now + 200 },
        test,
      });
      expect(found).toMatchObject({
        event: '1',
        time: now + 200,
        turnedBy: 'time',
        cause: null,
        before: true,
        after: false,
        onlyFlip: 'unknown',
      });
    }));
});

describe('a log of 1,000,000 events', () => {
  const LAST = 1_000_000;
  const eventAt = (id: number) => ({
    ...SCOPE,
    event_id: String(id),
    entity_kind: 'work_item',
    event_type: 'work_item.created',
    recorded_at: id,
    created_at: id,
    payload: {},
  });
  const list = async (_: unknown, { cursor = '0', limit = 100 }) => ({
    events: Array.from({ length: Math.min(limit, LAST - Number(cursor)) }, (_, i) =>
      eventAt(Number(cursor) + 1 + i),
    ),
    nextCursor: null,
  });
  const adapter = {
    listMemoryEvents: list,
    listMemoryEventsCrossScope: (scope: MemoryScope, _level: string, query: object) =>
      list(scope, query),
    getTemporalWatermark: async () => ({
      last_event_id: String(LAST),
      updated_at: LAST,
      cutover_at: 0,
    }),
    readBeliefs: async () => [],
  } as unknown as AsyncStorageAdapter;
  const ctx = {
    asyncAdapter: adapter,
    config: { scope: SCOPE },
    beliefsOn: () => ({}),
  } as unknown as BisectContext;

  // Keep the boundary cases and all 1,000 random positions. A slow coverage
  // worker gets a separate deadline for each group of independent probes.
  const groups = [
    [1, 2, LAST / 2, LAST - 1, LAST],
    ...Array.from({ length: 10 }, () =>
      Array.from({ length: 100 }, () => 1 + Math.floor(Math.random() * LAST)),
    ),
  ];
  describe.each(groups.map((places, group) => ({ places, group })))('group $group', ({ places }) => {
    it('takes at most 21 probes, wherever the change is', async () => {
      for (const place of places) {
        const found = await bisect(ctx, {
          good: { event: '0' },
          bad: { event: String(LAST) },
          test: (view) => Number(view.cut) >= place,
        });
        expect(found).toMatchObject({
          event: String(place),
          time: place,
          turnedBy: 'event',
          before: false,
          after: true,
          onlyFlip: 'unknown',
        });
        expect(found.probes, String(place)).toBeLessThanOrEqual(21);
      }
    });
  });
});
