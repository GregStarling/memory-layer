import type { MemoryScope } from '../../../contracts/identity.js';
import type { NewTurn, PaginationOptions, TimeRange, Turn } from '../../../contracts/types.js';
import { estimateTokens } from '../../../core/tokens.js';
import { validateNewTurn } from '../../../core/validation.js';
import { boundedLimit, dateOf, wholeText } from '../input.js';
import { createdIn } from '../domain/coordination.js';
import { find, select, type Operation, type Table, type Test } from '../domain/port.js';
import { addAll, alter, page, rowOf, SCOPE_COLUMNS } from '../domain/rows.js';

export const TURNS: Table<Turn> = {
  name: 'turns',
  order: 'created_at',
  columns: {
    id: 'number',
    session_id: 'text',
    ...SCOPE_COLUMNS,
    actor: 'text',
    role: 'text',
    content: 'text',
    priority: 'number',
    token_estimate: 'number',
    created_at: 'number',
    archived_at: 'number',
    compaction_log_id: 'number',
    schema_version: 'number',
  },
};

export const isActive: Test = ['archived_at', 'null'];

/** Of one session, if it is given. */
export const inSession = (sessionId?: string): Test[] =>
  sessionId ? [['session_id', '=', sessionId]] : [];

export const turnReads = {
  getTurnById: (id: number) => find(TURNS, { id }),

  getActiveTurns: (scope: MemoryScope, sessionId?: string) =>
    select(
      TURNS,
      { scope, tests: [isActive, ...inSession(sessionId)] },
      { by: 'id', via: 'idx_turns_active' },
    ),

  getActiveTurnsPaginated: (scope: MemoryScope, options?: PaginationOptions) =>
    page(TURNS, { scope, tests: [isActive] }, options),

  getTurnsByTimeRange: (scope: MemoryScope, range: TimeRange) =>
    select(TURNS, { scope, tests: createdIn(range) }),

  getTurnsBeside(
    scope: MemoryScope,
    { id, session_id }: Pick<Turn, 'id' | 'session_id'>,
    count: number,
  ): Operation<Turn[]> {
    const isBefore = count < 0;
    const tests: Test[] = [
      ['session_id', '=', session_id],
      ['id', isBefore ? '<' : '>', id],
    ];
    return select(
      TURNS,
      { scope, tests },
      { by: 'id', newest: isBefore, limit: Math.abs(count) },
    );
  },

  getArchivedTurnRange(sessionId: string, startId: number, endId: number, scope: MemoryScope) {
    const tests: Test[] = [
      ['session_id', '=', sessionId],
      ['id', '>=', startId],
      ['id', '<=', endId],
      ['archived_at', 'set'],
    ];
    return select(TURNS, { scope, tests }, { by: 'id' });
  },
};

// Postgres hosts may log a tool call with no text, and use priorities
// outside the standard range. They must still survive a REAL round trip.
function* insertTurns(inputs: NewTurn[], legacyPostgres = false): Operation<Turn[]> {
  const rows = inputs.map((input) => {
    const priority = input.priority;
    const exact =
      priority != null &&
      priority >= 0 &&
      priority < 2 ** 24 &&
      Math.fround(priority) === priority;
    validateNewTurn(
      legacyPostgres
        ? {
            ...input,
            content: input.content === '' ? '-' : input.content,
            priority: exact ? undefined : priority,
          }
        : input,
    );
    return {
      ...rowOf(TURNS, input, {
        priority: input.role === 'system' ? 1.5 : 1,
        token_estimate: estimateTokens(input.content),
      }),
      content: wholeText(input.content, 'content'),
      created_at: dateOf(input.created_at),
      archived_at: null,
      compaction_log_id: null,
      schema_version: 1,
    };
  });
  return yield* addAll(TURNS, rows, 'turn.created');
}

export const turnWrites = {
  insertTurns,

  *insertTurn(input: NewTurn, legacyPostgres?: boolean): Operation<Turn> {
    return (yield* insertTurns([input], legacyPostgres))[0];
  },

  *archiveTurn(
    id: number,
    archivedAt: number,
    compactionLogId: number,
    allowNull = false,
  ): Operation<void> {
    boundedLimit(id, 'id');
    boundedLimit(archivedAt, 'archivedAt');
    if (!allowNull || compactionLogId !== null) {
      boundedLimit(compactionLogId, 'compactionLogId');
    }
    yield* alter(
      TURNS,
      id,
      ({ archived_at: before }) =>
        before === null ? { archived_at: archivedAt, compaction_log_id: compactionLogId } : null,
      { type: 'turn.archived', at: archivedAt },
    );
  },
};
