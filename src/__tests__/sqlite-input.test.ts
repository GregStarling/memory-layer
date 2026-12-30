import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSQLiteAdapterWithEmbeddings } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { ValidationError } from '../contracts/errors.js';
import { buildMemoryContext } from '../core/context.js';
import { searchEpisodes } from '../core/episodic.js';
import { runMaintenance } from '../core/maintenance.js';
import { makeScope } from './test-helpers.js';

const HERE = makeScope();

describe('what the SQLite adapter refuses', () => {
  let store: ReturnType<typeof createSQLiteAdapterWithEmbeddings>;
  beforeEach(() => {
    store = createSQLiteAdapterWithEmbeddings(':memory:');
  });
  afterEach(() => store.close());

  it.each([0, -1, 2.5, Infinity, NaN])('a limit of %s, on every list and search', (limit) => {
    const vector = new Float32Array([1]);
    const lists: Record<string, () => unknown> = {
      getActiveTurnsPaginated: () => store.getActiveTurnsPaginated(HERE, { limit }),
      searchTurns: () => store.searchTurns(HERE, 'a', { limit }),
      findTurnsByWords: () => store.findTurnsByWords!(HERE, { groups: [['a']], limit }),
      listUnextractedWorkingMemory: () => store.listUnextractedWorkingMemory!(HERE, limit),
      getActiveKnowledgeMemoryPaginated: () => store.getActiveKnowledgeMemoryPaginated(HERE, { limit }),
      searchKnowledge: () => store.searchKnowledge(HERE, 'a', { limit }),
      searchKnowledgeCrossScope: () => store.searchKnowledgeCrossScope(HERE, 'tenant', 'a', { limit }),
      getRecentKnowledgeMemoryAudits: () => store.getRecentKnowledgeMemoryAudits(HERE, limit),
      getKnowledgeMemoryAuditsForKnowledge: () => store.getKnowledgeMemoryAuditsForKnowledge(HERE, 1, limit),
      getRecentCompactionLogs: () => store.getRecentCompactionLogs(HERE, limit),
      searchPlaybooks: () => store.searchPlaybooks(HERE, 'a', { limit }),
      searchPlaybooksCrossScope: () => store.searchPlaybooksCrossScope(HERE, 'tenant', 'a', { limit }),
      listMemoryEvents: () => store.listMemoryEvents(HERE, { limit }),
      listMemoryEventsCrossScope: () => store.listMemoryEventsCrossScope(HERE, 'tenant', { limit }),
      listEntitiesAt: () => store.listEntitiesAt!(HERE, 'turn', '1', { limit }),
      listSourceDocuments: () => store.listSourceDocuments(HERE, { limit }),
      findSimilar: () => store.embeddings.findSimilar(HERE, vector, { limit }),
      findSimilarCrossScope: () => store.embeddings.findSimilarCrossScope(HERE, 'tenant', vector, { limit }),
    };
    for (const [name, list] of Object.entries(lists)) expect(list, name).toThrow(ValidationError);
  });

  it.each(['a\0b', '\ud800'])('text that it could not give back: %j', (text) => {
    expect(() => store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: text })).toThrow(ValidationError);
    expect(() => store.insertKnowledgeMemory({ ...HERE, fact: text, fact_type: 'entity', source: 'manual', confidence: 'high' })).toThrow(ValidationError);
    expect(() => store.insertWorkItem({ ...HERE, kind: 'objective', title: text })).toThrow(ValidationError);
    expect(store.listMemoryEvents(HERE).events).toEqual([]);
    const { id } = store.insertWorkItem({ ...HERE, kind: 'objective', title: 'ship' });
    expect(() => store.updateWorkItem(id, { title: text })).toThrow(ValidationError);
    expect(store.getWorkItemById(id)!.title).toBe('ship');
  });
});

describe('what the package asks of it', () => {
  it.each([[0, 0], [0.3, 1], [1.5, 2], [Number.MAX_SAFE_INTEGER, 3], [Infinity, 3]])(
    'a context of at most %s facts is searched for with a limit that it takes',
    async (maxKnowledgeItems, expected) => {
      const store = createSQLiteAdapterWithEmbeddings(':memory:');
      const queryVector = new Float32Array([1]);
      for (const city of ['Paris', 'Rome', 'Oslo']) {
        const { id } = store.insertKnowledgeMemory({ ...HERE, fact: `an office is in ${city}`, fact_type: 'entity', source: 'manual', confidence: 'high' });
        await store.embeddings.storeEmbedding(id, queryVector);
      }
      const warn = vi.fn();
      for (const crossScopeLevel of [undefined, 'tenant'] as const) {
        const context = await buildMemoryContext(wrapSyncAdapter(store), HERE, {
          policy: { maxKnowledgeItems }, relevanceQuery: 'office', crossScopeLevel, queryVector, embeddingAdapter: store.embeddings,
          logger: { debug: warn, info: () => undefined, warn, error: warn },
        });
        expect(context.relevantKnowledge).toHaveLength(expected);
      }
      expect(warn).not.toHaveBeenCalledWith('memory.context.semantic_search_failed', expect.anything());
      store.close();
    },
  );

  it('a retirement by maintenance, which the caller can make their own, but not the reverse', async () => {
    const store = createSQLiteAdapterWithEmbeddings(':memory:');
    const [stale, kept] = ['stale', 'kept'].map((fact) =>
      store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'entity', source: 'manual', confidence: 'high', knowledge_state: 'provisional', created_at: 1_000 }).id);
    store.retireKnowledgeMemory(kept, 2_000);
    const outcome = (id: number) => {
      const { retired_at, retired_reason } = store.getKnowledgeMemoryById(id)!;
      return { retired_at, retired_reason };
    };

    expect((await runMaintenance(wrapSyncAdapter(store), HERE)).retiredKnowledgeIds).toEqual([stale]);
    const byMaintenance = outcome(stale);
    expect(byMaintenance.retired_reason).toBe('maintenance');
    const events = store.listMemoryEvents(HERE).events.length;
    store.retireKnowledgeMemory(stale, 3_000, { reason: 'maintenance' });
    expect(store.listMemoryEvents(HERE).events).toHaveLength(events);
    store.retireKnowledgeMemory(stale);
    expect(outcome(stale)).toEqual({ ...byMaintenance, retired_reason: 'caller' });
    expect(store.listMemoryEvents(HERE, { entityId: String(stale) }).events.at(-1)!.payload).toMatchObject({
      before: { retired_reason: 'maintenance' }, after: { retired_reason: 'caller' }, patch: outcome(stale),
    });

    store.retireKnowledgeMemory(kept, 3_000, { reason: 'maintenance' });
    expect(outcome(kept)).toEqual({ retired_at: 2_000, retired_reason: 'caller' });
    store.close();
  });

  it('facts of two tenants touched at once, each at the end of its own log', () => {
    const store = createSQLiteAdapterWithEmbeddings(':memory:');
    const scopes = [HERE, makeScope({ tenant_id: 'other' })];
    const ids = [0, 1, 0, 1, 0].map((i) =>
      store.insertKnowledgeMemory({ ...scopes[i], fact: 'one', fact_type: 'entity', source: 'manual', confidence: 'high' }).id);
    store.touchKnowledgeMemories(ids);
    const ends = scopes.map((scope) => store.getTemporalWatermark('temporal', scope)!.last_event_id);
    expect(ends).toEqual(['10', '9']);
    expect(ends).toEqual(scopes.map((scope) => store.listMemoryEvents(scope).events.at(-1)!.event_id));
    store.close();
  });

  it('episodes without a cap on their number', async () => {
    const store = createSQLiteAdapterWithEmbeddings(':memory:');
    const deps = { adapter: wrapSyncAdapter(store), scope: HERE, client: { generate: vi.fn() } as never };
    expect(await searchEpisodes(deps, { query: 'office', limit: Number.MAX_SAFE_INTEGER })).toEqual([]);
    await expect(searchEpisodes(deps, { query: 'office', limit: Infinity })).rejects.toThrow(ValidationError);
    store.close();
  });
});
