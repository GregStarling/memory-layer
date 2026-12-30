/**
 * What the storage members added after 5.1.0 promise, as checks that every adapter runs:
 *
 *   for (const [promise, check] of Object.entries(NEW_MEMBERS)) it(promise, async () => check(await open()));
 *
 * Each check takes a new, empty store. A store that recorded its first event under this
 * version has no cutover, so its past is exact. One check waits for a second to end.
 */
import { expect } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { MemoryEventEntityKind, MemoryEventRecord, TemporalId } from '../contracts/temporal.js';
import type { NewTurn, TurnWordQuery, WorkingMemory, WorkItem } from '../contracts/types.js';
import { makeScope } from './test-helpers.js';

type Used =
  | 'insertTurn' | 'archiveTurn' | 'insertCompactionLog' | 'findTurnsByWords'
  | 'insertWorkingMemory' | 'getWorkingMemoryById' | 'expireWorkingMemory'
  | 'listUnextractedWorkingMemory' | 'markWorkingMemoryExtracted'
  | 'insertKnowledgeMemory' | 'getKnowledgeMemoryById' | 'retireKnowledgeMemory'
  | 'insertWorkItem' | 'updateWorkItemStatus' | 'deleteWorkItem'
  | 'listMemoryEvents' | 'getTemporalWatermark' | 'resolveCut' | 'listEntitiesAt';

export type StoreWithNewMembers = Pick<StorageAdapter, Used> | Pick<AsyncStorageAdapter, Used>;
type Store = Required<Pick<AsyncStorageAdapter, Used>>;

const HERE = makeScope();
/** For each part of a scope, one that differs from HERE in that part only. */
export const NEIGHBOURS = {
  tenant_id: makeScope({ tenant_id: 'other' }),
  system_id: makeScope({ system_id: 'other' }),
  workspace_id: makeScope({ workspace_id: 'other' }),
  collaboration_id: makeScope({ collaboration_id: 'other' }),
  scope_id: makeScope({ scope_id: 'other' }),
};
const ELSEWHERE = NEIGHBOURS.tenant_id;
const NEXT_DOOR = NEIGHBOURS.scope_id;
const FAR_FUTURE = 2_000_000_000;

const say = (store: Store, content: string, more: Partial<NewTurn> = {}) =>
  store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content, ...more });
const plan = (store: Store, title: string, scope = HERE) =>
  store.insertWorkItem({ ...scope, kind: 'objective', title });
const learn = (store: Store, fact: string) =>
  store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'entity', knowledge_state: 'trusted', source: 'manual', confidence: 'high' });
const summarize = (store: Store, summary: string, scope = HERE) =>
  store.insertWorkingMemory({
    ...scope, session_id: 's1', summary, key_entities: [], topic_tags: [], turn_id_start: 1, turn_id_end: 1, turn_count: 1, compaction_trigger: 'manual',
  });

const eventsOf = async (store: Store, scope = HERE): Promise<MemoryEventRecord[]> =>
  (await store.listMemoryEvents(scope, { limit: 100 })).events;
const lastEventId = async (store: Store, scope = HERE): Promise<TemporalId> =>
  (await eventsOf(store, scope)).at(-1)!.event_id;

const summaries = (rows: WorkingMemory[]): string[] => rows.map((row) => row.summary);

async function titlesAt(store: Store, cut: TemporalId): Promise<string[]> {
  const { items } = await store.listEntitiesAt(HERE, 'work_item', cut);
  return (items as unknown as WorkItem[]).map((item) => `${item.title}: ${item.status}`).sort();
}

const CHECKS: Record<string, (store: Store) => Promise<void>> = {
  'listUnextractedWorkingMemory lists what is pending in this scope, oldest first, up to the limit': async (store) => {
    await summarize(store, 'one');
    const second = await summarize(store, 'two');
    await summarize(store, 'three');
    for (const scope of Object.values(NEIGHBOURS)) await summarize(store, 'not ours', scope);
    await store.expireWorkingMemory(second.id);
    expect(summaries(await store.listUnextractedWorkingMemory(HERE, 10))).toEqual(['one', 'two', 'three']);
    expect(summaries(await store.listUnextractedWorkingMemory(HERE, 2))).toEqual(['one', 'two']);
  },

  'markWorkingMemoryExtracted takes one summary off the list and keeps the first time': async (store) => {
    const first = await summarize(store, 'one');
    const second = await summarize(store, 'two');
    expect((await store.getWorkingMemoryById(first.id))!.extracted_at ?? null).toBeNull();
    await store.markWorkingMemoryExtracted(first.id, 1_700_000_000);
    await store.markWorkingMemoryExtracted(first.id, 1_700_000_500);
    expect(summaries(await store.listUnextractedWorkingMemory(HERE, 10))).toEqual(['two']);
    expect((await store.getWorkingMemoryById(first.id))!.extracted_at).toBe(1_700_000_000);
    expect((await store.getWorkingMemoryById(second.id))!.extracted_at ?? null).toBeNull();
  },

  'findTurnsByWords finds whole words, archived turns included, last stored first': async (store) => {
    const old = await say(store, 'The database is Postgres.', { created_at: 1_700_000_300 });
    const party = await say(store, 'Party at the office', { created_at: 1_700_000_100, role: 'assistant' });
    const art = await say(store, 'Postgres art for the office', { created_at: 1_700_000_200 });
    for (const scope of Object.values(NEIGHBOURS)) await say(store, 'Postgres is not ours', scope);
    const summary = await summarize(store, 'database');
    const log = await store.insertCompactionLog({
      ...HERE, session_id: 's1', trigger_type: 'manual', turn_id_start: old.id, turn_id_end: old.id, turns_compacted: 1, tokens_compacted_estimate: 1,
      working_memory_id: summary.id, active_turn_count_before: 3, active_turn_count_after: 2, duration_ms: 1,
    });
    await store.archiveTurn(old.id, 1_700_000_400, log.id);
    const find = async (query: Partial<TurnWordQuery>) =>
      (await store.findTurnsByWords(HERE, { groups: [], limit: 10, ...query })).map((turn) => turn.id);

    expect(await find({ groups: [['postgres']] })).toEqual([art.id, old.id]);
    expect(await find({ groups: [['art']] })).toEqual([art.id]);
    expect(await find({ groups: [['party', 'database']] })).toEqual([party.id, old.id]);
    expect(await find({ groups: [['postgres'], ['office', 'party']] })).toEqual([art.id]);
    expect(await find({ groups: [['postgres']], limit: 1 })).toEqual([art.id]);
    expect(await find({ groups: [['postgres']], endAt: 1_700_000_200 })).toEqual([art.id]);
    expect(await find({ groups: [['office']], role: 'assistant' })).toEqual([party.id]);
  },

  'retireKnowledgeMemory keeps the time and the reason, which is the caller unless it is named': async (store) => {
    const [kept, asked, tidied] = [await learn(store, 'one'), await learn(store, 'two'), await learn(store, 'three')];
    await store.retireKnowledgeMemory(asked.id, 1_700_000_000);
    await store.retireKnowledgeMemory(tidied.id, 1_700_000_000, { reason: 'maintenance' });
    const retirementOf = async (id: number) => {
      const row = (await store.getKnowledgeMemoryById(id))!;
      return [row.retired_at ?? null, row.retired_reason ?? null];
    };
    expect(await retirementOf(kept.id)).toEqual([null, null]);
    expect(await retirementOf(asked.id)).toEqual([1_700_000_000, 'caller']);
    expect(await retirementOf(tidied.id)).toEqual([1_700_000_000, 'maintenance']);
  },

  'events carry the time they were recorded, whatever date the caller gives': async (store) => {
    const before = Math.floor(Date.now() / 1000);
    await say(store, 'one', { created_at: FAR_FUTURE });
    await say(store, 'two', { created_at: 1_000 });
    const times = (await eventsOf(store)).map((event) => event.recorded_at!);
    expect(times).toHaveLength(2);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(times[0]).toBeGreaterThanOrEqual(before);
    expect(times[1]).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  },

  'resolveCut finds the last event of the tenant by the time it was recorded': async (store) => {
    await say(store, 'one', { created_at: 1_000 });
    await say(store, 'next door', NEXT_DOOR);
    await say(store, 'elsewhere', ELSEWHERE);
    const last = (await eventsOf(store, NEXT_DOOR)).at(-1)!;
    expect(await store.resolveCut(HERE, 1_000)).toEqual({ eventId: null, closed: true, exact: true });
    expect((await store.resolveCut(HERE, last.recorded_at!)).eventId).toBe(last.event_id);
    expect((await store.resolveCut(ELSEWHERE, FAR_FUTURE)).eventId).toBe(await lastEventId(store, ELSEWHERE));
  },

  'resolveCut finds the last change of the tenant by an event': async (store) => {
    const nothing = { eventId: null, closed: true, exact: true };
    expect(await store.resolveCut(HERE, { event: '0' })).toEqual(nothing);
    await say(store, 'one');
    await say(store, 'elsewhere', ELSEWHERE);
    await say(store, 'next door', NEXT_DOOR);
    const [first, other, last] = [await lastEventId(store), await lastEventId(store, ELSEWHERE), await lastEventId(store, NEXT_DOOR)];
    expect(await store.resolveCut(HERE, { event: first })).toEqual({ ...nothing, eventId: first });
    expect(await store.resolveCut(HERE, { event: other })).toEqual({ ...nothing, eventId: first });
    expect(await store.resolveCut(HERE, { event: last })).toEqual({ ...nothing, eventId: last });
    expect(await store.resolveCut(ELSEWHERE, { event: first })).toEqual(nothing);
  },

  'resolveCut is exact once the second is over': async (store) => {
    await say(store, 'one');
    const { event_id: eventId, recorded_at: at } = (await eventsOf(store))[0];
    const open = await store.resolveCut(HERE, FAR_FUTURE);
    expect(open).toMatchObject({ eventId, closed: false, exact: false });
    expect(open.reason).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, (at! + 1) * 1000 - Date.now() + 20));
    expect(await store.resolveCut(HERE, at!)).toEqual({ eventId, closed: true, exact: true });
  },

  'listEntitiesAt gives each entity of the scope as it was at the cut': async (store) => {
    const ship = await plan(store, 'ship');
    for (const scope of Object.values(NEIGHBOURS)) await plan(store, 'not ours', scope);
    await say(store, 'a turn is no work item');
    const drop = await plan(store, 'drop');
    const early = await lastEventId(store);
    await store.updateWorkItemStatus(ship.id, 'in_progress');
    const middle = await lastEventId(store);
    await store.updateWorkItemStatus(ship.id, 'done');
    await store.deleteWorkItem(drop.id);
    const late = await lastEventId(store);

    expect(await titlesAt(store, '0')).toEqual([]);
    expect(await titlesAt(store, early)).toEqual(['drop: open', 'ship: open']);
    expect(await titlesAt(store, middle)).toEqual(['drop: open', 'ship: in_progress']);
    expect(await titlesAt(store, late)).toEqual(['ship: done']);
    const [item] = (await store.listEntitiesAt(HERE, 'work_item', late)).items;
    expect(item).toMatchObject({ id: ship.id, tenant_id: HERE.tenant_id, scope_id: HERE.scope_id });
  },

  'listEntitiesAt pages through every entity once, ordered by id as text': async (store) => {
    const ids: number[] = [];
    for (let i = 0; i < 12; i += 1) ids.push((await plan(store, `item ${i}`)).id);
    const cut = await lastEventId(store);
    const kind: MemoryEventEntityKind = 'work_item';
    const seen: unknown[] = [];
    let cursor: number | null | undefined;
    for (let pages = 0; pages < ids.length && cursor !== null; pages += 1) {
      const page = await store.listEntitiesAt(HERE, kind, cut, { limit: 5, cursor });
      expect(page.items.length).toBeLessThanOrEqual(5);
      expect(page.hasMore).toBe(page.nextCursor !== null);
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual(ids.map(String).sort().map(Number));
  },

  'getTemporalWatermark sees the events of one tenant with a scope, and all without': async (store) => {
    await say(store, 'one');
    expect(await store.getTemporalWatermark('temporal', ELSEWHERE)).toBeNull();
    await say(store, 'next door', NEXT_DOOR);
    const last = await lastEventId(store, NEXT_DOOR);
    await say(store, 'elsewhere', ELSEWHERE);
    expect((await store.getTemporalWatermark('temporal', HERE))!.last_event_id).toBe(last);
    expect((await store.getTemporalWatermark('temporal'))!.last_event_id).toBe(await lastEventId(store, ELSEWHERE));
  },
};

export const NEW_MEMBERS = CHECKS as Record<string, (store: StoreWithNewMembers) => Promise<void>>;
