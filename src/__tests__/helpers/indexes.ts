import type Database from 'better-sqlite3';
import type { Pool } from 'pg';

import { countWords } from '../../adapters/shared/bm25.js';
import { answersFrom } from '../../adapters/shared/ranks.js';
import { tokenizeSearch } from '../../adapters/shared/words.js';
import type { MemoryScope, ScopeLevel } from '../../contracts/identity.js';
import type { RankCell, RankEntry, RankProgram } from '../../contracts/ranking.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { run } from '../../core/belief/program.js';

const KINDS = {
  fact: { table: 'knowledge_memory', text: 'fact', visibility: 'visibility_class' },
  turn: { table: 'turns', text: 'content', visibility: "''" },
};

/** The shelves of a text: that of its scope, and one for each circle of readers, `null` where they may differ. */
function shelvesOf([t, s, w, c, x]: string[], visibility: string): string[] {
  const circles: Record<string, Array<Array<string | null>>> = {
    tenant: [
      [t, null, null, null, null],
      [t, s, null, null, null],
      [t, null, w, null, null],
    ],
    workspace: [
      [t, null, w, null, null],
      [t, s, w, null, null],
    ],
    shared_collaboration: [
      [t, null, w, c, null],
      [t, s, w, c, null],
    ],
  };
  const isAlone = visibility === 'shared_collaboration' && c === '';
  return [[t, s, w, c, x], ...((!isAlone && circles[visibility]) || [])].map((scopes) =>
    JSON.stringify([circles[visibility] ? visibility : 'private', ...scopes]),
  );
}

interface Shelf {
  texts: number;
  words: number;
  counts: Map<string, number[]>;
}

/** What the word index of a file holds, and what it ought to, by the rows it is made from. */
export function wordIndexOf(
  db: Database.Database,
  kind: keyof typeof KINDS,
): { held: unknown; wanted: unknown } {
  const { table, text, visibility } = KINDS[kind];
  const rows = db
    .prepare(
      `SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id,
              ${visibility}, id, ${text} FROM ${table}`,
    )
    .raw()
    .all() as Array<[string, string, string, string, string, string, number, string]>;
  const shelves = new Map<string, Shelf>();
  const entries: string[] = [];
  for (const [t, s, w, c, x, readers, id, content] of rows) {
    const words = tokenizeSearch(content);
    // The words that link a fact are in rows of their own, and those no search finds are counted.
    const linking = new Set(kind === 'fact' ? content.toLowerCase().match(/[a-z0-9]{2,}/g) : []);
    const unfound = [...linking].filter((word) => !words.includes(word)).map((word) => `_${word}`);
    for (const name of shelvesOf([t, s, w, c, x], readers)) {
      const shelf = shelves.get(name) ?? { texts: 0, words: 0, counts: new Map() };
      shelves.set(name, shelf);
      shelf.texts += 1;
      shelf.words += words.length;
      for (const word of linking) entries.push(`${name} 0 ${word} ${linking.size} ${id}`);
      for (const [word, times] of countWords([...words, ...unfound])) {
        const [holders, most, shortest] = shelf.counts.get(word) ?? [0, 0, Infinity];
        shelf.counts.set(word, [
          holders + 1,
          Math.max(most, times),
          Math.min(shortest, words.length),
        ]);
        for (let i = 1; i <= Math.min(times, 4); i += 1)
          entries.push(`${name} ${i} ${word} ${words.length} ${id}`);
      }
    }
  }

  const names = new Map<number, string>();
  const held: typeof shelves = new Map();
  const known = db.prepare('SELECT shelf, name, texts, words FROM word_shelf WHERE kind = ?');
  for (const { shelf, name, texts, words } of known.all(kind) as Array<{
    shelf: number;
    name: string;
    texts: number;
    words: number;
  }>) {
    names.set(shelf, name);
    held.set(name, { texts, words, counts: new Map() });
  }
  for (const [shelf, word, ...count] of db
    .prepare('SELECT shelf, word, holders, most, shortest FROM word_count')
    .raw()
    .all() as Array<[number, string, number, number, number]>) {
    held.get(names.get(shelf) ?? '')?.counts.set(word, count);
  }
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS temp.${kind}_entries USING fts5vocab('main', '${kind}_words', 'instance')`,
  );
  const listed = db
    .prepare(
      `SELECT term, doc / 1099511627776 AS length, doc % 1099511627776 AS id FROM temp.${kind}_entries`,
    )
    .all() as Array<{
    term: string;
    length: number;
    id: number;
  }>;
  const found = listed.map(({ term, length, id }) => {
    const [, shelf, times, word] = /^(\d+)_(\d+)_(.*)$/s.exec(term)!;
    return `${names.get(Number(shelf))} ${times} ${word} ${length} ${id}`;
  });
  return { held: [listOf(held), found.sort()], wanted: [listOf(shelves), entries.sort()] };
}

/** The same of a Postgres schema. A text has the word '' there as often as it has words. */
export async function postgresIndexOf(
  pool: Pool,
  kind: keyof typeof KINDS,
): Promise<{ held: unknown; wanted: unknown }> {
  const { table, text, visibility } = KINDS[kind];
  const { rows } = await pool.query(
    `SELECT ARRAY[tenant_id, system_id, workspace_id, collaboration_id, scope_id] AS scope,
       ${visibility} AS readers, id::int, ${text} AS text FROM ${table}`,
  );
  const entries: string[] = [];
  const counts = new Map<string, number[]>();
  for (const { scope, readers, id, text: content } of rows) {
    const words = tokenizeSearch(content);
    for (const name of shelvesOf(scope, readers)) {
      for (const [word, times] of countWords(words).set('', words.length)) {
        entries.push(JSON.stringify([name, word, id, times, words.length]));
        const place = JSON.stringify([name, word]);
        const [holders, all] = counts.get(place) ?? [0, 0];
        counts.set(place, [holders + 1, all + times]);
      }
    }
  }
  const held = await pool.query(
    `SELECT name, word, id::int, entry.times, length FROM word_entry entry JOIN word_shelf USING (shelf) WHERE kind = $1`,
    [kind],
  );
  const counted = await pool.query(
    `SELECT name, word, holders::int, held.times::int,
       (SELECT most >= max(times) AND shortest <= min(length) FROM word_entry WHERE (shelf, word) = (held.shelf, held.word)) AS bounds
     FROM word_count held JOIN word_shelf USING (shelf) WHERE kind = $1 AND holders > 0`,
    [kind],
  );
  const waiting = await pool.query('SELECT id::int FROM word_backlog WHERE kind = $1', [kind]);
  return {
    held: [
      held.rows.map((row) => JSON.stringify(Object.values(row))).sort(),
      counted.rows.map((row) => JSON.stringify(Object.values(row))).sort(),
      waiting.rows,
    ],
    wanted: [
      entries.sort(),
      [...counts]
        .map(([place, count]) => JSON.stringify([...JSON.parse(place), ...count, true]))
        .sort(),
      [],
    ],
  };
}

const listOf = (shelves: Map<string, Shelf>): string[] =>
  [...shelves]
    .flatMap(([name, { texts, words, counts }]) => [
      `${name}: ${texts} texts, ${words} words`,
      ...[...counts].map(([word, count]) => `${name} ${word}: ${count}`),
    ])
    .sort();

/** All that a store tells a rank program, page by page, and what the list of its facts says. */
export async function ranksOf(
  store: StorageAdapter | AsyncStorageAdapter,
  scope: MemoryScope,
  level: ScopeLevel,
): Promise<{ held: unknown; wanted: unknown }> {
  const all: RankProgram<unknown> = function* () {
    const cells = (yield { op: 'cells' }) as RankCell[];
    const read: Array<[RankCell, RankEntry[]]> = [];
    for (const cell of cells) {
      const entries: RankEntry[] = [];
      for (let page: RankEntry[] | null = null; !page || page.length === 2;) {
        page = (yield {
          op: 'entries',
          cell,
          after: entries.at(-1) ?? null,
          limit: 2,
        }) as RankEntry[];
        entries.push(...page);
      }
      read.push([
        cell,
        entries.map(
          ({
            id,
            fact,
            slot_key,
            trust_score,
            evidence_count,
            access_count,
            contradiction_score,
            last_accessed_at,
            created_at,
          }) => ({
            id,
            fact,
            slot_key,
            trust_score,
            evidence_count,
            access_count,
            contradiction_score,
            last_accessed_at,
            created_at,
          }),
        ),
      ]);
    }
    return read.map((part) => JSON.stringify(part)).sort();
  };
  const facts = await (level === 'scope'
    ? store.getActiveKnowledgeMemory(scope)
    : store.getActiveKnowledgeCrossScope(scope, level));
  const held = await store.runRankProgram!(scope, level, all);
  return { held, wanted: run(all(), answersFrom(facts)) };
}
