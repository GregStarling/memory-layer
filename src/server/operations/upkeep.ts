import { MEMORY_EVENT_TYPES } from '../../contracts/observability.js';
import { requireEnum, SCOPE_LEVELS } from '../parsing.js';
import { blank, limit, named, oneOf, orElse, trimmedCsv } from './params.js';
import { operation } from './types.js';

export const UPKEEP_OPERATIONS = [
  operation({
    name: 'forceCompact',
    http: { method: 'POST', path: '/v1/compact' },
    auth: 'admin',
    mcp: {
      toolName: 'memory_force_compact',
      core: false,
      description: 'Force compaction of conversation history into a summary.',
    },
    run: async (memory) => {
      const result = await memory.forceCompact();
      return { compacted: result !== null, archivedTurnCount: result?.archivedTurnIds.length ?? 0 };
    },
  }),
  operation({
    name: 'getHealth',
    http: { method: 'GET', path: '/v1/health' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_health',
      core: true,
      description: 'Get memory health report including compaction state and token estimates.',
    },
    run: async (memory) => {
      const [context, { circuitBreakers }] = await Promise.all([
        memory.getContext(undefined, { inspectOnly: true }),
        memory.getRuntimeDiagnostics(),
      ]);
      return {
        activeTurnCount: context.activeTurns.length,
        tokenEstimate: context.tokenEstimate,
        knowledgeCount: context.relevantKnowledge.length,
        objectiveCount: context.activeObjectives.length,
        unresolvedWorkCount: context.unresolvedWork.length,
        sessionStateUpdatedAt: context.sessionState.updatedAt,
        circuitBreakers,
      };
    },
  }),
  operation({
    name: 'runMaintenance',
    http: { method: 'POST', path: '/v1/maintenance' },
    auth: 'admin',
    mcp: {
      toolName: 'memory_run_maintenance',
      core: false,
      description:
        'Run maintenance to expire stale data, retire unused knowledge, and clean up completed work items.',
    },
    run: async (memory) => {
      const report = await memory.runMaintenance();
      return {
        expiredWorkingMemory: report.expiredWorkingMemoryIds.length,
        retiredKnowledge: report.retiredKnowledgeIds.length,
        deletedWorkItems: report.deletedWorkItemIds.length,
        deletedAssociationIds: report.deletedAssociationIds,
      };
    },
  }),
  operation({
    name: 'inspectMonitor',
    http: { method: 'GET', path: '/v1/inspect/monitor' },
    auth: 'tenant',
    run: async (memory) => {
      const [monitor, diagnostics] = await Promise.all([
        memory.temporal.getContextMonitor(),
        memory.getRuntimeDiagnostics(),
      ]);
      return { monitor, diagnostics };
    },
  }),
  operation({
    name: 'inspectCompactions',
    http: { method: 'GET', path: '/v1/inspect/compactions' },
    auth: 'tenant',
    params: { limit: limit() },
    run: async (memory, params) => ({
      logs: await memory.temporal.getRecentCompactionLogs(params.limit),
    }),
  }),
  operation({
    name: 'eventsStream',
    http: { method: 'GET', path: '/v1/events' },
    auth: 'tenant',
    params: {
      scopeLevel: named('scope_level', orElse(blank(oneOf(SCOPE_LEVELS)), 'scope')),
      eventTypes: named('event_types', trimmedCsv('Comma-separated event types (default: all)')),
    },
    stream: async ({ scopeLevel, eventTypes }, _call, { send, listen }) => {
      const types = eventTypes?.map((type) => requireEnum(type, MEMORY_EVENT_TYPES, 'event_types'));
      send({ type: 'connected' });
      listen(scopeLevel, types && new Set(types));
    },
  }),
];
