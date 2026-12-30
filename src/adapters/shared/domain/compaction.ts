import type { MemoryScope } from '../../../contracts/identity.js';
import type {
  CompactionLog,
  ContextMonitor,
  ContextMonitorUpsert,
  NewCompactionLog,
} from '../../../contracts/types.js';
import {
  validateContextMonitorUpsert,
  validateNewCompactionLog,
} from '../../../core/validation.js';
import { boundedLimit, dateOf } from '../input.js';
import { find, insert, select, type Operation, type Table } from './port.js';
import { given, put, SCOPE_COLUMNS } from './rows.js';

const COMPACTIONS: Table<CompactionLog> = {
  name: 'compaction_log',
  isUnlogged: true,
  order: 'id',
  columns: {
    id: 'number',
    session_id: 'text',
    ...SCOPE_COLUMNS,
    trigger_type: 'text',
    turn_id_start: 'number',
    turn_id_end: 'number',
    turns_compacted: 'number',
    tokens_compacted_estimate: 'number',
    working_memory_id: 'number',
    active_turn_count_before: 'number',
    active_turn_count_after: 'number',
    duration_ms: 'number',
    model_call_made: 'flag',
    error: 'text',
    created_at: 'number',
  },
};

/** One for each scope. */
const MONITORS: Table<ContextMonitor> = {
  name: 'context_monitor',
  isUnlogged: true,
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    compaction_state: 'text',
    last_compaction_at: 'number',
    active_turn_count: 'number',
    active_token_estimate: 'number',
    compaction_score: 'number',
    updated_at: 'number',
  },
};

export const compactionReads = {
  getCompactionLogById: (id: number) => find(COMPACTIONS, { id }),

  getRecentCompactionLogs: (scope: MemoryScope, limit = 10) =>
    select(COMPACTIONS, { scope }, { newest: true, limit: boundedLimit(limit) }),

  getContextMonitor: (scope: MemoryScope) => find(MONITORS, { scope }),
};

export const compactionWrites = {
  *insertCompactionLog(input: NewCompactionLog): Operation<CompactionLog> {
    const log = yield* insert(COMPACTIONS, {
      ...validateNewCompactionLog(input),
      session_id: input.session_id,
      trigger_type: input.trigger_type,
      turn_id_start: input.turn_id_start,
      turn_id_end: input.turn_id_end,
      turns_compacted: input.turns_compacted,
      tokens_compacted_estimate: input.tokens_compacted_estimate,
      working_memory_id: input.working_memory_id,
      active_turn_count_before: input.active_turn_count_before,
      active_turn_count_after: input.active_turn_count_after,
      duration_ms: input.duration_ms,
      model_call_made: input.model_call_made ?? false,
      error: input.error ?? null,
      created_at: dateOf(input.created_at),
    });
    return log!;
  },

  /** A time of the last compaction that is left out stays as it was, and null clears it. */
  *upsertContextMonitor(input: ContextMonitorUpsert): Operation<ContextMonitor> {
    const { after } = yield* put(
      MONITORS,
      validateContextMonitorUpsert(input),
      {},
      {
        compaction_state: input.compaction_state,
        active_turn_count: input.active_turn_count,
        active_token_estimate: input.active_token_estimate,
        compaction_score: input.compaction_score,
        ...given(input, ['last_compaction_at']),
      },
    );
    return after;
  },
};
