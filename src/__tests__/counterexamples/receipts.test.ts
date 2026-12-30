/** What reading and re-reading did to facts in 5.1.0. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeScope, type MemoryScope, type ScopeLevel } from '../../contracts/identity.js';
import {
  createInMemoryAdapterWithEmbeddings,
  createMemory,
  createSQLiteAdapterWithEmbeddings,
  type MemoryManager,
} from '../../index.js';
import { makeScope } from '../test-helpers.js';

const DAY = 86_400;
const HERE = normalizeScope(makeScope());
const NEIGHBOUR = normalizeScope(makeScope({ system_id: 'reader' }));
const later = (seconds: number): void => void vi.setSystemTime(Date.now() + seconds * 1000);

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

describe.each([
  ['in-memory', () => createInMemoryAdapterWithEmbeddings()],
  ['SQLite', () => createSQLiteAdapterWithEmbeddings(':memory:')],
])('%s', (_name, open) => {
  let adapter: ReturnType<typeof open>;
  let memory: MemoryManager;
  const manage = (scope: MemoryScope, crossScopeLevel?: ScopeLevel): MemoryManager =>
    createMemory({
      adapter, embeddingAdapter: adapter.embeddings, scope, sessionId: 's1', autoCompact: false, closeAdapter: false, crossScopeLevel,
      policies: { monitor: { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 } },
    });
  const fact = (id: number) => adapter.getKnowledgeMemoryById(id)!;
  beforeEach(() => {
    adapter = open();
    memory = manage(HERE);
  });
  afterEach(() => adapter.close());

  it('SELF-C11 a fact lasts no longer because it was looked up', async () => {
    async function daysOf(text: string, isRead: boolean): Promise<number> {
      const { id } = adapter.insertKnowledgeMemory({
        ...HERE, fact: text, fact_type: 'reference', source: 'promoted_from_working', confidence: 'medium', knowledge_state: 'provisional',
      });
      if (isRead) {
        const found = await memory.search(text, { includeProvisional: true });
        expect(found.knowledge.map(({ item }) => item.id)).toContain(id);
        await memory.getContext(text);
      }
      let days = 0;
      for (; days < 3650 && fact(id).retired_at === null; days += 15) {
        later(15 * DAY);
        await memory.runMaintenance();
      }
      return days;
    }
    const unread = await daysOf('Deploys happen on Fridays', false);
    expect(unread).toBeLessThan(3650);
    expect(await daysOf('Backups happen on Mondays', true)).toBe(unread);
  });

  it('SELF-C12 searching its own guesses does not take a better fact from an agent', async () => {
    const better = 'The project is backed by SQLite.';
    await memory.processTurn('user', better);
    await memory.processTurn('user', better);
    await memory.forceCompact();
    later(20 * DAY);
    const principal = { id: 'agent', voice: 'model' } as const;
    for (let i = 0; i < 8; i += 1) await memory.learnFact(`Note ${i}: agent guess about topic${i}`, 'reference', 'high', undefined, { principal });
    later(DAY);
    for (let i = 0; i < 9; i += 1) await memory.search('agent guess note', { limit: 8 });
    let shown = 0;
    for (let hour = 0; hour < 168; hour += 1) {
      const { relevantKnowledge } = await memory.getContext();
      shown += relevantKnowledge.some((item) => item.fact === better) ? 1 : 0;
      later(3600);
    }
    expect(shown).toBe(168);
  });

  it('SELF-C12 a search changes no context, whoever stored what it finds', async () => {
    for (let i = 0; i < 12; i += 1) {
      await memory.learnFact(`Note ${i}: remark about topic${i}`, 'reference');
      later(60);
    }
    const shown = async () => (await memory.getContext()).relevantKnowledge.map((item) => item.id);
    const before = await shown();
    for (let i = 0; i < 9; i += 1) {
      await memory.search('Note 0 remark about topic0', { limit: 1 });
      later(60);
    }
    expect(await shown()).toEqual(before);
  });

  it('SELF-C18 one success counts once, however often a fact is verified again', async () => {
    const { id } = await memory.learnFact('Deploy with a canary first', 'constraint');
    const evidence = { knowledge_memory_id: id, source_type: 'execution_result', support_polarity: 'supports', outcome: 'success' } as const;
    adapter.insertKnowledgeEvidence({ ...HERE, ...evidence, excerpt: 'canary ok', is_explicit: true, explicitness_score: 1 } as never);
    const { successful_use_count: before } = fact(id);
    for (let i = 0; i < 4; i += 1) await memory.curation.reverifyKnowledge(id);
    expect(fact(id).successful_use_count).toBe(before);
  });

  it('CONC-26 the state of a session is that of its turns, whoever wrote last', async () => {
    const other = manage(HERE);
    await memory.processTurn('user', 'The migration is blocked by the missing index.');
    const seen = (await other.getContext()).sessionState;
    expect(adapter.getSessionState(HERE, 's1')).toBeNull();
    // As a second process leaves it when it is overtaken between reading and writing.
    later(5);
    adapter.upsertSessionState({ ...HERE, session_id: 's1', ...seen, blockers: ['nothing'], updatedAt: Math.floor(Date.now() / 1000) } as never);
    expect((await memory.getContext()).sessionState).toEqual(seen);
  });

  it('TENANT-T11 reading a shared fact changes nothing of its owner', async () => {
    const shared = await memory.learnFact('shared alpha note', 'reference', 'high', null, { visibilityClass: 'workspace' });
    later(5);
    await memory.learnFact('private gamma note', 'reference');
    const held = { ...fact(shared.id) };
    const logOf = () => adapter.listMemoryEvents(HERE, { limit: 1000 }).events.length;
    const logged = logOf();
    const reader = manage(NEIGHBOUR, 'workspace');
    for (let i = 0; i < 9; i += 1) {
      later(1);
      expect((await reader.searchCrossScope('alpha', 'workspace')).knowledge).toHaveLength(1);
      const context = await reader.getContext('alpha');
      expect(context.relevantKnowledge.map(({ id }) => id)).toEqual([shared.id]);
    }
    expect(fact(shared.id)).toEqual(held);
    expect(logOf()).toBe(logged);
  });
});
