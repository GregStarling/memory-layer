import type { MemoryManager } from '../core/manager.js';
import type { MemoryRuntime } from '../core/runtime.js';
import { invokeMemoryTool, renderMemoryTools } from './memory-tools.js';

interface ClaudeToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

const claudeTools = renderMemoryTools(
  ({ name, description, schema }): ClaudeToolDefinition => ({
    name,
    description,
    input_schema: schema,
  }),
);

export function createClaudeMemoryTools(runtime: MemoryRuntime, manager?: MemoryManager) {
  return {
    tools: claudeTools(manager),
    async invokeTool(name: string, args: Record<string, unknown>) {
      return invokeMemoryTool('Claude', runtime, manager, name, args);
    },
  };
}

export type { ClaudeToolDefinition };
