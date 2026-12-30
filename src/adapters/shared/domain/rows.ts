import { ConflictError } from '../../../contracts/errors.js';
import { normalizeScope, type MemoryScope } from '../../../contracts/identity.js';
import type { TemporalId } from '../../../contracts/temporal.js';
import type { PaginatedResult, PaginationOptions } from '../../../contracts/types.js';
import { nowSeconds } from '../../../core/validation.js';
import type { Change } from '../recorder.js';
import { resolvePaginationOptions } from '../search.js';
import { find, insert, insertAll, patchAll, record, recordAll, select, update } from './port.js';
import type { Operation, Table, Test, Where } from './port.js';

export const SCOPE_COLUMNS = {
  tenant_id: 'text',
  system_id: 'text',
  workspace_id: 'text',
  collaboration_id: 'text',
  scope_id: 'text',
} as const;

interface Logged {
  id: number;
  version?: number;
  source_event_id?: TemporalId | null;
}

/** For a row that names the last event about it. */
const stampOf = ({ columns }: Table, eventId: TemporalId): { source_event_id?: TemporalId } =>
  'source_event_id' in columns ? { source_event_id: eventId } : {};

/** Adds a row and logs it. Null when a unique index has no place for it. */
export function* add<T extends Logged>(
  table: Table<T>,
  row: Partial<T>,
  event: Omit<Change, 'after'>,
): Operation<T | null> {
  const after = yield* insert(table, row);
  if (!after) return null;
  const stamp = stampOf(table, yield* record({ ...event, after }));
  if (stamp.source_event_id) yield* update(table, { id: after.id }, stamp as Partial<T>);
  return { ...after, ...stamp };
}

/** Adds rows and logs each at its own date. */
export function* addAll<T extends Logged & { created_at: number }>(
  table: Table<T>,
  rows: Partial<T>[],
  type: Change['type'],
  isDated?: boolean[],
): Operation<T[]> {
  const added = yield* insertAll(table, rows, isDated);
  yield* recordAll(added.map((after) => ({ type, after, at: after.created_at })));
  return added;
}

/** Changes a row and logs it, if the row still has the version that was read. */
export function* change<T extends Logged>(
  table: Table<T>,
  before: T,
  patch: Partial<T>,
  event: Omit<Change, 'before' | 'after'>,
): Operation<T> {
  const { id, version } = before;
  const next = version === undefined ? patch : { ...patch, version: version + 1 };
  const after = { ...before, ...next };
  const stamp = stampOf(table, yield* record({ ...event, before, after }));
  const asRead: Test[] = version === undefined ? [] : [['version', '=', version]];
  const changed = yield* update(table, { id, tests: asRead }, { ...next, ...stamp });
  if (changed === 0) throw new ConflictError(`${table.name} ${id} was changed by somebody else`);
  return { ...after, ...stamp };
}

type Alteration = Omit<Change, 'before' | 'after' | 'patch'>;

/**
 * Changes the row with this id and logs it, if it is there and `patchOf` finds something to change.
 * Gives the row as it was, or null.
 */
export function* alter<T extends Logged>(
  table: Table<T>,
  id: number,
  patchOf: (row: T) => Partial<T> | null,
  event: Alteration,
): Operation<T | null> {
  const before = yield* find(table, { id }, { lock: true });
  const patch = before && patchOf(before);
  if (!before || !patch) return null;
  yield* change(table, before, patch, event.refs ? event : { ...event, patch });
  return before;
}

/** Changes rows as they were just read, each by its patch, and logs those. Gives all as they are now. */
export function* alterAll<T extends Logged>(
  table: Table<T>,
  rows: T[],
  patchOf: (row: T) => Partial<T>,
  event: Alteration,
): Operation<T[]> {
  const wanted = rows.map((row): [number, Partial<T>] => [row.id, patchOf(row)]);
  const patches = new Map(wanted.filter(([, patch]) => !isEmpty(patch)));
  if (patches.size === 0) return rows;
  const after = new Map((yield* patchAll(table, patches)).map((row) => [row.id, row]));
  const changes = rows.map((before) => {
    const { id } = before;
    return { ...event, before, after: after.get(id), patch: patches.get(id) };
  });
  yield* recordAll(changes.filter(({ patch }) => patch));
  return rows.map((row) => after.get(row.id) ?? row);
}

/** Those of the ids that are there, each once. */
export function* existing(table: Table, ids: number[]): Operation<number[]> {
  const asked = [...new Set(ids)];
  if (asked.length === 0) return [];
  const rows: Logged[] = yield* select(
    table,
    { tests: [['id', 'in', asked]] },
    { by: null, only: 'id' },
  );
  const found = new Set(rows.map(({ id }) => id));
  return asked.filter((id) => found.has(id));
}

/** One page of rows in the order of their ids. */
export function* page<T extends { id: number }>(
  table: Table<T>,
  where: Where,
  options?: PaginationOptions,
): Operation<PaginatedResult<T>> {
  const { limit, offset, cursor } = resolvePaginationOptions(options);
  const isBehind: Test[] = cursor > 0 ? [['id', '>', cursor]] : [];
  const rows = yield* select(
    table,
    { ...where, tests: [...(where.tests ?? []), ...isBehind] },
    { by: 'id', limit: limit + 1, offset: cursor > 0 ? 0 : offset },
  );
  const items = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return { items, hasMore, nextCursor: hasMore ? items[limit - 1].id : null };
}

/**
 * A new row: what the input says of the fields of the table, or else the default, or else null. A
 * host may hand in more than it should, so what the store alone decides has to be set after this.
 */
export function rowOf<T>(table: Table<T>, input: object, defaults: Partial<T> = {}): Partial<T> {
  const key = table.key ?? 'id';
  const fields = Object.keys(table.columns).filter((field) => field !== key);
  const said: Partial<T> = Object.assign({}, input, normalizeScope(input as MemoryScope));
  return Object.fromEntries(
    (fields as Array<keyof T>).map((field) => [field, said[field] ?? defaults[field] ?? null]),
  ) as Partial<T>;
}

/** The fields of a patch that say something. */
export function given<T extends object>(patch: T, fields: ReadonlyArray<keyof T>): Partial<T> {
  const said = fields.filter((field) => patch[field] !== undefined);
  return Object.fromEntries(said.map((field) => [field, patch[field]])) as Partial<T>;
}

export const isEmpty = (patch: object): boolean => Object.keys(patch).length === 0;

/** Sets the row that a scope, or the whole store, has for a key. */
export function* put<T extends object>(
  table: Table<T>,
  scope: MemoryScope | undefined,
  key: Partial<T>,
  values: Partial<T>,
): Operation<{ before: T | null; after: T }> {
  const now = nowSeconds();
  const tests = Object.entries(key).map(([field, value]): Test => [field, '=', value]);
  const patch = 'updated_at' in table.columns ? { updated_at: now, ...values } : values;
  const before = yield* find(table, { scope, tests }, { lock: !table.isUnlogged });
  if (before) {
    yield* update(table, { scope, tests }, patch);
    return { before, after: { ...before, ...patch } };
  }
  const created = 'created_at' in table.columns ? { created_at: now } : {};
  const row = { ...(scope && normalizeScope(scope)), ...key, ...patch, ...created };
  const after = yield* insert(table, row);
  // Without the lock on a head another may have been first.
  return after ? { before, after } : yield* put(table, scope, key, values);
}
