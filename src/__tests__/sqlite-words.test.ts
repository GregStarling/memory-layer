/**
 * Word search ranks a scope by its own texts alone. The oracle scores each of those texts, and the
 * search has to give the same rows with the same numbers after every write, whoever made it: the
 * adapter, an older version or another program. The oracle in turn agrees with `bm25()` of SQLite
 * on a table with nothing else in it, but for the last digits: C may round once where we do twice.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { scoreTexts } from '../adapters/shared/bm25.js';
import { normalizeBm25Rank } from '../adapters/shared/search.js';
import { containing, formsIn } from '../adapters/shared/words.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { normalizeScope } from '../contracts/identity.js';
import type { NormalizedMemoryScope, ScopeLevel } from '../contracts/identity.js';
import type { MemoryEvent } from '../contracts/observability.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { SearchOptions } from '../contracts/types.js';
import { wordIndexOf } from './helpers/indexes.js';
import { check, findFailure, genWords, violated } from './property/kit.js';
import type { Property, Rng } from './property/kit.js';
import { turnInto510 } from './sqlite-old-files.js';

/** The last ones rarely occur. Some are forms of the same word, and one is a stop word. */
const WORDS =
  'ax port bx deployed the ports cx dx deploys ex porting fx gx deploying hx ix jx kx lx mx'.split(
    ' ',
  );

type Step =
  | { do: 'say'; place: number; texts: string[]; turns: boolean }
  /** What another program does to a row. */
  | { do: 'edit'; row: number; text: string }
  | { do: 'delete'; row: number }
  | { do: 'move'; row: number }
  | { do: 'add'; text: string }
  /** What takes a row out of the results, though not out of the count. */
  | { do: 'retire'; row: number }
  | {
      do: 'ask';
      query: string;
      limit: number;
      level: ScopeLevel;
      all: boolean;
      everyWord: boolean;
    };

const directory = mkdtempSync(join(tmpdir(), 'words-'));
let adapter: StorageAdapter;
let raw: Database.Database;
let stores = 0;
beforeAll(() => {
  const file = join(directory, 'memory.db');
  adapter = createSQLiteAdapter(file);
  raw = new Database(file);
  raw.pragma('synchronous = OFF');
});
afterAll(() => {
  raw.close();
  adapter.close();
  rmSync(directory, { recursive: true });
});

function generate(rng: Rng): Step[] {
  // Some words are in most of the texts and some in one or two.
  const word = (): string => WORDS[Math.floor(rng.next() ** 2 * WORDS.length)];
  const text = (max: number): string => Array.from({ length: 1 + rng.int(max) }, word).join(' ');
  const longest = rng.pick([3, 8, 30]);
  const say = (): Step => ({
    do: 'say',
    place: rng.chance(0.6) ? 0 : 1 + rng.int(6),
    texts: Array.from({ length: rng.pick([1, 1, 4, 40]) }, () => text(longest)),
    turns: rng.chance(0.3),
  });
  const ask = (): Step => ({
    do: 'ask',
    query: text(rng.pick([1, 3, 6, 20])),
    limit: rng.pick([1, 2, 5, 100]),
    level: rng.pick(['scope', 'scope', 'workspace', 'system', 'tenant'] as const),
    all: rng.chance(0.5),
    everyWord: rng.chance(0.4),
  });
  const other = (): Step => {
    const row = rng.int(50);
    return rng.pick<() => Step>([
      () => ({ do: 'edit', row, text: text(longest) }),
      () => ({ do: 'delete', row }),
      () => ({ do: 'move', row }),
      () => ({ do: 'add', text: text(longest) }),
      () => ({ do: 'retire', row }),
      () => ({ do: 'retire', row }),
    ])();
  };
  return [
    say(),
    ...Array.from({ length: 2 + rng.int(8) }, () => rng.pick([say, ask, ask, ask, other])()),
    ask(),
  ];
}

const FACT = {
  fact_type: 'reference',
  source: 'manual',
  confidence: 'high',
  knowledge_state: 'trusted',
} as const;

/** Every text scored, best first. Those that are not wanted count all the same. */
function oracle(
  rows: Array<{ id: number; text: string; wanted: boolean }>,
  query: string,
  limit: number,
) {
  const scores = scoreTexts(
    query,
    rows.map(({ text }) => text),
  );
  return rows
    .map(({ id, wanted }, i) => ({ id, score: wanted ? scores[i] : 0 }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.id - b.id)
    .slice(0, limit)
    .map(({ id, score }) => ({ id, rank: normalizeBm25Rank(-score) }));
}

const sameAsOracle =
  (sabotage?: (db: Database.Database) => void) =>
  (steps: Step[]): void => {
    stores += 1;
    const scope = normalizeScope({
      tenant_id: `t${stores}`,
      system_id: 's',
      workspace_id: 'w',
      collaboration_id: stores % 2 ? 'team' : '',
      scope_id: 'x',
    });
    const places: NormalizedMemoryScope[] = [
      scope,
      { ...scope, scope_id: 'y' },
      { ...scope, workspace_id: 'other' },
      { ...scope, system_id: 'other' },
      { ...scope, system_id: 'other', scope_id: 'y' },
      { ...scope, collaboration_id: 'another', scope_id: 'y' },
      { ...scope, tenant_id: `${scope.tenant_id} next` },
    ];
    const facts: number[] = [];
    for (const step of steps) {
      if (step.do === 'say' && step.turns) {
        const turns = step.texts.map((content) => ({
          ...places[step.place],
          session_id: 's',
          actor: 'u',
          role: 'user' as const,
          content,
        }));
        const ids = adapter.insertTurns(turns).map(({ id }) => id);
        raw
          .prepare(
            'UPDATE turns SET archived_at = 1 WHERE id IN (SELECT value FROM json_each(?)) AND id % 3 = 0',
          )
          .run(JSON.stringify(ids));
      } else if (step.do === 'say') {
        const classes = ['workspace', 'private', 'tenant', 'shared_collaboration'] as const;
        const input = step.texts.map((fact, i) => ({
          ...FACT,
          ...places[step.place],
          fact,
          visibility_class: classes[(facts.length + i) % 4],
        }));
        facts.push(...adapter.insertKnowledgeMemories(input).map(({ id }) => id));
      } else if (step.do === 'edit') {
        raw
          .prepare('UPDATE knowledge_memory SET fact = ? WHERE id = ?')
          .run(step.text, facts[step.row]);
      } else if (step.do === 'delete') {
        raw
          .prepare('DELETE FROM belief_node WHERE ref_kind = ? AND ref_id = ?')
          .run('fact', facts[step.row]);
        raw.prepare('DELETE FROM knowledge_memory WHERE id = ?').run(facts[step.row]);
      } else if (step.do === 'move') {
        raw.prepare("UPDATE knowledge_memory SET scope_id = 'y' WHERE id = ?").run(facts[step.row]);
      } else if (step.do === 'add') {
        const { lastInsertRowid } = raw
          .prepare(
            `INSERT INTO knowledge_memory (tenant_id, system_id, workspace_id, collaboration_id, scope_id, fact, fact_type, source, confidence, created_at, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, 'reference', 'manual', 'high', 1, 1)`,
          )
          .run(
            ...[
              scope.tenant_id,
              scope.system_id,
              scope.workspace_id,
              scope.collaboration_id,
              scope.scope_id,
            ],
            step.text,
          );
        facts.push(Number(lastInsertRowid));
      } else if (step.do === 'retire') {
        raw
          .prepare(
            "UPDATE knowledge_memory SET retired_at = 1, retired_reason = 'caller' WHERE id = ?",
          )
          .run(facts[step.row]);
      } else {
        sabotage?.(raw);
        ask(step);
      }
    }

    function ask({ query, limit, level, all, everyWord }: Extract<Step, { do: 'ask' }>): void {
      const {
        tenant_id: tenant,
        system_id: system,
        workspace_id: workspace,
        collaboration_id: team,
        scope_id: own,
      } = scope;
      const rows = raw
        .prepare(
          'SELECT id, fact AS text, system_id, workspace_id, collaboration_id, scope_id, visibility_class, retired_at FROM knowledge_memory WHERE tenant_id = ?',
        )
        .all(tenant) as Array<{
        id: number;
        text: string;
        system_id: string;
        workspace_id: string;
        collaboration_id: string;
        scope_id: string;
        visibility_class: string;
        retired_at: number | null;
      }>;
      const seen = rows
        .filter((row) => {
          const isNear = row.workspace_id === workspace;
          const isTeam = row.collaboration_id === team;
          const isOwn = row.system_id === system && isNear && isTeam && row.scope_id === own;
          if (level === 'scope') return isOwn;
          if (level === 'workspace' && !isNear) return false;
          if (level === 'system' && row.system_id !== system) return false;
          if (row.visibility_class === 'private') return isOwn;
          if (row.visibility_class === 'tenant') return true;
          return isNear && (row.visibility_class === 'workspace' || (team !== '' && isTeam));
        })
        .map((row) => ({ ...row, wanted: all || row.retired_at === null }));
      const options = { limit, activeOnly: !all };
      const find = (more: SearchOptions) =>
        (level === 'scope'
          ? adapter.searchKnowledge(scope, query, more)
          : adapter.searchKnowledgeCrossScope(scope, level, query, more)
        ).map(({ item, rank }) => ({ id: item.id, rank }));
      compare('facts', find(options), oracle(seen, query, limit));
      if (everyWord) {
        const groups = formsIn(query);
        const hasEvery = containing(groups);
        const meant = seen.map((row) => ({
          ...row,
          wanted: row.wanted && hasEvery({ content: row.text }),
        }));
        const wanted = oracle(meant, groups.flat().join(' '), limit);
        compare('facts', find({ ...options, everyWord }), wanted);
      }

      const turns = raw
        .prepare(
          'SELECT id, content AS text, archived_at FROM turns WHERE tenant_id = ? AND system_id = ? AND workspace_id = ? AND collaboration_id = ? AND scope_id = ?',
        )
        .all(tenant, system, workspace, team, own) as Array<{
        id: number;
        text: string;
        archived_at: number | null;
      }>;
      const said = turns.map((row) => ({ ...row, wanted: all || row.archived_at === null }));
      const found = adapter
        .searchTurns(scope, query, options)
        .map(({ item, rank }) => ({ id: item.id, rank }));
      compare('turns', found, oracle(said, query, limit));
    }
    function compare(kind: string, found: unknown, wanted: unknown): void {
      if (JSON.stringify(found) !== JSON.stringify(wanted)) {
        violated(kind, `found ${JSON.stringify(found)}\nwanted ${JSON.stringify(wanted)}`);
      }
    }
  };

const property = (test: Property<Step[]>['test'], runs: number): Property<Step[]> => ({
  name: 'word search is exhaustive',
  runs,
  generate,
  test,
});

describe('word search on SQLite', () => {
  it('ranks as scoring every text of the scope does', { timeout: 3_600_000 }, () =>
    check(property(sameAsOracle(), 300)),
  );

  it.each<[string, string]>([
    ['a word that is said to be rarer than it is', 'UPDATE word_count SET holders = 1'],
    ['a word that is said to be in long texts only', 'UPDATE word_count SET shortest = 1000'],
    ['a word that is said to be never repeated', 'UPDATE word_count SET most = 1'],
    ['texts that are not counted', 'UPDATE word_shelf SET texts = texts + 1'],
    [
      'an index that says it is complete and is not',
      'UPDATE word_index SET through = 1000000000 WHERE through >= 0',
    ],
  ])('notices %s', async (_, sql) => {
    const sabotaged = sameAsOracle((db) => db.exec(sql));
    const failure = await findFailure({ ...property(sabotaged, 100), maxShrinks: 0 });
    raw.exec('UPDATE word_index SET through = -1');
    expect(failure?.kind).toMatch(/^(facts|turns)$/);
  });

  it(
    'finds the same in an old file before, during and after its upgrade, which goes on where it was stopped',
    { timeout: 60_000 },
    () => {
      const file = join(directory, 'old.db');
      const scope = { tenant_id: 't', system_id: 's', scope_id: 'x' };
      const text = (i: number): string => `${WORDS[i % 7]} ${WORDS[i % 11]} ${WORDS[(i * i) % 20]}`;
      const old = createSQLiteAdapter(file);
      old.insertKnowledgeMemories(
        Array.from({ length: 3_500 }, (_, i) => ({
          ...FACT,
          ...scope,
          scope_id: i % 3 ? 'x' : 'y',
          fact: text(i),
        })),
      );
      old.close();
      turnInto510(file);

      const inFile = <T>(use: (db: Database.Database) => T): T => {
        const db = new Database(file);
        try {
          return use(db);
        } finally {
          db.close();
        }
      };
      const place = () =>
        inFile((db) =>
          db.prepare("SELECT through FROM word_index WHERE kind = 'fact'").pluck().get(),
        );
      const learn = (i: number): void => {
        const store = createSQLiteAdapter(file);
        try {
          store.insertKnowledgeMemory({ ...FACT, ...scope, fact: text(i) });
        } finally {
          store.close();
        }
      };
      const searchIsRight = (): void => {
        const rows = inFile((db) =>
          db
            .prepare(
              "SELECT id, fact AS text, 1 AS wanted FROM knowledge_memory WHERE scope_id = 'x'",
            )
            .all(),
        ) as Array<{ id: number; text: string; wanted: boolean }>;
        const store = createSQLiteAdapter(file);
        const found = store.searchKnowledge(scope, 'ax bx cx', { limit: 7 });
        store.close();
        expect(found.map(({ item, rank }) => ({ id: item.id, rank }))).toEqual(
          oracle(rows, 'ax bx cx', 7),
        );
      };

      searchIsRight();
      expect(place()).toBe(0);
      for (const stop of [1_000, 3_000]) {
        inFile((db) =>
          db.exec(
            `CREATE TRIGGER stop BEFORE UPDATE ON word_index WHEN new.through > ${stop} BEGIN SELECT RAISE(ABORT, 'stopped'); END`,
          ),
        );
        expect(() => learn(0)).toThrow('stopped');
        expect(place()).toBe(stop);
        searchIsRight();
        inFile((db) => db.exec('DROP TRIGGER stop'));
      }
      learn(1);
      expect(place()).toBe(3_501);
      searchIsRight();
      const { held, wanted } = inFile((db) => wordIndexOf(db, 'fact'));
      expect(held).toEqual(wanted);
    },
  );

  it(
    'asks as much of the index for texts in 400 scopes as for the same texts in one',
    { timeout: 60_000 },
    () => {
      const texts = Array.from(
        { length: 1_200 },
        (_, i) => `${WORDS[i % 20]} ${WORDS[(i * 7) % 19]} ${WORDS[(i * i) % 17]} item${i}`,
      );
      const statement = Object.getPrototypeOf(raw.prepare('SELECT 1')) as Record<
        'get' | 'iterate',
        (this: Database.Statement, ...args: unknown[]) => unknown
      >;
      const { get, iterate } = statement;
      /** How many entries of the index the searches name. */
      let asked = 0;
      const count = (query: unknown): void => {
        if (typeof query === 'string') asked += query.split(' OR ').length;
      };
      const scopeOf = (i: number) => ({
        tenant_id: 't',
        system_id: 's',
        workspace_id: 'w',
        scope_id: `user ${i}`,
      });
      const storeOf = (scopes: number): StorageAdapter => {
        const store = createSQLiteAdapter(':memory:');
        store.insertKnowledgeMemories(
          texts.map((fact, i) => ({
            ...FACT,
            ...scopeOf(i % scopes),
            fact,
            visibility_class: 'tenant' as const,
          })),
        );
        return store;
      };
      const costOf = (store: StorageAdapter, level: ScopeLevel, query: string) => {
        asked = 0;
        statement.get = function (...args) {
          if (/ MATCH /.test(this.source)) count(args[0]);
          return get.apply(this, args);
        };
        statement.iterate = function (...args) {
          if (/ MATCH /.test(this.source)) count(args.at(-1));
          return iterate.apply(this, args);
        };
        try {
          const hits = store.searchKnowledgeCrossScope(scopeOf(0), level, query, { limit: 20 });
          return { asked, facts: hits.map(({ item, rank }) => [item.fact, rank]) };
        } finally {
          Object.assign(statement, { get, iterate });
        }
      };
      const [together, apart] = [storeOf(1), storeOf(400)];
      for (const level of ['workspace', 'system', 'tenant'] as const) {
        for (const words of [1, 6, 20]) {
          const query = WORDS.slice(0, words).join(' ');
          const one = costOf(together, level, query);
          expect(one.asked).toBeGreaterThan(0);
          expect(costOf(apart, level, query)).toEqual(one);
        }
      }
      together.close();
      apart.close();
    },
  );

  it('scores as bm25() does', { timeout: 3_600_000 }, () =>
    check({
      name: 'scores are those of bm25()',
      runs: 100,
      generate: (rng) => ({
        texts: Array.from({ length: 1 + rng.int(30) }, () => genWords(rng, rng.pick([2, 12]))),
        query: genWords(rng, 6),
      }),
      test: ({ texts, query }) => {
        const db = new Database(':memory:');
        db.exec('CREATE VIRTUAL TABLE texts USING fts5(text)');
        const insert = db.prepare('INSERT INTO texts (rowid, text) VALUES (?, ?)');
        texts.forEach((text, i) => insert.run(i, text));
        const wanted = new Map(
          db
            .prepare('SELECT rowid, -bm25(texts) FROM texts WHERE texts MATCH ?')
            .raw()
            .all(query.split(' ').join(' OR ')) as Array<[number, number]>,
        );
        db.close();
        scoreTexts(query, texts).forEach((score, i) => {
          const other = wanted.get(i) ?? 0;
          if (Math.abs(score - other) > other * 1e-12)
            violated('bm25', `text ${i}: ${score}, not ${other}`);
        });
      },
    }),
  );

  it('counts the 256 rarest words of a long question, and says how many it left out', () => {
    const said: MemoryEvent[] = [];
    const store = createSQLiteAdapter(':memory:', { onEvent: (event) => said.push(event) });
    const words = Array.from({ length: 300 }, (_, i) => `word${i}`);
    const scope = { tenant_id: 't', system_id: 's', scope_id: 'x' };
    // The later a word comes, the fewer facts have it.
    for (let i = 1; i <= 6; i += 1) {
      store.insertKnowledgeMemory({ ...FACT, ...scope, fact: words.slice(0, i * 50).join(' ') });
    }
    const all = store.searchKnowledge(scope, words.join(' '), { limit: 10 });
    const rarest = store.searchKnowledge(scope, words.slice(-256).join(' '), { limit: 10 });
    expect(all).toEqual(rarest);
    expect(said.at(-2)).toMatchObject({ type: 'search', meta: { wordsLeftOut: 44 } });
    expect(said.at(-1)?.meta).not.toHaveProperty('wordsLeftOut');
    store.close();
  });
});
