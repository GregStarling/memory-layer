import { ValidationError } from '../../contracts/errors.js';
import { normalizeScope, type MemoryScope } from '../../contracts/identity.js';
import type { Table, TableRequest, Test, Where } from '../shared/domain/port.js';
import { wholeText } from '../shared/input.js';
import { crossScopeVisiblePredicate } from '../shared/ordering.js';
import type { Change } from '../shared/recorder.js';

/** Everything the store has frozen, and so may keep and hand out without another copy. */
const owned = new WeakSet<object>();

/** Lists and plain objects. Others, like a date, are more than the fields they show. */
const isPlain = (value: object) =>
  Array.isArray(value) ||
  (Object.prototype.toString.call(value) === '[object Object]' &&
    typeof (value as { toJSON?: unknown }).toJSON !== 'function');

/**
 * A frozen deep copy, so that neither the one who gave a value nor the ones who get it can
 * change what is stored. What is not plain data is kept as the JSON that the SQL adapters
 * store for it. What they could not keep at all is refused.
 */
export function own<T>(value: T, name = 'value', around: readonly object[] = []): T {
  if (typeof value === 'string') return wholeText(value, name) as typeof value;
  if (typeof value === 'function') return undefined as T;
  if (value === null || typeof value !== 'object' || owned.has(value)) return value;
  if (around.includes(value)) {
    throw new ValidationError(`Memory validation: '${name}' must not contain itself`);
  }
  if (!isPlain(value)) return own(JSON.parse(JSON.stringify(value) ?? 'null'), name);
  const isList = Array.isArray(value);
  const copy = (isList ? [...value] : { ...value }) as Record<string, unknown>;
  const path = [...around, value];
  for (const [key, held] of Object.entries(copy)) {
    copy[wholeText(key, name)] = own(held, isList ? name : key, path);
  }
  owned.add(Object.freeze(copy));
  return copy as T;
}

/**
 * Lets several changes succeed or fail as one. Each change made meanwhile notes how to take
 * it back, so a transaction costs what it changes and not what is stored.
 */
export function createJournal() {
  const undo: Array<() => void> = [];
  let depth = 0;
  /** What `once` gave in the transaction that is running. */
  const found = new Map<string, string>();
  return {
    /** The same answer throughout a transaction, whatever changes meanwhile. */
    once(key: string, find: () => string): string {
      const answer = found.get(key) ?? find();
      if (depth > 0) found.set(key, answer);
      return answer;
    },
    note(takeBack: () => void): void {
      if (depth > 0) undo.push(takeBack);
    },
    transaction<T>(fn: () => T): T {
      const start = undo.length;
      depth += 1;
      try {
        return fn();
      } catch (error) {
        while (undo.length > start) undo.pop()!();
        throw error;
      } finally {
        depth -= 1;
        if (depth === 0) {
          undo.length = 0;
          found.clear();
        }
      }
    },
  };
}
export type Journal = ReturnType<typeof createJournal>;

/**
 * Values by key, in the order in which the keys were first used. Only a shelf whose keys are
 * used in rising order may remove: that is how what comes back finds its place again.
 */
export function createShelf<K extends string | number, T>(journal: Journal) {
  let values = new Map<K, T>();
  let isInOrder = true;
  return {
    get: (key: K): T | null => values.get(key) ?? null,
    all(): T[] {
      if (!isInOrder) values = new Map([...values].sort(([a], [b]) => (a < b ? -1 : 1)));
      isInOrder = true;
      return [...values.values()];
    },
    put(key: K, value: T): T {
      const kept = own(value);
      const before = values.get(key);
      journal.note(() => (before === undefined ? values.delete(key) : values.set(key, before)));
      values.set(key, kept);
      return kept;
    },
    remove(keys: K[]): void {
      for (const key of keys) {
        const before = values.get(key);
        if (before === undefined) continue;
        values.delete(key);
        journal.note(() => {
          values.set(key, before);
          isInOrder = false;
        });
      }
    },
  };
}

/** Rows that are numbered from 1 as they come. */
export function createTable<T extends { id: number }>(journal: Journal) {
  const rows = createShelf<number, T>(journal);
  let lastId = 0;
  return {
    ...rows,
    insert(build: (id: number) => T): T {
      const row = rows.put(lastId + 1, build(lastId + 1));
      lastId += 1;
      journal.note(() => (lastId -= 1));
      return row;
    },
    /** Puts the row that `patch` makes of this one in its place. */
    change: (row: T, patch: Partial<T>): T => rows.put(row.id, { ...row, ...patch }),
  };
}

/** Rows hold their scope in its normal form, so only the one asked about has to be brought into it. */
export const within = (scope: MemoryScope) => {
  // In-memory tenant lookups have always returned an empty list for unencodable names.
  if (/\p{Cs}/u.test(scope.tenant_id)) return () => false;
  const key = normalizeScope(scope);
  return (row: MemoryScope) => row.scope_id === key.scope_id &&
    row.tenant_id === key.tenant_id &&
    row.system_id === key.system_id &&
    row.workspace_id === key.workspace_id &&
    row.collaboration_id === key.collaboration_id;
};

const COMPARE: Record<Test[1], (held: any, value: any) => boolean> = {
  '=': (held, value) => held === value,
  '<>': (held, value) => held !== value,
  '<': (held, value) => held < value,
  '<=': (held, value) => held <= value,
  '>': (held, value) => held > value,
  '>=': (held, value) => held >= value,
  in: (held, values) => values.includes(held),
  has: (held, values) => held.some((item: unknown) => values.includes(item)),
  set: () => true,
  null: () => false,
};

const holds =
  (row: any) =>
  ([field, is, value]: Test) =>
    row[field] == null ? is === 'null' : COMPARE[is](row[field], value);

export function matching({ scope, level, tests = [], either }: Where): (row: any) => boolean {
  const isInside = scope && !level ? within(scope) : () => true;
  return (row) =>
    isInside(row) &&
    tests.every(holds(row)) &&
    (!either || either.some(holds(row))) &&
    (!scope || !level || crossScopeVisiblePredicate(row, scope, level));
}

/** Answers the operations of the shared domain from tables in memory. */
export function createTableStore(journal: Journal, log: (changes: Change[]) => string[]) {
  type Row = { id: number } & Record<string, unknown>;
  const tables = new Map<Table, unknown>();

  function rowsOf<T extends object = Row>(table: Table<T>) {
    const rows = tables.get(table) ?? createTable<T & { id: number }>(journal);
    tables.set(table, rows);
    return rows as ReturnType<typeof createTable<T & { id: number }>>;
  }

  // Check the entire batch before storing anything, including writes
  // that do not create events and have no surrounding transaction.
  function checkLinks(table: Table, batch: readonly object[]) {
    if (!table.references) return;
    for (const [field, target] of Object.entries(table.references)) {
      if (!target) continue;
      const rows = rowsOf(target);
      for (const item of batch) {
        const key = (item as Row)[field];
        if (key != null && !rows.get(key as number)) {
          throw new Error(`Missing ${target.name} row for ${table.name}.${field}`);
        }
      }
    }
  }

  function insert(table: Table, given: object): Row[] {
    const rows = rowsOf(table);
    const none = Object.keys(table.columns).map((field) => [field, null]);
    const row = { ...Object.fromEntries(none), ...given } as Row;
    const { unique } = table;
    if (
      unique &&
      rows.all().some((held) => unique.every((field) => held[field] === row[field]))
    ) {
      return [];
    }
    return [row.id ? rows.put(row.id, row) : rows.insert((id) => ({ ...row, id }))];
  }

  /** The rows with the ids that are asked for, or all. */
  function candidates(table: Table, { id, tests = [] }: Where): Row[] {
    const rows = rowsOf(table);
    const [, , listed] = tests.find(([field, is]) => field === 'id' && is === 'in') ?? [];
    const ids = id === undefined ? listed : [id];
    if (!ids) return rows.all();
    return [...new Set(ids as number[])].map(rows.get).filter((row) => row !== null);
  }

  function answer(request: TableRequest): unknown {
    if (request.op === 'record') return log(request.changes);
    const { table } = request;
    const rows = rowsOf(table);
    if (request.op === 'insert') {
      checkLinks(table, request.rows);
      return shown(
        table,
        request.rows.flatMap((row) => insert(table, row)),
      );
    }
    if (request.op === 'patch') {
      if (table.references) checkLinks(table, [...request.patches.values()]);
      return [...request.patches].map(([id, patch]) => rows.change(rows.get(id)!, patch));
    }
    const found = candidates(table, request.where).filter(matching(request.where));
    if (request.op === 'update') {
      if (found.length) checkLinks(table, [request.patch]);
      return found.map((row) => rows.change(row, request.patch)).length;
    }
    if (request.op === 'delete') {
      rows.remove(found.map((row) => row.id));
      return found.length;
    }
    const { newest, limit, offset = 0 } = request;
    const order = request.by ?? table.order ?? 'id';
    const sign = newest ? -1 : 1;
    const at = (row: Row): number => row[order] as number;
    found.sort((a, b) => sign * (at(a) - at(b)) || sign * (a.id - b.id));
    return shown(table, limit === undefined ? found : found.slice(offset, offset + limit));
  }

  /** Every row has a number here, also where the table has none. */
  const shown = (table: Table, rows: Row[]): object[] =>
    'id' in table.columns ? rows : rows.map(({ id: _, ...row }) => row);

  return { rowsOf, answer };
}
