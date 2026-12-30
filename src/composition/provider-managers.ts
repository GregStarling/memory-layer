import type { EmbeddingGenerator } from '../contracts/embedding.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { EventHook, Logger } from '../contracts/observability.js';
import type {
  ContextPolicy,
  ExtractionPolicy,
  MaintenancePolicy,
  MonitorPolicy,
} from '../contracts/policy.js';
import type {
  ContextContract,
  ContextInvariant,
  ContextEscalationPolicy,
} from '../contracts/context-contract.js';
import type { MemoryEventEmitter } from '../core/events.js';
import {
  createSQLiteAdapter,
  createSQLiteAdapterWithEmbeddings,
} from '../adapters/sqlite/index.js';
import { createSessionId } from '../core/tokens.js';
import {
  createMemoryManager,
  type MemoryManager,
  type MemoryManagerConfig,
} from '../core/manager.js';
import {
  resolveMemoryManagerPreset,
  type MemoryManagerPreset,
} from './presets.js';
import {
  createClaudeExtractor,
  createOpenAIExtractor,
  type ProviderExtractorOptions,
} from '../summarizers/extractor.js';
import {
  createClaudeSummarizer,
  type ClaudeSummarizerOptions,
} from '../summarizers/claude.js';
import {
  createOpenAISummarizer,
  type OpenAISummarizerOptions,
} from '../summarizers/openai.js';

interface ProviderMemoryManagerBaseOptions {
  extractor?: (ProviderExtractorOptions & { enabled?: boolean }) | false;
  dbPath: string | ':memory:';
  scope: MemoryScope;
  sessionId?: string;
  preset?: MemoryManagerPreset;
  embeddingGenerator?: EmbeddingGenerator;
  logger?: Logger;
  onEvent?: EventHook;
  eventEmitter?: MemoryEventEmitter;
  redactText?: MemoryManagerConfig['redactText'];
  autoCompact?: boolean;
  autoExtract?: boolean;
  crossScopeLevel?: MemoryManagerConfig['crossScopeLevel'];
  contextContract?: ContextContract;
  contextContracts?: Record<string, ContextContract>;
  invariants?: ContextInvariant[];
  escalationPolicy?: ContextEscalationPolicy;
  monitorPolicy?: Partial<MonitorPolicy>;
  extractionPolicy?: Partial<ExtractionPolicy>;
  contextPolicy?: Partial<ContextPolicy>;
  maintenancePolicy?: Partial<MaintenancePolicy>;
  failurePolicy?: Partial<NonNullable<MemoryManagerConfig['failurePolicy']>>;
}

export interface ClaudeMemoryManagerOptions extends ProviderMemoryManagerBaseOptions {
  summarizer?: ClaudeSummarizerOptions;
}

export interface OpenAIMemoryManagerOptions extends ProviderMemoryManagerBaseOptions {
  summarizer?: OpenAISummarizerOptions;
}

/** Both presets use the same storage and policies. Only the two model calls differ. */
function createProviderManager<T>(
  options: ProviderMemoryManagerBaseOptions & { summarizer?: T },
  summarize: (options?: T) => NonNullable<MemoryManagerConfig['summarizer']>,
  extract: typeof createClaudeExtractor,
): MemoryManager {
  const preset = resolveMemoryManagerPreset(options.preset);
  const {
    dbPath,
    embeddingGenerator,
    extractor,
    scope,
    logger,
    onEvent,
    eventEmitter,
    redactText,
    contextContract,
    contextContracts,
    invariants,
    escalationPolicy,
  } = options;
  const hooks = { logger, onEvent };
  const withEmbeddings = embeddingGenerator
    ? createSQLiteAdapterWithEmbeddings(dbPath, hooks)
    : undefined;
  const adapter = withEmbeddings ?? createSQLiteAdapter(dbPath, hooks);
  const enabled = extractor !== false && extractor?.enabled !== false;

  return createMemoryManager({
    adapter,
    scope,
    sessionId: options.sessionId ?? createSessionId(scope),
    summarizer: summarize(options.summarizer),
    extractor: enabled ? extract(extractor) : undefined,
    embeddingGenerator,
    embeddingAdapter: withEmbeddings?.embeddings,
    logger,
    onEvent,
    eventEmitter,
    redactText,
    contextContract,
    contextContracts,
    invariants,
    escalationPolicy,
    monitorPolicy: {
      ...preset.monitorPolicy,
      ...options.monitorPolicy,
    },
    extractionPolicy: {
      ...preset.extractionPolicy,
      ...options.extractionPolicy,
    },
    contextPolicy: {
      ...preset.contextPolicy,
      ...options.contextPolicy,
    },
    maintenancePolicy: {
      ...preset.maintenancePolicy,
      ...options.maintenancePolicy,
    },
    autoCompact: options.autoCompact ?? preset.autoCompact,
    autoExtract: options.autoExtract ?? (enabled && preset.autoExtract),
    crossScopeLevel: options.crossScopeLevel ?? preset.crossScopeLevel,
    failurePolicy: {
      summarizer: 'retry_once',
      extractor: 'disable_auto_extract',
      ...options.failurePolicy,
    },
  });
}

export function createClaudeMemoryManager(
  options: ClaudeMemoryManagerOptions,
): MemoryManager {
  return createProviderManager(
    options,
    createClaudeSummarizer,
    createClaudeExtractor,
  );
}

export function createOpenAIMemoryManager(
  options: OpenAIMemoryManagerOptions,
): MemoryManager {
  return createProviderManager(
    options,
    createOpenAISummarizer,
    createOpenAIExtractor,
  );
}
