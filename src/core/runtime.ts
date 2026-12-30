import type { ContextReceipt } from '../contracts/belief.js';
import type { WorkItem } from '../contracts/types.js';
import type { Profile } from '../contracts/profile.js';
import {
  formatBootstrapForPrompt,
  formatContextAsMessages,
  type FormatOptions,
  type SessionBootstrap,
} from './formatter.js';
import type { MemoryManager } from './manager.js';
import type { MemoryContext } from './context.js';

export interface RuntimeWorkItemSuggestion {
  title: string;
  kind?: WorkItem['kind'];
  status?: WorkItem['status'];
  detail?: string;
}

export interface MemoryRuntimeOptions {
  format?: FormatOptions;
  inferWorkItems?: (input: {
    userInput: string;
    assistantOutput: string;
  }) => RuntimeWorkItemSuggestion[] | Promise<RuntimeWorkItemSuggestion[]>;
}

export interface SessionSnapshot {
  snapshotId: string;
  bootstrap: SessionBootstrap;
  context: MemoryContext;
  frozenAt: number;
  watermarkEventId: string | null;
  profile?: Profile | null;
}

export interface SnapshotRuntimeOptions extends MemoryRuntimeOptions {
  snapshotMode?: boolean;
}

export interface BeforeModelCallInput {
  input: string;
  relevanceQuery?: string;
  format?: FormatOptions;
  asOf?: number;
  includeProvisionalKnowledge?: boolean;
  includeDisputedKnowledge?: boolean;
  /** Include core memory bundle in the bootstrap prompt. */
  includeCoreMemory?: boolean;
  /** Include graph report summary in the bootstrap prompt. */
  includeGraphReport?: boolean;
  /** Tag filter for knowledge retrieval. */
  tags?: string[];
  /** Alias map override for this call. */
  aliasMap?: import('../contracts/aliases.js').AliasMap;
}

export interface BeforeModelCallResult {
  bootstrap: SessionBootstrap;
  context: MemoryContext;
  bootstrapPrompt: string;
  prompt: string;
  messages: Array<{ role: 'system'; content: string }>;
}

export interface AfterModelCallInput {
  userInput: string;
  assistantOutput: string;
  actors?: { user?: string; assistant?: string };
  workItems?: RuntimeWorkItemSuggestion[];
  /** That of the context the output was made of. @experimental */
  receipt?: ContextReceipt;
}

export interface SessionStart {
  bootstrap: SessionBootstrap;
  bootstrapPrompt: string;
}

export interface AfterModelCallResult {
  exchange: Awaited<ReturnType<MemoryManager['processExchange']>>;
  trackedWorkItems: WorkItem[];
}

export interface MemoryRuntime {
  /** The underlying manager, exposed for advanced integrations (episodic tools, playbooks). */
  manager: MemoryManager;
  startSession(relevanceQuery?: string, format?: FormatOptions): Promise<SessionStart>;
  resumeSession(relevanceQuery?: string, format?: FormatOptions): Promise<SessionStart>;
  beforeModelCall(input: string | BeforeModelCallInput): Promise<BeforeModelCallResult>;
  afterModelCall(input: AfterModelCallInput): Promise<AfterModelCallResult>;
  wrapModelCall(
    modelCall: (payload: BeforeModelCallResult) => Promise<string>,
    input: string | BeforeModelCallInput,
    actors?: AfterModelCallInput['actors'],
  ): Promise<AfterModelCallResult & { result: string; runtime: BeforeModelCallResult }>;
  refreshSnapshot(relevanceQuery?: string, format?: FormatOptions): Promise<SessionSnapshot | null>;
  getSnapshot(): SessionSnapshot | null;
  /** The snapshot, taken anew if something was ruled since. @experimental */
  currentSnapshot(): Promise<SessionSnapshot | null>;
}

function resolveRuntimeInput(input: string | BeforeModelCallInput): BeforeModelCallInput {
  return typeof input === 'string' ? { input } : input;
}

/**
 * Recursively deep-freeze a value so cached snapshots cannot be mutated
 * by downstream callers. Arrays and plain objects are walked; primitives
 * and already-frozen values are returned as-is.
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value as object)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export function createMemoryRuntime(
  manager: MemoryManager,
  options: SnapshotRuntimeOptions = {},
): MemoryRuntime {
  const snapshotMode = options.snapshotMode ?? false;
  let cachedSnapshot: SessionSnapshot | null = null;
  let capturedFor: string | undefined;
  let lastRulingId = 0;

  async function getBootstrapPayload(relevanceQuery?: string, format?: FormatOptions) {
    const { bootstrap } = snapshotMode
      ? await captureSnapshot(relevanceQuery)
      : { bootstrap: await manager.getSessionBootstrap(relevanceQuery) };
    const bootstrapPrompt = formatBootstrapForPrompt(bootstrap, format ?? options.format);
    return { bootstrap, bootstrapPrompt };
  }

  async function captureSnapshot(relevanceQuery?: string): Promise<SessionSnapshot> {
    // Read first: a ruling made meanwhile has to count as a later one.
    const rulingId = await manager.temporal.getLastRulingId();
    const captured = await manager.captureSnapshot(relevanceQuery);
    const snapshot: SessionSnapshot = {
      snapshotId: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      bootstrap: captured.bootstrap,
      // Recall answers one question. Frozen, it would be shown for every later one.
      context: { ...captured.context, recall: undefined },
      frozenAt: captured.frozenAt,
      watermarkEventId: captured.watermarkEventId,
      profile: captured.profile,
    };
    // Deep-freeze so callers can't mutate the cached snapshot's bootstrap,
    // context, or profile via returned references.
    cachedSnapshot = deepFreeze(structuredClone(snapshot));
    capturedFor = relevanceQuery;
    lastRulingId = rulingId;
    return cachedSnapshot;
  }

  async function currentSnapshot(): Promise<SessionSnapshot | null> {
    const isOld = cachedSnapshot && (await manager.temporal.getLastRulingId()) > lastRulingId;
    return isOld ? captureSnapshot(capturedFor) : cachedSnapshot;
  }

  function payloadOf(
    bootstrap: SessionBootstrap,
    context: MemoryContext,
    format: FormatOptions,
  ): BeforeModelCallResult {
    const bootstrapPrompt = formatBootstrapForPrompt(bootstrap, format);
    const messages = formatContextAsMessages(context, format);
    const prompt = [bootstrapPrompt, messages[0].content].filter(Boolean).join('\n\n');
    return { bootstrap, context, bootstrapPrompt, prompt, messages };
  }

  return {
    manager,

    startSession: getBootstrapPayload,
    resumeSession: getBootstrapPayload,

    async beforeModelCall(input) {
      const resolved = resolveRuntimeInput(input);
      const resolvedFormat = {
        ...(options.format ?? {}),
        ...(resolved.format ?? {}),
        includeProvisionalKnowledge:
          resolved.includeProvisionalKnowledge ??
          resolved.format?.includeProvisionalKnowledge ??
          options.format?.includeProvisionalKnowledge,
        includeDisputedKnowledge:
          resolved.includeDisputedKnowledge ??
          resolved.format?.includeDisputedKnowledge ??
          options.format?.includeDisputedKnowledge,
      };

      // Snapshot mode: return the frozen snapshot instead of refetching live state.
      // Live writes (afterModelCall) still persist to durable storage; only the
      // prompt-injected context is frozen for cache stability.
      //
      // A ruling thaws it: what was taken back may not stay in the prompt.
      //
      // If no snapshot has been captured yet (caller skipped startSession/
      // resumeSession), seed it lazily on first use so subsequent calls remain
      // stable.
      if (snapshotMode) {
        const { bootstrap, context } =
          (await currentSnapshot()) ??
          (await captureSnapshot(resolved.relevanceQuery ?? resolved.input));
        return payloadOf(bootstrap, context, resolvedFormat);
      }

      const question = resolved.relevanceQuery ?? resolved.input;
      const [bootstrap, context] = await Promise.all([
        resolved.asOf != null
          ? manager.getSessionBootstrapAt(resolved.asOf, question)
          : manager.getSessionBootstrap(question),
        resolved.asOf != null
          ? manager.getContextAt(resolved.asOf, question)
          : manager.getContext(question),
      ]);
      return payloadOf(bootstrap, context, resolvedFormat);
    },

    async afterModelCall(input) {
      const exchange = await manager.processExchange(
        input.userInput,
        input.assistantOutput,
        input.actors,
        input.receipt,
      );

      const inferred = options.inferWorkItems
        ? await options.inferWorkItems({
            userInput: input.userInput,
            assistantOutput: input.assistantOutput,
          })
        : [];
      const trackedWorkItems = await Promise.all(
        [...(input.workItems ?? []), ...inferred].map((item) =>
          manager.trackWorkItem(item.title, item.kind, item.status, item.detail),
        ),
      );

      return { exchange, trackedWorkItems };
    },

    async wrapModelCall(modelCall, input, actors) {
      const runtime = await this.beforeModelCall(input);
      const result = await modelCall(runtime);
      const resolved = resolveRuntimeInput(input);
      const after = await this.afterModelCall({
        userInput: resolved.input,
        assistantOutput: result,
        actors,
        receipt: runtime.context.receipt,
      });
      return { result, runtime, exchange: after.exchange, trackedWorkItems: after.trackedWorkItems };
    },

    async refreshSnapshot(relevanceQuery) {
      return snapshotMode ? captureSnapshot(relevanceQuery) : null;
    },

    currentSnapshot,

    getSnapshot() {
      return cachedSnapshot;
    },
  };
}
