import { UNLABELLED_MCP, type Principal } from '../contracts/belief.js';
import { isMemoryDomainError } from '../contracts/errors.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { MemoryManager } from '../core/manager.js';
import { createMemoryRuntime, type MemoryRuntime } from '../core/runtime.js';
import { isNotFound } from './not-found.js';
import { OPERATIONS } from './operations/registry.js';
import {
  assertRunnable,
  fieldsOf,
  readParams,
  toolOf,
  type McpTool,
  type OperationSpec,
  type Snapshots,
} from './operations/types.js';
import {
  CALLER_VOICES,
  invalid,
  isRecord,
  parseScope,
  refuseSpeaker,
  requireEnum,
  RequestError,
  type CallerVoice,
} from './parsing.js';
import { resolveDiffEventCaps } from './serialization.js';
import { createHostedContext, type HostedMemoryConfig } from './server-context.js';
import { PACKAGE_VERSION } from './version.js';

export interface McpServerConfig extends HostedMemoryConfig {
  /**
   * Expose the full/admin MCP tool set. By default only the curated
   * "core" set (the daily drivers, <=25 tools) is advertised, keeping the tool
   * list inside LLM tool-selection comfort. Set to `true` — or the environment
   * variable `MEMORY_MCP_ADMIN_TOOLS=1`, or the `--admin-tools` CLI flag — to
   * advertise every tool. BREAKING (5.0.0): the default list shrank from 62 to
   * the core set. Other tools stay callable by name, except those of admin
   * operations and `preserveTrust` on a bundle import: they need this setting.
   */
  adminTools?: boolean;
  /**
   * Who speaks through this server. Defaults to `'person'`. Use `'model'` for an autonomous
   * agent: what it teaches then stays provisional. Env: `MEMORY_MCP_VOICE`.
   * @experimental
   */
  voice?: CallerVoice;
  /** The speaker's name in rulings and evidence. Env: `MEMORY_MCP_PRINCIPAL_ID`. @experimental */
  principalId?: string;
}

interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  /** For errors with a code: the same body as the HTTP server sends. */
  structuredContent?: { error: string; code: string };
}

type McpOperation = OperationSpec & { mcp: object };
const MCP_OPERATIONS = OPERATIONS.filter((op): op is McpOperation => op.mcp !== undefined);

/** Every tool, advertised or not. */
export const MCP_TOOLS: McpTool[] = MCP_OPERATIONS.map(toolOf);

function errorResult(message: string, code?: string): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
    ...(code ? { structuredContent: { error: message, code } } : {}),
  };
}

/** Snapshots of the runtime of each session. They go when the server lets go of its manager. */
function createRuntimeSnapshots(
  getSessionManager: (scope: string | MemoryScope, sessionId: string) => Promise<MemoryManager>,
): Snapshots {
  const runtimes = new WeakMap<MemoryManager, MemoryRuntime>();
  async function runtimeOf(scope: string | MemoryScope, sessionId: string): Promise<MemoryRuntime> {
    const manager = await getSessionManager(scope, sessionId);
    const runtime = runtimes.get(manager) ?? createMemoryRuntime(manager, { snapshotMode: true });
    runtimes.set(manager, runtime);
    return runtime;
  }
  const named = async (runtime: MemoryRuntime, sessionId: string) => {
    const snapshot = await runtime.currentSnapshot();
    return snapshot && { ...snapshot, sessionId };
  };
  return {
    async capture(scope, sessionId, { relevanceQuery }) {
      const runtime = await runtimeOf(scope, sessionId);
      await runtime.startSession(relevanceQuery);
      return named(runtime, sessionId);
    },
    async refresh(scope, sessionId, { relevanceQuery }) {
      const runtime = await runtimeOf(scope, sessionId);
      await runtime.refreshSnapshot(relevanceQuery);
      return named(runtime, sessionId);
    },
    async get(scope, sessionId) {
      return named(await runtimeOf(scope, sessionId), sessionId);
    },
  };
}

/**
 * Creates a standalone MCP server handler that exposes memory operations as tools.
 *
 * This function returns the tools list and a callTool dispatcher. It can be used
 * with any MCP transport (stdio, SSE, etc.).
 *
 * For a ready-to-run stdio server, use `startMcpServer()`.
 */
export function createMcpServerHandler(config: McpServerConfig = {}) {
  assertRunnable(MCP_OPERATIONS);
  const diffLimits = resolveDiffEventCaps(config.defaultDiffMaxEvents, config.maxDiffMaxEvents);
  const adminTools = config.adminTools ?? process.env.MEMORY_MCP_ADMIN_TOOLS === '1';
  const tools = MCP_OPERATIONS.filter(({ mcp }) => adminTools || mcp.core).map(toolOf);
  const operations = new Map(MCP_OPERATIONS.map((op) => [op.mcp.toolName, op]));
  const speaker: Principal = {
    id: config.principalId ?? (process.env.MEMORY_MCP_PRINCIPAL_ID || UNLABELLED_MCP.id),
    voice: requireEnum(
      config.voice ?? (process.env.MEMORY_MCP_VOICE || UNLABELLED_MCP.voice),
      CALLER_VOICES,
      'voice',
    ),
  };
  const server = createHostedContext(config);
  const snapshots = createRuntimeSnapshots(server.getSessionManager);

  function requireAdmin(what: string): void {
    if (!adminTools) throw new RequestError(403, `${what} needs the admin tools`, 'admin_tools_required');
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    try {
      const op = operations.get(name);
      if (!op) return errorResult(`Unknown tool: ${name}`);
      if (op.auth === 'admin') requireAdmin(name);
      refuseSpeaker(args);
      const scope = args.scope ? parseScope(args.scope) : (config.scope ?? 'default');
      const memory = await server.getManager(scope);
      const params = readParams(fieldsOf(op, 'mcp'), (field) => args[field.name], diffLimits);
      const call = { scope, speaker, reach: 'tenant' as const, server, snapshots, requireAdmin };
      const result = await op.run!(memory, params, call);
      const reply = op.reply?.mcp ? op.reply.mcp(result, params) : result;
      return { content: [{ type: 'text', text: JSON.stringify(reply, null, 2) }] };
    } catch (error) {
      if (error instanceof RequestError && error.code) return errorResult(error.message, error.code);
      if (isNotFound(error)) {
        return errorResult(`Error in ${name}: Not found`, 'resource_not_found');
      }
      if (isMemoryDomainError(error)) {
        return errorResult(`Error in ${name}: ${error.message}`, error.code);
      }
      return errorResult(`Error in ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { tools, callTool, manager: undefined, close: server.close };
}

/**
 * Starts a stdio-based MCP server.
 * This is the entry point for `npx memory-layer serve`.
 */
export async function startMcpServer(config: McpServerConfig = {}): Promise<void> {
  const handler = createMcpServerHandler(config);

  // MCP over stdio protocol
  const readline = await import('readline');
  const rl = readline.createInterface({ input: process.stdin });

  const send = (message: object) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };

  rl.on('line', async (line: string) => {
    try {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        const serverInfo = { name: 'memory-layer', version: PACKAGE_VERSION };
        send({
          id,
          result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo },
        });
      } else if (method === 'tools/list') {
        send({ id, result: { tools: handler.tools } });
      } else if (method === 'tools/call') {
        if (!isRecord(params)) invalid('Invalid tools/call params');
        const args = isRecord(params.arguments) ? params.arguments : {};
        send({ id, result: await handler.callTool(params.name as string, args) });
      } else if (id !== undefined) {
        send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (error) {
      const code = error instanceof RequestError ? -32602 : -32700;
      send({ id: null, error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
  });

  rl.on('close', async () => {
    await handler.close();
    process.exit(0);
  });
}

export type { McpTool, McpToolResult };
