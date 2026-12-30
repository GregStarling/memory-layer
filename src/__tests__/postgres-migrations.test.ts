import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPostgresAdapter } from '../adapters/postgres/index.js';
import { SCHEMA_SQL, SCHEMA_VERSION, migratePostgres, widenPostgresColumns } from '../adapters/postgres/migrations.js';
import { commit, open } from '../core/belief/commit.js';
import { createMemoryManager } from '../core/manager.js';
import { legacyReceipts } from './helpers/legacy-receipts.js';
import { postgresIndexOf } from './helpers/indexes.js';
import { ensurePgVectorExtension } from './helpers/verification-harness.js';
import { backTo510, insertAs510 } from './helpers/postgres-5.1.0.js';
import { makeScope } from './test-helpers.js';

const URL_OF_TESTS = process.env.POSTGRES_TEST_URL;
const HERE = makeScope();

it('migrations.ts and schema.sql hold the same SQL', async () => {
  // `vitest run -u` writes the file after a change.
  await expect(SCHEMA_SQL).toMatchFileSnapshot(fileURLToPath(new URL('../adapters/postgres/schema.sql', import.meta.url)));
});

describe.skipIf(!URL_OF_TESTS)('migratePostgres', { timeout: 60_000 }, () => {
  let schema: string;
  let pool: pg.Pool;
  const connect = (path: string): pg.Pool => new pg.Pool({ connectionString: URL_OF_TESTS, options: `-c search_path=${path}` });
  const values = async (sql: string): Promise<unknown[]> => (await pool.query(sql)).rows.map((row) => Object.values(row)[0]);
  const learn = (fact: string, more: object = {}) =>
    createPostgresAdapter(pool).insertKnowledgeMemory({ ...HERE, fact, fact_type: 'reference', source: 'manual', confidence: 'high', ...more });

  beforeEach(async () => {
    schema = `migrations_${process.pid}_${process.hrtime.bigint()}`;
    pool = connect(`${schema},public`);
    await ensurePgVectorExtension(pool);
    await pool.query(`CREATE SCHEMA ${schema}`);
  }, 60_000);
  afterEach(async () => {
    vi.useRealTimers();
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }, 60_000);

  it('makes a new database once, however many processes ask at the same time', async () => {
    await Promise.all([1, 2, 3].map(() => migratePostgres(pool)));
    await learn('kept');
    const sign = () => createPostgresAdapter(pool).sign!(HERE, ['1 words']);
    const signed = await sign();
    expect(await values('SELECT LENGTH(secret) FROM store_secret')).toEqual([32]);
    await migratePostgres(pool);
    await pool.query(SCHEMA_SQL);
    expect(await values('SELECT MAX(version) FROM schema_version')).toEqual([SCHEMA_VERSION]);
    expect(await values('SELECT event_type FROM memory_event_log')).toEqual(['knowledge.created']);
    expect(await values(`SELECT to_regclass('knowledge_embeddings') IS NOT NULL`)).toEqual([true]);
    expect(await sign()).toEqual(signed);
    await backTo510(pool);
    expect(await sign()).toBeNull();
    await migratePostgres(pool);
    expect(await sign()).not.toEqual(signed);
    // A database whose tables were all emptied exports without proofs.
    await pool.query('TRUNCATE store_secret');
    expect(await sign()).toBeNull();
  });

  it('keeps every row of 5.1.0, and gives an event to each that has none', async () => {
    await migratePostgres(pool);
    const store = createPostgresAdapter(pool);
    const old = await learn('older than the log');
    await pool.query('DELETE FROM memory_event_log');
    const logged = await learn('in the log');
    const summaries = [];
    for (const summary of ['read', 'never read']) {
      summaries.push(await store.insertWorkingMemory({
        ...HERE, session_id: 's1', summary, key_entities: [], topic_tags: [],
        turn_id_start: 1, turn_id_end: 1, turn_count: 1, compaction_trigger: 'manual',
      }));
    }
    await learn('from the summary', { source_working_memory_id: summaries[0].id });
    await backTo510(pool);
    const before = await store.getActiveKnowledgeMemory(HERE);

    await migratePostgres(pool);
    const migrated = createPostgresAdapter(pool);
    expect(await migrated.getActiveKnowledgeMemory(HERE)).toEqual(before);
    const { events } = await migrated.listMemoryEvents(HERE, { entityKind: 'knowledge_memory' });
    expect(events.map(({ entity_id, event_type }) => [Number(entity_id), event_type]).slice(0, 1)).toEqual([[logged.id, 'knowledge.created']]);
    expect(events.at(-1)).toMatchObject({ entity_id: String(old.id), event_type: 'knowledge.seeded', payload: { after: { fact: 'older than the log' } } });
    expect((await migrated.listUnextractedWorkingMemory(HERE, 10)).map(({ summary }) => summary)).toEqual(['never read']);

    // Nobody recorded when the old events were written.
    expect(await migrated.resolveCut(HERE, 1_000)).toMatchObject({ closed: true, exact: false, reason: expect.any(String) });
    await learn('after the upgrade');
    expect((await migrated.listMemoryEvents(HERE)).events.at(-1)!.recorded_at).toBeGreaterThan(0);
  });

  it('finds the words that 5.1.0 stored beside a dash or an emoji, whatever the locale', async () => {
    await migratePostgres(pool);
    await backTo510(pool);
    const store = createPostgresAdapter(pool);
    const text = 'ships—today🚀';
    const { id } = await learn(text);
    await store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: text });
    await store.insertPlaybook({ ...HERE, title: 'How', description: 'Release', instructions: text });

    await migratePostgres(pool);
    const migrated = createPostgresAdapter(pool);
    for (const word of ['ships', 'today']) {
      expect((await migrated.searchKnowledge(HERE, word)).map(({ item }) => item.id)).toEqual([id]);
      expect(await migrated.searchTurns(HERE, word)).toHaveLength(1);
      expect(await migrated.searchPlaybooks(HERE, word)).toHaveLength(1);
    }
  });

  // WIN1251 holds the dash, so its server refuses nothing, but has letters where Unicode has symbols.
  it.each([['LATIN1', 'Höhe «ab»'], ['WIN1251', 'Человек чинит ключ'], ['EUC_JP', '東京']])('upgrades a database in %s, and keeps its letters', async (encoding, text) => {
    const url = new URL(URL_OF_TESTS!);
    url.pathname = schema;
    await pool.query(`CREATE DATABASE ${schema} ENCODING '${encoding}' LOCALE 'C' TEMPLATE template0`);
    const other = new pg.Pool({ connectionString: String(url) });
    try {
      await migratePostgres(other);
      await backTo510(other);
      const fact = `opens ${text}`;
      const { id } = await createPostgresAdapter(other).insertKnowledgeMemory({ ...HERE, fact, fact_type: 'reference', source: 'manual', confidence: 'high' });
      await migratePostgres(other);
      const store = createPostgresAdapter(other);
      expect((await store.searchKnowledge(HERE, 'opens')).map(({ item }) => [item.id, item.fact])).toEqual([[id, fact]]);
      await store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: fact });
      expect(await store.findTurnsByWords!(HERE, { groups: [['opens']], limit: 5 })).toHaveLength(1);
      const [, word] = text.toUpperCase().match(/^\P{L}*(\p{L}+)/u)!;
      expect((await store.searchKnowledge(HERE, word)).map(({ item }) => item.id)).toEqual([id]);
      expect(await store.findTurnsByWords!(HERE, { groups: [[word.toLowerCase()]], limit: 5 })).toHaveLength(1);
    } finally {
      await other.end();
      await pool.query(`DROP DATABASE ${schema}`);
    }
  });

  it('moves the start of exact history only for a tenant whose log was not complete', async () => {
    await migratePostgres(pool);
    const complete = { ...HERE, tenant_id: 'complete' };
    const store = createPostgresAdapter(pool);
    await learn('older than the log');
    await store.insertKnowledgeMemory({ ...complete, fact: 'in the log', fact_type: 'reference', source: 'manual', confidence: 'high' });
    await backTo510(pool);
    await pool.query(`DELETE FROM memory_event_log WHERE tenant_id = '${HERE.tenant_id}'`);
    await pool.query(`INSERT INTO projection_watermarks (projection_name, last_event_id, updated_at, cutover_at) VALUES ('temporal', 1, 100, 100)`);

    await migratePostgres(pool);
    const migrated = createPostgresAdapter(pool);
    expect(await migrated.getTemporalWatermark('temporal', complete)).toMatchObject({ cutover_at: 100 });
    const moved = await migrated.getTemporalWatermark('temporal', HERE);
    expect(moved!.cutover_at).toBeGreaterThan(100);
    expect(await migrated.getTemporalWatermark('temporal')).toMatchObject({ cutover_at: 100 });
  });

  it('comes through psql, which commits every statement, while this version writes in between', async () => {
    await migratePostgres(pool);
    await backTo510(pool);
    const store = createPostgresAdapter(pool);
    const write = (fact: string) =>
      store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'reference', source: 'manual', confidence: 'high' });
    await write('before');
    const statements = SCHEMA_SQL.match(/(?:--.*|\$\$[^]*?\$\$|'[^']*'|[^;$'-]|-(?!-))+;/g)!;
    expect(statements.length).toBeGreaterThan(50);
    for (const [index, statement] of statements.entries()) {
      await pool.query(statement);
      await write(`after statement ${index}`);
    }
    await pool.query(SCHEMA_SQL);
    await migratePostgres(pool);
    expect(await values('SELECT MAX(version) FROM schema_version')).toEqual([SCHEMA_VERSION]);
    expect(await store.getActiveKnowledgeMemory(HERE)).toHaveLength(statements.length + 1);
    const { events } = await store.listMemoryEvents(HERE, { limit: 500 });
    const [cutover] = await values('SELECT cutover_event_id::int FROM memory_head');
    expect(events.filter(({ event_id, recorded_at }) => Number(event_id) > Number(cutover) && !recorded_at)).toEqual([]);
    expect(await store.getTemporalWatermark('temporal', HERE)).toMatchObject({ last_event_id: events.at(-1)!.event_id });
  });

  it('waits for a write of 5.1.0 that has begun, and lets it finish', async () => {
    await migratePostgres(pool);
    await backTo510(pool);
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(`INSERT INTO knowledge_memory (tenant_id, system_id, scope_id, fact, fact_type, source) VALUES ('t', 's', 'x', 'begun', 'reference', 'manual')`);
      const migration = migratePostgres(pool);
      // Longer than deadlock_timeout, so that a deadlock would end the write and not the migration.
      await new Promise((resolve) => { setTimeout(resolve, 1_300); });
      await writer.query(`INSERT INTO memory_event_log (tenant_id, system_id, scope_id, entity_kind, entity_id, event_type, payload, created_at)
        SELECT 't', 's', 'x', 'knowledge_memory', id::text, 'knowledge.created', '{}', 1 FROM knowledge_memory`);
      await writer.query('COMMIT');
      await migration;
    } finally {
      writer.release();
    }
    expect(await values('SELECT event_type FROM memory_event_log')).toEqual(['knowledge.created']);
    expect(await values('SELECT MAX(version) FROM schema_version')).toEqual([SCHEMA_VERSION]);
  });

  it('finishes an upgrade that was cut short, and calls no past exact until then', async () => {
    await migratePostgres(pool);
    await backTo510(pool);
    await learn('before');
    await pool.query(`
      CREATE TABLE memory_head (tenant_id TEXT PRIMARY KEY, last_event_id BIGINT NOT NULL DEFAULT 0,
        last_recorded_at BIGINT NOT NULL DEFAULT 0, last_ruling_id BIGINT NOT NULL DEFAULT 0, cutover_event_id BIGINT, cutover_at BIGINT, upgrade_cursor TEXT);
      INSERT INTO memory_head (tenant_id) VALUES ('${HERE.tenant_id}');
      ALTER TABLE memory_event_log ADD COLUMN recorded_at BIGINT;`);
    const store = createPostgresAdapter(pool);
    await learn('in between');
    const later = Math.floor(Date.now() / 1000) + 5;
    vi.useFakeTimers({ toFake: ['Date'], now: later * 1000 });
    expect(await store.resolveCut!(HERE, later - 10)).toMatchObject({ exact: false });
    vi.useRealTimers();
    await migratePostgres(pool);
    const { events } = await store.listMemoryEvents(HERE);
    expect(await store.getTemporalWatermark('temporal', HERE)).toMatchObject({ last_event_id: events.at(-1)!.event_id });
    await learn('after');
    expect((await store.listMemoryEvents(HERE)).events.at(-1)!.recorded_at).toBeGreaterThan(0);
  });

  it('keeps a summary in the context after a day, as 5.1.0 did, unless it was given a date', async () => {
    await migratePostgres(pool);
    const store = createPostgresAdapter(pool);
    const summarize = (summary: string, more: object = {}) =>
      store.insertWorkingMemory({
        ...HERE, session_id: 's1', summary, key_entities: [], topic_tags: [],
        turn_id_start: 1, turn_id_end: 1, turn_count: 1, compaction_trigger: 'manual', ...more,
      });
    await summarize('Maria walked through the rollout');
    await summarize('only for an hour', { expires_at: Math.floor(Date.now() / 1000) + 3_600 });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 25 * 3_600_000 });
    const manager = createMemoryManager({
      asyncAdapter: store, scope: HERE, sessionId: 's1', autoCompact: false,
      summarizer: async () => ({ summary: 'unused', key_entities: [], topic_tags: [] }),
    });
    expect((await manager.getContext()).workingMemory?.summary).toBe('Maria walked through the rollout');
    expect((await store.getActiveWorkingMemory(HERE)).map(({ summary }) => summary)).toEqual(['Maria walked through the rollout']);
  });

  it('puts events in order for a process of 5.1.0 that is still running', async () => {
    await migratePostgres(pool);
    const [one, two] = [await pool.connect(), await pool.connect()];
    const write = `INSERT INTO memory_event_log (tenant_id, system_id, scope_id, entity_kind, entity_id, event_type, payload, created_at)
      VALUES ('t', 's', 'x', 'turn', $1, 'turn.created', '{}', 1)`;
    try {
      await one.query('BEGIN');
      await one.query(write, ['first']);
      const [pid] = (await two.query('SELECT pg_backend_pid() AS pid')).rows.map((row) => row.pid);
      const late = two.query(write, ['committed last']);
      const waiting = `SELECT cardinality(pg_blocking_pids(${pid})) > 0`;
      while (!(await values(waiting))[0]) await new Promise((resolve) => { setTimeout(resolve, 5); });
      await one.query(write, ['second']);
      await one.query('COMMIT');
      await late;
    } finally {
      one.release();
      two.release();
    }
    expect(await values('SELECT entity_id FROM memory_event_log ORDER BY event_id')).toEqual(['first', 'second', 'committed last']);
    expect(await values('SELECT COUNT(*)::int FROM memory_event_log WHERE recorded_at IS NULL')).toEqual([0]);
  });

  it('lets others write while it indexes the event log, and starts that again if it was cut short', async () => {
    await migratePostgres(pool);
    await learn('kept');
    await backTo510(pool);
    const migrating = new pg.Pool({ ...pool.options, application_name: schema });
    const reader = await pool.connect();
    const indexes = `SELECT COUNT(*)::int FROM pg_index WHERE indrelid = 'memory_event_log'::regclass AND indisvalid = `;
    try {
      for (const end of ['cancel', 'finish']) {
        // An index is not valid before every transaction has ended that could miss a row of it.
        await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT 1');
        const migration = migratePostgres(migrating).then(() => 'finish', () => 'cancel');
        while ((await values(`${indexes} FALSE`))[0] !== 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
        await insertAs510(pool, HERE, `written before ${end}`);
        expect(await values('SELECT MAX(version) FROM schema_version')).toEqual([23]);
        if (end === 'cancel') await pool.query('SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [schema]);
        else await reader.query('COMMIT');
        expect(await migration).toBe(end);
        if (end === 'cancel') await reader.query('COMMIT');
      }
    } finally {
      reader.release();
      await migrating.end();
    }
    expect(await values(`${indexes} FALSE`)).toEqual([0]);
    expect(await values(`SELECT COUNT(*)::int FROM pg_indexes WHERE schemaname = '${schema}' AND indexname IN
      ('idx_event_log_entity', 'idx_event_log_scope', 'idx_event_log_recorded', 'idx_event_log_new_facts', 'idx_turns_in_session', 'idx_turns_active', 'idx_km_rank')`)).toEqual([7]);
    expect(await values('SELECT MAX(version) FROM schema_version')).toEqual([SCHEMA_VERSION]);
    expect(await createPostgresAdapter(pool).getActiveKnowledgeMemory(HERE)).toHaveLength(3);
  });

  it('indexes words in batches, goes on after a break, and takes in what 5.1.0 writes', async () => {
    await migratePostgres(pool);
    await backTo510(pool);
    await pool.query(`INSERT INTO knowledge_memory (tenant_id, system_id, workspace_id, scope_id, fact, fact_type, source)
      SELECT '${HERE.tenant_id}', '${HERE.system_id}', 'default', '${HERE.scope_id}', 'heron ' || i, 'reference', 'manual' FROM generate_series(1, 2500) AS i`);
    const store = createPostgresAdapter(pool);
    const found = async (word: string) => (await store.searchKnowledge(HERE, word, { limit: 5_000 })).map(({ item, rank }) => [item.id, rank]);
    const waiting = 'SELECT COUNT(*)::int FROM word_backlog';
    const before = await found('heron 7');

    let batches = 0;
    const connect = pool.connect.bind(pool);
    const breaking = {
      query: pool.query.bind(pool), end: async () => undefined,
      async connect() {
        const client = await connect();
        const query = async (sql: string, given?: unknown[]) => {
          if (sql.includes('WITH next AS') && (batches += 1) === 2) throw new Error('power cut');
          return client.query(sql, given);
        };
        return { query, release: () => client.release() };
      },
    };
    await expect(migratePostgres(breaking as never)).rejects.toThrow('power cut');
    expect(await values(waiting)).toEqual([1_500]);
    expect(await found('heron 7')).toEqual(before);

    await insertAs510(pool, HERE, 'heron 7 again');
    expect(await found('again')).toHaveLength(1);
    await migratePostgres(pool);
    expect(await values(waiting)).toEqual([0]);
    expect(await found('heron')).toHaveLength(2_501);

    // Afterwards the next write of this version takes them in.
    await insertAs510(pool, HERE, 'late crane');
    expect(await found('crane')).toHaveLength(1);
    await learn('unrelated');
    expect(await values(waiting)).toEqual([0]);
    expect(await found('crane')).toHaveLength(1);
    const { held, wanted } = await postgresIndexOf(pool, 'fact');
    expect(held).toEqual(wanted);
  });

  it('indexes long turns a few at a time, sends no long list, and lets a write do only a part', async () => {
    await migratePostgres(pool);
    await backTo510(pool);
    // 60 turns of 4,000 words and one of 50,000, all of them distinct.
    await pool.query(`INSERT INTO turns (tenant_id, system_id, workspace_id, scope_id, session_id, actor, role, content)
      SELECT '${HERE.tenant_id}', '${HERE.system_id}', 'default', '${HERE.scope_id}', 's1', 'ann', 'user',
        (SELECT string_agg('w' || i || 'x' || j, ' ') FROM generate_series(1, CASE i WHEN 30 THEN 50000 ELSE 4000 END) AS j)
      FROM generate_series(1, 60) AS i`);
    const batches: number[] = [];
    let largest = 0;
    const watch = (client: pg.Pool | pg.PoolClient) => async (sql: string, given?: unknown[]) => {
      if (sql.includes('WITH next AS')) batches.push(0);
      if (sql.includes('INSERT INTO word_entry')) {
        const { length } = given![2] as unknown[];
        batches[batches.length - 1] += length;
        largest = Math.max(largest, length);
      }
      return client.query(sql, given);
    };
    const watched = {
      query: watch(pool), end: async () => undefined,
      connect: async () => {
        const client = await pool.connect();
        return { query: watch(client), release: () => client.release() };
      },
    } as never;

    await pool.query(SCHEMA_SQL);
    const waiting = () => values('SELECT COUNT(*)::int FROM word_backlog');
    expect(await waiting()).toEqual([60]);
    await createPostgresAdapter(watched).insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'a short one' });
    // Its own, one more, and others up to a size.
    expect(batches).toEqual([4 + 2 * 4_001]);
    expect(await waiting()).toEqual([58]);

    batches.length = 0;
    await migratePostgres(watched);
    expect(await waiting()).toEqual([0]);
    expect(batches.length).toBeGreaterThan(10);
    expect(Math.max(...batches)).toBeLessThan(50_001 + 10 * 4_001);
    expect(largest).toBe(20_000);
    const { held, wanted } = await postgresIndexOf(pool, 'turn');
    expect(held).toEqual(wanted);
  });

  it('finds what 5.1.0 found by another form of a word, whether the text waits or is indexed', async () => {
    await migratePostgres(pool);
    const texts = [
      'The team prefers weekly deployments on Friday', 'User is running marathons', 'Invoices are stored in the archive',
      'She was hoping for skies', 'It flies happily', 'A possibility of relational dying', 'The deployed service',
      'Universities store organized data', 'cafés', 'nothing of it', 'He tried 42 times',
    ];
    const questions = [
      'deployment', 'deploying', 'run marathon', 'the invoice', 'hope', 'fly', 'happy', 'possible', 'relate', 'die', 'try',
      'university organization', 'stores', 'café', 'sky deploys', 'times 42', 'absent',
    ];
    await backTo510(pool);
    for (const text of texts) await insertAs510(pool, HERE, text);
    const store = createPostgresAdapter(pool);
    const book = { ...HERE, title: 'Deploying the service', description: 'steps', instructions: 'run the tests', source: 'manual' };
    const search = async () => {
      const hits = [];
      for (const question of questions) {
        const facts = await store.searchKnowledge(HERE, question);
        expect(facts.map(({ rank }) => rank)).toEqual(facts.map(({ rank }) => rank).sort((a, b) => b - a));
        hits.push([question, facts.map(({ item, rank }) => [item.fact, rank])]);
      }
      return hits;
    };
    const found510 = async (question: string): Promise<unknown[]> => values(
      `SELECT fact FROM knowledge_memory WHERE search_vector @@ to_tsquery('english', '${question.split(' ').join(' | ')}')`,
    );
    const waiting = await search();
    await migratePostgres(pool);
    expect(await search()).toEqual(waiting);
    let more = 0;
    for (const [question, hits] of waiting as Array<[string, Array<[string, number]>]>) {
      const facts = hits.map(([fact]) => fact);
      const before = await found510(question);
      more += before.length;
      expect(facts, question).toEqual(expect.arrayContaining(before));
    }
    expect(more).toBeGreaterThan(18);
    // A text with the word itself comes first, whatever is newer.
    expect((await store.searchKnowledge(HERE, 'deployed')).map(({ item }) => item.fact)).toEqual([texts[6], texts[0]]);
    // Asked for every word, only the forms count that every adapter knows.
    expect(await store.searchKnowledge(HERE, 'deploy', { everyWord: true })).toHaveLength(1);

    await store.insertPlaybook(book as never);
    expect(await store.searchPlaybooks(HERE, 'how is the service deployed', { activeOnly: false })).toHaveLength(1);
    expect(await store.searchPlaybooks(HERE, 'deployed database', { activeOnly: false })).toHaveLength(0);
  });

  it('keeps no word of a text that is deleted, nor the name of its scope', async () => {
    await migratePostgres(pool);
    const store = createPostgresAdapter(pool);
    const gone = makeScope({ tenant_id: 'leaving' });
    for (const scope of [HERE, gone]) {
      await store.insertTurn({ ...scope, session_id: 's1', actor: 'ann', role: 'user', content: `my diagnosis is leukaemia ${scope.tenant_id}` });
      await store.insertKnowledgeMemory({
        ...{ ...scope, fact: `password hunter2zz ${scope.tenant_id}`, visibility_class: 'tenant' },
        ...{ fact_type: 'reference', source: 'manual', confidence: 'high' },
      });
    }
    // As a host does whose tenant leaves; triggers keep the belief rows, and heads hold only numbers.
    for (const table of ['turns', 'knowledge_memory', 'memory_event_log', 'memory_head'])
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = 'leaving'`);
    const { rows } = await pool.query(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`, [schema],
    );
    const left: string[] = [];
    for (const { name } of rows) {
      if (Number(await values(`SELECT COUNT(*) FROM ${name} AS held WHERE held::text LIKE '%leaving%'`)) > 0) left.push(name);
    }
    expect(left).toEqual([]);
    for (const kind of ['fact', 'turn'] as const) {
      const { held, wanted } = await postgresIndexOf(pool, kind);
      expect(held).toEqual(wanted);
    }
    expect(await store.searchTurns(HERE, 'leukaemia')).toHaveLength(1);

    await pool.query('DELETE FROM turns');
    await pool.query('DELETE FROM knowledge_memory');
    for (const table of ['word_shelf', 'word_entry', 'word_count', 'word_backlog'])
      expect(await values(`SELECT COUNT(*)::int FROM ${table}`), table).toEqual([0]);
  });

  it('starts the words again when the texts are truncated', async () => {
    await migratePostgres(pool);
    const say = (content: string) =>
      createPostgresAdapter(pool).insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content });
    await say('hello world');
    await learn('one two');
    await pool.query('TRUNCATE turns RESTART IDENTITY CASCADE');
    expect(await values('SELECT COUNT(*)::int FROM word_entry WHERE shelf NOT IN (SELECT shelf FROM word_shelf)')).toEqual([0]);
    expect((await say('hello again')).id).toBe(1);
    for (const kind of ['fact', 'turn'] as const) {
      const { held, wanted } = await postgresIndexOf(pool, kind);
      expect(held).toEqual(wanted);
    }
  });

  it('takes a text out of the index that is changed while another writer indexes it as it was', async () => {
    await migratePostgres(pool);
    await insertAs510(pool, HERE, 'the old words');
    const other = await pool.connect();
    try {
      const store = createPostgresAdapter(pool);
      let change: Promise<unknown> = Promise.resolve();
      await store.transaction(async () => {
        await store.insertKnowledgeMemory({ ...HERE, fact: 'takes in what waits', fact_type: 'reference', source: 'manual', confidence: 'high' });
        change = other.query(`UPDATE knowledge_memory SET fact = 'some new ones' WHERE fact = 'the old words'`);
        const isBlocked = `SELECT COUNT(*)::int FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE knowledge_memory SET fact = ''some new%'`;
        await vi.waitFor(async () => expect(await values(isBlocked)).toEqual([1]), 10_000);
      });
      await change;
    } finally {
      other.release();
    }
    await learn('and the next write');
    const { held, wanted } = await postgresIndexOf(pool, 'fact');
    expect(held).toEqual(wanted);
  });

  it('adds answer tracking to version 24 with a word index and keeps every receipt and notice', async () => {
    await migratePostgres(pool);
    const notices = async () => (await pool.query('SELECT * FROM belief_notice ORDER BY notice_id')).rows;
    await legacyReceipts(createPostgresAdapter(pool), notices, async (first) => {
      if (first) {
        await pool.query(`
          ALTER TABLE belief_receipt DROP COLUMN seen_digest;
          CREATE OR REPLACE TRIGGER trg_belief_receipt_append_only BEFORE UPDATE OR DELETE ON belief_receipt
            FOR EACH ROW EXECUTE FUNCTION memory_append_only('outcome', 'closed_at');
        `);
        expect(await values('SELECT MAX(version) FROM schema_version')).toEqual([24]);
        expect(await values("SELECT to_regclass('word_backlog') IS NOT NULL")).toEqual([true]);
      }
      await migratePostgres(pool);
      return createPostgresAdapter(pool);
    });
  });

  it('gives the word index to a database of version 24 that was made before there was one', async () => {
    await migratePostgres(pool);
    await learn('the heron nests');
    await pool.query(`DROP FUNCTION memory_words_waiting() CASCADE; DROP TABLE word_shelf, word_entry, word_count, word_backlog;
      DROP INDEX idx_event_log_scope, idx_turns_in_session, idx_km_rank`);
    const store = createPostgresAdapter(pool);
    expect(await store.searchKnowledge(HERE, 'heron')).toHaveLength(1);
    await migratePostgres(pool);
    expect(await store.searchKnowledge(HERE, 'heron')).toHaveLength(1);
    const { held, wanted } = await postgresIndexOf(pool, 'fact');
    expect(held).toEqual(wanted);
  });

  it('keeps corrections when a host goes back to 5.1.0 and comes forward again', async () => {
    await migratePostgres(pool);
    const store = createPostgresAdapter(pool);
    const { id } = await learn('uses mysql');
    await store.retireKnowledgeMemory(id);
    // 5.1.0 runs on the tables as they are.
    await insertAs510(pool, HERE, 'uses mysql');
    await insertAs510(pool, HERE, 'ships weekly');
    expect(await store.getActiveKnowledgeMemory(HERE)).toHaveLength(2);
    await migratePostgres(pool);
    const later = createPostgresAdapter(pool);
    await later.runBeliefProgram!(function* () { yield* commit(yield* open(HERE)); }, HERE);
    expect((await later.getActiveKnowledgeMemory(HERE)).map(({ fact }) => fact)).toEqual(['ships weekly']);
  });

  it('trusts no fact of 2.0.0 only because the column is new', async () => {
    await pool.query(`
      CREATE TABLE knowledge_memory (
        id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, system_id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT '', scope_id TEXT NOT NULL,
        fact TEXT NOT NULL, fact_type TEXT NOT NULL, slot_key TEXT, source TEXT NOT NULL, confidence TEXT NOT NULL DEFAULT 'medium',
        source_working_memory_id INTEGER, created_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL, access_count INTEGER NOT NULL DEFAULT 0,
        superseded_by_id INTEGER, retired_at INTEGER, search_vector TSVECTOR
      )`);
    const insert = (fact: string): string =>
      `INSERT INTO knowledge_memory (tenant_id, system_id, scope_id, fact, fact_type, source, created_at, last_accessed_at)
       VALUES ('t', 's', 'x', '${fact}', 'reference', 'manual', 1, 1)`;
    await pool.query(insert('of 2.0.0'));
    await migratePostgres(pool);
    await pool.query(insert('a raw insert of today'));
    expect(await values('SELECT knowledge_state FROM knowledge_memory ORDER BY id')).toEqual(['provisional', 'trusted']);
  });

  it('does without pgvector, and adds the embeddings when it is there', async () => {
    const bare = connect(schema);
    await migratePostgres(bare);
    expect(await values(`SELECT to_regclass('knowledge_embeddings')`)).toEqual([null]);
    await createPostgresAdapter(bare).insertWorkItem({ ...HERE, kind: 'objective', title: 'works' });
    await bare.end();
    await migratePostgres(pool);
    expect(await values(`SELECT to_regclass('knowledge_embeddings') IS NOT NULL`)).toEqual([true]);
  });

  it('refuses a database of a newer version', async () => {
    await migratePostgres(pool);
    await pool.query('INSERT INTO schema_version (version) VALUES (99)');
    await expect(migratePostgres(pool)).rejects.toThrow(/schema version 99.*newer/);
  });

  it('widenPostgresColumns lets old columns hold dates after 2038 and large ids', async () => {
    await migratePostgres(pool);
    const { id } = await learn('kept');
    const narrow = `SELECT table_name || '.' || column_name FROM information_schema.columns
      WHERE table_schema = '${schema}' AND data_type = 'integer' AND column_name ~ '(_at|_until|_from|id)$'`;
    expect(await values(narrow)).toEqual([]);
    await pool.query(`
      ALTER TABLE knowledge_memory ALTER COLUMN id TYPE INTEGER, ALTER COLUMN valid_until TYPE INTEGER;
      ALTER SEQUENCE knowledge_memory_id_seq AS INTEGER;`);
    await widenPostgresColumns(pool);
    expect(await values(narrow)).toEqual([]);
    await pool.query(`SELECT setval('knowledge_memory_id_seq', 3000000000)`);
    const until = Date.UTC(2040, 0, 1) / 1000;
    expect(await learn('far away', { valid_until: until })).toMatchObject({ id: 3_000_000_001, valid_until: until });
    expect((await createPostgresAdapter(pool).getKnowledgeMemoryById(id))!.fact).toBe('kept');
  });
});
