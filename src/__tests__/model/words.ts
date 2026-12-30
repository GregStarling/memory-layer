/**
 * The word index that a Postgres search reads, while 5.1.0 still writes texts and knows nothing of
 * it. A trigger puts every new or changed text among those that wait, and takes out what the index
 * has of it. This version indexes what waits when it writes. A search reads the index where nothing
 * waits, and else the texts, in one snapshot, so it is right if every committed state is.
 *
 * The model of the trigger `memory_words_waiting` and of `catchUp` in adapters/postgres/words.ts.
 */
import type { Model, Step } from './explore.js';

type Text = 'heron' | 'crane';
interface Entry {
  id: number;
  text: Text;
}

/** An open transaction: what it writes, and what it does to the index as it commits. */
interface Write {
  id: number;
  text: Text | null;
  did: 'lock' | 'row' | 'trigger' | 'index';
  removes: Entry[];
  adds: Entry[];
  /** The texts that no longer wait. */
  ends: number[];
}

interface Writer {
  left: number;
  doing: Write | null;
}

export interface WordsState {
  /** Every text that there may be, by its id. */
  texts: (Text | null)[];
  entries: Entry[];
  waits: number[];
  /** Who holds the head of the tenant. */
  holder: number | null;
  writers: Writer[];
}

export interface Words {
  writers: { isOld: boolean }[];
  calls: number;
  /** Whether the trigger waits for who holds the head. It is a fault if not. */
  locks?: boolean;
}

const byId = (a: Entry, b: Entry): number => a.id - b.id;

export function wordsModel({ writers, calls, locks = true }: Words): Model<WordsState> {
  function write(state: WordsState, place: number): Step<WordsState>[] {
    const { texts, entries, waits, holder } = state;
    const { isOld } = writers[place];
    const { left, doing } = state.writers[place];
    const go = (name: string, next: Write | null, change: Partial<WordsState> = {}) => {
      const writer = { left: next ? left : left - 1, doing: next };
      const all = state.writers.map((one, i) => (i === place ? writer : one));
      const who = isOld ? '5.1.0' : 'this version';
      return { name: `${who} ${name}`, to: { ...state, ...change, writers: all } };
    };
    const freed = holder === place ? null : holder;
    const others = state.writers.flatMap(({ doing: other }, i) =>
      other && i !== place ? [other] : [],
    );
    const rowIsHeldBy = (id: number): Write | undefined =>
      others.find((other) => other.did !== 'lock' && other.id === id);

    if (!doing) {
      if (left === 0 || (!isOld && holder !== null)) return [];
      return texts.flatMap((held, id) =>
        ([held === 'heron' ? 'crane' : 'heron', null] as const).flatMap((text) => {
          if (text === held || (isOld && rowIsHeldBy(id))) return [];
          const name = `${text ? 'writes' : 'deletes'} text ${id + 1}`;
          const begun = { id, text, removes: [], adds: [], ends: [] };
          return isOld
            ? [go(name, { ...begun, did: 'row' })]
            : [go(`locks the head and ${name}`, { ...begun, did: 'lock' }, { holder: place })];
        }),
      );
    }

    const { id, text, did, removes, adds, ends } = doing;
    if (did === 'lock') {
      const other = rowIsHeldBy(id);
      if (!other) return [go('changes the row', { ...doing, did: 'row' })];
      // Who holds the row waits for the head. Postgres then ends one of the two.
      return other.did === 'row' ? [go('is ended', null, { holder: freed })] : [];
    }
    if (did === 'row') {
      const isNew = texts[id] === null;
      if (locks && !isNew && freed !== null) return [];
      const noted: Write = {
        ...{ ...doing, did: 'trigger' },
        removes: entries.filter((one) => one.id === id),
        ends: waits.filter((one) => one === id),
      };
      return [go('runs the trigger', noted, locks && !isNew ? { holder: place } : {})];
    }
    if (did === 'trigger' && !isOld) {
      const known = waits.filter((one) => one !== id);
      const waiting = known.map((one) => ({ id: one, text: texts[one]! }));
      if (text) waiting.push({ id, text });
      const indexed = { adds: waiting, ends: [...ends, ...waiting.map((one) => one.id)] };
      return [go('indexes what waits', { ...doing, ...indexed, did: 'index' })];
    }
    const isGone = (one: Entry): boolean =>
      removes.some((gone) => gone.id === one.id && gone.text === one.text);
    const news = isOld && text ? [id] : [];
    return [
      go('commits', null, {
        texts: texts.map((held, i) => (i === id ? text : held)),
        entries: [...entries.filter((one) => !isGone(one)), ...adds].sort(byId),
        waits: [...waits.filter((one) => !ends.includes(one)), ...news].sort((a, b) => a - b),
        holder: freed,
      }),
    ];
  }

  return {
    starts: [
      {
        // One is indexed, one waits, and one is still to come.
        texts: ['heron', 'heron', null],
        entries: [{ id: 0, text: 'heron' }],
        waits: [1],
        holder: null,
        writers: writers.map(() => ({ left: calls, doing: null })),
      },
    ],
    steps: (state) => state.writers.flatMap((_, place) => write(state, place)),
    wrong({ texts, entries, waits }) {
      const extra = entries.find(
        ({ id, text }, i) => texts[id] !== text || entries[i - 1]?.id === id,
      );
      if (extra) return `the index has text ${extra.id + 1} as it is not`;
      const lost = texts.findIndex(
        (text, id) => text && !waits.includes(id) && !entries.some((one) => one.id === id),
      );
      return lost < 0 ? null : `text ${lost + 1} is not in the index, and does not wait`;
    },
    isEnd: ({ writers: all }) => all.every(({ left }) => left === 0),
  };
}
