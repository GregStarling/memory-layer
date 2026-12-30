import type Database from 'better-sqlite3';

import {
  normalizeScope,
  type MemoryScope,
  type NormalizedMemoryScope,
  type ScopeLevel,
} from '../../contracts/identity.js';
import type { LinkedFacts, LinkRequest } from '../../contracts/ranking.js';
import { relevantWords } from '../../core/retrieval.js';
import type { SearchOptions } from '../../contracts/types.js';
import {
  COUNTED,
  LONGEST,
  rankTexts,
  type Has,
  type Term as SharedTerm,
  type TextHit,
} from '../shared/best-texts.js';
import { countWords, MOST_WORDS, scoreTexts, type Corpus } from '../shared/bm25.js';
import { normalizeBm25Rank } from '../shared/search.js';
import { visibleAt, within, type Condition } from '../shared/conditions.js';
import { KINDS, shelvesFor, shelvesOf, type WordKind } from '../shared/shelves.js';
import { containing, formsIn, tokenizeSearch } from '../shared/words.js';
import { SCOPE, STANDING } from './schema.js';

/** Which of the rows may be found. If few are, `index` finds them, and they are read without the words. */
export interface Wanted extends Condition {
  index?: string;
}

/** What a text is asked for. With `groups` it must have a word of each of them. */
interface Asked {
  query: string;
  groups?: string[][];
}

/** From so many wanted rows on, the index of the words finds some of them soon. */
const FEW = 1_000;
/**
 * The place of a text in the index is its length in words, and behind that its id. So the index
 * gives the shortest texts first, which score highest.
 */
const IDS = 2 ** 40;
/** With each word more it takes three times as long to look for links, and soon longer than to read on. */
const MOST_LINKING = 6;
/** For each fact that is asked for, so many may be passed that are not. */
const PASSED_PER_FACT = 16;

/** Has a word of every group, or null if no text does. */
function matchEvery(groups: string[][], terms: Term[]): string | null {
  const known = new Map(terms.map((term) => [term.word, term]));
  const matches = groups.map((group) =>
    group
      .map((form) => tokenizeSearch(form).map((word) => known.get(word)))
      .filter((words): words is Term[] => words.length > 0 && !words.includes(undefined))
      .map((words) => `(${words.map((term) => matchOf([term, 1])).join(' AND ')})`),
  );
  if (matches.some((forms) => forms.length === 0)) return null;
  return matches.map((forms) => `(${forms.join(' OR ')})`).join(' AND ');
}

interface Shelf extends Corpus {
  shelf: number;
}

interface Term extends SharedTerm {
  /** The shelves that have it, with commas between them. */
  shelves: string;
}

/**
 * The entry of a word for the texts of a shelf that have it at least so many times. With 0 it is
 * the word as it links a fact, in a row of its own: there a fact is as long as it has such words.
 */
const entryOf = (shelf: number | string, times: number, word: string): string =>
  `${shelf}_${times}_${word}`;

/** In brackets, because in a match AND binds tighter than the OR between the shelves. */
function matchOf([{ shelves, word }, times]: Has<Pick<Term, 'shelves' | 'word'>>): string {
  const entries = shelves.split(',').map((shelf) => `"${entryOf(shelf, times, word)}"`);
  return `(${entries.join(' OR ')})`;
}

/** Matches what has so many of the words at least. */
function matchSome(count: number, words: string[]): string {
  if (count === 1) return `(${words.join(' OR ')})`;
  if (count === words.length) return `(${words.join(' AND ')})`;
  const [first, ...others] = words;
  return `(${first} AND ${matchSome(count - 1, others)} OR ${matchSome(count, others)})`;
}

const matchFor = (all: Has<Term>[], none: Has<Term>[]): string =>
  all.map(matchOf).join(' AND ') +
  (none.length > 0 ? ` NOT (${none.map(matchOf).join(' OR ')})` : '');

/**
 * Word search over the texts that a scope may see, ranked by those texts alone. An entry of the
 * index is a word with the number of a shelf, so a search neither counts nor passes the texts of
 * anybody else. A text that others may see is on a shelf for each circle of readers too, so a
 * search asks four shelves at most, however many scopes it spans.
 *
 * The index follows the ids: `through` is the last one in it. Rows that some other program wrote
 * are above it, and a change of an indexed row sets it back to the start (`word_index` in the
 * schema). A search while rows are missing reads the texts themselves, with the same result.
 */
export function createWordIndex(db: Database.Database) {
  const isComplete = (kind: WordKind): boolean =>
    db
      .prepare(
        `SELECT through >= COALESCE((SELECT MAX(id) FROM ${KINDS[kind].table}), 0)
         FROM word_index WHERE kind = ?`,
      )
      .pluck()
      .get(kind) === 1;

  const hasLinks = db.prepare("SELECT 1 FROM word_index WHERE kind = 'link'");

  /** Every write asks this first, so it is one statement for all kinds. */
  const behind = db
    .prepare(
      `SELECT ${Object.entries(KINDS)
        .map(
          ([kind, { table }]) =>
            `(SELECT through FROM word_index WHERE kind = '${kind}') < COALESCE((SELECT MAX(id) FROM ${table}), 0)`,
        )
        .join(' OR ')}`,
    )
    .pluck();

  function clear(kind: WordKind): void {
    db.prepare(
      'DELETE FROM word_count WHERE shelf IN (SELECT shelf FROM word_shelf WHERE kind = ?)',
    ).run(kind);
    db.prepare('DELETE FROM word_shelf WHERE kind = ?').run(kind);
    db.prepare(`INSERT INTO ${kind}_words (${kind}_words) VALUES ('delete-all')`).run();
  }

  function addNext(kind: WordKind, limit: number): boolean {
    const { table, text, visibility } = KINDS[kind];
    const through = db
      .prepare('SELECT through FROM word_index WHERE kind = ?')
      .pluck()
      .get(kind) as number;
    if (through < 0) clear(kind);
    const rows = db
      .prepare(
        `SELECT id, ${SCOPE}, ${visibility} AS visibility, ${text} AS text FROM ${table}
         WHERE id > ? ORDER BY id LIMIT ?`,
      )
      .all(Math.max(through, 0), limit) as Array<
      NormalizedMemoryScope & { id: number; visibility: string; text: string }
    >;
    if (rows.length === 0) return false;

    const shelves = new Map<string, Shelf & { counts: Map<string, SharedTerm> }>();
    function shelfNamed(name: string) {
      let shelf = shelves.get(name);
      if (!shelf) {
        const id = db
          .prepare(
            `INSERT INTO word_shelf (kind, name) VALUES (?, ?)
             ON CONFLICT DO UPDATE SET kind = kind RETURNING shelf`,
          )
          .pluck()
          .get(kind, name) as number;
        shelves.set(name, (shelf = { shelf: id, texts: 0, words: 0, counts: new Map() }));
      }
      return shelf;
    }

    const entries = new Map<number, string[]>();
    const write = (length: number, id: number, words: string[]): void => {
      const place = Math.min(length, LONGEST) * IDS + id;
      const prior = entries.get(place);
      if (prior) for (const word of words) prior.push(word);
      else if (words.length) entries.set(place, words);
    };
    for (const row of rows) {
      const words = tokenizeSearch(row.text);
      const counts = countWords(words);
      const linking = kind === 'fact' ? [...relevantWords([row.text])] : [];
      // As "caf" of "café": a search does not know it, but `linked` has to.
      for (const word of linking) if (!counts.has(word)) counts.set(`_${word}`, 1);
      for (const name of shelvesOf(row.visibility, row)) {
        const shelf = shelfNamed(name);
        shelf.texts += 1;
        shelf.words += words.length;
        const written: string[] = [];
        for (const [word, count] of counts) {
          const known = shelf.counts.get(word);
          shelf.counts.set(word, {
            word,
            holders: (known?.holders ?? 0) + 1,
            most: Math.max(known?.most ?? 0, count),
            shortest: Math.min(known?.shortest ?? Infinity, words.length),
          });
          for (let times = 1; times <= Math.min(count, COUNTED); times += 1) {
            written.push(entryOf(shelf.shelf, times, word));
          }
        }
        write(words.length, row.id, written);
        write(
          linking.length,
          row.id,
          linking.map((word) => entryOf(shelf.shelf, 0, word)),
        );
      }
    }

    // In the order of the index, or it would begin a new segment at every step back.
    const insert = db.prepare(`INSERT INTO ${kind}_words (rowid, words) VALUES (?, ?)`);
    for (const [place, words] of [...entries].sort(([a], [b]) => a - b)) {
      insert.run(place, words.join(' '));
    }
    const count = db.prepare(
      `INSERT INTO word_count (shelf, word, holders, most, shortest) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET holders = holders + excluded.holders,
         most = MAX(most, excluded.most), shortest = MIN(shortest, excluded.shortest)`,
    );
    for (const { shelf, texts, words, counts } of shelves.values()) {
      for (const { word, holders, most, shortest } of counts.values()) {
        count.run(shelf, word, holders, most, shortest);
      }
      db.prepare('UPDATE word_shelf SET texts = texts + ?, words = words + ? WHERE shelf = ?').run(
        texts,
        words,
        shelf,
      );
    }
    db.prepare('UPDATE word_index SET through = ? WHERE kind = ?').run(rows.at(-1)!.id, kind);
    return rows.length === limit;
  }

  function readTexts(
    kind: WordKind,
    { query, groups }: Asked,
    among: Condition,
    wanted: Wanted,
  ): TextHit[] {
    const { table, text } = KINDS[kind];
    const rows = db
      .prepare(
        `SELECT id, ${text} AS text, (${wanted.clause}) AS isWanted FROM ${table} WHERE ${among.clause}`,
      )
      .all(...wanted.params, ...among.params) as Array<{
      id: number;
      text: string;
      isWanted: number;
    }>;
    const scores = scoreTexts(
      query,
      rows.map((row) => row.text),
    );
    const isMeant = groups ? containing(groups) : () => true;
    return rows
      .map(({ id, isWanted, text: content }, i) => ({
        id,
        rank: isWanted && isMeant({ content }) ? scores[i] : 0,
      }))
      .filter(({ rank }) => rank > 0);
  }

  const shelvesNamed = (kind: WordKind, names: string[]): Shelf[] =>
    db
      .prepare(
        `SELECT shelf, texts, words FROM word_shelf
         WHERE kind = ? AND name IN (SELECT value FROM json_each(?))`,
      )
      .all(kind, JSON.stringify(names)) as Shelf[];

  const termsOn = (shelves: Shelf[], words: string[]): Term[] =>
    db
      .prepare(
        `SELECT word, SUM(holders) AS holders, MAX(most) AS most, MIN(shortest) AS shortest,
                group_concat(shelf) AS shelves
         FROM word_count
         WHERE shelf IN (SELECT value FROM json_each(?)) AND word IN (SELECT value FROM json_each(?))
         GROUP BY word`,
      )
      .all(
        JSON.stringify(shelves.map(({ shelf }) => shelf)),
        JSON.stringify([...new Set(words)]),
      ) as Term[];

  function readIndex(
    kind: WordKind,
    { query, groups }: Asked,
    limit: number,
    names: string[],
    among: Condition,
    wanted: Wanted,
    mostReads?: number,
  ): TextHit[] {
    const { table, text } = KINDS[kind];
    const index = `${kind}_words`;
    const shelves = shelvesNamed(kind, names);
    const corpus = { texts: 0, words: 0 };
    for (const shelf of shelves) {
      corpus.texts += shelf.texts;
      corpus.words += shelf.words;
    }
    const terms = termsOn(shelves, tokenizeSearch(query));
    const texts = rankTexts(query, terms, corpus, limit);
    const every = groups && matchEvery(groups, terms);
    if (every === null) return [];
    const match = (all: Has<Term>[], none: Has<Term>[]): string =>
      `${every ? `${every} AND ` : ''}${matchFor(all, none)}`;

    if (wanted.index && !groups) {
      const rows = db
        .prepare(
          `SELECT id, ${text} AS text FROM ${table} ${wanted.index}
           WHERE ${among.clause} AND ${wanted.clause} LIMIT ${FEW}`,
        )
        .all(...among.params, ...wanted.params) as Array<{ id: number; text: string }>;
      for (const row of rows) texts.meet(row.id, row.text);
      if (rows.length < FEW) return texts.best;
    }

    const occurs = db.prepare(`SELECT 1 FROM ${index} WHERE ${index} MATCH ? LIMIT 1`).pluck();
    const find = db.prepare(
      `SELECT ${index}.rowid % ${IDS} AS id, ${index}.rowid / ${IDS} AS length,
              CASE WHEN ${wanted.clause} THEN ${text} END AS text
       FROM ${index} CROSS JOIN ${table} ON ${table}.id = ${index}.rowid % ${IDS}
       WHERE ${index} MATCH ? ORDER BY ${index}.rowid`,
    ) as Database.Statement<unknown[], { id: number; length: number; text: string | null }>;
    const looks = {
      occurs: (all: Has<Term>[], none: Has<Term>[]) => occurs.get(match(all, none)) !== undefined,
      find: (all: Has<Term>[], none: Has<Term>[]) =>
        find.iterate(...wanted.params, match(all, none)),
    };
    texts.readIndex(looks, mostReads);
    return texts.best;
  }

  /**
   * The more of the words a fact has and the shorter it is, the more it is linked. So the shortest
   * facts with one of the words are read, then those with two, and so on until few have so many.
   */
  function linked(
    { words, without, limit }: LinkRequest,
    scope: NormalizedMemoryScope,
    level?: ScopeLevel,
  ): LinkedFacts {
    if (!isComplete('fact') || !hasLinks.get()) return { ids: [], most: 1 };
    const terms = termsOn(
      shelvesNamed('fact', shelvesFor(scope, level)),
      words.flatMap((word) => [word, `_${word}`]),
    );
    if (terms.length > MOST_LINKING || 2 * 3 ** terms.length > limit) return { ids: [], most: 1 };
    const asked = terms.map(({ word, shelves }) =>
      matchOf([{ word: word.replace('_', ''), shelves }, 0]),
    );
    const read = db.prepare(
      `SELECT id, place / ${IDS} AS length, nr
       FROM (SELECT place, row_number() OVER () AS nr
             FROM (SELECT rowid AS place FROM fact_words
                   WHERE fact_words MATCH ? AND rowid < CAST(? AS INTEGER)
                   ORDER BY rowid LIMIT ?))
       CROSS JOIN knowledge_memory ON id = place % ${IDS}
       WHERE nr = ? OR (${STANDING}
         AND (slot_key IS NULL OR slot_key NOT IN (SELECT value FROM json_each(?))))
       LIMIT ?`,
    );
    const passed = limit * PASSED_PER_FACT;
    const links = new Map<number, number>();
    /** No fact that was not reached is linked more. */
    let most = 0;
    let isFull = true;
    for (let count = 1; isFull && count <= asked.length; count += 1) {
      const longest = Math.min(LONGEST, Math.floor(asked.length / most));
      const facts = read.all(
        matchSome(count, asked),
        (longest + 1) * IDS,
        passed,
        passed,
        JSON.stringify(without),
        limit + 1,
      ) as Array<{ id: number; length: number; nr: number }>;
      const last = facts.at(-1);
      isFull = facts.length > limit || last?.nr === passed;
      if (last && isFull) most = Math.max(most, count / last.length);
      for (const { id, length } of facts) links.set(id, (isFull ? count : asked.length) / length);
    }
    const ids = [...links.keys()].filter((id) => links.get(id)! > most);
    return { ids, most: Math.min(1, most) };
  }

  return {
    linked,
    /** Whether rows are missing that somebody else wrote or changed. */
    isBehind: (): boolean => behind.get() === 1,

    /** Adds the next rows of each kind to the index. Tells whether there may be more. */
    catchUp(limit: number): boolean {
      const facts = addNext('fact', limit);
      return addNext('turn', limit) || facts;
    },

    /** The ids of all texts of a tenant, whoever may see them, that have a word of every group. */
    everywhere(kind: WordKind, groups: string[][], tenant: string): number[] {
      if (!isComplete(kind)) {
        const { table, text } = KINDS[kind];
        const rows = db
          .prepare(`SELECT id, ${text} AS content FROM ${table} WHERE tenant_id = ?`)
          .iterate(tenant) as IterableIterator<{ id: number; content: string }>;
        const holds = containing(groups);
        const ids: number[] = [];
        for (const row of rows) if (holds(row)) ids.push(row.id);
        return ids;
      }
      // The shelves of single scopes: each text is on one of them.
      const shelves = db
        .prepare(
          `SELECT shelf, texts, words FROM word_shelf
           WHERE kind = ? AND name ->> 1 = ? AND name ->> 5 IS NOT NULL`,
        )
        .all(kind, tenant) as Shelf[];
      const every = matchEvery(groups, termsOn(shelves, groups.flat().flatMap(tokenizeSearch)));
      if (every === null) return [];
      const index = `${kind}_words`;
      return db
        .prepare(`SELECT rowid % ${IDS} FROM ${index} WHERE ${index} MATCH ?`)
        .pluck()
        .all(every) as number[];
    },

    /**
     * The texts that have a word of the query, or in one of its forms every word, best first, then
     * the oldest: among all those of the scope or, given a level, among all that it may see there.
     */
    search(
      kind: WordKind,
      query: string,
      limit: number,
      wanted: Wanted,
      scope: MemoryScope,
      level?: ScopeLevel,
      { everyWord, mostReads }: Pick<SearchOptions, 'everyWord' | 'mostReads'> = {},
    ): { hits: TextHit[]; wordsLeftOut: number } {
      const groups = everyWord ? formsIn(query) : undefined;
      if (groups?.length === 0) return { hits: [], wordsLeftOut: 0 };
      const asked = { query: groups ? groups.flat().join(' ') : query, groups };
      const among = level ? visibleAt(scope, level) : within(scope);
      const names = shelvesFor(normalizeScope(scope), level);
      // Of one moment, though another process may write between two statements.
      const hits = db.transaction(() =>
        isComplete(kind)
          ? readIndex(kind, asked, limit, names, among, wanted, mostReads)
          : readTexts(kind, asked, among, wanted)
              .sort((a, b) => b.rank - a.rank || a.id - b.id)
              .slice(0, limit),
      )();
      return {
        hits: hits.map(({ id, rank }) => ({ id, rank: normalizeBm25Rank(-rank) })),
        wordsLeftOut: Math.max(0, new Set(tokenizeSearch(query)).size - MOST_WORDS),
      };
    },
  };
}

export type WordIndex = ReturnType<typeof createWordIndex>;
