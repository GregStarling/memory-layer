import type {
  AfterModelCallInput,
  BeforeModelCallInput,
  MemoryRuntime,
  RuntimeWorkItemSuggestion,
} from '../core/runtime.js';
import type { FormatOptions } from '../core/formatter.js';

export interface PreparedModelInput {
  system?: string;
  messages: Array<{ role: string; content: string }>;
}

export interface ModelWrapOptions {
  mapInput?: (input: string | BeforeModelCallInput) => BeforeModelCallInput;
  mapOutput?: (result: unknown) => string;
  actors?: AfterModelCallInput['actors'];
  /**
   * When true, ensure a session snapshot is captured on first use so subsequent
   * `beforeModelCall` calls read from the frozen cache. Requires the underlying
   * runtime to be constructed with `snapshotMode: true`.
   */
  snapshotMode?: boolean;
  /** Point-in-time query (epoch seconds) for temporal context retrieval. */
  asOf?: number;
  /** Include provisional knowledge in context. */
  includeProvisionalKnowledge?: boolean;
  /** Include disputed knowledge in context. */
  includeDisputedKnowledge?: boolean;
  /** Format options for context rendering. */
  format?: FormatOptions;
  /** Work items to record after model call. */
  workItems?: RuntimeWorkItemSuggestion[];
  /** Include core memory bundle in bootstrap prompt. */
  includeCoreMemory?: boolean;
  /** Include graph report summary in bootstrap prompt. */
  includeGraphReport?: boolean;
  /** Tag filter for knowledge retrieval. */
  tags?: string[];
  /** Alias map override for this call. */
  aliasMap?: import('../contracts/aliases.js').AliasMap;
}

function toTextResult(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }
  if (result && typeof result === 'object') {
    if ('text' in result && typeof result.text === 'string') {
      return result.text;
    }
    if ('output_text' in result && typeof result.output_text === 'string') {
      return result.output_text;
    }
  }
  return String(result);
}

export async function prepareModelInput(
  runtime: MemoryRuntime,
  input: string | BeforeModelCallInput,
): Promise<PreparedModelInput> {
  const prepared = await runtime.beforeModelCall(input);
  const resolvedInput = typeof input === 'string' ? input : input.input;
  return {
    system: prepared.bootstrapPrompt,
    messages: [
      ...prepared.messages,
      { role: 'user', content: resolvedInput },
    ],
  };
}

export function wrapModel<TInput extends string | BeforeModelCallInput, TPrepared, TResult>(
  runtime: MemoryRuntime,
  prepare: (runtime: MemoryRuntime, input: BeforeModelCallInput) => Promise<TPrepared>,
  modelCall: (prepared: TPrepared) => Promise<TResult>,
  options: ModelWrapOptions,
): (input: TInput) => Promise<{ result: TResult; responseText: string }> {
  return async (input) => {
    const mapped = options.mapInput ? options.mapInput(input) : input;
    const call: BeforeModelCallInput = typeof mapped === 'string' ? { input: mapped } : mapped;
    const runtimeInput: BeforeModelCallInput = {
      ...call,
      asOf: call.asOf ?? options.asOf,
      includeProvisionalKnowledge: call.includeProvisionalKnowledge ?? options.includeProvisionalKnowledge,
      includeDisputedKnowledge: call.includeDisputedKnowledge ?? options.includeDisputedKnowledge,
      format: call.format ?? options.format,
      includeCoreMemory: call.includeCoreMemory ?? options.includeCoreMemory,
      includeGraphReport: call.includeGraphReport ?? options.includeGraphReport,
      tags: call.tags ?? options.tags,
      aliasMap: call.aliasMap ?? options.aliasMap,
    };
    if (options.snapshotMode && runtime.getSnapshot() == null) {
      await runtime.refreshSnapshot(runtimeInput.relevanceQuery);
    }
    const prepared = await prepare(runtime, runtimeInput);
    const result = await modelCall(prepared);
    const responseText = options.mapOutput ? options.mapOutput(result) : toTextResult(result);
    await runtime.afterModelCall({
      userInput: runtimeInput.input,
      assistantOutput: responseText,
      actors: options.actors,
      workItems: options.workItems,
    });
    return { result, responseText };
  };
}
