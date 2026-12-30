/**
 * What a host meets around the in-memory and wrapped adapters: copies and decorators of the
 * wrapper, bodies it cannot hold, and facts retired before the belief store hears of it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { OPERATOR, type Principal } from '../contracts/belief.js';
import { UnsupportedAsyncTransactionError } from '../contracts/errors.js';
import { inTransaction } from '../contracts/native-sync.js';
import type { StorageAdapter } from '../contracts/storage.js';
import { admit } from '../core/belief/admit.js';
import { commit, open } from '../core/belief/commit.js';
import { exportBundle, importBundle } from '../core/bundles.js';
import { createRegexExtractor } from '../core/extractor.js';
import { createMemoryManager } from '../core/manager.js';
import type { MemoryManagerConfig } from '../core/manager.js';

const scope = { tenant_id: 't', system_id: 'a', scope_id: 's' };

const STORES: ReadonlyArray<[string, () => StorageAdapter]> = [
  ['memory', () => createInMemoryAdapter()],
  ['sqlite', () => createSQLiteAdapter(':memory:')],
];

const managerOn = (asyncAdapter: AsyncStorageAdapter, options: Partial<MemoryManagerConfig> = {}) =>
  createMemoryManager({
    asyncAdapter,
    scope,
    sessionId: 'x',
    summarizer: async (turns) => ({ summary: `We use PostgreSQL for the database. ${turns.length}`, key_entities: [], topic_tags: [] }),
    extractor: createRegexExtractor(),
    monitorPolicy: {
      softTurnThreshold: 2, hardTurnThreshold: 4, softRetainTurns: 2, hardRetainTurns: 2, floorTurns: 1,
      floorTokens: 1, softTokenThreshold: 5, hardTokenThreshold: 10, softScoreThreshold: 0.01, hardScoreThreshold: 0.02,
    },
    ...options,
  } as MemoryManagerConfig);

describe.each(STORES)('a copy or decorator of a wrapped %s adapter', (_, create) => {
  const COPIES: ReadonlyArray<[string, (wrapped: AsyncStorageAdapter) => AsyncStorageAdapter]> = [
    ['a spread copy', (wrapped) => ({ ...wrapped })],
    ['a decorated transaction', (wrapped) => ({ ...wrapped, transaction: (fn) => wrapped.transaction(fn) })],
  ];

  it.each(COPIES)('stores exchanges, compacts, extracts and revises playbooks: %s', async (_name, copy) => {
    const adapter = copy(wrapSyncAdapter(create()));
    const manager = managerOn(adapter);
    for (let i = 0; i < 8; i += 1) await manager.processExchange(`We use PostgreSQL for the database ${i}.`, `Noted ${i}.`);
    await manager.forceCompact();
    expect((await adapter.getActiveTurns(scope)).length).toBeLessThan(4);
    expect((await adapter.getActiveWorkingMemory(scope)).length).toBeGreaterThan(0);
    expect((await adapter.getActiveKnowledgeMemory(scope)).length).toBeGreaterThan(0);

    const playbook = await manager.createPlaybook({ title: 'p', description: 'd', instructions: 'one' });
    const { playbook: revised } = await manager.revisePlaybook(playbook.id, 'two', 'why');
    expect(revised.instructions).toBe('two');
  });

  it('keeps its own insertTurn in an exchange', async () => {
    const wrapped = wrapSyncAdapter(create());
    const adapter: AsyncStorageAdapter = {
      ...wrapped,
      insertTurn: (input) => wrapped.insertTurn({ ...input, content: `sealed ${input.content.length}` }),
    };
    await managerOn(adapter, { autoCompact: false }).processExchange('secret', 'answer');
    expect((await adapter.getActiveTurns(scope)).map((turn) => turn.content)).toEqual(['sealed 6', 'sealed 6']);
  });
});

describe.each(STORES)('transaction() of a wrapped %s adapter', (_, create) => {
  it('refuses a body that returns a promise, and takes back what it wrote before returning', async () => {
    const wrapped = wrapSyncAdapter(create());
    const fact = (text: string) =>
      wrapped.insertKnowledgeMemory({ ...scope, fact: text, fact_type: 'reference', source: 'manual', confidence: 'high' });
    const body = () => fact('first').then(() => { throw new Error('boom'); });
    await expect(wrapped.transaction(body)).rejects.toThrow(UnsupportedAsyncTransactionError);
    expect(await wrapped.getActiveKnowledgeMemory(scope)).toEqual([]);
    await expect(wrapped.transaction(() => fact('second').then(() => 1))).rejects.toThrow(UnsupportedAsyncTransactionError);
  });

  it('is not run again when the body itself meets the refusal', async () => {
    const wrapped = wrapSyncAdapter(create());
    let runs = 0;
    const own: AsyncStorageAdapter = { ...wrapped, transaction: (fn) => Promise.resolve(fn()) };
    await expect(
      inTransaction(own, async () => {
        runs += 1;
        await wrapped.transaction(async () => undefined);
      }),
    ).rejects.toThrow(UnsupportedAsyncTransactionError);
    expect(runs).toBe(1);
  });
});

// ── Retiring ────────────────────────────────────────────────────────────────

const say = (by: Principal, createdAt?: number) =>
  function* program() {
    return yield* admit({
      scope,
      principal: by,
      statement: { ref: null, origin: by.id, voice: by.voice, occasion: null, stance: 'asserted', saidAt: null },
      claim: { ...scope, fact: 'uses mysql', normalized_fact: 'uses mysql', fact_type: 'reference', source: 'manual', confidence: 'high', created_at: createdAt },
      role: 'for',
    });
  };
const PERSON: Principal = { id: 'ann', voice: 'person' };

function* nextCommit() {
  yield* commit(yield* open(scope));
}

describe('a retired fact in memory', () => {
  it('is still retired at the date its caller gave, after what follows from it is settled', async () => {
    const adapter = createInMemoryAdapter();
    const now = Math.floor(Date.now() / 1000);
    const { row } = adapter.runBeliefProgram!(say(OPERATOR, now - 1_000), scope);
    adapter.retireKnowledgeMemory(row!.id, now - 500);
    const manager = createMemoryManager({ adapter, scope, sessionId: 'x', summarizer: async () => ({ summary: 's', key_entities: [], topic_tags: [] }) });
    const then = async () => (await manager.getFactsAt(now - 100)).facts.map((fact) => fact.fact);
    expect(await then()).toEqual([]);
    adapter.runBeliefProgram!(nextCommit, scope);
    expect(await then()).toEqual([]);
    expect(adapter.getKnowledgeMemoryById(row!.id)).toMatchObject({ retired_at: now - 500, knowledge_state: 'disputed' });
  });

  it('by maintenance can be made the caller’s own, and then a model cannot bring it back', () => {
    const adapter = createInMemoryAdapter();
    const { row } = adapter.runBeliefProgram!(say(PERSON), scope);
    adapter.retireKnowledgeMemory(row!.id, 2_000, { reason: 'maintenance' });
    adapter.retireKnowledgeMemory(row!.id);
    expect(adapter.getKnowledgeMemoryById(row!.id)).toMatchObject({ retired_at: 2_000, retired_reason: 'caller' });
    expect(adapter.listMemoryEvents(scope, { entityKind: 'knowledge_memory' }).events.at(-1)).toMatchObject({
      event_type: 'knowledge.retired',
      payload: { before: { retired_reason: 'maintenance' }, after: { retired_reason: 'caller' } },
    });
    expect(adapter.runBeliefProgram!(say({ id: 'bot', voice: 'model' }), scope).outcome).toBe('withheld');

    const events = adapter.listMemoryEvents(scope, {}).events.length;
    adapter.retireKnowledgeMemory(row!.id, 3_000, { reason: 'maintenance' });
    expect(adapter.listMemoryEvents(scope, {}).events).toHaveLength(events);
  });

  it('replaced by an import is not taken back: it can be said again', () => {
    const [source, target] = [createInMemoryAdapter(), createInMemoryAdapter()];
    source.insertKnowledgeMemory({ ...scope, fact: 'uses mysql', normalized_fact: 'uses mysql', fact_type: 'reference', source: 'manual', confidence: 'high', tags: ['billing'] });
    const { row } = target.runBeliefProgram!(say(PERSON), scope);
    const { bundle } = exportBundle(source, 'b', { scope });
    importBundle(target, bundle, { targetScope: scope, conflictResolution: 'overwrite' });
    expect(target.getKnowledgeMemoryById(row!.id)).toMatchObject({ retired_reason: 'maintenance' });
    target.runBeliefProgram!(nextCommit, scope);
    expect(target.runBeliefProgram!(say(PERSON), scope).outcome).not.toBe('withheld');
  });

  it('is retired for a reason that every caller inside the package names', () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const calls = fs
      .readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.startsWith('__tests__'))
      .flatMap((file) => fs.readFileSync(path.join(src, file), 'utf8').match(/\.retireKnowledgeMemory\([^;]*;/g) ?? []);
    expect(calls.length).toBeGreaterThan(2);
    expect(calls.filter((call) => !call.includes('reason:'))).toEqual([]);
  });
});
