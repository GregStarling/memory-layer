import type { MemoryManager } from '../core/manager.js';
import type { MemoryRuntime } from '../core/runtime.js';
import { ValidationError } from '../contracts/errors.js';
import { EPISODE_DETAIL_LEVELS } from '../contracts/types.js';
import type {
  EpisodeDetailLevel,
  TimeRange,
} from '../contracts/types.js';
import {
  COGNITIVE_MEMORY_TYPES,
  type CognitiveMemoryType,
} from '../contracts/cognitive.js';

export type ToolSchema = {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
};

interface ToolDefinition {
  name: string;
  description: string;
  schema: ToolSchema;
}

type ToolArgs = Record<string, unknown>;

interface MemoryTool<Target> extends ToolDefinition {
  run: (target: Target, args: ToolArgs) => unknown;
}

const asString = (raw: unknown) =>
  typeof raw === 'string' ? raw : undefined;
const asNumber = (raw: unknown) =>
  typeof raw === 'number' ? raw : undefined;
const asBoolean = (raw: unknown) =>
  typeof raw === 'boolean' ? raw : undefined;
const asDetailLevel = (raw: unknown) =>
  (raw as EpisodeDetailLevel) ?? undefined;

function asTimeRange(raw: unknown): TimeRange | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { start_at, end_at } = raw as {
    start_at?: unknown;
    end_at?: unknown;
  };
  const range = {
    start_at: asNumber(start_at),
    end_at: asNumber(end_at),
  };
  if (range.start_at === undefined && range.end_at === undefined)
    return undefined;
  return range as TimeRange;
}

const detailLevelSchema = (description: string) => ({
  type: 'string',
  enum: EPISODE_DETAIL_LEVELS,
  description,
});

const RUNTIME_TOOLS = [
  {
    name: 'memory_start_session',
    description: 'Load bootstrap memory for a new or resumed session.',
    schema: {
      type: 'object',
      properties: {
        relevanceQuery: { type: 'string' },
      },
    },
    run: (runtime, args) =>
      runtime.startSession(asString(args.relevanceQuery)),
  },
  {
    name: 'memory_prepare_call',
    description: 'Prepare prompt-ready memory before a model call.',
    schema: {
      type: 'object',
      properties: {
        input: { type: 'string' },
        relevanceQuery: { type: 'string' },
      },
      required: ['input'],
    },
    run: (runtime, args) =>
      runtime.beforeModelCall({
        input: String(args.input ?? ''),
        relevanceQuery: asString(args.relevanceQuery),
      }),
  },
  {
    name: 'memory_commit_call',
    description:
      'Commit the completed user and assistant exchange to memory.',
    schema: {
      type: 'object',
      properties: {
        userInput: { type: 'string' },
        assistantOutput: { type: 'string' },
      },
      required: ['userInput', 'assistantOutput'],
    },
    run: (runtime, args) =>
      runtime.afterModelCall({
        userInput: String(args.userInput ?? ''),
        assistantOutput: String(args.assistantOutput ?? ''),
      }),
  },
] satisfies MemoryTool<MemoryRuntime>[];

const MANAGER_TOOLS = [
  {
    name: 'memory_search_episodes',
    description:
      'Search episodic memory for past session activity. Returns structured episode summaries grouped by session.',
    schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural-language search query.',
        },
        detailLevel: detailLevelSchema(
          'Amount of detail: abstract (objective+outcomes), overview (+actions), full (+artifacts+excerpts). Defaults to overview.',
        ),
        limit: {
          type: 'number',
          description: 'Max episodes to return.',
        },
        timeRange: {
          type: 'object',
          description:
            'Restrict episodes to a time window (unix seconds).',
          properties: {
            start_at: {
              type: 'number',
              description: 'Inclusive lower bound (unix seconds).',
            },
            end_at: {
              type: 'number',
              description: 'Inclusive upper bound (unix seconds).',
            },
          },
        },
      },
      required: ['query'],
    },
    run: (manager, args) =>
      manager.searchEpisodes({
        query: String(args.query ?? ''),
        detailLevel: asDetailLevel(args.detailLevel),
        limit: asNumber(args.limit),
        timeRange: asTimeRange(args.timeRange),
      }),
  },
  {
    name: 'memory_summarize_episode',
    description:
      'Produce a structured recap of a specific session at the requested detail level.',
    schema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'The session to summarize.',
        },
        detailLevel: detailLevelSchema(
          'Detail level for the recap. Defaults to overview.',
        ),
      },
      required: ['sessionId'],
    },
    run: (manager, args) =>
      manager.summarizeEpisode(String(args.sessionId ?? ''), {
        detailLevel: asDetailLevel(args.detailLevel),
      }),
  },
  {
    name: 'memory_reflect',
    description:
      'Synthesize a cross-memory reflection that combines episodic and declarative knowledge with source attribution.',
    schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The question or topic to reflect on.',
        },
        detailLevel: detailLevelSchema(
          'Detail level for episode summaries in the reflection.',
        ),
        includeEpisodic: {
          type: 'boolean',
          description:
            'Include episodic memory in reflection. Defaults to true.',
        },
        includeDeclarative: {
          type: 'boolean',
          description:
            'Include declarative knowledge in reflection. Defaults to true.',
        },
        limit: {
          type: 'number',
          description: 'Max source items to consider.',
        },
        timeRange: {
          type: 'object',
          description:
            'Restrict evidence to a time window (unix seconds).',
          properties: {
            start_at: { type: 'number' },
            end_at: { type: 'number' },
          },
        },
      },
      required: ['query'],
    },
    run: (manager, args) =>
      manager.reflect({
        query: String(args.query ?? ''),
        detailLevel: asDetailLevel(args.detailLevel),
        includeEpisodic: asBoolean(args.includeEpisodic),
        includeDeclarative: asBoolean(args.includeDeclarative),
        limit: asNumber(args.limit),
        timeRange: asTimeRange(args.timeRange),
      }),
  },
  {
    name: 'memory_search_cognitive',
    description:
      'Search memory using the cognitive taxonomy (episodic, semantic, procedural, working). Returns results grouped by cognitive type.',
    schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural-language search query.',
        },
        types: {
          type: 'array',
          items: { type: 'string', enum: COGNITIVE_MEMORY_TYPES },
          description:
            'Cognitive memory types to include. Defaults to all.',
        },
        limit: {
          type: 'number',
          description: 'Max results to return.',
        },
        minimumTrustScore: {
          type: 'number',
          description: 'Minimum trust score threshold (0-1).',
        },
        activeOnly: {
          type: 'boolean',
          description: 'Only return active memories. Defaults to true.',
        },
      },
      required: ['query'],
    },
    run: (manager, args) =>
      manager.searchCognitive({
        query: String(args.query ?? ''),
        types: Array.isArray(args.types)
          ? (args.types as CognitiveMemoryType[])
          : undefined,
        limit: asNumber(args.limit),
        minimumTrustScore: asNumber(args.minimumTrustScore),
        activeOnly: asBoolean(args.activeOnly),
      }),
  },
] satisfies MemoryTool<MemoryManager>[];

/**
 * Renders the tool list once in a provider's shape. Every provider gets its own
 * schema objects, so a host that edits one provider's tools leaves the others alone.
 */
export function renderMemoryTools<T>(
  render: (tool: ToolDefinition) => T,
): (manager?: MemoryManager) => T[] {
  const renderAll = (tools: ToolDefinition[]) =>
    tools.map(({ name, description, schema }) =>
      render({ name, description, schema: structuredClone(schema) }),
    );
  const runtimeTools = renderAll(RUNTIME_TOOLS);
  const managerTools = renderAll(MANAGER_TOOLS);
  return (manager) => [
    ...runtimeTools,
    ...(manager ? managerTools : []),
  ];
}

export async function invokeRuntimeTool(
  provider: string,
  runtime: MemoryRuntime,
  name: string,
  args: ToolArgs,
) {
  const tool = RUNTIME_TOOLS.find(
    (candidate) => candidate.name === name,
  );
  if (tool) return tool.run(runtime, args);
  throw new ValidationError(
    `Unknown ${provider} memory tool '${name}'`,
  );
}

export async function invokeMemoryTool(
  provider: string,
  runtime: MemoryRuntime,
  manager: MemoryManager | undefined,
  name: string,
  args: ToolArgs,
) {
  const tool = MANAGER_TOOLS.find(
    (candidate) => candidate.name === name,
  );
  return manager && tool
    ? tool.run(manager, args)
    : invokeRuntimeTool(provider, runtime, name, args);
}
