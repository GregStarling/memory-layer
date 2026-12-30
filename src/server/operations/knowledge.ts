import { MEMORY_VISIBILITY_CLASSES } from '../../contracts/coordination.js';
import type { ScopeLevel } from '../../contracts/identity.js';
import { FACT_CONFIDENCES, FACT_TYPES } from '../../contracts/types.js';
import { invalid, RequestError, SCOPE_LEVELS } from '../parsing.js';
import {
  anyText,
  blank,
  csv,
  jsonInteger,
  limit,
  list,
  named,
  needed,
  oneOf,
  orElse,
  queryInteger,
  recordId,
  requiredOneOf,
  requiredText,
  temporalId,
} from './params.js';
import { operation } from './types.js';

/** What to search for: `q` over HTTP, `query` over MCP. */
export const searchText = (description: string) => ({
  http: named('q', needed(anyText(description), 'Missing required query parameter: q')),
  mcp: named('query', requiredText(description)),
});

const tagFilter = {
  http: csv('Comma-separated tag filter for knowledge results'),
  mcp: list('Optional tag filter — only return knowledge matching these tags'),
};
const searchLimit = {
  http: blank(limit('Max results (default: 10)')),
  mcp: limit('Max results (default: 10)'),
};

const WIDER_LEVELS: readonly ScopeLevel[] = ['workspace', 'system', 'tenant'];
const widerLevel = orElse(
  blank(oneOf(WIDER_LEVELS, 'Cross-scope level (default: workspace)')),
  'workspace',
);

const knowledgeId = recordId('knowledgeId', undefined, 'knowledgeId').http;

export const KNOWLEDGE_OPERATIONS = [
  operation({
    name: 'search',
    http: { method: 'GET', path: '/v1/search' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_search',
      core: true,
      description: 'Search across turns and knowledge using hybrid lexical+semantic retrieval.',
    },
    params: { query: searchText('Search query'), limit: searchLimit, tags: tagFilter },
    run: async (memory, { query, ...options }) => {
      const { turns, knowledge } = await memory.search(query, options);
      return {
        turns: turns.map(({ item: { id, role, content }, rank }) => ({ id, role, content, rank })),
        knowledge: knowledge.map(({ item: { id, fact, fact_type }, rank }) => ({
          id,
          fact,
          fact_type,
          rank,
        })),
      };
    },
  }),
  operation({
    name: 'searchCrossScope',
    http: { method: 'GET', path: '/v1/search/cross-scope' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_search_cross_scope',
      core: true,
      description: 'Search durable knowledge across collaboration, system, or tenant boundaries.',
    },
    params: {
      query: searchText('Search query'),
      scopeLevel: {
        http: named('scope_level', widerLevel),
        mcp: orElse(oneOf(WIDER_LEVELS, 'Cross-scope level (default: workspace)'), 'workspace'),
      },
      limit: searchLimit,
      tags: tagFilter,
    },
    run: async (memory, { query, scopeLevel, ...options }) => {
      const { knowledge } = await memory.searchCrossScope(query, scopeLevel, options);
      return {
        knowledge: knowledge.map(({ item, rank }) => ({
          id: item.id,
          fact: item.fact,
          fact_type: item.fact_type,
          scope_id: item.scope_id,
          collaboration_id: item.collaboration_id,
          rank,
        })),
      };
    },
  }),
  operation({
    name: 'learnFact',
    http: { method: 'POST', path: '/v1/facts', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_learn_fact',
      core: true,
      description: 'Manually add a durable knowledge fact.',
    },
    params: {
      fact: requiredText('The fact to store'),
      factType: requiredOneOf(FACT_TYPES, 'Fact classification'),
      confidence: orElse(oneOf(FACT_CONFIDENCES, 'Confidence level (default: high)'), 'high'),
      visibility_class: oneOf(
        MEMORY_VISIBILITY_CLASSES,
        'Cross-scope visibility (default: private)',
      ),
    },
    run: async (memory, { fact, factType, confidence, visibility_class }, { speaker }) => {
      const { id } = await memory.learnFact(fact, factType, confidence, undefined, {
        principal: speaker,
        visibilityClass: visibility_class,
      });
      return { knowledgeId: id };
    },
    reply: { mcp: (learned) => ({ stored: true, ...learned }) },
  }),
  operation({
    name: 'inspectKnowledgeList',
    http: { method: 'GET', path: '/v1/inspect/knowledge' },
    auth: 'tenant',
    params: { limit: limit(), cursor: queryInteger(undefined, 'Invalid pagination parameters') },
    run: (memory, page) => memory.curation.listKnowledge(page),
  }),
  operation({
    name: 'inspectKnowledgeItem',
    http: { method: 'GET', path: '/v1/inspect/knowledge/{knowledgeId:int}' },
    auth: 'tenant',
    params: { knowledgeId },
    run: async (memory, params) => {
      const detail = await memory.curation.inspectKnowledge(params.knowledgeId);
      if (!detail.knowledge) throw new RequestError(404, 'Knowledge not found');
      return detail;
    },
  }),
  operation({
    name: 'inspectAudits',
    http: { method: 'GET', path: '/v1/inspect/audits' },
    auth: 'tenant',
    params: {
      knowledgeId: named(
        'knowledge_id',
        queryInteger(undefined, 'Invalid audit inspection parameters'),
      ),
      limit: limit(),
    },
    run: async (memory, query) => ({ audits: await memory.curation.getKnowledgeAudits(query) }),
  }),
  operation({
    name: 'inspectReverification',
    http: { method: 'GET', path: '/v1/inspect/reverification' },
    auth: 'tenant',
    params: { limit: queryInteger(undefined, 'Invalid reverification inspection parameters') },
    run: async (memory, page) => ({ due: await memory.curation.getDueReverification(page) }),
  }),
  operation({
    name: 'reverifyKnowledge',
    http: { method: 'POST', path: '/v1/reverification/run' },
    auth: 'admin',
    params: { limit: jsonInteger() },
    run: (memory, page) => memory.curation.runReverification(page),
  }),
  operation({
    name: 'reverifyKnowledgeItem',
    http: { method: 'POST', path: '/v1/reverification/{knowledgeId:int}', ignoresBody: true },
    auth: 'admin',
    params: { knowledgeId },
    run: (memory, params) => memory.curation.reverifyKnowledge(params.knowledgeId),
  }),
  operation({
    name: 'listChanges',
    http: { method: 'GET', path: '/v1/changes' },
    auth: 'tenant',
    params: {
      cursor: { ...temporalId(), schema: { type: 'string' } },
      since: { ...anyText(), schema: { type: 'string', format: 'date-time' } },
      scopeLevel: named('scope_level', orElse(blank(oneOf(SCOPE_LEVELS)), 'scope')),
    },
    run: async (memory, { cursor, since, scopeLevel }) => {
      const start = new Date(since ?? 0);
      if (cursor === undefined && Number.isNaN(start.valueOf())) invalid('Invalid since parameter');
      const { changes, nextCursor } = await memory.temporal.listKnowledgeChanges({
        cursor,
        since: cursor === undefined ? start : undefined,
        scopeLevel,
      });
      return {
        changes: changes.map(({ event_id, event_type, created_at, knowledge }) => ({
          event_id,
          event_type,
          change_at: created_at,
          id: knowledge.id,
          fact: knowledge.fact,
          fact_type: knowledge.fact_type,
          knowledge_state: knowledge.knowledge_state,
          verification_status: knowledge.verification_status,
          trust_score: knowledge.trust_score,
          workspace_id: knowledge.workspace_id,
          scope_id: knowledge.scope_id,
          retired_at: knowledge.retired_at,
          superseded_at: knowledge.superseded_at,
          superseded_by_id: knowledge.superseded_by_id,
          created_at: knowledge.created_at,
          last_accessed_at: knowledge.last_accessed_at,
          collaboration_id: knowledge.collaboration_id,
        })),
        nextCursor,
      };
    },
  }),
];
