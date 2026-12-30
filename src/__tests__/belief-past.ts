/** Stores whose past is branched and replayed, and the context that `memory.belief` will pass on. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { OPERATOR } from '../contracts/belief.js';
import type { BeliefNode, BeliefRuling, BeliefSupport, ContextReceipt, Principal, Ref } from '../contracts/belief.js';
import { normalizeScope } from '../contracts/identity.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { Stance } from '../contracts/statement.js';
import type { NewKnowledgeMemory } from '../contracts/types.js';
import { admit, derive } from '../core/belief/admit.js';
import { pointAt, withBeliefs } from '../core/belief/branch.js';
import type { BranchContext } from '../core/belief/branch.js';
import { ask } from '../core/belief/program.js';
import type { Program } from '../core/belief/program.js';
import { digestOf, shownIn } from '../core/belief/shown.js';
import { createBeliefCapability } from '../core/capabilities/belief.js';
import { buildMemoryContext } from '../core/context.js';
import type { MemoryManagerConfig } from '../core/manager-config.js';
import { createMemoryManager } from '../core/manager.js';
import { readable } from '../core/readable.js';
import { stateAt, storeOfPast } from '../core/temporal.js';
import { openPostgres, POSTGRES_ENABLED } from './property/backends.js';
import type { Driver, Subject } from './property/belief-store.js';

/** A store under test that is also at hand as an adapter, with a digest of all that it holds. */
export interface Stored extends Subject {
  adapter: AsyncStorageAdapter;
  digest(): Promise<string>;
}
export type StoredDriver = Omit<Driver, 'open'> & { open(): Promise<Stored> };

const hashOf = (rows: unknown): string => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

/** All belief rows of the tenant, read without a program. */
export async function beliefRows(adapter: AsyncStorageAdapter, scope: MemoryScope) {
  const nodes = (await adapter.readBeliefs!({ op: 'page', after: 0, limit: 1e6 }, scope)) as BeliefNode[];
  const keys = Array.from({ length: 200 }, (_, i) => `ruling:${i}`);
  const out = nodes.map((node) => node.node_id);
  return {
    nodes,
    supports: (await adapter.readBeliefs!({ op: 'supports', out }, scope)) as BeliefSupport[],
    rulings: (await adapter.readBeliefs!({ op: 'rulings', keys }, scope)) as BeliefRuling[],
  };
}

function stored(adapter: AsyncStorageAdapter, digest: Stored['digest'], close: () => Promise<void> | void): Stored {
  const subject: Stored = {
    adapter,
    digest,
    run: (program, scope) => adapter.runBeliefProgram!(program, scope),
    insert: (row) => adapter.insertKnowledgeMemory(row),
    fact: (id) => adapter.getKnowledgeMemoryById(id),
    retire: (id, at, reason) => adapter.retireKnowledgeMemory(id, at, { reason }),
    events: () => null,
    kept: () => ({ receipts: [], notices: [] }),
    reopen: () => subject,
    close,
  };
  return subject;
}

async function openMemory(): Promise<Stored> {
  const adapter = wrapSyncAdapter(createInMemoryAdapter());
  const digest = async () => {
    const scope = { tenant_id: 't', system_id: 'a', workspace_id: 'w', scope_id: 's' };
    const rows = [];
    for (const system_id of ['a', 'b']) {
      for (const workspace_id of ['w', 'v']) {
        const of = { ...scope, system_id, workspace_id };
        rows.push(await adapter.listMemoryEvents(of, { limit: 1e6 }), await adapter.getKnowledgeByTimeRange(of, {}));
      }
    }
    return hashOf([rows, await beliefRows(adapter, scope), await adapter.getTemporalWatermark()]);
  };
  return stored(adapter, digest, () => adapter.close());
}

/** Every row of every table, however the adapter writes them. */
export function digestOfFile(file: string): string {
  const db = new Database(file, { readonly: true });
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '*_words' ORDER BY name`).pluck().all() as string[];
    const readable = tables.filter((name) => !/_fts/.test(name));
    return hashOf(readable.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).raw().all()]));
  } finally {
    db.close();
  }
}

async function openSqlite(): Promise<Stored> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'belief-past-'));
  const file = path.join(folder, 'store.db');
  const adapter = wrapSyncAdapter(createSQLiteAdapter(file));
  return stored(adapter, async () => digestOfFile(file), async () => {
    await adapter.close();
    fs.rmSync(folder, { recursive: true });
  });
}

/** A copy of a file that an older version wrote, and the scopes of its facts. */
export function openOldFile(version: string): { adapter: AsyncStorageAdapter; scopes: MemoryScope[]; close(): Promise<void> } {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'belief-old-'));
  const file = path.join(folder, 'store.db');
  const packed = fs.readFileSync(new URL(`upgrade/fixtures/${version}.db.gz`, import.meta.url));
  fs.writeFileSync(file, gunzipSync(packed));
  // Opened first: the oldest have no collaborations yet.
  const adapter = wrapSyncAdapter(createSQLiteAdapter(file));
  const db = new Database(file, { readonly: true });
  const scopes = db
    .prepare('SELECT DISTINCT tenant_id, system_id, workspace_id, collaboration_id, scope_id FROM knowledge_memory')
    .all() as MemoryScope[];
  db.close();
  const close = async () => {
    await adapter.close();
    fs.rmSync(folder, { recursive: true });
  };
  return { adapter, scopes, close };
}

let postgres: (Awaited<ReturnType<typeof openPostgres>> & { counts: string; restart: string }) | null = null;
export async function closeStores(): Promise<void> {
  await postgres?.close();
  postgres = null;
}

async function openStorePg() {
  const store = await openPostgres();
  const { rows } = await store.pool.query(`SELECT sequencename AS name FROM pg_sequences WHERE schemaname = current_schema() ORDER BY 1`);
  const names = rows.map(({ name }: { name: string }) => name);
  return {
    ...store,
    counts: `SELECT ${names.map((name) => `(SELECT concat(last_value, is_called) FROM "${name}")`).join(` || ' ' || `)} AS counts`,
    restart: `SELECT ${names.map((name) => `setval('"${name}"', 1, false)`).join(', ')}`,
  };
}

/** Its digest is one statement for all rows and one for all sequences: a round trip for each table took most of the time. */
async function openPg(): Promise<Stored> {
  const store = (postgres ??= await openStorePg());
  const digest = async () => hashOf([await store.held(), (await store.pool.query({ name: 'counts', text: store.counts })).rows]);
  const adapter = (await store.open()) as AsyncStorageAdapter;
  // Ids from 1 again, as in the other stores.
  await store.pool.query(store.restart);
  return stored(adapter, digest, () => undefined);
}

export const STORES: StoredDriver[] = [
  { name: 'memory', enabled: true, runs: 500, open: openMemory },
  { name: 'sqlite', enabled: true, runs: 500, open: openSqlite },
  { name: 'postgres', enabled: POSTGRES_ENABLED, runs: 500, open: openPg },
];

/** `memory.belief` on a store, with nobody told of it. */
export const beliefsOf = (asyncAdapter: AsyncStorageAdapter, config: MemoryManagerConfig, principal: Principal = OPERATOR) =>
  createBeliefCapability(
    {
      asyncAdapter,
      config,
      onEvent: () => undefined,
      emitKnowledgeChange: () => undefined,
      maybeEmbedKnowledge: async () => undefined,
      openPast: async () => Promise.reject(new Error('these beliefs have no past')),
    },
    principal,
  );

/** What the manager gives a branch, made of the same parts. Reasons are told in one word. */
export function branchContext(
  asyncAdapter: AsyncStorageAdapter,
  { principal = OPERATOR, ...given }: Partial<MemoryManagerConfig> & { scope: MemoryScope; principal?: Principal },
): BranchContext {
  const config = { sessionId: 's', ...given } as MemoryManagerConfig;
  const { scope, sessionId, crossScopeLevel, contextPolicy } = config;
  return {
    asyncAdapter,
    config,
    principal,
    async openPast(cut, at) {
      const held = await stateAt(asyncAdapter, scope, cut, at, { sessionId, level: crossScopeLevel });
      const state = await withBeliefs(held, asyncAdapter, normalizeScope(scope), { cut, at });
      return {
        state,
        contextOf: (then, relevanceQuery) =>
          buildMemoryContext(then.isRuled ? readable(storeOfPast(then, at), { isLive: false }) : storeOfPast(then, at), scope, { sessionId, relevanceQuery, crossScopeLevel, policy: contextPolicy, now: at }),
      };
    },
    beliefsOn: (store) => ({
      ...createBeliefCapability({ ...store, openPast: async () => Promise.reject(new Error('these beliefs have no past')) }, principal),
      why: async (ref) => {
        const nodes = await store.asyncAdapter.runBeliefProgram!(function* (): Program<BeliefNode[]> {
          return yield* ask({ op: 'find', by: 'ref', keys: [`${ref.kind}:${ref.id}`] });
        }, scope);
        const { standing, voices } = nodes.find((node) => node.kind === 'claim')!;
        return { ref, at: { time: 0 }, standing, sets: [], complete: true, voices, echoes: [], against: [], rulings: [], path: [], unseen: 0 };
      },
    }),
  };
}

/** A receipt of what memory shows now, as whoever stores receipts would write it. */
export async function receiptNow(ctx: BranchContext, question: string): Promise<ContextReceipt> {
  const { cut, at } = await pointAt(ctx.asyncAdapter, ctx.config.scope);
  const { state, contextOf } = await ctx.openPast(cut, at);
  const context = await contextOf(state, question);
  return { id: null, cut: cut.eventId, question, askedAt: at, policyHash: '', shown: shownIn(context), digest: digestOf(context) };
}

/** Turns and documents for the statements of a life, which name them by their numbers. */
export async function addWords(adapter: AsyncStorageAdapter, scope: MemoryScope, turns: number, documents = 3): Promise<void> {
  const text = 'It was said that way, and so it was written down.';
  for (let i = 0; i < turns; i += 1) await adapter.insertTurn({ ...scope, session_id: 's', actor: 'ann', role: 'user', content: `${i} ${text}` });
  for (let i = 0; i < documents; i += 1) await adapter.insertSourceDocument({ ...scope, title: `notes ${i}`, content_hash: `hash ${i}` });
}

export const SCOPE: MemoryScope = { tenant_id: 't', system_id: 'a', workspace_id: 'w', scope_id: 's' };

export const memoryOn = (asyncAdapter: AsyncStorageAdapter, given: Partial<MemoryManagerConfig> = {}) =>
  createMemoryManager({ asyncAdapter, scope: SCOPE, sessionId: 's', autoCompact: false, summarizer: async () => ({ summary: '', key_entities: [], topic_tags: [] }), ...given });

/** "the port is 4001" is a value of the slot "the port". Other texts have none. */
export const claimOf = (fact: string, scope = SCOPE): NewKnowledgeMemory => ({
  ...scope, fact, slot_key: / is /.test(fact) ? fact.split(' is ')[0] : null, fact_value: fact.split(' is ')[1] ?? null, normalized_fact: fact, fact_type: 'reference', source: 'manual', confidence: 'high',
});

/** Somebody says or denies something in a turn, and that is heard. */
export async function tell(adapter: AsyncStorageAdapter, who: string, fact: string, { scope = SCOPE, stance = 'asserted' as Stance } = {}): Promise<{ turn: Ref; fact: Ref }> {
  const { id } = await adapter.insertTurn({ ...scope, session_id: 's', actor: who, role: 'user', content: fact });
  const statement = { ref: { kind: 'turn', id }, origin: who, voice: 'person', occasion: 's', stance, saidAt: null } as const;
  const role = stance === 'denied' ? 'against' : 'for';
  const { row } = await adapter.runBeliefProgram!(() => admit({ scope, principal: OPERATOR, statement, claim: claimOf(fact, scope), role }), scope);
  return { turn: { kind: 'turn', id }, fact: { kind: 'fact', id: row!.id } };
}

/** Something is concluded from other things. */
export async function conclude(adapter: AsyncStorageAdapter, fact: string, from: Ref[]): Promise<Ref> {
  const { row } = await adapter.runBeliefProgram!(() => derive({ scope: SCOPE, principal: OPERATOR, out: { claim: claimOf(fact) }, from, recipe: 'model' }), SCOPE);
  return { kind: 'fact', id: row!.id };
}

export async function withStore<T>(driver: StoredDriver, body: (store: Stored) => Promise<T>): Promise<T> {
  const store = await driver.open();
  try {
    return await body(store);
  } finally {
    await store.close();
  }
}
