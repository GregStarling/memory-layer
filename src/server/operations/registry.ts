/**
 * The operation table: everything the HTTP and MCP servers can do. `/healthz` and `/readyz` are
 * missing on purpose: they are answered before authentication.
 *
 * MCP clients see the tools in this order. No two paths of one method overlap.
 */
import { BELIEF_OPERATIONS } from './beliefs.js';
import { CONTEXT_OPERATIONS } from './context.js';
import { CURATION_OPERATIONS } from './curation.js';
import { ASSOCIATION_OPERATIONS, DISCOVERY_OPERATIONS } from './graph.js';
import { HISTORY_OPERATIONS, STREAM_CHANGES } from './history.js';
import { KNOWLEDGE_OPERATIONS } from './knowledge.js';
import { PLAYBOOK_OPERATIONS } from './playbooks.js';
import { RECALL_OPERATIONS } from './recall.js';
import { SESSION_OPERATIONS } from './sessions.js';
import type { OperationSpec } from './types.js';
import { UPKEEP_OPERATIONS } from './upkeep.js';
import { WORK_OPERATIONS } from './work.js';

export const OPERATIONS: readonly OperationSpec[] = [
  ...CONTEXT_OPERATIONS,
  ...HISTORY_OPERATIONS,
  ...KNOWLEDGE_OPERATIONS,
  ...WORK_OPERATIONS,
  STREAM_CHANGES,
  ...UPKEEP_OPERATIONS,
  ...RECALL_OPERATIONS,
  ...PLAYBOOK_OPERATIONS,
  ...ASSOCIATION_OPERATIONS,
  ...SESSION_OPERATIONS,
  ...DISCOVERY_OPERATIONS,
  ...CURATION_OPERATIONS,
  ...BELIEF_OPERATIONS,
];

function toolNames(where: (op: OperationSpec) => boolean): readonly string[] {
  return OPERATIONS.flatMap((op) => (op.mcp && where(op) ? [op.mcp.toolName] : []));
}

/** The MCP tool names in the default "core" set (daily drivers). */
export const CORE_MCP_TOOL_NAMES = toolNames((op) => op.mcp!.core);

/** Every MCP tool name declared by the registry (core + full/admin). */
export const ALL_MCP_TOOL_NAMES = toolNames(() => true);
