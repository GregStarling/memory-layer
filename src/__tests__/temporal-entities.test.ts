import { describe, expect, it } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { REPLAYED_KINDS } from '../adapters/shared/recorder.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { MemoryEventEntityKind, TemporalId } from '../contracts/temporal.js';
import type { NewKnowledgeMemory } from '../contracts/types.js';
import { createMemoryManager } from '../core/manager.js';
import { entitiesFromLog, factsAt } from '../core/temporal.js';
import { MEMORY, after, type Backend } from './property/backends.js';
import { SCOPES, check, findFailure, overHistories, violated, type History, type Property } from './property/kit.js';
import { makeScope } from './test-helpers.js';

const KINDS: readonly MemoryEventEntityKind[] = [...REPLAYED_KINDS, 'knowledge_candidate', 'source_document', 'context_contract'];

type Store = Pick<AsyncStorageAdapter, 'listMemoryEvents' | 'listMemoryEventsCrossScope' | 'listEntitiesAt'>;

async function listed(store: Store, kind: MemoryEventEntityKind, cut: TemporalId): Promise<unknown[]> {
  const items: unknown[] = [];
  let cursor: number | undefined;
  do {
    const page = await store.listEntitiesAt!(SCOPES.A, kind, cut, { limit: 3, cursor });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return items;
}

/** At every fourth event, what the adapter lists is what its log says. */
const agrees = (backend: Backend): Property<History> => ({
  name: 'entitiesFromLog gives what listEntitiesAt gives',
  runs: 1000,
  ...overHistories({ max: 24, scopes: ['A', 'B'] }),
  test: (history) =>
    after(backend, history, async ({ store }) => {
      const { events } = await store.listMemoryEvents(SCOPES.A, { limit: 500 });
      const cuts = ['0', ...events.filter((_, i) => i % 4 === 0 || i === events.length - 1).map((event) => event.event_id)];
      for (const cut of cuts) {
        for (const kind of KINDS) {
          const fromLog = await entitiesFromLog(store as AsyncStorageAdapter, SCOPES.A, kind, cut);
          if (JSON.stringify(fromLog) !== JSON.stringify(await listed(store as Store, kind, cut))) violated(`${kind} differs`, `at ${cut}`);
        }
      }
    }),
});

describe('entitiesFromLog', () => {
  it('gives what listEntitiesAt gives, for any history and cut', { timeout: 120_000 }, () => check(agrees(MEMORY)));

  it('would notice an index that keeps what was deleted, or that looks past the cut', { timeout: 120_000 }, async () => {
    const faults = {
      'keeps the deleted': (store: AsyncStorageAdapter): Partial<AsyncStorageAdapter> => ({
        listEntitiesAt: async (scope, kind, cut) => {
          const { events } = await store.listMemoryEvents(scope, { entityKind: kind, limit: 500 });
          const images = new Map(events.filter(({ event_id }) => Number(event_id) <= Number(cut)).flatMap((event) => (event.payload.after ? [[event.entity_id, event.payload.after]] : [])));
          return { items: [...images].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, image]) => image as Record<string, unknown>), hasMore: false, nextCursor: null };
        },
      }),
      'looks past the cut': (store: AsyncStorageAdapter): Partial<AsyncStorageAdapter> => ({
        listEntitiesAt: (scope, kind, cut, page) => store.listEntitiesAt!(scope, kind, cut === '0' ? cut : String(Number(cut) + 1), page),
      }),
    };
    for (const [fault, plant] of Object.entries(faults)) {
      const backend: Backend = {
        name: fault,
        sync: false,
        open: () => {
          const store = wrapSyncAdapter(createInMemoryAdapter());
          return { ...store, ...plant(store) };
        },
      };
      expect(await findFailure(agrees(backend)), fault).not.toBeNull();
    }
  });
});

describe('an adapter written for 5.1.0', () => {
  const scope = makeScope();
  const fact = (text: string, more: Partial<NewKnowledgeMemory> = {}): NewKnowledgeMemory => ({
    ...scope, fact: text, fact_type: 'reference', source: 'manual', confidence: 'high', ...more,
  });
  /** Without the members and event fields that came later. */
  const open = (): AsyncStorageAdapter => {
    const adapter = wrapSyncAdapter(createInMemoryAdapter());
    const older: AsyncStorageAdapter = {
      ...adapter,
      async listMemoryEvents(of, query) {
        const { events, nextCursor } = await adapter.listMemoryEvents(of, query);
        return { events: events.map(({ recorded_at: _, ...event }) => event), nextCursor };
      },
      getTemporalWatermark: (name) => adapter.getTemporalWatermark(name),
    };
    for (const member of ['resolveCut', 'listEntitiesAt', 'findTurnsByWords', 'listUnextractedWorkingMemory', 'markWorkingMemoryExtracted'] as const) delete older[member];
    return older;
  };
  const nextSecond = async (): Promise<number> => {
    const at = Math.floor(Date.now() / 1000);
    await new Promise((resolve) => setTimeout(resolve, (at + 1) * 1000 - Date.now() + 5));
    return at;
  };

  it('keeps its past', async () => {
    const adapter = open();
    const manager = createMemoryManager({ adapter, scope, sessionId: 's1', summarizer: async () => ({ summary: '', key_entities: [], topic_tags: [] }) });
    const { id } = await adapter.insertKnowledgeMemory(fact('believed'));
    const at = await nextSecond();
    await adapter.retireKnowledgeMemory(id);
    await adapter.insertKnowledgeMemory(fact('learned later', { valid_from: 1 }));

    expect((await manager.temporal.getFactsAt(at)).facts.map((held) => held.fact)).toEqual(['believed']);
    expect((await manager.temporal.getStateAt(at)).knowledge.map((held) => held.fact)).toEqual(['believed']);
    expect((await manager.temporal.captureSnapshot()).context.relevantKnowledge.map((held) => held.fact)).toEqual(['learned later']);
  });

  it('shows at T what other scopes share, as its context does', async () => {
    const adapter = open();
    const next = { scope_id: 'next-door' };
    await adapter.insertKnowledgeMemory(fact('shared', { ...next, visibility_class: 'workspace' }));
    await adapter.insertKnowledgeMemory(fact('private', next));
    const query = { timestamp: Math.floor(Date.now() / 1000), scope, fallbackToReplay: true };
    expect((await factsAt(adapter, { ...query, level: 'workspace' })).facts.map((held) => held.fact)).toEqual(['shared']);
    expect((await factsAt(adapter, query)).facts).toEqual([]);
  });

  it('shows of other scopes what its context does, or all they share when asked for a level', async () => {
    const adapter = open();
    const ours = { collaboration_id: 'team', scope_id: 'here' };
    const shared = { visibility_class: 'workspace' } as const;
    await adapter.insertKnowledgeMemory(fact('own', ours));
    await adapter.insertKnowledgeMemory(fact('of the team', { ...ours, ...shared, scope_id: 'next-door' }));
    await adapter.insertKnowledgeMemory(fact('of a stranger', { ...shared, scope_id: 'elsewhere' }));
    const { temporal } = createMemoryManager({
      adapter, scope: { ...scope, ...ours }, sessionId: 's1', crossScopeLevel: 'workspace',
      summarizer: async () => ({ summary: '', key_entities: [], topic_tags: [] }),
    });
    const now = Math.floor(Date.now() / 1000);
    const texts = (facts: readonly { fact: string }[]): string[] => facts.map((held) => held.fact).sort();
    expect(texts((await temporal.getContextAt(now)).relevantKnowledge)).toEqual(['of the team', 'own']);
    expect(texts((await temporal.getFactsAt(now)).facts)).toEqual(['of the team', 'own']);
    expect(texts((await temporal.getFactsAt(now, { level: 'workspace' })).facts)).toEqual(['of a stranger', 'of the team', 'own']);
  });
});
