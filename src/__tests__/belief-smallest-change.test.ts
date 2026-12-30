/** The smallest change: the fewest things without which a belief or a decision is another, held against trying all. */
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { Decide, Ref, ReplayReport } from '../contracts/belief.js';
import { OPERATOR } from '../contracts/belief.js';
import { ValidationError } from '../contracts/errors.js';
import type { MemoryContext } from '../core/context.js';
import { derive } from '../core/belief/admit.js';
import { replay } from '../core/belief/replay.js';
import * as changes from '../core/belief/smallest-change.js';
import {
  branchContext,
  claimOf,
  closeStores,
  conclude,
  memoryOn,
  SCOPE,
  STORES,
  tell,
  withStore,
} from './belief-past.js';
import type { StoredDriver } from './belief-past.js';
import { broken } from './property/belief-faults.js';
import type { Fault } from './property/belief-faults.js';
import { check, createRng, dropStretches, findFailure, violated } from './property/kit.js';
import type { Property, Rng } from './property/kit.js';

const TIMEOUT = 3_600_000;
afterAll(closeStores);

const setsOf = (n: number): number[][] =>
  Array.from({ length: 2 ** n }, (_, mask) =>
    Array.from({ length: n }, (_, i) => i).filter((i) => mask & (1 << i)),
  ).sort((a, b) => a.length - b.length);
const family = (sets: unknown[][]): string =>
  JSON.stringify(sets.map((set) => set.map((it) => JSON.stringify(it)).sort()).sort());

// ── Decisions about which things there are ──────────────────────────────────

/** How a decision depends on what is gone: the sets of things without which it is another, whatever else is gone too or exactly these. */
interface Rule {
  things: number;
  breaks: { gone: number[]; isExact: boolean }[];
}

function genRule(rng: Rng, most: number): Rule {
  const things = 1 + rng.int(most);
  const some = () =>
    [
      ...new Set(Array.from({ length: 1 + rng.int(Math.min(4, things)) }, () => rng.int(things))),
    ].sort();
  return {
    things,
    breaks: Array.from({ length: rng.int(4) }, () => ({ gone: some(), isExact: rng.chance(0.3) })),
  };
}

const isAnother = ({ breaks }: Rule, gone: number[]): boolean =>
  breaks.some(
    (one) =>
      one.gone.every((i) => gone.includes(i)) && (!one.isExact || one.gone.length === gone.length),
  );

function leastOf(rule: Rule): number[][] {
  const all = setsOf(rule.things).filter((gone) => isAnother(rule, gone));
  return all.filter((gone) => gone.length === all[0].length);
}

type Search = Pick<typeof changes, 'search'>;
interface Hunt extends Rule {
  maxTests: number;
  /** What nobody knows the effect of. */
  doubtful: number[];
  isAll: boolean;
}

/** What is said of the sets that were found is so, however few tests there are. */
const honest = ({ search }: Search = changes): Property<Hunt> => ({
  name: 'the search says of what it found no more than it tried',
  runs: 10_000,
  generate(rng) {
    const rule = genRule(rng, 7);
    return {
      ...rule,
      maxTests: rng.chance(0.4) ? 200 : 1 + rng.int(60),
      doubtful: rng.chance(0.2) ? [rng.int(rule.things)] : [],
      isAll: rng.chance(0.8),
    };
  },
  shrink: function* shrink(hunt) {
    for (const i of hunt.breaks.keys())
      yield { ...hunt, breaks: hunt.breaks.filter((_, j) => j !== i) };
  },
  async test(hunt) {
    const { things, maxTests, doubtful, isAll } = hunt;
    const refs = Array.from({ length: things }, (_, id): Ref => ({ kind: 'fact', id }));
    let tests = 0;
    const without = async (gone: Ref[]) => {
      tests += 1;
      const ids = gone.map(({ id }) => id);
      const unknown = refs.filter(({ id }) => ids.includes(id) && doubtful.includes(id));
      return { isFlip: isAnother(hunt, ids), report: { unknown } as ReplayReport };
    };
    const { sets, claim } = await search(refs, without, maxTests, isAll);
    const found = sets.map((set) => set.map(({ id }) => id));
    const least = leastOf(hunt);
    if (tests > maxTests) violated('too many tests', String(tests));
    if (found.some((set) => !isAnother(hunt, set))) violated('no change', JSON.stringify(found));
    if ((found.length === 0) !== (claim === 'gave_up') && claim !== 'gave_up')
      violated('claims nothing', claim);
    if (claim === 'smallest' && found.some((set) => set.length > least[0].length))
      violated('a smaller one exists', JSON.stringify([found, least]));
    if (claim === 'smallest' && !isAll && found[0].length > 1)
      violated('there may be others', JSON.stringify(found));
    if (claim === 'smallest' && doubtful.length > 0 && found[0].length > 1)
      violated('nobody knows that', JSON.stringify(found));
    if (
      claim === 'irreducible' &&
      found.some((set) =>
        set.some((i) =>
          isAnother(
            hunt,
            set.filter((j) => j !== i),
          ),
        ),
      )
    )
      violated('one is not needed', JSON.stringify(found));
    if (maxTests >= 2 ** things) {
      if (least.length > 0 !== found.length > 0) violated('not found', JSON.stringify(least));
      if (found.length > 0 && found[0].length !== least[0].length)
        violated('another size', JSON.stringify([found, least]));
      if (found.length > 0 && isAll && doubtful.length === 0 && claim !== 'smallest')
        violated('is not sure', claim);
    }
  },
});

describe('the search', () => {
  it('never calls a set the smallest when there is a smaller one', { timeout: TIMEOUT }, () =>
    check(honest()),
  );

  const FAULTS: Record<string, Fault> = {
    'pairs are skipped': [
      'smallest-change',
      'size += 1) {\n      for (const set',
      'size += 1) {\n      if (size === 2) continue;\n      for (const set',
    ],
    'nobody looks whether each thing is needed': ['smallest-change', '=== false', '!== null'],
    'what is not known counts as no change': [
      'smallest-change',
      'else if (report.unknown.length > 0) doubtful.push(set);',
      '',
    ],
    'the tests that were left out are forgotten': [
      'smallest-change',
      'if (!(error instanceof OutOfTests)) throw error;',
      'size = things.length;',
    ],
  };
  it.each(Object.entries(FAULTS))('is caught when %s', { timeout: TIMEOUT }, async (_, fault) => {
    expect(
      await findFailure({
        ...honest(await broken<Search>(['smallest-change'], [fault])),
        maxShrinks: 1,
      }),
    ).not.toBeNull();
  });
});

// ── Beliefs ─────────────────────────────────────────────────────────────────

/** Claims that people make or that are drawn from earlier ones, each in one way or several. */
interface Web {
  claims: { said: number[]; drawn: number[][] }[];
}

const genWeb = (rng: Rng): Web => ({
  claims: Array.from({ length: 1 + rng.int(6) }, (_, i) => {
    const drawn =
      i === 0
        ? []
        : Array.from({ length: rng.int(3) }, () => [...new Set([rng.int(i), rng.int(i)])]);
    return {
      said: Array.from(
        { length: drawn.length > 0 && rng.chance(0.7) ? 0 : 1 + rng.int(2) },
        (_, j) => j,
      ),
      drawn,
    };
  }),
});

const beliefs = (driver: StoredDriver): Property<Web> => ({
  name: 'the smallest changes of a belief are all the smallest sets of words that it cannot do without',
  runs: driver.name === 'memory' ? 400 : 40,
  generate: genWeb,
  test: ({ claims }) =>
    withStore(driver, async ({ adapter, digest }) => {
      const facts: Ref[] = [];
      const words: { claim: number; turn: Ref }[] = [];
      for (const [i, { said, drawn }] of claims.entries()) {
        const text = `claim number ${i}`;
        for (const who of said) {
          const told = await tell(adapter, `person ${who}`, text);
          words.push({ claim: i, turn: told.turn });
          facts[i] = told.fact;
        }
        for (const from of drawn)
          facts[i] = await conclude(
            adapter,
            text,
            from.map((id) => facts[id]),
          );
      }
      if (words.length > 9) return;
      const isUp = (gone: number[]): boolean => {
        const up: boolean[] = [];
        for (const [i, { drawn }] of claims.entries()) {
          up[i] =
            words.some(({ claim }, j) => claim === i && !gone.includes(j)) ||
            drawn.some((from) => from.every((id) => up[id]));
        }
        return up.at(-1)!;
      };
      const all = setsOf(words.length).filter((gone) => !isUp(gone));
      const least = all
        .filter((gone) => gone.length === all[0].length)
        .map((gone) => gone.map((i) => words[i].turn.id));
      const memory = memoryOn(adapter);
      // The first question may write down how far facts without an origin were looked for.
      await memory.belief.why(facts.at(-1)!);
      const held = await digest();
      const { sets, claim, grade, impact } = await memory.belief.smallestChange({
        ref: facts.at(-1)!,
      });
      const found = sets.map((set) => set.map(({ kind, id }) => (kind === 'turn' ? id : -id)));
      if (family(found) !== family(least)) violated('other sets', JSON.stringify([found, least]));
      // What somebody would have concluded from only one of two things is not known.
      const isKnown = claims.every(({ drawn }) => drawn.every((from) => from.length === 1));
      if (claim !== 'smallest' || (isKnown && grade !== 'demonstrated'))
        violated('is not sure', JSON.stringify([claim, grade]));
      if (impact.total < 1) violated('without effect', JSON.stringify(impact));
      if ((await digest()) !== held) violated('writes');
    }),
});

/** People say, deny and conclude things that exclude each other, and some of it is corrected. */
type Told =
  | { op: 'say' | 'deny'; claim: number; who: number }
  | { op: 'conclude'; claim: number; from: number }
  | { op: 'forget' | 'correct'; claim: number; to: number };
const VALUES = [
  'the port is 1',
  'the port is 2',
  'the port is 3',
  'the host is red',
  'the host is blue',
  'it runs',
];

const seen = { several: 0, smallest: 0, irreducible: 0, gave_up: 0, coincident: 0 };
const disputes: Property<Told[]> = {
  name: 'no fewer words than the smallest change of a belief turn it, whatever else was said, denied and corrected',
  runs: 1_000,
  shrink: dropStretches,
  // Corrections that put a claim in the place of quite another, where the words of both count.
  examples: [
    [
      { op: 'say', claim: 0, who: 0 },
      { op: 'say', claim: 3, who: 0 },
      { op: 'deny', claim: 4, who: 2 },
      { op: 'say', claim: 3, who: 2 },
      { op: 'correct', claim: 4, to: 0 },
    ],
    [
      { op: 'say', claim: 3, who: 0 },
      { op: 'say', claim: 0, who: 2 },
      { op: 'correct', claim: 3, to: 0 },
      { op: 'correct', claim: 3, to: 1 },
    ],
    [
      { op: 'say', claim: 1, who: 1 },
      { op: 'conclude', claim: 5, from: 1 },
      { op: 'correct', claim: 5, to: 1 },
    ],
    // The claim was ruled out before, so it has two rows.
    [
      { op: 'deny', claim: 1, who: 1 },
      { op: 'forget', claim: 1, to: 1 },
      { op: 'deny', claim: 3, who: 0 },
      { op: 'say', claim: 4, who: 1 },
      { op: 'say', claim: 4, who: 0 },
      { op: 'correct', claim: 3, to: 1 },
    ],
  ],
  generate: (rng) =>
    Array.from({ length: 2 + rng.int(8) }, () => {
      const claim = rng.int(VALUES.length);
      const op = rng.pick(['say', 'say', 'say', 'deny', 'conclude', 'forget', 'correct'] as const);
      if (op === 'say' || op === 'deny') return { op, claim, who: rng.int(3) };
      return op === 'conclude'
        ? { op, claim, from: rng.int(VALUES.length) }
        : { op, claim, to: rng.int(3) };
    }),
  test: (steps) =>
    withStore(STORES[0], async ({ adapter }) => {
      const memory = memoryOn(adapter);
      const facts = new Map<number, Ref>();
      const words: Ref[] = [];
      for (const step of steps) {
        const { claim } = step;
        const fact = facts.get(claim);
        if (step.op === 'say' || step.op === 'deny') {
          const said = await tell(adapter, `person ${step.who}`, VALUES[claim], {
            stance: step.op === 'say' ? 'asserted' : 'denied',
          });
          facts.set(claim, said.fact);
          words.push(said.turn);
        } else if (step.op === 'conclude') {
          if (facts.has(step.from) && step.from !== claim)
            facts.set(claim, await conclude(adapter, VALUES[claim], [facts.get(step.from)!]));
        } else if (fact && (step.op === 'forget' || step.to !== claim)) {
          const { replacement } =
            step.op === 'forget'
              ? await memory.belief.forget(fact, { reason: 'no' })
              : await memory.belief.correct(fact, {
                  kind: 'wrong',
                  to: VALUES[step.to],
                  reason: 'no',
                });
          if (replacement) facts.set(step.to, replacement);
          if (replacement) words.push(replacement);
        }
      }
      const isUp = (standing: string | null) =>
        ['trusted', 'provisional', 'candidate'].includes(standing ?? '');
      const least = new Map<string, number>();
      const told = ({ without }: { without: Ref[] }) =>
        replay(
          {
            ...branchContext(adapter, { scope: SCOPE }),
            receipts: async () => [],
            onlyWords: true,
          },
          { without },
        );
      const tries = words.length <= 6 ? setsOf(words.length).slice(1) : [];
      for (const gone of tries) {
        const { standings, control } = await told({ without: gone.map((i) => words[i]) });
        if (control === 'failed') violated('the control fails');
        for (const { ref, before, after } of standings) {
          const name = JSON.stringify(ref);
          if (isUp(before) !== isUp(after) && !least.has(name)) least.set(name, gone.length);
        }
      }
      for (const ref of new Set(facts.values())) {
        const { sets, claim, grade } = await memory.belief.smallestChange({ ref });
        const size = tries.length > 0 ? least.get(JSON.stringify(ref)) : sets[0]?.length;
        seen.several += sets[0]?.length > 1 ? 1 : 0;
        seen[grade === 'coincident' ? grade : claim] += 1;
        if (grade === 'coincident') continue;
        if ((size === undefined) !== (sets.length === 0))
          violated('found or not', JSON.stringify([ref, size, sets, claim]));
        if (claim === 'smallest' && sets[0].length !== size)
          violated('a smaller one exists', JSON.stringify([ref, size, sets]));
        for (const set of sets) {
          const { standings } = await told({ without: set });
          const turned = standings.find(
            (one) => one.ref.id === ref.id && one.ref.kind === ref.kind,
          );
          if (!turned || isUp(turned.before) === isUp(turned.after))
            violated('does not turn it', JSON.stringify([ref, set]));
        }
      }
    }),
};

// ── Both, on every store ────────────────────────────────────────────────────

const NAMES = Array.from({ length: 9 }, (_, i) => `service ${i} runs in room ${i}`);
/** Asked in a later session, a context shows no turns. */
const ONLY_FACTS = {
  sessionId: 'later',
  contextPolicy: { recallTokenBudget: 0, maxPerFactType: 9 },
};
const shownFacts = (context: MemoryContext): string[] =>
  context.relevantKnowledge.map((row) => row.fact);
const receiptOf = async (memory: ReturnType<typeof memoryOn>, question: string) =>
  (await (await memory.belief.branch()).getContext(question)).receipt!;
const taught = async (adapter: AsyncStorageAdapter, facts: string[]): Promise<Ref[]> => {
  const refs = [];
  for (const fact of facts) refs.push((await tell(adapter, 'ann', fact)).fact);
  return refs;
};

for (const driver of STORES) {
  describe.runIf(driver.enabled)(
    `the smallest change on ${driver.name}`,
    { timeout: 60_000 },
    () => {
      it('of a belief is that of trying all words', { timeout: TIMEOUT }, () =>
        check(beliefs(driver)),
      );

      it(
        'of a decision has the size that trying all sets finds',
        { timeout: TIMEOUT },
        async () => {
          const seed = Math.floor(Math.random() * 1e9);
          const rng = createRng(seed);
          const cases = driver.name === 'memory' ? 600 : 27;
          for (let things = 1; things <= NAMES.length; things += 1) {
            await withStore(driver, async ({ adapter }) => {
              const refs = await taught(adapter, NAMES.slice(0, things));
              const memory = memoryOn(adapter, ONLY_FACTS);
              const receipt = await receiptOf(memory, 'which service runs in which room?');
              expect(family([receipt.shown])).toBe(family([refs]));
              for (let i = 0; i < cases / NAMES.length; i += 1) {
                const rule = { ...genRule(rng, things), things };
                const decide: Decide<MemoryContext> = (context) => {
                  const shown = shownFacts(context);
                  return isAnother(
                    rule,
                    NAMES.slice(0, things).flatMap((name, id) =>
                      shown.includes(name) ? [] : [id],
                    ),
                  );
                };
                const { sets, claim, grade } = await memory.belief.smallestChange(
                  { receipt, decide },
                  { maxTests: 2 ** things },
                );
                const least = leastOf(rule).map((set) => set.map((id) => refs[id]));
                const told = `seed ${seed}: ${JSON.stringify([rule, sets, least])}`;
                expect(sets[0]?.length, told).toBe(least[0]?.length);
                for (const set of sets)
                  expect(
                    least.map((one) => family([one])),
                    told,
                  ).toContain(family([set]));
                expect([claim, grade], told).toEqual(
                  least.length > 0 ? ['smallest', 'demonstrated'] : ['gave_up', 'recorded'],
                );
              }
            });
          }
        },
      );

      it('names two causes that are each enough as a pair', () =>
        withStore(driver, async ({ adapter }) => {
          const [ann, bob] = [
            await tell(adapter, 'ann', 'uses mysql'),
            await tell(adapter, 'bob', 'uses mysql'),
          ];
          await tell(adapter, 'eve', 'mysql has a blue logo');
          const [mysql, maria] = [
            await tell(adapter, 'ann', 'mysql is slow'),
            await tell(adapter, 'bob', 'maria is slow'),
          ];
          const memory = memoryOn(adapter);
          const drawn = await conclude(adapter, 'mysql needs backups', [ann.fact]);
          const belief = await memory.belief.smallestChange({ ref: ann.fact });
          expect(belief).toMatchObject({
            claim: 'smallest',
            grade: 'demonstrated',
            sets: [[{ id: ann.turn.id }, { id: bob.turn.id }]],
          });
          // The belief itself and what was drawn from it.
          expect(belief.impact).toMatchObject({ total: 2, byKind: { fact: 2 }, unseen: 0 });
          expect(belief.impact.sample.map(({ to }) => to)).toEqual([ann.fact, drawn]);
          const [indexed, cached] = [
            await conclude(adapter, 'mysql needs an index', [mysql.fact]),
            await conclude(adapter, 'maria needs a cache', [maria.fact]),
          ];
          const isSlow: Decide<MemoryContext> = (context) =>
            shownFacts(context).some((fact) => fact.endsWith('is slow'));
          const decision = await memory.belief.smallestChange({
            receipt: await receiptOf(memory, 'which one is slow?'),
            decide: isSlow,
          });
          expect(decision.grade).toBe('demonstrated');
          // What rests on either of them.
          expect(decision.impact.sample.map(({ to }) => to)).toEqual(
            expect.arrayContaining([indexed, cached]),
          );
          for (const set of decision.sets) {
            expect(set).toHaveLength(2);
            for (const { fact, turn } of [mysql, maria])
              expect(
                set.some((ref) =>
                  [fact, turn].some((one) => one.kind === ref.kind && one.id === ref.id),
                ),
              ).toBe(true);
          }
        }));

      it('lets what ranked next take the free place', () =>
        withStore(driver, async ({ adapter }) => {
          const [first] = await taught(adapter, [
            'the port of billing is 4001',
            'the port of billing and search is 4002',
          ]);
          const memory = memoryOn(adapter, {
            ...ONLY_FACTS,
            contextPolicy: { recallTokenBudget: 0, maxKnowledgeItems: 1 },
          });
          const receipt = await receiptOf(memory, 'what is the port of billing?');
          expect(receipt.shown).toHaveLength(1);
          const seen = new Set<string>();
          const decide: Decide<MemoryContext> = (context) => {
            seen.add(shownFacts(context).join());
            return shownFacts(context)[0];
          };
          expect(await memory.belief.smallestChange({ receipt, decide })).toMatchObject({
            claim: 'smallest',
            sets: [receipt.shown],
          });
          expect(seen).toEqual(
            new Set(['the port of billing is 4001', 'the port of billing and search is 4002']),
          );
          expect(first.kind).toBe('fact');
        }));
    },
  );
}

it(
  'of a belief that others compete with is no larger than it has to be',
  { timeout: TIMEOUT },
  async () => {
    await check(disputes);
    expect(seen.several, JSON.stringify(seen)).toBeGreaterThan(100);
    expect(seen.coincident, JSON.stringify(seen)).toBe(0);
    expect(seen.smallest, JSON.stringify(seen)).toBeGreaterThan(20 * seen.irreducible);
  },
);

describe('the smallest change', () => {
  const [MEMORY] = STORES;
  const asked = <T>(
    body: (
      memory: ReturnType<typeof memoryOn>,
      adapter: AsyncStorageAdapter,
      fact: Ref,
    ) => Promise<T>,
  ) =>
    withStore(MEMORY, async ({ adapter }) => {
      const { fact } = await tell(adapter, 'ann', 'uses mysql');
      return body(memoryOn(adapter), adapter, fact);
    });

  it('of a coin or of a clock is not named', () =>
    asked(async (memory) => {
      const receipt = await receiptOf(memory, 'which database?');
      for (const turn of [2, 3, 10, 20]) {
        let thrown = 0;
        const coin = () => (thrown += 1) % turn === 0;
        expect(await memory.belief.smallestChange({ receipt, decide: coin })).toMatchObject({
          sets: [],
          claim: 'gave_up',
          grade: 'coincident',
        });
      }
      for (let after = 1; after < 60; after += 1) {
        let times = 0;
        const clock = () => (times += 1) > after;
        const found = await memory.belief.smallestChange({ receipt, decide: clock });
        expect(found, `after ${after}`).toMatchObject({ sets: [], claim: 'gave_up' });
        expect(found.grade).not.toBe('demonstrated');
      }
      // One answer that is another by chance, at whichever asking, is no change.
      for (let turn = 1; turn < 120; turn += 1) {
        let times = 0;
        const slip = () => (times += 1) === turn;
        expect(
          await memory.belief.smallestChange({ receipt, decide: slip }),
          `slip ${turn}`,
        ).toMatchObject({ sets: [], claim: 'gave_up' });
      }
    }));

  it('is not looked for when the context cannot be put together again', () =>
    asked(async (memory) => {
      const receipt = { ...(await receiptOf(memory, 'which database?')), digest: 'of older code' };
      const found = await memory.belief.smallestChange({ receipt, decide: shownFacts });
      expect(found).toMatchObject({ sets: [], claim: 'gave_up', tests: 0, grade: 'coincident' });
      expect(found.limits.join()).toContain('could not be put together again');
    }));

  it('needs a receipt that can be made again after later writes', () =>
    asked(async (memory, adapter, fact) => {
      const receipt = await receiptOf(memory, 'which database?');
      await tell(adapter, 'bob', 'uses mysql in every database');
      await memory.belief.forget(fact, { reason: 'no' });
      const decide: Decide<MemoryContext> = (context) => shownFacts(context).includes('uses mysql');
      expect(await memory.belief.smallestChange({ receipt, decide })).toMatchObject({
        claim: 'smallest',
        grade: 'demonstrated',
      });
    }));

  it('gives no receipt for what was only so on a branch', () =>
    asked(async (memory, _, fact) => {
      const branch = await memory.belief.branch();
      expect((await branch.getContext('which database?')).receipt).toMatchObject({
        id: null,
        cut: branch.cut,
        question: 'which database?',
      });
      await branch.forget(fact, { reason: 'no' });
      expect(await branch.getContext('which database?')).not.toHaveProperty('receipt');
    }));

  it('says of what lies beyond the key of who asks only how much it is', () =>
    asked(async (_, adapter, fact) => {
      const next = { ...SCOPE, scope_id: 'next' };
      const claim = {
        ...claimOf('mysql needs backups', next),
        visibility_class: 'workspace',
      } as const;
      const { row } = await adapter.runBeliefProgram!(
        () =>
          derive({
            scope: next,
            principal: OPERATOR,
            out: { claim },
            from: [fact],
            recipe: 'model',
          }),
        next,
      );
      const { belief } = memoryOn(adapter, { crossScopeLevel: 'workspace' });
      const as = (keyLevel: 'scope' | 'workspace') =>
        belief.as({ id: 'bob', voice: 'person' }, 'scope', { keyLevel });
      expect((await as('workspace').smallestChange({ ref: fact })).impact).toMatchObject({
        total: 2,
        unseen: 0,
      });
      const { impact } = await as('scope').smallestChange({ ref: fact });
      expect(impact).toMatchObject({ total: 2, unseen: 1 });
      expect(impact.sample.map(({ to }) => to)).toEqual([fact]);
      await expect(
        as('scope').smallestChange({ ref: { kind: 'fact', id: row!.id } }),
      ).rejects.toThrow('nothing is recorded for');
    }));

  it('finds all of many words that are each enough', () =>
    asked(async (memory, adapter, fact) => {
      for (let i = 0; i < 29; i += 1) await tell(adapter, `person ${i}`, 'uses mysql');
      const { sets, claim, tests } = await memory.belief.smallestChange({ ref: fact });
      expect(sets).toHaveLength(1);
      expect(sets[0]).toHaveLength(30);
      expect([claim, tests]).toEqual(['smallest', 1]);
    }));

  it('of a claim that is denied is the denial', () =>
    asked(async (memory, adapter, fact) => {
      const { turn } = await tell(adapter, 'bob', 'uses mysql', { stance: 'denied' });
      expect(await memory.belief.why(fact)).toMatchObject({ standing: 'disputed' });
      expect(await memory.belief.smallestChange({ ref: fact })).toMatchObject({
        sets: [[{ kind: 'turn', id: turn.id }]],
        claim: 'smallest',
        grade: 'demonstrated',
      });
    }));

  it('names what it found when the tests run out before it is known whether less would do', () =>
    asked(async (memory, adapter) => {
      await tell(adapter, 'ann', 'the port is 1');
      const [ann, bob] = [
        await tell(adapter, 'ann', 'the port is 2'),
        await tell(adapter, 'bob', 'the port is 2'),
      ];
      const both = [[{ id: ann.turn.id }, { id: bob.turn.id }]];
      expect(await memory.belief.smallestChange({ ref: ann.fact }, { maxTests: 1 })).toMatchObject({
        sets: both,
        claim: 'gave_up',
        tests: 1,
      });
      expect(await memory.belief.smallestChange({ ref: ann.fact })).toMatchObject({
        sets: both,
        claim: 'smallest',
      });
    }));

  it('of a fact from before the upgrade is not recorded', () =>
    asked(async (memory, adapter) => {
      const row = await adapter.insertKnowledgeMemory({
        ...SCOPE,
        fact: 'an old one',
        fact_type: 'reference',
        source: 'manual',
        confidence: 'high',
      });
      const found = await memory.belief.smallestChange({ ref: { kind: 'fact', id: row.id } });
      expect(found).toMatchObject({ sets: [], claim: 'gave_up', grade: 'not_recorded' });
    }));

  it('stops with an error that names the cut when a decision throws', () =>
    asked(async (memory) => {
      const receipt = await receiptOf(memory, 'which database?');
      const cause = new Error('no model');
      const decide = vi.fn().mockRejectedValue(cause);
      const error = await memory.belief
        .smallestChange({ receipt, decide })
        .catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({ cause, details: { event: receipt.cut } });
    }));

  it.each([0, 1.5, -1, NaN])('takes no budget of %s tests', (maxTests) =>
    asked((memory, _, fact) =>
      expect(memory.belief.smallestChange({ ref: fact }, { maxTests })).rejects.toThrow(
        ValidationError,
      ),
    ),
  );
});
