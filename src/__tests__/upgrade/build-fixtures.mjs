#!/usr/bin/env node
/**
 * Writes one populated database per released schema version, each by the code
 * of that release, with its rows beside it. schema-23 and schema-24 are each written
 * by the last commit of that schema, which no release had. One more, back-to-5.1.0, is
 * written by the checked out commit, stamped 22 again and then written to by 5.1.0,
 * which has to find and change what it finds there.
 *
 *   node src/__tests__/upgrade/build-fixtures.mjs                build fixtures/ anew
 *   node src/__tests__/upgrade/build-fixtures.mjs --check        open each fixture with its release and compare
 *   node src/__tests__/upgrade/build-fixtures.mjs --back <ref>   only back-to-5.1.0, first written by that commit
 *   node src/__tests__/upgrade/build-fixtures.mjs --only <name>  only schema-23 or schema-24
 *   node src/__tests__/upgrade/build-fixtures.mjs --maintained   only the facts that 5.1.0 has maintained for months
 *
 * Releases are taken from git and compiled with the installed TypeScript.
 * POSTGRES_TEST_URL adds the Postgres dumps and needs pg_dump on the PATH.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { emptySqliteTables, postgresRows, sqliteRows } from './rows.mjs';

const VERSIONS = { '2.0.0': '2c41f3e^', '3.0.0': 'v3.0.0', '4.1.0': 'v4.1.0', '5.0.0': 'v5.0.0', '5.1.0': 'v5.1.0' };
const UNRELEASED = [
  { name: 'schema-23', ref: '4441bac', hasPostgres: true, unwritten: [] },
  // Nothing in the package writes these two yet. In Postgres 24 is the newest schema.
  { name: 'schema-24', ref: 'ad3079b', hasPostgres: false, unwritten: ['belief_notice', 'belief_receipt'] },
];
/**
 * These two carry the awkward rows (retired by hand and by the cap, twins of unequal standing, failed extraction)
 * and are dumped from Postgres as well.
 */
const AWKWARD = ['2.0.0', '5.1.0'];
const WENT_BACK = 'back-to-5.1.0';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixtures = fileURLToPath(new URL('fixtures/', import.meta.url));

const billing = { tenant_id: 'acme', system_id: 'support', scope_id: 'billing' };
const neighbour = { tenant_id: 'globex', system_id: 'support', scope_id: 'billing' };
const sam = { actor_kind: 'human', actor_id: 'sam' };
const bot = { actor_kind: 'agent', actor_id: 'builder' };
const TWIN = 'Releases are cut on Thursdays.';
const HAND_RETIRED = 'The old report job can be removed.';

/**
 * Columns the 2.0.0 Postgres adapter writes and its schema.sql never creates, so it could store neither a turn
 * nor a fact. The history borrows them as 2.0.1 declares them; the dump keeps the released schema.
 */
const UNDECLARED_IN_2_0_0 = {
  turns: { priority: 'REAL NOT NULL DEFAULT 1.0' },
  knowledge_memory: {
    confidence_score: 'REAL NOT NULL DEFAULT 0.5',
    verification_status: "TEXT NOT NULL DEFAULT 'unverified'",
    verification_notes: 'TEXT',
    // An array type, not the JSONB of 2.0.1: 2.0.0 sends a Postgres array.
    source_turn_ids: 'INTEGER[]',
  },
  knowledge_memory_audit: {
    confidence_score: 'REAL NOT NULL DEFAULT 0.5',
    verification_status: "TEXT NOT NULL DEFAULT 'unverified'",
  },
};

const writeJsonl = (path, entries) => writeFileSync(path, gzipSync(entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''), { level: 9 }));
const readJsonl = (path) => gunzipSync(readFileSync(path)).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));

/** Eight numbers from the letters of a text: enough to fill the embedding table. */
async function embed(texts) {
  return texts.map((text) => Float32Array.from({ length: 8 }, (_, i) => [...text].filter((c) => c.charCodeAt(0) % 8 === i).length / text.length));
}

async function compile(ref, work) {
  const dir = join(work, ref.replace('^', '-parent'));
  mkdirSync(dir);
  execFileSync('git', ['archive', '-o', `${dir}.tar`, ref, 'src', 'tsconfig.json', 'package.json'], { cwd: root });
  execFileSync('tar', ['-x', '-f', `${dir}.tar`, '-C', dir]);
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: dir });
  return {
    lib: await import(pathToFileURL(join(dir, 'dist/index.js')).href),
    postgres: await import(pathToFileURL(join(dir, 'dist/adapters/postgres/index.js')).href),
    schema: join(dir, 'src/adapters/postgres/schema.sql'),
  };
}

/**
 * The same history for every release, through its public library interface.
 * A feature a release does not have is skipped. No fact is stated with low
 * confidence, which the 2.0.0 Postgres schema refuses. A release only logs a
 * failed write, such as of an embedding, so anything it complains about fails
 * the build.
 */
async function history(lib, storage, version) {
  const complaints = [];
  const complain = (event, data) => complaints.push(`${event} ${data?.error ?? ''}`);
  const logger = { debug() {}, info() {}, warn: complain, error: complain };
  const open = (scope, sessionId, options) =>
    lib.createMemoryManager({
      ...storage,
      scope,
      sessionId,
      summarizer: lib.createExtractiveSummarizer(),
      extractor: lib.createRegexExtractor(),
      embeddingGenerator: storage.embeddingAdapter && embed,
      autoCompact: false,
      logger,
      monitorPolicy: { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 },
      ...options,
    });
  const adapter = storage.adapter ?? storage.asyncAdapter;
  const talk = async (memory, turns) => {
    for (const [role, content] of turns) await memory.processTurn(role, content);
    await memory.forceCompact();
  };

  const memory = open(billing, 'planning');
  await talk(memory, [
    ['user', 'My name is Sam and I lead the billing team.'],
    ['user', 'I prefer vim for coding work.'],
    ['assistant', 'Noted, you prefer vim.'],
    ['user', 'We decided to use PostgreSQL for the billing service.'],
    ['user', 'The system must not store card numbers.'],
  ]);
  const facts = [
    await memory.learnFact('The billing service runs on PostgreSQL.', 'entity', 'high'),
    await memory.learnFact('The deploy target is us-east.', 'decision', 'medium'),
    await memory.learnFact('Invoices are exported as CSV.', 'reference', 'high'),
  ];
  const stale = await memory.learnFact(HAND_RETIRED, 'decision', 'medium');
  for (const region of ['north', 'south', 'west']) await memory.learnFact(`The ${region} cache is warmed nightly.`, 'reference', 'medium');
  await talk(memory, [
    ['user', 'We decided to deploy to eu-west instead of us-east.'],
    ['user', 'I no longer prefer vim. I prefer emacs for coding work.'],
  ]);

  const work = [
    await memory.trackWorkItem('Ship the invoice export', 'objective', 'open', 'CSV first'),
    await memory.trackWorkItem('Review the retention job', 'unresolved_work', 'in_progress'),
    await memory.trackWorkItem('Move the old invoices', 'objective', 'done'),
    await memory.trackWorkItem('Hand over the pager'),
  ];
  if (memory.claimWorkItem) {
    await memory.claimWorkItem({ workItemId: work[0].id, actor: sam, leaseSeconds: 3600 });
    const released = await memory.claimWorkItem({ workItemId: work[1].id, actor: bot, leaseSeconds: 3600 });
    await memory.releaseWorkClaim(released.id, bot, 'Done for today');
    // Claiming again moves the released claim into the claim history. Before 5.0.0 it was refused.
    if (Number.parseInt(version, 10) >= 5) await memory.claimWorkItem({ workItemId: work[1].id, actor: sam, leaseSeconds: 3600 });
    const handoff = await memory.handoffWorkItem({ workItemId: work[3].id, fromActor: sam, toActor: bot, summary: 'Pager is yours' });
    await memory.acceptHandoff(handoff.id, bot);
    const playbook = await memory.createPlaybook({ title: 'Deploy billing', description: 'Release steps', instructions: '1. Tag. 2. Deploy.' });
    await memory.revisePlaybook(playbook.id, '1. Test. 2. Tag. 3. Deploy.', 'A release broke');
    await memory.recordPlaybookUse(playbook.id);
    await memory.addAssociation({ source_kind: 'knowledge', source_id: facts[0].id, target_kind: 'playbook', target_id: playbook.id, association_type: 'related_to' });
  }
  if (memory.ingestDocument) {
    await memory.ingestDocument('The billing service must be restarted after a schema change.', { title: 'Runbook' });
    await memory.putContextContract('narrow', { tokenBudget: 800 });
    await memory.putContextInvariant({ id: 'no-secrets', title: 'No secrets', instruction: 'Never store secrets.', severity: 'critical', scopeLevel: 'scope' });
    await memory.setDefaultContextContract({ maxKnowledgeItems: 5 });
    await memory.setContextEscalationPolicy({ defaultDecision: 'review' });
    await memory.saveAliases({ PostgreSQL: ['postgres'] });
    await memory.saveOntology({ entityTypes: [], relationshipConstraints: [], validationRules: [] });
  }

  if (AWKWARD.includes(version)) {
    await adapter.retireKnowledgeMemory(stale.id);
    const active = await adapter.getActiveKnowledgeMemory(billing);
    await memory.runMaintenance({ maxActiveKnowledgeItems: active.length - 2 });
    for (const [confidence, confidence_score, verification_status, knowledge_state] of [
      ['high', 0.9, 'verified', 'trusted'],
      ['medium', 0.4, 'unverified', 'provisional'],
    ]) {
      await adapter.insertKnowledgeMemory({ ...billing, fact: TWIN, fact_type: 'decision', source: 'manual', confidence, confidence_score, verification_status, knowledge_state });
    }
    const outage = open(billing, 'outage', {
      extractor: async () => {
        throw new Error('extractor unavailable');
      },
      failurePolicy: { extractor: 'log_and_continue' },
      logger: undefined,
    });
    await talk(outage, [
      ['user', 'The refund limit is 500 euros.'],
      ['user', 'Refunds above the limit need a lead to approve them.'],
    ]);
  }

  const other = open(neighbour, 'other');
  await talk(other, [
    ['user', 'I prefer spaces over tabs for coding work.'],
    ['user', 'We decided to use MySQL for the billing service.'],
  ]);
  await other.learnFact(TWIN, 'decision', 'high');
  assert.deepEqual(complaints, [], 'the release stored the whole history');
}

/** The rows the awkward releases must hold, checked on what was actually written. */
function assertAwkward(rows) {
  const of = (table) => rows.filter((entry) => entry.table === table).map((entry) => entry.row);
  const knowledge = of('knowledge_memory').filter((row) => row.tenant_id === billing.tenant_id);
  const retired = knowledge.filter((row) => row.retired_at !== null);
  assert(retired.some((row) => row.fact === HAND_RETIRED), 'a row retired by hand');
  assert(retired.filter((row) => row.fact !== HAND_RETIRED).length >= 2, 'rows retired by the cap');
  const twins = knowledge.filter((row) => row.fact === TWIN && row.retired_at === null);
  assert(new Set(twins.map((row) => row.confidence)).size === 2, 'two rows with the same text and different standing');
  const failed = of('working_memory').filter((row) => row.session_id === 'outage');
  assert(failed.length > 0, 'a summary from the session whose extraction failed');
  assert(!knowledge.some((row) => row.fact.includes('refund') || row.fact.includes('Refund')), 'nothing extracted from it');
}

async function writeSqlite(version, release, path) {
  const adapter = release.lib.createSQLiteAdapterWithEmbeddings(path);
  await history(release.lib, { adapter, embeddingAdapter: adapter.embeddings }, version);
  adapter.close();
  // A second start adds the columns the first could not (associations.visibility_class): settle the file.
  release.lib.createSQLiteAdapter(path).close();
}

function keepSqlite(name, path, unwritten = []) {
  assert.deepEqual(emptySqliteTables(path), unwritten, `${name} leaves no other table empty`);
  writeFileSync(join(fixtures, `${name}.db.gz`), gzipSync(readFileSync(path), { level: 9 }));
  const rows = sqliteRows(path);
  writeJsonl(join(fixtures, `${name}.rows.jsonl.gz`), rows);
  return rows;
}

async function buildSqlite(version, release, work) {
  const path = join(work, `${version}.db`);
  await writeSqlite(version, release, path);
  const rows = keepSqlite(version, path);
  if (AWKWARD.includes(version)) assertAwkward(rows);
  return rows.length;
}

/** A caller's retirement gives every fact its belief rows and rules on one, for 5.1.0 to leave alone. */
async function takeOneBack(adapter) {
  const [first] = await adapter.getActiveKnowledgeMemory(billing);
  await adapter.retireKnowledgeMemory(first.id);
}

/** What 5.1.0 has to be able to do with the facts and playbooks of a newer version. */
function assertUsable(old, path) {
  const adapter = old.lib.createSQLiteAdapter(path);
  const found = () => adapter.searchKnowledge(billing, 'cache warmed').map(({ item }) => item.id);
  const [first, ...others] = found();
  assert.equal(others.length, 2, '5.1.0 finds the older facts');
  assert.equal(adapter.searchPlaybooks(billing, 'deploy').length, 1, '5.1.0 finds the older playbook');
  adapter.touchKnowledgeMemory(others[0]);
  adapter.retireKnowledgeMemory(first);
  assert.deepEqual(found().sort(), others.sort(), 'what 5.1.0 retired is gone');
  adapter.close();
}

async function buildSqliteWentBack(head, old, work) {
  const path = join(work, `${WENT_BACK}.db`);
  await writeSqlite('6.0.0', head, path);
  const adapter = head.lib.createSQLiteAdapter(path);
  await takeOneBack(adapter);
  adapter.close();
  const db = new Database(path);
  db.prepare('UPDATE schema_meta SET schema_version = 22').run();
  db.close();
  assertUsable(old, path);
  await writeSqlite('5.1.0', old, path);
  // Nothing in the package writes these two yet.
  return keepSqlite(WENT_BACK, path, ['belief_notice', 'belief_receipt']).length;
}

/** Plain SQL that loads into whatever schema leads the search path. */
function dumpSchema(url, schema) {
  const sql = execFileSync('pg_dump', ['--no-owner', '--no-privileges', '--no-comments', '--inserts', `--schema=${schema}`, url], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  return sql
    .split('\n')
    .filter((line) => !/^(\\|--|SET |SELECT pg_catalog\.set_config|CREATE SCHEMA )/.test(line) && line !== '')
    .join('\n')
    .replaceAll(`${schema}.`, '')
    .replaceAll('public.', '');
}

/** Runs `use` against a new schema that leads the search path, then drops it. */
async function inSchema(version, url, use) {
  const { default: pg } = await import('pg');
  const schema = `fixture_${version.replaceAll(/\W/g, '_')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector');
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    return await use({ pool, admin, schema });
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

async function writePostgres(version, release, pool) {
  await pool.query(readFileSync(release.schema, 'utf8'));
  const borrowed = Object.entries(version === '2.0.0' ? UNDECLARED_IN_2_0_0 : {}).flatMap(([table, columns]) =>
    Object.entries(columns).map(([column, type]) => ({ table, column, type })),
  );
  for (const { table, column, type } of borrowed) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  const storage = {
    asyncAdapter: release.postgres.createPostgresAdapter(pool),
    embeddingAdapter: release.postgres.createPostgresEmbeddingAdapter?.(pool),
  };
  await history(release.lib, storage, version);
  for (const { table, column } of borrowed) await pool.query(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

async function keepPostgres(name, url, { admin, schema }) {
  const rows = await postgresRows(admin, schema);
  writeFileSync(join(fixtures, `postgres-${name}.sql.gz`), gzipSync(dumpSchema(url, schema), { level: 9 }));
  writeJsonl(join(fixtures, `postgres-${name}.rows.jsonl.gz`), rows);
  return rows;
}

function buildPostgres(version, release, url) {
  return inSchema(version, url, async (at) => {
    await writePostgres(version, release, at.pool);
    const rows = await keepPostgres(version, url, at);
    assertAwkward(rows);
    return rows.length;
  });
}

function buildPostgresUnreleased(name, release, url) {
  return inSchema(name, url, async (at) => {
    await writePostgres('6.0.0', release, at.pool);
    return (await keepPostgres(name, url, at)).length;
  });
}

async function buildUnreleased({ name, ref, hasPostgres, unwritten }) {
  const release = await compile(ref, work);
  const path = join(work, `${name}.db`);
  await writeSqlite('6.0.0', release, path);
  if (unwritten.length > 0) {
    const adapter = release.lib.createSQLiteAdapter(path);
    await takeOneBack(adapter);
    adapter.close();
  }
  console.log(`${name}: ${keepSqlite(name, path, unwritten).length} SQLite rows`);
  if (hasPostgres && postgresUrl) console.log(`${name}: ${await buildPostgresUnreleased(name, release, postgresUrl)} Postgres rows`);
}

async function checkUnreleased({ name, ref, hasPostgres }) {
  const release = await compile(ref, work);
  checkSqlite(name, release, work);
  if (hasPostgres && postgresUrl) await checkPostgres(name, release, postgresUrl);
}

function buildPostgresWentBack(head, old, url) {
  return inSchema(WENT_BACK, url, async (at) => {
    await writePostgres('6.0.0', head, at.pool);
    await takeOneBack(head.postgres.createPostgresAdapter(at.pool));
    await at.pool.query('DELETE FROM schema_version WHERE version > 22');
    await writePostgres('5.1.0', old, at.pool);
    return (await keepPostgres(WENT_BACK, url, at)).length;
  });
}

/** Opening with the writing release may stamp the schema again; nothing else may move. */
const unstamped = (rows) => rows.map(({ table, row }) => ({ table, row: table === 'schema_meta' ? { ...row, updated_at: 0 } : row }));

function report(name, recorded, now) {
  const before = unstamped(recorded);
  const after = unstamped(now);
  const moved = before.filter((entry, i) => !isDeepStrictEqual(entry, after[i])).length + Math.max(0, after.length - before.length);
  console.log(`${name}: opened by its release, ${after.length} rows, ${moved} differ from the dump`);
  if (moved) process.exitCode = 1;
}

function checkSqlite(version, release, work) {
  const path = join(work, `${version}.db`);
  writeFileSync(path, gunzipSync(readFileSync(join(fixtures, `${version}.db.gz`))));
  release.lib.createSQLiteAdapter(path).close();
  report(version, readJsonl(join(fixtures, `${version}.rows.jsonl.gz`)), sqliteRows(path));
}

/** A Postgres deployment opens by applying schema.sql and reading through the adapter. */
function checkPostgres(version, release, url) {
  return inSchema(version, url, async ({ pool, admin, schema }) => {
    await pool.query(gunzipSync(readFileSync(join(fixtures, `postgres-${version}.sql.gz`))).toString('utf8'));
    await pool.query(readFileSync(release.schema, 'utf8'));
    const active = await release.postgres.createPostgresAdapter(pool).getActiveKnowledgeMemory(billing);
    assert(active.length > 0, 'the release reads its own rows');
    report(`postgres-${version}`, readJsonl(join(fixtures, `postgres-${version}.rows.jsonl.gz`)), await postgresRows(admin, schema));
  });
}

/** Facts as 5.1.0 leaves them that has run its maintenance once a month: with time it takes their trust. */
async function buildMaintained({ lib }, work) {
  const Real = Date;
  let now = 1_900_000_000_000;
  globalThis.Date = class extends Real {
    constructor(...given) {
      super(...(given.length > 0 ? given : [now]));
    }
    static now = () => now;
  };
  const rows = [];
  try {
    for (const months of [2, 14]) {
      const path = join(work, `maintained-${months}.db`);
      const memory = lib.createMemory({ path, sessionId: 'planning' });
      for (const [fact, type] of [
        ['We must encrypt backups.', 'constraint'],
        ['Ann prefers tea.', 'preference'],
        ['Lee is the CTO.', 'entity'],
        ['The port is 8080.', 'reference'],
        ['We chose Kafka for events.', 'decision'],
      ]) {
        await memory.learnFact(fact, type);
      }
      for (let month = 0; month < months; month += 1) {
        now += 30 * 86_400_000;
        await memory.runMaintenance();
      }
      await memory.close();
      const facts = sqliteRows(path).filter(({ table }) => table === 'knowledge_memory');
      rows.push(...facts.map(({ row }) => ({ months, row })));
    }
  } finally {
    globalThis.Date = Real;
  }
  writeJsonl(join(fixtures, 'maintained-by-5.1.0.rows.jsonl.gz'), rows);
  return rows;
}

const { values } = parseArgs({
  options: {
    check: { type: 'boolean' },
    back: { type: 'string' },
    only: { type: 'string' },
    maintained: { type: 'boolean' },
  },
});
const work = mkdtempSync(join(tmpdir(), 'fixtures-'));
const postgresUrl = process.env.POSTGRES_TEST_URL;

async function buildWentBack(ref, old) {
  const head = await compile(ref, work);
  console.log(`${WENT_BACK}: ${await buildSqliteWentBack(head, old, work)} SQLite rows`);
  if (postgresUrl) console.log(`${WENT_BACK}: ${await buildPostgresWentBack(head, old, postgresUrl)} Postgres rows`);
}

async function main() {
  if (values.back) return buildWentBack(values.back, await compile(VERSIONS['5.1.0'], work));
  if (values.only) return buildUnreleased(UNRELEASED.find(({ name }) => name === values.only));
  if (values.maintained) {
    const rows = await buildMaintained(await compile(VERSIONS['5.1.0'], work), work);
    for (const { months, row } of rows) console.log(`${months} months: ${row.knowledge_state} ${row.fact}`);
    return;
  }
  mkdirSync(fixtures, { recursive: true });
  const releases = {};
  for (const [version, ref] of Object.entries(VERSIONS)) {
    const release = (releases[version] = await compile(ref, work));
    const url = AWKWARD.includes(version) && postgresUrl;
    if (values.check) {
      checkSqlite(version, release, work);
      if (url) await checkPostgres(version, release, url);
    } else {
      console.log(`${version}: ${await buildSqlite(version, release, work)} SQLite rows`);
      if (url) console.log(`${version}: ${await buildPostgres(version, release, url)} Postgres rows`);
    }
  }
  const old = releases['5.1.0'];
  if (values.check) {
    for (const schema of UNRELEASED) await checkUnreleased(schema);
    checkSqlite(WENT_BACK, old, work);
    if (postgresUrl) await checkPostgres(WENT_BACK, old, postgresUrl);
  } else {
    for (const schema of UNRELEASED) await buildUnreleased(schema);
    await buildWentBack('HEAD', old);
    await buildMaintained(old, work);
  }
}

try {
  await main();
} finally {
  rmSync(work, { recursive: true, force: true });
}
