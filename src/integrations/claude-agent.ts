import type { BeforeModelCallInput, MemoryRuntime } from '../core/runtime.js';

import { createClaudeMemoryTools, type ClaudeToolDefinition } from './claude-tools.js';
import {
  prepareModelInput,
  wrapModel,
  type ModelWrapOptions,
  type PreparedModelInput,
} from './wrap-model.js';

export interface ClaudeAgentPreparedInput extends PreparedModelInput {
  tools: ClaudeToolDefinition[];
}

export interface ClaudeAgentWrapOptions extends ModelWrapOptions {}

export async function prepareClaudeAgentInput(
  runtime: MemoryRuntime,
  input: string | BeforeModelCallInput,
): Promise<ClaudeAgentPreparedInput> {
  const prepared = await prepareModelInput(runtime, input);
  return { ...prepared, tools: createClaudeMemoryTools(runtime, runtime.manager).tools };
}

export function wrapClaudeAgentModel<TInput extends string | BeforeModelCallInput, TResult>(
  runtime: MemoryRuntime,
  modelCall: (prepared: ClaudeAgentPreparedInput) => Promise<TResult>,
  options: ClaudeAgentWrapOptions = {},
): (input: TInput) => Promise<{ result: TResult; responseText: string }> {
  return wrapModel(runtime, prepareClaudeAgentInput, modelCall, options);
}
