/**
 * Tests of the kit itself. A property that cannot fail proves nothing, so three bugs
 * that this project once had are put back, in a wrapper around a sound adapter, and
 * the differential harness has to find each one and shrink it to a few operations.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StorageAdapter } from '../../contracts/storage.js';
import { MEMORY, SQLITE, after } from './backends.js';
import type { Backend } from './backends.js';
import { BREAKS, compare } from './differential.js';
import {
  PropertyError, T0, check, createRng, findFailure, genHistory, genText, overHistories, pinned, showHistory, shrinkNumber, toSource, violated,
} from './kit.js';
import type { Failure, History, Property } from './kit.js';

const TIMEOUT = 3_600_000;
const failureOf = async <T>(property: Property<T>): Promise<Failure<T>> => {
  const failure = await findFailure(property);
  if (!failure) throw new Error(`"${property.name}" found nothing.`);
  return failure;
};

// These tests count cases, so they must not see what the caller asked of the properties.
beforeEach(() => {
  vi.stubEnv('PROPERTY_RUNS', undefined);
  // Otherwise the cases change every day, and with them how small a case shrinks.
  vi.stubEnv('PROPERTY_SEED', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the kit', () => {
  it('gives the same cases for the same seed', () => {
    const cases = (seed: number) => {
      const rng = createRng(seed);
      return [genHistory(rng), genText(rng), rng.next()];
    };
    expect(cases(7)).toEqual(cases(7));
    expect(cases(7)).not.toEqual(cases(8));
  });

  it('keeps generated text well-formed', () => {
    const rng = createRng(1);
    for (let i = 0; i < 500; i += 1) {
      const text = genText(rng);
      expect(Buffer.from(text).toString()).toBe(text);
    }
  });

  const tooLarge: Property<number[]> = {
    name: 'no number reaches 1000',
    runs: 100,
    generate: (rng) => Array.from({ length: 1 + rng.int(20) }, () => rng.int(5000)),
    test: (numbers) => { if (numbers.some((number) => number >= 1000)) violated('too large'); },
  };

  it('shrinks to a case that no smaller step still fails', async () => {
    const { shrunk, minimal } = await failureOf(tooLarge);
    expect({ shrunk, minimal }).toEqual({ shrunk: [1000], minimal: true });
  });

  it('finds a threshold in few steps, however large the number', () => {
    expect([...shrinkNumber(1_000_000)].length).toBeLessThan(25);
    expect([...shrinkNumber(-3)]).toEqual([0, 3, -2]);
    expect([...shrinkNumber(NaN)]).toEqual([0]);
  });

  it('says when shrinking ran out of tries', async () => {
    const { minimal } = await failureOf({ ...tooLarge, maxShrinks: 1 });
    expect(minimal).toBe(false);
  });

  it('never slips from one failure to another while shrinking', async () => {
    const { kind, shrunk } = await failureOf<number>({
      name: 'two faults', runs: 200, generate: (rng) => 100 + rng.int(100),
      test: (value) => { if (value >= 100) violated('large'); if (value > 0) violated('positive'); },
    });
    expect({ kind, shrunk }).toEqual({ kind: 'large', shrunk: 100 });
  });

  it('reports a case that does not fail every time instead of shrinking it', async () => {
    let calls = 0;
    const { kind } = await failureOf<number>({ name: 'flaky', generate: () => 1, test: () => { calls += 1; if (calls === 1) violated('once'); } });
    expect(kind).toBe('not-repeatable');
  });

  it('prints a seed that replays exactly the case that failed', async () => {
    const error = await check(tooLarge).catch((caught: unknown) => caught as PropertyError<number[]>) as PropertyError<number[]>;
    expect(error).toBeInstanceOf(PropertyError);
    const [, seed] = /PROPERTY_SEED=(\d+) PROPERTY_RUNS=1/.exec(error.message)!;
    vi.stubEnv('PROPERTY_SEED', seed);
    vi.stubEnv('PROPERTY_RUNS', '1');
    const again = await failureOf(tooLarge);
    expect(again).toMatchObject({ seed: Number(seed), passed: 0, original: error.failure.original, shrunk: error.failure.shrunk });
  });

  it('runs as many cases as PROPERTY_RUNS says', async () => {
    let cases = 0;
    const counting: Property<number> = { name: 'counts', runs: 3, generate: () => 0, test: () => { cases += 1; } };
    await check(counting);
    vi.stubEnv('PROPERTY_RUNS', '40');
    await check(counting);
    expect(cases).toBe(43);
    vi.stubEnv('PROPERTY_RUNS', 'many');
    await expect(check(counting)).rejects.toThrow('PROPERTY_RUNS must be a whole number');
  });

  it('prints histories that can be pasted into a test', () => {
    const run = (source: string): unknown => new Function(`return ${source}`)();
    const odd = [NaN, -0, Infinity, undefined, null, 'it\'s "\\\u2028\ud800', { ['__proto__']: 1, 'a-b': [true] }];
    expect(run(toSource(odd))).toStrictEqual(odd);
    const history = genHistory(createRng(3), { max: 30, text: genText });
    expect(run(showHistory(history).replace(/^const history: History = /, '').replace(/;$/, ''))).toEqual(history);
  });

  it('keeps a pin from hiding a second fault behind the first', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pin = (kind: string, test: () => void) => pinned<number>({ name: 'a pin', kind, examples: [1], runs: 0, generate: () => 0, test });
    await expect(pin('known', () => violated('known'))).rejects.toThrow('known');
    // Both of these leave `it.fails` without an error, which turns the test red.
    await expect(pin('known', () => violated('other'))).resolves.toBeUndefined();
    await expect(pin('known', () => undefined)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});

describe('bugs that this project once had', () => {
  /** The in-memory adapter, for speed, with some methods replaced. */
  const bugged = (change: (sound: StorageAdapter) => Partial<StorageAdapter>): Backend => ({
    name: 'bugged',
    sync: true,
    open: async () => {
      const sound = await MEMORY.open() as StorageAdapter;
      return Object.assign(Object.create(sound) as StorageAdapter, sound, change(sound));
    },
  });

  /** Found by comparing whole histories of every kind of operation, without a hint where to look. */
  const caught = async (backend: Backend, pattern: RegExp, most: number): Promise<void> => {
    const property: Property<History> = {
      name: 'a bugged adapter agrees with a sound one', runs: 300, ...overHistories({ max: 20 }),
      test: (history) => compare([MEMORY, backend], history),
    };
    const failure = await failureOf(property);
    expect(failure.kind).toMatch(pattern);
    expect(failure.minimal).toBe(true);
    expect(failure.shrunk.length, showHistory(failure.shrunk)).toBeLessThanOrEqual(most);
    // The shrunk history is about the bug and not about the harness.
    await compare([MEMORY, SQLITE], failure.shrunk, BREAKS);
  };

  it('finds nothing wrong with the wrapper alone', { timeout: TIMEOUT }, () =>
    check({ name: 'a wrapped adapter agrees', runs: 15, ...overHistories({ max: 14 }), test: (history) => compare([MEMORY, bugged(() => ({}))], history) }));

  // 8c81a6f 0.4: search returned retired and superseded facts by default.
  it('catches a search that returns retired facts', { timeout: TIMEOUT }, () =>
    caught(bugged((sound) => ({ searchKnowledge: (scope, query, options) => sound.searchKnowledge(scope, query, { ...options, activeOnly: false }) })), /reads\.(all )?facts with/, 2));

  // 612ad96 P5 and P6: visibility_class was dropped on insert, so everything shared became private.
  it('catches an insert that drops the visibility of a playbook', { timeout: TIMEOUT }, () =>
    caught(bugged((sound) => ({ insertPlaybook: (input) => sound.insertPlaybook({ ...input, visibility_class: undefined }) })), /visibility_class$/, 1));

  // 8c81a6f 0.1: a released claim kept its place, so nobody could ever claim the item again.
  it('catches a released claim that keeps the item', { timeout: TIMEOUT }, () =>
    caught(bugged((sound) => {
      const taken = new Set<number>();
      return {
        claimWorkItem: (input) => {
          const current = sound.getActiveWorkClaim(input.work_item_id);
          if (taken.has(input.work_item_id) && !current) throw new Error('UNIQUE constraint failed: work_claims_current.work_item_id');
          const claim = sound.claimWorkItem(input);
          taken.add(input.work_item_id);
          return claim;
        },
      };
    }), /claim\.outcome\.error$/, 4));

  it('starts every history at the same moment', async () => {
    const seen = await after(SQLITE, [{ op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }], async ({ store }) => (await store.getTurnById(1))?.created_at);
    expect(seen).toBe(T0);
  });
});
