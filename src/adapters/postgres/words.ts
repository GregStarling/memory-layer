import { createHash } from 'node:crypto';

import { normalizeScope } from '../../contracts/identity.js';
import type {
  MemoryScope,
  NormalizedMemoryScope,
  ScopeLevel,
} from '../../contracts/identity.js';
import type { TurnWordQuery } from '../../contracts/types.js';
import {
  B,
  COMMONPLACE,
  countWords,
  K1,
  MOST_WORDS,
  rarityOf,
  scoreOfWord,
  scoreTexts,
  wordsThatCount,
} from '../shared/bm25.js';
import { normalizeBm25Rank } from '../shared/search.js';
import { COLUMNS, KINDS, shelvesFor, shelvesOf } from '../shared/shelves.js';
import type { WordKind } from '../shared/shelves.js';
import { containing, formsIn, tokenizeSearch } from '../shared/words.js';
import type { Condition } from '../shared/conditions.js';
import type { PgClient } from './pool.js';

type Row = Record<string, unknown>;

/** Adds a condition to a query that has these parameters already. */
export type Clause = (params: unknown[]) => string;

/** A word as far as the texts have it: how many do, the most that one does, and the shortest. */
interface Term {
  word: string;
  holders: number;
  times: number;
  most: number;
  shortest: number;
}

/** What texts are looked for: such with any of the words or, with groups, with a word of each. */
interface Wish {
  words: string[];
  groups?: string[][];
  limit: number;
}

/** Where the texts of a scope are read. */
interface Source {
  /** The best of those that have what is asked for. Comes before the others. */
  find(wish: Wish): Promise<Row[]>;
  /** The newest that have one of the words and are not known yet. */
  findNewest(words: string[], limit: number, known: number[]): Promise<Row[]>;
  /** All words that they have, as rows of `known`. */
  vocabulary(): Promise<Condition>;
}

/** The entries that a first look at the rarest words of a question may read. */
const FIRST_LOOK = 100_000;
/** If fewer texts than this are wanted, and an index has them, these are scored and no others. */
const FEW = 1_000;
/** Finding the entry of a word in a given text takes about as long as reading so many in a row. */
const ENTRIES_PER_PROBE = 10;
/** Reading a turn and its words takes about as long as reading so many entries. */
const ENTRIES_PER_TURN = 20;
const TURNS_AT_ONCE = 500;
/** So many entries are sent in one statement. Postgres takes no parameter without end. */
const ENTRIES_AT_ONCE = 20_000;

/** Every text has this word as often as it has words, so its count is that of all texts and words. */
const ANY_WORD = '';
/** An entry of an index cannot be of any length. */
const keyOf = (word: string): string =>
  word.length > 200 ? createHash('sha256').update(word).digest('hex') : word;

/** `scoreOfWord` in SQL. As doubles, or Postgres would count in decimals. */
const SCORE = `rarity * ((times * ${K1 + 1}::float8) / (times + ${K1}::float8 * (${1 - B}::float8 + (${B}::float8 * length) / average)))`;

/** Each word of a group in the forms that tokens have. */
const tokensOf = (groups: string[][]): string[][][] =>
  groups.map((group) =>
    group.map((word) => [...new Set(tokenizeSearch(word))]).filter(({ length }) => length > 0),
  );

/** The ids of the texts on the shelves `$1` that have all words of a form, some more than once. */
function idsOf(forms: string[][], params: unknown[]): string {
  const holding = (words: string[]): string =>
    `SELECT id FROM word_entry WHERE shelf = ANY ($1) AND word = ANY ($${params.push(words.map(keyOf))})`;
  const single = forms.filter(({ length }) => length === 1).flat();
  return [
    ...(single.length > 0 ? [holding(single)] : []),
    ...forms
      .filter(({ length }) => length > 1)
      .map((words) => `(${holding(words)} GROUP BY id HAVING count(*) = ${words.length})`),
  ].join(' UNION ALL ');
}

/** That a text has all words of one of the forms, by a condition for having one of some words. */
function hasOneOf(forms: string[][], has: (words: string[]) => string): string {
  const single = forms.filter(({ length }) => length === 1).flat();
  const others = forms.filter(({ length }) => length > 1);
  const each = others.map((words) => words.map((word) => has([word])).join(' AND '));
  return `(${[...(single.length > 0 ? [has(single)] : []), ...each].join(' OR ')})`;
}

/**
 * Word search over the texts that a scope may see, ranked by those texts alone, with the results
 * that SQLite gives. `word_entry` has a row for each word of a text on each shelf where the text
 * stands (shared/shelves.ts), and `word_count` what these rows add up to.
 *
 * Behind those come the newest texts that have none of the words but another form of one, as
 * Postgres takes English words apart: 5.1.0 found them, and a host must not lose them.
 *
 * Triggers put the id of every new or changed text into `word_backlog`, whoever wrote it. This
 * version empties that with its own words, since Postgres knows letters only by the locale of the
 * database. While texts of a tenant are waiting, its searches read the texts themselves.
 */
export function createWordIndex(
  query: PgClient['query'],
  isReady: () => Promise<boolean> = async () => true,
) {
  const isBehind = async (kind: WordKind, tenant: string): Promise<boolean> => {
    if (!(await isReady())) return true;
    const { rows } = await query(
      'SELECT 1 FROM word_backlog WHERE tenant_id = $1 AND kind = $2 LIMIT 1',
      [tenant, kind],
    );
    return rows.length > 0;
  };

  /** What the shelves have of the words. */
  async function lookUp(kind: WordKind, names: string[], words: Iterable<string>) {
    const { rows } = await query(
      `WITH shelves AS (SELECT shelf FROM word_shelf WHERE kind = $1 AND name = ANY ($2))
       SELECT ARRAY(TABLE shelves) AS shelves, (SELECT json_agg(term) FROM (
         SELECT word, sum(holders) AS holders, sum(times) AS times,
           max(most) AS most, min(shortest) AS shortest
         FROM word_count WHERE shelf IN (TABLE shelves) AND word = ANY ($3) GROUP BY word
       ) AS term) AS terms`,
      [kind, names, [ANY_WORD, ...new Set([...words].map(keyOf))]],
    );
    const terms = new Map(((rows[0].terms ?? []) as Term[]).map((term) => [term.word, term]));
    return { shelves: rows[0].shelves as number[], terms };
  }

  /**
   * The words of a source that are other forms of the given ones to Postgres. They begin like the
   * stem but for its last letters: "hoping" has the stem "hope", and "flies" has "fli".
   * Appending a lone e to a final a, o or u is not an inflection. Removing accents
   * can produce exactly this collision when two words have no separator.
   */
  async function otherForms(words: string[], { clause, params }: Condition): Promise<string[]> {
    const { rows } = await query(
      `SELECT DISTINCT known.word FROM (
         SELECT word, stem, regexp_replace(stem[1], '(ie|[iyel])$', '') COLLATE "C" AS start
         FROM unnest($${params.length + 1}::text[]) AS asked (word),
           ts_lexize('english_stem', asked.word) AS stem
         WHERE stem[1] ~ '..' OFFSET 0
       ) AS asked JOIN ${clause}
         AND known.word COLLATE "C" >= start AND known.word COLLATE "C" < start || '{'
         AND ts_lexize('english_stem', known.word) = stem
         AND NOT (asked.word ~ '[aou]$' AND known.word = asked.word || 'e')
       WHERE known.word <> ALL ($${params.length + 1})`,
      [...params, [...new Set(words)].slice(0, MOST_WORDS)],
    );
    return rows.map(({ word }) => String(word)).sort();
  }

  /** Every text that the scope may see, read and scored here. */
  async function readTexts(kind: WordKind, among: Condition, wanted: Clause): Promise<Source> {
    const { table, text } = KINDS[kind];
    const params = [...among.params];
    const { rows } = await query(
      `SELECT id, ${text} AS text, (${wanted(params)}) AS wanted FROM ${table} WHERE ${among.clause}`,
      params,
    );
    const texts = rows
      .filter((row) => row.wanted)
      .map((row) => ({ id: Number(row.id), content: String(row.text), score: 0 }));
    async function read(best: Array<{ id: number; score: number }>): Promise<Row[]> {
      const ids = best.map(({ id }) => id);
      const { rows: held } = await query(
        `SELECT * FROM ${table} WHERE id = ANY ($1::bigint[])`,
        [ids],
      );
      const byId = new Map(held.map((row) => [Number(row.id), row]));
      return best.map(({ id, score }) => ({ ...byId.get(id), score }));
    }
    return {
      async find({ words, groups, limit }) {
        // What is not wanted counts all the same.
        const scores = scoreTexts(
          words.join(' '),
          rows.map((row) => String(row.text)),
        ).filter((_, i) => rows[i].wanted);
        const isMeant = groups ? containing(groups) : () => true;
        const found = texts
          .map((item, i) => ({ ...item, score: scores[i] }))
          .filter((item) => item.score > 0 && isMeant(item));
        return read(found.sort((a, b) => b.score - a.score || a.id - b.id).slice(0, limit));
      },
      async findNewest(words, limit, known) {
        const found = texts.filter(({ id }) => !known.includes(id)).filter(containing([words]));
        return read(found.sort((a, b) => b.id - a.id).slice(0, limit));
      },
      vocabulary: async () => ({
        clause: 'unnest($1::text[]) AS known (word) ON TRUE',
        params: [[...new Set(rows.flatMap((row) => tokenizeSearch(String(row.text))))]],
      }),
    };
  }

  function readIndex(
    kind: WordKind,
    names: string[],
    wanted: Clause,
    few: number[] | null,
  ): Source {
    const { table } = KINDS[kind];
    let shelves: number[] = [];

    async function find({ words, groups, limit }: Wish): Promise<Row[]> {
      const { terms, ...seen } = await lookUp(kind, names, words);
      ({ shelves } = seen);
      const any = terms.get(ANY_WORD);
      const holders = new Map(
        words.flatMap((word) => {
          const term = terms.get(keyOf(word));
          return term ? [[word, term.holders]] : [];
        }),
      );
      if (!any || holders.size === 0) return [];
      const corpus = { texts: any.holders, words: any.times };
      const asked = wordsThatCount(words, holders).map((word) => {
        const term = terms.get(keyOf(word))!;
        const rarity = rarityOf(term.holders, corpus);
        return {
          ...term,
          rarity,
          bound: scoreOfWord(rarity, term.most, term.shortest, corpus),
        };
      });
      const rarest = [...new Map(asked.map((term) => [term.word, term])).values()].sort(
        (a, b) => a.holders - b.holders,
      );

      /** Runs a query over the texts, whose `ranked` has their ids and scores. */
      async function ask(ranked: (params: unknown[]) => string, others: string): Promise<Row[]> {
        const params: unknown[] = [
          shelves,
          asked.map(({ word }) => word),
          asked.map(({ rarity }) => rarity),
          corpus.words / corpus.texts,
        ];
        const { rows } = await query(
          `WITH asked AS (
             SELECT * FROM unnest($2::text[], $3::float8[])
               WITH ORDINALITY AS asked (word, rarity, place)
             CROSS JOIN (SELECT $4::float8 AS average) AS corpus
           ), ${ranked(params)}, best AS (
             SELECT held.*, score FROM (SELECT * FROM ranked ORDER BY score DESC, id) AS ranked
             CROSS JOIN LATERAL (
               SELECT * FROM ${table} WHERE ${table}.id = ranked.id AND ${wanted(params)} OFFSET 0
             ) AS held ORDER BY score DESC, ranked.id LIMIT $${params.push(limit)}
           )
           SELECT best.*, others FROM (SELECT ${others} AS others) AS cut LEFT JOIN best ON TRUE
           ORDER BY score DESC, id`,
          params,
        );
        return rows;
      }
      const found = (rows: Row[]): Row[] => rows.filter(({ id }) => id !== null);
      /** Scores the texts of `likely`, by looking up each word in each. */
      const PROBED = `ranked AS (
        SELECT id, sum(${SCORE} ORDER BY place) AS score FROM likely CROSS JOIN asked
        CROSS JOIN LATERAL (
          SELECT times, length FROM word_entry AS entry
          WHERE shelf = ANY ($1) AND entry.word = asked.word AND entry.id = likely.id OFFSET 0
        ) AS entry GROUP BY id
      )`;

      if (few && !groups) {
        const likely = (params: unknown[]): string =>
          `likely AS (SELECT unnest($${params.push(few)}::bigint[]) AS id), ${PROBED}`;
        return found(await ask(likely, '0'));
      }

      const entries = rarest.reduce((sum, term) => sum + term.holders, 0);
      const holdersOf = (tokens: string[]): number =>
        Math.min(...tokens.map((word) => terms.get(keyOf(word))?.holders ?? 0));
      const forms = tokensOf(groups ?? [])
        .map((group) => group.filter((tokens) => holdersOf(tokens) > 0))
        .map((group) => ({
          group,
          size: group.reduce((sum, tokens) => sum + holdersOf(tokens), 0),
        }))
        .sort((a, b) => a.size - b.size);
      if (forms.some(({ size }) => size === 0)) return [];

      if (
        groups &&
        forms[0].size * (asked.length + forms.length) * ENTRIES_PER_PROBE < entries
      ) {
        return found(
          await ask((params) => {
            const has = (some: string[]): string =>
              `EXISTS (SELECT 1 FROM word_entry AS entry WHERE shelf = ANY ($1)
                 AND word = ANY ($${params.push(some.map(keyOf))}) AND entry.id = held.id OFFSET 0)`;
            return `likely AS MATERIALIZED (
              SELECT DISTINCT id FROM (${idsOf(forms[0].group, params)}) AS held
              WHERE ${['TRUE', ...forms.slice(1).map(({ group }) => hasOneOf(group, has))].join(' AND ')}
            ), ${PROBED}`;
          }, '0'),
        );
      }

      // Commonplace words decide next to nothing.
      const looked = new Set<string>();
      let read = 0;
      for (const { word, holders: count, rarity } of rarest) {
        if (rarity <= COMMONPLACE || (looked.size > 0 && read + count > FIRST_LOOK)) break;
        looked.add(word);
        read += count;
      }
      let areEnough = false;
      if (!groups && looked.size > 0 && looked.size < rarest.length) {
        const size = 10 * limit;
        const rows = await ask(
          (params) => `likely AS MATERIALIZED (
            SELECT id, sum(${SCORE}) AS part FROM word_entry JOIN asked USING (word)
            WHERE shelf = ANY ($1) AND word = ANY ($${params.push([...looked])})
            GROUP BY id ORDER BY part DESC, id LIMIT ${size}
          ), ${PROBED}`,
          `(SELECT CASE WHEN count(*) = ${size} THEN min(part) ELSE 0 END FROM likely)`,
        );
        const unread = asked.reduce(
          (sum, { word, bound }) => (looked.has(word) ? sum : sum + bound),
          0,
        );
        const best = found(rows);
        /** Whether a text that has less is not among them. Sums in another order may differ a little. */
        const isBeaten = (score: number): boolean =>
          best.length === limit && Number(best[limit - 1].score) > score * (1 + 1e-9);
        if (isBeaten(Number(rows[0].others) + unread)) return best;
        areEnough = isBeaten(unread);
      }

      // Each text has a word once, so one word needs no sum. Sums are in the order of the question.
      return found(
        await ask((params) => {
          const only = areEnough
            ? `AND id IN (SELECT id FROM word_entry
                 WHERE shelf = ANY ($1) AND word = ANY ($${params.push([...looked])}))`
            : '';
          // Read by itself, or Postgres takes the lists for a hundred times shorter than they are.
          const entry = `FROM (
            SELECT * FROM word_entry WHERE shelf = ANY ($1) AND word = ANY ($2) ${only} OFFSET 0
          ) AS entry JOIN asked USING (word)`;
          if (asked.length === 1) return `ranked AS (SELECT id, ${SCORE} AS score ${entry})`;
          const has = (some: string[]): string =>
            `bool_or(word = ANY ($${params.push(some.map(keyOf))}))`;
          const each = ['TRUE', ...forms.map(({ group }) => hasOneOf(group, has))].join(' AND ');
          return `ranked AS (
            SELECT id, sum(${SCORE} ORDER BY place) AS score ${entry} GROUP BY id HAVING ${each}
          )`;
        }, '0'),
      );
    }

    return {
      find,
      async findNewest(words, limit, known) {
        const params: unknown[] = [shelves, words, known, limit];
        if (few) {
          const { rows } = await query(
            `SELECT * FROM ${table}
             WHERE id = ANY ($${params.push(few)}::bigint[]) AND id <> ALL ($3::bigint[]) AND EXISTS (
               SELECT 1 FROM word_entry AS entry
               WHERE shelf = ANY ($1::int[]) AND word = ANY ($2::text[]) AND entry.id = ${table}.id
             )
             ORDER BY id DESC LIMIT $4`,
            params,
          );
          return rows;
        }
        const { rows } = await query(
          `SELECT DISTINCT ON (id) held.*
           FROM unnest($1::int[]) AS place (shelf) CROSS JOIN unnest($2::text[]) AS form (word)
           CROSS JOIN LATERAL (
             SELECT held.* FROM word_entry AS entry CROSS JOIN LATERAL (
               SELECT * FROM ${table}
               WHERE ${table}.id = entry.id AND id <> ALL ($3::bigint[]) AND ${wanted(params)} OFFSET 0
             ) AS held WHERE (entry.shelf, entry.word) = (place.shelf, form.word)
             ORDER BY entry.id DESC LIMIT $4
           ) AS held ORDER BY id DESC LIMIT $4`,
          params,
        );
        return rows;
      },
      vocabulary: async () => ({
        clause: 'word_count AS known ON shelf = ANY ($1)',
        params: [shelves],
      }),
    };
  }

  /** The ids of the wanted texts if they are few. In order, or Postgres may take another index. */
  async function listFew(
    kind: WordKind,
    among: Condition,
    wanted: Clause,
  ): Promise<number[] | null> {
    const params = [...among.params];
    const { rows } = await query(
      `SELECT id FROM ${KINDS[kind].table} WHERE ${among.clause} AND ${wanted(params)}
       ORDER BY id DESC LIMIT ${FEW}`,
      params,
    );
    return rows.length < FEW ? rows.map(({ id }) => Number(id)) : null;
  }

  return {
    /**
     * Adds waiting texts of the tenant to the index, the newest first, while the caller holds its
     * head: as many as it has stored and one more, and others up to a number and a size, so that
     * nobody waits long for the texts of somebody else. Tells how many.
     */
    async catchUp(
      tenant: string,
      stored: number,
      more: { texts: number; bytes: number },
    ): Promise<number> {
      const texts = Object.entries(KINDS).map(
        ([kind, { table, text, visibility }]) =>
          `SELECT kind, id, ${COLUMNS.join(', ')}, ${visibility} AS visibility, ${text} AS text
           FROM next JOIN ${table} USING (id) WHERE kind = '${kind}'`,
      );
      const sizes = Object.entries(KINDS).map(
        ([kind, { table, text }]) =>
          `WHEN '${kind}' THEN (SELECT octet_length(${text}) FROM ${table} WHERE id = waiting.id)`,
      );
      const { rows } = await query(
        `WITH next AS (
           DELETE FROM word_backlog WHERE tenant_id = $1 AND (kind, id) IN (
             SELECT kind, id FROM (
               SELECT kind, id, row_number() OVER place AS place,
                 sum(CASE kind ${sizes.join(' ')} END)
                   OVER (place ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before
               FROM (
                 SELECT kind, id FROM word_backlog WHERE tenant_id = $1
                 ORDER BY kind, id DESC LIMIT $2::int + $3::int
               ) AS waiting
               WINDOW place AS (ORDER BY kind, id DESC)
             ) AS waiting WHERE place <= $2::int + 1 OR before < $4::int
           ) RETURNING kind, id
         ) ${texts.join(' UNION ALL ')}`,
        [tenant, stored, more.texts, more.bytes],
      );
      const shelves = new Map<string, { kind: unknown; name: string; place: number }>();
      let entries: Array<[number, string, unknown, number, number]> = [];
      const send = async (): Promise<void> => {
        const named = [...shelves.values()];
        const column = (at: number): unknown[] => entries.map((entry) => entry[at]);
        await query(
          `WITH named AS (
             SELECT * FROM unnest($1::text[], $2::text[])
               WITH ORDINALITY AS named (kind, name, place)
           ), added AS (
             INSERT INTO word_shelf (kind, name) SELECT kind, name FROM named
             WHERE NOT EXISTS (
               SELECT 1 FROM word_shelf AS held WHERE (held.kind, held.name) = (named.kind, named.name)
             )
             RETURNING kind, name, shelf
           ), shelves AS (
             SELECT place, shelf
             FROM named JOIN (TABLE added UNION ALL SELECT kind, name, shelf FROM word_shelf) AS held
               USING (kind, name)
           ), entries AS (
             SELECT shelf, word, id, times, length
             FROM unnest($3::int[], $4::text[], $5::bigint[], $6::int[], $7::int[])
               AS given (place, word, id, times, length)
             JOIN shelves USING (place)
           ), entered AS (
             INSERT INTO word_entry (shelf, word, id, times, length) TABLE entries
           )
           INSERT INTO word_count AS held (shelf, word, holders, times, most, shortest)
           SELECT shelf, word, count(*), sum(times), max(times), min(length)
           FROM entries GROUP BY shelf, word
           ON CONFLICT (shelf, word) DO UPDATE SET
             holders = held.holders + EXCLUDED.holders, times = held.times + EXCLUDED.times,
             most = GREATEST(held.most, EXCLUDED.most),
             shortest = LEAST(held.shortest, EXCLUDED.shortest)`,
          [
            named.map(({ kind }) => kind),
            named.map(({ name }) => name),
            ...[0, 1, 2, 3, 4].map(column),
          ],
        );
        entries = [];
      };
      for (const row of rows) {
        const words = tokenizeSearch(String(row.text));
        const counts = countWords(words.map(keyOf)).set(ANY_WORD, words.length);
        const scope = row as Row & NormalizedMemoryScope;
        for (const name of shelvesOf(String(row.visibility), scope)) {
          const key = `${row.kind} ${name}`;
          const shelf = shelves.get(key) ?? {
            kind: row.kind,
            name,
            place: shelves.size + 1,
          };
          shelves.set(key, shelf);
          for (const [word, times] of counts) {
            entries.push([shelf.place, word, row.id, times, words.length]);
            if (entries.length === ENTRIES_AT_ONCE) await send();
          }
        }
      }
      if (entries.length > 0) await send();
      return rows.length;
    },

    /**
     * The rows whose text has a word of the question, or in one of its forms every word, best
     * first, then the oldest: among all those of the scope or, given a level, among all that it
     * may see there. Those that only have another form of a word follow, the newest first.
     */
    async search<T>(
      kind: WordKind,
      question: string,
      { limit, everyWord, mayBeFew }: { limit: number; everyWord?: boolean; mayBeFew?: boolean },
      wanted: Clause,
      among: Condition,
      scope: MemoryScope,
      level: ScopeLevel | undefined,
      map: (row: Row) => T,
    ): Promise<Array<{ item: T; rank: number }>> {
      const reader = normalizeScope(scope);
      const groups = everyWord ? formsIn(question) : undefined;
      const words = tokenizeSearch(groups ? groups.flat().join(' ') : question);
      if (words.length === 0) return [];
      const source = (await isBehind(kind, reader.tenant_id))
        ? await readTexts(kind, among, wanted)
        : readIndex(
            kind,
            shelvesFor(reader, level),
            wanted,
            mayBeFew ? await listFew(kind, among, wanted) : null,
          );
      const rows = await source.find({ words, groups, limit });
      const hits = rows.map((row) => ({
        item: map(row),
        rank: normalizeBm25Rank(-Number(row.score)),
      }));
      if (groups || hits.length === limit) return hits;
      const others = await otherForms(words, await source.vocabulary());
      if (others.length === 0) return hits;
      const known = rows.map(({ id }) => Number(id));
      const rank = (hits.at(-1)?.rank ?? 1) / 2;
      const alike = await source.findNewest(others, limit - hits.length, known);
      return [...hits, ...alike.map((row) => ({ item: map(row), rank }))];
    },

    /** The ids of the texts with a word of every group, in all scopes of a tenant. */
    async everywhere(kind: WordKind, groups: string[][], tenant: string): Promise<number[]> {
      const forms = tokensOf(groups);
      if (forms.length === 0 || forms.some(({ length }) => length === 0)) return [];
      if (await isBehind(kind, tenant)) {
        const { table, text } = KINDS[kind];
        const holds = containing(groups);
        const { rows } = await query(
          `SELECT id, ${text} AS content FROM ${table} WHERE tenant_id = $1`,
          [tenant],
        );
        return rows
          .filter(({ content }) => holds({ content: String(content) }))
          .map(({ id }) => Number(id));
      }
      // The shelves of single scopes: each text is on one of them.
      const { rows: shelves } = await query(
        `SELECT shelf FROM word_shelf
         WHERE kind = $1 AND name::json ->> 1 = $2 AND name::json ->> 5 IS NOT NULL`,
        [kind, tenant],
      );
      const params: unknown[] = [shelves.map(({ shelf }) => shelf)];
      const held = forms.map((group) => `(${idsOf(group, params)})`).join(' INTERSECT ');
      const { rows } = await query(`SELECT DISTINCT id FROM (${held}) AS held`, params);
      return rows.map(({ id }) => Number(id));
    },

    /** The newest turns of the scope with at least one word of every group. */
    async findTurns(
      scope: MemoryScope,
      { groups, limit, endAt, role }: TurnWordQuery,
      { clause, params: scoped }: Condition,
    ): Promise<Row[]> {
      const forms = tokensOf(groups);
      if (forms.length === 0 || forms.some(({ length }) => length === 0)) return [];
      const only = (params: unknown[]): string =>
        (endAt == null ? '' : ` AND created_at <= $${params.push(endAt)}`) +
        (role == null ? '' : ` AND role = $${params.push(role)}`);

      const reader = normalizeScope(scope);
      if (!(await isBehind('turn', reader.tenant_id))) {
        const { shelves, terms } = await lookUp('turn', shelvesFor(reader), forms.flat(2));
        const mostOf = (words: string[]): number =>
          Math.min(...words.map((word) => terms.get(keyOf(word))?.holders ?? 0));
        const held = forms.map((group) => group.reduce((sum, words) => sum + mostOf(words), 0));
        if (held.includes(0)) return [];
        const { holders: turns } = terms.get(ANY_WORD)!;
        const share = held.reduce((part, count) => part * Math.min(1, count / turns), 1);
        // The more turns have the words, the sooner they are found from the newest on.
        if (Math.min(...held) < (limit / share) * ENTRIES_PER_TURN) {
          const params: unknown[] = [shelves];
          const { rows } = await query(
            `WITH held AS MATERIALIZED (${forms.map((group) => `(${idsOf(group, params)})`).join(' INTERSECT ')})
             SELECT turn.* FROM (SELECT DISTINCT id FROM held ORDER BY id DESC) AS held
             CROSS JOIN LATERAL (
               SELECT * FROM turns WHERE turns.id = held.id${only(params)} OFFSET 0
             ) AS turn
             ORDER BY held.id DESC LIMIT $${params.push(limit)}`,
            params,
          );
          return rows;
        }
      }
      const holds = containing(groups);
      const found: Row[] = [];
      for (let before: unknown = null; found.length < limit; ) {
        const params = [...scoped, before, TURNS_AT_ONCE];
        const { rows } = await query(
          `SELECT * FROM turns WHERE ${clause} AND ($${params.length - 1}::bigint IS NULL OR id < $${params.length - 1})${only(params)}
           ORDER BY id DESC LIMIT $${scoped.length + 2}`,
          params,
        );
        found.push(...rows.filter((row) => holds({ content: String(row.content) })));
        if (rows.length < TURNS_AT_ONCE) break;
        before = rows.at(-1)!.id;
      }
      return found.slice(0, limit);
    },
  };
}
