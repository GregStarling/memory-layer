/**
 * The three stores. `options` is what `createMemory` takes, and `tables` reads every row that is
 * held, by table: of a database through a connection of its own, not through the library.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startClock } from '../../evals/agent-life/clock.mjs';
import { scopeOf } from './life.mjs';
import { AGENTS } from './world.mjs';

const EVERYTHING = 1e9;

/** The library of a build. `postgres` is its adapters/postgres module, where that is asked for. */
export async function loadLibrary({ dist, kind }) {
  const load = (file) => import(pathToFileURL(path.resolve(dist, file)).href);
  return {
    library: await load('index.js'),
    postgres: kind === 'postgres' ? await load('adapters/postgres/index.js') : undefined,
  };
}

/** A store made on the first day of the plan: it has no past before that. */
export async function startStore({ library, postgres }, { kind, folder, name, url }, { plan }) {
  startClock(plan[0].at * 1000);
  if (kind === 'memory') return memoryStore(library);
  if (kind === 'sqlite') return sqliteStore(library, folder, name);
  return postgresStore(postgres, url, name);
}

function memoryStore(library) {
  const adapter = library.createInMemoryAdapter();
  const scopes = AGENTS.map(scopeOf);
  return {
    name: 'in-memory',
    adapter,
    options: { adapter },
    async tables() {
      const beliefs = (request) => adapter.readBeliefs(request, scopes[0]);
      const nodes = beliefs({ op: 'page', after: 0, limit: EVERYTHING });
      const out = nodes.map(({ node_id: id }) => id);
      const ofAll = (list) => scopes.flatMap(list);
      return new Map([
        ['knowledge_memory', ofAll((scope) => adapter.getKnowledgeByTimeRange(scope, {}))],
        [
          'memory_event_log',
          ofAll((scope) => adapter.listMemoryEvents(scope, { limit: EVERYTHING }).events),
        ],
        ['belief_node', nodes],
        ['belief_support', beliefs({ op: 'supports', out })],
        ['belief_head', [beliefs({ op: 'head' })]],
      ]);
    },
    bytes: async () => null,
    async close() {
      adapter.close();
    },
  };
}

async function sqliteStore(library, folder, name) {
  const { default: Database } = await import('better-sqlite3');
  const file = path.join(folder, `${name}.db`);
  const adapter = library.createSQLiteAdapter(file);
  const open = () => new Database(file, { readonly: true });
  return {
    name: 'SQLite',
    adapter,
    options: { adapter },
    async tables() {
      const db = open();
      // The words of the search index cannot be listed.
      const names = db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name NOT GLOB '*_words' AND name NOT GLOB '*_fts*'`,
        )
        .pluck()
        .all();
      const tables = new Map(
        names.map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]),
      );
      db.close();
      return tables;
    },
    async bytes() {
      const db = open();
      const [pages, size] = ['page_count', 'page_size'].map((name) =>
        db.pragma(name, { simple: true }),
      );
      db.close();
      return pages * size;
    },
    /** Beside the file, as it is now. */
    async copyAs(copy) {
      const db = open();
      db.prepare('VACUUM INTO ?').run(path.join(folder, `${copy}.db`));
      db.close();
    },
    /** The only place where a row is written by hand: a conclusion that fell stands again. */
    async spoil(id) {
      const db = new Database(file);
      const stand = "SET retired_at = NULL, knowledge_state = 'provisional'";
      db.prepare(`UPDATE knowledge_memory ${stand} WHERE id = ?`).run(id);
      db.close();
    },
    async close() {
      adapter.close();
    },
  };
}

async function makeSchema(postgres, pool, schema) {
  await pool.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await pool.query(`CREATE SCHEMA "${schema}"`);
  for (const clock of ['now', 'clock_timestamp']) {
    await pool.query(
      `CREATE FUNCTION "${schema}".${clock}() RETURNS timestamptz LANGUAGE sql
       AS $$ SELECT to_timestamp(current_setting('demo.now')::float8) $$`,
    );
  }
  await postgres.migratePostgres(pool);
}

/**
 * In a schema of its own, which goes with it. The server dates its log itself, so it has to be told
 * of the simulated clock.
 */
async function postgresStore(postgres, url, name) {
  const { default: pg } = await import('pg');
  class Client extends pg.Client {
    async query(...args) {
      if (this.told !== Date.now()) {
        this.told = Date.now();
        await super.query(`SET demo.now = '${this.told / 1000}'`);
      }
      return super.query(...args);
    }
  }
  const schema = `demo_${process.pid}_${name}`;
  const options = `-c search_path=${schema},pg_catalog,public -c client_min_messages=warning`;
  const pool = new pg.Pool({ connectionString: url, max: 4, options, Client });
  const close = async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  };
  try {
    await makeSchema(postgres, pool, schema);
  } catch (error) {
    await close();
    throw error;
  }
  const adapter = postgres.createPostgresAdapter(pool);
  return {
    name: 'Postgres',
    adapter,
    options: { asyncAdapter: adapter },
    async tables() {
      const { rows } = await pool.query('SELECT tablename FROM pg_tables WHERE schemaname = $1', [
        schema,
      ]);
      const tables = new Map();
      for (const { tablename } of rows) {
        tables.set(tablename, (await pool.query(`SELECT * FROM "${tablename}"`)).rows);
      }
      return tables;
    },
    async bytes() {
      const { rows } = await pool.query(
        `SELECT sum(pg_total_relation_size(oid))::float8 AS bytes FROM pg_class
         WHERE relnamespace = $1::regnamespace AND relkind = 'r'`,
        [schema],
      );
      return rows[0].bytes;
    },
    close,
  };
}

export const digestOf = (lines) =>
  createHash('sha256')
    .update([...lines].sort().join('\n'))
    .digest('hex')
    .slice(0, 12);

/** One digest for all rows of all tables, in whatever order they come. */
export const digestOfTables = (tables) =>
  digestOf(
    [...tables].map(
      ([name, rows]) => `${name} ${digestOf(rows.map((row) => JSON.stringify(row)))}`,
    ),
  );
