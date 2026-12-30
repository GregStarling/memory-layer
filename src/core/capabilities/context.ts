import type { ContextReceipt } from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { EventHook } from '../../contracts/observability.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import type { Profile } from '../../contracts/profile.js';
import type { TemporalId, TemporalIdInput } from '../../contracts/temporal.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { TokenEstimator } from '../tokens.js';
import type { CircuitBreaker } from '../circuit-breaker.js';
import type { ContextAssemblyOptions, MemoryContext } from '../context.js';
import type { SessionBootstrap } from '../formatter.js';
import type { LogCut, PastCut, PastState, TemporalContextState } from '../temporal.js';
import type { MemoryManagerConfig } from '../manager-config.js';
import type { ContextQueryOptions, KnowledgeChangeResult } from '../manager-types.js';

/**
 * The explicit context object each capability namespace factory receives
 * (Phase 6.2). Capability modules destructure exactly the members they need
 * from this object; they never reach back into the MemoryManager factory's
 * closure. This makes each capability independently constructible (and
 * testable) with just a storage adapter plus the internal services it uses.
 */

/** Result of a point-in-time context replay. */
export interface ReplayedContextResult extends Pick<PastCut, 'exact' | 'reason' | 'cutoverAt'> {
  context: MemoryContext;
  /** What the options of the question let see. */
  state: TemporalContextState;
  /** The last event that was read, null when the log was not or had none. */
  watermarkEventId: TemporalId | null;
}

/** What a scope held at a cut, and how a context is made of that or of an altered copy. */
export interface Past {
  state: PastState;
  contextOf(state: PastState, question?: string): Promise<MemoryContext>;
}

export interface CircuitBreakers {
  summarizer: CircuitBreaker;
  extractor: CircuitBreaker;
  embeddings: CircuitBreaker;
}

/**
 * Shared runtime surface the MemoryManager exposes to its capability
 * namespaces. The base members (adapter/config/onEvent) plus the internal
 * service functions the manager builds around them.
 */
export interface CapabilityContext {
  asyncAdapter: AsyncStorageAdapter;
  config: MemoryManagerConfig;
  onEvent: EventHook;
  tokenEstimator: TokenEstimator;
  circuitBreakers: CircuitBreakers;
  activeEmbeddingModel: string;

  // Shared internal services (defined as closures inside the manager factory).
  emitKnowledgeChange(
    action: 'learned' | 'promoted' | 'reverified' | 'demoted' | 'retired',
    knowledge: KnowledgeMemory,
  ): void;
  emitDegradation(
    kind: 'summarizer' | 'extractor' | 'embeddings',
    detail: Record<string, unknown>,
  ): void;
  maybeEmbedKnowledge(knowledge: KnowledgeMemory[]): Promise<void>;
  getContextInternal(
    relevanceQuery?: string,
    asOf?: number,
    options?: ContextQueryOptions,
    noting?: Pick<ContextAssemblyOptions, 'now' | 'onSearched' | 'told' | 'sessionId'>,
  ): Promise<MemoryContext>;
  buildReplayedContext(
    asOf: number,
    relevanceQuery?: string,
    options?: ContextQueryOptions,
    throughEventId?: TemporalId,
  ): Promise<ReplayedContextResult>;
  /**
   * Reads the past under the rules, contracts and scope level of that time. With a receipt it is
   * the past of that session, and its question is answered as it was.
   */
  openPast(cut: LogCut, asOf: number, receipt?: ContextReceipt): Promise<Past>;
  collectKnowledgeForProfile(options?: ContextQueryOptions): Promise<KnowledgeMemory[]>;
  buildSessionBootstrapPayload(context: MemoryContext, profile: Profile): SessionBootstrap;
  resolveChangeStreamCursorInternal(cursor?: TemporalIdInput): Promise<TemporalId>;
  listKnowledgeChangesInternal(options?: {
    cursor?: TemporalIdInput;
    since?: Date;
    scopeLevel?: import('../../contracts/identity.js').ScopeLevel;
    limit?: number;
  }): Promise<KnowledgeChangeResult>;
}

/** Convenience: the manager scope reference. */
export type { MemoryScope };

/** Work items, handoffs and playbooks use the existing work text policy. */
export const workRedactor = ({ redactText }: MemoryManagerConfig) =>
  (text: string) => redactText ? redactText({ kind: 'work_item', text }) : text;
