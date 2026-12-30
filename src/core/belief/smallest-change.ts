import type {
  BeliefCapability,
  ContextReceipt,
  Dependents,
  Grade,
  Ref,
  ReplayReport,
  SmallestChange,
  Standing,
} from '../../contracts/belief.js';
import { ValidationError } from '../../contracts/errors.js';
import type { Past } from '../capabilities/context.js';
import type { MemoryContext } from '../context.js';
import { asked } from './bisect.js';
import type { BranchContext } from './branch.js';
import { believed } from './graph.js';
import { replay } from './replay.js';
import type { ReplayContext } from './replay.js';
import type { Bearing } from './why.js';

export interface ChangeContext extends BranchContext {
  beliefs: Pick<BeliefCapability<MemoryContext>, 'why'>;
  bearing(ref: Ref): Promise<Bearing>;
  dependents(things: Ref[]): Promise<Dependents>;
}
type Ask = BeliefCapability<MemoryContext>['smallestChange'];
type Target = Parameters<Ask>[0];
type Decision = Extract<Target, { receipt: ContextReceipt }>;
type Limits = Parameters<Ask>[1];

const MAX_TESTS = 200;
/** So many ways to break the sets that hold something up are followed. */
const MAX_WAYS = 10_000;

/** History told again without some things, and whether that changes what was asked about. */
interface Trial {
  report: ReplayReport;
  isFlip: boolean;
}
type Without = (things: Ref[], samples?: number) => Promise<Trial>;
type Found = Pick<SmallestChange, 'sets' | 'claim'> & { grade?: Grade };

/** The tests have run out. */
class OutOfTests extends Error {}

/** Not even what was recorded came out again, so a difference shows nothing. */
class NotReproduced extends Error {
  constructor(readonly report: ReplayReport) {
    super('Belief: what was recorded did not come out again');
  }
}

const isPartOf = (a: Ref, b: Ref): boolean =>
  a.kind === b.kind &&
  a.id === b.id &&
  (a.start === undefined || b.start === undefined || (a.start < b.end! && b.start < a.end!));

const nameOf = (things: Ref[]): string =>
  things
    .map((ref) => JSON.stringify(ref))
    .sort()
    .join();

const smallestOf = <T>(sets: T[][]): T[][] => {
  const size = Math.min(...sets.map((set) => set.length));
  return sets.filter((set) => set.length === size);
};

const isBroken = (whole: Ref[], without: Ref[]): boolean =>
  whole.some((thing) => without.some((other) => isPartOf(thing, other)));

/** The smallest sets that take something out of each of these, or none if there are too many. */
function breaking(wholes: Ref[][]): Ref[][] {
  let found: Ref[][] = [[]];
  for (const whole of [...wholes].sort((a, b) => a.length - b.length)) {
    found = found.flatMap((set) =>
      isBroken(whole, set) ? [set] : whole.map((thing) => [...set, thing]),
    );
    if (found.length > MAX_WAYS) return [];
  }
  return [...new Map(smallestOf(found).map((set) => [nameOf(set), set])).values()];
}

/** Every choice of so many of the numbers from `from` up to `n`. */
function* choices(n: number, size: number, from = 0): Generator<number[]> {
  if (size === 0) yield [];
  for (let i = from; size > 0 && i <= n - size; i += 1) {
    for (const rest of choices(n, size - 1, i + 1)) yield [i, ...rest];
  }
}

/**
 * Tries each thing by itself. If that is not enough it starts from a set that is known to be, or
 * from all of them, puts back what is not needed, and then tries whether fewer would do. With
 * `isAll` there is nothing else to try.
 */
export async function search(
  things: Ref[],
  without: Without,
  maxTests: number,
  isAll: boolean,
  known: Ref[] = things,
): Promise<Found> {
  const tried = new Map([['', false]]);
  const [found, doubtful]: [number[][], number[][]] = [[], []];
  async function flips(set: number[]): Promise<boolean> {
    const before = tried.get(set.join());
    if (before !== undefined) return before;
    if (tried.size > maxTests) throw new OutOfTests();
    const left = set.map((i) => things[i]);
    const { isFlip, report } = await without(left, 1);
    tried.set(set.join(), isFlip);
    if (isFlip) found.push(set);
    // Nobody knows what somebody would have said without these.
    else if (report.unknown.length > 0) doubtful.push(set);
    return isFlip;
  }

  /** Every smaller set than this has been tried. */
  let size = 1;
  try {
    for (const one of choices(things.length, 1)) await flips(one);
    size = 2;
    let left = [...things.keys()].filter((i) => known.includes(things[i]));
    if (found.length === 0 && (await flips(left))) {
      for (let before = 0; before !== left.length; ) {
        before = left.length;
        for (const i of left) {
          const fewer = left.filter((other) => other !== i);
          if (await flips(fewer)) left = fewer;
        }
      }
    }
    for (; size < Math.min(things.length + 1, ...found.map((set) => set.length)); size += 1) {
      for (const set of choices(things.length, size)) await flips(set);
    }
  } catch (error) {
    if (!(error instanceof OutOfTests)) throw error;
  }

  const sets = smallestOf(found);
  const isNeeded = (set: number[]) =>
    set.every((i) => tried.get(set.filter((other) => other !== i).join()) === false);
  const isLeast = (set: number[]) =>
    set.length === 1 ||
    (isAll && set.length <= size && !doubtful.some((other) => other.length < set.length));
  let claim: SmallestChange['claim'] = 'gave_up';
  if (sets.length > 0 && sets.every(isNeeded)) claim = 'irreducible';
  if (sets.length > 0 && sets.every(isLeast)) claim = 'smallest';
  return { sets: sets.map((set) => set.map((i) => things[i])), claim };
}

/**
 * Of the words that bear on a belief, those that have to go for it to turn. Where all of them
 * speak for it, that takes one of each set that is enough to hold it up, and no fewer.
 */
async function searchWords(
  ctx: ChangeContext,
  ref: Ref,
  without: Without,
  maxTests: number,
): Promise<Found> {
  const { sets, standing, complete, unseen } = await ctx.beliefs.why(ref);
  if (sets.length + unseen === 0 && !complete) {
    return { sets: [], claim: 'gave_up', grade: 'not_recorded' };
  }
  const wholes = sets.map((set) => set.map((witness) => witness.ref));
  const ways = believed(standing) && complete ? breaking(wholes).slice(0, maxTests) : [];
  const broken: Ref[][] = [];
  for (const set of ways) if ((await without(set)).isFlip) broken.push(set);
  const { words, isAll, isPlain } = await ctx.bearing(ref);
  if (broken.length > 0 && (isPlain || broken[0].length === 1)) {
    return { sets: broken, claim: 'smallest' };
  }
  const things = [...new Map(words.map((word) => [nameOf([word]), word])).values()];
  const known = broken[0] && things.filter((thing) => isBroken([thing], broken[0]));
  const found = await search(things, without, maxTests - ways.length, isAll, known);
  return found.sets.length > 0 ? found : { ...found, sets: broken };
}

function judged(report: ReplayReport, isFlip: boolean): Trial {
  if (report.control === 'failed') throw new NotReproduced(report);
  return { report, isFlip };
}

function beliefWithout(ctx: ChangeContext, ref: Ref): Without {
  const isUp = (standing: Standing | null) => standing !== null && believed(standing);
  const now: ReplayContext = { ...ctx, receipts: async () => [], onlyWords: true };
  return async (without) => {
    const report = await replay(now, { without });
    const change = report.standings.find((some) => isPartOf(some.ref, ref));
    return judged(report, change !== undefined && isUp(change.before) !== isUp(change.after));
  };
}

function decisionWithout(ctx: ChangeContext, { receipt, decide }: Decision): Without {
  const { cut, askedAt } = receipt;
  let past: Promise<Past> | undefined;
  const then: ReplayContext = {
    ...ctx,
    receipts: async () => [receipt],
    openPast: () => (past ??= ctx.openPast({ eventId: cut }, askedAt, receipt)),
  };
  const taken: typeof decide = (context, view) => asked(cut, () => decide(context, view));
  return async (without, samples) => {
    const options = { to: { event: cut }, decide: taken, samples };
    const report = await replay(then, { ...options, without });
    return judged(
      report,
      report.decisions.some((decision) => decision.changed),
    );
  };
}

/**
 * Finds the fewest things without which a belief or a decision would have been another. For each
 * try history is told again without them, so what they had displaced comes back, and what ranked
 * next is shown in their place.
 * @experimental
 */
export async function smallestChange(
  ctx: ChangeContext,
  target: Target,
  { maxTests = MAX_TESTS }: Limits = {},
): Promise<SmallestChange> {
  if (!Number.isInteger(maxTests) || maxTests < 1) {
    throw new ValidationError("Belief: 'maxTests' must be a positive whole number");
  }
  const trial = 'ref' in target ? beliefWithout(ctx, target.ref) : decisionWithout(ctx, target);
  let tests = 0;
  const without: Without = (things, samples) => {
    tests += 1;
    return trial(things, samples);
  };
  try {
    let { report } = await trial([]);
    const { grade = 'recorded', ...found } =
      'ref' in target
        ? await searchWords(ctx, target.ref, without, maxTests)
        : await search(target.receipt.shown, without, maxTests, true);
    const grades = new Set<Grade>();
    for (const set of found.sets) {
      const again = await trial(set);
      ({ report } = again);
      // What changed it before was not that these were gone.
      if (!again.isFlip) throw new NotReproduced(report);
      grades.add(report.grade);
    }
    const isShown = grades.size === 1 && grades.has('demonstrated');
    const impact = await ctx.dependents(found.sets[0] ?? []);
    return {
      ...found,
      tests,
      grade: isShown ? 'demonstrated' : grade,
      impact,
      limits: report.limits,
    };
  } catch (error) {
    if (!(error instanceof NotReproduced)) throw error;
    const { limits } = error.report;
    const impact = await ctx.dependents([]);
    return { sets: [], claim: 'gave_up', tests, grade: 'coincident', impact, limits };
  }
}
