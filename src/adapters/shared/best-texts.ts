import { countWords, rarityOf, scoreOfWord, wordsThatCount, type Corpus } from './bm25.js';
import { tokenizeSearch } from './words.js';

/** A word of the question, as far as the texts have it. */
export interface Term {
  word: string;
  /** How many texts have it. */
  holders: number;
  /** How often one text has it at most, and how many words the shortest text with it has. */
  most: number;
  shortest: number;
}

export interface TextHit {
  id: number;
  rank: number;
}

/** The texts that have a word at least so many times. */
export type Has<T> = [term: T, times: number];

export interface TextIndex<T> {
  /** Whether a text has all of the first and none of the others. */
  occurs(all: Has<T>[], none: Has<T>[]): boolean;
  /** Such texts, the shortest first, then the oldest. One that is not wanted comes without its text. */
  find(
    all: Has<T>[],
    none: Has<T>[],
  ): Iterable<{ id: number; length: number; text: string | null }>;
}

/** The index tells a word that a text has once from one it has twice, and so on up to here. */
export const COUNTED = 4;
/** No text counts as longer than this. */
export const LONGEST = 8191;
/**
 * So many looks at which words occur together, before the texts of each word are read in turn, and
 * no more than one for so many of those texts: where they are few, reading them is soon done.
 */
const MOST_LOOKS = 400;
const TEXTS_PER_LOOK = 150;

/** Keeps the best of the texts that it meets: the highest score, then the lowest id. */
export function rankTexts<T extends Term>(
  query: string,
  found: T[],
  corpus: Corpus,
  limit: number,
) {
  const known = new Map(found.map((term) => [term.word, term]));
  const holders = new Map(found.map((term) => [term.word, term.holders]));
  const asked = wordsThatCount(tokenizeSearch(query), holders).map((word) => {
    const term = known.get(word)!;
    return { word, term, rarity: rarityOf(term.holders, corpus) };
  });
  const terms = [...new Set(asked.map(({ term }) => term))].sort((a, b) => a.holders - b.holders);
  const best: TextHit[] = [];
  const met = new Set<number>();

  const isBetter = (rank: number, id = 0): boolean => {
    const last = best[limit - 1];
    return !last || rank > last.rank || (rank === last.rank && id < last.id);
  };

  function meet(id: number, text: string): void {
    if (met.has(id)) return;
    met.add(id);
    const words = tokenizeSearch(text);
    const counts = countWords(words.filter((word) => known.has(word)));
    let rank = 0;
    for (const { word, rarity } of asked) {
      const count = counts.get(word);
      if (count) rank += scoreOfWord(rarity, count, words.length, corpus);
    }
    if (rank === 0 || !isBetter(rank, id)) return;
    const after = best.findIndex((hit) => rank > hit.rank || (rank === hit.rank && id < hit.id));
    best.splice(after < 0 ? best.length : after, 0, { id, rank });
    best.length = Math.min(best.length, limit);
  }

  /** The most that a text of that length or longer scores which has the words so many times. */
  function boundOf(times: ReadonlyMap<T, number>, length = 0): number {
    let bound = 0;
    for (const { term, rarity } of asked) {
      const count = times.get(term);
      if (!count) continue;
      const shortest = Math.max(length, Math.min(term.shortest, LONGEST));
      bound += scoreOfWord(rarity, count, shortest, corpus);
    }
    return bound;
  }

  /** Meets the texts in the index that can be among the best, and few others, or only the likeliest. */
  function readIndex(index: TextIndex<T>, mostReads = Infinity): void {
    let reads = 0;
    // A word that half of the texts have tells next to nothing. It adds to what the others find.
    const isCommon = ({ holders: count }: Term): boolean => count * 2 >= corpus.texts;
    const telling = terms.filter((term) => !isCommon(term));
    /** How often a text may have each word: at first as often as any has it. */
    const times = new Map(terms.map((term) => [term, term.most]));

    /** Of texts that have no word more often than `times` says, while one could be better. */
    function read(all: Has<T>[], none: Has<T>[]): void {
      const shortest = Math.max(...[...times.keys()].map((term) => term.shortest));
      let last = -1;
      let bound = Infinity;
      for (const { id, length, text } of index.find(all, none)) {
        if ((reads += 1) > mostReads) break;
        if (length !== last) bound = boundOf(times, (last = length));
        if (isBetter(bound, id)) {
          if (text !== null) meet(id, text);
        } else if (shortest <= length) {
          // Behind this one come longer texts, and younger ones of the same length.
          break;
        }
      }
    }

    const held = telling.reduce((sum, term) => sum + term.holders, 0);
    // Looks only save reads, and with a limit there are not that many. Looks that end before every way
    // in which the words occur together was tried find too little.
    const affordable = mostReads < Infinity ? 0 : Math.min(MOST_LOOKS, held / TEXTS_PER_LOOK);
    const mostLooks = 2 ** telling.length <= affordable ? affordable : 0;
    let looks = 0;
    /** Goes through the ways in which the telling words occur together, the fullest first. */
    function visit(next: number, all: Has<T>[], none: Has<T>[]): void {
      if (looks >= mostLooks || !isBetter(boundOf(times))) return;
      const term = telling[next];
      if (!term) {
        if (all.length > 0) read(all, none);
        return;
      }
      let above = none;
      for (let count = Math.min(term.most, COUNTED); count > 0; count -= 1) {
        looks += 1;
        times.set(term, count === COUNTED ? term.most : count);
        if (index.occurs([...all, [term, count]], above)) {
          visit(next + 1, [...all, [term, count]], above);
        }
        above = [...none, [term, count]];
      }
      times.set(term, 0);
      visit(next + 1, all, above);
      times.set(term, term.most);
    }
    visit(0, [], []);

    const passed: Has<T>[] = [];
    for (const term of terms) {
      const isRead = looks < mostLooks && !isCommon(term);
      if (!isRead && reads < mostReads && isBetter(boundOf(times))) read([[term, 1]], passed);
      if (!isRead) passed.push([term, 1]);
      times.delete(term);
    }
  }

  return { best, meet, readIndex };
}
