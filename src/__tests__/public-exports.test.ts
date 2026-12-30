/**
 * The runtime exports of every entry in package.json, by name. Nothing leaves before 6.0.0;
 * a new name is added to ADDED together with its export.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const IN_5_1_0: Record<string, string> = {
  '.': `
    ACTOR_KINDS ASSOCIATION_TARGET_KINDS ASSOCIATION_TYPES CONTEXT_ESCALATION_CHANGE_KINDS CONTEXT_ESCALATION_DECISIONS
    CONTEXT_ESCALATION_RULE_DECISIONS CONTEXT_INVARIANT_SEVERITIES CONTEXT_REQUEST_REASONS CONTEXT_VIEW_POLICIES
    CONTEXT_WARNING_CODES CONTEXT_WARNING_SEVERITIES ConflictError DEFAULT_CONTEXT_POLICY DEFAULT_EXTRACTION_POLICY
    DEFAULT_MAINTENANCE_POLICY DEFAULT_MONITOR_POLICY DISCOVER_DEFAULTS EPISODE_DETAIL_LEVELS EXTRACTION_PROMPT_VERSION
    EXTRACTION_SYSTEM_PROMPT GRAPH_REPORT_DEFAULTS HANDOFF_STATUSES MEMORY_MANAGER_PRESETS MEMORY_VISIBILITY_CLASSES
    MemoryDomainError NotImplementedError ProviderUnavailableError ResourceNotFoundError SUMMARIZATION_PROMPT_VERSION
    SUMMARIZATION_SYSTEM_PROMPT ScopeMismatchError UNLIMITED_TOKEN_BUDGET ValidationError WORK_CLAIM_STATUSES assessContext
    autoDetectAssociations batchedGenerate buildMemoryContext checkOntologyViolations classifyProfileSection commitCompaction
    compactTurns computeClusters createCachedEmbeddingGenerator createCircuitBreaker createClaudeExtractor
    createClaudeMemoryManager createClaudeMemoryTools createClaudeSummarizer createClientExtractor createClientSummarizer
    createExtractiveSummarizer createInMemoryAdapter createInMemoryAdapterWithEmbeddings createLangChainMemoryBridge
    createLocalEmbeddingGenerator createMcpServerHandler createMemory createMemoryEventEmitter createMemoryManager
    createMemoryMcpAdapter createMemoryRuntime createMemorySync createMemoryWithAsyncAdapter createModelTokenEstimator
    createOpenAIExtractor createOpenAIMemoryManager createOpenAIMemoryTools createOpenAISummarizer createRegexExtractor
    createSQLiteAdapter createSQLiteAdapterWithEmbeddings createSessionId createStreamCollector createTiktokenEstimator derive
    detectWorkspace discover discoverAliasCandidates estimateTokens expandFromClusters exportBundle extractKnowledge
    extractRationale extractTemporalWindow formatBootstrapForPrompt formatClustersAsSection formatContextAsMessages
    formatContextForPrompt formatTurnsForSummarization getCoreMemory getCurationSummary getFactsAt getGraphReport getProfile
    importBundle isMemoryDomainError lintKnowledge mapCognitiveToKnowledgeClasses mapKnowledgeClassToCognitive noopLogger
    parseExtractionResponse parseSummarizerResponse prepareClaudeAgentInput prepareVercelAIInput processStreamingTurn
    promoteToKnowledge reflect reflectOnKnowledge refreshDocuments registerDerivationHandler resolveAliases resolveEffectiveConfig
    resolveMemoryManagerPreset runMaintenance searchCognitive searchEpisodes startHttpServer startMcpServer summarizeEpisode
    traverseAssociations unregisterDerivationHandler validateExtractedFacts widenScope withRetry workspaceIdFromGitRemote
    workspaceIdFromPath wrapClaudeAgentModel wrapSyncAdapter wrapVercelAIModel wrapWithMemory`,
  './summarizers/claude': 'createClaudeSummarizer',
  './summarizers/openai': 'createOpenAISummarizer',
  './summarizers/prompts': `
    EPISODIC_RECAP_PROMPT_VERSION EPISODIC_RECAP_SYSTEM_PROMPT EXTRACTION_PROMPT_VERSION EXTRACTION_SYSTEM_PROMPT
    REFLECT_SYNTHESIS_PROMPT_VERSION REFLECT_SYNTHESIS_SYSTEM_PROMPT SUMMARIZATION_PROMPT_VERSION SUMMARIZATION_SYSTEM_PROMPT
    formatTurnsForSummarization parseExtractionResponse parseSummarizerResponse`,
  './summarizers/extractor': 'createClaudeExtractor createOpenAIExtractor',
  './embeddings/openai': 'createOpenAIEmbeddingGenerator',
  './embeddings/voyage': 'createVoyageEmbeddingGenerator',
  './embeddings/local': 'createLocalEmbeddingGenerator',
  './embeddings/resilience': 'batchedGenerate createCachedEmbeddingGenerator withRetry',
  './adapters/postgres': 'createPostgresAdapter createPostgresEmbeddingAdapter',
  './server': 'createMcpServerHandler createServerContext startHttpServer startMcpServer',
  './server/http': 'TokenBucketLimiter parseApiKeyRegistryEnv startHttpServer',
  './server/mcp': 'MCP_TOOLS createMcpServerHandler startMcpServer',
  './experience': `
    compileExperience countTokensConservatively createExperienceLedger dreamOfConflicts findSuspectedLimits lessonId
    parseExperienceLedger readExperience renderExperience revokeInherited selectEssential`,
  './integrations/langchain': 'createLangChainMemoryBridge',
  './integrations/claude-agent': 'prepareClaudeAgentInput wrapClaudeAgentModel',
  './integrations/vercel-ai': 'prepareVercelAIInput wrapVercelAIModel',
};

const ADDED: Record<string, string> = {
  '.': `
    AdoptionInProgressError HistoryUnavailableError ProposalOnlyError SchemaUpgradeRequiredError UnsupportedAsyncTransactionError
    VOICES readStatement readUpgradeReport`,
  './adapters/postgres': 'migratePostgres widenPostgresColumns',
};

const { exports: entries } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { exports: Record<string, { import: string }> };

const names = (text = ''): string[] => text.split(/\s+/).filter(Boolean);

describe('public exports', { timeout: 60_000 }, () => {
  it('has the entries of 5.1.0', () => {
    expect(Object.keys(entries).sort()).toEqual(Object.keys(IN_5_1_0).sort());
  });

  it.each(Object.entries(entries))('%s exports the names of 5.1.0 and the listed new ones', async (entry, { import: built }) => {
    const module = (await import(built.replace('./dist/', '../').replace(/\.js$/, '.ts'))) as object;
    expect(Object.keys(module).sort()).toEqual([...names(IN_5_1_0[entry]), ...names(ADDED[entry])].sort());
  });
});
