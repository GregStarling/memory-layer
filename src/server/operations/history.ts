import type { MemoryEventEntityKind } from '../../contracts/temporal.js';
import { optionalInteger } from '../parsing.js';
import { serializeTimelineResult } from '../serialization.js';
import {
  anyText,
  limit,
  named,
  needed,
  oneOf,
  temporalId,
  text,
  timestamp,
  unchecked,
  type Field,
  renamed,
} from './params.js';
import { operation } from './types.js';

const ENTITY_KINDS: readonly MemoryEventEntityKind[] = [
  'turn',
  'working_memory',
  'knowledge_memory',
  'work_item',
  'association',
  'playbook',
  'playbook_revision',
  'session_state',
  'work_claim',
  'handoff',
];

const sessionId = {
  http: named('session_id', anyText('Optional session filter')),
  mcp: text('Optional session filter'),
};
const entityKind = renamed(
  'entity_kind',
  unchecked(oneOf(ENTITY_KINDS, 'Optional entity kind filter')),
);
const entityId = {
  http: named('entity_id', anyText('Optional entity id filter')),
  mcp: text('Optional entity id filter'),
};
const eventCursor = (description?: string) => ({
  http: { ...temporalId(), schema: { type: 'string', description: 'Optional event-id cursor' } },
  mcp: temporalId(description),
});

const eventQuery = {
  sessionId,
  entityKind,
  entityId,
  startAt: renamed('start_at', timestamp('Optional start unix timestamp')),
  endAt: renamed('end_at', timestamp('Optional end unix timestamp')),
  limit: limit('Optional page size'),
  cursor: eventCursor('Optional event-id cursor'),
};

const from = timestamp('Start unix timestamp (exclusive)');
const to = timestamp('End unix timestamp (inclusive)');
const maxEvents: Field<number> = {
  schema: {
    type: 'integer',
    description:
      'Optional maximum event count to accumulate. Defaults to the server-configured diff cap and must not exceed the configured maximum.',
  },
  read: (value, name, { defaultDiffMaxEvents, maxDiffMaxEvents }) =>
    optionalInteger(value, name, { min: 1, max: maxDiffMaxEvents }) ?? defaultDiffMaxEvents,
};

export const HISTORY_OPERATIONS = [
  operation({
    name: 'getTimeline',
    http: { method: 'GET', path: '/v1/timeline' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_timeline',
      core: false,
      description: 'List memory events in chronological order.',
    },
    params: eventQuery,
    run: async (memory, query) => serializeTimelineResult(await memory.temporal.getTimeline(query)),
  }),
  operation({
    name: 'diffState',
    http: { method: 'GET', path: '/v1/state/diff' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_diff_state',
      core: false,
      description: 'Summarize memory events between two unix timestamps.',
    },
    params: {
      from: {
        http: needed(from, 'Missing or invalid from/to parameters'),
        mcp: needed(from, 'Missing or invalid fields: from/to'),
      },
      to: {
        http: needed(to, 'Missing or invalid from/to parameters'),
        mcp: needed(to, 'Missing or invalid fields: from/to'),
      },
      sessionId,
      entityKind,
      entityId,
      maxEvents: {
        http: {
          ...named('max_events', maxEvents),
          schema: {
            type: 'integer',
            minimum: 1,
            description:
              'Optional cap for accumulated events. Defaults to 5000 and must not exceed 20000, unless the server is configured otherwise.',
          },
        },
        mcp: maxEvents,
      },
    },
    run: (memory, { from: start, to: end, ...options }) =>
      memory.temporal.diffState(start, end, options),
  }),
  operation({
    name: 'listEvents',
    http: { method: 'GET', path: '/v1/events/log' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_list_events',
      core: false,
      description: 'List memory events in reverse chronological order for inspection.',
    },
    params: eventQuery,
    run: async (memory, query) => serializeTimelineResult(await memory.temporal.listMemoryEvents(query)),
  }),
];

export const STREAM_CHANGES = operation({
  name: 'streamChanges',
  http: { method: 'GET', path: '/v1/changes/stream' },
  auth: 'tenant',
  mcp: {
    toolName: 'memory_stream_changes',
    core: false,
    description: 'List durable change events after an optional cursor.',
  },
  params: {
    cursor: eventCursor(),
    sessionId: { http: sessionId.http, mcp: text() },
    entityKind: {
      http: entityKind.http,
      mcp: { ...text(), schema: oneOf(ENTITY_KINDS).schema } as typeof entityKind.mcp,
    },
    entityId: { http: entityId.http, mcp: text() },
    limit: { mcp: limit() },
  },
  run: async (memory, query) => serializeTimelineResult(await memory.temporal.listMemoryEvents(query)),
  stream: async ({ limit: _limit, ...query }, { server, scope }, { send, signal }) => {
    const memory = await server.getManager(scope);
    send({ type: 'connected', cursor: await memory.temporal.resolveChangeStreamCursor(query.cursor) });
    const changes = memory.temporal.streamChanges({ ...query, pollIntervalMs: 250, signal });
    for await (const event of changes) send(event);
  },
});
