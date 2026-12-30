/**
 * Databases of earlier releases: each holds the rows written beside it, and this
 * build opens it without losing one. build-fixtures.mjs writes them and, with
 * --check, opens each one with the release that made it.
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import type { Pool, PoolClient } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { createPostgresAdapter } from '../../adapters/postgres/index.js';
import { migratePostgres, SCHEMA_VERSION } from '../../adapters/postgres/migrations.js';
import { NEVER_JUDGED } from '../../adapters/shared/input.js';
import { createSQLiteAdapterWithEmbeddings } from '../../adapters/sqlite/index.js';
import { CURRENT_SCHEMA_VERSION } from '../../adapters/sqlite/schema.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { Turn } from '../../contracts/types.js';
import { buildMemoryContext } from '../../core/context.js';
import { createRegexExtractor } from '../../core/extractor.js';
import { formatContextForPrompt } from '../../core/formatter.js';
import { runMaintenance } from '../../core/maintenance.js';
import { createMemoryManager } from '../../core/manager.js';
import { extractKnowledge } from '../../core/orchestrator.js';
import { postgresIndexOf, wordIndexOf } from '../helpers/indexes.js';
import { ensurePgVectorExtension, POSTGRES_ENABLED } from '../helpers/verification-harness.js';

const { sqliteRows, emptySqliteTables, postgresRows } = await import(new URL('rows.mjs', import.meta.url).href);

interface Row { table: string; row: Record<string, unknown> }

const RELEASES = ['2.0.0', '3.0.0', '4.1.0', '5.0.0', '5.1.0'];
/** Written by this library, stamped 22 again, and written to by 5.1.0. */
const WENT_BACK = 'back-to-5.1.0';
/** No release had schema 23 or 24. In Postgres 24 is the newest one. */
const FILES = [...RELEASES, 'schema-23', 'schema-24', WENT_BACK];
const DUMPS = ['2.0.0', '5.1.0', 'schema-23', WENT_BACK];

const fixtures = new URL('fixtures/', import.meta.url);
const unpack = (name: string) => gunzipSync(readFileSync(new URL(name, fixtures)));
const dumped = (name: string) => unpack(`${name}.rows.jsonl.gz`).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
const work = mkdtempSync(join(tmpdir(), 'upgrade-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function restore(version: string): string {
  const path = join(work, `${version}.db`);
  writeFileSync(path, unpack(`${version}.db.gz`));
  return path;
}

describe('released databases', { timeout: 120_000 }, () => {
  it.each(FILES)('%s holds the rows written beside it', (version) => {
    expect(sqliteRows(restore(version))).toEqual(dumped(version));
  });

  it.each(FILES)('%s holds something in every table, embeddings included', (version) => {
    const path = restore(version);
    // Nothing in the package writes these two yet.
    expect(emptySqliteTables(path)).toEqual([WENT_BACK, 'schema-24'].includes(version) ? ['belief_notice', 'belief_receipt'] : []);

    const db = new Database(path, { readonly: true });
    const vectors = db.prepare('SELECT dimensions, length(vector) AS bytes FROM knowledge_embeddings').all();
    db.close();
    expect(new Set(vectors.map((row) => JSON.stringify(row)))).toEqual(new Set(['{"dimensions":8,"bytes":32}']));
  });

  it('notices one changed value', () => {
    const path = restore('5.1.0');
    const db = new Database(path);
    db.prepare('UPDATE knowledge_memory SET trust_score = trust_score + 0.01 WHERE id = 1').run();
    db.close();

    expect(sqliteRows(path)).not.toEqual(dumped('5.1.0'));
  });

  it('has a Postgres dump of the schema number before this one, so the newest step has one to take', () => {
    expect(DUMPS.map((version) => stampIn(dumped(`postgres-${version}`) as Row[]))).toContain(SCHEMA_VERSION - 1);
  });

  it('stays under 3 MB', () => {
    const bytes = readdirSync(fixtures).reduce((sum, name) => sum + statSync(new URL(name, fixtures)).size, 0);
    expect(bytes).toBeLessThan(3_000_000);
  });

  it.skipIf(!POSTGRES_ENABLED).each(DUMPS)('the %s Postgres dump loads into a schema with its rows', async (version) => {
    const { default: pg } = await import('pg');
    const schema = `upgrade_${version.replaceAll(/\W/g, '_')}_${process.pid}`;
    const connectionString = process.env.POSTGRES_TEST_URL;
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      await ensurePgVectorExtension(client);
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path TO ${schema}, public`);
      await client.query(unpack(`postgres-${version}.sql.gz`).toString('utf8'));

      expect(await postgresRows(client, schema)).toEqual(dumped(`postgres-${version}`));
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    }
  });
});

function open(path: string): void {
  createSQLiteAdapterWithEmbeddings(path).close();
}

function inFile<T>(path: string, use: (db: Database.Database) => T): T {
  const db = new Database(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const stampOf = (path: string): number => inFile(path, (db) => db.prepare('SELECT schema_version FROM schema_meta').pluck().get() as number);

type Shape = Array<[name: string, columnsOrType: string[] | string]>;

/** Every table with the names of its columns, and every index and trigger. */
const shapeOf = (path: string): Shape =>
  inFile(path, (db) => {
    const things = db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ type: string; name: string }>;
    return things.map(({ type, name }) =>
      [name, type === 'table' ? (db.pragma(`table_info(${name})`) as Array<{ name: string }>).map((column) => column.name).sort() : type]) as Shape;
  });

const tablesOf = (shape: Shape): Shape => shape.filter(([, columns]) => Array.isArray(columns));

/** The schema number written among the rows: schema_meta in SQLite, the newest of schema_version in Postgres. */
const stampIn = (rows: Row[]): number =>
  Math.max(...rows.flatMap(({ table, row }) => (table === 'schema_meta' || table === 'schema_version' ? [Number(row.schema_version ?? row.version)] : [])));

/**
 * What the upgrade means to change in the rows of an older file, and what its new columns hold,
 * once it is open and once it has been written to.
 */
function upgraded(version: string, old: Row[], isWritten = true): Row[] {
  const named = new Set(old.flatMap(({ table, row }) =>
    table === 'knowledge_memory' ? [row.source_working_memory_id] : /^knowledge_(evidence|memory_audit)$/.test(table) ? [row.working_memory_id] : []));
  // The first write to a SQLite file from before schema 24 marks the summaries that were read, or the
  // open if there is no event log to change, and Postgres does on the way to 23.
  const isSQLite = old.some(({ table }) => table === 'schema_meta');
  const looks = isSQLite ? stampIn(old) < 24 && (isWritten || eventsOf(old).length === 0) : stampIn(old) < 23;
  return old.map(({ table, row }) => {
    if (table === 'memory_event_log') return { table, row: { ...row, recorded_at: row.recorded_at ?? null } };
    if (table === 'working_memory') return { table, row: { ...row, extracted_at: row.extracted_at ?? (looks && named.has(row.id) ? row.created_at : null) } };
    if (version === '3.0.0' && table === 'associations' && row.confidence === 0.5) return { table, row: { ...row, confidence: 0.8 } };
    if (table !== 'knowledge_memory') return { table, row };
    return { table, row: { ...row, retired_reason: row.retired_reason ?? null, ...(version === '2.0.0' && { verification_notes: NEVER_JUDGED }) } };
  });
}

/** Stamp, heads and secret are the upgrade's own. */
const kept = (rows: Row[]) => rows.filter(({ table }) => !['schema_meta', 'schema_version', 'memory_head', 'store_secret'].includes(table));
const eventsOf = (rows: Row[]) => rows.filter(({ table }) => table === 'memory_event_log').map(({ row }) => row);
const headsOf = (rows: Row[]) => Object.fromEntries(rows.filter(({ table }) => table === 'memory_head').map(({ row }) => [row.tenant_id, row.last_event_id]));
/** The last event of each tenant. */
const newestOf = (rows: Row[]) =>
  Object.fromEntries(eventsOf(rows).sort((a, b) => Number(a.event_id) - Number(b.event_id)).map((event) => [event.tenant_id, event.event_id]));

/** The expected rows that are not there, and the rows that are there besides, by the columns that are expected. */
function apart(now: Row[], expected: Row[]): { lost: Row[]; added: Row[] } {
  const columns = new Map(expected.map(({ table, row }) => [table, Object.keys(row).sort()]));
  const written = ({ table, row }: Row): string => JSON.stringify([table, columns.get(table)?.map((name) => row[name])]);
  const left = new Map<string, Row[]>();
  for (const entry of kept(expected)) left.set(written(entry), [...(left.get(written(entry)) ?? []), entry]);
  const added = kept(now).filter((entry) => !left.get(written(entry))?.pop());
  return { lost: [...left.values()].flat(), added };
}

/**
 * The added rows that no upgrade may add. It may date one event for each thing that had none,
 * and give a database without a watermark one that starts with its log.
 */
function uncalled(added: Row[], old: Row[], now: Row[]): Row[] {
  const about = (event: Row['row']): string => `${event.entity_kind} ${event.entity_id}`;
  const logged = new Set(eventsOf(old).filter((event) => /\.(created|seeded)$/.test(String(event.event_type))).map(about));
  const marked = old.some(({ table }) => table === 'projection_watermarks');
  return added.filter(({ table, row }) => {
    if (table === 'projection_watermarks') {
      const events = eventsOf(now);
      return marked || row.last_event_id !== Math.max(...events.map((event) => Number(event.event_id))) ||
        row.cutover_at !== Math.min(...events.map((event) => Number(event.created_at)));
    }
    if (table !== 'memory_event_log' || row.correlation_id !== 'temporal-cutover-v1' || logged.has(about(row))) return true;
    logged.add(about(row));
    return false;
  });
}

function expectUpgraded(version: string, now: Row[], old: Row[], isWritten = true): void {
  const { lost, added } = apart(now, upgraded(version, old, isWritten));
  expect({ lost, added: uncalled(added, old, now) }).toEqual({ lost: [], added: [] });
}

const isUnkept = (db: Database.Database, index: string): boolean =>
  /^(knowledge_memory|playbooks)_fts$/.test(index) &&
  !db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('km_ai', 'pb_ai')").get();

/** Throws if a word index no longer says what its table does. A write brings those of this version up to date. */
const checkWordIndexes = (path: string, isWritten = true): void =>
  inFile(path, (db) => {
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%fts5%'").pluck().all() as string[];
    expect(indexes.length).toBeGreaterThan(2);
    for (const name of indexes) {
      // Two are for 5.1.0 alone, and empty while nothing keeps them.
      if (isUnkept(db, name)) {
        expect(db.prepare(`SELECT count(*) FROM ${name}_docsize`).pluck().get()).toBe(0);
        continue;
      }
      // One without a text of its own has none to be compared with.
      const withText = /content=''/.test(db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').pluck().get(name) as string) ? 0 : 1;
      db.exec(`INSERT INTO ${name}(${name}, rank) VALUES ('integrity-check', ${withText})`);
    }
    for (const kind of ['fact', 'turn'] as const) {
      const missing = db.prepare(`SELECT count(*) FROM ${kind === 'fact' ? 'knowledge_memory' : 'turns'} WHERE id > (SELECT through FROM word_index WHERE kind = ?)`).pluck().get(kind);
      const { held, wanted } = wordIndexOf(db, kind);
      // While rows are missing, or one was changed by another program, no search reads it.
      if (isWritten || missing === 0) expect(held).toEqual(wanted);
    }
  });

type Methods = Record<string, (...args: unknown[]) => unknown>;

const rowsBefore = (version: string) => dumped(version) as Row[];

/** A turn for each tenant of the fixtures, as a host would write after upgrading. */
function writeTo(path: string): void {
  const store = createSQLiteAdapterWithEmbeddings(path);
  try {
    for (const tenant_id of ['acme', 'globex']) {
      store.insertTurn({ tenant_id, system_id: 'support', scope_id: 'billing', session_id: 'planning', actor: 'sam', role: 'user', content: 'back again' });
    }
  } finally {
    store.close();
  }
}

/** How many rows each table has, the events that an upgrade adds included. */
const countsOf = (path: string): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const { table } of sqliteRows(path) as Row[]) counts[table] = (counts[table] ?? 0) + 1;
  return counts;
};

describe('a released SQLite file', { timeout: 120_000 }, () => {
  const fresh = join(work, 'fresh.db');
  const image = (path: string, copy: string): void => {
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
  };

  it('comes in the schema number before this one, so the newest step has a file to take', () => {
    expect(FILES.map((version) => stampOf(restore(version)))).toContain(CURRENT_SCHEMA_VERSION - 1);
  });

  it.each(FILES)('%s is upgraded with every row it had and no other, to the names of a new one', (version) => {
    open(fresh);
    const path = restore(version);
    open(path);
    const rows = sqliteRows(path) as Row[];
    expectUpgraded(version, rows, rowsBefore(version), false);
    expect(newestOf(rows)).toMatchObject(headsOf(rows));
    checkWordIndexes(path, false);
    expect(stampOf(path)).toBe(CURRENT_SCHEMA_VERSION);
    // Indexes over large tables are swapped by the first write; every table and column is there
    // from the open.
    expect(tablesOf(shapeOf(path))).toEqual(tablesOf(shapeOf(fresh)));
    writeTo(path);
    expect(shapeOf(path)).toEqual(shapeOf(fresh));
  });

  it.each(FILES)('%s keeps every row it had once the writes after it have finished the upgrade', (version) => {
    const path = restore(version);
    const unfinished = (): unknown[] =>
      (sqliteRows(path) as Row[]).filter(({ table, row }) => table === 'memory_head' && !String(row.upgrade_cursor ?? 'done').startsWith('done'));
    let writes = 0;
    do writeTo(path);
    while (unfinished().length > 0 && ++writes < 20);
    expect(unfinished()).toEqual([]);
    // The times of old events are filled in by then, and the watermark has moved on with the writes.
    const old = upgraded(version, rowsBefore(version))
      .filter(({ table }) => table !== 'projection_watermarks')
      .map(({ table, row: { recorded_at: _filled, ...row } }) => ({ table, row }));
    const rows = sqliteRows(path) as Row[];
    // What a caller took back stays out of the copies that 5.1.0 wrote later; nothing else changes.
    const takenBack = new Set(old.filter(({ row }) => row.retired_reason === 'caller').map(({ row }) => row.fact));
    expect(apart(rows, old).lost.filter(({ table, row }) => table !== 'knowledge_memory' || !takenBack.has(row.fact))).toEqual([]);
    expect(rows.filter(({ table, row }) => table === 'knowledge_memory' && takenBack.has(row.fact) && row.retired_at === null)).toEqual([]);
    checkWordIndexes(path);
  });

  it.each(FILES)('%s is not written to by the second open or the third', (version) => {
    const path = restore(version);
    open(path);
    const watcher = new Database(path);
    // Changes with every commit of another connection.
    const commits = () => watcher.pragma('data_version', { simple: true });
    const before = commits();
    open(path);
    open(path);
    expect(commits()).toBe(before);
    watcher.close();
  });

  it.each(FILES)('%s is whole after a kill before any statement of its upgrade', (version) => {
    const path = restore(version);
    const [shape, old] = [shapeOf(path), sqliteRows(path)];
    // What a kill leaves is what is on the disk at that moment.
    const images: string[] = [];
    const takeImage = (): void => {
      images.push(join(work, `${version}-killed-${images.length}.db`));
      image(path, images.at(-1)!);
    };
    // Every write goes through one of these two, BEGIN and COMMIT included.
    const statement = Object.getPrototypeOf(inFile(path, (db) => db.prepare('SELECT 1'))) as object;
    for (const [target, method] of [[Database.prototype, 'exec'], [statement, 'run']] as unknown as Array<[Methods, string]>) {
      const real = target[method];
      vi.spyOn(target, method).mockImplementation(function (this: unknown, ...args) {
        takeImage();
        return real.apply(this, args);
      });
    }
    try {
      open(path);
    } finally {
      vi.restoreAllMocks();
    }

    const whole = countsOf(path);
    const seen = new Set<string>();
    let unstamped = 0;
    for (const killed of images) {
      const onDisk = [killed, `${killed}-wal`].map((file) => (existsSync(file) ? readFileSync(file).toString('base64') : '')).join();
      const committed = stampOf(killed) === CURRENT_SCHEMA_VERSION;
      if (!committed) unstamped += 1;
      if (seen.has(onDisk)) continue;
      seen.add(onDisk);
      // All of the schema upgrade or none of it.
      if (!committed) expect([shapeOf(killed), sqliteRows(killed)]).toEqual([shape, old]);
      open(killed);
      expect(countsOf(killed)).toEqual(whole);
      expectUpgraded(version, sqliteRows(killed), rowsBefore(version), false);
      checkWordIndexes(killed, false);
    }
    // Kills before the commit: at BEGIN, at the statements of the upgrade and at COMMIT.
    expect(unstamped).toBeGreaterThan(5);
  });

  it.each(FILES)('%s can go back to 5.1.0, which finds and changes what is there, and come forward again', (version) => {
    // The tables, indexes and triggers that 5.1.0 makes when it opens a file, where they are missing.
    const made = inFile(restore('5.1.0'), (db) =>
      db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB '*_fts_*' AND name NOT GLOB 'sqlite_*' ORDER BY type <> 'table'").pluck().all() as string[]);
    const path = restore(version);
    writeTo(path);
    const scope = { tenant_id: 'acme', system_id: 'support', scope_id: 'billing' };
    const learn = (fact: string) => {
      const store = createSQLiteAdapterWithEmbeddings(path);
      const { id } = store.insertKnowledgeMemory({ ...scope, fact, fact_type: 'reference', source: 'manual', confidence: 'high', knowledge_state: 'trusted' });
      store.insertPlaybook({ ...scope, title: fact, description: 'd', instructions: 'i', status: 'active' });
      store.close();
      return id;
    };
    const [first, second] = [learn('zebra one'), learn('zebra two')];
    inFile(path, (db) => {
      db.exec('UPDATE schema_meta SET schema_version = 22');
      for (const sql of made) db.exec(sql.replace(/^CREATE (VIRTUAL TABLE|TABLE|UNIQUE INDEX|INDEX|TRIGGER) (IF NOT EXISTS )?/i, 'CREATE $1 IF NOT EXISTS '));
      const found = (index: string) => db.prepare(`SELECT rowid FROM ${index} WHERE ${index} MATCH 'zebra' ORDER BY rowid`).pluck().all();
      expect(found('knowledge_memory_fts')).toEqual([first, second]);
      expect(found('playbooks_fts')).toHaveLength(2);
      db.prepare('UPDATE knowledge_memory SET access_count = access_count + 1 WHERE id = ?').run(second);
      db.prepare('UPDATE knowledge_memory SET retired_at = 1 WHERE id = ?').run(first);
      db.prepare("UPDATE knowledge_memory SET fact = 'zebra three' WHERE id = ?").run(second);
      for (const index of ['knowledge_memory_fts', 'playbooks_fts']) db.exec(`INSERT INTO ${index}(${index}, rank) VALUES ('integrity-check', 1)`);
    });
    const store = createSQLiteAdapterWithEmbeddings(path);
    const facts = () => store.searchKnowledge(scope, 'zebra').map(({ item }) => item.fact);
    expect(facts()).toEqual(['zebra three']);
    store.insertTurn({ ...scope, session_id: 'planning', actor: 'sam', role: 'user', content: 'zebra' });
    expect(facts()).toEqual(['zebra three']);
    store.close();
    checkWordIndexes(path);
    open(fresh);
    expect(shapeOf(path)).toEqual(shapeOf(fresh));
  });

  it('that went back to 5.1.0 has the events of both in one order again', () => {
    const path = restore(WENT_BACK);
    const heads = () => headsOf(sqliteRows(path));
    const newest = () => newestOf(sqliteRows(path));
    // 5.1.0 keeps no time of recording and moves no head.
    const late = eventsOf(sqliteRows(path)).filter((event) => event.recorded_at === null);
    expect(late.length).toBeGreaterThan(50);
    expect(heads()).not.toEqual(newest());

    const scope = { tenant_id: 'acme', system_id: 'support', scope_id: 'billing' };
    const store = createSQLiteAdapterWithEmbeddings(path);
    try {
      expect(heads()).toEqual(newest());
      const cut = Math.max(...late.map((event) => event.created_at as number));
      expect(store.resolveCut!(scope, cut)).toMatchObject({ exact: false, reason: expect.any(String) });
      store.insertTurn({ ...scope, session_id: 'planning', actor: 'sam', role: 'user', content: 'back again' });
      // The write also gives old facts their belief rows, which are logged after the turn.
      expect(store.listMemoryEvents(scope, { limit: 500 }).events.findLast(({ event_type }) => event_type === 'turn.created')).toMatchObject({ recorded_at: expect.any(Number) });
      expect(heads()).toEqual(newest());
    } finally {
      store.close();
    }
  });
});

/** The columns, indexes and triggers of a schema, by name. Indexes of vectors are made for the lengths in use. */
async function postgresShape(pool: Pool, schema: string): Promise<unknown[]> {
  const { rows } = await pool.query(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = $1
     UNION SELECT indexname FROM pg_indexes WHERE schemaname = $1
     UNION SELECT trigger_name FROM information_schema.triggers WHERE trigger_schema = $1
     ORDER BY name`,
    [schema],
  );
  return rows.map(({ name }) => name as string).filter((name) => !name.startsWith('emb_hnsw_'));
}

/** A schema of its own, empty or holding a dump, gone afterwards. */
async function inSchema(name: string, dump: string | null, use: (pool: Pool, schema: string) => Promise<void>): Promise<void> {
  const { default: pg } = await import('pg');
  const schema = `${name.replaceAll(/\W/g, '_')}_${process.pid}`;
  const pool = new pg.Pool({ connectionString: process.env.POSTGRES_TEST_URL, options: `-c search_path=${schema},public` });
  try {
    await ensurePgVectorExtension(pool);
    await pool.query(`CREATE SCHEMA ${schema}`);
    if (dump) await pool.query(unpack(`postgres-${dump}.sql.gz`).toString('utf8'));
    await use(pool, schema);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
}

const STATEMENTS = /(?:--.*|\$\$[^]*?\$\$|'[^']*'|[^;$'-]|-(?!-))+;/g;

/** A pool for one migration, whose connection the server ends before statement `stopAt`, as a kill would. */
function killedAt(pool: Pool, stopAt: number) {
  let next = 0;
  let committed = false;
  let held: PoolClient | undefined;
  const connect = async () => {
    const client: PoolClient = await pool.connect();
    held = client;
    client.on('error', () => undefined);
    return {
      release: () => {
        held = undefined;
        client.release(next > stopAt);
      },
      query: async (sql: string, values?: unknown[]) => {
        let result;
        for (const statement of sql.match(STATEMENTS) ?? [sql]) {
          if (next++ === stopAt) await client.query('SELECT pg_terminate_backend(pg_backend_pid())');
          result = await client.query(statement, values);
          committed ||= /^\s*COMMIT\b/i.test(statement);
        }
        return result;
      },
    };
  };
  return {
    pool: { connect } as unknown as Pool,
    reached: () => next > stopAt,
    committed: () => committed,
    /** Whether the client was never given back. Gives it back, or ending the pool would wait for ever. */
    leftOut: (): boolean => {
      const leaked = held !== undefined;
      held?.release(true);
      return leaked;
    },
  };
}

/** In both databases of 5.1.0 its caller retired the decision for PostgreSQL that turn 4 had stated. */
async function expectNotRepeated(store: AsyncStorageAdapter): Promise<void> {
  const scope = { tenant_id: 'acme', system_id: 'support', scope_id: 'billing' };
  const question = 'Which database did we decide to use for the billing service?';
  const recalled = async () => (await buildMemoryContext(store, scope, { relevanceQuery: question })).recall!.statements.map(({ text }) => text).join();
  expect((await store.getTurnById(4))?.content).toContain('PostgreSQL');
  const before = await recalled();
  expect(before).not.toContain('PostgreSQL');
  const said = 'We decided to use PostgreSQL for the billing service after all.';
  await store.insertTurn({ ...scope, session_id: 'later', actor: 'sam', role: 'user', content: said });
  expect(await recalled()).toBe([...(before ? [before] : []), said].join());
}

/** What 5.1.0 showed of its facts is shown still, whatever is asked. */
async function expectSeen(store: AsyncStorageAdapter): Promise<void> {
  const scope = { tenant_id: 'acme', system_id: 'support', scope_id: 'billing' };
  const relevanceQuery = 'Which train goes to Bergen tonight?';
  const trusted = (await store.getActiveKnowledgeMemory(scope)).filter((fact) => fact.knowledge_state === 'trusted');
  expect(trusted.map(({ fact }) => fact)).toEqual(expect.arrayContaining(['The system must not store card numbers', 'Invoices are exported as CSV.']));
  const prompt = formatContextForPrompt(await buildMemoryContext(store, scope, { relevanceQuery }));
  expect(trusted.filter(({ fact }) => !prompt.includes(fact))).toEqual([]);
}

/** What was said before the caller of 5.1.0 retired a fact does not bring it back, and what is said later does. */
async function expectLearnedAgain(store: AsyncStorageAdapter): Promise<void> {
  const scope = { tenant_id: 'acme', system_id: 'support', scope_id: 'billing' };
  const active = async () => (await store.getActiveKnowledgeMemory(scope)).filter(({ fact }) => /postgresql/i.test(fact));
  const [turn, before] = [(await store.getTurnById(4))!, (await active()).length];
  const read = async ({ id, session_id, content }: Turn) => {
    const summary = await store.insertWorkingMemory({
      ...scope, session_id, summary: content, key_entities: [], topic_tags: [],
      turn_id_start: id, turn_id_end: id, turn_count: 1, compaction_trigger: 'manual',
    });
    await extractKnowledge(store, summary.id, scope, createRegexExtractor());
  };
  await read(turn);
  expect(await active()).toHaveLength(before);
  const { session_id, actor, role, content } = turn;
  await read(await store.insertTurn({ ...scope, session_id, actor, role, content }));
  expect(await active()).toHaveLength(before + 1);
}

/** What 5.1.0 left of the facts it was taught, after so many months of its maintenance. */
const maintained = (dumped('maintained-by-5.1.0') as { months: number; row: Row['row'] }[]).map(({ months, row: { id: _, ...row } }) =>
  ({ ...row, tenant_id: 'acme', system_id: 'support', scope_id: `after-${months}-months` }) as Row['row'] & { scope_id: string; fact: string });

/** 5.1.0 stopped trusting facts for their age alone, and went on showing them. */
async function expectStillShown(store: AsyncStorageAdapter): Promise<void> {
  try {
    for (const scope_id of new Set(maintained.map((row) => row.scope_id))) {
      const facts = maintained.filter((row) => row.scope_id === scope_id);
      const scope = { tenant_id: 'acme', system_id: 'support', scope_id };
      let now = Math.max(...facts.map((row) => Number(row.last_verified_at))) * 1000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const memory = createMemoryManager({
        ...{ asyncAdapter: store, scope, sessionId: 'later', closeAdapter: false, autoCompact: false },
        ...{ extractor: createRegexExtractor(), summarizer: async () => ({ summary: 'None.', key_entities: [], topic_tags: [] }) },
      });
      for (let month = 1; month <= 12; month += 1) {
        now += 30 * 86_400_000;
        expect((await memory.runMaintenance({ maxActiveKnowledgeItems: 1 })).retiredKnowledgeIds, `month ${month}`).toEqual([]);
      }
      const states = (rows: { fact: string; knowledge_state?: unknown }[]) => rows.map((row) => `${row.fact} ${row.knowledge_state}`).sort();
      expect(states(await store.getActiveKnowledgeMemory(scope))).toEqual(states(facts));
      for (const { fact } of facts) {
        expect((await memory.search(fact)).knowledge.map(({ item }) => item.fact)).toContain(fact);
      }
      await memory.close();
    }
  } finally {
    vi.restoreAllMocks();
  }
}

it('what 5.1.0 no longer trusted for its age stays in sight for a year of maintenance', async () => {
  const path = restore('5.1.0');
  inFile(path, (db) => {
    for (const row of maintained) {
      db.prepare(`INSERT INTO knowledge_memory (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => '?').join()})`).run(...Object.values(row));
    }
  });
  const store = createSQLiteAdapterWithEmbeddings(path);
  await expectStillShown(wrapSyncAdapter(store));
  store.close();
});

it('what the caller of 5.1.0 retired is not said again, until a person does', async () => {
  const store = createSQLiteAdapterWithEmbeddings(restore('5.1.0'));
  await expectNotRepeated(wrapSyncAdapter(store));
  store.close();
});

it('what 5.1.0 believed is in the prompt, also for a question that shares no word with it', async () => {
  const store = createSQLiteAdapterWithEmbeddings(restore('5.1.0'));
  await expectSeen(wrapSyncAdapter(store));
  store.close();
});

it('what the caller of 5.1.0 retired is learned again when somebody says it again', async () => {
  const store = createSQLiteAdapterWithEmbeddings(restore('5.1.0'));
  await expectLearnedAgain(wrapSyncAdapter(store));
  store.close();
});

describe.skipIf(!POSTGRES_ENABLED)('a released Postgres database', { timeout: 120_000 }, () => {
  it('does not say again what the caller of 5.1.0 retired, until a person does', async () => {
    await inSchema('retired_510', '5.1.0', async (pool) => {
      await migratePostgres(pool);
      await expectNotRepeated(createPostgresAdapter(pool));
    });
  });

  it('shows what 5.1.0 believed, also for a question that shares no word with it', async () => {
    await inSchema('seen_510', '5.1.0', async (pool) => {
      await migratePostgres(pool);
      await expectSeen(createPostgresAdapter(pool));
    });
  });

  it('keeps in sight for a year of maintenance what 5.1.0 no longer trusted for its age', async () => {
    await inSchema('maintained_510', '5.1.0', async (pool) => {
      for (const row of maintained) {
        const values = Object.values({ ...row, is_negated: row.is_negated === 1 });
        await pool.query(`INSERT INTO knowledge_memory (${Object.keys(row).join()}) VALUES (${values.map((_, i) => `$${i + 1}`).join()})`, values);
      }
      await migratePostgres(pool);
      await expectStillShown(createPostgresAdapter(pool));
    });
  });

  it('learns again what the caller of 5.1.0 retired when somebody says it again', async () => {
    await inSchema('relearned_510', '5.1.0', async (pool) => {
      await migratePostgres(pool);
      await expectLearnedAgain(createPostgresAdapter(pool));
    });
  });

  it.each(DUMPS)('%s is upgraded with every row it had and no other, to the names of a new one', async (version) => {
    await inSchema(`upgraded_${version}`, version, async (pool, schema) => {
      await migratePostgres(pool);

      const after: Row[] = await postgresRows(pool, schema);
      expectUpgraded(version, after, dumped(`postgres-${version}`) as Row[]);
      expect(headsOf(after)).toEqual(newestOf(after));
      for (const kind of ['fact', 'turn'] as const) {
        const { held, wanted } = await postgresIndexOf(pool, kind);
        expect(held).toEqual(wanted);
      }

      await inSchema(`new_${version}`, null, async (other, fresh) => {
        await migratePostgres(other);
        expect(await postgresShape(pool, schema)).toEqual(await postgresShape(other, fresh));
      });

      const facts = after.filter(({ table, row }) => table === 'knowledge_memory' && row.retired_at === null).map(({ row }) => row);
      expect(facts.length).toBeGreaterThan(5);
      expect(facts.every((fact) => (fact.verification_notes === NEVER_JUDGED) === (version === '2.0.0'))).toBe(true);
      if (version !== '2.0.0') return;

      // Years later nobody has judged them still, and maintenance leaves them.
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 365 * 86_400_000);
      const store = createPostgresAdapter(pool);
      try {
        for (const { tenant_id, system_id, workspace_id, scope_id } of facts as never[]) {
          expect((await runMaintenance(store, { tenant_id, system_id, workspace_id, scope_id })).retiredKnowledgeIds).toEqual([]);
        }
      } finally {
        vi.restoreAllMocks();
      }
    });
  });

  it.each(DUMPS)('%s is not written to by the second migration', async (version) => {
    await inSchema(`again_${version}`, version, async (pool) => {
      await migratePostgres(pool);
      const client = await pool.connect();
      try {
        await client.query('SET default_transaction_read_only = on');
        const unable = { connect: async () => ({ query: client.query.bind(client), release: () => undefined }) } as unknown as Pool;
        await migratePostgres(unable);
        await migratePostgres(unable);
      } finally {
        client.release(true);
      }
    });
  });

  // Each kill replays the statements before it, and a step may have more than a hundred.
  it.each(DUMPS)('%s is as it was, or needs only the next run, after a kill before any statement of its migration', { timeout: 1_800_000 }, async (version) => {
    await inSchema(`killed_${version}`, version, async (pool, schema) => {
      const state = async () => [await postgresShape(pool, schema), await postgresRows(pool, schema)];
      const before = await state();
      let kills = 0;
      for (; ; kills += 1) {
        const attempt = killedAt(pool, kills);
        const failure = await migratePostgres(attempt.pool).then(() => null, (error: Error) => error);
        expect(attempt.leftOut(), `kill ${kills} left the client out of the pool`).toBe(false);
        if (!attempt.reached()) {
          expect(failure).toBeNull();
          break;
        }
        if (!attempt.committed()) {
          expect(failure?.message).toMatch(/terminat/i);
          expect(await state()).toEqual(before);
          continue;
        }
        // What was committed stays, the next run does the rest, and the next kill starts from the dump again.
        await migratePostgres(pool);
        expectUpgraded(version, await postgresRows(pool, schema), dumped(`postgres-${version}`) as Row[]);
        await pool.query(`DROP SCHEMA ${schema} CASCADE; CREATE SCHEMA ${schema}`);
        await pool.query(unpack(`postgres-${version}.sql.gz`).toString('utf8'));
      }
      expect(kills).toBeGreaterThan(5);
    });
  });

  it('that went back to 5.1.0 catches up as this version writes to it', async () => {
    await inSchema('caught_up', WENT_BACK, async (pool) => {
      await migratePostgres(pool);
      const waiting = async () => {
        const { rows } = await pool.query(
          `SELECT COUNT(*)::int AS n FROM knowledge_memory k WHERE tenant_id = 'acme' AND NOT EXISTS (
             SELECT 1 FROM belief_node b WHERE b.kind = 'claim' AND b.ref_kind = 'fact' AND b.ref_id = k.id AND b.tenant_id = k.tenant_id)`,
        );
        return rows[0].n;
      };
      expect(await waiting()).toBeGreaterThan(0);
      const turn = { tenant_id: 'acme', system_id: 'support', scope_id: 'billing', session_id: 'later', actor: 'sam', role: 'user' } as const;
      await createPostgresAdapter(pool).insertTurn({ ...turn, content: 'Good morning.' });
      expect(await waiting()).toBe(0);
    });
  });

  it('that went back to 5.1.0 has every event of both ordered and dated', async () => {
    await inSchema('went_back', WENT_BACK, async (pool) => {
      await migratePostgres(pool);
      const { rows } = await pool.query(
        `SELECT tenant_id, COUNT(*) FILTER (WHERE recorded_at IS NULL)::int AS undated, MAX(event_id) = (SELECT last_event_id FROM memory_head h WHERE h.tenant_id = e.tenant_id) AS headed
         FROM memory_event_log e GROUP BY tenant_id ORDER BY tenant_id`,
      );
      expect(rows).toEqual([{ tenant_id: 'acme', undated: 0, headed: true }, { tenant_id: 'globex', undated: 0, headed: true }]);
    });
  });
});
