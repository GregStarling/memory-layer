import type { ContextReceipt } from '../contracts/belief.js';
import type { Callback } from '../contracts/callbacks.js';
import type {
  AppliedContextContract,
  ContextInvariant,
  ContextWarning,
  DegradedContext,
} from '../contracts/context-contract.js';
import type { CoordinationState } from '../contracts/coordination.js';
import type { MemoryScope, NormalizedMemoryScope, ScopeLevel } from '../contracts/identity.js';
import type { ContextMode } from '../contracts/policy.js';
import type { SessionState } from '../contracts/session-state.js';
import type {
  KnowledgeMemory,
  Playbook,
  Turn,
  WorkingMemory,
  WorkItem,
} from '../contracts/types.js';
import type { ContextRecall } from './recall.js';

export interface KnowledgeSelectionReason {
  knowledgeMemoryId: number;
  bucket: 'trusted_core' | 'task_relevant' | 'provisional' | 'disputed';
  lexicalScore: number;
  semanticScore: number;
  recencyScore: number;
  importanceScore: number;
  trustScore: number;
  classImportanceScore: number;
  diversityPenalty: number;
  finalScore: number;
  explanation: string;
}

export interface ExcludedKnowledgeReason {
  knowledgeMemoryId: number;
  /** `off_question`: selected, but left out of the prompt (`recall.leftOutKnowledgeIds`). */
  reason: 'not_selected' | 'token_budget' | 'off_question';
  detail: string;
}

export interface AssociationExpansionTrace {
  seedKnowledgeIds: number[];
  candidateKnowledgeIds: number[];
  includedKnowledgeIds: number[];
  truncatedKnowledgeIds: number[];
  maxSeedKnowledgeItems: number;
  maxAssociatedKnowledgeItems: number;
}

export interface TokenTrimTrace {
  initialTokenEstimate: number;
  finalTokenEstimate: number;
  droppedInvariantIds: string[];
  droppedTurnIds: number[];
  droppedSummaryIds: number[];
  droppedPlaybookIds: number[];
  droppedAssociatedKnowledgeIds: number[];
  droppedKnowledgeIds: number[];
  /** @experimental */
  droppedWorkItemIds?: number[];
  /** Turns whose words `recall` found and the prompt has no room for. @experimental */
  droppedStatementTurnIds?: number[];
}

export interface ContextScopeTrace {
  normalizedScope: MemoryScope;
  scopeSource: 'local' | 'cross_scope';
  scopeLevel: ScopeLevel;
  asOf: number | null;
}

export interface ContextDebugTrace {
  scope: ContextScopeTrace;
  selectedKnowledge: KnowledgeSelectionReason[];
  /** The best of the facts that were scored and not chosen, or on request every one left out. */
  excludedKnowledge: ExcludedKnowledgeReason[];
  /** How many were scored and not chosen. The others could not be chosen, and were not read. @experimental */
  excludedTotal?: number;
  associationExpansion: AssociationExpansionTrace;
  tokenTrimming: TokenTrimTrace;
}

/** By the id of a fact, the other scopes that hold the same. @experimental */
export type KnowledgeCopies = Record<number, NormalizedMemoryScope[]>;

export interface MemoryContext {
  mode: ContextMode;
  activeTurns: Turn[];
  workingMemory: WorkingMemory | null;
  trustedCoreMemory: KnowledgeMemory[];
  taskRelevantKnowledge: KnowledgeMemory[];
  provisionalKnowledge: KnowledgeMemory[];
  disputedKnowledge: KnowledgeMemory[];
  relevantKnowledge: KnowledgeMemory[];
  durableKnowledge: KnowledgeMemory[];
  recentSummaries: WorkingMemory[];
  currentObjective: string | null;
  sessionState: SessionState;
  activeObjectives: WorkItem[];
  activeState: string[];
  unresolvedWork: string[];
  coordinationState: CoordinationState | null;
  relevantPlaybooks?: Playbook[];
  associatedKnowledge: KnowledgeMemory[];
  /** Where else facts of a wide context are held. Each is shown once. @experimental */
  copies?: KnowledgeCopies;
  /** What was said that bears on the question. Absent without a question. @experimental */
  recall?: ContextRecall;
  /**
   * What it was built from. The next assistant turn is stored with it. There is none on a branch
   * that was changed.
   * @experimental
   */
  receipt?: ContextReceipt;
  /** Kept answers that are different now. There only if there are any. @experimental */
  lookAgain?: Callback[];
  invariants?: ContextInvariant[];
  appliedContract?: AppliedContextContract | null;
  warnings?: ContextWarning[];
  degradedContext?: DegradedContext;
  knowledgeSelectionReasons: KnowledgeSelectionReason[];
  debugTrace: ContextDebugTrace;
  tokenEstimate: number;
}
