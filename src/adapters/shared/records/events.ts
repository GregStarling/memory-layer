import type { MemoryScope, ScopeLevel } from '../../../contracts/identity.js';
import { normalizeTemporalId } from '../../../contracts/temporal.js';
import type {
  MemoryEventEntityKind,
  MemoryEventQuery,
  MemoryEventRecord,
  NewMemoryEventRecord,
  NewSessionStateProjection,
  NewTemporalProjectionWatermark,
  SessionStateProjection,
  TemporalProjectionWatermark,
  TimelineResult,
} from '../../../contracts/temporal.js';
import { nowSeconds } from '../../../core/validation.js';
import { boundedLimit, dateOf } from '../input.js';
import { givenCause } from '../recorder.js';
import {
  find,
  record,
  select,
  type Operation,
  type Table,
  type Test,
  type Where,
} from '../domain/port.js';
import { put, rowOf, SCOPE_COLUMNS } from '../domain/rows.js';

/** An event is as private as the thing that it shows, whose text it has. */
const SHOWN_CLASS = `COALESCE(payload -> 'after' ->> 'visibility_class',
  payload -> 'before' ->> 'visibility_class', 'private')`;

export const EVENTS: Table<MemoryEventRecord> = {
  name: 'memory_event_log',
  key: 'event_id',
  order: 'event_id',
  columns: {
    event_id: 'text',
    ...SCOPE_COLUMNS,
    session_id: 'text',
    actor_id: 'text',
    actor_kind: 'text',
    actor_system_id: 'text',
    actor_display_name: 'text',
    actor_metadata: 'json',
    entity_kind: 'text',
    entity_id: 'text',
    event_type: 'text',
    payload: 'json',
    causation_id: 'text',
    correlation_id: 'text',
    created_at: 'number',
    recorded_at: 'number',
  },
  names: { visibility_class: SHOWN_CLASS },
};

/** The row of a new event, which has the `mark` of its change unless the host names a cause. */
export const eventRow = (input: NewMemoryEventRecord, mark: string | null) => ({
  ...(rowOf(EVENTS, input) as Omit<MemoryEventRecord, 'event_id'>),
  payload: input.payload ?? {},
  causation_id: givenCause(input) ?? mark,
  created_at: dateOf(input.created_at),
});

const SESSION_STATES: Table<SessionStateProjection> = {
  name: 'session_state_current',
  columns: {
    ...SCOPE_COLUMNS,
    session_id: 'text',
    currentObjective: 'text',
    blockers: 'list',
    assumptions: 'list',
    pendingDecisions: 'list',
    activeTools: 'list',
    recentOutputs: 'list',
    updatedAt: 'number',
    source_event_id: 'text',
  },
  names: {
    currentObjective: 'current_objective',
    pendingDecisions: 'pending_decisions',
    activeTools: 'active_tools',
    recentOutputs: 'recent_outputs',
    updatedAt: 'updated_at',
  },
};

export const WATERMARKS: Table<TemporalProjectionWatermark> = {
  name: 'projection_watermarks',
  isUnlogged: true,
  columns: {
    projection_name: 'text',
    last_event_id: 'text',
    updated_at: 'number',
    cutover_at: 'number',
    metadata: 'json',
  },
};

/** Events in the order they were written, which is that of their ids. A caller may backdate `created_at`. */
function* listEvents(where: Where, query: MemoryEventQuery = {}): Operation<TimelineResult> {
  const { cursor, startAt, endAt, entityKind, entityId } = query;
  const limit = boundedLimit(query.limit ?? 100);
  const asked: Array<Test | false> = [
    cursor != null && ['event_id', '>', normalizeTemporalId(cursor)],
    // Postgres does not compare a whole number with an infinite one.
    Number.isFinite(startAt) && ['created_at', '>=', startAt],
    Number.isFinite(endAt) && ['created_at', '<=', endAt],
    !!query.sessionId && ['session_id', '=', query.sessionId],
    !!entityKind && ['entity_kind', '=', entityKind],
    !!entityId && ['entity_id', '=', entityId],
    !!query.exceptType && ['event_type', '<>', query.exceptType],
    !!query.visibilityClass && ['visibility_class', '=', query.visibilityClass],
  ];
  const found = yield* select(
    EVENTS,
    { ...where, tests: asked.filter((test) => test !== false) },
    {
      limit: limit + 1,
      ...(entityKind && entityId && { via: 'memory_event_by_entity' }),
    },
  );
  const events = found.slice(0, limit);
  return { events, nextCursor: found.length > limit ? events[limit - 1].event_id : null };
}

export const eventReads = {
  listMemoryEvents: (scope: MemoryScope, query?: MemoryEventQuery) =>
    listEvents({ scope }, query),

  listMemoryEventsCrossScope: (
    scope: MemoryScope,
    level: ScopeLevel,
    query?: MemoryEventQuery,
  ) => listEvents({ scope, level }, query),

  getMemoryEventsByEntity: (
    scope: MemoryScope,
    entityKind: MemoryEventEntityKind,
    entityId: string,
    query?: MemoryEventQuery,
  ) => listEvents({ scope }, { ...query, entityKind, entityId }),

  getMemoryEventsBySession: (scope: MemoryScope, sessionId: string, query?: MemoryEventQuery) =>
    listEvents({ scope }, { ...query, sessionId }),

  getSessionState: (scope: MemoryScope, sessionId: string) =>
    find(SESSION_STATES, { scope, tests: [['session_id', '=', sessionId]] }),
};

/** The watermark as it is stored. That of the log is better read from the heads of the tenants. */
export const readWatermark = (name: string): Operation<TemporalProjectionWatermark | null> =>
  find(WATERMARKS, { tests: [['projection_name', '=', name]] });

export const eventWrites = {
  *upsertSessionState(input: NewSessionStateProjection): Operation<SessionStateProjection> {
    const { session_id, source_event_id: source } = input;
    const { after } = yield* put(
      SESSION_STATES,
      input,
      { session_id },
      {
        currentObjective: input.currentObjective,
        blockers: input.blockers,
        assumptions: input.assumptions,
        pendingDecisions: input.pendingDecisions,
        activeTools: input.activeTools,
        recentOutputs: input.recentOutputs,
        updatedAt: input.updatedAt,
        source_event_id: source == null ? null : normalizeTemporalId(source),
      },
    );
    yield* record({ type: 'session_state.updated', after, at: after.updatedAt });
    return after;
  },
};

export const watermarkWrites = {
  *upsertTemporalWatermark(
    input: NewTemporalProjectionWatermark,
  ): Operation<TemporalProjectionWatermark> {
    const { projection_name, cutover_at = null, metadata = null } = input;
    const { after } = yield* put(
      WATERMARKS,
      undefined,
      { projection_name },
      {
        last_event_id: normalizeTemporalId(input.last_event_id),
        updated_at: input.updated_at ?? nowSeconds(),
        cutover_at,
        metadata,
      },
    );
    return after;
  },
};
