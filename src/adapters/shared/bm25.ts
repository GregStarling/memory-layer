import { tokenizeSearch } from './words.js';

export const K1 = 1.2;
export const B = 0.75;

/** The texts that a question is asked of: how many there are, and their words all together. */
export interface Corpus {
  texts: number;
  words: number;
}

/** The rarity of every word that half of the texts have or more. */
export const COMMONPLACE = 1e-6;

/** What it says to find a word that so many of the texts have. */
export const rarityOf = (holders: number, { texts }: Corpus): number =>
  Math.max(0, Math.log((texts - holders + 0.5) / (holders + 0.5))) || COMMONPLACE;

/** What a word adds to the score of a text that has it `count` times, as in `bm25()` of SQLite. */
export function scoreOfWord(
  rarity: number,
  count: number,
  length: number,
  { texts, words }: Corpus,
): number {
  const average = words / texts;
  return rarity * ((count * (K1 + 1)) / (count + K1 * (1 - B + (B * length) / average)));
}

/** Beyond these, the words of a question say little. */
export const MOST_WORDS = 256;

/**
 * The words of a question that count, those that some text has: one that is asked twice counts
 * twice. Of a very long question, the rarest ones count, each once.
 */
export function wordsThatCount(asked: string[], holders: ReadonlyMap<string, number>): string[] {
  const known = asked.filter((word) => holders.has(word));
  if (known.length <= MOST_WORDS) return known;
  const words = [...new Set(known)];
  const rarest = [...words].sort((a, b) => holders.get(a)! - holders.get(b)! || (a < b ? -1 : 1));
  const counted = new Set(rarest.slice(0, MOST_WORDS));
  return words.filter((word) => counted.has(word));
}

export function countWords(words: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}

/** The score of every text, read one by one. */
export function scoreTexts(query: string, texts: string[]): number[] {
  const asked = tokenizeSearch(query);
  const wanted = new Set(asked);
  const corpus = { texts: texts.length, words: 0 };
  const read = texts.map((text) => {
    const words = tokenizeSearch(text);
    corpus.words += words.length;
    return { length: words.length, counts: countWords(words.filter((word) => wanted.has(word))) };
  });
  const holders = countWords(read.flatMap(({ counts }) => [...counts.keys()]));
  const counted = wordsThatCount(asked, holders);
  return read.map(({ length, counts }) => {
    let score = 0;
    for (const word of counts.size > 0 ? counted : []) {
      const count = counts.get(word);
      if (count) score += scoreOfWord(rarityOf(holders.get(word)!, corpus), count, length, corpus);
    }
    return score;
  });
}
