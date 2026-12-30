import type { ActorRef, ContextViewPolicy } from '../contracts/coordination.js';
import type {
  ContextContract,
  ContextContractReference,
  ContextInvariant,
} from '../contracts/context-contract.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import type { MemoryEventRecord, TemporalId } from '../contracts/temporal.js';

/**
 * Shared facade option/result types used by the MemoryManager and its
 * capability namespaces. Extracted into a neutral module so both
 * `src/core/manager.ts` and `src/core/capabilities/**` can import them
 * without introducing a type-only import cycle (Phase 6.2).
 */
export interface ContextQueryOptions {
  view?: ContextViewPolicy;
  viewer?: ActorRef;
  includeCoordinationState?: boolean;
  contract?: ContextContractReference;
  invariants?: ContextInvariant[];
  /** Lists every fact left out in `debugTrace.excludedKnowledge`, which reads them all. @experimental */
  listAllExcluded?: boolean;
  /**
   * Only to look at, as a health check does. No answer is made of this context, so it comes
   * without a receipt, and the next assistant turn is not stored with it. @experimental
   */
  inspectOnly?: boolean;
  /**
   * Keeps the answer to this question under a label, in place of what was kept under it before.
   * Use `memory.callbacks.recheck(label)` to check for changes. @experimental
   */
  keep?: string;
}

/** The contracts and invariants that are in force at one time. */
export interface ContextRules {
  defaultContract: ContextContract | null;
  contracts: Map<string, ContextContract>;
  invariants: Map<string, ContextInvariant>;
}

/** Options that are answered under the rules of another time than today. */
export interface TimedContextQueryOptions extends ContextQueryOptions {
  rules?: ContextRules;
}

export interface ContextExpansionOptions {
  currentContract?: ContextContractReference;
}

export interface KnowledgeChangeRecord {
  event_id: TemporalId;
  event_type: MemoryEventRecord['event_type'];
  created_at: number;
  knowledge: KnowledgeMemory;
}

export interface KnowledgeChangeResult {
  changes: KnowledgeChangeRecord[];
  nextCursor: TemporalId;
}
