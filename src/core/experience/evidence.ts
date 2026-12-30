import type { LessonProvenance, Tally } from '../../contracts/experience.js';

export const noEvidence = (): Tally => ({ trials: 0, successes: 0, corrections: 0 });

export function total(tallies: Iterable<Tally>): Tally {
  const sum = noEvidence();
  for (const { trials, successes, corrections } of tallies) {
    sum.trials += trials;
    sum.successes += successes;
    sum.corrections += corrections;
  }
  return sum;
}

/** A lesson rests on weak evidence until it has this many cases. */
export const FIRM_CASES = 30;

/**
 * Everything that speaks for or against an action, a correction counting as one
 * case where it was right. `mostPerSource` keeps one loud source from drowning
 * out many quiet ones.
 */
export function weigh(
  tallies: Iterable<Tally>,
  mostPerSource = Infinity,
): { cases: number; right: number } {
  let cases = 0;
  let right = 0;
  for (const { trials, successes, corrections } of tallies) {
    const all = trials + corrections;
    if (all === 0) continue;
    const counted = Math.min(all, mostPerSource);
    cases += counted;
    right += ((successes + corrections) * counted) / all;
  }
  return { cases, right };
}

/** How many sources saw the action work, and more often than guessing does. */
export function vouchers(tallies: Iterable<Tally>, guess: number): number {
  let count = 0;
  for (const tally of tallies) {
    const { cases, right } = weigh([tally]);
    if (right >= 0.5 && right > cases * guess) count += 1;
  }
  return count;
}

/**
 * How often a lesson has to work to be passed on: more than guessing, and at
 * least half as often as in its largest source. Half of all cases would be the
 * wrong bar. Where even the best action often fails, it would drop good advice.
 */
export function leastSuccess(tallies: Iterable<Tally>, guess: number): number {
  let largest = { cases: 0, right: 0 };
  for (const tally of tallies) {
    const own = weigh([tally]);
    if (own.cases > largest.cases) largest = own;
  }
  return Math.max(guess, largest.cases > 0 ? largest.right / largest.cases / 2 : 0);
}

/** Take lessons out, along with what the others say about them. */
export function withoutLessons(
  lessons: readonly LessonProvenance[],
  out: readonly LessonProvenance[],
): LessonProvenance[] {
  const ids = new Set(out.map(({ id }) => id));
  const conditions = new Set(out.map(({ lesson }) => JSON.stringify(lesson.when)));
  return lessons
    .filter(({ id }) => !ids.has(id))
    .map((entry) => ({
      ...entry,
      parents: entry.parents.filter((id) => !ids.has(id)),
      silentWhen: entry.silentWhen.filter((when) => !conditions.has(JSON.stringify(when))),
    }));
}
