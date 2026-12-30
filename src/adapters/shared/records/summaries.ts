import type { MemoryScope } from '../../../contracts/identity.js';
import type { NewWorkingMemory, TimeRange, WorkingMemory } from '../../../contracts/types.js';
import { nowSeconds, validateNewWorkingMemory } from '../../../core/validation.js';
import { boundedLimit } from '../input.js';
import { createdIn } from '../domain/coordination.js';
import { find, select, type Operation, type Reading, type Table } from '../domain/port.js';
import { addAll, alter, existing, rowOf, SCOPE_COLUMNS } from '../domain/rows.js';
import { inSession } from './turns.js';

const A_DAY = 86_400;

export const SUMMARIES: Table<WorkingMemory> = {
  name: 'working_memory',
  order: 'created_at',
  columns: {
    id: 'number',
    session_id: 'text',
    ...SCOPE_COLUMNS,
    summary: 'text',
    key_entities: 'list',
    topic_tags: 'list',
    turn_id_start: 'number',
    turn_id_end: 'number',
    turn_count: 'number',
    compaction_trigger: 'text',
    created_at: 'number',
    expires_at: 'number',
    promoted_to_knowledge_id: 'number',
    episode_recap: 'json',
    extracted_at: 'number',
    schema_version: 'number',
  },
};

/** Those that have not expired, the newest first. */
const current = (scope: MemoryScope, sessionId?: string, reading?: Reading) =>
  select(
    SUMMARIES,
    {
      scope,
      tests: inSession(sessionId),
      either: [
        ['expires_at', 'null'],
        ['expires_at', '>', nowSeconds()],
      ],
    },
    { by: 'id', newest: true, ...reading },
  );

export const summaryReads = {
  getWorkingMemoryById: (id: number) => find(SUMMARIES, { id }),
  getExistingWorkingMemoryIds: (ids: number[]) => existing(SUMMARIES, ids),

  getWorkingMemoryBySession: (sessionId: string, scope: MemoryScope) =>
    select(SUMMARIES, { scope, tests: inSession(sessionId) }),

  getActiveWorkingMemory: (scope: MemoryScope, sessionId?: string) =>
    current(scope, sessionId, { newest: false }),

  *getLatestWorkingMemory(scope: MemoryScope, sessionId?: string) {
    const [latest = null] = yield* current(scope, sessionId, { limit: 1 });
    return latest;
  },

  getWorkingMemoryByTimeRange: (scope: MemoryScope, range: TimeRange) =>
    select(SUMMARIES, { scope, tests: createdIn(range) }),

  listUnextractedWorkingMemory: (scope: MemoryScope, limit: number) =>
    select(
      SUMMARIES,
      { scope, tests: [['extracted_at', 'null']] },
      { limit: boundedLimit(limit) },
    ),
};

export const summaryWrites = {
  *insertWorkingMemory(input: NewWorkingMemory): Operation<WorkingMemory> {
    validateNewWorkingMemory(input);
    const at = nowSeconds();
    const row = {
      ...rowOf(SUMMARIES, input),
      created_at: at,
      expires_at: input.expires_at === undefined ? at + A_DAY : input.expires_at,
      promoted_to_knowledge_id: null,
      extracted_at: null,
      schema_version: 1,
    };
    return (yield* addAll(SUMMARIES, [row], 'working_memory.created'))[0];
  },

  *expireWorkingMemory(id: number): Operation<void> {
    const at = nowSeconds();
    const event = { type: 'working_memory.expired', at } as const;
    yield* alter(SUMMARIES, id, () => ({ expires_at: at }), event);
  },

  *markWorkingMemoryPromoted(id: number, factId: number): Operation<void> {
    const refs = { knowledge_memory_id: factId };
    const event = { type: 'working_memory.promoted', refs, at: nowSeconds() } as const;
    yield* alter(SUMMARIES, id, () => ({ promoted_to_knowledge_id: factId }), event);
  },

  *markWorkingMemoryExtracted(id: number, at: number): Operation<void> {
    const event = { type: 'working_memory.extracted', at: nowSeconds() } as const;
    yield* alter(
      SUMMARIES,
      id,
      (row) => (row.extracted_at == null ? { extracted_at: at } : null),
      event,
    );
  },
};
