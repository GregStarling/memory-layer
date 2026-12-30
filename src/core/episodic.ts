import { boundedLimit, limitFor } from '../adapters/shared/input.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type {
  EpisodeDetailLevel,
  EpisodeRecap,
  EpisodeSearchOptions,
  EpisodeSourceReference,
  EpisodeSummary,
  ReflectOptions,
  ReflectResult,
  SearchResult,
  Turn,
  WorkingMemory,
} from '../contracts/types.js';
import type { StructuredGenerationClient } from '../contracts/generation-client.js';
import {
  EPISODIC_RECAP_SYSTEM_PROMPT,
  REFLECT_SYNTHESIS_SYSTEM_PROMPT,
  formatTurnsForSummarization,
} from '../summarizers/prompts.js';
import { jsonIn } from './answers.js';
import { mergeTurnsById } from './manager-support.js';
import { readable } from './readable.js';
import { emitMemoryEvent, type TelemetryOptions } from './telemetry.js';

export interface EpisodicDeps {
  adapter: AsyncStorageAdapter;
  scope: MemoryScope;
  client: StructuredGenerationClient;
  /**
   * Optional telemetry hook. When provided, episodic operations emit
   * observability events for rejected LLM source references so operators
   * can correlate model-side drift over time.
   */
  telemetry?: TelemetryOptions;
}

interface SessionGroup {
  sessionId: string;
  turns: Turn[];
  workingMemories: WorkingMemory[];
}

function groupBySession(
  turns: Turn[],
  workingMemories: WorkingMemory[],
): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  const groupOf = (sessionId: string): SessionGroup => {
    const group = groups.get(sessionId) ?? {
      sessionId,
      turns: [],
      workingMemories: [],
    };
    groups.set(sessionId, group);
    return group;
  };
  for (const turn of turns) groupOf(turn.session_id).turns.push(turn);
  for (const wm of workingMemories)
    groupOf(wm.session_id).workingMemories.push(wm);
  return [...groups.values()];
}

/**
 * Return true if a unix-seconds timestamp falls within the inclusive
 * [start_at, end_at] window. Missing bounds mean open-ended on that side.
 */
function inTimeRange(
  createdAt: number,
  range: { start_at?: number; end_at?: number } | undefined,
): boolean {
  return !(
    createdAt < (range?.start_at ?? -Infinity) ||
    createdAt > (range?.end_at ?? Infinity)
  );
}

function buildSourceRefs(
  turns: Turn[],
  workingMemories: WorkingMemory[],
): EpisodeSourceReference[] {
  const sourceOf = (
    type: EpisodeSourceReference['type'],
    id: number,
    text: string,
  ) => ({
    type,
    id,
    excerpt: text.slice(0, 200),
  });
  return [
    ...turns.map(({ id, content }) => sourceOf('turn', id, content)),
    ...workingMemories.map(({ id, summary }) =>
      sourceOf('working_memory', id, summary),
    ),
  ];
}

const idsOf = (sources: EpisodeSourceReference[]): string =>
  `Available source IDs: ${JSON.stringify(sources.map(({ type, id }) => ({ type, id })))}`;

/** The working memory of a prompt, under its heading. */
export const summarySection = (workingMemories: WorkingMemory[]): string[] =>
  workingMemories.length > 0
    ? [
        '\nWorking memory summaries:',
        ...workingMemories.map((wm) => `[wm:${wm.id}] ${wm.summary}`),
      ]
    : [];

function buildDetailPrompt(detailLevel: EpisodeDetailLevel): string {
  switch (detailLevel) {
    case 'abstract':
      return 'Detail level: abstract. Return only objective and outcomes. Leave actions, artifacts, and unresolvedItems as empty arrays.';
    case 'overview':
      return 'Detail level: overview. Return objective, actions, and outcomes. Leave artifacts as empty array. Include unresolvedItems if any.';
    case 'full':
      return 'Detail level: full. Return all fields fully populated including artifacts and excerpts.';
  }
}

/**
 * The sources that a model names, of those that it was given; all that it was given if it names
 * none of them. What it names beside them is reported, so that operators can watch it drift. The
 * excerpts are ours, not the model's.
 */
function groundedSources(
  deps: EpisodicDeps,
  stage: 'recap' | 'reflect',
  named: unknown,
  given: EpisodeSourceReference[],
): EpisodeSourceReference[] {
  if (!Array.isArray(named)) return given;
  const byKey = new Map(
    given.map((source) => [`${source.type}:${source.id}`, source]),
  );
  const kept = new Set<EpisodeSourceReference>();
  for (const candidate of named) {
    if (!candidate || typeof candidate !== 'object') continue;
    const { type, id } = candidate as { type?: unknown; id?: unknown };
    if (type !== 'turn' && type !== 'knowledge' && type !== 'working_memory')
      continue;
    if (!Number.isInteger(id)) continue;
    const source = byKey.get(`${type}:${id}`);
    if (source) kept.add(source);
  }
  const rejectedCount = named.length - kept.size;
  if (rejectedCount > 0 || kept.size === 0) {
    emitMemoryEvent('manager', deps.scope, deps.telemetry, 0, {
      action: 'episodic_source_validation',
      stage,
      rejectedCount,
      advertisedCount: given.length,
      fellBackToServerSources: kept.size === 0,
    });
  }
  return kept.size > 0 ? [...kept] : given;
}

const textsIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : [];

function parseRecap(
  deps: EpisodicDeps,
  text: string,
  sources: EpisodeSourceReference[],
): EpisodeRecap {
  const raw = jsonIn(text, 'Episodic recall');
  const grounded = groundedSources(deps, 'recap', raw.sources, sources);
  return {
    objective: String(raw.objective ?? ''),
    actions: textsIn(raw.actions),
    outcomes: textsIn(raw.outcomes),
    artifacts: textsIn(raw.artifacts),
    unresolvedItems: textsIn(raw.unresolvedItems),
    sourceType:
      raw.sourceType === 'declarative' || raw.sourceType === 'mixed'
        ? raw.sourceType
        : 'episodic',
    sources: grounded,
  };
}

/**
 * The turns with words of the query, and the summaries of their sessions, along with the summaries
 * that contain the query themselves. Text search knows no time, so the window is applied to what it finds.
 */
async function matching(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  {
    query,
    limit = 10,
    timeRange,
  }: Pick<EpisodeSearchOptions, 'query' | 'limit' | 'timeRange'>,
): Promise<{ turnHits: SearchResult<Turn>[]; wmList: WorkingMemory[] }> {
  const hits = await adapter.searchTurns(scope, query, {
    limit: limitFor(boundedLimit(limit) * 5),
  });
  const turnHits = hits.filter(({ item }) =>
    inTimeRange(item.created_at, timeRange),
  );
  const sessions = [...new Set(turnHits.map(({ item }) => item.session_id))];
  const ofTurns = await Promise.all(
    sessions.map((session) =>
      adapter.getWorkingMemoryBySession(session, scope),
    ),
  );
  const others = timeRange
    ? await adapter.getWorkingMemoryByTimeRange(scope, timeRange)
    : await adapter.getActiveWorkingMemory(scope);
  const found = others.filter(
    ({ session_id: session, summary }) =>
      !sessions.includes(session) &&
      summary.toLowerCase().includes(query.toLowerCase()),
  );
  const wmList = [...ofTurns.flat(), ...found].filter((wm) =>
    inTimeRange(wm.created_at, timeRange),
  );
  return { turnHits, wmList };
}

export async function searchEpisodes(
  deps: EpisodicDeps,
  options: EpisodeSearchOptions,
): Promise<EpisodeSummary[]> {
  const { adapter, scope, client } = deps;
  const detailLevel = options.detailLevel ?? 'overview';
  const limit = options.limit ?? 10;

  const { turnHits, wmList } = await matching(
    readable(adapter),
    scope,
    options,
  );
  const groups = groupBySession(
    turnHits.map(({ item }) => item),
    wmList,
  );
  const summaries: EpisodeSummary[] = [];

  for (const group of groups.slice(0, limit)) {
    const { workingMemories } = group;
    let { turns } = group;
    if (workingMemories.length > 0) {
      const start = Math.min(...workingMemories.map((wm) => wm.turn_id_start));
      const end = Math.max(...workingMemories.map((wm) => wm.turn_id_end));
      const archived = await readable(adapter).getArchivedTurnRange(
        group.sessionId,
        start,
        end,
        scope,
      );
      // What was compacted is part of the session too.
      turns = mergeTurnsById(archived, turns);
    }

    const summary = await summarizeEpisode(deps, {
      turns,
      workingMemories,
      sessionId: group.sessionId,
      detailLevel,
      client,
    });
    summaries.push(summary);
  }

  return summaries;
}

interface SummarizeEpisodeInput {
  turns: Turn[];
  workingMemories: WorkingMemory[];
  sessionId: string;
  detailLevel: EpisodeDetailLevel;
  client: StructuredGenerationClient;
}

export async function summarizeEpisode(
  deps: EpisodicDeps,
  input: SummarizeEpisodeInput,
): Promise<EpisodeSummary> {
  const { turns, workingMemories, sessionId, detailLevel, client } = input;
  const sources = buildSourceRefs(turns, workingMemories);

  const userPrompt = [
    buildDetailPrompt(detailLevel),
    '',
    'Conversation turns:',
    formatTurnsForSummarization(turns),
    '',
    ...summarySection(workingMemories),
    '',
    idsOf(sources),
  ].join('\n');

  const responseText = await client.generate({
    systemPrompt: EPISODIC_RECAP_SYSTEM_PROMPT,
    userPrompt,
    maxTokens: 2048,
    expectedFormat: 'object',
  });

  const turnIds = turns.map((t) => t.id);
  return {
    sessionId,
    recap: parseRecap(deps, responseText, sources),
    detailLevel,
    turnRange: {
      start: turnIds.length > 0 ? Math.min(...turnIds) : 0,
      end: turnIds.length > 0 ? Math.max(...turnIds) : 0,
    },
    createdAt: Math.floor(Date.now() / 1000),
  };
}

export async function reflect(
  deps: EpisodicDeps,
  options: ReflectOptions,
): Promise<ReflectResult> {
  const { adapter, scope, client } = deps;
  const detailLevel = options.detailLevel ?? 'overview';
  const limit = options.limit ?? 10;
  const includeEpisodic = options.includeEpisodic !== false;

  const { turnHits, wmList } = includeEpisodic
    ? await matching(readable(adapter), scope, options)
    : { turnHits: [], wmList: [] };
  const turns = turnHits.map((h) => h.item);
  const hits =
    options.includeDeclarative !== false
      ? await adapter.searchKnowledge(scope, options.query, { limit })
      : [];
  const facts = hits.map((hit) => hit.item);

  const allSources: EpisodeSourceReference[] = [
    ...buildSourceRefs(turns, wmList),
    ...facts.map(({ id, fact }) => ({
      type: 'knowledge' as const,
      id,
      excerpt: fact,
    })),
  ];
  const contextParts = [
    ...(turns.length > 0
      ? [
          'Episodic memory (conversation turns):',
          formatTurnsForSummarization(turns),
        ]
      : []),
    ...summarySection(wmList),
    ...(facts.length > 0
      ? [
          '\nDeclarative memory (trusted knowledge):',
          ...facts.map(
            (k) =>
              `[knowledge:${k.id}] (${k.knowledge_state}, trust=${k.trust_score}) ${k.fact}`,
          ),
        ]
      : []),
  ];
  const hasEpisodic = turns.length > 0 || wmList.length > 0;

  // Gather episode summaries for context
  const episodes = includeEpisodic
    ? await searchEpisodes(deps, {
        query: options.query,
        detailLevel,
        limit: Math.min(limit, 5),
        timeRange: options.timeRange,
      })
    : [];

  const userPrompt = [
    `Query: ${options.query}`,
    buildDetailPrompt(detailLevel),
    '',
    ...contextParts,
    '',
    idsOf(allSources),
  ].join('\n');

  const responseText = await client.generate({
    systemPrompt: REFLECT_SYNTHESIS_SYSTEM_PROMPT,
    userPrompt,
    maxTokens: 2048,
    expectedFormat: 'object',
  });

  const raw = jsonIn(responseText, 'Episodic recall');
  const grounded = groundedSources(deps, 'reflect', raw.sources, allSources);
  return {
    synthesis: String(raw.synthesis ?? ''),
    sourceType:
      facts.length === 0 ? 'episodic' : hasEpisodic ? 'mixed' : 'declarative',
    sources: grounded,
    episodes,
    detailLevel,
  };
}
