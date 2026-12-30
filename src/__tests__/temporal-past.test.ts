/** What asking about the past gives, costs and leaves behind. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { createPostgresAdapter } from '../adapters/postgres/index.js';
import { migratePostgres } from '../adapters/postgres/migrations.js';
import { REPLAYED_KINDS } from '../adapters/shared/recorder.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { normalizeScope, type MemoryScope } from '../contracts/identity.js';
import type { ContextPolicy } from '../contracts/policy.js';
import type { NewKnowledgeMemory } from '../contracts/types.js';
import { createMemoryManager, type MemoryManager } from '../core/manager.js';
import { stateAt } from '../core/temporal.js';
import { MEMORY, SQLITE, after, openPostgres, plain, POSTGRES_ENABLED, sorted, type Backend } from './property/backends.js';
import { SCOPES, check, findFailure, overHistories, violated, type History, type Property } from './property/kit.js';
import { backTo510 } from './helpers/postgres-5.1.0.js';
import { turnInto23, turnInto510 } from './sqlite-old-files.js';
import { makeScope } from './test-helpers.js';

const HERE = normalizeScope(makeScope());
const THERE = normalizeScope(makeScope({ tenant_id: 'another-tenant' }));

const statement = (fact: string, more: Partial<NewKnowledgeMemory> = {}): NewKnowledgeMemory => ({
  ...HERE,
  fact,
  fact_type: 'reference',
  source: 'manual',
  confidence: 'high',
  ...more,
});
const manage = (store: AsyncStorageAdapter, scope: MemoryScope = HERE, contextPolicy?: Partial<ContextPolicy>): MemoryManager =>
  createMemoryManager({
    asyncAdapter: store,
    scope,
    sessionId: 's1',
    autoCompact: false,
    closeAdapter: false,
    contextPolicy,
    summarizer: async () => ({ summary: 'said', key_entities: [], topic_tags: [] }),
  });

describe('a snapshot', () => {
  const TWO_TENANTS = {
    max: 18,
    scopes: ['A', 'F'] as const,
    weights: { wait: 4, turn: 2, fact: 8, updateFact: 3, touch: 1, retire: 3, supersede: 3, work: 1, state: 1, summary: 1 },
  };
  const holdsThePresent = (backend: Backend): Property<History> => ({
    name: 'a snapshot of now holds the knowledge that live reads give',
    runs: 200,
    ...overHistories(TWO_TENANTS),
    test: (history) =>
      after(backend, history, async ({ store }) => {
        const adapter = backend.sync ? wrapSyncAdapter(store as never) : (store as AsyncStorageAdapter);
        for (const scope of [SCOPES.A, SCOPES.F]) {
          const manager = manage(adapter, scope, { maxKnowledgeItems: 1000 });
          const { context, profile } = await manager.captureSnapshot('alpha');
          const live = await manager.getContext('alpha');
          const seen = (items: readonly unknown[]): string => JSON.stringify(sorted(items.map(plain)));
          if (seen(context.relevantKnowledge) !== seen(live.relevantKnowledge)) violated('the context differs');
          const said = (held: typeof profile): string => seen(Object.values(held!.sections).flat());
          if (said(profile) !== said(await manager.getProfile())) violated('the profile differs');
        }
      }),
  });

  it.each([MEMORY, SQLITE])('holds what live reads give, whatever two tenants did ($name)', { timeout: 300_000 }, (backend) =>
    check(holdsThePresent(backend)));

  it('would be noticed if it were one event behind', async () => {
    const behind: Backend = {
      name: 'behind',
      sync: false,
      open() {
        const store = wrapSyncAdapter(createInMemoryAdapter());
        return {
          ...store,
          async getTemporalWatermark(...args) {
            const watermark = await store.getTemporalWatermark(...args);
            return watermark && { ...watermark, last_event_id: String(Math.max(0, Number(watermark.last_event_id) - 1)) };
          },
        };
      },
    };
    expect(await findFailure(holdsThePresent(behind))).not.toBeNull();
  });
});

it('reads no more of the log after many events of one fact', async () => {
  const store = wrapSyncAdapter(createInMemoryAdapter());
  let read = 0;
  const counting: AsyncStorageAdapter = {
    ...store,
    async listMemoryEvents(...args) {
      const page = await store.listMemoryEvents(...args);
      read += page.events.length;
      return page;
    },
  };
  const { id } = await store.insertKnowledgeMemory(statement('much read'));
  const manager = manage(counting);
  for (let i = 0; i < 1200; i += 1) await store.touchKnowledgeMemory(id);
  const { knowledge } = await manager.getStateAt(Math.floor(Date.now() / 1000));
  await manager.captureSnapshot();
  expect(knowledge).toMatchObject([{ access_count: 1201 }]);
  expect(read).toBe(0);
});

describe('a SQLite file', () => {
  let directory: string;
  let path: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'temporal-past-'));
    path = join(directory, 'memory.db');
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });
  // The word index itself cannot be read back; the tables below it, which can, hold all of it.
  const everyRow = (db: Database.Database): unknown[] =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '*_words' ORDER BY name").pluck().all() as string[])
      .map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]);

  it('knows since when the log of each tenant is complete, and calls nothing before the upgrade exact', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const at = 1_800_000_000;
    const old = createSQLiteAdapter(path);
    old.insertKnowledgeMemory(statement('in the log'));
    old.insertKnowledgeMemory({ ...statement('older than the log'), ...THERE });
    old.close();
    turnInto23(path);
    const db = new Database(path);
    db.exec(`
      DELETE FROM memory_event_log WHERE tenant_id = '${THERE.tenant_id}';
      DELETE FROM memory_head;
      UPDATE projection_watermarks SET cutover_at = NULL;`);
    db.close();

    vi.setSystemTime((at + 100) * 1000);
    const store = wrapSyncAdapter(createSQLiteAdapter(path));
    vi.setSystemTime((at + 200) * 1000);
    expect(await manage(store).getStateAt(at + 1)).toMatchObject({ exact: false, cutoverAt: at, knowledge: [{ fact: 'in the log' }] });
    const theirs = manage(store, THERE);
    expect(await theirs.getStateAt(at + 1)).toMatchObject({ exact: false, cutoverAt: at + 100, knowledge: [{ fact: 'older than the log' }] });
    expect(await theirs.getStateAt(at + 101)).toMatchObject({ exact: false, cutoverAt: at + 100, knowledge: [{ fact: 'older than the log' }] });
    await store.insertKnowledgeMemory({ ...statement('new'), ...THERE });
    vi.setSystemTime((at + 201) * 1000);
    expect(await theirs.getStateAt(at + 200)).toMatchObject({ exact: true, knowledge: [{ fact: 'older than the log' }, { fact: 'new' }] });
    await store.close();
  });

  it('shows after an upgrade what 5.1.0 showed, and does not call it exact', async () => {
    const old = wrapSyncAdapter(createSQLiteAdapter(path));
    const at = await writeOutOfOrder(old);
    await old.close();
    turnInto510(path);
    const db = new Database(path);
    db.prepare('UPDATE projection_watermarks SET cutover_at = ?').run(at - 1000);
    db.close();
    const store = wrapSyncAdapter(createSQLiteAdapter(path));
    await showsWhat510Showed(store, at);
    await isExactAfterTheNextWrite(store);
    await store.close();
  });

  it('calls no answer exact while another process may still commit what it wrote in that second', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const store = wrapSyncAdapter(createSQLiteAdapter(path));
    const other = new Database(path);
    await store.insertKnowledgeMemory(statement('before'));
    vi.setSystemTime(1_800_000_010_000);
    const ask = () => manage(store).getStateAt(1_800_000_005);
    other.exec('BEGIN IMMEDIATE');
    expect(await ask()).toMatchObject({ exact: false, reason: expect.stringContaining('another process') });
    other.exec('COMMIT');
    expect(await ask()).toMatchObject({ exact: true, knowledge: [{ fact: 'before' }] });
    other.close();
    await store.close();
  });

  it('is the same, table by table, after every question about the past', async () => {
    const store = wrapSyncAdapter(createSQLiteAdapter(path));
    const db = new Database(path, { readonly: true });
    await leavesNothing(store, async () => everyRow(db));
    db.close();
    await store.close();
  });
});

describe.skipIf(!POSTGRES_ENABLED)('a Postgres database', () => {
  it('shows before and after an upgrade what 5.1.0 showed, and does not call it exact', { timeout: 60_000 }, async () => {
    const backend = await openPostgres();
    try {
      const at = await writeOutOfOrder((await backend.open()) as AsyncStorageAdapter);
      await backTo510(backend.pool);
      await backend.pool.query(
        `INSERT INTO projection_watermarks (projection_name, last_event_id, updated_at, cutover_at)
         SELECT 'temporal', MAX(event_id), $1, $1 FROM memory_event_log`, [at - 1000]);
      const waiting = createPostgresAdapter(backend.pool);
      await showsWhat510Showed(waiting, at);
      await showsItsTexts(waiting);
      await migratePostgres(backend.pool);
      const store = createPostgresAdapter(backend.pool);
      await showsWhat510Showed(store, at);
      await isExactAfterTheNextWrite(store);
    } finally {
      await backend.close();
    }
  });

  it('is the same, table by table, after every question about the past', { timeout: 60_000 }, async () => {
    const backend = await openPostgres();
    try {
      const store = (await backend.open()) as AsyncStorageAdapter;
      const { rows } = await backend.pool.query('SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY 1');
      await leavesNothing(store, () =>
        Promise.all(rows.map(async ({ tablename }) =>
          [tablename, (await backend.pool.query(`SELECT t::text FROM "${tablename}" t ORDER BY 1`)).rows])));
    } finally {
      await backend.close();
    }
  });
});

const factsOf = (facts: readonly { fact: string }[]): string[] => facts.map(({ fact }) => fact).sort();
const NEIGHBOUR = normalizeScope({ ...HERE, scope_id: 'next-door' });

/** Writes with dates that do not tell the order, and gives a time in the middle of them. */
async function writeOutOfOrder(store: AsyncStorageAdapter): Promise<number> {
  const at = Math.floor(Date.now() / 1000) - 1000;
  const learn = (fact: string, created_at: number, more: Partial<NewKnowledgeMemory> = {}) =>
    store.insertKnowledgeMemory(statement(fact, { created_at, ...more }));
  await learn('first', at - 20);
  await learn('dated next year', at + 31_536_000);
  await learn('ordinary', at - 10);
  await learn('later', at + 50);
  await learn('imported later, dated before', at - 500);
  await learn('shared next door', at - 5, { ...NEIGHBOUR, visibility_class: 'tenant' });
  return at;
}

async function showsWhat510Showed(store: AsyncStorageAdapter, at: number): Promise<void> {
  const inexact = { exact: false, reason: expect.stringMatching(/version/) };
  const manager = manage(store);
  const held = ['first', 'imported later, dated before', 'ordinary'];
  const state = await manager.getStateAt(at);
  expect(state).toMatchObject({ ...inexact, watermarkEventId: expect.any(String) });
  expect(factsOf(state.knowledge)).toEqual(held);
  const { facts, ...answer } = await manager.getFactsAt(at);
  expect(answer).toMatchObject(inexact);
  expect(factsOf(facts)).toEqual(held);

  const wide = await manager.getFactsAt(at, { level: 'tenant' });
  expect(wide).toMatchObject(inexact);
  expect(factsOf(wide.facts)).toEqual([...held, 'shared next door']);

  const passed = await manager.diffState(at - 15, at + 50);
  expect(passed).toMatchObject(inexact);
  expect(factsOf(passed.events.map(({ payload }) => payload.after as { fact: string }))).toEqual(['later', 'ordinary']);
  expect(factsOf(await manager.pollForChanges(new Date((at + 1) * 1000)))).toEqual(['dated next year', 'later']);
}

/** Nobody has ruled over anything there. */
async function showsItsTexts(store: AsyncStorageAdapter): Promise<void> {
  const manager = manage(store);
  await store.insertTurn({ ...HERE, session_id: 's', actor: 'ann', role: 'user', content: 'Good morning.' });
  expect((await manager.recall({ start_at: 0, end_at: 2_147_483_647 })).turns).toMatchObject([{ content: 'Good morning.' }]);
  expect((await manager.getContext('first')).relevantKnowledge).not.toEqual([]);
  expect(await manager.temporal.getLastRulingId()).toBe(0);
}

/** What was written before the upgrade has certainly happened by then, whatever its date. */
async function isExactAfterTheNextWrite(store: AsyncStorageAdapter): Promise<void> {
  await store.insertKnowledgeMemory(statement('new'));
  const at = Math.floor(Date.now() / 1000);
  await vi.waitUntil(() => Date.now() >= (at + 1) * 1000 + 20, { timeout: 5000 });
  const state = await manage(store).getStateAt(at);
  expect(state).toMatchObject({ exact: true });
  expect(factsOf(state.knowledge)).toEqual(['dated next year', 'first', 'imported later, dated before', 'later', 'new', 'ordinary']);
}

describe('what other scopes hold', () => {
  const shared = { ...NEIGHBOUR, visibility_class: 'tenant' } as const;
  const seconds = (): number => Math.floor(Date.now() / 1000);

  it('is in a past above scope level only if they shared it', async () => {
    const store = wrapSyncAdapter(createInMemoryAdapter());
    const task = { session_id: 's1', kind: 'objective', status: 'open' } as const;
    await store.insertKnowledgeMemory(statement('ours'));
    await store.insertKnowledgeMemory(statement('shared', shared));
    await store.insertKnowledgeMemory(statement('private', NEIGHBOUR));
    await store.insertWorkItem({ ...shared, ...task, title: 'shared' });
    await store.insertWorkItem({ ...NEIGHBOUR, ...task, title: 'private' });
    const manager = createMemoryManager({
      asyncAdapter: store, scope: HERE, sessionId: 's1', autoCompact: false, crossScopeLevel: 'tenant',
      summarizer: async () => ({ summary: '', key_entities: [], topic_tags: [] }),
    });
    const { knowledge, workItems } = await manager.getStateAt(seconds());
    expect(factsOf(knowledge)).toEqual(['ours', 'shared']);
    expect(workItems.map(({ title }) => title)).toEqual(['shared']);
    expect(factsOf((await manager.getFactsAt(seconds(), { level: 'tenant' })).facts)).toEqual(['ours', 'shared']);
  });

  it('is asked for by kind, only where something of that kind was shared', async () => {
    const store = wrapSyncAdapter(createInMemoryAdapter());
    for (let i = 0; i < 20; i += 1) await store.insertKnowledgeMemory(statement(`fact ${i}`, { ...shared, scope_id: `other-${i}` }));
    const { last_event_id: eventId } = (await store.getTemporalWatermark('temporal', HERE))!;
    const asked = vi.spyOn(store, 'listEntitiesAt');
    const state = await stateAt(store, HERE, { eventId }, seconds(), { sessionId: 's1', level: 'tenant' });
    expect(state.knowledge).toHaveLength(20);
    // All but the state of the session, which is worked out.
    expect(asked).toHaveBeenCalledTimes(20 + REPLAYED_KINDS.length - 1);
  });
});

it('gives the changes after a cursor that are not older than a date, when asked for both', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
  try {
    const store = wrapSyncAdapter(createInMemoryAdapter());
    for (let i = 0; i < 5; i += 1) {
      vi.setSystemTime((1_800_000_000 + i * 10) * 1000);
      await store.insertKnowledgeMemory(statement(`fact ${i}`));
    }
    const feed = async (cursor: string, second: number) =>
      (await manage(store).listKnowledgeChanges({ cursor, since: new Date((1_800_000_000 + second) * 1000) })).changes.map(({ knowledge }) => knowledge.fact);
    expect(await feed('1', 25)).toEqual(['fact 3', 'fact 4']);
    expect(await feed('4', 25)).toEqual(['fact 4']);
  } finally {
    vi.useRealTimers();
  }
});

/** Asks everything, before and after the log began, for a tenant that has written and one that has not. */
async function leavesNothing(store: AsyncStorageAdapter, everyRow: () => Promise<unknown>): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await store.insertKnowledgeMemory(statement('imported', { created_at: now - 600 }));
  await manage(store).processTurn('user', 'What was imported?');
  await vi.waitUntil(() => Date.now() >= (now + 2) * 1000, { timeout: 5000 });
  const before = await everyRow();
  for (const scope of [HERE, THERE]) {
    const manager = manage(store, scope);
    for (const at of [now - 500, now]) {
      await manager.getContextAt(at, 'imported');
      await manager.getStateAt(at, { includeCoordinationState: true });
      await manager.getSessionBootstrapAt(at);
      await manager.getFactsAt(at);
      await manager.diffState(at - 1, at);
      await manager.pollForChanges(new Date(at * 1000));
    }
    await manager.captureSnapshot('imported');
  }
  expect(await everyRow()).toEqual(before);
}
