import {
  normalizeScope,
  type MemoryScope,
  type ScopeLevel,
} from '../contracts/identity.js';
import {
  NotImplementedError,
  ResourceNotFoundError,
  ScopeMismatchError,
  ValidationError,
} from '../contracts/errors.js';
import type { ContextViewPolicy } from '../contracts/coordination.js';
import type {
  ContextContract,
  ContextEscalationPolicy,
  ContextGovernanceSnapshot,
  ContextInvariant,
} from '../contracts/context-contract.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type {
  AssociationTargetKind,
  Turn,
  WorkingMemory,
} from '../contracts/types.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { getNativeSyncAdapter } from '../contracts/native-sync.js';
import type { MemoryManagerConfig } from './manager-config.js';

/**
 * Pure, stateless helpers shared between the MemoryManager factory
 * (`src/core/manager.ts`) and the capability namespace modules
 * (`src/core/capabilities/**`). Extracted into a neutral leaf module so the
 * capabilities can import them without reaching back into the manager's
 * closure or creating an import cycle (Phase 6.2).
 */

/** Plain JavaScript can give an asynchronous store, such as Postgres, as `adapter`. */
const isAsync = (store: object): store is AsyncStorageAdapter =>
  (store as AsyncStorageAdapter).transaction?.constructor.name ===
  'AsyncFunction';

export function resolveAdapter({
  adapter,
  asyncAdapter,
}: MemoryManagerConfig): AsyncStorageAdapter {
  if (asyncAdapter) return asyncAdapter;
  if (adapter) return isAsync(adapter) ? adapter : wrapSyncAdapter(adapter);
  throw new ValidationError(
    "MemoryManagerConfig requires either 'adapter' or 'asyncAdapter'",
  );
}

export function resolveSyncAdapter(
  config: MemoryManagerConfig,
  asyncAdapter: AsyncStorageAdapter,
  operation: string,
): StorageAdapter {
  const given =
    config.adapter && !isAsync(config.adapter) ? config.adapter : undefined;
  const syncAdapter = given ?? getNativeSyncAdapter(asyncAdapter);
  if (!syncAdapter) {
    throw new NotImplementedError(
      `${operation} is not available on this deployment (requires sync adapter access)`,
    );
  }
  return syncAdapter;
}

export function mergeContextContract(
  base: ContextContract | undefined,
  override: ContextContract | undefined,
): ContextContract | undefined {
  if (!base && !override) return undefined;
  return {
    ...base,
    ...override,
    knowledgeClasses: override?.knowledgeClasses ?? base?.knowledgeClasses,
  };
}

export function mergeContextInvariants(
  base: ContextInvariant[] | undefined,
  override: ContextInvariant[] | undefined,
): ContextInvariant[] {
  const merged = [...(base ?? []), ...(override ?? [])];
  return [...new Map(merged.map((rule) => [rule.id, rule])).values()];
}

export function normalizeContextEscalationPolicy(
  policy: ContextEscalationPolicy | undefined,
): ContextGovernanceSnapshot['escalationPolicy'] {
  return {
    defaultDecision: policy?.defaultDecision ?? 'review',
    byChange: { ...(policy?.byChange ?? {}) },
    maxView: policy?.maxView,
    maxScopeLevel: policy?.maxScopeLevel,
    maxTokenBudget: policy?.maxTokenBudget,
    minimumAllowedTrustScore: policy?.minimumAllowedTrustScore,
  };
}

export function cloneContextContract(
  contract: ContextContract | null | undefined,
): ContextContract | null {
  if (!contract) return null;
  return {
    ...contract,
    knowledgeClasses: contract.knowledgeClasses
      ? [...contract.knowledgeClasses]
      : undefined,
  };
}

export function cloneContextInvariant(
  invariant: ContextInvariant,
): ContextInvariant {
  return { ...invariant };
}

export function cloneContextEscalationPolicy(
  policy: ContextGovernanceSnapshot['escalationPolicy'],
): ContextGovernanceSnapshot['escalationPolicy'] {
  return {
    ...policy,
    byChange: { ...(policy.byChange ?? {}) },
  };
}

const views: ContextViewPolicy[] = [
  'local_only',
  'local_plus_shared_collaboration',
  'workspace_shared',
  'operator_supervisor',
];
const levels: ScopeLevel[] = ['scope', 'workspace', 'system', 'tenant'];

// The local default and unrecognized values have the least authority.
export const viewRank = (view?: ContextViewPolicy): number =>
  1 + Math.max(0, views.indexOf(view ?? 'local_only'));

export const scopeLevelRank = (level?: ScopeLevel): number =>
  1 + Math.max(0, levels.indexOf(level ?? 'scope'));

/**
 * Resolve an association endpoint (source or target) and verify it exists
 * and belongs to the caller's normalized scope. Throws a descriptive error
 * if the node is missing or cross-scope. This is the sole authority on
 * association ID validity; HTTP/MCP layers should NOT rely on their own
 * type checks for scope safety.
 */
export async function assertAssociationEndpointInScope(
  adapter: AsyncStorageAdapter,
  norm: ReturnType<typeof normalizeScope>,
  kind: AssociationTargetKind,
  id: number,
  role: 'source' | 'target',
): Promise<void> {
  let record: ReturnType<typeof normalizeScope> | null;
  switch (kind) {
    case 'knowledge':
      record = await adapter.getKnowledgeMemoryById(id);
      break;
    case 'playbook':
      record = await adapter.getPlaybookById(id);
      break;
    case 'working_memory':
      record = await adapter.getWorkingMemoryById(id);
      break;
    case 'work_item':
      record = await adapter.getWorkItemById(id);
      break;
    default:
      throw new ValidationError(
        `addAssociation: unknown ${role} kind '${kind as string}'`,
      );
  }
  const node = `addAssociation: ${role} ${kind} ${id}`;
  // Work items are not told apart: a missing one and one of another scope read the same.
  const hidden =
    kind === 'work_item' ? 'does not exist in the current scope' : undefined;
  if (!record)
    throw new ResourceNotFoundError(`${node} ${hidden ?? 'does not exist'}`);
  if (!entityMatchesScope(record, norm)) {
    throw new ScopeMismatchError(
      `${node} ${hidden ?? 'is not in the current scope'}`,
    );
  }
}

/**
 * Merge archived and active turns by id, preserving order by turn id.
 * Partially compacted sessions have both sets; summarizing from only one
 * drops context, so callers should always pass the union through this.
 */
export function mergeTurnsById(archived: Turn[], active: Turn[]): Turn[] {
  const byId = new Map<number, Turn>();
  for (const t of archived) byId.set(t.id, t);
  for (const t of active) byId.set(t.id, t);
  return Array.from(byId.values()).sort((a, b) => a.id - b.id);
}

/** All that was said in a session, compacted or not, with its summaries. */
export async function sessionHistory(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  sessionId: string,
): Promise<{ turns: Turn[]; workingMemories: WorkingMemory[] }> {
  const active = await adapter.getActiveTurns(scope, sessionId);
  const workingMemories = await adapter.getWorkingMemoryBySession(
    sessionId,
    scope,
  );
  if (workingMemories.length === 0) return { turns: active, workingMemories };
  const start = Math.min(
    ...workingMemories.map((summary) => summary.turn_id_start),
  );
  const end = Math.max(
    ...workingMemories.map((summary) => summary.turn_id_end),
  );
  const archived = await adapter.getArchivedTurnRange(
    sessionId,
    start,
    end,
    scope,
  );
  return { turns: mergeTurnsById(archived, active), workingMemories };
}

export const knowledgeMatchesScope = entityMatchesScope;

export function entityMatchesScope(
  entity: ReturnType<typeof normalizeScope>,
  scope: MemoryScope,
): boolean {
  const target = normalizeScope(scope);
  return (
    entity.tenant_id === target.tenant_id &&
    entity.system_id === target.system_id &&
    entity.workspace_id === target.workspace_id &&
    entity.collaboration_id === target.collaboration_id &&
    entity.scope_id === target.scope_id
  );
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
