import { ASSOCIATION_TARGET_KINDS, ASSOCIATION_TYPES } from '../../contracts/types.js';
import { invalid, optionalCount } from '../parsing.js';
import {
  count,
  csv,
  field,
  integer,
  limit,
  list,
  named,
  number,
  only,
  orElse,
  positiveInteger,
  queryInteger,
  recordId,
  requiredOneOf,
  truthy,
  unchecked,
  renamed,
} from './params.js';
import { operation } from './types.js';

const confidence = field({ type: 'number' }, 'Confidence score 0-1 (default 0.5)', (value) => {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) {
    invalid('Invalid field: confidence (must be a number in [0, 1])');
  }
  return value;
});
const minSurprise = number('Minimum surprise score threshold 0-1');

export const ASSOCIATION_OPERATIONS = [
  operation({
    name: 'getAssociations',
    http: { method: 'GET', path: '/v1/associations/{kind:slug}/{id:int}' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_associations',
      core: true,
      description:
        'Get or traverse associations for a memory artifact. Use traverse mode for multi-hop graph expansion.',
    },
    params: {
      kind: requiredOneOf(ASSOCIATION_TARGET_KINDS, 'Type of the source artifact'),
      id: recordId('id', 'ID of the source artifact'),
      traverse: { mcp: truthy('If true, perform BFS traversal instead of direct lookup') },
      maxDepth: { mcp: unchecked(count('Max traversal depth (default 2, only used with traverse)')) },
      maxNodes: { mcp: unchecked(count('Max nodes to return (default 20, only used with traverse)')) },
    },
    run: async ({ graph }, { kind, id, traverse, maxDepth, maxNodes }) =>
      traverse
        ? graph.traverseAssociations(kind, id, {
            maxDepth: optionalCount(maxDepth, 'maxDepth'),
            maxNodes: optionalCount(maxNodes, 'maxNodes'),
          })
        : graph.getAssociations(kind, id),
  }),
  operation({
    name: 'traverseAssociations',
    http: { method: 'POST', path: '/v1/associations/traverse' },
    auth: 'tenant',
    params: {
      kind: requiredOneOf(ASSOCIATION_TARGET_KINDS, 'Type of the source artifact'),
      id: positiveInteger('ID of the source artifact'),
      maxDepth: orElse(count('Max traversal depth'), 2),
      maxNodes: orElse(count('Max nodes to return'), 20),
    },
    run: (memory, { kind, id, ...bounds }) => memory.graph.traverseAssociations(kind, id, bounds),
  }),
  operation({
    name: 'addAssociation',
    http: { method: 'POST', path: '/v1/associations', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_add_association',
      core: true,
      description: 'Create an association between two memory artifacts.',
    },
    params: {
      source_kind: requiredOneOf(ASSOCIATION_TARGET_KINDS),
      source_id: positiveInteger(),
      target_kind: requiredOneOf(ASSOCIATION_TARGET_KINDS),
      target_id: positiveInteger(),
      association_type: requiredOneOf(
        ASSOCIATION_TYPES,
        undefined,
        ASSOCIATION_TYPES.filter((type) => type !== 'alias_resolution'),
      ),
      confidence,
      auto_generated: { http: only('boolean') },
    },
    run: async (memory, input) => ({ association: await memory.graph.addAssociation(input) }),
    reply: { mcp: ({ association }) => ({ created: true, associationId: association.id }) },
  }),
  operation({
    name: 'removeAssociation',
    http: { method: 'DELETE', path: '/v1/associations/{id:int}', ignoresBody: true },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_remove_association',
      core: false,
      description: 'Delete an association by ID.',
    },
    params: { id: recordId('id', 'Association ID to delete') },
    run: async (memory, { id }) => {
      await memory.graph.removeAssociation(id);
      return { deleted: true };
    },
  }),
];

export const DISCOVERY_OPERATIONS = [
  operation({
    name: 'discover',
    http: { method: 'GET', path: '/v1/discover' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_discover',
      core: false,
      description:
        'Discover surprising connections and high-centrality entities in the knowledge graph. Returns not_implemented on async-only deployments without sync adapter access.',
    },
    params: {
      maxResults: {
        http: named('max_results', integer('Maximum surprise results to return (default: 10)', { min: 0 })),
        mcp: limit('Maximum surprise results to return (default: 10)'),
      },
      minSurpriseScore: renamed('min_score', minSurprise),
      maxDepth: {
        http: named('max_depth', integer('Maximum graph traversal depth', { min: 0 })),
        mcp: count('Maximum graph traversal depth'),
      },
    },
    run: (memory, options) => memory.graph.discover(options),
  }),
  operation({
    name: 'getReport',
    http: { method: 'GET', path: '/v1/report' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_report',
      core: false,
      description:
        'Generate a structured graph report of the knowledge base with token budget control. Returns not_implemented on async-only deployments without sync adapter access.',
    },
    params: {
      tokenBudget: {
        http: named('token_budget', queryInteger('Token budget for the report')),
        mcp: count('Token budget for the report'),
      },
      includeSections: {
        http: named('sections', csv('Comma-separated section names to include')),
        mcp: list('Sections to include'),
      },
      filterByTags: {
        http: named('tags', csv('Comma-separated tag filter')),
        mcp: list('Filter knowledge by tags'),
      },
    },
    run: (memory, options) => memory.graph.getGraphReport(options),
  }),
];
