import type { MemoryRuntime } from '../core/runtime.js';
import { invokeRuntimeTool, renderMemoryTools, type ToolSchema } from './memory-tools.js';

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolSchema;
}

const mcpTools = renderMemoryTools(
  ({ name, description, schema }): McpToolDefinition => ({
    name,
    description,
    inputSchema: schema,
  }),
);

export function createMemoryMcpAdapter(runtime: MemoryRuntime) {
  return {
    tools: mcpTools(),
    async callTool(name: string, args: Record<string, unknown>) {
      return invokeRuntimeTool('MCP', runtime, name, args);
    },
  };
}

export type { McpToolDefinition };
