import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { createMemoryManager, type MemoryManager } from '../core/manager.js';
import { createMemoryRuntime, type MemoryRuntime } from '../core/runtime.js';
import { prepareClaudeAgentInput, wrapClaudeAgentModel } from '../integrations/claude-agent.js';
import { createClaudeMemoryTools } from '../integrations/claude-tools.js';
import { createLangChainMemoryBridge } from '../integrations/langchain.js';
import { createMemoryMcpAdapter } from '../integrations/mcp.js';
import { createOpenAIMemoryTools } from '../integrations/openai-tools.js';
import { prepareVercelAIInput, wrapVercelAIModel } from '../integrations/vercel-ai.js';
import { ValidationError } from '../contracts/errors.js';
import type { StorageAdapter } from '../contracts/storage.js';
import { makeScope } from './test-helpers.js';

describe('protocol integrations', () => {
  let adapter: StorageAdapter;

  beforeEach(() => {
    adapter = createSQLiteAdapter(':memory:');
  });

  afterEach(() => {
    adapter.close();
  });

  it('exposes MCP tool definitions and handlers', async () => {
    const manager = createMemoryManager({
      adapter,
      scope: makeScope(),
      sessionId: 'session-1',
      summarizer: async () => ({
        summary: 'summary',
        key_entities: [],
        topic_tags: [],
      }),
      autoCompact: false,
    });
    const mcp = createMemoryMcpAdapter(createMemoryRuntime(manager));

    expect(mcp.tools.map((tool) => tool.name)).toContain('memory_prepare_call');
    const result = await mcp.callTool('memory_prepare_call', {
      input: 'remember sqlite',
    });
    expect(result).toHaveProperty('prompt');
    await manager.close();
  });

  it('exposes OpenAI and Claude compatible tool definitions', async () => {
    const manager = createMemoryManager({
      adapter,
      scope: makeScope(),
      sessionId: 'session-1',
      summarizer: async () => ({
        summary: 'summary',
        key_entities: [],
        topic_tags: [],
      }),
      autoCompact: false,
    });
    const runtime = createMemoryRuntime(manager);
    const openai = createOpenAIMemoryTools(runtime);
    const claude = createClaudeMemoryTools(runtime);

    expect(openai.tools[0]?.type).toBe('function');
    expect(claude.tools[0]?.name).toBe('memory_start_session');
    const result = await openai.invokeTool('memory_commit_call', {
      userInput: 'hello',
      assistantOutput: 'hi',
    });
    expect(result).toHaveProperty('exchange');
    await manager.close();
  });

  it('wraps Claude-style model calls with prompt preparation and persistence', async () => {
    const manager = createMemoryManager({
      adapter,
      scope: makeScope(),
      sessionId: 'session-1',
      summarizer: async () => ({
        summary: 'summary',
        key_entities: [],
        topic_tags: [],
      }),
      autoCompact: false,
    });
    const runtime = createMemoryRuntime(manager);
    const prepared = await prepareClaudeAgentInput(runtime, 'Remember deployment constraints');

    expect(prepared.tools.some((tool) => tool.name === 'memory_prepare_call')).toBe(true);
    expect(prepared.messages.at(-1)?.content).toBe('Remember deployment constraints');

    const wrapped = wrapClaudeAgentModel(runtime, async () => ({
      text: 'I will keep the deployment constraints in memory.',
    }));
    const result = await wrapped('Remember deployment constraints');

    expect(result.responseText).toContain('deployment constraints');
    const context = await manager.getContext('deployment constraints');
    expect(context.activeTurns.some((turn) => turn.content.includes('deployment constraints'))).toBe(true);
    await manager.close();
  });

  it('bridges to langchain-style memory methods', async () => {
    const manager = createMemoryManager({
      adapter,
      scope: makeScope(),
      sessionId: 'session-1',
      summarizer: async () => ({
        summary: 'summary',
        key_entities: [],
        topic_tags: [],
      }),
      autoCompact: false,
    });
    const bridge = createLangChainMemoryBridge(manager);

    await bridge.saveContext(
      { input: 'Remember weekly summaries.' },
      { output: 'I will keep weekly summaries in memory.' },
    );

    const variables = await bridge.loadMemoryVariables({ input: 'weekly summaries' });

    expect(variables.history).toContain('Remember weekly summaries.');
    expect(variables.context).toContain('weekly summaries');
    await manager.close();
  });

  it('wraps vercel-ai style model calls with memory persistence', async () => {
    const manager = createMemoryManager({
      adapter,
      scope: makeScope(),
      sessionId: 'session-1',
      summarizer: async () => ({
        summary: 'summary',
        key_entities: [],
        topic_tags: [],
      }),
      autoCompact: false,
    });
    const runtime = createMemoryRuntime(manager);
    const prepared = await prepareVercelAIInput(runtime, 'Track deploy windows');

    expect(prepared.messages.at(-1)?.content).toBe('Track deploy windows');

    const wrapped = wrapVercelAIModel(runtime, async () => ({
      text: 'Deploy during the maintenance window.',
    }));
    const result = await wrapped('Track deploy windows');

    expect(result.responseText).toContain('maintenance window');
    const context = await manager.getContext('maintenance window');
    expect(context.activeTurns.some((turn) => turn.content.includes('maintenance window'))).toBe(true);
    await manager.close();
  });

  it('rejects unknown tool names with a typed ValidationError', async () => {
    const manager = createMemoryManager({
      adapter,
      scope: makeScope(),
      sessionId: 'session-1',
      summarizer: async () => ({ summary: 'summary', key_entities: [], topic_tags: [] }),
      autoCompact: false,
    });
    const runtime = createMemoryRuntime(manager);
    const mcp = createMemoryMcpAdapter(runtime);
    const openai = createOpenAIMemoryTools(runtime);
    const claude = createClaudeMemoryTools(runtime);

    await expect(mcp.callTool('memory_does_not_exist', {})).rejects.toBeInstanceOf(ValidationError);
    await expect(openai.invokeTool('memory_does_not_exist', {})).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(claude.invokeTool('memory_does_not_exist', {})).rejects.toBeInstanceOf(
      ValidationError,
    );
    await manager.close();
  });
});

/** A runtime and manager that only note what reaches them, so the recording does not depend on core. */
function fakes(log: unknown[], snapshot: unknown = null) {
  const note =
    (method: string, result: object = { method }) =>
    async (...args: unknown[]) => {
      log.push([method, ...args]);
      return result;
    };
  const manager = {
    searchEpisodes: note('searchEpisodes'),
    summarizeEpisode: note('summarizeEpisode'),
    reflect: note('reflect'),
    searchCognitive: note('searchCognitive'),
  } as unknown as MemoryManager;
  const runtime = {
    manager,
    startSession: note('startSession'),
    beforeModelCall: note('beforeModelCall', {
      bootstrapPrompt: 'remembered',
      messages: [{ role: 'user', content: 'earlier' }],
    }),
    afterModelCall: note('afterModelCall'),
    getSnapshot: () => snapshot,
    refreshSnapshot: note('refreshSnapshot'),
  } as unknown as MemoryRuntime;
  return { runtime, manager };
}

/** JSON drops `undefined`, and passing it differs from passing nothing. */
const plain = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (_key, entry) => (entry === undefined ? '<undefined>' : entry)));

function surfaces(runtime: MemoryRuntime, manager: MemoryManager) {
  const mcp = createMemoryMcpAdapter(runtime);
  return {
    claude: createClaudeMemoryTools(runtime),
    'claude with manager': createClaudeMemoryTools(runtime, manager),
    openai: createOpenAIMemoryTools(runtime),
    'openai with manager': createOpenAIMemoryTools(runtime, manager),
    mcp: { tools: mcp.tools, invokeTool: mcp.callTool },
  };
}

const VALID_ARGS = {
  relevanceQuery: 'deploys',
  input: 'next step',
  userInput: 'hello',
  assistantOutput: 'hi',
  query: 'sqlite',
  sessionId: 'session-1',
  detailLevel: 'full',
  limit: 3,
  includeEpisodic: false,
  includeDeclarative: true,
  types: ['semantic'],
  minimumTrustScore: 0.5,
  activeOnly: false,
  timeRange: { start_at: 1, end_at: 2 },
};

const ARGUMENTS: Record<string, unknown> = {
  valid: VALID_ARGS,
  empty: {},
  'all null': Object.fromEntries(Object.keys(VALID_ARGS).map((key) => [key, null])),
  'wrong types': {
    relevanceQuery: 5,
    input: 5,
    userInput: false,
    assistantOutput: {},
    query: ['a', 'b'],
    sessionId: 12,
    detailLevel: 'bogus',
    limit: '3',
    includeEpisodic: 'yes',
    includeDeclarative: 0,
    types: 'semantic',
    minimumTrustScore: '1',
    activeOnly: 1,
    timeRange: 'yesterday',
  },
  'end only': { timeRange: { end_at: 2 } },
  'text times': { timeRange: { start_at: '1', end_at: '2' } },
  null: null,
  missing: undefined,
};

async function recordTools() {
  const log: unknown[] = [];
  const { runtime, manager } = fakes(log);
  const all = surfaces(runtime, manager);
  const names = createClaudeMemoryTools(runtime, manager).tools.map((tool) => tool.name);
  const recorded: Record<string, unknown> = {};
  for (const [surface, { tools, invokeTool }] of Object.entries(all)) {
    recorded[surface] = tools;
    const listed = new Set(tools.map((tool) => ('function' in tool ? tool.function.name : tool.name)));
    for (const name of [...names, 'memory_does_not_exist', 'toString']) {
      for (const [label, args] of Object.entries(ARGUMENTS)) {
        recorded[`${surface} ${name} ${label}`] = await invokeTool(
          name,
          args as Record<string, unknown>,
        ).then(
          (result) => ({ calls: log.splice(0), result }),
          (error: Error) => ({
            calls: log.splice(0),
            error: `${error.constructor.name}: ${error.message}`,
          }),
        );
        // An unlisted name is refused before its arguments are looked at.
        if (!listed.has(name)) break;
      }
    }
  }
  return plain(recorded);
}

const WRAP_OPTIONS = {
  actors: { user: { actor_kind: 'human', actor_id: 'u1' } },
  workItems: [{ title: 'follow up' }],
  asOf: 10,
  includeProvisionalKnowledge: true,
  includeDisputedKnowledge: false,
  format: { includeCitations: true },
  includeCoreMemory: true,
  includeGraphReport: false,
  tags: ['ops'],
  aliasMap: { db: ['database'] },
};

/** Each run is the wrapped input, the options, what the model returns and any held snapshot. */
const WRAP_RUNS: Record<string, [unknown, object, unknown?, unknown?]> = {
  'no options': ['hi', {}, { text: 'from text' }],
  'every option': ['hi', WRAP_OPTIONS, { output_text: 'from output_text' }],
  'input wins over options': [
    { input: 'hi', relevanceQuery: 'q', asOf: 1, includeProvisionalKnowledge: false, tags: [] },
    WRAP_OPTIONS,
    'a string',
  ],
  'null yields to the option': [{ input: 'hi', asOf: null, tags: null }, WRAP_OPTIONS, { text: 5 }],
  mapped: ['hi', { mapInput: () => ({ input: 'mapped' }), mapOutput: () => 'reply' }, null],
  'snapshot taken': [{ input: 'hi', relevanceQuery: 'q' }, { snapshotMode: true }, 42],
  'snapshot held': ['hi', { snapshotMode: true }, 'ok', {}],
};

async function recordWrappers() {
  const recorded: Record<string, unknown> = {};
  for (const [agent, prepare, wrap] of [
    ['claude agent', prepareClaudeAgentInput, wrapClaudeAgentModel],
    ['vercel ai', prepareVercelAIInput, wrapVercelAIModel],
  ] as const) {
    recorded[`${agent} prepared`] = await prepare(fakes([]).runtime, { input: 'hi' });
    for (const [label, [input, options, reply, snapshot]] of Object.entries(WRAP_RUNS)) {
      const calls: unknown[] = [];
      const wrapped = wrap(
        fakes(calls, snapshot).runtime,
        async (prepared: unknown) => {
          calls.push(['model', prepared]);
          return reply;
        },
        options,
      );
      recorded[`${agent} ${label}`] = { returned: await wrapped(input as string), calls };
    }
  }
  return plain(recorded);
}

describe('integrations behave as recorded from 5.1.0', () => {
  const recorded = JSON.parse(
    readFileSync(new URL('./fixtures/integrations-5.1.0.json', import.meta.url), 'utf8'),
  );

  it('lists and dispatches every tool the same way, malformed arguments included', async () => {
    expect(await recordTools()).toStrictEqual(recorded.tools);
  });

  it('prepares and persists wrapped model calls the same way', async () => {
    expect(await recordWrappers()).toStrictEqual(recorded.wrappers);
  });

  it('keeps one provider\'s tool objects apart from another\'s', () => {
    const { runtime, manager } = fakes([]);
    const claude = createClaudeMemoryTools(runtime, manager).tools;
    const openai = createOpenAIMemoryTools(runtime, manager).tools;
    const mcp = createMemoryMcpAdapter(runtime).tools;

    expect(claude[0]?.input_schema).not.toBe(openai[0]?.function.parameters);
    expect(claude[0]?.input_schema).not.toBe(mcp[0]?.inputSchema);
    expect(openai[0]?.function.parameters).not.toBe(mcp[0]?.inputSchema);
  });
});
