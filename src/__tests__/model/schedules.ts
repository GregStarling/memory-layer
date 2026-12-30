/**
 * Every order in which callers can take turns on real code. A schedule cannot be taken back as a
 * state of a model can, so each is run from the beginning, with other picks than those before.
 */

/** Somebody who can go on, and with what. */
export interface Turn {
  place: number;
  does: string;
}
/** Is asked before every step, and says who goes on. */
export type Pick = (ready: Turn[]) => number;

export interface Limits {
  /**
   * How often a caller who could go on may be passed over for another. All orders without it. Not
   * together with `commute`: the order that stands for others may have more switches than they.
   */
  switches?: number;
  /** Whether it makes no difference which of two steps comes first. */
  commute?(one: Turn, other: Turn): boolean;
}

interface Branch {
  /** Who goes on, up to where this schedule leaves the one that it came from. */
  picks: number[];
  /**
   * Steps with which earlier schedules went on from there. Until something comes that they do not
   * commute with, to take them leads to what has been seen.
   */
  asleep: Turn[];
}

/** Runs them all, one after another. Gives how many there were. */
export async function everySchedule(
  run: (pick: Pick) => Promise<void>,
  { switches = Infinity, commute = () => false }: Limits = {},
): Promise<number> {
  const waiting: Branch[] = [{ picks: [], asleep: [] }];
  let schedules = 0;
  for (let branch = waiting.pop(); branch; branch = waiting.pop()) {
    const { picks: given } = branch;
    let { asleep } = branch;
    const picks: number[] = [];
    let switched = 0;
    let isKnown = false;
    let hasStrayed = false;
    await run((ready) => {
      const last = ready.find(({ place }) => place === picks.at(-1));
      const costOf = ({ place }: Turn): number => (last && place !== last.place ? 1 : 0);
      let next: Turn;
      if (picks.length < given.length) {
        const wanted = ready.find(({ place }) => place === given[picks.length]);
        hasStrayed ||= !wanted;
        next = wanted ?? ready[0];
      } else {
        const awake = ready.filter(({ place }) => !asleep.some((turn) => turn.place === place));
        // All that could come now has been seen in another order. It is only run to its end.
        if (awake.length === 0) isKnown = true;
        next = awake.find((turn) => turn === last) ?? awake[0] ?? ready[0];
        const seen = [next];
        for (const other of isKnown ? [] : awake) {
          if (other === next || switched + costOf(other) > switches) continue;
          const still = [...asleep, ...seen].filter((turn) => commute(turn, other));
          waiting.push({ picks: [...picks, other.place], asleep: still });
          seen.push(other);
        }
        asleep = asleep.filter((turn) => commute(turn, next));
      }
      switched += costOf(next);
      picks.push(next.place);
      return next.place;
    });
    if (hasStrayed) throw new Error('A schedule went another way when it was run again');
    if (!isKnown) schedules += 1;
  }
  return schedules;
}
