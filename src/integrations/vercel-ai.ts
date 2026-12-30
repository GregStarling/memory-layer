import type { BeforeModelCallInput, MemoryRuntime } from '../core/runtime.js';

import {
  prepareModelInput,
  wrapModel,
  type ModelWrapOptions,
  type PreparedModelInput,
} from './wrap-model.js';

export interface VercelAIPreparedInput extends PreparedModelInput {}

export interface VercelAIWrapOptions extends ModelWrapOptions {}

export async function prepareVercelAIInput(
  runtime: MemoryRuntime,
  input: string | BeforeModelCallInput,
): Promise<VercelAIPreparedInput> {
  return prepareModelInput(runtime, input);
}

export function wrapVercelAIModel<TInput extends string | BeforeModelCallInput, TResult>(
  runtime: MemoryRuntime,
  modelCall: (prepared: VercelAIPreparedInput) => Promise<TResult>,
  options: VercelAIWrapOptions = {},
): (input: TInput) => Promise<{ result: TResult; responseText: string }> {
  return wrapModel(runtime, prepareVercelAIInput, modelCall, options);
}
