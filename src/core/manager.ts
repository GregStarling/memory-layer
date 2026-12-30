import type { EmbeddingQueryFilter } from '../contracts/embedding.js';
import type { ContextReceipt, Principal, SearchHits } from '../contracts/belief.js';
import type { Callbacks } from '../contracts/callbacks.js';
import { ValidationError } from '../contracts/errors.js';
import { CALLER } from './belief/stand.js';
import { normalizeScope, type ScopeLevel } from '../contracts/identity.js';
import { ProviderUnavailableError } from '../contracts/errors.js';
import type { EventHook } from '../contracts/observability.js';
import type { MaintenancePolicy } from '../contracts/policy.js';
import { DEFAULT_CONTEXT_POLICY, DEFAULT_MONITOR_POLICY } from '../contracts/policy.js';
import type {
  FactConfidence,
  FactType,
  KnowledgeMemory,
  Association,
  SearchOptions,
  SearchResult,
  ReflectOptions,
  ReflectResult,
  TimeRange,
  NewTurn,
  SourceDocument,
  Turn,
  TurnRole,
  WorkItem,
  WorkingMemory,
} from '../contracts/types.js';
import {
  buildMemoryContext,
  filterKnowledgeByContextRequirements,
  getContextWorkItems,
  resolveContextScopeLevel,
  visibleOnly,
  type Visible,
  type ContextAssemblyOptions,
  type MemoryContext,
} from './context.js';
import { normalizeExtractedFact } from './extractor.js';
import type { SessionBootstrap } from './formatter.js';
import {
  compactTurns,
  extractKnowledge,
  TurnsTaken,
  type CompactionResult,
} from './orchestrator.js';
import { learnStated, rowFor } from './learn.js';
import { assessContext } from './monitor.js';
import { runMaintenance, type MaintenanceReport } from './maintenance.js';
import { emitMemoryEvent } from './telemetry.js';
import { assertNonEmpty } from './validation.js';
import { byCreatedAtThenId as created, isBaseVisible } from '../adapters/shared/index.js';
import { runBeliefs } from '../adapters/shared/beliefs.js';
import { KEPT, storable, storableText } from '../adapters/shared/input.js';
import { decide, finishTakeover, isSame, storeTurns } from './belief/receipts.js';
import { receiptOf } from './belief/shown.js';
import { assertEnum, nowSeconds } from './validation.js';
import { estimateTokens } from './tokens.js';
import { createCircuitBreaker, type CircuitBreakerSnapshot } from './circuit-breaker.js';
import {
  isShown,
  normalizeSemanticRanks,
  objectiveLink,
  rankKnowledge,
  relevantWords,
  searchShown,
  usageScores,
} from './retrieval.js';
import { cadenceOf, resolveMaintenancePolicy } from './knowledge-lifecycle.js';
import { createUpkeep } from './upkeep.js';
import type {
  TemporalId,
  TemporalIdInput,
  MemoryEventQuery,
  MemoryEventRecord,
  TimelineResult,
} from '../contracts/temporal.js';
import { normalizeTemporalId } from '../contracts/temporal.js';
import { reflect } from './episodic.js';
import type { Profile, ProfileOptions } from '../contracts/profile.js';
import { withBeliefs } from './belief/branch.js';
import { buildProfileFromKnowledge, getProfile } from './profile.js';
import { readable } from './readable.js';
import {
  eachEvent,
  isCounted,
  lastEventAt,
  normalizeHandoffAt,
  normalizeWorkClaimAt,
  ranksThen,
  resolvePast,
  stateAt,
  storeOfPast,
  type TemporalContextState,
  type LogCut,
  type PastState,
} from './temporal.js';
import type { MemoryManagerConfig } from './manager-config.js';
import { resolveAdapter, mergeContextInvariants } from './manager-support.js';
import type {
  ContextQueryOptions,
  KnowledgeChangeRecord,
  KnowledgeChangeResult,
  TimedContextQueryOptions,
} from './manager-types.js';
import type { CapabilityContext, ReplayedContextResult } from './capabilities/context.js';
import {
  createCoordinationCapability,
  type CoordinationCapability,
} from './capabilities/coordination.js';
import {
  createGovernanceCapability,
  type GovernanceCapability,
} from './capabilities/governance.js';
import { createTemporalCapability, type TemporalCapability } from './capabilities/temporal.js';
import { createPlaybooksCapability, type PlaybooksCapability } from './capabilities/playbooks.js';
import { createCurationCapability, type CurationCapability } from './capabilities/curation.js';
import { createGraphCapability, type GraphCapability } from './capabilities/graph.js';
import { createBeliefCapability, type Belief } from './capabilities/belief.js';
import { createCallbacksCapability } from './capabilities/callbacks.js';

// Re-exported for barrel stability: these types moved to neutral leaf modules
// (Phase 6.2) so the capability namespaces can import them without a cycle.
export type { MemoryManagerConfig } from './manager-config.js';
export type {
  ContextQueryOptions,
  ContextExpansionOptions,
  KnowledgeChangeRecord,
  KnowledgeChangeResult,
} from './manager-types.js';
export type {
  CoordinationCapability,
  GovernanceCapability,
  TemporalCapability,
  PlaybooksCapability,
  CurationCapability,
  GraphCapability,
};

export interface MemoryManagerNamespaces {
  /** Multi-agent coordination: work items, leases/claims, and handoffs. */
  coordination: CoordinationCapability;
  /** Context governance: contracts, invariants, and the escalation policy. */
  governance: GovernanceCapability;
  /** Temporal reads: point-in-time state, timeline, diffs, change feeds, snapshots. */
  temporal: TemporalCapability;
  /** Reusable procedure playbooks. */
  playbooks: PlaybooksCapability;
  /** Knowledge curation: reverification, reflection, documents, bundles, aliases/ontology. */
  curation: CurationCapability;
  /** Associations, graph traversal, graph reports, and discovery. */
  graph: GraphCapability;
  /** Corrections, and what follows from them. Speaks as the operator. @experimental */
  belief: Belief;
  /** Tells when an answer that memory was asked to keep has changed. @experimental */
  callbacks: Callbacks;
}

/** The namespaces with legacy top-level methods. Keep deprecations on the individual methods. */
type Legacy = CoordinationCapability &
  GovernanceCapability &
  Omit<TemporalCapability, 'getLastRulingId'> &
  PlaybooksCapability &
  GraphCapability &
  CurationCapability;

export interface MemoryManager extends MemoryManagerNamespaces {
  // ---- Top-level daily drivers (the blessed flat API; NOT deprecated) ----
  /**
   * An assistant turn is stored with what it was built from: with the `receipt` of a context, or
   * else with that of the one context given out since the last answer. Where several were given
   * out, as to the clients of one server, an exchange takes the one that was asked the same
   * question, and any other answer that names none is stored without.
   */
  processTurn(
    role: TurnRole,
    content: string,
    actor?: string,
    receipt?: ContextReceipt,
  ): Promise<Turn>;
  processExchange(
    userContent: string,
    assistantContent: string,
    actors?: { user?: string; assistant?: string },
    receipt?: ContextReceipt,
  ): Promise<{ userTurn: Turn; assistantTurn: Turn; compactionResult: CompactionResult | null }>;
  getContext(relevanceQuery?: string, options?: ContextQueryOptions): Promise<MemoryContext>;
  /**
   * Keeps what a decision was made of, and whether it turned out well, for a host whose decisions
   * are no assistant turns. A good one counts as a successful use of the facts it was given. A
   * receipt that was stored with an answer already is a conflict.
   * @experimental
   */
  recordDecision(decision: {
    receipt: ContextReceipt;
    outcome: 'good' | 'bad';
  }): Promise<ContextReceipt>;
  getSessionBootstrap(
    relevanceQuery?: string,
    options?: ContextQueryOptions,
  ): Promise<SessionBootstrap>;
  getRuntimeDiagnostics(): Promise<{
    circuitBreakers: {
      summarizer: CircuitBreakerSnapshot;
      extractor: CircuitBreakerSnapshot;
      embeddings: CircuitBreakerSnapshot;
    };
  }>;
  recall(timeRange: TimeRange): Promise<{
    turns: Turn[];
    workingMemory: WorkingMemory[];
    knowledge: KnowledgeMemory[];
    workItems: WorkItem[];
  }>;
  search(
    query: string,
    options?: SearchOptions,
  ): Promise<{ turns: SearchResult<Turn>[]; knowledge: SearchResult<KnowledgeMemory>[] }>;
  searchCrossScope(
    query: string,
    level: ScopeLevel,
    options?: SearchOptions,
  ): Promise<{ knowledge: SearchResult<KnowledgeMemory>[] }>;
  forceCompact(): Promise<CompactionResult | null>;
  learnFact(
    fact: string,
    factType: FactType,
    confidence?: FactConfidence,
    rationale?: string | null,
    options?: {
      visibilityClass?: KnowledgeMemory['visibility_class'];
      /**
       * Who teaches it. Unless named it is the host, whose word weighs as much as a person's: what
       * a user says later replaces it. Name an operator for what no user may change. @experimental
       */
      principal?: Principal;
    },
  ): Promise<KnowledgeMemory>;
  trackWorkItem(
    title: string,
    kind?: WorkItem['kind'],
    status?: WorkItem['status'],
    detail?: string,
    options?: { visibilityClass?: WorkItem['visibility_class'] },
  ): Promise<WorkItem>;
  reflect(options: ReflectOptions): Promise<ReflectResult>;
  getProfile(options?: ProfileOptions): Promise<Profile>;
  runMaintenance(policy?: MaintenancePolicy): Promise<MaintenanceReport>;
  close(): Promise<void>;

  // ---- @deprecated flat shims (delegate to their namespace twin; Phase 6.2, D-BREAK) ----
  /** @deprecated Use `manager.temporal.getContextAt()` (Phase 6.2). */
  getContextAt: Legacy['getContextAt'];
  /** @deprecated Use `manager.governance.requestContextExpansion()` (Phase 6.2). */
  requestContextExpansion: Legacy['requestContextExpansion'];
  /** @deprecated Use `manager.governance.getContextGovernance()` (Phase 6.2). */
  getContextGovernance: Legacy['getContextGovernance'];
  /** @deprecated Use `manager.governance.setDefaultContextContract()` (Phase 6.2). */
  setDefaultContextContract: Legacy['setDefaultContextContract'];
  /** @deprecated Use `manager.governance.putContextContract()` (Phase 6.2). */
  putContextContract: Legacy['putContextContract'];
  /** @deprecated Use `manager.governance.deleteContextContract()` (Phase 6.2). */
  deleteContextContract: Legacy['deleteContextContract'];
  /** @deprecated Use `manager.governance.putContextInvariant()` (Phase 6.2). */
  putContextInvariant: Legacy['putContextInvariant'];
  /** @deprecated Use `manager.governance.deleteContextInvariant()` (Phase 6.2). */
  deleteContextInvariant: Legacy['deleteContextInvariant'];
  /** @deprecated Use `manager.governance.getContextEscalationPolicy()` (Phase 6.2). */
  getContextEscalationPolicy: Legacy['getContextEscalationPolicy'];
  /** @deprecated Use `manager.governance.setContextEscalationPolicy()` (Phase 6.2). */
  setContextEscalationPolicy: Legacy['setContextEscalationPolicy'];
  /** @deprecated Use `manager.temporal.getStateAt()` (Phase 6.2). */
  getStateAt: Legacy['getStateAt'];
  /** @deprecated Use `manager.temporal.getTimeline()` (Phase 6.2). */
  getTimeline: Legacy['getTimeline'];
  /** @deprecated Use `manager.temporal.diffState()` (Phase 6.2). */
  diffState: Legacy['diffState'];
  /** @deprecated Use `manager.temporal.listMemoryEvents()` (Phase 6.2). */
  listMemoryEvents: Legacy['listMemoryEvents'];
  /** @deprecated Use `manager.temporal.getSessionBootstrapAt()` (Phase 6.2). */
  getSessionBootstrapAt: Legacy['getSessionBootstrapAt'];
  /** @deprecated Use `manager.temporal.captureSnapshot()` (Phase 6.2). */
  captureSnapshot: Legacy['captureSnapshot'];
  /** @deprecated Use `manager.temporal.listKnowledgeChanges()` (Phase 6.2). */
  listKnowledgeChanges: Legacy['listKnowledgeChanges'];
  /** @deprecated Use `manager.temporal.pollForChanges()` (Phase 6.2). */
  pollForChanges: Legacy['pollForChanges'];
  /** @deprecated Use `manager.coordination.updateWorkItem()` (Phase 6.2). */
  updateWorkItem: Legacy['updateWorkItem'];
  /** @deprecated Use `manager.coordination.claimWorkItem()` (Phase 6.2). */
  claimWorkItem: Legacy['claimWorkItem'];
  /** @deprecated Use `manager.coordination.renewWorkClaim()` (Phase 6.2). */
  renewWorkClaim: Legacy['renewWorkClaim'];
  /** @deprecated Use `manager.coordination.releaseWorkClaim()` (Phase 6.2). */
  releaseWorkClaim: Legacy['releaseWorkClaim'];
  /** @deprecated Use `manager.coordination.listWorkClaims()` (Phase 6.2). */
  listWorkClaims: Legacy['listWorkClaims'];
  /** @deprecated Use `manager.coordination.handoffWorkItem()` (Phase 6.2). */
  handoffWorkItem: Legacy['handoffWorkItem'];
  /** @deprecated Use `manager.coordination.acceptHandoff()` (Phase 6.2). */
  acceptHandoff: Legacy['acceptHandoff'];
  /** @deprecated Use `manager.coordination.rejectHandoff()` (Phase 6.2). */
  rejectHandoff: Legacy['rejectHandoff'];
  /** @deprecated Use `manager.coordination.cancelHandoff()` (Phase 6.2). */
  cancelHandoff: Legacy['cancelHandoff'];
  /** @deprecated Use `manager.coordination.listPendingHandoffs()` (Phase 6.2). */
  listPendingHandoffs: Legacy['listPendingHandoffs'];
  /** @deprecated Use `manager.temporal.streamChanges()` (Phase 6.2). */
  streamChanges: Legacy['streamChanges'];
  /** @deprecated Use `manager.temporal.resolveChangeStreamCursor()` (Phase 6.2). */
  resolveChangeStreamCursor: Legacy['resolveChangeStreamCursor'];
  /** @deprecated Use `manager.curation.inspectKnowledge()` (Phase 6.2). */
  inspectKnowledge: Legacy['inspectKnowledge'];
  /** @deprecated Use `manager.curation.listKnowledge()` (Phase 6.2). */
  listKnowledge: Legacy['listKnowledge'];
  /** @deprecated Use `manager.curation.getKnowledgeAudits()` (Phase 6.2). */
  getKnowledgeAudits: Legacy['getKnowledgeAudits'];
  /** @deprecated Use `manager.temporal.getContextMonitor()` (Phase 6.2). */
  getContextMonitor: Legacy['getContextMonitor'];
  /** @deprecated Use `manager.temporal.getRecentCompactionLogs()` (Phase 6.2). */
  getRecentCompactionLogs: Legacy['getRecentCompactionLogs'];
  /** @deprecated Use `manager.curation.getDueReverification()` (Phase 6.2). */
  getDueReverification: Legacy['getDueReverification'];
  /** @deprecated Use `manager.curation.reverifyKnowledge()` (Phase 6.2). */
  reverifyKnowledge: Legacy['reverifyKnowledge'];
  /** @deprecated Use `manager.curation.runReverification()` (Phase 6.2). */
  runReverification: Legacy['runReverification'];
  /**
   * Re-embed active knowledge whose stored embedding's (model, dimensions) do
   * not match the active provider (Phase 2.4). No-op without an embedding
   * adapter + generator. Returns the ids that were re-embedded.
   * @deprecated Use `manager.curation.reembedKnowledge()` (Phase 6.2).
   */
  reembedKnowledge: Legacy['reembedKnowledge'];
  /** @deprecated Use `manager.curation.searchEpisodes()` (Phase 6.2). */
  searchEpisodes: Legacy['searchEpisodes'];
  /** @deprecated Use `manager.curation.summarizeEpisode()` (Phase 6.2). */
  summarizeEpisode: Legacy['summarizeEpisode'];
  /** @deprecated Use `manager.curation.searchCognitive()` (Phase 6.2). */
  searchCognitive: Legacy['searchCognitive'];
  /** @deprecated Use `manager.playbooks.createPlaybook()` (Phase 6.2). */
  createPlaybook: Legacy['createPlaybook'];
  /** @deprecated Use `manager.playbooks.createPlaybookFromTask()` (Phase 6.2). */
  createPlaybookFromTask: Legacy['createPlaybookFromTask'];
  /** @deprecated Use `manager.playbooks.revisePlaybook()` (Phase 6.2). */
  revisePlaybook: Legacy['revisePlaybook'];
  /** @deprecated Use `manager.playbooks.getPlaybook()` (Phase 6.2). */
  getPlaybook: Legacy['getPlaybook'];
  /** @deprecated Use `manager.playbooks.listPlaybooks()` (Phase 6.2). */
  listPlaybooks: Legacy['listPlaybooks'];
  /** @deprecated Use `manager.playbooks.searchPlaybooks()` (Phase 6.2). */
  searchPlaybooks: Legacy['searchPlaybooks'];
  /** @deprecated Use `manager.playbooks.updatePlaybook()` (Phase 6.2). */
  updatePlaybook: Legacy['updatePlaybook'];
  /** @deprecated Use `manager.playbooks.recordPlaybookUse()` (Phase 6.2). */
  recordPlaybookUse: Legacy['recordPlaybookUse'];
  /** @deprecated Use `manager.graph.addAssociation()` (Phase 6.2). */
  addAssociation: Legacy['addAssociation'];
  /** @deprecated Use `manager.graph.getAssociations()` (Phase 6.2). */
  getAssociations: Legacy['getAssociations'];
  /** @deprecated Use `manager.graph.traverseAssociations()` (Phase 6.2). */
  traverseAssociations: Legacy['traverseAssociations'];
  /** @deprecated Use `manager.graph.removeAssociation()` (Phase 6.2). */
  removeAssociation: Legacy['removeAssociation'];
  /** @deprecated Use `manager.curation.ingestDocument()` (Phase 6.2). */
  ingestDocument(
    content: string,
    options: { title: string; url?: string; mimeType?: string; metadata?: Record<string, string> },
  ): Promise<{ document: SourceDocument; knowledge: KnowledgeMemory[] }>;
  /** @deprecated Use `manager.curation.getSourceDocument()` (Phase 6.2). */
  getSourceDocument: Legacy['getSourceDocument'];
  /** @deprecated Use `manager.curation.listSourceDocuments()` (Phase 6.2). */
  listSourceDocuments: Legacy['listSourceDocuments'];
  /** @deprecated Use `manager.curation.exportAsMarkdown()` (Phase 6.2). */
  exportAsMarkdown: Legacy['exportAsMarkdown'];
  /** @deprecated Use `manager.curation.promoteResponse()` (Phase 6.2). */
  promoteResponse(
    turnId: number,
    options?: { factTypes?: FactType[]; minConfidence?: FactConfidence },
  ): Promise<KnowledgeMemory[]>;
  /** @deprecated Use `manager.graph.discover()` (Phase 6.2). */
  discover: Legacy['discover'];
  /** @deprecated Use `manager.graph.getGraphReport()` (Phase 6.2). */
  getGraphReport: Legacy['getGraphReport'];
  /** @deprecated Use `manager.temporal.getFactsAt()` (Phase 6.2). */
  getFactsAt: Legacy['getFactsAt'];
  /** @deprecated Use `manager.curation.reflectOnKnowledge()` (Phase 6.2). */
  reflectOnKnowledge: Legacy['reflectOnKnowledge'];
  /** @deprecated Use `manager.curation.derive()` (Phase 6.2). */
  derive: Legacy['derive'];
  /** @deprecated Use `manager.curation.getCurationSummary()` (Phase 6.2). */
  getCurationSummary: Legacy['getCurationSummary'];
  /** @deprecated Use `manager.curation.getCoreMemory()` (Phase 6.2). */
  getCoreMemory: Legacy['getCoreMemory'];
  /** @deprecated Use `manager.curation.setAliases()` (Phase 6.2). */
  setAliases: Legacy['setAliases'];
  /** @deprecated Use `manager.curation.getAliases()` (Phase 6.2). */
  getAliases: Legacy['getAliases'];
  /** @deprecated Use `manager.curation.saveAliases()` (Phase 6.2). */
  saveAliases: Legacy['saveAliases'];
  /** @deprecated Use `manager.curation.loadAliases()` (Phase 6.2). */
  loadAliases: Legacy['loadAliases'];
  /** @deprecated Use `manager.curation.getAliasCandidates()` (Phase 6.2). */
  getAliasCandidates: Legacy['getAliasCandidates'];
  /** @deprecated Use `manager.curation.setOntology()` (Phase 6.2). */
  setOntology: Legacy['setOntology'];
  /** @deprecated Use `manager.curation.getOntology()` (Phase 6.2). */
  getOntology: Legacy['getOntology'];
  /** @deprecated Use `manager.curation.saveOntology()` (Phase 6.2). */
  saveOntology: Legacy['saveOntology'];
  /** @deprecated Use `manager.curation.loadOntology()` (Phase 6.2). */
  loadOntology: Legacy['loadOntology'];
  /** @deprecated Use `manager.curation.exportBundle()` (Phase 6.2). */
  exportBundle: Legacy['exportBundle'];
  /** @deprecated Use `manager.curation.importBundle()` (Phase 6.2). */
  importBundle: Legacy['importBundle'];
  /** @deprecated Use `manager.curation.refreshDocuments()` (Phase 6.2). */
  refreshDocuments: Legacy['refreshDocuments'];
}

/** Summaries that a compaction or a maintenance pass reads after the fact, a few at a time. */
const WAITING_PER_COMPACTION = 2;
const WAITING_PER_MAINTENANCE = 5;
const READS_BEFORE_GIVING_UP = 3;

/** So many questions are remembered until they are answered. */
const MOST_QUESTIONS = 100;

/** Existing flat methods follow any later replacement on the namespace. */
function flat<T extends { [K in keyof T]: (...args: never[]) => unknown }>(namespace: T): T {
  const calls = Object.keys(namespace).map((name) => [
    name,
    (...args: never[]) => namespace[name as keyof T](...args),
  ]);
  return Object.fromEntries(calls) as T;
}

export function createMemoryManager(config: MemoryManagerConfig): MemoryManager {
  const asyncAdapter = resolveAdapter(config);
  const reads = readable(asyncAdapter, config);
  const autoCompact = config.autoCompact ?? true;
  const autoExtract = config.autoExtract ?? Boolean(config.extractor);
  let deferredSoftCompaction = false;
  const tokenEstimator = config.tokenEstimator ?? estimateTokens;
  const circuitBreakers = {
    summarizer: createCircuitBreaker(config.circuitBreaker?.summarizer),
    extractor: createCircuitBreaker(config.circuitBreaker?.extractor),
    embeddings: createCircuitBreaker(config.circuitBreaker?.embeddings),
  };

  const onEvent: EventHook = (event) => {
    config.onEvent?.(event);
    config.eventEmitter?.emit({
      ...event,
      meta: {
        schemaVersion: 1,
        ...event.meta,
      },
    });
  };

  // Governance capability owns the mutable governance cache (Phase 6.2, item 3:
  // default/named contracts, invariants, escalation policy, lazy-load latch).
  // Its internal accessors feed the manager's context-assembly helpers below;
  // the namespace is re-exposed as `manager.governance`.
  const governance = createGovernanceCapability({ asyncAdapter, config });
  const governanceNamespace = governance.namespace;
  const { ensureGovernanceLoaded, resolveContextContractReference, getManagedInvariants, rulesAt } =
    governance.internal;

  function queryOptions(options?: TimedContextQueryOptions) {
    return {
      contract: resolveContextContractReference(options?.contract, options?.rules),
      invariants: mergeContextInvariants(getManagedInvariants(options?.rules), options?.invariants),
      view: options?.view,
      viewer: options?.viewer,
      includeCoordinationState: options?.includeCoordinationState,
    };
  }

  function queryLevel(
    options?: TimedContextQueryOptions,
  ): ScopeLevel | undefined {
    const { contract, view } = queryOptions(options);
    return resolveContextScopeLevel(
      contract?.crossScopeLevel ?? config.crossScopeLevel,
      view ?? contract?.view,
    );
  }

  function factsInView(
    knowledge: KnowledgeMemory[],
    options?: TimedContextQueryOptions,
  ): KnowledgeMemory[] {
    const { view: requested, contract } = queryOptions(options);
    const view = requested ?? contract?.view;
    const facts = view ? visibleOnly(knowledge, config.scope, view) : knowledge;
    return filterKnowledgeByContextRequirements(facts, contract);
  }

  async function collectKnowledgeForProfile(
    options?: ContextQueryOptions,
  ): Promise<KnowledgeMemory[]> {
    const scopeLevel = queryLevel(options);
    const knowledge =
      scopeLevel && scopeLevel !== 'scope'
        ? await asyncAdapter.getActiveKnowledgeCrossScope(config.scope, scopeLevel)
        : await asyncAdapter.getActiveKnowledgeMemory(config.scope);
    return factsInView(knowledge, options);
  }

  const emitManagerEvent = (meta: Record<string, unknown>) =>
    emitMemoryEvent('manager', config.scope, { logger: config.logger, onEvent }, 0, meta);

  function emitKnowledgeChange(
    action: 'learned' | 'promoted' | 'reverified' | 'demoted' | 'retired',
    knowledge: KnowledgeMemory,
  ): void {
    emitMemoryEvent('knowledge_change', knowledge, { logger: config.logger, onEvent }, 0, {
      action,
      knowledgeId: knowledge.id,
      fact: knowledge.fact,
      factType: knowledge.fact_type,
      knowledgeState: knowledge.knowledge_state,
      visibilityClass: knowledge.visibility_class,
      scope: {
        tenant_id: knowledge.tenant_id,
        system_id: knowledge.system_id,
        workspace_id: knowledge.workspace_id,
        collaboration_id: knowledge.collaboration_id,
        scope_id: knowledge.scope_id,
      },
    });
  }

  function emitDegradation(
    kind: 'summarizer' | 'extractor' | 'embeddings',
    detail: Record<string, unknown>,
  ): void {
    emitManagerEvent({
      action: 'degraded_mode',
      subsystem: kind,
      ...detail,
    });
  }

  function emitRetrievalFallback(
    reason:
      | 'embedding_adapter_unavailable'
      | 'embedding_generator_unavailable'
      | 'query_vector_unavailable'
      | 'semantic_search_failed',
    detail: Record<string, unknown> = {},
  ): void {
    emitManagerEvent({
      action: 'retrieval_fallback',
      reason,
      strategy: 'lexical_only',
      ...detail,
    });
  }

  async function withFailurePolicy<T>(
    kind: 'summarizer' | 'extractor',
    run: () => Promise<T>,
    fallback: () => T | Promise<T>,
  ): Promise<T> {
    const strategy =
      config.failurePolicy?.[kind] ?? (kind === 'extractor' ? 'disable_auto_extract' : 'throw');

    try {
      return await circuitBreakers[kind].execute(run);
    } catch (error) {
      if (strategy === 'retry_once') {
        try {
          return await run();
        } catch (retryError) {
          config.logger?.error(`memory.${kind}.retry_failed`, {
            error: String(retryError),
          });
          throw retryError;
        }
      }

      config.logger?.error(`memory.${kind}.failed`, {
        error: String(error),
      });

      if (strategy === 'log_and_continue' || strategy === 'disable_auto_extract') {
        emitDegradation(kind, {
          strategy,
          error: String(error),
        });
        return fallback();
      }

      throw error;
    }
  }

  async function persistMonitorState(
    state: 'idle' | 'soft_triggered' | 'hard_triggered' | 'compacting',
    score: number,
    turns: Turn[],
    lastCompactionAt?: number | null,
  ): Promise<void> {
    await asyncAdapter.upsertContextMonitor({
      ...config.scope,
      compaction_state: state,
      active_turn_count: turns.length,
      active_token_estimate: turns.reduce((acc, turn) => acc + turn.token_estimate, 0),
      compaction_score: score,
      last_compaction_at: lastCompactionAt,
    });
  }

  async function buildQueryVector(input: string): Promise<Float32Array | undefined> {
    if (input.trim().length === 0) {
      return undefined;
    }
    if (!config.embeddingGenerator) {
      emitRetrievalFallback('embedding_generator_unavailable', {
        stage: 'query_vector',
      });
      return undefined;
    }
    try {
      const vectors = await circuitBreakers.embeddings.execute(() =>
        config.embeddingGenerator!([input]),
      );
      return vectors[0];
    } catch (error) {
      config.logger?.warn('memory.embeddings.query_vector_failed', {
        error: String(error),
      });
      emitDegradation('embeddings', {
        stage: 'query_vector',
        error: String(error),
      });
      emitRetrievalFallback('query_vector_unavailable', {
        stage: 'query_vector',
        error: String(error),
      });
      return undefined;
    }
  }

  const activeEmbeddingModel = config.embeddingModel ?? 'unknown';

  /**
   * Build the active-provider similarity filter (Phase 2.4, D2) from a query
   * vector: only stored embeddings with matching dimensions (and model, when
   * the active model is KNOWN) are compared. When the manager has no configured
   * embeddingModel (`activeEmbeddingModel === 'unknown'`) the model is OMITTED
   * so adapters filter by dimensions alone — passing model='unknown' as a strict
   * filter would wrongly exclude real-model vectors and kill semantic search.
   * Returns undefined when there is no vector to size.
   */
  function activeEmbeddingFilter(
    queryVector: Float32Array | undefined,
  ): EmbeddingQueryFilter | undefined {
    if (!queryVector) return undefined;
    return activeEmbeddingModel === 'unknown'
      ? { dimensions: queryVector.length }
      : { model: activeEmbeddingModel, dimensions: queryVector.length };
  }

  async function maybeEmbedKnowledge(knowledge: KnowledgeMemory[], retry = false): Promise<void> {
    if (!config.embeddingAdapter || !config.embeddingGenerator || knowledge.length === 0) {
      return;
    }
    try {
      if (retry && (await config.embeddingAdapter.getEmbedding(knowledge[0].id))) return;
      const vectors = await circuitBreakers.embeddings.execute(() =>
        config.embeddingGenerator!(knowledge.map((item) => item.fact)),
      );
      for (const [index, item] of knowledge.entries()) {
        const vector = vectors[index];
        if (vector) {
          await config.embeddingAdapter!.storeEmbedding(item.id, vector, {
            model: activeEmbeddingModel,
            dimensions: vector.length,
          });
        }
      }
    } catch (error) {
      config.logger?.warn('memory.embeddings.index_failed', {
        error: String(error),
        knowledgeCount: knowledge.length,
      });
      emitDegradation('embeddings', {
        stage: 'index',
        error: String(error),
        knowledgeCount: knowledge.length,
      });
    }
  }

  async function getHybridKnowledgeResults(
    query: string,
    options?: SearchOptions,
    level: ScopeLevel = config.crossScopeLevel ?? 'scope',
  ): Promise<SearchResult<KnowledgeMemory>[]> {
    const { scope, embeddingAdapter: index } = config;
    const stage = 'semantic_search';
    const search = { stage, scopeLevel: level };
    const policy = {
      ...DEFAULT_CONTEXT_POLICY,
      ...config.contextPolicy,
    };
    const limit = options?.limit ?? 10;
    const lexical = await searchShown(
      (wanted) =>
        level === 'scope'
          ? asyncAdapter.searchKnowledge(scope, query, wanted)
          : asyncAdapter.searchKnowledgeCrossScope(scope, level, query, wanted),
      { ...options, limit },
    );
    if (!index) {
      emitRetrievalFallback('embedding_adapter_unavailable', search);
      return lexical;
    }

    const vector = await buildQueryVector(query);
    if (!vector) {
      emitRetrievalFallback('query_vector_unavailable', search);
      return lexical;
    }

    const filter = activeEmbeddingFilter(vector);

    // Detect silently-degraded semantic search (Phase 2.4): if stored
    // embeddings exist for this scope but NONE match the active provider's
    // model/dimensions, similarity search will return nothing on merit —
    // surface a degraded-mode event so operators can see it and trigger reembed.
    if (filter && level === 'scope' && index.getEmbeddingCoverage) {
      try {
        const coverage = await index.getEmbeddingCoverage(
          scope,
          filter,
        );
        if (coverage.total > 0 && coverage.matching === 0) {
          emitDegradation('embeddings', {
            stage,
            reason: 'all_stored_embeddings_mismatch',
            activeModel: activeEmbeddingModel,
            activeDimensions: filter.dimensions,
            storedTotal: coverage.total,
            storedMismatched: coverage.mismatched,
          });
          emitRetrievalFallback('semantic_search_failed', {
            stage,
            reason: 'all_stored_embeddings_mismatch',
            scopeLevel: level,
          });
        }
      } catch {
        // Coverage diagnostics are best-effort; never fail the query on them.
      }
    }

    const wanted = {
      limit,
      minSimilarity: policy.semanticMinSimilarity,
      filter,
    };
    let semantic: Array<{ knowledgeMemoryId: number; similarity: number }>;
    try {
      semantic = level === 'scope'
        ? await index.findSimilar(scope, vector, wanted)
        : await index.findSimilarCrossScope(scope, level, vector, wanted);
    } catch (error) {
      const message = String(error);
      config.logger?.warn('memory.embeddings.semantic_search_failed', {
        error: message,
        scopeLevel: level,
      });
      const detail = { stage, error: message, scopeLevel: level };
      emitDegradation('embeddings', detail);
      emitRetrievalFallback('semantic_search_failed', detail);
      return lexical;
    }

    const lexicalRanks = new Map<number, number>();
    const merged = new Map<number, SearchResult<KnowledgeMemory>>();
    for (const result of lexical) {
      lexicalRanks.set(result.item.id, result.rank);
      merged.set(result.item.id, result);
    }
    const semanticRanks = normalizeSemanticRanks(semantic);
    const relevant = relevantWords([query]);
    const missing = [...semanticRanks.keys()].filter((id) => !merged.has(id));
    const fetched = await Promise.all(
      missing.map((id) => asyncAdapter.getKnowledgeMemoryById(id)),
    );
    const visible = new Map<number, KnowledgeMemory>();
    // An index can return an id outside this scope. Check visibility before combining results.
    for (const row of fetched)
      if (row && isBaseVisible(row.visibility_class, row, scope)) visible.set(row.id, row);

    for (const { knowledgeMemoryId: id } of semantic) {
      const existing = merged.get(id);
      const knowledge = existing?.item ?? visible.get(id);
      if (!knowledge || !isShown(knowledge, options)) continue;
      const ranking = rankKnowledge({
        knowledge,
        lexicalScore: lexicalRanks.get(id) ?? 0,
        semanticScore: semanticRanks.get(id) ?? 0,
        ...usageScores(knowledge, nowSeconds()),
        policy,
        scope,
        objectiveLinkScore: objectiveLink(knowledge.fact, relevant),
        preferLocalTrusted: options?.preferLocalTrusted ?? true,
        preferLineageMemory: options?.preferLineageMemory ?? level !== 'scope',
      });
      merged.set(knowledge.id, {
        item: knowledge,
        rank: existing ? Math.max(existing.rank, ranking.finalScore) : ranking.finalScore,
      });
    }

    return [...merged.values()]
      .sort((a, b) => b.rank - a.rank || b.item.last_accessed_at - a.item.last_accessed_at)
      .slice(0, limit);
  }

  async function getContextInternal(
    relevanceQuery?: string,
    asOf?: number,
    options?: ContextQueryOptions,
    noting: Pick<ContextAssemblyOptions, 'now' | 'onSearched' | 'told' | 'sessionId'> = {},
  ): Promise<MemoryContext> {
    await ensureGovernanceLoaded();
    const resolved = queryOptions(options);
    const { sessionId = config.sessionId } = noting;
    const activeTurns = await reads.getActiveTurns(config.scope, sessionId);
    const relevantTurns =
      asOf == null ? activeTurns : activeTurns.filter((turn) => turn.created_at <= asOf);
    const queryVector = await buildQueryVector(
      relevanceQuery ??
        relevantTurns
          .slice(-4)
          .map((turn) => turn.content)
          .join('\n'),
    );

    return buildMemoryContext(reads, config.scope, {
      sessionId,
      relevanceQuery,
      queryVector,
      embeddingAdapter: config.embeddingAdapter,
      embeddingFilter: activeEmbeddingFilter(queryVector),
      ...resolved,
      crossScopeLevel: resolved.contract?.crossScopeLevel ?? config.crossScopeLevel,
      policy: config.contextPolicy,
      voiceOf: config.voiceOf,
      tokenEstimator,
      asOf,
      ...noting,
      listAllExcluded: options?.listAllExcluded,
      logger: config.logger,
      onEvent,
    });
  }

  /**
   * The receipt of the one context that was given out since the last answer. Null if there were
   * several, or one without a receipt: whose context an answer is made of is not guessed.
   */
  let unanswered: ContextReceipt | null | undefined;
  /** The last of them by what was asked, null for a question whose contexts differed. */
  const byQuestion = new Map<string, ContextReceipt | null>();

  function giveOut(receipt: ContextReceipt | null): void {
    const asked = (one?: ContextReceipt | null) =>
      one && JSON.stringify([one.digest, one.question, one.options]);
    const ofBoth = (before?: ContextReceipt | null) =>
      before === undefined || asked(before) === asked(receipt) ? receipt : null;
    unanswered = ofBoth(unanswered);
    if (!receipt) return;
    byQuestion.set(receipt.question, ofBoth(byQuestion.get(receipt.question)));
    if (byQuestion.size > MOST_QUESTIONS) byQuestion.delete(byQuestion.keys().next().value!);
  }

  function loseReceipt(error: unknown): void {
    config.logger?.warn('memory.receipt.lost', { error: String(error) });
  }

  async function getContextToAnswer(
    relevanceQuery?: string,
    options?: ContextQueryOptions,
  ): Promise<MemoryContext> {
    const keep = options?.keep;
    // What the receipt says was asked is what was looked for, on every store.
    const query = relevanceQuery && storableText(relevanceQuery);
    if (keep !== undefined && (!query?.trim() || options?.inspectOnly)) {
      throw new ValidationError('`keep` needs a question, and no `inspectOnly`');
    }
    if (options?.inspectOnly) return getContextInternal(query, undefined, options);
    let cut: TemporalId | undefined;
    try {
      const head = await asyncAdapter.getTemporalWatermark('temporal', config.scope);
      cut = head?.last_event_id ?? '0';
    } catch (error) {
      loseReceipt(error);
    }
    const askedAt = nowSeconds();
    let found: SearchHits | undefined;
    const context = await getContextInternal(query, undefined, options, {
      now: askedAt,
      onSearched: (hits) => (found = hits),
    });
    let receipt: ContextReceipt | undefined;
    if (cut !== undefined) {
      try {
        const question =
          query && config.redactText ? config.redactText({ kind: 'turn', text: query }) : query;
        // Only who is looking bears on the context, not what else is known of them.
        const viewer = options?.viewer && { ...options.viewer, display_name: null, metadata: null };
        const { view, contract, invariants, includeCoordinationState, listAllExcluded } = options ?? {};
        receipt = storable({
          ...receiptOf(context, { cut, askedAt, question }, config.contextPolicy),
          sessionId: config.sessionId,
          options: options && {
            view,
            viewer,
            contract,
            invariants,
            includeCoordinationState,
            listAllExcluded,
            inspectOnly: options.inspectOnly,
          },
          found,
        });
      } catch (error) {
        loseReceipt(error);
      }
    }
    if (keep !== undefined) {
      if (!receipt) throw new ValidationError('Without its receipt an answer cannot be kept');
      await callbacks.keep(context, receipt, keep);
    }
    const lookAgain = await callbacks.lookAgain(options);
    giveOut(receipt ?? null);
    return { ...context, receipt, ...(lookAgain.length > 0 && { lookAgain }) };
  }

  /**
   * An answer is stored with the receipt it names, or else with that of the one context there was.
   * An exchange names it by its question. If it cannot be stored, the next answer was given the same.
   */
  async function storeAnswer(turns: NewTurn[], given?: ContextReceipt): Promise<Turn[]> {
    const question = turns.length > 1 ? storableText(turns[0].content) : null;
    const named = given ?? (question === null ? null : byQuestion.get(question)) ?? undefined;
    const taken = !named || (unanswered && isSame(unanswered, named)) ? unanswered : undefined;
    if (taken !== undefined) unanswered = undefined;
    const receipt = named ?? taken ?? null;
    if (taken === null) config.logger?.info('memory.receipt.ambiguous');
    if (question === null && !given) byQuestion.clear();
    for (const answered of [question, receipt?.question]) byQuestion.delete(answered ?? '');
    try {
      return await storeTurns(asyncAdapter, config.scope, turns, receipt, loseReceipt);
    } catch (error) {
      if (taken !== undefined) giveOut(taken);
      else if (receipt) byQuestion.set(receipt.question, receipt);
      throw error;
    }
  }

  /** For a time before the log held everything: today's rows, as far as their own dates reach back. */
  async function approximateState(
    asOf: number,
    options?: ContextQueryOptions,
  ): Promise<TemporalContextState> {
    const level = queryLevel(options) ?? 'scope';
    const isLocal = level === 'scope';
    const ended = { includeExpired: true, includeReleased: true };
    const [
      turns,
      workingMemory,
      knowledge,
      workItems,
      playbooks,
      associations,
      workClaims,
      handoffs,
    ] = await Promise.all([
      reads.getTurnsByTimeRange(config.scope, { end_at: asOf }),
      reads.getWorkingMemoryByTimeRange(config.scope, { end_at: asOf }),
      isLocal
        ? asyncAdapter.getActiveKnowledgeMemory(config.scope)
        : asyncAdapter.getActiveKnowledgeCrossScope(config.scope, level),
      getContextWorkItems(reads, config.scope, asOf, level),
      isLocal
        ? reads.getActivePlaybooks(config.scope)
        : reads.getActivePlaybooksCrossScope(config.scope, level),
      reads.listAssociations(config.scope),
      isLocal
        ? asyncAdapter.listWorkClaims(config.scope, ended)
        : asyncAdapter.listWorkClaimsCrossScope(config.scope, level, ended),
      isLocal
        ? reads.listHandoffs(config.scope)
        : reads.listHandoffsCrossScope(config.scope, level),
    ]);
    const wasThere = (item: { created_at: number }): boolean => item.created_at <= asOf;
    return stateInView(
      {
        turns,
        workingMemory,
        knowledge: knowledge.filter(wasThere),
        workItems,
        workClaims: workClaims
          .filter((claim) => claim.claimed_at <= asOf)
          .map((claim) => normalizeWorkClaimAt(claim, asOf)),
        handoffs: handoffs.filter(wasThere).map((handoff) => normalizeHandoffAt(handoff, asOf)),
        associations: associations.filter(wasThere),
        playbooks: playbooks.filter(wasThere),
      },
      options,
    );
  }

  function linksInView(
    associations: Association[],
    options: TimedContextQueryOptions | undefined,
    state: Pick<TemporalContextState, 'knowledge' | 'workItems' | 'workingMemory' | 'playbooks'>,
  ): Association[] {
    const { view } = queryOptions(options);
    const links = view ? visibleOnly(associations, config.scope, view) : associations;
    const idsOf = (items: { id: number }[]) => new Set(items.map(({ id }) => id));
    const visible = {
      knowledge: idsOf(state.knowledge),
      work_item: idsOf(state.workItems),
      working_memory: idsOf(state.workingMemory),
      playbook: idsOf(state.playbooks),
    };
    return links.filter(
      (association) =>
        visible[association.source_kind]?.has(association.source_id) &&
        visible[association.target_kind]?.has(association.target_id),
    );
  }

  function stateInView(
    state: TemporalContextState,
    options?: TimedContextQueryOptions,
  ): TemporalContextState {
    const { view: requested, contract } = queryOptions(options);
    const view = requested ?? contract?.view;
    type Dated = { created_at: number; id: number };
    const updated = <T extends Dated & { updated_at: number }>(a: T, b: T) =>
      a.updated_at - b.updated_at || created(a, b);
    const session = <T extends Turn | WorkingMemory>(rows: T[]) =>
      rows.filter((row) => row.session_id === config.sessionId).sort(created);
    const visible = <T extends Visible>(rows: T[]) =>
      view ? visibleOnly(rows, config.scope, view) : rows.slice();
    const knowledge = factsInView(state.knowledge, options).sort(created);
    const workingMemory = session(state.workingMemory);
    const workItems = visible(state.workItems).sort(updated);
    const playbooks = visible(state.playbooks).sort(updated);
    const associations = linksInView(
      state.associations.slice().sort(created),
      options,
      { knowledge, workItems, workingMemory, playbooks },
    );
    return {
      turns: session(state.turns),
      workingMemory,
      knowledge,
      workItems,
      workClaims: visible(state.workClaims).sort(
        (a, b) => a.claimed_at - b.claimed_at || a.id - b.id,
      ),
      handoffs: visible(state.handoffs).sort(created),
      associations,
      playbooks,
    };
  }

  async function resolveChangeStreamCursorInternal(cursor?: TemporalIdInput): Promise<TemporalId> {
    if (cursor != null) return normalizeTemporalId(cursor);
    return (
      (await asyncAdapter.getTemporalWatermark('temporal', config.scope))?.last_event_id ?? '0'
    );
  }

  function isKnowledgeChangeEvent(event: MemoryEventRecord): boolean {
    return event.entity_kind === 'knowledge_memory' && event.event_type !== 'knowledge.touched';
  }

  function changeSnapshot(knowledge: KnowledgeMemory): KnowledgeMemory {
    return {
      ...knowledge,
      ...normalizeScope(knowledge),
      source_collaboration_id: knowledge.source_collaboration_id,
    };
  }

  async function materializeKnowledgeChanges(
    events: MemoryEventRecord[],
  ): Promise<KnowledgeChangeRecord[]> {
    const changes: KnowledgeChangeRecord[] = [];
    for (const event of events) {
      if (!isKnowledgeChangeEvent(event)) continue;
      const { after } = event.payload;
      const isRow = typeof after === 'object' && after !== null && !Array.isArray(after);
      const knowledge = isRow
        ? (after as KnowledgeMemory)
        : await asyncAdapter.getKnowledgeMemoryById(Number(event.entity_id));
      if (!knowledge) continue;
      changes.push({
        event_id: event.event_id,
        event_type: event.event_type,
        created_at: event.created_at,
        knowledge: changeSnapshot(knowledge),
      });
    }
    return changes;
  }

  async function listKnowledgeChangesInternal(options?: {
    cursor?: TemporalIdInput;
    since?: Date;
    scopeLevel?: ScopeLevel;
    limit?: number;
  }): Promise<KnowledgeChangeResult> {
    const scopeLevel = options?.scopeLevel ?? config.crossScopeLevel ?? 'scope';
    const since = options?.since ? Math.floor(options.since.valueOf() / 1000) : undefined;
    if (options?.cursor == null && since == null) {
      return {
        changes: [],
        nextCursor: await resolveChangeStreamCursorInternal(),
      };
    }

    const entityKind = 'knowledge_memory';
    const list = (query: MemoryEventQuery): Promise<TimelineResult> =>
      scopeLevel === 'scope'
        ? asyncAdapter.listMemoryEvents(config.scope, query)
        : asyncAdapter.listMemoryEventsCrossScope(config.scope, scopeLevel, query);
    // From the first change recorded in that second on, whatever dates the callers gave.
    const before = since == null ? null : await resolvePast(asyncAdapter, config.scope, since - 1);
    const isNew = (event: MemoryEventRecord): boolean =>
      before === null || !isCounted(event, before);
    const cursor = options?.cursor != null ? normalizeTemporalId(options.cursor) : before!.eventId;
    // Without a limit, all since a time and a page behind a cursor.
    const limit = options?.limit ?? (options?.cursor == null ? undefined : 100);
    const events: MemoryEventRecord[] = [];
    let nextCursor = cursor;
    for await (const event of eachEvent(list, { cursor, entityKind, limit })) {
      nextCursor = event.event_id;
      if (isNew(event) && events.push(event) === limit) break;
    }
    return { changes: await materializeKnowledgeChanges(events), nextCursor };
  }

  /**
   * What was there after an event of the log, and how contexts are made of that state or of an
   * altered copy. The question of a receipt is answered as it was then. Nobody is told of them
   * unless there is somebody to tell.
   */
  async function openPast(
    cut: LogCut,
    asOf: number,
    options?: ContextQueryOptions,
    told: Pick<MemoryManagerConfig, 'logger' | 'onEvent'> = {},
    receipt?: ContextReceipt,
  ) {
    const { sessionId = config.sessionId, found } = receipt ?? {};
    await ensureGovernanceLoaded();
    const query: TimedContextQueryOptions = { ...options, rules: await rulesAt(cut) };
    const resolved = queryOptions(query);
    const held = await stateAt(asyncAdapter, config.scope, cut, asOf, {
      // A context that was made of live memory shows the work items of every session.
      sessionId: found ? undefined : sessionId,
      level: queryLevel(query),
    });
    const point = { cut, at: asOf };
    const state = await withBeliefs(held, asyncAdapter, normalizeScope(config.scope), point);
    // Made of the past state only, so no live semantic data can leak into it.
    const contextOf = async (then: PastState, relevanceQuery?: string): Promise<MemoryContext> => {
      const isAsked = found && (relevanceQuery ?? '') === receipt?.question;
      const inferredRelevanceQuery = then.turns
        .filter((turn) => turn.session_id === sessionId)
        .slice(-4)
        .map((turn) => turn.content)
        .join('\n')
        .trim();
      const store = storeOfPast(then, asOf, isAsked ? ranksThen(state, found) : undefined);
      const { voiceOf } = config;
      const shown = then.isRuled ? readable(store, { voiceOf, isLive: false }) : store;
      return buildMemoryContext(shown, config.scope, {
        sessionId,
        relevanceQuery:
          relevanceQuery ?? (isAsked ? undefined : inferredRelevanceQuery || undefined),
        similar: isAsked ? found.similar : undefined,
        ...resolved,
        crossScopeLevel: resolved.contract?.crossScopeLevel ?? config.crossScopeLevel,
        // An inferred query is no question that recall could answer.
        policy: relevanceQuery
          ? config.contextPolicy
          : { ...config.contextPolicy, recallTokenBudget: 0 },
        voiceOf: config.voiceOf,
        tokenEstimator,
        now: asOf,
        listAllExcluded: options?.listAllExcluded,
        ...told,
      });
    };
    return { state, contextOf, query };
  }

  /** The context at a time or, if the log is known to hold it, after a given event. Writes nothing. */
  async function buildReplayedContext(
    asOf: number,
    relevanceQuery?: string,
    options?: ContextQueryOptions,
    throughEventId?: TemporalId,
  ): Promise<ReplayedContextResult> {
    const { isLogged, eventId, undated, ...past } = await resolvePast(
      asyncAdapter,
      config.scope,
      asOf,
    );
    if (!isLogged && throughEventId === undefined) {
      await ensureGovernanceLoaded();
      // Semantic retrieval may consult the live embedding index here, because that index has no
      // temporal dimension.
      return {
        ...past,
        context: await getContextInternal(relevanceQuery, asOf, options),
        state: await approximateState(asOf, options),
        watermarkEventId: null,
      };
    }

    const cut = throughEventId === undefined ? { eventId, undated } : { eventId: throughEventId };
    const told = { logger: config.logger, onEvent };
    const { state, contextOf, query } = await openPast(cut, asOf, options, told);
    return {
      ...past,
      context: await contextOf(state, relevanceQuery),
      state: stateInView(state, query),
      watermarkEventId: await lastEventAt(asyncAdapter, config.scope, cut),
    };
  }

  function buildSessionBootstrapPayload(
    context: MemoryContext,
    profile: Profile,
  ): SessionBootstrap {
    return {
      currentObjective: context.currentObjective,
      sessionState: context.sessionState,
      workingMemory: context.workingMemory,
      relevantKnowledge: context.relevantKnowledge,
      recentSummaries: context.recentSummaries,
      activeObjectives: context.activeObjectives,
      unresolvedWork: context.unresolvedWork,
      coordinationState: context.coordinationState,
      invariants: context.invariants,
      warnings: context.warnings,
      degradedContext: context.degradedContext,
      profile,
    };
  }

  async function executeCompaction(
    turns: Turn[],
    trigger: 'soft' | 'hard' | 'manual' | 'session_gap',
    retainedTurnCount: number,
    score: number,
  ): Promise<CompactionResult | null | 'taken'> {
    await persistMonitorState('compacting', score, turns);

    const result = await withFailurePolicy(
      'summarizer',
      () =>
        compactTurns(
          asyncAdapter,
          config.scope,
          config.sessionId,
          turns,
          config.summarizer,
          trigger,
          retainedTurnCount,
          { logger: config.logger, onEvent, voiceOf: config.voiceOf },
        ).catch((error: unknown) => {
          // The summarizer did its work, so this is no failure of it.
          if (error instanceof TurnsTaken) return 'taken' as const;
          throw error;
        }),
      () => null,
    );
    if (result === 'taken') {
      await persistMonitorState('idle', score, turns);
      return result;
    }

    if (!result) {
      await persistMonitorState('idle', score, turns);
      emitDegradation('summarizer', {
        stage: 'compaction',
        strategy: config.failurePolicy?.summarizer ?? 'throw',
      });
      return null;
    }

    const remainingTurns = await reads.getActiveTurns(config.scope, config.sessionId);
    await persistMonitorState('idle', score, remainingTurns, nowSeconds());
    deferredSoftCompaction = false;

    if (autoExtract) {
      const { id } = result.workingMemory;
      await withFailurePolicy(
        'extractor',
        () => learnFromSummary(id),
        () => undefined,
      );
      await learnFromWaiting(WAITING_PER_COMPACTION, id);
    }

    return result;
  }

  async function learnFromSummary(workingMemoryId: number, retry = false): Promise<void> {
    if (!config.extractor) return;
    const learned = await extractKnowledge(
      asyncAdapter,
      workingMemoryId,
      config.scope,
      config.extractor,
      {
        logger: config.logger,
        onEvent,
        policy: config.extractionPolicy,
        retry,
        aliasMap: config.aliasMap,
        voiceOf: config.voiceOf,
      },
    );
    await maybeEmbedKnowledge(learned);
    for (const knowledge of learned) emitKnowledgeChange('promoted', knowledge);
  }

  /** How often reading each summary has failed since the last maintenance. */
  const failedReads = new Map<number, number>();

  /** Reads a few older summaries that no extractor got through, or that an upgrade left. */
  async function learnFromWaiting(limit: number, except?: number): Promise<void> {
    const waiting = await asyncAdapter.listUnextractedWorkingMemory?.(
      config.scope,
      limit + failedReads.size + 1,
    );
    const next = (waiting ?? []).filter(
      ({ id }) => id !== except && (failedReads.get(id) ?? 0) < READS_BEFORE_GIVING_UP,
    );
    for (const { id } of next.slice(0, limit)) {
      try {
        await circuitBreakers.extractor.execute(() => learnFromSummary(id, true));
      } catch (error) {
        failedReads.set(id, (failedReads.get(id) ?? 0) + 1);
        emitDegradation('extractor', { stage: 'waiting_summary', error: String(error) });
      }
    }
  }

  /** Compacts the active turns if that is due, or if asked for and there is anything to gain. */
  async function compactOnce(isAsked: boolean): Promise<CompactionResult | null | 'taken'> {
    const turns = await reads.getActiveTurns(config.scope, config.sessionId);
    if (isAsked && turns.length === 0) return null;
    const latestWorkingMemory = await reads.getLatestWorkingMemory(config.scope, config.sessionId);
    const report = assessContext(
      {
        scope: config.scope,
        session_id: config.sessionId,
        active_turns: turns,
        latest_working_memory: latestWorkingMemory,
      },
      config.monitorPolicy,
    );
    const score = report.score_breakdown.total;
    const {
      action,
      defer_to_idle: canWait,
      post_compaction_target_turns: target,
    } = report.recommendation;
    const atMost = (retained: number): number => Math.min(retained, turns.length - 1);

    const isAfterGap = report.topic_drift_signals.some(
      (signal) => signal.type === 'long_intra_session_gap' && signal.detected,
    );
    if (!isAsked && isAfterGap && turns.length > 1) {
      const { softRetainTurns } = { ...DEFAULT_MONITOR_POLICY, ...config.monitorPolicy };
      return executeCompaction(turns, 'session_gap', Math.max(1, atMost(softRetainTurns)), score);
    }
    if (action === 'none') {
      if (isAsked) return null;
      await persistMonitorState('idle', score, turns);
      deferredSoftCompaction = false;
      return null;
    }
    if (!isAsked && action === 'soft' && canWait) {
      await persistMonitorState('soft_triggered', score, turns);
      deferredSoftCompaction = true;
      return null;
    }
    return executeCompaction(
      turns,
      isAsked ? 'manual' : action,
      Math.max(0, atMost(target)),
      score,
    );
  }

  /**
   * Where another process has compacted some of the turns meanwhile, what is left is looked at
   * anew. If that happens every time, the turns stay active and the next one brings it up again.
   */
  async function runCompaction(isAsked = false): Promise<CompactionResult | null> {
    if (isAsked && deferredSoftCompaction) {
      config.logger?.info('memory.compaction.flushing_deferred');
    }
    for (let tries = 3; tries > 0; tries -= 1) {
      const result = await compactOnce(isAsked);
      if (result !== 'taken') return result;
    }
    return null;
  }

  function managedTurn(role: TurnRole, content: string, actor: string): NewTurn {
    const redactedContent = config.redactText
      ? config.redactText({ kind: 'turn', text: content })
      : content;
    return {
      ...config.scope,
      session_id: config.sessionId,
      actor,
      role,
      content: redactedContent,
      token_estimate: tokenEstimator(redactedContent),
    };
  }

  async function insertManagedTurn(
    role: TurnRole,
    content: string,
    actor: string,
    receipt?: ContextReceipt,
  ): Promise<Turn> {
    const input = managedTurn(role, content, actor);
    const [turn] =
      role === 'assistant'
        ? await storeAnswer([input], receipt)
        : [await asyncAdapter.insertTurn(input)];
    emitManagerEvent({
      action: 'process_turn',
      role,
      turnId: turn.id,
    });

    return turn;
  }

  // ---- Capability wiring (Phase 6.2) ----
  // The shared internal services the manager built above are bundled into an
  // explicit context object. Each capability namespace factory destructures the
  // members it needs; capabilities never reach back into this closure directly.
  const internals: CapabilityContext = {
    asyncAdapter,
    config,
    onEvent,
    tokenEstimator,
    circuitBreakers,
    activeEmbeddingModel,
    emitKnowledgeChange,
    emitDegradation,
    maybeEmbedKnowledge,
    getContextInternal,
    buildReplayedContext,
    openPast: (cut, asOf, receipt) => openPast(cut, asOf, receipt?.options, {}, receipt),
    collectKnowledgeForProfile,
    buildSessionBootstrapPayload,
    resolveChangeStreamCursorInternal,
    listKnowledgeChangesInternal,
  };

  const coordination = createCoordinationCapability(internals);
  const temporal = createTemporalCapability(internals);
  const playbooks = createPlaybooksCapability(internals);
  const graph = createGraphCapability(internals);
  const belief = createBeliefCapability(internals);
  const callbacks = createCallbacksCapability(internals);
  const curationModule = createCurationCapability(internals);
  const curationNamespace = curationModule.namespace;
  const { recordMaintenance } = curationModule;
  const { getLastRulingId: _internal, ...flatTemporal } = flat(temporal);

  return {
    // ---- Namespaces (Phase 6.2) ----
    coordination,
    governance: governanceNamespace,
    temporal,
    playbooks,
    curation: curationNamespace,
    graph,
    belief,
    callbacks: callbacks.namespace,

    // ---- Top-level daily drivers (NOT deprecated) ----
    async processTurn(role, content, actor = role === 'assistant' ? 'assistant' : 'user', receipt) {
      const turn = await insertManagedTurn(role, content, actor, receipt);

      if (autoCompact) await runCompaction();

      return turn;
    },

    async processExchange(userContent, assistantContent, actors, receipt) {
      const user = managedTurn('user', userContent, actors?.user ?? 'user');
      // A model that only calls a tool says nothing, and its result is not lost for that.
      const answer = assistantContent.trim() ? assistantContent : '(no text)';
      const assistant = managedTurn('assistant', answer, actors?.assistant ?? 'assistant');
      const [userTurn, assistantTurn] = await storeAnswer([user, assistant], receipt);
      emitManagerEvent({
        action: 'process_turn',
        role: 'user',
        turnId: userTurn.id,
      });
      emitManagerEvent({
        action: 'process_turn',
        role: 'assistant',
        turnId: assistantTurn.id,
      });
      const compactionResult = autoCompact ? await runCompaction() : null;
      return {
        userTurn,
        assistantTurn,
        compactionResult,
      };
    },

    async getContext(relevanceQuery, options) {
      return getContextToAnswer(relevanceQuery, options);
    },

    async recordDecision({ receipt, outcome }) {
      assertEnum(outcome, ['good', 'bad'], 'outcome');
      if (unanswered && isSame(unanswered, receipt)) unanswered = undefined;
      return runBeliefs(asyncAdapter, () => decide(config.scope, receipt, outcome), config.scope);
    },

    async getSessionBootstrap(relevanceQuery, options) {
      const context = await getContextInternal(relevanceQuery, undefined, options);
      const profile = buildProfileFromKnowledge(await collectKnowledgeForProfile(options));
      return buildSessionBootstrapPayload(context, profile);
    },

    async getRuntimeDiagnostics() {
      return {
        circuitBreakers: {
          summarizer: circuitBreakers.summarizer.getSnapshot(),
          extractor: circuitBreakers.extractor.getSnapshot(),
          embeddings: circuitBreakers.embeddings.getSnapshot(),
        },
      };
    },

    async recall(timeRange) {
      return {
        turns: await reads.getTurnsByTimeRange(config.scope, timeRange),
        workingMemory: await reads.getWorkingMemoryByTimeRange(config.scope, timeRange),
        knowledge: await asyncAdapter.getKnowledgeByTimeRange(config.scope, timeRange),
        workItems: await reads.getWorkItemsByTimeRange(config.scope, timeRange),
      };
    },

    async search(query, options) {
      const results = {
        turns: await reads.searchTurns(config.scope, query, options),
        knowledge: await getHybridKnowledgeResults(
          query,
          options,
          config.crossScopeLevel ?? 'scope',
        ),
      };
      emitManagerEvent({
        action: 'search',
        query,
        turnResultCount: results.turns.length,
        knowledgeResultCount: results.knowledge.length,
      });
      return results;
    },

    async searchCrossScope(query, level, options) {
      return {
        knowledge: await getHybridKnowledgeResults(query, options, level),
      };
    },

    forceCompact: () => runCompaction(true),

    async learnFact(fact, factType, confidence = 'high', rationale, options) {
      assertNonEmpty(fact, 'fact');
      const { id: origin, voice } = options?.principal ?? CALLER;
      const text = config.redactText ? config.redactText({ kind: 'fact', text: fact }) : fact;
      const read = normalizeExtractedFact({ fact: text, factType, confidence });
      const claim = rowFor(config.scope, read, {
        fact: text,
        source: 'manual',
        visibility_class: options?.visibilityClass ?? 'private',
        rationale: rationale ?? null,
        verification_notes: voice === 'operator' || voice === 'person' ? null : KEPT,
      });
      const occasion = config.sessionId;
      const statement = {
        ...{ ref: null, origin, voice, occasion },
        ...{ stance: 'asserted' as const, saidAt: null },
      };
      const [{ row: knowledge, outcome, left = [] }] = await learnStated(asyncAdapter, config.scope, [
        { read, claim, statement },
      ]);
      if (outcome === 'learned' || outcome === 'supported') {
        await maybeEmbedKnowledge([knowledge], outcome === 'supported');
      }
      if (left.length) await maybeEmbedKnowledge(left);
      emitManagerEvent({
        action: 'learn_fact',
        knowledgeMemoryId: knowledge.id,
        factType,
      });
      if (outcome !== 'withheld') emitKnowledgeChange('learned', knowledge);
      for (const fact of left) emitKnowledgeChange('learned', fact);
      return knowledge;
    },

    async reflect(options) {
      if (!config.structuredClient) {
        throw new ProviderUnavailableError(
          'reflect requires a structuredClient in MemoryManagerConfig',
        );
      }
      return reflect(
        {
          adapter: asyncAdapter,
          scope: config.scope,
          client: config.structuredClient,
          telemetry: { logger: config.logger, onEvent },
        },
        options,
      );
    },

    async getProfile(options) {
      return getProfile(asyncAdapter, config.scope, options);
    },

    async runMaintenance(policy) {
      const effectivePolicyInput = {
        ...(config.maintenancePolicy ?? {}),
        ...(policy ?? {}),
        classRetentionOverrides: {
          ...(config.maintenancePolicy?.classRetentionOverrides ?? {}),
          ...(policy?.classRetentionOverrides ?? {}),
        },
      };
      const effectivePolicy = resolveMaintenancePolicy(effectivePolicyInput);
      await finishTakeover(asyncAdapter, config.scope);
      if (autoExtract) {
        failedReads.clear();
        await learnFromWaiting(WAITING_PER_MAINTENANCE);
      }
      const report = await runMaintenance(asyncAdapter, config.scope, effectivePolicy);
      Object.assign(report, await curationNamespace.runReverification());
      // What was heard may have moved the facts that share a slot with it.
      await createUpkeep(asyncAdapter, config.scope).date(cadenceOf(effectivePolicy), nowSeconds());
      for (const retiredId of report.retiredKnowledgeIds) {
        const retired = await asyncAdapter.getKnowledgeMemoryById(retiredId);
        if (retired) emitKnowledgeChange('retired', retired);
      }
      emitManagerEvent({
        action: 'run_maintenance',
        expiredWorkingMemoryCount: report.expiredWorkingMemoryIds.length,
        retiredKnowledgeCount: report.retiredKnowledgeIds.length,
        deletedWorkItemCount: report.deletedWorkItemIds.length,
        deletedAssociationCount: report.deletedAssociationIds.length,
        reverifiedKnowledgeCount: report.reverifiedKnowledgeIds.length,
        demotedKnowledgeCount: report.demotedKnowledgeIds.length,
        expiredWorkClaimCount: report.expiredWorkClaimIds.length,
        expiredHandoffCount: report.expiredHandoffIds.length,
      });
      recordMaintenance(report, nowSeconds());
      return report;
    },

    async close() {
      if (config.closeAdapter !== false) {
        await asyncAdapter.close();
      }
    },

    // Legacy methods and trackWorkItem.
    ...flat(governanceNamespace),
    ...flatTemporal,
    ...flat(coordination),
    ...flat(playbooks),
    ...flat(graph),
    ...flat(curationNamespace),
  };
}
