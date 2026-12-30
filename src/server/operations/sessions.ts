import { RequestError } from '../parsing.js';
import { named, only, pathText, requiredOneOf, requiredText, text } from './params.js';
import { operation } from './types.js';

const ACTIONS = ['capture', 'refresh', 'get'] as const;

const sessionId = named('id', pathText('Session identifier'));
const relevanceQuery = only('string', 'Query used to rank knowledge in the snapshot');
const contract = only('string', 'Context contract name (overrides the query param)');
const contractInQuery = {
  ...named('contract', only('string', 'Context contract name to assemble under')),
  inQuery: true,
};

export const SESSION_OPERATIONS = [
  operation({
    name: 'captureSnapshot',
    http: { method: 'POST', path: '/v1/sessions/{id}/snapshot', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_snapshot',
      core: true,
      description:
        'Manage session snapshots for cache-stable prompt injection. Actions: capture (freeze current state), refresh (recapture), get (return cached snapshot or null).',
    },
    params: {
      action: { mcp: requiredOneOf(ACTIONS, 'Snapshot action to perform') },
      sessionId: { http: sessionId, mcp: requiredText('Session ID the snapshot belongs to') },
      relevanceQuery: {
        http: relevanceQuery,
        mcp: text('Optional query to rank knowledge during capture/refresh'),
      },
      contract: { http: contract },
      contractInQuery: { http: contractInQuery },
    },
    withoutMemory: true,
    run: async (_memory, params, { snapshots, scope }) => ({
      snapshot: await snapshots[params.action ?? 'capture'](scope, params.sessionId, {
        relevanceQuery: params.relevanceQuery,
        contract: params.contract ?? params.contractInQuery,
      }),
    }),
  }),
  operation({
    name: 'getSnapshot',
    http: { method: 'GET', path: '/v1/sessions/{id}/snapshot' },
    auth: 'tenant',
    params: { sessionId },
    withoutMemory: true,
    run: async (_memory, params, { snapshots, scope }) => {
      const snapshot = await snapshots.get(scope, params.sessionId);
      if (!snapshot) throw new RequestError(404, 'Snapshot not found');
      return { snapshot };
    },
  }),
  operation({
    name: 'refreshSnapshot',
    http: { method: 'POST', path: '/v1/sessions/{id}/refresh' },
    auth: 'tenant',
    params: { sessionId, relevanceQuery, contract, contractInQuery },
    withoutMemory: true,
    run: async (_memory, params, { snapshots, scope }) => ({
      snapshot: await snapshots.refresh(scope, params.sessionId, {
        relevanceQuery: params.relevanceQuery,
        contract: params.contract ?? params.contractInQuery,
      }),
    }),
  }),
];
