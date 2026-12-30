import type { KnowledgeClass, KnowledgeMemory } from './types.js';
import type { MemoryScope, ScopeLevel } from './identity.js';

export interface TemporalQueryOptions {
  /** Point-in-time to query, as epoch seconds. */
  timestamp: number;
  /** Scope to restrict the temporal query. */
  scope: MemoryScope;
  /** Optional knowledge class filter. */
  knowledgeClass?: KnowledgeClass;
  /** False takes the facts that are active now and only checks their dates. */
  fallbackToReplay: boolean;
  /**
   * Also list what other scopes up to this level share. By default a manager lists of them
   * what its context without a view shows. @experimental
   */
  level?: ScopeLevel;
}

export interface FactsAtResult {
  /** The facts that were held at the queried timestamp and valid then, each once. */
  facts: KnowledgeMemory[];
  /** The timestamp that was queried, as epoch seconds. */
  queryTimestamp: number;
  /** Whether every fact that was looked at has a validity date. */
  usedFastPath: boolean;
  /** Whether nothing that is written later can change the answer. @experimental */
  exact?: boolean;
  /** Why it is not exact. @experimental */
  reason?: string;
}
