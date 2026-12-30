/** What the events of the in-memory adapter tell, whatever happened to the store. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import type { MemoryEventRecord } from '../contracts/temporal.js';
import { foldTemporalState } from './helpers/fold.js';
import { MEMORY, after } from './property/backends.js';
import { ALL_OPS, SCOPES, createRng, genHistory } from './property/kit.js';
import { makeScope } from './test-helpers.js';

/** The parts of the payload of every type that the adapter writes. */
const PARTS: Record<string, string[]> = {
  'turn.created': ['after'],
  'turn.archived': ['before after patch'],
  'working_memory.created': ['after'],
  'working_memory.expired': ['before after patch'],
  'working_memory.extracted': ['before after patch'],
  'working_memory.promoted': ['before after refs'],
  'knowledge.created': ['after'],
  'knowledge.updated': ['before after patch'],
  'knowledge.touched': ['before after patch'],
  'knowledge.retired': ['before after patch'],
  'knowledge.superseded': ['before after refs'],
  'knowledge_candidate.created': ['after'],
  'knowledge_candidate.promoted': ['before after refs'],
  'knowledge_candidate.expired': ['before'],
  'work_item.created': ['after'],
  'work_item.status_changed': ['before after patch'],
  'work_item.updated': ['before after patch'],
  'work_item.visibility_changed': ['before after patch'],
  'work_item.deleted': ['before'],
  'work_claim.claimed': ['after'],
  'work_claim.renewed': ['before after'],
  'work_claim.released': ['before after'],
  'work_claim.deleted': ['before'],
  'work_claim.expired': ['before after'],
  'handoff.created': ['after'],
  'handoff.accepted': ['before after'],
  'handoff.rejected': ['before after'],
  'handoff.canceled': ['before after'],
  'handoff.deleted': ['before'],
  'handoff.expired': ['before after'],
  'association.created': ['after'],
  'association.deleted': ['before'],
  'playbook.created': ['after'],
  'playbook.updated': ['before after patch', 'before after refs'],
  'playbook.used': ['before after refs'],
  'playbook.revised': ['after refs'],
  'session_state.updated': ['after'],
  'source_document.created': ['after'],
  'source_document.updated': ['before after patch'],
  'context_contract.set': ['after refs'],
  'context_contract.deleted': ['after refs', 'refs'],
  'context_invariant.set': ['after'],
  'context_invariant.deleted': ['refs'],
  'context_escalation_policy.set': ['after'],
};

const scope = makeScope();
afterEach(() => {
  vi.useRealTimers();
});

describe('events of the in-memory adapter', () => {
  it('have the parts of their type, and each `before` is what the last event left', async () => {
    const seen: Record<string, Set<string>> = {};
    const { event: _byTheHost, ...weights } = ALL_OPS;
    for (let seed = 1; seed <= 2000; seed += 1) {
      const history = genHistory(createRng(seed), { max: 40, scopes: ['A', 'B'], weights });
      await after(MEMORY, history, async ({ store }) => {
        for (const of of [SCOPES.A, SCOPES.B]) {
          const images = new Map<string, unknown>();
          for (const { event_id, entity_kind, entity_id, event_type, payload } of (await store.listMemoryEvents(of, { limit: 1000 })).events) {
            // What a program or a retirement writes there is compared in belief-store.test.ts.
            if (entity_kind === 'belief') continue;
            const parts = ['before', 'after', 'patch', 'refs'].filter((part) => part in payload);
            expect(Object.keys(payload).sort()).toEqual([...parts].sort());
            (seen[event_type] ??= new Set()).add(parts.join(' '));
            const thing = `${entity_kind} ${entity_id}`;
            if (payload.before) expect(payload.before, `${event_type}, seed ${seed}`).toEqual(images.get(thing));
            // A claim or handoff names its last event, whose id that event itself cannot know.
            const after = payload.after as Record<string, unknown> | undefined;
            images.set(thing, after && 'source_event_id' in after ? { ...after, source_event_id: event_id } : after);
          }
        }
      });
    }
    expect(Object.fromEntries(Object.entries(seen).map(([type, parts]) => [type, [...parts].sort()]))).toEqual(PARTS);
  });

  it('say when they were written, which never goes back within a tenant', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    const adapter = createInMemoryAdapter();
    const write = (tenant_id: string): number =>
      adapter.insertMemoryEvent({
        ...scope, tenant_id, entity_kind: 'turn', entity_id: '1', event_type: 'turn.created', payload: {},
      }).recorded_at!;
    expect(write('ours')).toBe(1000);
    vi.setSystemTime(400_000);
    expect(write('ours')).toBe(1000);
    expect(write('theirs')).toBe(400);
    expect(adapter.resolveCut!({ ...scope, tenant_id: 'ours' }, 999).eventId).toBeNull();
    vi.setSystemTime(1_001_000);
    expect(write('ours')).toBe(1001);
  });

  it('may come from a host with any payload: only an image or a deletion changes the past', () => {
    const adapter = createInMemoryAdapter();
    const { id, ...held } = adapter.insertWorkItem({ ...scope, kind: 'objective', title: 'paint' });
    const write = (event_type: MemoryEventRecord['event_type'], payload: unknown): number => {
      const event = { ...scope, entity_kind: 'work_item', entity_id: String(id), event_type } as const;
      adapter.insertMemoryEvent({ ...event, payload: payload as Record<string, unknown> });
      const { events } = adapter.listMemoryEvents(scope);
      const [replayed, listed] = [
        foldTemporalState(events).workItems,
        adapter.listEntitiesAt!(scope, 'work_item', events[events.length - 1].event_id).items,
      ];
      expect(listed).toEqual(replayed);
      return replayed.length;
    };
    expect(write('work_item.updated', null)).toBe(1);
    expect(write('work_item.updated', { before: { id, ...held } })).toBe(1);
    expect(write('work_item.deleted', null)).toBe(0);
  });

  it('are listed as they are, also after a transaction that was taken back', () => {
    const adapter = createInMemoryAdapter();
    const work = (title: string) => adapter.insertWorkItem({ ...scope, kind: 'objective', title });
    const titles = (cut: string) =>
      adapter.listEntitiesAt!(scope, 'work_item', cut).items.map((item) => item.title);
    work('kept');
    expect(() =>
      adapter.transaction(() => {
        work('taken back');
        expect(titles('2')).toEqual(['kept', 'taken back']);
        throw new Error('stop');
      }),
    ).toThrow('stop');
    work('instead');
    expect(titles('2')).toEqual(['kept', 'instead']);
  });
});
