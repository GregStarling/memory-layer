import { normalizeScope, type NormalizedMemoryScope } from '../../contracts/identity.js';
import { ResourceNotFoundError, ScopeMismatchError } from '../../contracts/errors.js';
import type {
  ActorRef,
  HandoffRecord,
  WorkClaim,
  WorkItemPatch,
} from '../../contracts/coordination.js';
import type { WorkItem } from '../../contracts/types.js';
import { entityMatchesScope } from '../manager-support.js';
import { redactContent } from '../playbook.js';
import { readable } from '../readable.js';
import { workRedactor, type CapabilityContext } from './context.js';

/**
 * Coordination namespace (Phase 6.2): multi-agent work items, leases/claims,
 * and handoffs. Every method scopes its target to the manager's scope before
 * delegating to the storage adapter.
 */
export interface CoordinationCapability {
  trackWorkItem(
    title: string,
    kind?: WorkItem['kind'],
    status?: WorkItem['status'],
    detail?: string,
    options?: { visibilityClass?: WorkItem['visibility_class'] },
  ): Promise<WorkItem>;
  updateWorkItem(
    id: number,
    patch: WorkItemPatch,
    options?: { expectedVersion?: number },
  ): Promise<WorkItem | null>;
  claimWorkItem(input: {
    workItemId: number;
    actor: ActorRef;
    leaseSeconds?: number;
  }): Promise<WorkClaim>;
  renewWorkClaim(
    claimId: number,
    actor: ActorRef,
    leaseSeconds?: number,
  ): Promise<WorkClaim | null>;
  releaseWorkClaim(claimId: number, actor: ActorRef, reason?: string): Promise<WorkClaim | null>;
  listWorkClaims(options?: {
    actor?: Pick<ActorRef, 'actor_kind' | 'actor_id'>;
    sessionId?: string;
  }): Promise<WorkClaim[]>;
  handoffWorkItem(input: {
    workItemId: number;
    fromActor: ActorRef;
    toActor: ActorRef;
    summary: string;
    contextBundleRef?: string | null;
    expiresAt?: number | null;
  }): Promise<HandoffRecord>;
  acceptHandoff(handoffId: number, actor: ActorRef, reason?: string): Promise<HandoffRecord | null>;
  rejectHandoff(handoffId: number, actor: ActorRef, reason?: string): Promise<HandoffRecord | null>;
  cancelHandoff(handoffId: number, actor: ActorRef, reason?: string): Promise<HandoffRecord | null>;
  listPendingHandoffs(options?: {
    actor?: Pick<ActorRef, 'actor_kind' | 'actor_id'>;
    direction?: 'inbound' | 'outbound' | 'all';
  }): Promise<HandoffRecord[]>;
}

export type CoordinationContext = Pick<CapabilityContext, 'asyncAdapter' | 'config'>;

export function createCoordinationCapability(ctx: CoordinationContext): CoordinationCapability {
  const { asyncAdapter: adapter, config } = ctx;
  const { scope, sessionId } = config;
  const reads = readable(adapter, config);

  /** A record that is not there is left to the store to answer for. */
  function assertOwn(record: NormalizedMemoryScope | null, name: string): void {
    if (record && !entityMatchesScope(record, scope)) {
      throw new ScopeMismatchError(`${name} does not belong to the current scope`);
    }
  }

  async function ownWorkItem(id: number): Promise<WorkItem> {
    const workItem = await adapter.getWorkItemById(id);
    if (!workItem) throw new ResourceNotFoundError(`Work item ${id} does not exist`);
    assertOwn(workItem, `Work item ${id}`);
    return workItem;
  }

  const redact = workRedactor(config);

  type HandoffAction = 'acceptHandoff' | 'rejectHandoff' | 'cancelHandoff';
  function handle(action: HandoffAction): CoordinationCapability[HandoffAction] {
    return async (id, actor, reason) => {
      assertOwn(await adapter.getHandoffById(id), `Handoff ${id}`);
      return adapter[action](id, actor, reason && redact(reason));
    };
  }

  return {
    async trackWorkItem(title, kind = 'objective', status = 'open', detail, options) {
      return adapter.insertWorkItem({
        ...scope,
        session_id: sessionId,
        visibility_class: options?.visibilityClass ?? 'private',
        title: redact(title),
        kind,
        status,
        detail: detail && redact(detail),
      });
    },

    async updateWorkItem(id, patch, options) {
      const existing = await adapter.getWorkItemById(id);
      if (!existing) return null;
      assertOwn(existing, `Work item ${id}`);
      return adapter.updateWorkItem(id, redactContent(patch, redact), options);
    },

    async claimWorkItem(input) {
      const workItem = await ownWorkItem(input.workItemId);
      return adapter.claimWorkItem({
        ...normalizeScope(scope),
        work_item_id: input.workItemId,
        actor: input.actor,
        session_id: sessionId,
        lease_seconds: input.leaseSeconds,
        visibility_class: workItem.visibility_class,
      });
    },

    async renewWorkClaim(claimId, actor, leaseSeconds) {
      assertOwn(await adapter.getWorkClaimById(claimId), `Work claim ${claimId}`);
      return adapter.renewWorkClaim(claimId, actor, leaseSeconds);
    },

    async releaseWorkClaim(claimId, actor, reason) {
      assertOwn(await adapter.getWorkClaimById(claimId), `Work claim ${claimId}`);
      return adapter.releaseWorkClaim(claimId, actor, reason && redact(reason));
    },

    async listWorkClaims(options) {
      return adapter.listWorkClaims(scope, {
        actor: options?.actor,
        sessionId: options?.sessionId,
      });
    },

    async handoffWorkItem(input) {
      const workItem = await ownWorkItem(input.workItemId);
      return adapter.createHandoff({
        ...normalizeScope(scope),
        work_item_id: input.workItemId,
        from_actor: input.fromActor,
        to_actor: input.toActor,
        session_id: sessionId,
        summary: redact(input.summary),
        context_bundle_ref: input.contextBundleRef ?? null,
        expires_at: input.expiresAt ?? null,
        visibility_class: workItem.visibility_class,
      });
    },

    acceptHandoff: handle('acceptHandoff'),
    rejectHandoff: handle('rejectHandoff'),
    cancelHandoff: handle('cancelHandoff'),

    async listPendingHandoffs(options) {
      return reads.listHandoffs(scope, {
        actor: options?.actor,
        direction: options?.direction,
        statuses: ['pending'],
      });
    },
  };
}
