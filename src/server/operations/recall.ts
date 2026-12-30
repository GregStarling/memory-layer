import { COGNITIVE_MEMORY_TYPES, type CognitiveMemoryType } from '../../contracts/cognitive.js';
import { PROFILE_SECTIONS, PROFILE_VIEWS } from '../../contracts/profile.js';
import { EPISODE_DETAIL_LEVELS } from '../../contracts/types.js';
import { searchText } from './knowledge.js';
import {
  blank,
  count,
  csvOf,
  limit,
  list,
  listOf,
  named,
  number,
  oneOf,
  queryFlag,
  requiredText,
  timeRange,
  timestamp,
  trimmedCsv,
  truthy,
  renamed,
} from './params.js';
import { operation } from './types.js';


const detailLevel = (description: string) => ({
  http: blank(oneOf(EPISODE_DETAIL_LEVELS, description)),
  mcp: oneOf(EPISODE_DETAIL_LEVELS, description),
});
const minimumTrustScore = number('Minimum trust score filter', { min: 0, max: 1 });

export const RECALL_OPERATIONS = [
  operation({
    name: 'searchEpisodes',
    http: { method: 'GET', path: '/v1/episodes' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_search_episodes',
      core: true,
      description:
        'Search episodic memory for past sessions matching a query. Returns structured recaps with objectives, actions, outcomes, and unresolved items.',
    },
    params: {
      query: searchText('Search query'),
      detailLevel: {
        http: named('detail', detailLevel('Detail level for results (default: overview)').http),
        mcp: detailLevel('Detail level for results (default: overview)').mcp,
      },
      limit: limit('Max results (default: 10)'),
      timeRange: { mcp: timeRange('Optional time range filter') },
      start_at: { http: timestamp('Unix timestamp lower bound') },
      end_at: { http: timestamp('Unix timestamp upper bound') },
    },
    run: async (memory, { timeRange: range, start_at, end_at, ...options }) => ({
      episodes: await memory.curation.searchEpisodes({
        ...options,
        timeRange: start_at === undefined && end_at === undefined ? range : { start_at, end_at },
      }),
    }),
  }),
  operation({
    name: 'summarizeEpisode',
    http: { method: 'POST', path: '/v1/episodes/summarize' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_summarize_episode',
      core: false,
      description: 'Summarize a specific session into a structured episodic recap.',
    },
    params: {
      sessionId: renamed('session_id', requiredText('Session ID to summarize')),
      detailLevel: detailLevel('Detail level (default: overview)'),
    },
    run: (memory, { sessionId, ...options }) =>
      memory.curation.summarizeEpisode(sessionId, options),
    reply: { http: (episode) => ({ episode }) },
  }),
  operation({
    name: 'reflect',
    http: { method: 'POST', path: '/v1/reflect' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_reflect',
      core: true,
      description:
        'Synthesize an answer from episodic and declarative memory. Returns a coherent synthesis with source attribution.',
    },
    params: {
      query: requiredText('Reflection query'),
      detailLevel: detailLevel('Detail level (default: overview)'),
      includeEpisodic: truthy('Include episodic memory (default: true)'),
      includeDeclarative: truthy('Include declarative memory (default: true)'),
      limit: { http: count('Max sources (default: 10)'), mcp: limit('Max sources (default: 10)') },
      timeRange: timeRange('Optional time range filter'),
    },
    run: (memory, options) => memory.reflect(options),
  }),
  operation({
    name: 'searchCognitive',
    http: { method: 'GET', path: '/v1/memory' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_search_cognitive',
      core: false,
      description:
        'Search memory using the cognitive taxonomy (episodic, semantic, procedural, working). Returns results grouped by cognitive type.',
    },
    params: {
      query: searchText('Search query'),
      types: {
        http: trimmedCsv(`Comma-separated cognitive types (${COGNITIVE_MEMORY_TYPES.join(', ')})`),
        mcp: list('Cognitive memory types to search (default: all)', {
          type: 'string',
          enum: COGNITIVE_MEMORY_TYPES,
        }),
      },
      limit: limit('Max results (default: 10)'),
      minimumTrustScore,
      activeOnly: {
        http: queryFlag('Only return active memories (default: true)'),
        mcp: truthy('Only return active memories (default: true)'),
      },
    },
    run: (memory, { types, ...options }) =>
      memory.curation.searchCognitive({
        ...options,
        types: types as CognitiveMemoryType[] | undefined,
      }),
  }),
  operation({
    name: 'getProfile',
    http: { method: 'GET', path: '/v1/profile' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_profile',
      core: true,
      description:
        'Get a materialized profile view built from trusted knowledge. Returns identity, preferences, communication, constraints, and workflows.',
    },
    params: {
      view: {
        http: blank(oneOf(PROFILE_VIEWS, 'Profile view type (default: user)')),
        mcp: oneOf(PROFILE_VIEWS, 'Profile view type (default: user)'),
      },
      sections: {
        http: csvOf(PROFILE_SECTIONS, 'Comma-separated profile sections to include (default: all)'),
        mcp: listOf(PROFILE_SECTIONS, 'Specific sections to include (default: all)'),
      },
      minimumTrustScore: renamed('min_trust', minimumTrustScore),
      includeProvisional: {
        http: queryFlag(
          'Include provisional knowledge entries (default: false — profiles are trusted-only)',
        ),
        mcp: truthy(
          'Include provisional knowledge entries (default: false — profiles are trusted-only)',
        ),
      },
      includeDisputed: {
        http: queryFlag('Include disputed knowledge entries (default: false)'),
        mcp: truthy('Include disputed knowledge entries (default: false)'),
      },
    },
    run: async (memory, options) => ({ profile: await memory.getProfile(options) }),
  }),
];
