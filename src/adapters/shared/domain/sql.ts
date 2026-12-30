import type { ActorRef } from '../../../contracts/coordination.js';
import { visibleAt, within, type Condition } from '../conditions.js';
import type { Kind, Table, TableRequest, Test, Where } from './port.js';

type Row = Record<string, unknown>;

/** The columns of an actor after the name of its field, and what they hold. */
const ACTOR = {
  kind: 'actor_kind',
  id: 'actor_id',
  system_id: 'system_id',
  display_name: 'display_name',
  metadata: 'metadata',
} as const satisfies Record<string, keyof ActorRef>;

const asJson = (value: unknown): string | null => (value == null ? null : JSON.stringify(value));

const columnOf = ({ names }: Table, field: string): string => names?.[field] ?? field;

/** The fields that are given, as their columns hold them. `write` makes text of what is JSON. */
export function toColumns(
  table: Table,
  row: object,
  write: (value: unknown) => unknown = asJson,
): Row {
  const cells = Object.entries(row).flatMap(([field, value]): [string, unknown][] => {
    const kind = table.columns[field] as Kind;
    if (value === undefined) return [];
    if (['json', 'list', 'numbers'].includes(kind))
      return [[columnOf(table, field), write(value)]];
    if (kind !== 'actor') return [[columnOf(table, field), value]];
    return Object.entries(ACTOR).map(([column, part]) => {
      const held = (value as ActorRef)[part];
      return [`${field}_${column}`, part === 'metadata' ? write(held) : (held ?? null)];
    });
  });
  return Object.fromEntries(cells);
}

/** What a column of JSON holds. Text that is none counts as nothing. */
export function fromJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const listIn = (value: unknown, isItem: (item: unknown) => boolean): unknown[] =>
  Array.isArray(value) ? value.filter(isItem) : [];

function fromColumn(kind: Kind, field: string, row: Row): unknown {
  const value = row[field];
  if (kind === 'text') return value == null ? null : String(value);
  if (kind === 'number') return value == null ? null : Number(value);
  if (kind === 'actor') {
    const parts = Object.entries(ACTOR).map(([column, part]) => {
      const held = row[`${field}_${column}`];
      return [part, part === 'metadata' ? fromJson(held) : held];
    });
    return Object.fromEntries(parts);
  }
  if (kind === 'json') return fromJson(value);
  if (kind === 'list') return listIn(fromJson(value), (item) => typeof item === 'string');
  if (kind === 'numbers') return listIn(fromJson(value), Number.isInteger);
  return Boolean(value);
}

/** The row that these columns hold. */
export function fromColumns<T>(table: Table<T>, row: object): T {
  const { columns, names = {} } = table;
  const held: Row = {};
  // A list of facts runs through here for every field, so nothing is built on the way.
  for (const field in columns) {
    held[field] = fromColumn(columns[field], names[field] ?? field, row as Row);
  }
  return held as T;
}

/** What SQLite and Postgres say in different ways. A question mark stands for a list of values. */
export interface Dialect {
  /** That a column holds one of the values, which are whole numbers or text. */
  in(column: string, kind: Kind): string;
  /** That the list in a column has one of them. */
  has(column: string): string;
  isNull(column: string): string;
}

function testOf(table: Table, [field, is, value]: Test, dialect: Dialect): Condition {
  const column = columnOf(table, field);
  if (is === 'null') return { clause: dialect.isNull(column), params: [] };
  if (is === 'set') return { clause: `${column} IS NOT NULL`, params: [] };
  if (is === 'has') return { clause: dialect.has(column), params: [value] };
  const isIn = is === 'in' && dialect.in(column, table.columns[field] as Kind);
  return { clause: isIn || `${column} ${is} ?`, params: [value] };
}

const joined = (conditions: Condition[], word: 'AND' | 'OR'): Condition => ({
  clause: conditions.map(({ clause }) => clause).join(` ${word} `),
  params: conditions.flatMap(({ params }) => params),
});

export function conditionOf(
  table: Table,
  { id, scope, level, tests = [], either }: Where,
  dialect: Dialect,
): Condition {
  const all = tests.map((test) => testOf(table, test, dialect));
  if (scope) {
    all.unshift(
      level ? visibleAt(scope, level, columnOf(table, 'visibility_class')) : within(scope),
    );
  }
  if (id !== undefined) all.unshift({ clause: 'id = ?', params: [id] });
  if (either) {
    const any = joined(
      either.map((test) => testOf(table, test, dialect)),
      'OR',
    );
    all.push({ ...any, clause: `(${any.clause})` });
  }
  return joined(all, 'AND');
}

/**
 * The statement for a request, with a question mark for each value. `shown` are the columns, and
 * `hint` stands behind the table.
 */
export function sqlOf(
  request: Extract<TableRequest, { op: 'select' | 'update' | 'delete' }>,
  dialect: Dialect,
  { shown = '*', hint = '' } = {},
): Condition {
  const { table } = request;
  const { clause, params } = conditionOf(table, request.where, dialect);
  if (request.op === 'select') {
    const { by = table.order, newest, limit, offset = 0, only } = request;
    const { key = 'id' } = table;
    const order = [`${by} ${newest ? 'DESC' : 'ASC'}`];
    if (by !== key) order.push(`${key} ${newest ? 'DESC' : 'ASC'}`);
    const all =
      `SELECT ${only ?? shown} FROM ${table.name} ${hint} WHERE ${clause}` +
      (by ? ` ORDER BY ${order.join(', ')}` : '');
    if (limit === undefined) return { clause: all, params };
    return offset > 0
      ? { clause: `${all} LIMIT ? OFFSET ?`, params: [...params, limit, offset] }
      : { clause: `${all} LIMIT ?`, params: [...params, limit] };
  }
  if (request.op === 'delete') {
    return { clause: `DELETE FROM ${table.name} WHERE ${clause}`, params };
  }
  const patch = toColumns(table, request.patch);
  const changes = Object.keys(patch).map((name) => `${name} = ?`);
  return {
    clause: `UPDATE ${table.name} SET ${changes.join(', ')} WHERE ${clause}`,
    params: [...Object.values(patch), ...params],
  };
}
