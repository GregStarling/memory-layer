import type { MemoryScope, ScopeLevel } from '../../../contracts/identity.js';
import type { Change } from '../recorder.js';

/** What a field of a row is in its column. A `list` is one of texts. An `actor` takes five columns. */
export type Kind = 'text' | 'number' | 'flag' | 'json' | 'list' | 'numbers' | 'actor';

export interface Table<T = any> {
  name: string;
  columns: { readonly [Field in keyof T]-?: Kind };
  /** For fields whose columns have another name, or that SQL works out from others. */
  names?: { readonly [field: string]: string };
  /** Foreign keys also enforced when there is no SQL engine. */
  references?: Partial<Record<keyof T & string, Table>>;
  /** What numbers the rows, if it is not `id`. */
  key?: keyof T & string;
  /** Rows come in the order of this field, then of their ids. A table without is only asked for single rows. */
  order?: 'id' | (keyof T & string);
  /** No event tells of its rows, so a write needs neither the head of its tenant nor a transaction. */
  isUnlogged?: true;
  /** Together these stand only once, in all scopes. */
  unique?: ReadonlyArray<keyof T & string>;
}

export type Test =
  | readonly [field: string, is: '=' | '<>' | '<' | '<=' | '>' | '>=', value: unknown]
  /** The field is one of the values, or a list with one of them. */
  | readonly [field: string, is: 'in' | 'has', values: readonly unknown[]]
  | readonly [field: string, is: 'null' | 'set'];

/** Which rows. A `level` asks for what the scope may see there, not only for its own rows. */
export interface Where {
  id?: number;
  scope?: MemoryScope;
  level?: ScopeLevel;
  /** As in SQL, nothing compares with null. */
  tests?: readonly Test[];
  /** At least one of these. */
  either?: readonly Test[];
}

export interface Reading {
  /** Another order than that of the table. Ties use the id in the same direction. */
  by?: string | null;
  newest?: boolean;
  limit?: number;
  /** So many rows are passed over. Only with a limit. */
  offset?: number;
  /** The one field that is needed. */
  only?: string;
  /** The rows are about to be changed: nobody else may until the write is done. */
  lock?: boolean;
  /** The index that SQLite takes, if it is there. Its planner does not know that it leads to fewer rows. */
  via?: string;
}

export type TableRequest =
  /** Answered with the rows. */
  | ({ op: 'select'; table: Table; where: Where } & Reading)
  /**
   * Answered with the rows, less those that a unique index has no place for. `isDated` tells which
   * of them have their `created_at` from the caller.
   */
  | { op: 'insert'; table: Table; rows: object[]; isDated?: boolean[] }
  /** Changes each row in its own way. Answered with the rows as they are then. */
  | { op: 'patch'; table: Table; patches: ReadonlyMap<number, object> }
  /** These two are answered with the number of rows. */
  | { op: 'update'; table: Table; where: Where; patch: object }
  | { op: 'delete'; table: Table; where: Where }
  /** Answered with the ids of the events. */
  | { op: 'record'; changes: Change[] };

/** An operation of the store, written once: it yields what it wants of the tables and is given the answer. */
export type Operation<T> = Generator<TableRequest, T, unknown>;

function* ask<T>(request: TableRequest): Operation<T> {
  return (yield request) as T;
}

export const recordAll = (changes: Change[]): Operation<string[]> =>
  ask({ op: 'record', changes });

export function* record(change: Change): Operation<string> {
  return (yield* recordAll([change]))[0];
}

export const select = <T>(table: Table<T>, where: Where, reading?: Reading): Operation<T[]> =>
  ask({ op: 'select', table, where, ...reading });

export function* find<T>(table: Table<T>, where: Where, reading?: Reading): Operation<T | null> {
  const first: Reading = where.id === undefined ? { limit: 1 } : { by: null };
  const [row] = yield* select(table, where, { ...reading, ...first });
  return row ?? null;
}

export const insertAll = <T>(
  table: Table<T>,
  rows: Partial<T>[],
  isDated?: boolean[],
): Operation<T[]> => ask({ op: 'insert', table, rows, isDated });

export function* insert<T>(table: Table<T>, row: Partial<T>): Operation<T | null> {
  return (yield* insertAll(table, [row]))[0] ?? null;
}

export const patchAll = <T>(
  table: Table<T>,
  patches: ReadonlyMap<number, Partial<T>>,
): Operation<T[]> => ask({ op: 'patch', table, patches });

export const update = <T>(table: Table<T>, where: Where, patch: Partial<T>): Operation<number> =>
  ask({ op: 'update', table, where, patch });

export const remove = (table: Table, where: Where): Operation<number> =>
  ask({ op: 'delete', table, where });

type Operations = Record<string, (...args: any[]) => Operation<unknown>>;
type Result<Ops extends Operations, Name extends keyof Ops> =
  ReturnType<Ops[Name]> extends Operation<infer T> ? T : never;

type Methods<Ops extends Operations> = {
  [Name in keyof Ops]: (...args: Parameters<Ops[Name]>) => Result<Ops, Name>;
};
type AsyncMethods<Ops extends Operations> = {
  [Name in keyof Ops]: (...args: Parameters<Ops[Name]>) => Promise<Result<Ops, Name>>;
};

/** The operations as methods of a store, which says how it runs one. */
export function methodsOf<Ops extends Operations>(
  operations: Ops,
  perform: <T>(operation: () => Operation<T>) => T,
): Methods<Ops>;
export function methodsOf<Ops extends Operations>(
  operations: Ops,
  perform: <T>(operation: () => Operation<T>) => Promise<T>,
): AsyncMethods<Ops>;
export function methodsOf(
  operations: Operations,
  perform: (operation: () => Operation<unknown>) => unknown,
): object {
  const methods = Object.entries(operations).map(([name, operation]) => [
    name,
    (...args: unknown[]) => perform(() => operation(...args)),
  ]);
  return Object.fromEntries(methods);
}
