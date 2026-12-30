/**
 * The facts of an older store get their nodes without a change to what is believed, and it makes no
 * difference when. A retirement waits only for the nodes of its own fact, and the first program for
 * the rest: that must end as if all of them had been there from the start.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createPostgresAdapter } from '../../adapters/postgres/index.js';
import { migratePostgres } from '../../adapters/postgres/migrations.js';
import { NEVER_JUDGED } from '../../adapters/shared/input.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import { readUpgradeReport } from '../../adapters/shared/upgrade-report.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { BeliefNode, BeliefSupport } from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { KnowledgeMemory, KnowledgeState } from '../../contracts/types.js';
import { admit } from '../../core/belief/admit.js';
import { commit, open } from '../../core/belief/commit.js';
import { Graph } from '../../core/belief/graph.js';
import { ask } from '../../core/belief/program.js';
import type { Program } from '../../core/belief/program.js';
import { runMaintenance } from '../../core/maintenance.js';
import { backTo510 } from '../helpers/postgres-5.1.0.js';
import { openPostgres, POSTGRES_ENABLED } from '../property/backends.js';
import { check, dropStretches, violated } from '../property/kit.js';
import type { Rng } from '../property/kit.js';
import { turnInto510 } from '../sqlite-old-files.js';
import { makeScope } from '../test-helpers.js';

const { postgresRows, sqliteRows } = await import(new URL('rows.mjs', import.meta.url).href);

const HERE = makeScope();
const NOW = 1_798_100_000;
/** Of a few texts and slots, so that facts repeat, contradict and rest on each other. */
const CLAIMS = ['uses mysql', 'uses postgres', 'ships weekly', 'ships daily', 'the office is in Paris'];

interface Fact { claim: number; state: KnowledgeState; retired: boolean; from: number[] }
type Step = { op: 'fact'; fact: Fact } | { op: 'retire' | 'put away'; which: number } | { op: 'write' } | { op: 'wait' };
/** The facts that are there at first were written by 5.1.0, or else by a host of this version that runs no programs. */
interface Case { by510: boolean; old: Fact[]; steps: Step[] }

const genFact = (rng: Rng): Fact => ({
  claim: rng.int(CLAIMS.length),
  state: (['trusted', 'trusted', 'provisional', 'candidate', 'disputed', 'superseded'] as const)[rng.int(6)],
  retired: rng.chance(0.15),
  from: rng.chance(0.4) ? Array.from({ length: 1 + rng.int(2) }, () => rng.int(12)) : [],
});
function genStep(rng: Rng): Step {
  const which = rng.int(12);
  if (rng.chance(0.5)) return { op: 'retire', which };
  if (rng.chance(0.5)) return { op: 'fact', fact: { ...genFact(rng), retired: false } };
  return rng.chance(0.2) ? { op: 'put away', which } : { op: rng.chance(0.5) ? 'write' : 'wait' };
}
function* shrinkCase(life: Case): Iterable<Case> {
  for (const steps of dropStretches(life.steps)) yield { ...life, steps };
  for (const old of dropStretches(life.old)) yield { ...life, old };
}

function* nothing(): Program<void> {}
function* settle(scope: MemoryScope = HERE): Program<void> {
  yield* commit(yield* open(scope));
}
function* graph(): Program<{ nodes: BeliefNode[]; supports: BeliefSupport[]; wrong: unknown[] }> {
  const nodes = yield* ask({ op: 'page', after: 0, limit: 100_000 });
  const supports = yield* ask({ op: 'supports', out: nodes.map((node) => node.node_id) });
  return { nodes, supports, wrong: yield* new Graph().rebuild(100) };
}

const insert = async (store: AsyncStorageAdapter, { claim, state, retired, from }: Fact, ids: number[], age = 0): Promise<void> => {
  const sources = from.flatMap((i) => ids[i] ?? []);
  const { id } = await store.insertKnowledgeMemory({
    ...HERE, fact: CLAIMS[claim], fact_type: 'reference', source: 'manual', confidence: 'high', knowledge_state: state,
    slot_key: claim < 4 ? `slot ${claim >> 1}` : null, fact_value: CLAIMS[claim],
    ...(age > 0 && { created_at: Math.floor(Date.now() / 1000) - age }),
    ...(retired && { retired_at: NOW - 50 }),
    ...(sources.length > 0 && { fact_subject: 'derived:rule', tags: ['derived:rule'], source_turn_ids: sources }),
  });
  ids.push(id);
};

/** Makes a store with the facts, and gives it back as this version opens it. */
type Start = (by510: boolean, fill: (store: AsyncStorageAdapter) => Promise<void>) => Promise<AsyncStorageAdapter>;

/**
 * What is believed in the end, and on what grounds, without the numbers that depend on the order of adoption.
 * For what is out, neither why nor who had said it: it may fall with its source before its caller takes it back, or after.
 */
async function live(start: Start, { by510, old, steps }: Case, atOnce: boolean, wait: () => void): Promise<string[]> {
  const ids: number[] = [];
  const store = await start(by510, async (fresh) => {
    // Before any retirement: 5.1.0 has stopped by then.
    for (const fact of old) await insert(fresh, fact, ids, by510 ? 100 : 0);
  });
  if (atOnce) await store.runBeliefProgram!(nothing, HERE);
  for (const step of steps) {
    if (step.op === 'fact') await insert(store, step.fact, ids);
    else if (step.op === 'wait') wait();
    else if (step.op === 'write') await store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'hello' });
    else if (ids[step.which]) {
      await store.retireKnowledgeMemory(ids[step.which], undefined, { reason: step.op === 'retire' ? 'caller' : 'maintenance' });
    }
  }
  await store.runBeliefProgram!(() => settle(), HERE);
  const { nodes, supports, wrong } = await store.runBeliefProgram!(graph, HERE);
  if (wrong.length > 0) violated('rebuild', JSON.stringify(wrong));
  const place = (id: number) => ids.indexOf(id);
  const named = new Map(nodes.map((node) => [node.node_id, `${node.kind} ${place(node.ref_id)} ${node.origin}`]));
  const held = nodes.map(({ node_id: id, standing, voices, authority }) => `${named.get(id)} ${standing} ${standing === 'rejected' || `${voices} ${authority}`}`);
  const links = supports.map(({ out_node, role, inputs }) => `${named.get(out_node)} ${role} ${inputs.map((id) => named.get(id)).sort()}`);
  const rows = await Promise.all(ids.map((id) => store.getKnowledgeMemoryById(id)));
  const facts = rows.map((row) => `fact ${place(row!.id)} ${row!.knowledge_state} ${row!.retired_at !== null} ${place(row!.superseded_by_id ?? 0)}`);
  await store.close();
  return [...held, ...links, ...facts].sort();
}

const law = (start: Start, runs: number, wait: () => void) =>
  check<Case>({
    name: 'adoption in any order',
    runs,
    generate: (rng) => ({
      by510: rng.chance(0.5),
      old: Array.from({ length: 1 + rng.int(12) }, () => genFact(rng)),
      steps: Array.from({ length: 1 + rng.int(8) }, () => genStep(rng)),
    }),
    shrink: shrinkCase,
    test: async (life) => {
      const [expected, found] = [await live(start, life, true, wait), await live(start, life, false, wait)];
      const only = (these: string[], those: string[]) => these.filter((line) => !those.includes(line)).join('\n');
      if (found.join() !== expected.join()) violated('differs', `${only(expected, found)}\n\nbut\n\n${only(found, expected)}`);
    },
  });

interface Row { table: string; row: Record<string, unknown> }
const unpack = (name: string): Buffer => gunzipSync(readFileSync(new URL(`fixtures/${name}.gz`, import.meta.url)));

/** Adopts, maintains and rebuilds a released store. Nothing that was believed in it may change, nor anything that was seen. */
async function keepsItsFacts(store: AsyncStorageAdapter, version: string, rows: () => Promise<Row[]>): Promise<void> {
  const facts = async () => (await rows()).filter(({ table }) => table === 'knowledge_memory').map(({ row }) => row as unknown as KnowledgeMemory);
  const before = await facts();
  const scopes = [...new Map(before.map(({ tenant_id, system_id, workspace_id, collaboration_id, scope_id }) => {
    const scope = { tenant_id, system_id, workspace_id, collaboration_id, scope_id };
    return [JSON.stringify(scope), scope];
  })).values()];
  const seen = async () => Promise.all(scopes.map(async (scope) => (await store.getActiveKnowledgeMemory(scope)).map(({ id }) => id).sort()));
  const seenBefore = await seen();
  for (const scope of scopes) {
    await store.runBeliefProgram!(() => settle(scope), scope);
    await runMaintenance(store, scope);
    expect(await store.runBeliefProgram!(() => new Graph().rebuild(100), scope)).toEqual([]);
  }
  const believed = (rows: KnowledgeMemory[]) => rows.map(({ id, knowledge_state, trust_score }) => ({ id, knowledge_state, trust_score }));
  const after = await facts();
  expect(before.length).toBeGreaterThan(5);
  expect(believed(after)).toEqual(believed(before));
  expect(await seen()).toEqual(seenBefore);
  expect(after.filter((fact) => fact.superseded_by_id !== null && fact.retired_at !== null)).toEqual([]);
  if (version === '2.0.0') expect(after.every((fact) => fact.verification_notes === NEVER_JUDGED && fact.knowledge_state === 'provisional')).toBe(true);
}

describe('the facts of an older store', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adoption-'));
  afterAll(() => {
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  it.each(['2.0.0', '3.0.0', '4.1.0', '5.0.0', '5.1.0'])('of %s are believed as before, after maintenance and a rebuild too', async (version) => {
    vi.useFakeTimers({ now: NOW * 1000, toFake: ['Date'] });
    const path = join(directory, `${version}.db`);
    writeFileSync(path, unpack(`${version}.db`));
    const store = wrapSyncAdapter(createSQLiteAdapter(path));
    await keepsItsFacts(store, version, async () => sqliteRows(path));
    await store.close();
  });

  it('are reported where 5.1.0 did not say why they were retired, and one more retirement makes that a correction', async () => {
    vi.useFakeTimers({ now: NOW * 1000, toFake: ['Date'] });
    const path = join(directory, 'report.db');
    const store = wrapSyncAdapter(createSQLiteAdapter(path));
    const learn = (fact: string) => store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'reference', source: 'manual', confidence: 'high' });
    const summarize = (summary: string) =>
      store.insertWorkingMemory({
        ...HERE, session_id: 's1', summary, key_entities: [], topic_tags: [], turn_id_start: 1, turn_id_end: 1, turn_count: 1, compaction_trigger: 'manual',
      });
    const [retired, replaced, standing] = [await learn('uses mysql'), await learn('ships weekly'), await learn('ships daily')];
    await store.retireKnowledgeMemory(retired.id);
    await store.supersedeKnowledgeMemory(replaced.id, standing.id);
    const read = await summarize('read');
    await store.insertKnowledgeMemory({ ...HERE, fact: 'from it', fact_type: 'reference', source: 'manual', confidence: 'high', source_working_memory_id: read.id });
    await summarize('unread');
    await store.close();
    turnInto510(path);

    const upgraded = wrapSyncAdapter(createSQLiteAdapter(path));
    const report = await readUpgradeReport(upgraded, HERE);
    expect(report.retiredWithoutReason.map(({ id }) => id)).toEqual([retired.id]);
    expect(report.unreadSummaries.map(({ summary }) => summary)).toEqual(['unread']);
    await upgraded.retireKnowledgeMemory(retired.id);
    expect((await readUpgradeReport(upgraded, HERE)).retiredWithoutReason).toEqual([]);
    const claim = { ...HERE, fact: 'uses mysql', fact_type: 'reference', source: 'user_stated', confidence: 'high' } as const;
    const statement = { ref: { kind: 'turn', id: 1 }, origin: 'ann', voice: 'person', occasion: null, stance: 'asserted', saidAt: NOW - 10 } as const;
    const again = () => admit({ scope: HERE, principal: { id: 'ann', voice: 'person' }, statement, claim, role: 'for' });
    expect((await upgraded.runBeliefProgram!(again, HERE)).outcome).toBe('withheld');
    await upgraded.close();
  });

  it('are not touched when the file is opened, nor is any other row', () => {
    const path = join(directory, 'opened.db');
    writeFileSync(path, unpack('5.1.0.db'));
    const rows = (): Row[] =>
      (sqliteRows(path) as Row[])
        .filter(({ table }) => !['schema_meta', 'memory_head', 'store_secret'].includes(table))
        // A column that the upgrade adds is null.
        .map(({ table, row }) => ({ table, row: Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) }));
    const before = rows();
    createSQLiteAdapter(path).close();
    expect(rows()).toEqual(before);
  });

  it('end the same whenever they are adopted', async () => {
    vi.useFakeTimers({ now: NOW * 1000, toFake: ['Date'] });
    let files = 0;
    const start: Start = async (by510, fill) => {
      vi.setSystemTime(NOW * 1000);
      const path = join(directory, `${(files += 1)}.db`);
      const fresh = wrapSyncAdapter(createSQLiteAdapter(path));
      await fill(fresh);
      if (!by510) return fresh;
      await fresh.close();
      turnInto510(path);
      return wrapSyncAdapter(createSQLiteAdapter(path));
    };
    await law(start, 100, () => vi.setSystemTime(Date.now() + 1_000));
  }, 300_000);

  describe.skipIf(!POSTGRES_ENABLED)('on Postgres', () => {
    let backend: Awaited<ReturnType<typeof openPostgres>>;
    beforeAll(async () => {
      vi.useRealTimers();
      backend = await openPostgres();
    }, 60_000);
    afterAll(() => backend.close());

    it.each(['2.0.0', '5.1.0'])('of %s are believed as before, after maintenance and a rebuild too', async (version) => {
      const { default: pg } = await import('pg');
      const schema = `adopted_${version.replaceAll('.', '_')}_${process.pid}`;
      const pool = new pg.Pool({ connectionString: process.env.POSTGRES_TEST_URL, options: `-c search_path=${schema},public` });
      try {
        await pool.query(`CREATE SCHEMA ${schema}`);
        await pool.query(unpack(`postgres-${version}.sql`).toString('utf8'));
        await migratePostgres(pool);
        const rows = async (): Promise<Row[]> =>
          ((await postgresRows(pool, schema)) as Row[]).sort((a, b) => Number(a.row.id) - Number(b.row.id));
        // Older versions also retired here what they superseded.
        const both = (await rows()).filter(({ row }) => row.superseded_by_id && row.retired_at);
        expect(both.length).toBeGreaterThan(0);
        await keepsItsFacts(createPostgresAdapter(pool, { ownsPool: false }), version, rows);
      } finally {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await pool.end();
      }
    }, 60_000);

    it('end the same whenever they are adopted', async () => {
      const pool = backend.pool as Pool;
      const start: Start = async (by510, fill) => {
        await backend.open();
        await fill(createPostgresAdapter(pool, { ownsPool: false }));
        if (by510) {
          await backTo510(pool);
          await migratePostgres(pool);
        }
        return createPostgresAdapter(pool, { ownsPool: false });
      };
      await law(start, 25, () => undefined);
    }, 600_000);
  });
});
