import type { EmbeddingAdapter, EmbeddingVector } from '../contracts/embedding.js';
import type { Ref, SearchHits } from '../contracts/belief.js';
import { normalizeScope, type MemoryScope, type ScopeLevel } from '../contracts/identity.js';
import type {
  ActorRef,
  ContextViewPolicy,
  CoordinationState,
  HandoffRecord,
  MemoryVisibilityClass,
  WorkClaim,
} from '../contracts/coordination.js';
import type { EventHook, Logger } from '../contracts/observability.js';
import type { ContextMode, ContextPolicy } from '../contracts/policy.js';
import { DEFAULT_CONTEXT_POLICY } from '../contracts/policy.js';
import type { SessionState } from '../contracts/session-state.js';
import type {
  AppliedContextContract,
  ContextContract,
  ContextWarning,
  ContextInvariant,
} from '../contracts/context-contract.js';
import type {
  KnowledgeClass,
  KnowledgeMemory,
  Playbook,
  SearchOptions,
  SearchResult,
  Turn,
  WorkItem,
  WorkingMemory,
} from '../contracts/types.js';
import { cutText, estimateTokens, type TokenEstimator } from './tokens.js';
import { emitMemoryEvent } from './telemetry.js';
import { isNearby, normalizeSemanticRanks, relevantWords, searchShown } from './retrieval.js';
import { selectKnowledge, type RankQuestion } from './select.js';
import { formatContextForPrompt } from './formatter.js';
import type {
  AssociationExpansionTrace,
  ExcludedKnowledgeReason,
  MemoryContext,
  TokenTrimTrace,
} from './memory-context.js';
import { formatStatement, recallStatements } from './recall.js';
import { factReader, type ContextStore } from './context-store.js';
import { hasWords, toFollow } from './readable.js';
import type { VoiceOf } from './claims/statements.js';
import { isBaseVisible, turnsBehind } from '../adapters/shared/index.js';
import { limitFor } from '../adapters/shared/input.js';

export type * from './memory-context.js';

export interface ContextAssemblyOptions {
  sessionId?: string;
  crossScopeLevel?: ScopeLevel;
  mode?: ContextMode;
  maxKnowledgeItems?: number;
  maxRecentSummaries?: number;
  maxAssociationSeedItems?: number;
  maxAssociatedKnowledgeItems?: number;
  relevanceQuery?: string;
  tokenBudget?: number;
  queryVector?: EmbeddingVector;
  embeddingAdapter?: EmbeddingAdapter;
  /** Active-provider filter (Phase 2.4): excludes mismatched vectors in-store. */
  embeddingFilter?: { model?: string; dimensions?: number };
  policy?: ContextPolicy;
  logger?: Logger;
  onEvent?: EventHook;
  tokenEstimator?: TokenEstimator;
  asOf?: number;
  /** Lists every fact left out in `debugTrace.excludedKnowledge`, which reads them all. @experimental */
  listAllExcluded?: boolean;
  /** The clock of the ranking, as epoch seconds: `asOf`, or else the present. @experimental */
  now?: number;
  /** Told what the searches gave, before anything is chosen. @experimental */
  onSearched?: (found: SearchHits) => void;
  /** What a search by meaning gave at the time, for a context of the past. @experimental */
  similar?: SearchHits['similar'];
  /** What an earlier answer rests on. It is found again for as long as it stands. @experimental */
  told?: Ref[];
  /** @deprecated No longer used — all associations are included, ordered by confidence. */
  associationMinConfidence?: number;
  view?: ContextViewPolicy;
  viewer?: ActorRef;
  includeCoordinationState?: boolean;
  contract?: ContextContract;
  invariants?: ContextInvariant[];
  /** @experimental */
  voiceOf?: VoiceOf;
  knowledgeClasses?: KnowledgeClass[];
  minimumTrustScore?: number;
}

const MOST_EXCLUDED = 100;

/** What a host is always told, whatever is asked. */
const CORE_CLASSES = new Set<KnowledgeMemory['knowledge_class'] | KnowledgeMemory['fact_type']>([
  'identity',
  'constraint',
  'preference',
]);
const isCore = (fact: KnowledgeMemory): boolean =>
  fact.knowledge_state === 'trusted' &&
  (CORE_CLASSES.has(fact.knowledge_class) || CORE_CLASSES.has(fact.fact_type));
const textOf = ({ title, description, instructions }: Playbook): string =>
  `${title}\n${description}\n${instructions}`;
/** A fact this similar to the question bears on it, whatever its words. */
const SIMILAR = 0.5;

const DEFAULT_MAX_ASSOCIATION_SEED_ITEMS = 8;
const DEFAULT_MAX_ASSOCIATED_KNOWLEDGE_ITEMS = 12;
const DEFAULT_RECENT_OUTPUT_LIMIT = 3;
const BLOCKER_PATTERN =
  /\b(blocked|blocker|waiting on|pending|stuck|cannot proceed|can't proceed)\b/i;
const ASSUMPTION_PATTERN = /\b(assume|assuming|assumption|likely|probably)\b/i;
const DECISION_PATTERN = /\b(decide|decision|choose|choice|whether|should we|need to determine)\b/i;
const TOOL_PATTERN = /\b(?:tool|command|script|query|search|fetch|deploy|build|test|lint|run)\b/i;

/** The classes that a view shows, each view with those of the ones before it. */
const VIEWS: Array<[ContextViewPolicy, MemoryVisibilityClass]> = [
  ['local_only', 'private'],
  ['local_plus_shared_collaboration', 'shared_collaboration'],
  ['workspace_shared', 'workspace'],
  ['operator_supervisor', 'tenant'],
];

export type Visible = MemoryScope & { visibility_class: MemoryVisibilityClass };

function isShown(item: Visible, scope: MemoryScope, view: ContextViewPolicy): boolean {
  const shown = VIEWS.slice(0, VIEWS.findIndex(([name]) => name === view) + 1);
  return (
    shown.some(([, visibility]) => visibility === item.visibility_class) &&
    isBaseVisible(item.visibility_class, item, scope)
  );
}
export const visibleOnly = <T extends Visible>(
  items: T[],
  scope: MemoryScope,
  view: ContextViewPolicy,
): T[] => items.filter((item) => isShown(item, scope, view));
export const resolveVisibleKnowledge = visibleOnly<KnowledgeMemory>;

interface ContextRequirements {
  knowledgeClasses?: KnowledgeClass[];
  minimumTrustScore?: number;
}

const meetsRequirements = (
  item: Pick<KnowledgeMemory, 'knowledge_class' | 'trust_score'>,
  { knowledgeClasses: classes, minimumTrustScore: trust }: ContextRequirements,
): boolean =>
  (!classes?.length || classes.includes(item.knowledge_class)) &&
  (trust == null || item.trust_score >= trust);

export const filterKnowledgeByContextRequirements = (
  items: KnowledgeMemory[],
  requirements: ContextRequirements = {},
): KnowledgeMemory[] => items.filter((item) => meetsRequirements(item, requirements));

type WeightName = 'lexicalWeight' | 'semanticWeight' | 'importanceWeight';
/** What a mode counts for more than the policy does. */
const LEAST_WEIGHTS: Record<string, Partial<Record<WeightName, number>>> = {
  coding: { lexicalWeight: 1.2, importanceWeight: 0.4 },
  autonomous_agent: { semanticWeight: 1.2, importanceWeight: 0.6 },
  review: { lexicalWeight: 1.1, importanceWeight: 0.5 },
};

function resolveContextPolicy(options?: ContextAssemblyOptions): Required<ContextPolicy> {
  const limit = (name: 'maxKnowledgeItems' | 'maxRecentSummaries' | 'tokenBudget'): number =>
    options?.[name] ??
    options?.contract?.[name] ??
    options?.policy?.[name] ??
    DEFAULT_CONTEXT_POLICY[name];
  const base = {
    ...DEFAULT_CONTEXT_POLICY,
    ...options?.policy,
    mode: options?.mode ?? options?.policy?.mode ?? DEFAULT_CONTEXT_POLICY.mode,
    maxKnowledgeItems: limit('maxKnowledgeItems'),
    maxRecentSummaries: limit('maxRecentSummaries'),
    tokenBudget: limit('tokenBudget'),
  };
  const least = LEAST_WEIGHTS[base.mode] ?? {};
  for (const [name, weight] of Object.entries(least) as Array<[WeightName, number]>)
    base[name] = Math.max(base[name], weight);
  return base;
}

const CONTRACT_FIELDS = [
  ...(['knowledgeClasses', 'minimumTrustScore', 'includeCoordinationState', 'view'] as const),
  ...(['crossScopeLevel', 'tokenBudget', 'maxKnowledgeItems', 'maxRecentSummaries'] as const),
];

function resolveAppliedContextContract(
  options: ContextAssemblyOptions | undefined,
  policy: Required<ContextPolicy>,
  view: ContextViewPolicy | undefined,
  crossScopeLevel: ScopeLevel | undefined,
  includeCoordinationState: boolean,
): AppliedContextContract | null {
  const contract = options?.contract;
  const knowledgeClasses = options?.knowledgeClasses ?? contract?.knowledgeClasses;
  const minimumTrustScore = options?.minimumTrustScore ?? contract?.minimumTrustScore ?? null;
  if (contract == null && CONTRACT_FIELDS.every((name) => options?.[name] == null)) return null;
  return {
    name: contract?.name,
    view,
    crossScopeLevel,
    tokenBudget: policy.tokenBudget,
    maxKnowledgeItems: policy.maxKnowledgeItems,
    maxRecentSummaries: policy.maxRecentSummaries,
    knowledgeClasses: knowledgeClasses ? [...knowledgeClasses] : null,
    minimumTrustScore,
    includeCoordinationState,
  };
}

/** Each once, as it was given first. */
const normalizeContextInvariants = (invariants: ContextInvariant[] = []): ContextInvariant[] =>
  invariants
    .filter((one, i) => one?.id && invariants.findIndex((other) => other?.id === one.id) === i)
    .map((invariant) => ({
      ...invariant,
      severity: invariant.severity ?? 'important',
      scopeLevel: invariant.scopeLevel ?? 'scope',
    }));

const SEVERITIES = ['critical', 'important', 'advisory'];
const LEVELS = ['scope', 'system', 'workspace', 'tenant'];

const sortContextInvariants = (invariants: ContextInvariant[]): ContextInvariant[] =>
  [...invariants].sort(
    (a, b) =>
      SEVERITIES.indexOf(a.severity!) - SEVERITIES.indexOf(b.severity!) ||
      LEVELS.indexOf(a.scopeLevel!) - LEVELS.indexOf(b.scopeLevel!) ||
      a.id.localeCompare(b.id),
  );

function buildContextWarnings(input: {
  appliedContract: AppliedContextContract | null;
  tokenBudget: number;
  isTrimmed: boolean;
  tokenTrimming: TokenTrimTrace;
  originalInvariants: ContextInvariant[];
  retainedInvariants: ContextInvariant[];
}): ContextWarning[] {
  const warnings: ContextWarning[] = [];
  const contract = input.appliedContract;
  const details = [
    contract?.knowledgeClasses?.length && `classes=${contract.knowledgeClasses.join(',')}`,
    contract?.minimumTrustScore != null && `minTrust=${contract.minimumTrustScore.toFixed(2)}`,
    contract?.view && `view=${contract.view}`,
    contract?.crossScopeLevel && `scope=${contract.crossScopeLevel}`,
  ].filter(Boolean);
  if (details.length > 0) {
    warnings.push({
      code: 'contract_filtered',
      severity: 'info',
      message: `Context is filtered by contract${contract?.name ? ` ${contract.name}` : ''}.`,
      metadata: { details },
    });
  }
  if (input.isTrimmed) {
    const {
      droppedTurnIds,
      droppedKnowledgeIds,
      droppedSummaryIds,
      droppedPlaybookIds,
      droppedAssociatedKnowledgeIds,
      droppedWorkItemIds,
      droppedStatementTurnIds,
      finalTokenEstimate,
    } = input.tokenTrimming;
    warnings.push({
      code: 'token_budget_trimmed',
      severity: 'warning',
      message:
        finalTokenEstimate > input.tokenBudget
          ? 'Context is over the token budget, though all that may be omitted was.'
          : 'Context was trimmed to fit the token budget. Some turns, knowledge or summaries were omitted or shortened.',
      metadata: {
        droppedTurnIds,
        droppedKnowledgeIds,
        droppedSummaryIds,
        droppedPlaybookIds,
        droppedAssociatedKnowledgeIds,
        droppedWorkItemIds,
        droppedStatementTurnIds,
      },
    });
  }
  const { droppedInvariantIds } = input.tokenTrimming;
  if (droppedInvariantIds.length > 0) {
    const dropped = input.originalInvariants
      .filter((invariant) => droppedInvariantIds.includes(invariant.id))
      .map((invariant) => invariant.title);
    warnings.push({
      code: 'invariants_trimmed',
      severity: 'warning',
      message:
        'Some lower-priority invariants were omitted to fit the token budget. Ask for broader context if they matter.',
      metadata: {
        droppedInvariantIds,
        droppedInvariantTitles: dropped,
        retainedInvariantIds: input.retainedInvariants.map(({ id }) => id),
      },
    });
  }
  return warnings;
}

function deriveCurrentObjective(
  workingMemory: WorkingMemory | null,
  activeTurns: Turn[],
): string | null {
  if (workingMemory?.summary) {
    return workingMemory.summary.split(/[.?!]/).find(hasWords)?.trim() ?? null;
  }
  const latestUserTurn = [...activeTurns]
    .reverse()
    .find((turn) => turn.role === 'user' && hasWords(turn.content));
  return latestUserTurn?.content ?? null;
}

const deriveActiveState = (memory: WorkingMemory | null, activeTurns: Turn[]): string[] => [
  ...new Set([
    ...(memory?.key_entities ?? []).map((entity) => `entity:${entity}`),
    ...(memory?.topic_tags ?? []).map((tag) => `topic:${tag}`),
    ...activeTurns.slice(-3).map(({ role, content }) => `${role}:${content}`),
  ]),
];

function deriveUnresolvedWork(
  workingMemory: WorkingMemory | null,
  activeTurns: Turn[],
  relevantKnowledge: KnowledgeMemory[],
  workItems: WorkItem[],
): string[] {
  const isOpen = (text: string): boolean =>
    /\b(todo|next|follow up|need to|remaining|blocked|pending)\b/i.test(text);
  const isRule = ({ fact_type }: KnowledgeMemory): boolean =>
    fact_type === 'constraint' || fact_type === 'decision';
  const isLeft = ({ kind, status }: WorkItem): boolean =>
    kind === 'unresolved_work' || status === 'blocked';
  return [
    ...new Set([
      ...activeTurns.map(({ content }) => content).filter(isOpen),
      ...[workingMemory?.summary ?? ''].filter(isOpen),
      ...relevantKnowledge.filter(isRule).map(({ fact }) => fact),
      ...workItems.filter(isLeft).map(({ title }) => title),
    ]),
  ];
}

const SNIPPET_LENGTH = 160;

function compactSnippet(text: string, maxLength = SNIPPET_LENGTH): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  return `${cutText(normalized, 0, maxLength - 3).trimEnd()}...`;
}

const collectSignalSnippets = (values: string[], pattern: RegExp): string[] =>
  [
    ...new Set(values.filter((value) => pattern.test(value)).map((value) => compactSnippet(value))),
  ].slice(0, 4);

function deriveSessionState(
  workingMemory: WorkingMemory | null,
  activeTurns: Turn[],
  activeObjectives: WorkItem[],
  contextWorkItems: WorkItem[],
  recentSummaries: WorkingMemory[],
  currentObjective: string | null,
): SessionState {
  const recentTexts = [
    ...activeTurns.slice(-6).map((turn) => turn.content),
    workingMemory?.summary ?? '',
    ...recentSummaries.slice(0, 2).map((summary) => summary.summary),
  ].filter((value) => value.trim().length > 0);
  const blockers = [
    ...contextWorkItems
      .filter((item) => item.status === 'blocked')
      .map((item) => compactSnippet(item.title)),
    ...collectSignalSnippets(recentTexts, BLOCKER_PATTERN),
  ];
  const assumptions = collectSignalSnippets(recentTexts, ASSUMPTION_PATTERN);
  const pendingDecisions = [
    ...collectSignalSnippets(recentTexts, DECISION_PATTERN),
    ...activeObjectives
      .filter((item) => DECISION_PATTERN.test(item.title))
      .map((item) => compactSnippet(item.title)),
  ];
  const activeTools = [
    ...new Set([
      ...activeTurns
        .map((turn) => turn.actor)
        .filter((actor) => actor.length > 0 && !['user', 'assistant', 'system'].includes(actor)),
      ...activeTurns
        .filter((turn) => TOOL_PATTERN.test(turn.content))
        .map((turn) => compactSnippet(turn.content, 80)),
    ]),
  ].slice(0, 6);
  const recentOutputs = activeTurns
    .filter((turn) => turn.role !== 'user')
    .slice(-DEFAULT_RECENT_OUTPUT_LIMIT)
    .map((turn) => compactSnippet(turn.content));
  const updatedAt = Math.max(
    0,
    ...activeTurns.map((turn) => turn.created_at),
    ...contextWorkItems.map((item) => item.updated_at),
    ...(workingMemory ? [workingMemory.created_at] : []),
    ...recentSummaries.map((summary) => summary.created_at),
  );

  return {
    currentObjective,
    blockers: [...new Set(blockers)].slice(0, 6),
    assumptions: [...new Set(assumptions)].slice(0, 6),
    pendingDecisions: [...new Set(pendingDecisions)].slice(0, 6),
    activeTools,
    recentOutputs,
    updatedAt,
  };
}

export interface DerivedShortTermState {
  workingMemory: WorkingMemory | null;
  recentSummaries: WorkingMemory[];
  activeObjectives: WorkItem[];
  currentObjective: string | null;
  activeState: string[];
  unresolvedWork: string[];
  sessionState: SessionState;
}

export function buildDerivedShortTermState(input: {
  activeTurns: Turn[];
  workingMemoryCandidates: WorkingMemory[];
  contextWorkItems: WorkItem[];
  relevantKnowledge?: KnowledgeMemory[];
  maxRecentSummaries?: number;
}): DerivedShortTermState {
  const [workingMemory = null, ...earlier] = [...input.workingMemoryCandidates].sort(
    (a, b) => b.id - a.id,
  );
  const recentSummaries = earlier.slice(
    0,
    input.maxRecentSummaries ?? DEFAULT_CONTEXT_POLICY.maxRecentSummaries,
  );
  const activeObjectives = input.contextWorkItems.filter((item) => item.kind === 'objective');
  const currentObjective = deriveCurrentObjective(workingMemory, input.activeTurns);
  return {
    workingMemory,
    recentSummaries,
    activeObjectives,
    currentObjective,
    activeState: deriveActiveState(workingMemory, input.activeTurns),
    unresolvedWork: deriveUnresolvedWork(
      workingMemory,
      input.activeTurns,
      input.relevantKnowledge ?? [],
      input.contextWorkItems,
    ),
    sessionState: deriveSessionState(
      workingMemory,
      input.activeTurns,
      activeObjectives,
      input.contextWorkItems,
      recentSummaries,
      currentObjective,
    ),
  };
}

function isWorkItemActiveAt(item: WorkItem, asOf: number): boolean {
  return item.created_at <= asOf && !(item.status === 'done' && item.updated_at <= asOf);
}

export async function getContextWorkItems(
  adapter: ContextStore,
  scope: MemoryScope,
  asOf?: number,
  level?: ScopeLevel,
): Promise<WorkItem[]> {
  if (asOf == null) {
    return level && level !== 'scope'
      ? adapter.getActiveWorkItemsCrossScope(scope, level)
      : adapter.getActiveWorkItems(scope);
  }

  const workItems =
    level && level !== 'scope'
      ? await adapter.getWorkItemsByTimeRangeCrossScope(scope, level, { end_at: asOf })
      : await adapter.getWorkItemsByTimeRange(scope, { end_at: asOf });
  return workItems
    .filter((item) => isWorkItemActiveAt(item, asOf))
    .sort((a, b) => b.updated_at - a.updated_at || b.created_at - a.created_at || b.id - a.id);
}

export function resolveContextScopeLevel(
  crossScopeLevel: ScopeLevel | undefined,
  view: ContextViewPolicy | undefined,
): ScopeLevel | undefined {
  if (view === 'operator_supervisor') return crossScopeLevel ?? 'tenant';
  if (view && view !== 'local_only') return crossScopeLevel ?? 'workspace';
  return crossScopeLevel;
}

function normalizeLexicalRanks(results: SearchResult<KnowledgeMemory>[]): Map<number, number> {
  const maxRank = Math.max(...results.map(({ rank }) => rank), 1);
  return new Map(results.map(({ item, rank }) => [item.id, rank / maxRank]));
}

export async function buildMemoryContext(
  adapter: ContextStore,
  inputScope: MemoryScope,
  options?: ContextAssemblyOptions,
): Promise<MemoryContext> {
  const startedAt = Date.now();
  const scope = normalizeScope(inputScope);
  const policy = resolveContextPolicy(options);
  const tokenEstimator = options?.tokenEstimator ?? estimateTokens;
  const asOf = options?.asOf;
  const view = options?.view ?? options?.contract?.view;
  const configured = options?.crossScopeLevel ?? options?.contract?.crossScopeLevel;
  const level = resolveContextScopeLevel(configured, view);
  const isWide = level != null && level !== 'scope';
  const includeCoordinationState =
    options?.includeCoordinationState ?? options?.contract?.includeCoordinationState ?? false;
  const appliedContract = resolveAppliedContextContract(
    options,
    policy,
    view,
    level,
    includeCoordinationState,
  );
  const invariants = sortContextInvariants(normalizeContextInvariants(options?.invariants));

  const wasThere = (item: { created_at: number }): boolean =>
    asOf == null || item.created_at <= asOf;
  let activeTurns = await adapter.getActiveTurns(scope, options?.sessionId);
  if (asOf != null) activeTurns = activeTurns.filter(wasThere);
  const foundItems = await getContextWorkItems(adapter, scope, asOf, level);
  const contextWorkItems = view
    ? visibleOnly(foundItems, scope, view)
    : foundItems;
  const workingMemoryCandidates = await adapter.getActiveWorkingMemory(
    scope,
    options?.sessionId,
  );
  const allWorkingMemory = workingMemoryCandidates.filter(wasThere);
  const initial = buildDerivedShortTermState({
    activeTurns,
    workingMemoryCandidates: allWorkingMemory,
    contextWorkItems,
    maxRecentSummaries: policy.maxRecentSummaries,
  });
  const { activeObjectives, workingMemory } = initial;
  /** A long text is cut where it is only quoted, or it would fill the budget section by section. */
  const longest = Math.max(SNIPPET_LENGTH, Math.floor(policy.tokenBudget / 3));
  const cut = new Set<string>();
  const quote = (text: string): string => {
    if (text.length <= longest) return text;
    cut.add(text);
    return compactSnippet(text, longest);
  };
  const currentObjective =
    initial.currentObjective && quote(initial.currentObjective);

  const searchLimit = limitFor(policy.maxKnowledgeItems * 2);
  const query = options?.relevanceQuery;
  const reach = level ?? 'scope';
  const searchFacts = (wanted: SearchOptions): Promise<SearchResult<KnowledgeMemory>[]> =>
    reach === 'scope'
      ? adapter.searchKnowledge(scope, query!, wanted)
      : adapter.searchKnowledgeCrossScope(scope, reach, query!, wanted);
  const hits =
    query && searchLimit > 0
      ? await searchShown(searchFacts, { limit: searchLimit, activeOnly: true })
      : [];
  const lexicalRanks = normalizeLexicalRanks(hits);
  const toldOf = (kind: Ref['kind']): number[] =>
    (options?.told ?? []).flatMap((ref) => (ref.kind === kind ? ref.id : []));
  for (const id of toldOf('fact')) lexicalRanks.set(id, 1);
  let semanticRanks = new Map<number, number>(options?.similar);
  if (options?.embeddingAdapter && options.queryVector && searchLimit > 0) {
    try {
      const wanted = {
        limit: searchLimit,
        minSimilarity: policy.semanticMinSimilarity,
        filter: options.embeddingFilter,
      };
      const { embeddingAdapter, queryVector } = options;
      const semanticResults = isWide
        ? await embeddingAdapter.findSimilarCrossScope(
            scope,
            level,
            queryVector,
            wanted,
          )
        : await embeddingAdapter.findSimilar(scope, queryVector, wanted);
      semanticRanks = normalizeSemanticRanks(semanticResults);
    } catch (error) {
      options.logger?.warn?.('memory.context.semantic_search_failed', {
        error: String(error),
      });
    }
  }

  const requirements = {
    knowledgeClasses: options?.knowledgeClasses ?? options?.contract?.knowledgeClasses,
    minimumTrustScore: options?.minimumTrustScore ?? options?.contract?.minimumTrustScore,
  };
  const admits: RankQuestion['admits'] = (fact) =>
    (!view || isShown(fact, scope, view)) &&
    (!isWide ||
      (view && view !== 'local_only') ||
      isNearby(fact, scope, policy.minimumLineageScore)) &&
    meetsRequirements(fact, requirements);
  const mayRecall = (fact: KnowledgeMemory) => admits(fact) && wasThere(fact);
  const readFacts = factReader(adapter, scope, reach);
  const selection = await readFacts(() =>
    selectKnowledge({
      scope,
      policy,
      relevant: relevantWords([
        query ?? '',
        workingMemory?.summary ?? '',
        ...activeObjectives.map((item) => item.title),
      ]),
      lexicalRanks,
      semanticRanks,
      now: options?.now ?? asOf ?? Math.floor(Date.now() / 1000),
      isWide,
      admits,
      asOf,
      readsAll: options?.listAllExcluded,
    }),
  );
  const trustedCoreMemory = selection.trustedCore.facts;
  const taskRelevantKnowledge = selection.taskRelevant.facts;
  const provisionalKnowledge = selection.provisional.facts;
  const disputedKnowledge = selection.disputed.facts;
  let relevantKnowledge = [...trustedCoreMemory, ...taskRelevantKnowledge];
  const reasons = [
    ...selection.trustedCore.reasons,
    ...selection.taskRelevant.reasons,
    ...selection.provisional.reasons,
    ...selection.disputed.reasons,
  ];
  const selectedIds = new Set(relevantKnowledge.map(({ id }) => id));
  const notSelected = selection.considered.filter((item) => !selectedIds.has(item.id));
  const excludedKnowledge: ExcludedKnowledgeReason[] = notSelected
    .slice(0, options?.listAllExcluded ? undefined : MOST_EXCLUDED)
    .map((item) => ({
      knowledgeMemoryId: item.id,
      reason: 'not_selected',
      detail: `excluded:${item.knowledge_state}:${item.knowledge_class}`,
    }));

  const playbookOptions = { limit: 3, activeOnly: true };
  const playbookHits = query
    ? isWide
      ? await adapter.searchPlaybooksCrossScope(scope, level, query, playbookOptions)
      : await adapter.searchPlaybooks(scope, query, playbookOptions)
    : [];
  options?.onSearched?.({
    facts: [...lexicalRanks],
    similar: [...semanticRanks],
    playbooks: playbookHits.map(({ item, rank }) => [item.id, rank]),
  });
  let relevantPlaybooks: Playbook[] = await toFollow(
    adapter,
    playbookHits.map((hit) => hit.item),
  );
  if (view) relevantPlaybooks = visibleOnly(relevantPlaybooks, scope, view);

  // Single-hop association expansion via supports + related_to edges
  const seedLimit = options?.maxAssociationSeedItems ?? DEFAULT_MAX_ASSOCIATION_SEED_ITEMS;
  const neighbourLimit =
    options?.maxAssociatedKnowledgeItems ?? DEFAULT_MAX_ASSOCIATED_KNOWLEDGE_ITEMS;
  const associatedKnowledge: KnowledgeMemory[] = [];
  const seeds = relevantKnowledge.slice(0, seedLimit);
  const expansion: AssociationExpansionTrace = {
    seedKnowledgeIds: seeds.map(({ id }) => id),
    candidateKnowledgeIds: [],
    includedKnowledgeIds: [],
    truncatedKnowledgeIds: [],
    maxSeedKnowledgeItems: seedLimit,
    maxAssociatedKnowledgeItems: neighbourLimit,
  };
  if (relevantKnowledge.length > 0) {
    const edges = await Promise.all(
      seeds.map(async (knowledge) => {
        const seedScope = normalizeScope(knowledge);
        const [from, to] = await Promise.all([
          adapter.getAssociationsFrom('knowledge', knowledge.id, seedScope),
          adapter.getAssociationsTo('knowledge', knowledge.id, seedScope),
        ]);
        return [
          ...from.map((edge) => ({ edge, kind: edge.target_kind, id: edge.target_id })),
          ...to.map((edge) => ({ edge, kind: edge.source_kind, id: edge.source_id })),
        ];
      }),
    );
    const scores = new Map<number, number>();
    // Provenance influences ranking, not inclusion.
    const provenanceWeight = (provenance: string): number => {
      if (provenance === 'extracted') return 1.0;
      if (provenance === 'inferred') return 0.7;
      return 0.5; // ambiguous or unknown
    };
    for (const { edge, kind, id } of edges.flat()) {
      const leadsOn =
        edge.association_type === 'supports' || edge.association_type === 'related_to';
      if (!leadsOn || kind !== 'knowledge' || selectedIds.has(id)) continue;
      const weighted = edge.confidence * provenanceWeight(edge.provenance);
      scores.set(id, Math.max(scores.get(id) ?? 0, weighted));
    }
    const neighbours = await readFacts(function* () {
      return (yield { op: 'facts', ids: [...scores.keys()] }) as KnowledgeMemory[];
    });
    const neighbourById = new Map(
      neighbours.filter(mayRecall).map((fact) => [fact.id, fact]),
    );
    const candidates = [...scores.entries()]
      .filter(([id]) => neighbourById.has(id))
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([id]) => id);
    expansion.candidateKnowledgeIds = candidates;
    if (candidates.length > neighbourLimit) {
      expansion.truncatedKnowledgeIds = candidates.slice(neighbourLimit);
    }
    associatedKnowledge.push(
      ...candidates
        .slice(0, neighbourLimit)
        .map((id) => neighbourById.get(id)!)
        .filter((fact) => !/^(?:disputed|retired|superseded)$/.test(fact.knowledge_state)),
    );
    expansion.includedKnowledgeIds = associatedKnowledge.map(({ id }) => id);
  }

  const recallTokens = Math.min(policy.recallTokenBudget, Math.floor(policy.tokenBudget / 4));
  const isGated =
    (appliedContract?.knowledgeClasses?.length ?? 0) > 0 ||
    appliedContract?.minimumTrustScore != null;
  const admittedFacts = async (): Promise<KnowledgeMemory[]> => {
    const facts = isWide
      ? await adapter.getActiveKnowledgeCrossScope(scope, level)
      : await adapter.getActiveKnowledgeMemory(scope);
    return facts.filter(mayRecall);
  };
  const printable = [
    ...relevantKnowledge,
    ...associatedKnowledge,
    ...provisionalKnowledge,
    ...disputedKnowledge,
  ];
  // A neighbour of a selected fact is no rule that was selected itself.
  const pinned = [
    ...relevantKnowledge.filter(isCore),
    ...printable.filter(({ id }) => (semanticRanks.get(id) ?? 0) >= SIMILAR),
  ];
  const isCoordinated = includeCoordinationState || Boolean(view);
  const viewer = options?.viewer;
  const ofViewer = {
    actor: viewer && { actor_kind: viewer.actor_kind, actor_id: viewer.actor_id },
  };
  const isViewer = ({ actor_kind, actor_id }: ActorRef): boolean =>
    actor_kind === viewer?.actor_kind && actor_id === viewer.actor_id;
  let workClaims: WorkClaim[] = [];
  let handoffs: HandoffRecord[] = [];
  if (isCoordinated) {
    workClaims = isWide
      ? await adapter.listWorkClaimsCrossScope(scope, level, ofViewer)
      : await adapter.listWorkClaims(scope, ofViewer);
    handoffs = isWide
      ? await adapter.listHandoffsCrossScope(scope, level, ofViewer)
      : await adapter.listHandoffs(scope, ofViewer);
  }
  if (view) {
    workClaims = visibleOnly(workClaims, scope, view);
    handoffs = visibleOnly(handoffs, scope, view);
  }
  const pending = handoffs.filter(({ status }) => status === 'pending');
  const coordinationState: CoordinationState | null = isCoordinated
    ? {
        ownedClaims: workClaims.filter(
          ({ actor, status }) => status === 'active' && isViewer(actor),
        ),
        pendingInboundHandoffs: pending.filter(({ to_actor }) => isViewer(to_actor)),
        pendingOutboundHandoffs: pending.filter(({ from_actor }) => isViewer(from_actor)),
        sharedWorkItems: contextWorkItems.filter((item) => item.visibility_class !== 'private'),
      }
    : null;

  let recall =
    query?.trim() && recallTokens > 0
      ? await recallStatements(adapter, scope, {
          query,
          knowledge: printable,
          pinnedIds: new Set(pinned.map(({ id }) => id)),
          beside: [
            ...hits.filter(({ item }) => mayRecall(item)).map(({ item }) => item.fact),
            ...activeTurns.map(({ content }) => content),
            ...allWorkingMemory.map(({ summary }) => summary),
            ...contextWorkItems.map(({ title }) => title),
            ...invariants.map(({ title, instruction }) => `${title}\n${instruction}`),
            ...relevantPlaybooks.map(textOf),
            ...handoffs.map(({ summary }) => summary),
          ],
          onlyTurnIds: isGated
            ? new Set((await admittedFacts()).flatMap(turnsBehind))
            : undefined,
          maxTokens: recallTokens,
          tokenEstimator,
          asOf,
          voiceOf: options?.voiceOf,
          toldTurnIds: toldOf('turn'),
        })
      : undefined;

  let { recentSummaries } = initial;
  let workItems = contextWorkItems;
  let keptAssociated = associatedKnowledge;
  let keptInvariants = invariants;
  const droppedWorkItemIds: number[] = [];
  const droppedStatementTurnIds: number[] = [];
  const trim: TokenTrimTrace = {
    initialTokenEstimate: 0,
    finalTokenEstimate: 0,
    droppedInvariantIds: [],
    droppedTurnIds: [],
    droppedSummaryIds: [],
    droppedPlaybookIds: [],
    droppedAssociatedKnowledgeIds: [],
    droppedKnowledgeIds: [],
    droppedWorkItemIds,
    droppedStatementTurnIds,
  };

  // Of the whole session: what is blocked is no less so because its turn found no room.
  const { sessionState: state } = initial;
  /** The context as it stands, trimmed or not. */
  const assemble = (): MemoryContext => {
    const derived = buildDerivedShortTermState({
      activeTurns,
      workingMemoryCandidates: allWorkingMemory,
      contextWorkItems: workItems,
      relevantKnowledge,
      maxRecentSummaries: policy.maxRecentSummaries,
    });
    const isKept = ({ id }: KnowledgeMemory): boolean =>
      !trim.droppedKnowledgeIds.includes(id);
    const trustedCore = trustedCoreMemory.filter(isKept);
    const {
      droppedInvariantIds,
      droppedKnowledgeIds,
      droppedSummaryIds,
      droppedPlaybookIds,
      droppedAssociatedKnowledgeIds,
    } = trim;
    const selectedReasons = reasons.filter(
      ({ knowledgeMemoryId }) => !droppedKnowledgeIds.includes(knowledgeMemoryId),
    );
    const sessionState: SessionState = {
      currentObjective: state.currentObjective && quote(state.currentObjective),
      blockers: state.blockers.map(quote),
      assumptions: state.assumptions.map(quote),
      pendingDecisions: state.pendingDecisions.map(quote),
      activeTools: state.activeTools.map(quote),
      recentOutputs: state.recentOutputs.map(quote),
      updatedAt: state.updatedAt,
    };
    const objectives = derived.activeObjectives.map((item) => ({
      ...item,
      title: quote(item.title),
    }));
    const activeState = derived.activeState.map(quote);
    const unresolvedWork = derived.unresolvedWork.map(quote);
    // What is cut here and still stands whole among the turns is not lost.
    const isTrimmed =
      trim.initialTokenEstimate > policy.tokenBudget ||
      [...cut].some((text) => !activeTurns.some(({ content }) => text.endsWith(content)));
    return {
      mode: policy.mode,
      activeTurns,
      workingMemory,
      trustedCoreMemory: trustedCore,
      taskRelevantKnowledge: taskRelevantKnowledge.filter(isKept),
      provisionalKnowledge,
      disputedKnowledge,
      relevantKnowledge,
      durableKnowledge: trustedCore,
      recentSummaries,
      currentObjective,
      sessionState,
      activeObjectives: objectives,
      activeState,
      coordinationState,
      relevantPlaybooks,
      associatedKnowledge: keptAssociated,
      ...(Object.keys(selection.copies).length > 0 && { copies: selection.copies }),
      ...(recall ? { recall } : {}),
      invariants: keptInvariants,
      appliedContract,
      warnings: buildContextWarnings({
        appliedContract,
        tokenBudget: policy.tokenBudget,
        isTrimmed,
        tokenTrimming: trim,
        originalInvariants: invariants,
        retainedInvariants: keptInvariants,
      }),
      degradedContext: {
        isDegraded: isTrimmed,
        droppedInvariantIds,
        droppedKnowledgeIds,
        droppedSummaryIds,
        droppedPlaybookIds,
        droppedAssociatedKnowledgeIds,
      },
      unresolvedWork,
      knowledgeSelectionReasons: selectedReasons,
      debugTrace: {
        scope: {
          normalizedScope: scope,
          scopeSource: isWide ? 'cross_scope' : 'local',
          scopeLevel: reach,
          asOf: asOf ?? null,
        },
        selectedKnowledge: [...selectedReasons],
        excludedKnowledge: [
          ...excludedKnowledge,
          ...droppedKnowledgeIds.map((knowledgeMemoryId) => ({
            knowledgeMemoryId,
            reason: 'token_budget' as const,
            detail: 'trimmed:token_budget',
          })),
          ...(recall?.leftOutKnowledgeIds ?? []).map((knowledgeMemoryId) => ({
            knowledgeMemoryId,
            reason: 'off_question' as const,
            detail: 'left_out:shares_no_word_with_question',
          })),
        ],
        excludedTotal: notSelected.length,
        associationExpansion: expansion,
        tokenTrimming: trim,
      },
      tokenEstimate: trim.finalTokenEstimate,
    };
  };

  /** Everything a host sends: the turns, and the prompt with all its sections. */
  const measure = (): number =>
    activeTurns.reduce((sum, turn) => sum + turn.token_estimate, 0) +
    tokenEstimator(formatContextForPrompt(assemble()));
  let tokenEstimate = measure();
  trim.initialTokenEstimate = tokenEstimate;
  const isTooLong = (): boolean => tokenEstimate > policy.tokenBudget;

  /** Leaves out as many items at a time as their sizes say, for there may be thousands. */
  function shedBySize<T extends { id: number }>(
    leastFirst: T[],
    sizeOf: (item: T) => number,
    droppedIds: number[],
    keep: (isKept: (item: T) => boolean) => void,
  ): void {
    for (let next = 0; isTooLong() && next < leastFirst.length; ) {
      for (let excess = tokenEstimate - policy.tokenBudget; excess > 0; next += 1) {
        if (next === leastFirst.length) break;
        droppedIds.push(leastFirst[next].id);
        excess -= sizeOf(leastFirst[next]);
      }
      const dropped = new Set(droppedIds);
      keep(({ id }) => !dropped.has(id));
      tokenEstimate = measure();
    }
  }
  // A backlog can fill the entire prompt. Give up the oldest optional work
  // before giving up the answer to the question or any standing constraints.
  if (isTooLong()) {
    const optional = workItems
      .filter(({ kind, status }) => kind !== 'constraint' || status === 'blocked')
      .sort((a, b) => a.updated_at - b.updated_at || a.id - b.id);
    const drop = new Set(optional.map(({ id }) => id));
    const keepWork = () => contextWorkItems.filter(({ id }) => !drop.has(id));
    workItems = keepWork();
    // Measure the rest once, including the warning. Fill the space with the newest items.
    tokenEstimate = measure();
    if (drop.size && !isTooLong()) {
      let left = policy.tokenBudget - tokenEstimate;
      for (const { id, title, status } of optional.reverse()) {
        left -= tokenEstimator(`- ${quote(title)} (${status})\n`);
        if (left < 0) break;
        drop.delete(id);
      }
      workItems = keepWork();
      tokenEstimate = measure();
    }
    droppedWorkItemIds.push(...drop);
  }
  shedBySize(
    [...activeTurns].sort((a, b) => a.priority - b.priority || a.created_at - b.created_at),
    (turn) => turn.token_estimate,
    trim.droppedTurnIds,
    (isKept) => {
      activeTurns = activeTurns.filter(isKept);
    },
  );

  /** Leaves items out while the context is too long, but none that is not printed anyway. */
  function shed<T extends { id: number | string }>(
    leastFirst: T[],
    dropped: Array<T['id']>,
    keep: (isKept: (item: T) => boolean) => void,
  ): void {
    for (const item of leastFirst) {
      if (!isTooLong()) return;
      dropped.push(item.id);
      keep(({ id }) => !dropped.includes(id));
      const without = measure();
      if (without === tokenEstimate) {
        dropped.pop();
        keep(({ id }) => !dropped.includes(id));
      }
      tokenEstimate = without;
    }
  }
  const summaries = recentSummaries;
  shed([...summaries].reverse(), trim.droppedSummaryIds, (isKept) => {
    recentSummaries = summaries.filter(isKept);
  });
  shed(
    invariants.filter(({ severity }) => severity !== 'critical').reverse(),
    trim.droppedInvariantIds,
    (isKept) => {
      keptInvariants = invariants.filter(isKept);
    },
  );
  const playbooks = relevantPlaybooks;
  const sizeOf = (playbook: Playbook): number => tokenEstimator(textOf(playbook));
  shed(
    [...playbooks].sort((a, b) => sizeOf(b) - sizeOf(a)),
    trim.droppedPlaybookIds,
    (isKept) => {
      relevantPlaybooks = playbooks.filter(isKept);
    },
  );
  shed(
    [...associatedKnowledge].reverse(),
    trim.droppedAssociatedKnowledgeIds,
    (isKept) => {
      keptAssociated = associatedKnowledge.filter(isKept);
    },
  );
  const selected = relevantKnowledge;
  // What the question finds stays longer than what has nothing to do with it, however trusted.
  const foundAt = ({ id }: KnowledgeMemory): number =>
    Math.max(lexicalRanks.get(id) ?? 0, semanticRanks.get(id) ?? 0);
  const [best, ...others] = [...selected].sort((a, b) => foundAt(b) - foundAt(a));
  const shedKnowledge = (leastFirst: KnowledgeMemory[]): void =>
    shed(leastFirst, trim.droppedKnowledgeIds, (isKept) => {
      relevantKnowledge = selected.filter(isKept);
    });
  // The best fact stays longer than what was said, of which the oldest goes first.
  shedKnowledge(others.reverse());
  if (recall) {
    const { statements, ...found } = recall;
    const said = statements.map((statement) => ({ id: statement.turnId, statement }));
    shed(said, droppedStatementTurnIds, (isKept) => {
      const kept = said.filter(isKept).map(({ statement }) => statement);
      const tokens = kept.map((statement) => tokenEstimator(formatStatement(statement)));
      const recalled = tokens.reduce((sum, size) => sum + size, 0);
      recall = { ...found, statements: kept, tokenEstimate: recalled };
    });
  }
  shedKnowledge(best ? [best] : []);
  trim.finalTokenEstimate = tokenEstimate;
  // The warning reads differently when the context did not fit after all.
  if (isTooLong()) trim.finalTokenEstimate = tokenEstimate = measure();

  const context = assemble();
  emitMemoryEvent('context_assembly', scope, options, Date.now() - startedAt, {
    mode: policy.mode,
    activeTurnCount: activeTurns.length,
    workingMemoryId: workingMemory?.id ?? null,
    relevantKnowledgeCount: relevantKnowledge.length,
    recentSummaryCount: recentSummaries.length,
    tokenEstimate,
    relevanceQuery: query ?? null,
    crossScopeLevel: reach,
    currentObjective,
    unresolvedWorkCount: context.unresolvedWork.length,
    sessionState: context.sessionState,
    selectionReasons: context.knowledgeSelectionReasons,
    excludedKnowledgeCount: context.debugTrace.excludedKnowledge.length,
    associationExpansion: expansion,
    tokenTrimming: trim,
  });
  return context;
}
