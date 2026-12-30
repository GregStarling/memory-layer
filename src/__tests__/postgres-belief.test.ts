/** What only Postgres can get wrong about beliefs. The store laws compare what it holds with the other stores. */
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { createPostgresAdapter } from '../adapters/postgres/index.js';
import { migratePostgres } from '../adapters/postgres/migrations.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { createMemory } from '../composition/quick.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { OPERATOR } from '../contracts/belief.js';
import type { BeliefNode, Ref } from '../contracts/belief.js';
import { SchemaUpgradeRequiredError } from '../contracts/errors.js';
import type { MemoryScope } from '../contracts/identity.js';
import { admit } from '../core/belief/admit.js';
import { commit, open } from '../core/belief/commit.js';
import { Graph } from '../core/belief/graph.js';
import { ask } from '../core/belief/program.js';
import type { Program } from '../core/belief/program.js';
import { decide } from '../core/belief/rule.js';
import type { RulingInput } from '../core/belief/rule.js';
import { createRegexExtractor } from '../core/extractor.js';
import { createMemoryManager } from '../core/manager.js';
import { createExtractiveSummarizer } from '../summarizers/extractive.js';
import { POSTGRES_TEST_URL, setupPgConcurrency } from './concurrency/concurrency-harness.js';
import type { PgConcurrencyEnv } from './concurrency/concurrency-harness.js';
import { backTo510, insertAs510 } from './helpers/postgres-5.1.0.js';
import { makeScope } from './test-helpers.js';

const HERE = makeScope();
const fact = (id: number): Ref => ({ kind: 'fact', id });
const managerOf = (asyncAdapter: AsyncStorageAdapter) =>
  createMemoryManager({ asyncAdapter, scope: HERE, sessionId: 's1', summarizer: createExtractiveSummarizer(), autoCompact: false });
const activeIn = async (store: AsyncStorageAdapter) => (await store.getActiveKnowledgeMemory(HERE)).map((row) => row.fact).sort();

function* rule(act: RulingInput['act'], target: Ref, scope: MemoryScope = HERE): Program<void> {
  const draft = yield* open(scope);
  yield* decide(draft, OPERATOR, { act, target, reason: 'wrong' });
  yield* commit(draft);
}
/** Any later program, which settles what earlier writes have left. */
function* settle(): Program<void> {
  yield* commit(yield* open(HERE));
}
function* everyNode(): Program<BeliefNode[]> {
  return yield* ask({ op: 'page', after: 0, limit: 100_000 });
}

describe.skipIf(!POSTGRES_TEST_URL)('beliefs on Postgres', { timeout: 120_000 }, () => {
  let env: PgConcurrencyEnv;
  let pool: pg.Pool;
  let store: AsyncStorageAdapter;

  beforeEach(async () => {
    env = await setupPgConcurrency();
    pool = env.controlPool as pg.Pool;
    store = env.control;
  }, 60_000);
  afterEach(() => env.teardown(), 60_000);

  const run = <T>(program: () => Program<T>, on = store, scope: MemoryScope = HERE): Promise<T> => on.runBeliefProgram!(program, scope);
  const learn = (text: string, more: object = {}) =>
    store.insertKnowledgeMemory({ ...HERE, fact: text, fact_type: 'reference', source: 'manual', confidence: 'high', ...more });
  const learnAll = (count: number, more: (i: number) => object = () => ({})) =>
    store.insertKnowledgeMemories(
      Array.from({ length: count }, (_, i) => ({
        ...HERE, fact: `fact ${i}`, fact_type: 'reference' as const, source: 'manual' as const, confidence: 'high' as const, ...more(i),
      })),
    );
  const derivedFrom = (...ids: number[]) => ({ fact_subject: 'derived:rule', tags: ['derived:rule'], source_turn_ids: ids });
  const rows = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
  const value = async (sql: string, params: unknown[] = []) => Object.values((await rows(sql, params))[0])[0];

  /** An adapter whose statements go through `on` first, which may count them or fail them. */
  const watched = (on: () => void): AsyncStorageAdapter =>
    createPostgresAdapter({
      query: (sql: string, params?: unknown[]) => pool.query(sql, params),
      async connect() {
        const client = await pool.connect();
        const query = async (sql: string, params?: unknown[]) => {
          if (!/^(COMMIT|ROLLBACK)/.test(sql)) on();
          return client.query(sql, params);
        };
        return { query, release: () => client.release() };
      },
    } as never);

  it('asks for the upgrade with a typed error, does everything else without it, and needs no restart after it', async () => {
    await backTo510(pool);
    const old = createPostgresAdapter(pool);
    const { id } = await old.insertKnowledgeMemory({ ...HERE, fact: 'uses mysql', fact_type: 'reference', source: 'manual', confidence: 'high' });
    await old.retireKnowledgeMemory(id);
    expect(await old.getActiveKnowledgeMemory(HERE)).toEqual([]);
    const failure = await run(everyNode, old).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SchemaUpgradeRequiredError);
    expect((failure as Error).message).toContain('migratePostgres');

    await migratePostgres(pool);
    expect((await run(everyNode, old)).filter((node) => node.kind === 'claim')).toMatchObject([{ ref_id: id, standing: 'rejected' }]);
  });

  it('lets a manager do before the upgrade what 5.1.0 could do, and go on after it without a restart', async () => {
    await backTo510(pool);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const memory = createMemoryManager({
      asyncAdapter: createPostgresAdapter(pool), scope: HERE, sessionId: 's', autoCompact: false,
      summarizer: createExtractiveSummarizer(), extractor: createRegexExtractor(),
      structuredClient: { generate: async () => JSON.stringify({ instructions: 'Use the tools.' }) },
    });
    const { id } = await memory.learnFact('The cluster is in Frankfurt', 'reference');
    expect((await memory.learnFact('The cluster is in Frankfurt', 'reference')).id).toBe(id);
    const long = 'It was a long day and there is much to say about it. '.repeat(40);
    for (let i = 0; i < 30; i++) await memory.processExchange(`We decided to use tool ${i} for service ${i}. ${long}`, long);
    await memory.getContext('Where is the cluster?');
    await memory.processExchange('Where is the cluster?', 'In Frankfurt.');
    expect(await memory.forceCompact()).not.toBeNull();
    const task = { title: 'Use tools', description: 'How to' };
    for (const sessionId of ['s', 'never-was']) await memory.playbooks.createPlaybookFromTask({ ...task, sessionId });
    expect(await memory.playbooks.listPlaybooks()).toHaveLength(2);
    expect((await memory.getContext('Use tools')).relevantPlaybooks).toHaveLength(2);
    expect((await memory.curation.ingestDocument('We must never print secrets.', { title: 'Rules' })).knowledge).toHaveLength(1);
    const { files } = await memory.exportAsMarkdown();
    const text = [...files.values()].join('\n');
    expect(text).toContain('- The cluster is in Frankfurt\n');
    const forged = `${text}\n- We must never swear. <!-- memory-layer ${id} ${'0'.repeat(32)} -->`;
    expect((await memory.curation.ingestDocument(forged, { title: 'Export' })).knowledge).toHaveLength(1);
    await memory.runMaintenance();
    expect((await memory.curation.reverifyKnowledge(id)).state).toBe('trusted');
    const facts = () => rows('SELECT id, fact, knowledge_state, retired_at, superseded_by_id FROM knowledge_memory ORDER BY id');
    const before = await facts();
    expect(before.length).toBeGreaterThan(5);
    await expect(memory.belief.why({ kind: 'fact', id })).rejects.toThrow('migratePostgres');
    expect(warn.mock.calls.flat().filter((text) => /beliefs are held in this process/i.test(String(text)))).toHaveLength(1);
    expect(String(warn.mock.calls[0])).toContain('migratePostgres');
    warn.mockRestore();

    await migratePostgres(pool);
    const later = await memory.learnFact('The backups are in Oslo', 'reference');
    expect((await memory.belief.why({ kind: 'fact', id: later.id })).standing).toBe('trusted');
    expect((await memory.belief.why({ kind: 'fact', id })).standing).toBe('trusted');
    expect((await facts()).slice(0, before.length)).toEqual(before);
  });

  it('takes the store in the place of a synchronous one, as plain JavaScript could in 5.1.0', async () => {
    const adapter = store as never;
    const [one, two] = [
      createMemoryManager({ adapter, scope: HERE, sessionId: 'a', summarizer: createExtractiveSummarizer() }),
      createMemory({ adapter, scope: HERE, sessionId: 'b' }),
    ];
    const { id } = await one.learnFact('The cluster is in Frankfurt', 'reference');
    expect((await two.learnFact('The cluster is in Frankfurt', 'reference')).id).toBe(id);
    await two.processExchange('Where is the cluster?', 'In Frankfurt.');
    await two.runMaintenance();
    expect((await one.search('Frankfurt')).knowledge.map(({ item }) => item.id)).toEqual([id]);
    expect((await one.belief.why({ kind: 'fact', id })).voices).toBeGreaterThan(0);
    expect(() => one.exportBundle()).toThrow('not available on this deployment');
  });

  describe('refuses in raw SQL', () => {
    const refused = async (sql: string, why: RegExp) => expect(pool.query(sql), sql).rejects.toThrow(why);

    it('a second claim node of a fact, and trust without a voice', async () => {
      await learn('uses mysql');
      await run(everyNode);
      const copy = (changes: object) =>
        `INSERT INTO belief_node SELECT (jsonb_populate_record(n, '${JSON.stringify({ node_id: 900, ...changes })}')).* FROM belief_node n WHERE kind = 'claim'`;
      for (const other of [{}, { said_at: 5 }, { origin: 'ann' }, { stance: 'denied' }, { start_offset: 0, end_offset: 4 }]) {
        await refused(copy(other), /idx_belief_node_one_claim/);
      }
      await refused(copy({ ref_id: 7, standing: 'trusted', voices: 0, authority: 0 }), /belief_node_check/);
      await pool.query(copy({ ref_id: 7 }));
    });

    it('an input, support or ruling of another tenant', async () => {
      const [mine, theirs] = [await learn('uses mysql'), await learn('uses mysql', { tenant_id: 'other' })];
      await run(everyNode);
      await run(everyNode, store, theirs);
      const nodeOf = (id: number) => `(SELECT node_id FROM belief_node WHERE ref_kind = 'fact' AND ref_id = ${id} AND kind = 'claim')`;
      const support = `(SELECT support_id FROM belief_support WHERE tenant_id = '${mine.tenant_id}' LIMIT 1)`;
      await refused(`INSERT INTO belief_input VALUES ('${mine.tenant_id}', ${support}, ${nodeOf(theirs.id)}, 9)`, /belief_input_tenant_id_in_node_fkey/);
      await refused(`INSERT INTO belief_support VALUES (900, '${mine.tenant_id}', ${nodeOf(theirs.id)}, 1, 'for')`, /belief_support_tenant_id_out_node_fkey/);
      await refused(
        `INSERT INTO belief_ruling (tenant_id, event_id, act, node_id, reach, home_scope, ruled_at, by_principal, by_voice, reason)
         VALUES ('${mine.tenant_id}', 1, 'reject', ${nodeOf(theirs.id)}, 'scope', '{}', 1, 'x', 'operator', 'x')`,
        /belief_ruling_tenant_id_node_id_fkey/,
      );
    });

    it('a change of what was recorded, but not of what follows from it', async () => {
      const { id } = await learn('uses mysql');
      await run(() => rule('reject', fact(id)));
      await refused(`UPDATE memory_event_log SET payload = '{}'`, /memory_event_log keeps/);
      await refused(`UPDATE belief_node SET claim_key = 'other'`, /belief_node keeps/);
      await refused(`UPDATE belief_support SET role = 'against'`, /belief_support keeps/);
      await refused(`UPDATE belief_input SET place = 4`, /belief_input keeps/);
      await refused(`UPDATE belief_ruling SET act = 'restore'`, /belief_ruling keeps/);
      for (const table of ['belief_node', 'belief_support', 'belief_input', 'belief_ruling']) {
        await refused(`DELETE FROM ${table}`, /DELETE refused/);
      }
      await pool.query('UPDATE belief_ruling SET settled = FALSE');
      await pool.query('UPDATE belief_node SET level = level + 1');
    });
  });

  describe('adoption', () => {
    /** Everything in the tables, without the numbers that depend on how often it was tried. */
    const held = async () => {
      const nodes = await rows(`SELECT kind, ref_id::int, origin, standing, voices, authority, level, claim_key, carried_state,
        ROW_NUMBER() OVER (ORDER BY node_id)::int AS place FROM belief_node ORDER BY node_id`);
      const links = await rows(`SELECT role, o.kind AS out, o.ref_id::int AS of, i.kind AS in, i.ref_id::int AS from, place FROM belief_support
        JOIN belief_input USING (support_id) JOIN belief_node o ON o.node_id = out_node JOIN belief_node i ON i.node_id = in_node
        ORDER BY support_id, place`);
      const facts = await rows('SELECT id::int, knowledge_state, retired_at, evidence_count FROM knowledge_memory ORDER BY id');
      return { nodes, links, facts };
    };

    it('ends the same wherever it is cut short, and a rebuild changes nothing', async () => {
      const states = ['trusted', 'provisional', 'candidate', 'disputed', 'superseded'] as const;
      const [first] = await learnAll(1_200, (i) => ({ knowledge_state: states[i % 5], ...(i % 7 === 3 && { retired_at: 5 }) }));
      await store.insertKnowledgeMemories([
        { ...first, id: undefined, ...derivedFrom(first.id), fact: 'follows' } as never,
      ]);
      // Batches of 1,000: every third statement of the first, and of the last.
      const before = await rows('SELECT id::int, knowledge_state, retired_at, evidence_count FROM knowledge_memory ORDER BY id');
      let cuts = 0;
      for (let at = 1; ; at += 3) {
        let asked = 0;
        const failing = watched(() => {
          if ((asked += 1) === at) throw new Error('cut short');
        });
        const done = await run(everyNode, failing).catch((error: Error) => {
          if (error.message !== 'cut short') throw error;
          return null;
        });
        if (done) break;
        cuts += 1;
        expect(await value(`SELECT COUNT(*)::int % 1000 FROM belief_node WHERE kind = 'claim'`)).toBe(0);
      }
      expect(cuts).toBeGreaterThan(5);
      const cutShort = await held();
      expect(cutShort.facts).toEqual(before);
      expect(cutShort.nodes.filter((node) => node.kind === 'claim')).toHaveLength(1_201);
      expect(cutShort.links.at(-1)).toMatchObject({ role: 'for', of: Number(first.id) + 1_200, from: Number(first.id) });
      expect(await run(() => new Graph().rebuild(500))).toEqual([]);

      await pool.query(`BEGIN; SET LOCAL session_replication_role = replica;
        TRUNCATE belief_input, belief_support, belief_ruling, belief_node; UPDATE memory_head SET upgrade_cursor = NULL; COMMIT`);
      await run(everyNode);
      expect(await held()).toEqual(cutShort);
    });

    const claims = () => value(`SELECT COUNT(*)::int FROM belief_node WHERE kind = 'claim'`);
    const say = (on = store) => on.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'hello' });

    it('gets ahead with each write, which succeeds whatever becomes of that', async () => {
      await learnAll(250);
      await backTo510(pool);
      await migratePostgres(pool);
      const warnings: unknown[] = [];
      const logger = { debug() {}, info() {}, error() {}, warn: (...args: unknown[]) => void warnings.push(args) };
      const upgraded = createPostgresAdapter(pool, { logger });
      await pool.query(`ALTER TABLE belief_node ADD CONSTRAINT full_disk CHECK (kind <> 'claim')`);
      const kept = await say(upgraded);
      expect(await upgraded.getTurnById(kept.id)).toEqual(kept);
      expect(warnings).toHaveLength(1);
      await pool.query('ALTER TABLE belief_node DROP CONSTRAINT full_disk');

      // Not in the middle of what the host wants done at once.
      await upgraded.transaction(() => say(upgraded));
      expect(await claims()).toBe(0);
      const adopted: unknown[] = [];
      for (let i = 0; i < 4; i += 1) {
        await say(upgraded);
        adopted.push([await claims(), String(await value('SELECT upgrade_cursor FROM memory_head')).split(' ')[0]]);
      }
      expect(adopted).toEqual([[100, 'facts'], [200, 'facts'], [250, 'done'], [250, 'done']]);
      expect(await run(() => new Graph().rebuild(500), upgraded)).toEqual([]);
    });

    it('does not keep the retirement of one fact waiting for the rest', async () => {
      const [premise] = await learnAll(250);
      const conclusion = await learn('follows', derivedFrom(premise.id));
      await backTo510(pool);
      await migratePostgres(pool);
      const upgraded = createPostgresAdapter(pool);
      await upgraded.transaction(() => upgraded.retireKnowledgeMemory(conclusion.id));
      expect(await claims()).toBe(2);
      expect(await activeIn(upgraded)).toHaveLength(250);
      await run(settle, upgraded);
      expect(await claims()).toBe(251);
      expect(await activeIn(upgraded)).toHaveLength(250);
    });

    it('finds each premise first, whoever was logged first, and leaves out one that is gone', async () => {
      const premise = await learn('uses mysql');
      const lost = await learn('ships weekly');
      const conclusion = await learn('needs a schema', derivedFrom(premise.id, lost.id, 987_654));
      await pool.query('DELETE FROM knowledge_memory WHERE id = $1', [lost.id]);
      await pool.query(`DELETE FROM memory_event_log WHERE entity_id = $1`, [String(premise.id)]);
      await run(() => rule('reject', fact(premise.id)));
      expect(await store.getKnowledgeMemoryById(conclusion.id)).toMatchObject({ knowledge_state: 'disputed', retired_at: expect.any(Number) });
    });

    it('shows the evidence that 5.1.0 had seen, and does not count it', async () => {
      const turn = await store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'we use mysql' });
      const { id } = await learn('uses mysql');
      await store.insertKnowledgeEvidence({
        ...HERE, knowledge_memory_id: id, turn_id: turn.id, source_type: 'user_turn', support_polarity: 'contradicts',
        excerpt: 'use mysql', start_offset: 3, end_offset: 12,
      } as never);
      const [node] = (await run(everyNode)).filter(({ ref_kind }) => ref_kind === 'turn');
      expect(node).toMatchObject({ ref_id: turn.id, start_offset: 3, end_offset: 12, said_at: turn.created_at, stance: null });
      expect(await rows('SELECT role FROM belief_support JOIN belief_input USING (support_id) WHERE in_node = $1', [node.node_id])).toEqual([{ role: 'noted' }]);
    });

    it('takes a fact for derived only if it is marked so, as the other stores do', async () => {
      const turn = await learn('uses mysql');
      const { id } = await learn('metrics are kept', { fact_subject: 'derived:metric', source_turn_ids: [turn.id] });
      await run(() => rule('reject', fact(turn.id)));
      expect(await store.getKnowledgeMemoryById(id)).toMatchObject({ knowledge_state: 'trusted', retired_at: null });
    });

    it('leaves alone a fact of another tenant that an event of this one names', async () => {
      const theirs = await learn('uses mysql', { tenant_id: 'other' });
      await store.insertMemoryEvent({ ...HERE, entity_kind: 'knowledge_memory', entity_id: String(theirs.id), event_type: 'knowledge.created', payload: {} });
      expect(await run(everyNode)).toEqual([]);
      expect(await value('SELECT COUNT(*)::int FROM belief_node')).toBe(0);
      expect(await store.getKnowledgeMemoryById(theirs.id)).toEqual(theirs);
    });

    it('takes up at the first write of a process what 5.1.0 has added since the last one', async () => {
      await learn('uses mysql');
      await run(settle);
      await insertAs510(pool, HERE, 'written by 5.1.0');
      const claims = `SELECT COUNT(*)::int FROM belief_node WHERE kind = 'claim'`;
      expect(await value(claims)).toBe(1);
      await createPostgresAdapter(pool).insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'Hello.' });
      expect(await value(claims)).toBe(2);
    });

    it('takes up the 200 facts that a process of 5.1.0 adds meanwhile and later, and none revives what was rejected', async () => {
      await learnAll(1_200);
      const { id: rejected } = await learn('uses mysql');
      const text = (i: number) => (i % 10 === 0 ? 'uses mysql' : `written by 5.1.0: ${i}`);
      const write = async (from: number, to: number) => {
        for (let i = from; i < to; i += 1) await insertAs510(pool, HERE, text(i));
      };
      const writing = write(0, 100);
      await run(() => rule('reject', fact(rejected)));
      await writing;
      await write(100, 200);
      await managerOf(store).runMaintenance();

      const without = `SELECT COUNT(*)::int FROM knowledge_memory k WHERE NOT EXISTS (
        SELECT 1 FROM belief_node n WHERE ref_kind = 'fact' AND kind = 'claim' AND ref_id = k.id AND n.tenant_id = k.tenant_id)`;
      expect(await value(without)).toBe(0);
      expect(await value(`SELECT COUNT(*)::int FROM knowledge_memory`)).toBe(1_401);
      const active = (await store.getActiveKnowledgeMemory(HERE)).map((row) => row.fact);
      expect(active.filter((held) => held.startsWith('written by 5.1.0'))).toHaveLength(180);
      expect(active).not.toContain('uses mysql');
      // 5.1.0 did not say who spoke. What this version inserted is the word of its host, said when the
      // database wrote it, which may be a second after the host dated the row.
      expect(await rows(`SELECT origin, COUNT(*)::int,
          bool_and(n.said_at = COALESCE(k.said_at, k.created_at) AND n.said_at - k.created_at BETWEEN 0 AND 60) AS dated
        FROM belief_node n JOIN knowledge_memory k ON k.id = ref_id WHERE kind = 'source' GROUP BY origin ORDER BY origin`)).toEqual([
        { origin: 'legacy:5.1.0', count: 200, dated: true },
        { origin: 'unlabelled:host', count: 1_201, dated: true },
      ]);
      expect(await run(() => new Graph().rebuild(500))).toEqual([]);
    });
  });

  describe('a fact that its caller takes back', () => {
    it('is ruled out in the same transaction, and what rests on it falls with the next commit', async () => {
      const premise = await learn('uses mysql');
      const conclusion = await learn('needs a schema', derivedFrom(premise.id));
      await expect(
        store.transaction(async () => {
          await store.retireKnowledgeMemory(premise.id);
          throw new Error('changed my mind');
        }),
      ).rejects.toThrow('changed my mind');
      expect(await value('SELECT COUNT(*)::int FROM belief_ruling')).toBe(0);
      expect(await store.getKnowledgeMemoryById(premise.id)).toEqual(premise);

      await store.retireKnowledgeMemory(premise.id, 5_000);
      await store.retireKnowledgeMemory(premise.id, 6_000);
      expect(await rows('SELECT act, ref_id::int, settled, by_voice FROM belief_ruling')).toEqual([
        { act: 'reject', ref_id: premise.id, settled: false, by_voice: 'person' },
      ]);
      expect(await store.getKnowledgeMemoryById(conclusion.id)).toMatchObject({ retired_at: null });
      await run(settle);
      expect(await store.getKnowledgeMemoryById(conclusion.id)).toMatchObject({ retired_at: expect.any(Number) });
      expect(await store.getKnowledgeMemoryById(premise.id)).toMatchObject({ retired_at: 5_000, retired_reason: 'caller' });
    });

    it('comes back when it is taught again, and stays when another is taken back', async () => {
      const lives = async (on: AsyncStorageAdapter) => {
        const memory = managerOf(on);
        const [berlin, weekly, nightly] = [
          await memory.learnFact('The office is in Berlin', 'reference'),
          await memory.learnFact('The team ships weekly', 'reference'),
          await memory.learnFact('Backups run at night', 'reference'),
        ];
        const seen: string[][] = [];
        for (const { id } of [berlin, weekly, nightly]) {
          await on.retireKnowledgeMemory(id);
          if (id === berlin.id) await memory.learnFact('The office is in Berlin', 'reference');
          seen.push(await activeIn(on));
        }
        await run(settle, on);
        return [...seen, await activeIn(on)];
      };
      const expected = await lives(wrapSyncAdapter(createInMemoryAdapter()));
      expect(expected.at(-1)).toEqual(['The office is in Berlin']);
      expect(await lives(store)).toEqual(expected);
      expect(await run(() => new Graph().rebuild(500))).toEqual([]);
    });

    it('comes back too if the clock of the server is ahead of that of the host', async () => {
      const { id } = await learn('uses mysql');
      await pool.query('UPDATE memory_head SET last_recorded_at = last_recorded_at + 600');
      await store.retireKnowledgeMemory(id);
      await learn('uses mysql');
      await run(settle);
      expect(await activeIn(store)).toEqual(['uses mysql']);
    });

    it('stays out when it is only read again: in an old turn, under an old date, or by 5.1.0', async () => {
      const said = await store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'we use mysql', created_at: 1_000 });
      const summary = await store.insertWorkingMemory({
        ...HERE, session_id: 's1', summary: 'they use mysql', key_entities: [], topic_tags: [], turn_id_start: said.id, turn_id_end: said.id,
        turn_count: 1, compaction_trigger: 'manual',
      });
      await store.retireKnowledgeMemory((await learn('uses mysql')).id);
      await learn('uses mysql', { source_turn_ids: [said.id] });
      await learn('uses mysql', { source_working_memory_id: summary.id });
      await learn('uses mysql', { created_at: 1_000 });
      await insertAs510(pool, HERE, 'uses mysql');
      expect(await activeIn(store)).toHaveLength(4);
      await run(settle);
      expect(await activeIn(store)).toEqual([]);
    });

    it('is taken back by the method alone, as before', async () => {
      const { id } = await learn('uses mysql');
      const { retireKnowledgeMemory } = store;
      await retireKnowledgeMemory(id);
      expect(await activeIn(store)).toEqual([]);
    });

    it('is out even if an operator had taught it', async () => {
      const claim = { ...HERE, fact: 'uses mysql', normalized_fact: 'uses mysql', fact_type: 'reference', source: 'manual', confidence: 'high' } as const;
      const statement = { ref: null, origin: 'operator', voice: 'operator', occasion: null, stance: 'asserted', saidAt: null } as const;
      const { row } = await run(() => admit({ scope: HERE, principal: OPERATOR, statement, claim, role: 'for' }));
      await store.retireKnowledgeMemory(row!.id);
      await run(settle);
      expect((await run(everyNode)).find((node) => node.kind === 'claim')).toMatchObject({ standing: 'rejected' });
      expect(await store.getActiveKnowledgeMemory(HERE)).toEqual([]);
    });

    it('is ruled out even if somebody wrote it without an event', async () => {
      const { id } = await learn('uses mysql');
      await pool.query('DELETE FROM memory_event_log');
      await store.retireKnowledgeMemory(id);
      expect(await rows('SELECT act, ref_id::int FROM belief_ruling')).toContainEqual({ act: 'reject', ref_id: id });
    });

    it('is only put away by maintenance, until its caller says more', async () => {
      const { id } = await learn('uses mysql');
      await store.retireKnowledgeMemory(id, 5_000, { reason: 'maintenance' });
      expect(await value('SELECT COUNT(*)::int FROM belief_ruling')).toBe(0);
      await store.retireKnowledgeMemory(id, 6_000);
      expect(await store.getKnowledgeMemoryById(id)).toMatchObject({ retired_at: 5_000, retired_reason: 'caller' });
      expect(await value('SELECT COUNT(*)::int FROM belief_ruling')).toBeGreaterThan(0);
    });
  });

  it('asks at most 40 times for a correction with 3,000 dependents', async () => {
    const premise = await learn('uses mysql');
    await learnAll(3_000, () => derivedFrom(premise.id));
    await run(everyNode);
    let asked = 0;
    const counted = watched(() => (asked += 1));
    await run(() => rule('reject', fact(premise.id)), counted);
    expect(asked).toBeLessThanOrEqual(40);
    expect(await store.getActiveKnowledgeMemory(HERE)).toEqual([]);
  });

  describe('events', () => {
    it('are stored without the state before, and read with it', async () => {
      const { id } = await learn('uses mysql');
      await store.updateKnowledgeMemory(id, { trust_score: 0.25 });
      await store.touchKnowledgeMemory(id);
      await pool.query('UPDATE knowledge_memory SET trust_score = 0.75 WHERE id = $1', [id]);
      await store.retireKnowledgeMemory(id, 5_000, { reason: 'maintenance' });
      const { events } = await store.getMemoryEventsByEntity(HERE, 'knowledge_memory', String(id));
      const [created, updated, touched, retired] = events.map(({ payload }) => payload as Record<string, Record<string, unknown>>);
      expect(updated.before).toEqual(created.after);
      expect(touched.before).toEqual(updated.after);
      // Changed by somebody who logs nothing.
      expect(retired.before).toEqual({ ...touched.after, trust_score: 0.75 });
      const stored = await rows(`SELECT payload ? 'before' AS whole, before_event_id::int AS by FROM memory_event_log ORDER BY event_id`);
      const [first, second] = [Number(events[0].event_id), Number(events[1].event_id)];
      expect(stored).toEqual([{ whole: false, by: null }, { whole: false, by: first }, { whole: false, by: second }, { whole: true, by: null }]);

      await pool.query('DELETE FROM memory_event_log WHERE event_id = $1', [first]);
      const [left] = (await store.getMemoryEventsByEntity(HERE, 'knowledge_memory', String(id))).events;
      expect(left.payload).toEqual({ ...updated, before: null });
    });

    it('a number that a host wrote as the state before stays that number', async () => {
      const event = { ...HERE, entity_kind: 'turn' as const, entity_id: '7', event_type: 'turn.created' as const };
      const first = await store.insertMemoryEvent({ ...event, payload: { after: { count: 1 } } });
      const payload = { before: Number(first.event_id), after: { count: 2 } };
      expect((await store.insertMemoryEvent({ ...event, payload })).payload).toEqual(payload);
      expect((await store.listMemoryEvents(HERE)).events[1].payload).toEqual(payload);
    });

    it('give the past by a few entries of the index, however many there are', async () => {
      const facts = await learnAll(20);
      const [cut] = (await store.listMemoryEvents(HERE)).events.slice(-1);
      await pool.query(
        `INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, entity_kind, entity_id, event_type, payload, created_at)
         SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, entity_kind, entity_id, 'knowledge.touched', payload, 1
         FROM memory_event_log CROSS JOIN generate_series(1, 200)`,
      );
      await pool.query('ANALYZE memory_event_log');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const alone = createPostgresAdapter({ query: client.query.bind(client), connect: async () => client } as never);
        const scans = async () =>
          (await client.query(`SELECT seq_scan::int AS all, idx_tup_fetch::int AS found FROM pg_stat_xact_user_tables WHERE relid = 'memory_event_log'::regclass`)).rows[0];
        const before = await scans();
        for (const at of [cut.event_id, String(Number.MAX_SAFE_INTEGER)]) {
          const items: Array<Record<string, unknown>> = [];
          for (let cursor: number | undefined | null; cursor !== null; ) {
            const page = await alone.listEntitiesAt!(HERE, 'knowledge_memory', at, { cursor, limit: 7 });
            items.push(...page.items);
            cursor = page.nextCursor;
          }
          expect(items.map((item) => String(item.id))).toEqual(facts.map(({ id }) => String(id)).sort());
        }
        const after = await scans();
        expect(after.all).toBe(before.all);
        expect(after.found - before.found).toBeLessThanOrEqual(2 * 3 * facts.length);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  });
});
