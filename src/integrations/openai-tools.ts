import type { MemoryManager } from '../core/manager.js';
import type { MemoryRuntime } from '../core/runtime.js';
import { invokeMemoryTool, renderMemoryTools } from './memory-tools.js';

interface OpenAIFunctionTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

const openAITools = renderMemoryTools(
  ({ name, description, schema }): OpenAIFunctionTool => ({
    type: 'function',
    function: { name, description, parameters: schema },
  }),
);

export function createOpenAIMemoryTools(runtime: MemoryRuntime, manager?: MemoryManager) {
  return {
    tools: openAITools(manager),
    async invokeTool(name: string, args: Record<string, unknown>) {
      return invokeMemoryTool('OpenAI', runtime, manager, name, args);
    },
  };
}

export type { OpenAIFunctionTool };
