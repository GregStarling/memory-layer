#!/usr/bin/env node
// Times a context and a search on Postgres, checks that a search finds what SQLite finds, and
// measures what vector search finds. See README.md.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { generate, GENERATOR_VERSION } from './generate.mjs';
import { clock, goOffline, HISTORY_END, loadDist, rng, SCOPE, variedQuery } from './lib.mjs';

const { values: args } = parseArgs({
  options: {
    dist: { type: 'string', default: fileURLToPath(new URL('../../dist', import.meta.url)) },
    url: { type: 'string', default: process.env.MEMORY_DATABASE_URL },
    sizes: { type: 'string', default: '10000,100000' },
    samples: { type: 'string', default: '200' },
    vectors: { type: 'string', default: '100000' },
    cache: { type: 'string', default: path.join(os.tmpdir(), 'memory-layer-scale') },
  },
});
if (!args.url) throw new Error('Say which database to use with --url or MEMORY_DATABASE_URL.');
goOffline();
const dist = path.resolve(args.dist);
const require = createRequire(path.join(dist, 'index.js'));
const [Database, { Pool }] = [require('better-sqlite3'), require('pg')];
const load = (file) => import(pathToFileURL(path.join(dist, 'adapters/postgres', file)).href);
const { createPostgresAdapter, createPostgresEmbeddingAdapter, migratePostgres } =
  await load('index.js');
const samples = Number(args.samples);

const spread = (times) => {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (share) => Number(sorted[Math.ceil(sorted.length * share) - 1].toFixed(1));
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
};
async function timed(count, work) {
  const times = [];
  for (let i = 0; i < count; i += 1) {
    const start = performance.now();
    await work(i);
    times.push(performance.now() - start);
  }
  return spread(times);
}

/** Runs the body with a pool on a schema of its own. */
async function inSchema(body) {
  const schema = `scale_${process.pid}_${Date.now()}`;
  const options = `-c search_path=${schema},public`;
  const pool = new Pool({ connectionString: args.url, max: 4, options });
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await migratePostgres(pool);
    return await body(pool, schema);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
}

/** Copies what both stores have. Beliefs and words are left out: each store makes its own. */
async function copy(file, pool, schema) {
  const db = new Database(file, { readonly: true });
  const { rows } = await pool.query(
    `SELECT table_name AS name, json_object_agg(column_name, data_type) AS columns
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name !~ '^(belief|word|schema)_' GROUP BY 1`,
    [schema],
  );
  const tables = new Map(rows.map(({ name, columns }) => [name, columns]));
  // In the order in which SQLite made them, so that what a row refers to is there before it.
  const names = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).pluck().all();
  for (const name of names.filter((name) => tables.has(name))) {
    const columns = tables.get(name);
    const held = db.pragma(`table_info(${name})`).filter((column) => column.name in columns);
    if (held.length === 0) continue;
    const list = held.map((column) => column.name);
    if (name === 'turns') list.push('status');
    const insert = `INSERT INTO ${name} (${list}) SELECT ${list}
      FROM json_populate_recordset(NULL::${name}, $1) ON CONFLICT DO NOTHING`;
    let batch = [];
    for (const row of db.prepare(`SELECT * FROM ${name}`).iterate()) {
      for (const column of list) {
        if (columns[column] === 'jsonb' && row[column]) row[column] = JSON.parse(row[column]);
      }
      if (name === 'turns') row.status = row.archived_at ? 'archived' : 'active';
      batch.push(row);
      if (batch.length === 2_000) await pool.query(insert, [JSON.stringify(batch.splice(0))]);
    }
    await pool.query(insert, [JSON.stringify(batch)]);
    const serial = `pg_get_serial_sequence('${name}', '${list[0]}')`;
    if (/^(id|event_id)$/.test(list[0]))
      await pool.query(`SELECT setval(${serial}, max(${list[0]})) FROM ${name}`);
  }
  db.close();
}

/** Words that most texts have, alone and around another one, so that very many texts score nearly alike. */
const common = (i) => {
  const [word] = variedQuery.hit(i).match(/\w{4,}/g);
  return ['the', `the ${word} for`, `for the ${word} of the and`][i % 3];
};

async function life(size) {
  fs.mkdirSync(args.cache, { recursive: true });
  const file = path.join(args.cache, `postgres-v${GENERATOR_VERSION}-${size}.db`);
  if (!fs.existsSync(file)) {
    await generate({ dist, dbPath: `${file}.part`, size });
    fs.renameSync(`${file}.part`, file);
  }
  clock.shift(HISTORY_END);
  return inSchema(async (pool, schema) => {
    await copy(file, pool, schema);
    const start = performance.now();
    await migratePostgres(pool);
    const indexing = Math.round(performance.now() - start);
    await pool.query('VACUUM ANALYZE');

    const api = await loadDist(dist);
    const adapter = createPostgresAdapter(pool);
    const memory = api.createMemory({
      ...{ adapter, scope: { ...SCOPE }, sessionId: 'bench', autoDetectWorkspace: false },
    });
    await timed(20, (i) => memory.getContext(variedQuery.hit(i)));
    const context = await timed(samples, (i) => memory.getContext(variedQuery.hit(i + 20)));
    const search = await timed(samples, (i) => adapter.searchKnowledge(SCOPE, variedQuery.hit(i)));
    const searchTurns = await timed(samples, (i) => adapter.searchTurns(SCOPE, variedQuery.hit(i)));
    const every = { limit: 20, activeOnly: false };
    const commonWords = await timed(samples / 4, (i) =>
      adapter.searchTurns(SCOPE, common(i), every),
    );

    const twin = `${file}.${process.pid}`;
    fs.copyFileSync(file, twin);
    const sqlite = api.createSQLiteAdapter(twin);
    let different = 0;
    let withOtherForms = 0;
    for (let i = 0; i < 60; i += 1) {
      for (const kind of ['searchKnowledge', 'searchTurns']) {
        const question = i % 4 === 3 ? common(i) : variedQuery.hit(i * 7);
        const asked = [SCOPE, question, { limit: 50, activeOnly: i % 2 === 0 }];
        const [one, other] = [sqlite[kind](...asked), await adapter[kind](...asked)].map((hits) =>
          hits.map(({ item, rank }) => [item.id, rank]),
        );
        // Behind the hits of SQLite come those that only have another form of a word.
        different += Number(JSON.stringify(one) !== JSON.stringify(other.slice(0, one.length)));
        withOtherForms += Number(other.length > one.length);
      }
    }
    sqlite.close();
    for (const end of ['', '-wal', '-shm']) fs.rmSync(twin + end, { force: true });
    return {
      ...{ size, indexing, getContext: context, search, searchTurns, commonWords },
      ...{ differencesFromSQLite: different, withOtherForms },
    };
  });
}

/** A tenant with 10 vectors beside one with many, which lie in 1,000 groups. */
async function vectors(count, dimensions = 384) {
  const random = rng(7);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const list = (make) => Array.from({ length: dimensions }, make);
  const centres = Array.from({ length: 1_000 }, () => list(gauss));
  const vector = () => {
    const centre = centres[Math.floor(random() * centres.length)];
    return centre.map((value) => value + gauss());
  };
  return inSchema(async (pool) => {
    const store = createPostgresEmbeddingAdapter(pool);
    const scopeOf = (tenant_id) => ({ ...SCOPE, tenant_id });
    for (const [tenant, many] of [
      ['large', count],
      ['small', 10],
    ]) {
      for (let done = 0; done < many; done += 1_000) {
        const some = Array.from({ length: Math.min(1_000, many - done) }, () => `[${vector()}]`);
        await pool.query(
          `WITH given AS (SELECT row_number() OVER () AS place, v FROM unnest($2::text[]) AS v),
           facts AS (
             INSERT INTO knowledge_memory (tenant_id, system_id, workspace_id, scope_id, fact, fact_type, source)
             SELECT $1, '${SCOPE.system_id}', 'default', '${SCOPE.scope_id}', 'a fact', 'reference', 'manual' FROM given RETURNING *
           ), numbered AS (SELECT *, row_number() OVER (ORDER BY id) AS place FROM facts)
           INSERT INTO knowledge_embeddings (knowledge_memory_id, tenant_id, system_id, workspace_id, scope_id, embedding, dimensions)
           SELECT id, tenant_id, system_id, workspace_id, scope_id, v::vector, ${dimensions}
           FROM numbered JOIN given USING (place)`,
          [tenant, some],
        );
      }
    }
    const { id } = await createPostgresAdapter(pool).insertKnowledgeMemory({
      ...{ ...SCOPE, fact: 'first', fact_type: 'reference', source: 'manual', confidence: 'high' },
    });
    await store.storeEmbedding(id, Float32Array.from(vector())); // makes the index
    await pool.query('ANALYZE');
    let right = 0;
    let fewest = 10;
    const questions = Array.from({ length: 50 }, () => Float32Array.from(vector()));
    const search = await timed(questions.length, async (i) => {
      const options = { limit: 8, minSimilarity: -1 };
      questions[i].found = await store.findSimilar(scopeOf('large'), questions[i], options);
    });
    for (const question of questions) {
      const { rows } = await pool.query(
        `SELECT knowledge_memory_id AS id FROM knowledge_embeddings WHERE tenant_id = 'large'
         ORDER BY (embedding <=> $1::vector) + 0 LIMIT 8`,
        [`[${question}]`],
      );
      const nearest = new Set(rows.map((row) => Number(row.id)));
      right += question.found.filter((hit) => nearest.has(hit.knowledgeMemoryId)).length;
      const options = { limit: 10, minSimilarity: -1 };
      const small = await store.findSimilar(scopeOf('small'), question, options);
      fewest = Math.min(fewest, small.length);
    }
    return {
      vectors: count,
      recallAt8: right / (8 * questions.length),
      smallTenantGets: fewest,
      search,
    };
  });
}

const probe = new Pool({ connectionString: args.url, max: 1 });
const { rows } = await probe.query(
  `SELECT name, setting FROM pg_settings WHERE name IN ('server_version', 'fsync', 'synchronous_commit', 'full_page_writes')`,
);
await probe.end();
console.log(Object.fromEntries(rows.map(({ name, setting }) => [name, setting])));
for (const size of args.sizes.split(',').filter(Boolean)) console.log(await life(Number(size)));
if (Number(args.vectors) > 0) console.log(await vectors(Number(args.vectors)));
