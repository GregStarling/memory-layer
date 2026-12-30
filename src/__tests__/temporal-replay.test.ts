import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { ActorRef } from '../contracts/coordination.js';
import {
  normalizeScope,
  type MemoryScope,
} from '../contracts/identity.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { MemoryEventQuery, MemoryEventRecord } from '../contracts/temporal.js';
import { createSessionId } from '../core/tokens.js';
import { eachEvent, normalizeHandoffAt, normalizeWorkClaimAt, stateAt, storeOfPast } from '../core/temporal.js';
import { foldTemporalState, normalizeReplayedTemporalState } from './helpers/fold.js';

function scope(overrides: Partial<MemoryScope> = {}): MemoryScope {
  return {
    tenant_id: 'acme',
    system_id: 'assistant',
    scope_id: 'thread-1',
    ...overrides,
  };
}

function actor(actorId: string): ActorRef {
  return {
    actor_kind: 'agent',
    actor_id: actorId,
    system_id: 'assistant',
    display_name: actorId,
    metadata: null,
  };
}

describe('temporal replay helpers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-02-01T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads every page of a list of events', async () => {
    const events: MemoryEventRecord[] = [
      {
        ...normalizeScope(scope()),
        event_id: '1',
        session_id: 'sess-1',
        actor_id: null,
        actor_kind: null,
        actor_system_id: null,
        actor_display_name: null,
        actor_metadata: null,
        entity_kind: 'turn',
        entity_id: '1',
        event_type: 'turn.created',
        payload: { after: { id: 1 } },
        causation_id: null,
        correlation_id: null,
        created_at: 100,
      },
      {
        ...normalizeScope(scope()),
        event_id: '2',
        session_id: 'sess-1',
        actor_id: null,
        actor_kind: null,
        actor_system_id: null,
        actor_display_name: null,
        actor_metadata: null,
        entity_kind: 'turn',
        entity_id: '2',
        event_type: 'turn.created',
        payload: { after: { id: 2 } },
        causation_id: null,
        correlation_id: null,
        created_at: 101,
      },
      {
        ...normalizeScope(scope({ workspace_id: 'shared', scope_id: 'other' })),
        event_id: '3',
        session_id: 'sess-2',
        actor_id: null,
        actor_kind: null,
        actor_system_id: null,
        actor_display_name: null,
        actor_metadata: null,
        entity_kind: 'work_item',
        entity_id: '3',
        event_type: 'work_item.created',
        payload: { after: { id: 3 } },
        causation_id: null,
        correlation_id: null,
        created_at: 102,
      },
    ];

    const pages = vi.fn(async (query: MemoryEventQuery) => {
      const page = events.filter((event) => Number(event.event_id) > Number(query.cursor ?? 0)).slice(0, 2);
      return { events: page, nextCursor: page.length === 2 ? page[1].event_id : null };
    });
    const read: MemoryEventRecord[] = [];
    for await (const event of eachEvent(pages, { entityKind: 'turn' })) read.push(event);
    expect(read).toEqual(events);
    expect(pages.mock.calls.map(([{ cursor, entityKind }]) => [cursor, entityKind])).toEqual([[undefined, 'turn'], ['2', 'turn']]);
  });

  it('folds temporal state, filters by session, and normalizes expired coordination records', () => {
    const baseScope = normalizeScope(scope());
    const otherScope = normalizeScope(scope({ workspace_id: 'shared', scope_id: 'other' }));
    const folded = foldTemporalState(
      [
        {
          ...baseScope,
          event_id: '1',
          session_id: 'sess-1',
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'turn',
          entity_id: '1',
          event_type: 'turn.created',
          payload: {
            after: {
              ...baseScope,
              id: 1,
              session_id: 'sess-1',
              actor: 'user',
              role: 'user',
              content: 'first turn',
              priority: 1,
              token_estimate: 4,
              created_at: 100,
              archived_at: null,
              compaction_log_id: null,
              schema_version: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 100,
        },
        {
          ...otherScope,
          event_id: '2',
          session_id: 'sess-2',
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'turn',
          entity_id: '2',
          event_type: 'turn.created',
          payload: {
            after: {
              ...otherScope,
              id: 2,
              session_id: 'sess-2',
              actor: 'assistant',
              role: 'assistant',
              content: 'other turn',
              priority: 1,
              token_estimate: 4,
              created_at: 101,
              archived_at: null,
              compaction_log_id: null,
              schema_version: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 101,
        },
        {
          ...baseScope,
          event_id: '3',
          session_id: 'sess-1',
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'working_memory',
          entity_id: '1',
          event_type: 'working_memory.created',
          payload: {
            after: {
              ...baseScope,
              id: 1,
              session_id: 'sess-1',
              summary: 'summary',
              key_entities: [],
              topic_tags: [],
              turn_id_start: 1,
              turn_id_end: 1,
              turn_count: 1,
              compaction_trigger: 'manual',
              created_at: 102,
              expires_at: 103,
              promoted_to_knowledge_id: null,
              episode_recap: null,
              schema_version: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 102,
        },
        {
          ...baseScope,
          event_id: '4',
          session_id: null,
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'knowledge_memory',
          entity_id: '1',
          event_type: 'knowledge.created',
          payload: {
            after: {
              ...baseScope,
              id: 1,
              visibility_class: 'private',
              fact: 'local fact',
              fact_type: 'reference',
              knowledge_state: 'trusted',
              knowledge_class: 'project_fact',
              fact_subject: null,
              fact_attribute: null,
              fact_value: null,
              normalized_fact: null,
              slot_key: null,
              is_negated: false,
              source: 'manual',
              confidence: 'high',
              confidence_score: 0.9,
              grounding_strength: 'moderate',
              evidence_count: 1,
              trust_score: 0.9,
              verification_status: 'verified',
              verification_notes: null,
              last_verified_at: null,
              next_reverification_at: null,
              last_confirmed_at: null,
              confirmation_count: 0,
              source_system_id: 'assistant',
              source_scope_id: 'thread-1',
              source_collaboration_id: '',
              source_working_memory_id: null,
              source_turn_ids: [],
              successful_use_count: 0,
              failed_use_count: 0,
              disputed_at: null,
              dispute_reason: null,
              contradiction_score: 0,
              superseded_at: null,
              superseded_by_id: null,
              retired_at: null,
              created_at: 103,
              last_accessed_at: 103,
              access_count: 1,
              schema_version: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 103,
        },
        {
          ...baseScope,
          event_id: '5',
          session_id: 'sess-1',
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'work_item',
          entity_id: '1',
          event_type: 'work_item.created',
          payload: {
            after: {
              ...baseScope,
              id: 1,
              session_id: 'sess-1',
              visibility_class: 'private',
              kind: 'objective',
              title: 'ship it',
              detail: null,
              status: 'open',
              source_working_memory_id: null,
              version: 1,
              created_at: 104,
              updated_at: 104,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 104,
        },
        {
          ...baseScope,
          event_id: '6',
          session_id: 'sess-1',
          actor_id: 'alice',
          actor_kind: 'agent',
          actor_system_id: 'assistant',
          actor_display_name: 'alice',
          actor_metadata: null,
          entity_kind: 'work_claim',
          entity_id: '1',
          event_type: 'work_claim.claimed',
          payload: {
            after: {
              ...baseScope,
              id: 1,
              work_item_id: 1,
              actor: actor('alice'),
              session_id: 'sess-1',
              claim_token: 'claim-1',
              status: 'active',
              claimed_at: 105,
              expires_at: 106,
              released_at: null,
              release_reason: null,
              source_event_id: null,
              visibility_class: 'private',
              version: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 105,
        },
        {
          ...baseScope,
          event_id: '7',
          session_id: 'sess-1',
          actor_id: 'alice',
          actor_kind: 'agent',
          actor_system_id: 'assistant',
          actor_display_name: 'alice',
          actor_metadata: null,
          entity_kind: 'handoff',
          entity_id: '1',
          event_type: 'handoff.created',
          payload: {
            after: {
              ...baseScope,
              id: 1,
              work_item_id: 1,
              from_actor: actor('alice'),
              to_actor: actor('bob'),
              session_id: 'sess-1',
              summary: 'handoff',
              context_bundle_ref: null,
              status: 'pending',
              created_at: 105,
              accepted_at: null,
              rejected_at: null,
              canceled_at: null,
              expires_at: 106,
              decision_reason: null,
              source_event_id: null,
              visibility_class: 'private',
              version: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 105,
        },
        {
          ...baseScope,
          event_id: '8',
          session_id: null,
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'association',
          entity_id: '1',
          event_type: 'association.created',
          payload: {
            after: {
              ...baseScope,
              id: 1,
              visibility_class: 'private',
              source_kind: 'knowledge',
              source_id: 1,
              target_kind: 'work_item',
              target_id: 1,
              association_type: 'supports',
              confidence: 0.8,
              auto_generated: false,
              created_at: 105,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 105,
        },
        {
          ...baseScope,
          event_id: '9',
          session_id: null,
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'playbook',
          entity_id: '1',
          event_type: 'playbook.created',
          payload: {
            after: {
              ...baseScope,
              id: 1,
              visibility_class: 'private',
              title: 'Deploy',
              description: 'deploy safely',
              instructions: 'run checks',
              references: [],
              templates: [],
              scripts: [],
              assets: [],
              tags: [],
              status: 'active',
              source_session_id: 'sess-1',
              source_working_memory_id: null,
              revision_count: 0,
              last_used_at: null,
              use_count: 0,
              created_at: 105,
              updated_at: 105,
              schema_version: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 105,
        },
        {
          ...baseScope,
          event_id: '10',
          session_id: 'sess-1',
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'session_state',
          entity_id: 'sess-1',
          event_type: 'session_state.updated',
          payload: {
            after: {
              ...baseScope,
              session_id: 'sess-1',
              currentObjective: 'Ship',
              blockers: ['time'],
              assumptions: [],
              pendingDecisions: [],
              activeTools: [],
              recentOutputs: [],
              updatedAt: 106,
              source_event_id: '9',
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 106,
        },
        {
          ...baseScope,
          event_id: '11',
          session_id: 'sess-1',
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'work_item',
          entity_id: '1',
          event_type: 'work_item.deleted',
          payload: {
            before: {
              id: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 107,
        },
        {
          ...baseScope,
          event_id: '12',
          session_id: null,
          actor_id: null,
          actor_kind: null,
          actor_system_id: null,
          actor_display_name: null,
          actor_metadata: null,
          entity_kind: 'association',
          entity_id: '1',
          event_type: 'association.deleted',
          payload: {
            before: {
              id: 1,
            },
          },
          causation_id: null,
          correlation_id: null,
          created_at: 108,
        },
      ],
      { sessionId: 'sess-1' },
    );

    expect(folded.turns).toHaveLength(1);
    expect(folded.workingMemory).toHaveLength(1);
    expect(folded.knowledge).toHaveLength(1);
    expect(folded.workItems).toHaveLength(0);
    expect(folded.associations).toHaveLength(0);
    expect(folded.playbooks).toHaveLength(1);
    expect(folded.sessionStates).toHaveLength(1);
    expect(folded.watermarkEventId).toBe('12');

    const normalized = normalizeReplayedTemporalState(folded, 200);
    expect(normalized.workClaims[0]?.status).toBe('expired');
    expect(normalized.handoffs[0]?.status).toBe('expired');
    expect(normalizeWorkClaimAt(normalized.workClaims[0], 200).release_reason).toBe('expired');
    expect(normalizeHandoffAt(normalized.handoffs[0], 200).decision_reason).toBe('expired');
  });

  it('gives a state of the past the reads that a context is made of', async () => {
    let syncAdapter: StorageAdapter;
    let asyncAdapter: AsyncStorageAdapter;
    const localScope = scope({ workspace_id: 'shared' });
    const workspaceLocal = scope({ workspace_id: 'shared', scope_id: 'mine' });
    const workspacePeer = scope({ workspace_id: 'shared', scope_id: 'peer', system_id: 'reviewer' });
    const sessionId = createSessionId(localScope);

    syncAdapter = createInMemoryAdapter();
    asyncAdapter = wrapSyncAdapter(syncAdapter);

    const activeTurn = syncAdapter.insertTurn({
      ...localScope,
      session_id: sessionId,
      actor: 'user',
      role: 'user',
      content: 'deploy checklist',
      created_at: 100,
    });
    const archivedTurn = syncAdapter.insertTurn({
      ...localScope,
      session_id: sessionId,
      actor: 'assistant',
      role: 'assistant',
      content: 'old archived turn',
      created_at: 101,
    });
    syncAdapter.archiveTurn(archivedTurn.id, 150, 1);

    const expiredWorking = syncAdapter.insertWorkingMemory({
      ...localScope,
      session_id: sessionId,
      summary: 'expired wm',
      key_entities: ['old'],
      topic_tags: [],
      turn_id_start: activeTurn.id,
      turn_id_end: archivedTurn.id,
      turn_count: 2,
      compaction_trigger: 'manual',
      expires_at: 150,
    });
    const activeWorking = syncAdapter.insertWorkingMemory({
      ...localScope,
      session_id: sessionId,
      summary: 'active wm',
      key_entities: ['deploy'],
      topic_tags: [],
      turn_id_start: activeTurn.id,
      turn_id_end: activeTurn.id,
      turn_count: 1,
      compaction_trigger: 'soft',
      expires_at: 500,
    });
    const localKnowledge = syncAdapter.insertKnowledgeMemory({
      ...localScope,
      fact: 'deploy service safely',
      fact_type: 'reference',
      source: 'manual',
      confidence: 'high',
      knowledge_class: 'project_fact',
    });
    const workspaceKnowledge = syncAdapter.insertKnowledgeMemory({
      ...workspacePeer,
      visibility_class: 'workspace',
      fact: 'shared deployment fact',
      fact_type: 'reference',
      source: 'manual',
      confidence: 'high',
      knowledge_class: 'project_fact',
    });
    const localWorkItem = syncAdapter.insertWorkItem({
      ...localScope,
      session_id: sessionId,
      kind: 'objective',
      title: 'Ship replay',
      created_at: 100,
    });
    const crossScopeWorkItem = syncAdapter.insertWorkItem({
      ...workspacePeer,
      session_id: 'peer-session',
      visibility_class: 'workspace',
      kind: 'unresolved_work',
      title: 'Shared blocker',
      status: 'blocked',
      created_at: 101,
    });
    const releasedClaim = syncAdapter.claimWorkItem({
      ...localScope,
      work_item_id: localWorkItem.id,
      actor: actor('alice'),
      session_id: sessionId,
      visibility_class: 'private',
      lease_seconds: 10_000_000_000, // so that it has not lapsed when it is released
      claimed_at: 100,
    });
    syncAdapter.releaseWorkClaim(releasedClaim.id, actor('alice'), 'done');
    const expiredClaim = syncAdapter.claimWorkItem({
      ...workspacePeer,
      work_item_id: crossScopeWorkItem.id,
      actor: actor('bob'),
      session_id: 'peer-session',
      visibility_class: 'workspace',
      lease_seconds: 1,
      claimed_at: 100,
    });
    const acceptedPlaybook = syncAdapter.insertPlaybook({
      ...localScope,
      title: 'Deploy playbook',
      description: 'deploy service safely',
      instructions: 'run checks',
      status: 'active',
      created_at: 100,
    });
    const workspacePlaybook = syncAdapter.insertPlaybook({
      ...workspacePeer,
      visibility_class: 'workspace',
      title: 'Shared playbook',
      description: 'shared guide',
      instructions: 'follow the guide',
      status: 'draft',
      created_at: 101,
    });
    const association = syncAdapter.insertAssociation({
      ...localScope,
      source_kind: 'knowledge',
      source_id: localKnowledge.id,
      target_kind: 'work_item',
      target_id: localWorkItem.id,
      association_type: 'supports',
    });
    const pendingHandoff = syncAdapter.createHandoff({
      ...workspacePeer,
      work_item_id: crossScopeWorkItem.id,
      from_actor: actor('alice'),
      to_actor: actor('bob'),
      session_id: 'peer-session',
      summary: 'shared handoff',
      visibility_class: 'workspace',
      expires_at: 101,
      created_at: 100,
    });

    // F4: cross-scope event reads apply the base visibility gate, so the replay
    // state must be reconstructed from a scope that legitimately SEES the seeded
    // rows. localScope owns the private local rows (visible to itself) and shares
    // the workspace with the peer's workspace-class rows, so a workspace-level
    // cross-scope read from localScope captures the full seeded set. The private
    // local rows are then still correctly EXCLUDED from cross-scope reads issued
    // by workspaceLocal (a different scope_id) below.
    const head = { eventId: (await asyncAdapter.getTemporalWatermark('temporal', localScope))!.last_event_id };
    const state = await stateAt(asyncAdapter, localScope, head, 200, { sessionId, level: 'workspace' });
    const replay = storeOfPast(state, 200);

    expect(state.turns.map(({ id }) => id)).toEqual([activeTurn.id, archivedTurn.id]);
    expect(state.workingMemory.map(({ id }) => id)).toEqual([expiredWorking.id, activeWorking.id]);
    await expect(replay.getActiveTurns(localScope, sessionId)).resolves.toHaveLength(1);
    await expect(replay.getActiveWorkingMemory(localScope, sessionId)).resolves.toHaveLength(1);

    await expect(replay.getActiveKnowledgeMemory(localScope)).resolves.toHaveLength(1);
    // F4: workspaceLocal (scope_id 'mine') sees only the peer's WORKSPACE-class
    // fact; the local PRIVATE fact (scope_id 'thread-1') is correctly excluded.
    await expect(replay.getActiveKnowledgeCrossScope(workspaceLocal, 'workspace')).resolves.toMatchObject([{ id: workspaceKnowledge.id }]);
    await expect(replay.searchKnowledge(localScope, 'deploy')).resolves.toHaveLength(1);
    await expect(replay.searchKnowledgeCrossScope(workspaceLocal, 'workspace', 'shared deployment')).resolves.toHaveLength(1);

    await expect(replay.getActiveWorkItems(localScope)).resolves.toHaveLength(1);
    // F4: only the peer's workspace-class work item surfaces cross-scope to
    // workspaceLocal; the local private work item is excluded. An item of another
    // session is left out.
    expect(state.workItems.map(({ id }) => id)).toEqual([localWorkItem.id]);
    const peers = storeOfPast(await stateAt(asyncAdapter, localScope, head, 200, { sessionId: 'peer-session', level: 'workspace' }), 200);
    await expect(peers.getActiveWorkItemsCrossScope(workspaceLocal, 'workspace')).resolves.toMatchObject([{ id: crossScopeWorkItem.id }]);
    await expect(replay.getWorkItemsByTimeRange(localScope, { start_at: 0, end_at: 500 })).resolves.toHaveLength(1);
    await expect(replay.getWorkItemsByTimeRange(localScope, { end_at: 99 })).resolves.toEqual([]);
    await expect(peers.getWorkItemsByTimeRangeCrossScope(workspaceLocal, 'workspace', { start_at: 0, end_at: 500 })).resolves.toHaveLength(1);

    expect(state.workClaims.map(({ id, status }) => [id, status])).toEqual([[releasedClaim.id, 'released'], [expiredClaim.id, 'expired']]);
    await expect(replay.listWorkClaims(localScope)).resolves.toEqual([]);
    await expect(replay.listWorkClaimsCrossScope(workspaceLocal, 'workspace')).resolves.toEqual([]);
    const bob = { actor_kind: 'agent', actor_id: 'bob' } as const;
    await expect(replay.listHandoffs(workspacePeer, { actor: bob })).resolves.toMatchObject([{ id: pendingHandoff.id, status: 'expired' }]);
    await expect(replay.listHandoffs(workspacePeer, { actor: { ...bob, actor_id: 'eve' } })).resolves.toEqual([]);
    await expect(replay.listHandoffsCrossScope(workspaceLocal, 'workspace')).resolves.toHaveLength(1);

    // F4: only the peer's workspace-class playbook surfaces cross-scope; the
    // local private playbook is excluded.
    expect(state.playbooks.map(({ id }) => id)).toEqual([acceptedPlaybook.id, workspacePlaybook.id]);
    await expect(replay.searchPlaybooks(localScope, 'deploy playbook')).resolves.toHaveLength(1);
    await expect(replay.searchPlaybooksCrossScope(workspaceLocal, 'workspace', 'shared guide')).resolves.toHaveLength(1);

    expect(state.associations.map(({ id }) => id)).toEqual([association.id]);
    await expect(replay.getAssociationsFrom('knowledge', localKnowledge.id, localScope)).resolves.toHaveLength(1);
    await expect(replay.getAssociationsTo('work_item', localWorkItem.id, localScope)).resolves.toHaveLength(1);
  });
});
