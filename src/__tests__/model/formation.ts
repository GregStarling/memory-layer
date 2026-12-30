/**
 * How what is said becomes what is known: a person says and corrects things, while processes turn
 * what was said into summaries and summaries into facts. The model of `compactTurns` and
 * `extractKnowledge` in core/orchestrator.ts and of `learning` in core/learn.ts. All that is said
 * is about one question, so that any two answers to it contradict each other.
 *
 * A transaction is one step here. That nobody else gets in between is what the model of the
 * coordination and the schedules of real calls are about.
 */
import type { Model, Step } from './explore.js';

export type Answer = 'tea' | 'coffee';

/** An answer, and when it was given. */
interface Word {
  answer: Answer;
  at: number;
}

interface Turn extends Word {
  /** The summaries that it was archived under. */
  under: number[];
  isLearned: boolean;
}

interface Known {
  /** The facts that are shown as true, one for an answer. */
  shown: Word[];
  /** Each says that an answer was wrong, whoever gave it before. */
  rulings: Word[];
}

/** What a process has read and asks a model about, or has left to do. */
type Doing =
  | { does: 'compacts'; turns: number[] }
  | { does: 'extracts'; summary: number; before: Known | null }
  | { does: 'stores'; summary: number };

export interface FormationState extends Known {
  /** Goes on with everything that is said or ruled. */
  clock: number;
  turns: Turn[];
  /** The summaries that nobody has read for facts. */
  waiting: number[];
  nextSummary: number;
  /** The last word that came out of a summary, of those that nobody had taken back. */
  learned: Word[];
  person: number;
  processes: { left: number; doing: Doing | null }[];
  /** How often a process may still stop in the midst of a call. */
  stops: number;
}

/** What the product does. Each that is false is a fault. */
export interface FormationRules {
  /** Whether a compaction looks again, as it commits, if its turns are still free. */
  looksAgain: boolean;
  /** Whether facts and rulings are read as an extraction commits, and not before the model call. */
  readsLast: boolean;
  /** Whether a summary is marked as read by the transaction that stores its facts. */
  marksTogether: boolean;
}
export const SOUND: FormationRules = { looksAgain: true, readsLast: true, marksTogether: true };

export interface Formation {
  /** How many processes there are besides the person. */
  processes: number;
  /** Calls of each process and of the person. */
  calls: number;
  stops: number;
  rules?: FormationRules;
}

const ANSWERS: Answer[] = ['tea', 'coffee'];
const other = (answer: Answer): Answer => (answer === 'tea' ? 'coffee' : 'tea');

const latest = (words: Word[]): Word[] => [...words].sort((a, b) => b.at - a.at).slice(0, 1);
const latestOfEach = (words: Word[]): Word[] =>
  ANSWERS.flatMap((answer) => latest(words.filter((word) => word.answer === answer)));
const isRuledOut = (word: Word, rulings: Word[]): boolean =>
  rulings.some(({ answer, at }) => answer === word.answer && at >= word.at);
const standing = (words: Word[], rulings: Word[]): Word[] =>
  latest(words.filter((word) => !isRuledOut(word, rulings)));

/** The same state without what makes no difference any more, and of times only their order. */
function plain(state: FormationState): FormationState {
  const { turns, waiting, processes, shown, learned } = state;
  const isHeld = (at: number): boolean =>
    processes.some(({ doing }) => doing?.does === 'compacts' && doing.turns.includes(at));
  const isDone = ({ under, isLearned, at }: Turn): boolean =>
    under.length === 1 && isLearned && !isHeld(at);
  const left = turns.filter((turn) => !isDone(turn));
  const befores = processes.flatMap(({ doing }) =>
    doing?.does === 'extracts' && doing.before ? [doing.before.shown, doing.before.rulings] : [],
  );
  const words = [left, shown, learned, ...befores].flat();
  const rulings = state.rulings.filter((one) => words.some((word) => isRuledOut(word, [one])));
  const times = [...words, ...rulings].map(({ at }) => at);
  const order = [...new Set(times)].sort((a, b) => a - b);
  const timed = <T extends Word>(some: T[]): T[] =>
    some.map((word) => ({ ...word, at: order.indexOf(word.at) + 1 }));
  const used = [
    ...waiting,
    ...left.flatMap(({ under }) => under),
    ...processes.flatMap(({ doing }) => (doing && 'summary' in doing ? [doing.summary] : [])),
  ];
  const ids = [...new Set(used)].sort((a, b) => a - b);
  const renamed = (doing: Doing | null): Doing | null => {
    if (!doing) return null;
    if (doing.does === 'compacts') {
      return { ...doing, turns: doing.turns.map((at) => order.indexOf(at) + 1) };
    }
    const summary = ids.indexOf(doing.summary);
    if (doing.does === 'stores') return { ...doing, summary };
    const { before } = doing;
    return {
      ...{ ...doing, summary },
      before: before && { shown: timed(before.shown), rulings: timed(before.rulings) },
    };
  };
  return {
    ...state,
    clock: order.length + 1,
    turns: timed(left).map((turn) => ({ ...turn, under: turn.under.map((id) => ids.indexOf(id)) })),
    waiting: waiting.map((id) => ids.indexOf(id)),
    nextSummary: ids.length,
    shown: timed(shown),
    rulings: timed(rulings),
    learned: timed(learned),
    // It makes no difference which process does what.
    processes: processes
      .map((one) => ({ ...one, doing: renamed(one.doing) }))
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
  };
}

export function formationModel(formation: Formation): Model<FormationState> {
  const { rules = SOUND } = formation;

  function says(state: FormationState): Step<FormationState>[] {
    const { person, clock, turns, shown, rulings } = state;
    if (person === 0) return [];
    const next = { ...state, person: person - 1, clock: clock + 1 };
    return ANSWERS.flatMap((answer) => {
      const word = { answer, at: clock };
      const ruled = latestOfEach([...rulings, { answer: other(answer), at: clock }]);
      return [
        {
          name: `somebody says ${answer}`,
          to: { ...next, turns: [...turns, { ...word, under: [], isLearned: false }] },
        },
        {
          name: `somebody corrects ${other(answer)} to ${answer}`,
          to: { ...next, rulings: ruled, shown: standing([...shown, word], ruled) },
        },
      ];
    });
  }

  /** What storing the facts of a summary leaves, by what the process knows of facts and rulings. */
  function stored(state: FormationState, summary: number, known: Known): Partial<FormationState> {
    const words = state.turns.filter(({ under }) => under.includes(summary));
    const said = words.map(({ answer, at }) => ({ answer, at }));
    const kept = standing([...known.shown, ...said], known.rulings);
    const isGone = ({ at }: Word): boolean =>
      known.shown.some((word) => word.at === at) && !kept.some((word) => word.at === at);
    return {
      learned: standing([...state.learned, ...said], state.rulings),
      shown: latestOfEach([...state.shown.filter((word) => !isGone(word)), ...kept]),
      turns: state.turns.map((turn) => ({
        ...turn,
        isLearned: turn.isLearned || words.includes(turn),
      })),
    };
  }

  function works(state: FormationState, place: number): Step<FormationState>[] {
    const { turns, waiting, shown, rulings, stops } = state;
    const { left, doing } = state.processes[place];
    const go = (name: string, next: Doing | null, change: Partial<FormationState> = {}) => {
      const process = { left: next || name === 'stops' ? left : left - 1, doing: next };
      const processes = state.processes.map((one, i) => (i === place ? process : one));
      return { name: `a process ${name}`, to: { ...state, ...change, processes } };
    };
    if (!doing) {
      if (left === 0) return [];
      const before = rules.readsLast ? null : { shown, rulings };
      const free = turns.filter(({ under }) => under.length === 0).map(({ at }) => at);
      return [
        go(
          `reads ${free.length} turns`,
          free.length > 0 ? { does: 'compacts', turns: free } : null,
        ),
        ...waiting.map((summary) =>
          go('reads a summary', { does: 'extracts', summary, before }),
        ),
      ];
    }
    const steps = stops > 0 ? [go('stops', null, { stops: stops - 1 })] : [];
    if (doing.does === 'compacts') {
      const theirs = turns.filter(({ at }) => doing.turns.includes(at));
      if (rules.looksAgain && theirs.some(({ under }) => under.length > 0)) {
        return [...steps, go('finds them taken', null)];
      }
      const id = state.nextSummary;
      const archived = turns.map((turn) =>
        theirs.includes(turn) ? { ...turn, under: [...turn.under, id] } : turn,
      );
      const change = { turns: archived, waiting: [...waiting, id], nextSummary: id + 1 };
      return [...steps, go('archives them', null, change)];
    }
    const { summary } = doing;
    const marked = { waiting: waiting.filter((id) => id !== summary) };
    if (doing.does === 'extracts' && !rules.marksTogether) {
      return [...steps, go('marks it as read', { does: 'stores', summary }, marked)];
    }
    const known = (doing.does === 'extracts' && doing.before) || state;
    const change = { ...marked, ...stored(state, summary, known) };
    return [...steps, go('stores what it says', null, change)];
  }

  function wrong(state: FormationState): string | null {
    const { turns, waiting, shown, rulings, learned, processes } = state;
    if (turns.some(({ under }) => under.length > 1)) return 'a turn is under two summaries';
    if (shown.length > 1) return 'tea and coffee are both true';
    const [fact] = shown;
    if (fact && isRuledOut(fact, rulings)) return `${fact.answer} is true, and was taken back`;
    const [last] = standing(learned, rulings);
    if (last && !(fact?.at >= last.at)) return `${last.answer} was said last, and is not true`;
    const isAtIt = processes.some(({ doing }) => doing?.does === 'stores');
    const isMissed = ({ under, isLearned }: Turn): boolean =>
      under.length > 0 && !isLearned && !waiting.includes(under[0]);
    return turns.some(isMissed) && !isAtIt ? 'a summary counts as read, and nobody knows it' : null;
  }

  const empty: FormationState = {
    ...{ clock: 1, turns: [], waiting: [], nextSummary: 0, shown: [], rulings: [], learned: [] },
    person: formation.calls,
    processes: Array.from({ length: formation.processes }, () => ({
      left: formation.calls,
      doing: null,
    })),
    stops: formation.stops,
  };
  const tea: Turn = { answer: 'tea', at: 1, under: [0], isLearned: false };
  return {
    // Nothing was ever said, or a summary waits to be read.
    starts: [empty, { ...empty, clock: 2, turns: [tea], waiting: [0], nextSummary: 1 }],
    steps: (state) =>
      [...says(state), ...state.processes.flatMap((_, place) => works(state, place))].map(
        ({ name, to }) => ({ name, to: plain(to) }),
      ),
    wrong,
    isEnd: ({ person, processes }) => person === 0 && processes.every(({ left }) => left === 0),
  };
}
