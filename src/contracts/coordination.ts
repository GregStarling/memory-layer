import type { NormalizedMemoryScope } from './identity.js';
import type { TemporalId } from './temporal-id.js';
import type { WorkItem } from './types.js';
import {
  MEMORY_VISIBILITY_CLASSES,
  type MemoryVisibilityClass,
} from './visibility-class.js';

// Re-exported from the leaf `visibility-class` module so existing
// `coordination.js` importers keep working; the definition moved there to break
// the `types` ⇄ `coordination` type-only cycle.
export { MEMORY_VISIBILITY_CLASSES, type MemoryVisibilityClass };

export type ActorKind = 'agent' | 'human' | 'system' | 'service';
export type ContextViewPolicy = (typeof CONTEXT_VIEW_POLICIES)[number];
export type WorkClaimStatus = 'active' | 'released' | 'expired';
export type HandoffStatus = 'pending' | 'accepted' | 'rejected' | 'canceled' | 'expired';

export const ACTOR_KINDS: readonly ActorKind[] = ['agent', 'human', 'system', 'service'];
export const CONTEXT_VIEW_POLICIES = [
  'local_only',
  'local_plus_shared_collaboration',
  'operator_supervisor',
  'workspace_shared',
] as const;
export const WORK_CLAIM_STATUSES: readonly WorkClaimStatus[] = [
  'active',
  'released',
  'expired',
];
export const HANDOFF_STATUSES: readonly HandoffStatus[] = [
  'pending',
  'accepted',
  'rejected',
  'canceled',
  'expired',
];

export interface ActorRef {
  actor_kind: ActorKind;
  actor_id: string;
  system_id: string | null;
  display_name: string | null;
  metadata: Record<string, unknown> | null;
}

export interface WorkClaim extends NormalizedMemoryScope {
  id: number;
  work_item_id: number;
  actor: ActorRef;
  session_id: string | null;
  claim_token: string;
  status: WorkClaimStatus;
  claimed_at: number;
  expires_at: number;
  released_at: number | null;
  release_reason: string | null;
  source_event_id: TemporalId | null;
  visibility_class: MemoryVisibilityClass;
  version: number;
}

export interface NewWorkClaimInput
  extends
    NormalizedMemoryScope,
    Pick<WorkClaim, 'work_item_id' | 'actor' | 'visibility_class'>,
    Partial<Pick<WorkClaim, 'session_id' | 'claimed_at'>> {
  lease_seconds?: number;
}

export interface WorkClaimQuery {
  actor?: Pick<ActorRef, 'actor_kind' | 'actor_id'>;
  includeExpired?: boolean;
  includeReleased?: boolean;
  sessionId?: string;
  visibilityClass?: MemoryVisibilityClass;
  limit?: number;
}

export interface HandoffRecord extends NormalizedMemoryScope {
  id: number;
  work_item_id: number;
  from_actor: ActorRef;
  to_actor: ActorRef;
  session_id: string | null;
  summary: string;
  context_bundle_ref: string | null;
  status: HandoffStatus;
  created_at: number;
  accepted_at: number | null;
  rejected_at: number | null;
  canceled_at: number | null;
  expires_at: number | null;
  decision_reason: string | null;
  source_event_id: TemporalId | null;
  visibility_class: MemoryVisibilityClass;
  version: number;
}

export interface NewHandoffInput
  extends
    NormalizedMemoryScope,
    Pick<HandoffRecord, 'work_item_id' | 'from_actor' | 'to_actor' | 'summary' | 'visibility_class'>,
    Partial<
      Pick<HandoffRecord, 'session_id' | 'context_bundle_ref' | 'expires_at' | 'created_at'>
    > {}

export interface HandoffQuery {
  actor?: Pick<ActorRef, 'actor_kind' | 'actor_id'>;
  direction?: 'inbound' | 'outbound' | 'all';
  statuses?: HandoffStatus[];
  sessionId?: string;
  limit?: number;
}

export interface WorkItemPatch {
  title?: string;
  detail?: string | null;
  status?: WorkItem['status'];
  visibility_class?: MemoryVisibilityClass;
}

export interface CoordinationState {
  ownedClaims: WorkClaim[];
  pendingInboundHandoffs: HandoffRecord[];
  pendingOutboundHandoffs: HandoffRecord[];
  sharedWorkItems: WorkItem[];
}
