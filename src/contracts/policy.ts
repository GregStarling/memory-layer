import type { KnowledgeClass } from './types.js';

export type ConflictStrategy = 'supersede' | 'keep_both' | 'skip';
export type ContextMode = 'chat' | 'coding' | 'autonomous_agent' | 'review';

export interface MonitorPatterns {
  subjectChange: RegExp[];
  taskReset: RegExp[];
  acknowledgment: RegExp[];
  close: RegExp[];
}

export interface MaintenancePolicy {
  workingMemoryTtlSeconds?: number;
  completedWorkItemTtlSeconds?: number;
  knowledgeStaleAfterSeconds?: number;
  minKnowledgeAccessCount?: number;
  /**
   * With more facts than this, disputed ones, guesses and provisional ones go. A conclusion from what
   * is trusted or was stored on purpose neither counts nor goes.
   */
  maxActiveKnowledgeItems?: number;
  consolidateKnowledge?: boolean;
  trustedCoreRetentionDays?: number;
  provisionalRetentionDays?: number;
  disputedRetentionDays?: number;
  reverificationCadenceDays?: number;
  classRetentionOverrides?: Partial<
    Record<
      | 'identity'
      | 'preference'
      | 'constraint'
      | 'procedure'
      | 'strategy'
      | 'anti_pattern'
      | 'project_fact'
      | 'episodic_fact',
      number
    >
  >;
  /** @deprecated Has no effect: a fact is not worth less because time has passed. */
  requireReconfirmationForProjectFacts?: boolean;
  /** @deprecated Has no effect: evidence is kept. */
  preserveEvidenceForTrustedKnowledge?: boolean;
}

export interface MonitorPolicy {
  softTurnThreshold?: number;
  hardTurnThreshold?: number;
  softTokenThreshold?: number;
  hardTokenThreshold?: number;
  softRetainTurns?: number;
  hardRetainTurns?: number;
  softScoreThreshold?: number;
  hardScoreThreshold?: number;
  floorTurns?: number;
  floorTokens?: number;
  recentWindow?: number;
  toolLookBack?: number;
  heavySingleTokenSoft?: number;
  heavySingleTokenHard?: number;
  heavyCumulativeTokens?: number;
  intraSessionGapSeconds?: number;
  customPatterns?: Partial<MonitorPatterns>;
}

export interface ExtractionPolicy {
  autoExtractAfterCompaction?: boolean;
  maxFactsPerExtraction?: number;
  /** @deprecated Has no effect: a fact is stored once. */
  deduplicateFacts?: boolean;
  touchDuplicates?: boolean;
  minConfidenceForPromotion?: 'high' | 'medium';
  conflictStrategy?: ConflictStrategy;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  requireGroundingForTrusted?: boolean;
  /** With 1 or less, a fact of the caller's own extractor needs no evidence. No other value matters. */
  minimumEvidenceCountForTrusted?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  assistantClaimPenalty?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  toolEvidenceBoost?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  explicitStatementBoost?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  contradictionDisputeThreshold?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  trustPromotionThreshold?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  trustProvisionalThreshold?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  humanFeedbackBoost?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  executionSuccessBoost?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  executionFailurePenalty?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  noGroundingPenalty?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  contradictionTrustPenalty?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  reverificationExplicitnessBoost?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  reverificationContradictionPenalty?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  contradictionSeverityMediumThreshold?: number;
  /** @deprecated Has no effect: how a fact stands follows from who said it. */
  contradictionSeverityHighThreshold?: number;
}

/**
 * Explicit "no token budget" sentinel. Callers opt into unbounded context by
 * setting `tokenBudget: UNLIMITED_TOKEN_BUDGET` (equivalently `Number.MAX_SAFE_INTEGER`).
 * This value is the *explicit* unlimited representation only — it is never the
 * silent product default. The workload presets (see src/composition/presets.ts) each
 * carry a real finite default budget, so getContext() trims by default and only
 * runs unbounded when a caller asks for it.
 */
export const UNLIMITED_TOKEN_BUDGET = Number.MAX_SAFE_INTEGER;

export interface ContextPolicy {
  mode?: ContextMode;
  maxKnowledgeItems?: number;
  maxRecentSummaries?: number;
  tokenBudget?: number;
  lexicalWeight?: number;
  semanticWeight?: number;
  recencyWeight?: number;
  importanceWeight?: number;
  trustWeight?: number;
  durabilityWeight?: number;
  evidenceWeight?: number;
  contradictionPenalty?: number;
  provisionalPenalty?: number;
  objectiveLinkWeight?: number;
  scopeRelationWeight?: number;
  collaborationScopeScore?: number;
  systemScopeScore?: number;
  tenantScopeScore?: number;
  localTrustedBonus?: number;
  localTrustedThreshold?: number;
  lineageWeight?: number;
  unrelatedLineagePenalty?: number;
  minimumLineageScore?: number;
  evidenceSaturationCount?: number;
  classImportanceOverrides?: Partial<Record<KnowledgeClass, number>>;
  semanticMinSimilarity?: number;
  trustedCoreLimit?: number;
  taskRelevantLimit?: number;
  diversityPenalty?: number;
  maxPerFactType?: number;
  /** @deprecated Has no effect: reading changes nothing, and what an answer was given counts as used. */
  touchSelectedKnowledge?: boolean;
  /**
   * Room for what was said, word for word, that bears on the question. At most a
   * quarter of `tokenBudget` is used. 0 turns recall off. Default 800.
   * @experimental
   */
  recallTokenBudget?: number;
}

export const DEFAULT_MONITOR_POLICY: Required<Omit<MonitorPolicy, 'customPatterns'>> & {
  customPatterns: Required<MonitorPatterns>;
} = {
  softTurnThreshold: 15,
  hardTurnThreshold: 30,
  softTokenThreshold: 3000,
  hardTokenThreshold: 6000,
  softRetainTurns: 12,
  hardRetainTurns: 8,
  softScoreThreshold: 4,
  hardScoreThreshold: 6,
  floorTurns: 15,
  floorTokens: 3000,
  recentWindow: 10,
  toolLookBack: 5,
  heavySingleTokenSoft: 600,
  heavySingleTokenHard: 1200,
  heavyCumulativeTokens: 2400,
  intraSessionGapSeconds: 1800,
  customPatterns: {
    subjectChange: [],
    taskReset: [],
    acknowledgment: [],
    close: [],
  },
};

export const DEFAULT_EXTRACTION_POLICY: Required<ExtractionPolicy> = {
  autoExtractAfterCompaction: true,
  maxFactsPerExtraction: 10,
  deduplicateFacts: true,
  touchDuplicates: true,
  minConfidenceForPromotion: 'medium',
  conflictStrategy: 'supersede',
  requireGroundingForTrusted: true,
  minimumEvidenceCountForTrusted: 2,
  assistantClaimPenalty: 0.15,
  toolEvidenceBoost: 0.2,
  explicitStatementBoost: 0.1,
  contradictionDisputeThreshold: 0.35,
  trustPromotionThreshold: 0.7,
  trustProvisionalThreshold: 0.45,
  humanFeedbackBoost: 0.2,
  executionSuccessBoost: 0.15,
  executionFailurePenalty: 0.2,
  noGroundingPenalty: 0.35,
  contradictionTrustPenalty: 0.5,
  reverificationExplicitnessBoost: 0.1,
  reverificationContradictionPenalty: 0.25,
  contradictionSeverityMediumThreshold: 0.35,
  contradictionSeverityHighThreshold: 0.75,
};

export const DEFAULT_CONTEXT_POLICY: Required<ContextPolicy> = {
  maxKnowledgeItems: 20,
  maxRecentSummaries: 3,
  mode: 'chat',
  // Base-policy fallback for the low-level buildMemoryContext primitive used
  // without a preset. Real product entry points (createMemory/getContext) always
  // apply a workload preset whose contextPolicy supplies a finite budget, so this
  // MAX_SAFE_INTEGER only surfaces as the explicit-unlimited opt-in value — never
  // as a silent default on the managed getContext() path.
  tokenBudget: UNLIMITED_TOKEN_BUDGET,
  lexicalWeight: 1,
  semanticWeight: 1.2,
  recencyWeight: 1,
  importanceWeight: 0.25,
  trustWeight: 1.3,
  durabilityWeight: 0.8,
  evidenceWeight: 0.5,
  contradictionPenalty: 1.5,
  provisionalPenalty: 0.75,
  objectiveLinkWeight: 0.4,
  scopeRelationWeight: 0.25,
  collaborationScopeScore: 0.65,
  systemScopeScore: 0.3,
  tenantScopeScore: 0.1,
  localTrustedBonus: 0.35,
  localTrustedThreshold: 0.7,
  lineageWeight: 0.3,
  unrelatedLineagePenalty: 0.35,
  minimumLineageScore: 0.5,
  evidenceSaturationCount: 3,
  classImportanceOverrides: {},
  semanticMinSimilarity: 0.1,
  trustedCoreLimit: 8,
  taskRelevantLimit: 12,
  diversityPenalty: 0.2,
  maxPerFactType: 8,
  touchSelectedKnowledge: true,
  recallTokenBudget: 800,
};

export const DEFAULT_MAINTENANCE_POLICY: Required<MaintenancePolicy> = {
  workingMemoryTtlSeconds: 30 * 24 * 60 * 60,
  completedWorkItemTtlSeconds: 14 * 24 * 60 * 60,
  knowledgeStaleAfterSeconds: 60 * 24 * 60 * 60,
  minKnowledgeAccessCount: 1,
  maxActiveKnowledgeItems: 500,
  consolidateKnowledge: false,
  trustedCoreRetentionDays: 365,
  provisionalRetentionDays: 14,
  disputedRetentionDays: 90,
  reverificationCadenceDays: 30,
  classRetentionOverrides: {
    identity: 3650,
    preference: 365,
    constraint: 365,
    procedure: 180,
    strategy: 180,
    anti_pattern: 365,
    project_fact: 90,
    episodic_fact: 14,
  },
  requireReconfirmationForProjectFacts: true,
  preserveEvidenceForTrustedKnowledge: true,
};
