/** The three stores, each counting what the library asks of it. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Some operations need a synchronous store, and say so on Postgres. */
export const isUnavailable = (error) => error.code === 'not_implemented';

const rowsIn = (reply) => (Array.isArray(reply) ? reply.length : Array.isArray(reply?.items) ? reply.items.length : reply == null ? 0 : 1);

/** An adapter whose calls are counted: of a belief program every request, of the rest every call. */
function counted(adapter, work) {
  const count = (reply) => {
    work.requests += 1;
    work.rows += rowsIn(reply);
    return reply;
  };
  function* watched(program) {
    const running = program();
    let step = running.next();
    while (!step.done) {
      let reply;
      try {
        reply = yield step.value;
      } catch (error) {
        step = running.throw(error);
        continue;
      }
      step = running.next(count(reply));
    }
    return step.value;
  }
  return new Proxy(adapter, {
    get(target, name) {
      const member = target[name];
      if (typeof member !== 'function') return member;
      if (name === 'runBeliefProgram') return (program, scope) => member.call(target, () => watched(program), scope);
      if (name === 'transaction') return member.bind(target);
      return (...args) => {
        const reply = member.apply(target, args);
        return reply instanceof Promise ? reply.then(count) : count(reply);
      };
    },
  });
}

/** `adapter` is always asynchronous; `options` are what `createMemory` takes. `wrap` is for a synchronous one. */
function open(name, { adapter, wrap, inside, reopen, close = () => {} }) {
  const work = { requests: 0, rows: 0 };
  return {
    name,
    ...connect(adapter),
    /** The requests and rows since the last call, and what the database counted inside. */
    work() {
      const since = { ...work, ...(inside && { inside: inside() }) };
      Object.assign(work, { requests: 0, rows: 0 });
      return since;
    },
    /** Closes the store and opens it again, where it outlives its process. */
    async reopen() {
      if (!reopen) return false;
      Object.assign(this, connect(await reopen()));
      return true;
    },
    close,
  };

  function connect(raw) {
    const embeddings = raw.embeddings && { embeddingAdapter: raw.embeddings };
    const watched = counted(raw, work);
    return wrap
      ? { adapter: wrap(watched), options: { adapter: watched, ...embeddings } }
      : { adapter: watched, options: { asyncAdapter: watched, ...embeddings } };
  }
}

export function memoryStore(library) {
  return open('memory', { adapter: library.createInMemoryAdapterWithEmbeddings(), wrap: library.wrapSyncAdapter });
}

/** `inside` gives the work of SQLite itself since its last call, as countWork of benchmarks/scale does. */
export function sqliteStore(library, inside) {
  const folder = mkdtempSync(join(tmpdir(), 'infection-'));
  const path = join(folder, 'memory.db');
  let adapter = library.createSQLiteAdapterWithEmbeddings(path);
  return {
    ...open('sqlite', {
      adapter,
      inside,
      wrap: library.wrapSyncAdapter,
      reopen() {
        adapter.close();
        adapter = library.createSQLiteAdapterWithEmbeddings(path);
        return adapter;
      },
      close() {
        adapter.close();
        rmSync(folder, { recursive: true });
      },
    }),
    path,
  };
}

/** In a schema of its own, which goes with it. `postgres` is the library's adapters/postgres module. */
export async function postgresStore(postgres, schemaSql, connectionString) {
  const { default: pg } = await import('pg');
  const schema = `infection_${process.pid}_${process.hrtime.bigint()}`;
  const url = new URL(connectionString);
  const admin = new pg.Pool({ connectionString, max: 1 });
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector');
  await admin.query(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set('options', `-c search_path=${schema},public -c client_min_messages=warning`);
  let done = { statements: 0, rows: 0 };
  class Client extends pg.Client {
    query(...args) {
      const reply = super.query(...args);
      done.statements += 1;
      reply?.then?.(({ rows }) => (done.rows += rows?.length ?? 0), () => {});
      return reply;
    }
  }
  const inside = () => {
    const since = done;
    done = { statements: 0, rows: 0 };
    return since;
  };
  const pool = new pg.Pool({ connectionString: url.toString(), max: 4, Client });
  await pool.query(readFileSync(schemaSql, 'utf8'));
  const connect = () => postgres.createPostgresAdapter(pool);
  return open('postgres', {
    adapter: connect(),
    inside,
    reopen: connect,
    async close() {
      await pool.end();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    },
  });
}
