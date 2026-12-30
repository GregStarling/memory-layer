/**
 * The event log of one tenant on Postgres, while this version and 5.1.0 both write to it: when an
 * id is taken, when the row of the tenant in memory_head is locked, and what others see of it. The
 * model of `lockHeads` and `resolveCut` in adapters/postgres/index.ts and of the trigger
 * `memory_event_order` in adapters/postgres/migrations.ts.
 */
import type { Model, Step } from './explore.js';

interface Event {
  id: number;
  /** The second in which it was recorded. */
  at: number;
  /** The last event before the change that it is part of. 5.1.0 leaves no such mark. */
  after: number | null;
}

interface Writer {
  left: number;
  /** In the midst of a write: an id taken ahead of the lock, and the events so far. */
  doing: { taken: number | null; events: Event[] } | null;
}

/**
 * Who follows the log, asks what was so in a second, or goes back to an event. They write nothing,
 * so none of them matters to another, and each is looked at by itself.
 */
export type Watching = 'follows' | 'asks' | 'goes back';

interface Watcher {
  left: number;
  /** Up to which event the log has been read, and whether one came in before that since. */
  read: number;
  isLate: boolean;
  asking: { second: number; isPassed: boolean | null } | null;
  /** For each second, the last event up to it by an answer that was called exact. */
  exact: Record<number, number>;
  /** Where somebody went back to. */
  cut: number | null;
}

export interface StreamState {
  clock: number;
  /** How often the clock may still go on, or be set back. */
  ticks: number;
  setBack: number;
  /** The last id that was taken. */
  sequence: number;
  holder: number | null;
  /** The row in memory_head, which the first write of a tenant makes. */
  head: { last: number; at: number } | null;
  /** What is committed, and may still matter to the watcher. */
  log: Event[];
  writers: Writer[];
  watcher: Watcher;
}

/** What the store does. Each that is false is a fault. */
export interface StreamRules {
  /** Whether ids are taken under the lock on the head. */
  locks: boolean;
  /** Whether an event never has an earlier time than the one before it. */
  keepsOrder: boolean;
  /** Whether who asks about a second waits for a writer that may have recorded something in it. */
  waits: boolean;
  /** Whether a cut inside a change is taken to its end. */
  marksChanges: boolean;
}
export const SOUND: StreamRules = {
  locks: true,
  keepsOrder: true,
  waits: true,
  marksChanges: true,
};

export interface Stream {
  /** The version of each writer, and how many events a write of it has. */
  writers: { isOld: boolean; events: number }[];
  watching: Watching;
  /** Calls of each writer and of the watcher. */
  calls: number;
  ticks: number;
  setBack?: number;
  /** Whether the tenant has written before. */
  hasHead: boolean;
  rules?: StreamRules;
}

const lastOf = (log: Event[]): number => log.at(-1)?.id ?? 0;
const lastAt = (log: Event[], second: number): number =>
  lastOf(log.filter(({ at }) => at <= second));

/** The end of the change that an event is part of. */
function endOf(log: Event[], event: Event): number {
  const later = log.filter(({ id }) => id > event.id);
  const next = later.findIndex(({ after }) => after === null || after >= event.id);
  if (event.after === null) return event.id;
  return lastOf([event, ...later.slice(0, next < 0 ? undefined : next)]);
}

/** A change has two events at most, so these hold the last two changes. */
const RECENT = 4;

/** What a watcher may still learn from the log. */
const KEPT: Record<Watching, (log: Event[]) => Event[]> = {
  follows: (log) => log.slice(-1),
  asks: (log) => log.filter(({ at }, i) => log[i + 1]?.at !== at),
  'goes back': (log) => log.slice(-RECENT),
};

export function streamModel(stream: Stream): Model<StreamState> {
  const { rules = SOUND, watching } = stream;
  const keep = KEPT[watching];

  function write(state: StreamState, place: number): Step<StreamState>[] {
    const { isOld, events: wanted } = stream.writers[place];
    const { left, doing } = state.writers[place];
    const { head, holder, watcher } = state;
    const replaced = (writer: Writer): Writer[] =>
      state.writers.map((other, i) => (i === place ? writer : other));
    const go = (name: string, writer: Writer, change: Partial<StreamState> = {}) => [
      {
        name: `${isOld ? '5.1.0' : 'this version'} ${name}`,
        to: { ...state, ...change, writers: replaced(writer) },
      },
    ];
    if (!doing) {
      if (left === 0) return [];
      const begun = { left, doing: { taken: null, events: [] } };
      if (!rules.locks) return write({ ...state, writers: replaced(begun) }, place);
      if (!isOld) return holder === null ? go('locks the head', begun, { holder: place }) : [];
      // The default of the column takes an id before the trigger has the row. Where the tenant
      // has a head, the trigger takes another, and this one is lost.
      if (head) return go('is about to write', begun);
      const sequence = state.sequence + 1;
      return go('takes an id', { left, doing: { taken: sequence, events: [] } }, { sequence });
    }
    const { taken, events } = doing;
    if (events.length === wanted) {
      const log = [...state.log, ...events].sort((a, b) => a.id - b.id);
      const { id: last, at } = events.at(-1)!;
      return go('commits', { left: left - 1, doing: null }, {
        log: keep(log),
        holder: holder === place ? null : holder,
        head: { last, at },
        watcher: { ...watcher, isLate: events.some(({ id }) => id <= watcher.read) },
      });
    }
    if (rules.locks && holder !== null && holder !== place) return [];
    const before = events.at(-1) ?? { id: head?.last ?? 0, at: head?.at ?? 0 };
    const isFirst = events.length === 0 && head === null;
    const id = isFirst && taken !== null ? taken : state.sequence + 1;
    const event = {
      id,
      at: rules.keepsOrder ? Math.max(before.at, state.clock) : state.clock,
      after: isOld ? null : (events[0]?.after ?? before.id),
    };
    return go('writes an event', { left, doing: { taken: null, events: [...events, event] } }, {
      sequence: Math.max(state.sequence, id),
      holder: rules.locks ? place : null,
    });
  }

  function watch(state: StreamState): Step<StreamState>[] {
    const { watcher, log, clock, head, holder } = state;
    const { left, asking } = watcher;
    const go = (name: string, change: Partial<Watcher>) => ({
      name,
      to: { ...state, watcher: { ...watcher, ...change } },
    });
    if (asking) {
      const { second, isPassed } = asking;
      if (isPassed === null) {
        const passed = !rules.waits || (head !== null && head.at > second);
        return [go('looks how far the log is', { asking: { second, isPassed: passed } })];
      }
      if (!isPassed) {
        if (holder !== null) return [];
        return [go('has waited for the writers', { asking: { second, isPassed: true } })];
      }
      const exact = { [second]: lastAt(log, second), ...watcher.exact };
      return [go('has the answer', { left: left - 1, asking: null, exact })];
    }
    if (left === 0) return [];
    if (watching === 'follows') {
      return [go('the follower polls', { left: left - 1, read: lastOf(log) })];
    }
    if (watching === 'asks') {
      const question = { second: clock - 1, isPassed: null };
      return [go(`somebody asks about second ${clock - 1}`, { asking: question })];
    }
    return log.map((event) => {
      const cut = rules.marksChanges ? endOf(log, event) : event.id;
      return go(`somebody goes back to event ${event.id}`, { left: left - 1, read: cut, cut });
    });
  }

  function wrong({ log, watcher }: StreamState): string | null {
    const { isLate, exact, cut } = watcher;
    if (isLate) return 'an event has come in where the log was read already';
    if (log.some(({ at }, i) => i > 0 && at < log[i - 1].at)) return 'time goes back in the log';
    for (const [second, last] of Object.entries(exact)) {
      if (lastAt(log, Number(second)) !== last) return `second ${second} was over, and has changed`;
    }
    const next = cut === null ? undefined : log.find(({ id }) => id > cut);
    return next?.after != null && next.after < cut! ? `event ${cut} cuts a change in two` : null;
  }

  return {
    starts: [
      {
        clock: 2,
        ticks: stream.ticks,
        setBack: stream.setBack ?? 0,
        sequence: stream.hasHead ? 1 : 0,
        holder: null,
        head: stream.hasHead ? { last: 1, at: 1 } : null,
        log: stream.hasHead ? [{ id: 1, at: 1, after: null }] : [],
        writers: stream.writers.map(() => ({ left: stream.calls, doing: null })),
        watcher: { left: stream.calls, read: 0, isLate: false, asking: null, exact: {}, cut: null },
      },
    ],
    steps(state) {
      const { clock, ticks, setBack } = state;
      const steps = [...state.writers.flatMap((_, place) => write(state, place)), ...watch(state)];
      if (ticks > 0) {
        const later = { ...state, clock: clock + 1, ticks: ticks - 1 };
        steps.push({ name: 'a second passes', to: later });
      }
      if (setBack > 0) {
        const back = { ...state, clock: clock - 1, setBack: setBack - 1 };
        steps.push({ name: 'the clock is set back', to: back });
      }
      return steps;
    },
    wrong,
    isEnd: ({ writers, watcher }) => writers.every(({ left }) => left === 0) && watcher.left === 0,
  };
}
