import { BUNDLE_CONFLICT_RESOLUTIONS, type MemoryBundle } from '../../contracts/bundles.js';
import { CURATION_ACTION_TYPES, type CurationActionType } from '../../contracts/curation.js';
import { DERIVED_OUTPUT_TYPES } from '../../contracts/derived.js';
import { LINT_CATEGORIES } from '../../contracts/lint.js';
import type { KnowledgeClass } from '../../contracts/types.js';
import { FACT_CONFIDENCES, FACT_TYPES } from '../../contracts/types.js';
import type { DocumentDescriptor } from '../../core/corpus-refresh.js';
import { normalizeAliasMap, normalizeOntologyConfig } from '../../core/scope-config.js';
import { invalid, isRecord, requireString, RequestError } from '../parsing.js';
import { materializeScope } from '../scope-propagation.js';
import {
  count,
  csv,
  field,
  flag,
  integer,
  jsonInteger,
  limit,
  list,
  listOf,
  named,
  needed,
  number,
  oneOf,
  only,
  orElse,
  queryFlag,
  queryInteger,
  record,
  recordId,
  requiredOneOf,
  requiredText,
  text,
  trimmedCsv,
  truthy,
  type Schema,
  renamed,
} from './params.js';
import { operation } from './types.js';

const MARKDOWN_GROUPS = ['knowledge_class', 'topic', 'tag', 'flat'] as const;

const texts: Schema = { type: 'array', items: { type: 'string' } };
const objects = (properties: Record<string, Schema>): Schema => ({
  type: 'array',
  items: { type: 'object', properties },
});
const string: Schema = { type: 'string' };

const aliasMap = (description: string) => ({
  ...field(
    { type: 'object', description, additionalProperties: texts },
    undefined,
    (value, name) =>
      isRecord(value)
        ? normalizeAliasMap(value, name)
        : invalid(`Missing or invalid field: ${name}`),
  ),
  required: true,
});

const ontologyPart = (description: string) =>
  needed(
    list<unknown>(description, { type: 'object' }),
    'Missing required fields: entityTypes, relationshipConstraints, validationRules',
  );

const documentList = needed(
  list<DocumentDescriptor>('Documents to check and refresh', {
    type: 'object',
    properties: {
      title: { ...string, description: 'Document title (used to match stored documents)' },
      contentHash: { ...string, description: 'SHA-256 hash of current content' },
      content: {
        ...string,
        description: 'New content to re-ingest (required when document has changed)',
      },
    },
    required: ['title', 'contentHash'],
  }),
);

const documentId = recordId('id').http;

export const CURATION_OPERATIONS = [
  operation({
    name: 'getFactsAt',
    http: { method: 'GET', path: '/v1/facts-at' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_facts_at',
      core: false,
      description:
        'Get knowledge facts valid at a specific timestamp using fast temporal filtering with validity window fallback.',
    },
    params: {
      timestamp: {
        http: needed(
          number('Unix timestamp (epoch seconds) to query facts at'),
          'Missing or invalid timestamp parameter',
        ),
        mcp: needed(integer('Unix timestamp (epoch seconds) to query facts at', { min: 0 })),
      },
    },
    run: (memory, { timestamp }) => memory.temporal.getFactsAt(timestamp),
  }),
  operation({
    name: 'reflectKnowledge',
    http: { method: 'POST', path: '/v1/reflect-knowledge' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_reflect_knowledge',
      core: false,
      description:
        'Run the knowledge reflection engine to discover new facts, recurring patterns, and alias candidates from existing knowledge.',
    },
    params: {
      maxFacts: {
        http: only('number', 'Maximum new facts to produce (default: 10)'),
        mcp: count('Maximum new facts to produce (default: 10)'),
      },
      includePlaybooks: {
        http: only('boolean', 'Include playbook-derived patterns (default: true)'),
        mcp: truthy('Include playbook-derived patterns (default: true)'),
      },
      rateLimitKey: {
        http: only('string', 'Key for rate-limiting reflection calls'),
        mcp: text('Key for rate-limiting reflection calls'),
      },
    },
    run: (memory, options) => memory.curation.reflectOnKnowledge(options),
  }),
  operation({
    name: 'derive',
    http: { method: 'POST', path: '/v1/derive' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_derive',
      core: false,
      description:
        'Produce typed draft outputs (playbook candidates, coding rules, anti-patterns, project summaries) from reflection results and active knowledge.',
    },
    params: {
      outputTypes: list('Output types to produce (default: all)', {
        type: 'string',
        enum: DERIVED_OUTPUT_TYPES,
      }),
      maxOutputs: {
        http: only('number', 'Maximum outputs to return (default: 20)'),
        mcp: count('Maximum outputs to return (default: 20)'),
      },
    },
    run: (memory, options) => memory.curation.derive(options),
    reply: { http: (outputs) => ({ outputs }) },
  }),
  operation({
    name: 'getCuration',
    http: { method: 'GET', path: '/v1/curation' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_curation',
      core: false,
      description:
        'Get a structured curation summary aggregating recent actions from maintenance, reflection, ontology, and derived pipelines.',
    },
    params: {
      since: number('Only include actions after this timestamp (epoch seconds)'),
      actionTypes: {
        http: named(
          'action_types',
          csv(`Comma-separated action types (${CURATION_ACTION_TYPES.join(', ')})`),
        ),
        mcp: list('Filter by action types', { type: 'string', enum: CURATION_ACTION_TYPES }),
      },
      limit: {
        http: queryInteger('Maximum actions to return (default: 100)'),
        mcp: limit('Maximum actions to return (default: 100)'),
      },
    },
    run: (memory, { actionTypes, ...options }) =>
      memory.curation.getCurationSummary(undefined, {
        ...options,
        actionTypes: actionTypes as CurationActionType[] | undefined,
      }),
  }),
  operation({
    name: 'getCoreMemory',
    http: { method: 'GET', path: '/v1/core-memory' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_core_memory',
      core: false,
      description:
        'Retrieve the core memory bundle: identity facts, constraints, norms, active work items, and top playbook.',
    },
    params: {
      tokenBudget: {
        http: named('token_budget', queryInteger('Maximum token budget (default: 1500)')),
        mcp: count('Maximum token budget (default: 1500)'),
      },
      includeClasses: { mcp: list<KnowledgeClass>('Restrict to specific knowledge classes') },
    },
    run: (memory, options) => memory.curation.getCoreMemory(options),
  }),
  operation({
    name: 'setAliases',
    http: { method: 'POST', path: '/v1/aliases' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_set_aliases',
      core: false,
      description:
        'Persist the alias map for entity name canonicalization during extraction across cache eviction and restart.',
    },
    params: {
      aliasMap: {
        http: aliasMap('Canonical names, each with a list of its aliases'),
        mcp: named('aliases', aliasMap('Alias map: { canonical_name: [alias1, alias2, ...] }')),
      },
    },
    run: (_memory, params, { server, scope }) => server.saveAliases(scope, params.aliasMap),
    reply: { http: () => ({ ok: true }), mcp: () => ({ success: true }) },
  }),
  operation({
    name: 'getAliases',
    http: { method: 'GET', path: '/v1/aliases' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_aliases',
      core: false,
      description: 'Get the persisted alias map configuration for the current scope.',
    },
    run: async (memory, _params, { server, scope }) => {
      await server.refreshScopeConfig(scope);
      return memory.curation.getAliases() ?? {};
    },
    reply: { http: (aliases) => ({ aliasMap: aliases }), mcp: (aliases) => ({ aliases }) },
  }),
  operation({
    name: 'getAliasCandidates',
    http: { method: 'GET', path: '/v1/alias-candidates' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_alias_candidates',
      core: false,
      description:
        'Discover potential alias pairs from entity name similarity in the knowledge base.',
    },
    params: {
      threshold: renamed('min_similarity', number('Minimum similarity score 0-1 (default: 0.85)')),
      maxCandidates: {
        http: named('max_candidates', queryInteger('Maximum candidates to return (default: 20)')),
        mcp: count('Maximum candidates to return (default: 20)'),
      },
    },
    run: async (memory, options) => ({
      candidates: await memory.curation.getAliasCandidates(options),
    }),
  }),
  operation({
    name: 'setOntology',
    http: { method: 'POST', path: '/v1/ontology' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_set_ontology',
      core: false,
      description:
        'Persist the ontology configuration with entity type definitions, relationship constraints, and validation rules across cache eviction and restart.',
    },
    params: {
      ontology: {
        http: needed(
          record(undefined, {
            required: ['entityTypes', 'relationshipConstraints', 'validationRules'],
            properties: {
              entityTypes: objects({
                name: string,
                description: string,
                extendsClass: string,
                allowedRelationships: texts,
              }),
              relationshipConstraints: objects({
                sourceType: string,
                targetType: string,
                relationshipType: string,
                bidirectional: { type: 'boolean' },
              }),
              validationRules: objects({
                id: string,
                description: string,
                appliesTo: texts,
                severity: { type: 'string', enum: ['error', 'warning'] },
              }),
            },
          }),
        ),
      },
      entityTypes: { mcp: ontologyPart('Entity type definitions') },
      relationshipConstraints: { mcp: ontologyPart('Relationship constraints') },
      validationRules: { mcp: ontologyPart('Validation rules') },
    },
    run: (_memory, { ontology, ...parts }, { server, scope }) =>
      server.saveOntology(scope, normalizeOntologyConfig(ontology ?? parts, 'ontology')),
    reply: { http: () => ({ ok: true }), mcp: () => ({ success: true }) },
  }),
  operation({
    name: 'getOntology',
    http: { method: 'GET', path: '/v1/ontology' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_ontology',
      core: false,
      description: 'Get the persisted ontology configuration for the current scope.',
    },
    run: async (memory, _params, { server, scope }) => {
      await server.refreshScopeConfig(scope);
      return { ontology: memory.curation.getOntology() ?? null };
    },
  }),
  operation({
    name: 'exportBundle',
    http: { method: 'POST', path: '/v1/bundles/export' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_export_bundle',
      core: false,
      description:
        'Export knowledge and playbooks as a portable bundle. Returns not_implemented on async-only deployments without sync adapter access.',
    },
    params: {
      name: requiredText('Bundle name'),
      includeTags: list('Filter exported knowledge by tags'),
      knowledgeClassFilter: list<KnowledgeClass>('Filter by knowledge class'),
    },
    run: (memory, { name, ...options }) => memory.curation.exportBundle(name, options),
  }),
  operation({
    name: 'importBundle',
    http: { method: 'POST', path: '/v1/bundles/import' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_import_bundle',
      core: false,
      description:
        'Import a knowledge bundle into the current scope. Returns not_implemented on async-only deployments without sync adapter access.',
    },
    params: {
      bundle: needed(record('The MemoryBundle object to import')),
      conflictResolution: {
        http: orElse(
          oneOf(
            BUNDLE_CONFLICT_RESOLUTIONS,
            'How to resolve conflicts with existing knowledge (default: skip)',
          ),
          'skip',
        ),
        mcp: requiredOneOf(
          BUNDLE_CONFLICT_RESOLUTIONS,
          'How to resolve conflicts with existing knowledge',
        ),
      },
      preserveTrust: flag('Preserve trust scores from the bundle (default: false)'),
    },
    run: (memory, { bundle, ...options }, { scope, speaker, keyLevel, requireAdmin }) => {
      if (options.preserveTrust) requireAdmin('preserveTrust');
      return memory.curation.importBundle(bundle as unknown as MemoryBundle, {
        ...options,
        principal: speaker,
        keyLevel,
        targetScope: materializeScope(scope),
      });
    },
  }),
  operation({
    name: 'refreshDocuments',
    http: { method: 'POST', path: '/v1/refresh-documents' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_refresh_documents',
      core: false,
      description:
        'Re-ingest source documents that have changed since last ingestion. Returns not_implemented on async-only deployments without sync adapter access.',
    },
    params: {
      documents: {
        http: {
          ...documentList,
          read: (value: unknown, name: string): DocumentDescriptor[] => {
            if (!Array.isArray(value)) return invalid(`Missing or invalid field: ${name}`);
            return value.map((document: unknown) => {
              if (!isRecord(document)) return invalid('Each document must be an object');
              return {
                title: requireString(document.title, 'documents[].title'),
                contentHash: requireString(document.contentHash, 'documents[].contentHash'),
                content: typeof document.content === 'string' ? document.content : undefined,
              };
            });
          },
        },
        mcp: documentList,
      },
    },
    run: (memory, { documents }) => memory.curation.refreshDocuments(documents),
  }),
  operation({
    name: 'promoteResponse',
    http: { method: 'POST', path: '/v1/promote-response' },
    auth: 'tenant',
    params: {
      turnId: needed(
        jsonInteger('ID of the assistant turn to promote', 'Missing or invalid field: turnId'),
      ),
      factTypes: listOf(
        FACT_TYPES,
        'Restrict promoted facts to these types',
        (name) => `${name}[]`,
      ),
      minConfidence: oneOf(FACT_CONFIDENCES, 'Minimum confidence threshold'),
    },
    run: async (memory, { turnId, ...options }, { keyLevel }) => ({
      knowledge: await memory.curation.promoteResponse(turnId, { ...options, keyLevel }),
    }),
  }),
  operation({
    name: 'ingestDocument',
    http: { method: 'POST', path: '/v1/documents', status: 201 },
    auth: 'tenant',
    params: {
      content: requiredText('Full document content'),
      title: requiredText('Document title'),
      url: text('Optional source URL'),
      mimeType: text('Optional MIME type'),
      metadata: record('Optional key-value metadata', { additionalProperties: string }),
    },
    run: (memory, { content, metadata, ...options }, { speaker, keyLevel }) =>
      memory.curation.ingestDocument(content, {
        ...options,
        principal: speaker,
        keyLevel,
        metadata: metadata as Record<string, string> | undefined,
      }),
  }),
  operation({
    name: 'listDocuments',
    http: { method: 'GET', path: '/v1/documents' },
    auth: 'tenant',
    params: {
      limit: limit('Maximum number of documents to return (default 50)'),
      cursor: queryInteger('Pagination cursor', 'Invalid cursor parameter'),
    },
    run: (memory, page) => memory.curation.listSourceDocuments(page),
  }),
  operation({
    name: 'getDocument',
    http: { method: 'GET', path: '/v1/documents/{id:int}' },
    auth: 'tenant',
    params: { id: documentId },
    run: async (memory, { id }) => {
      const document = await memory.curation.getSourceDocument(id);
      if (!document) throw new RequestError(404, 'Document not found');
      return document;
    },
  }),
  operation({
    name: 'exportMarkdown',
    http: { method: 'GET', path: '/v1/export/markdown' },
    auth: 'tenant',
    params: {
      includeEvidence: queryFlag('Include evidence citations'),
      includeTrustMetadata: queryFlag('Include trust scores and states'),
      includeChangelog: queryFlag('Include knowledge changelog'),
      changelogLimit: queryInteger('Maximum changelog entries', 'Invalid changelogLimit parameter'),
      groupBy: oneOf(
        MARKDOWN_GROUPS,
        'How to group knowledge into files (default knowledge_class)',
      ),
      filterByTags: named('tags', trimmedCsv('Comma-separated tags to restrict the export to')),
      includeSourceDocuments: queryFlag('Include source document references'),
    },
    run: async (memory, options) => {
      const { files, stats } = await memory.curation.exportAsMarkdown(options);
      return { files: Object.fromEntries(files), stats };
    },
  }),
  operation({
    name: 'lintKnowledge',
    http: { method: 'POST', path: '/v1/lint/knowledge' },
    auth: 'tenant',
    params: {
      categories: listOf(
        LINT_CATEGORIES,
        'Restrict lint to specific categories',
        (name) => `${name}[]`,
      ),
      maxIssues: only('number', 'Maximum number of issues to return'),
      minOrphanAgeDays: only('number', 'Minimum age in days for orphan detection'),
      filterByTags: list<unknown>('Restrict lint to knowledge carrying any of these tags'),
    },
    run: (_memory, { filterByTags, ...options }, { server, scope }) =>
      server.lintKnowledge(scope, {
        ...options,
        filterByTags: filterByTags?.filter((tag): tag is string => typeof tag === 'string'),
      }),
  }),
];
