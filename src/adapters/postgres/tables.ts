import { normalizeScope, type MemoryScope } from '../../contracts/identity.js';
import type { Logger } from '../../contracts/observability.js';
import type { NewMemoryEventRecord } from '../../contracts/temporal.js';
import type { NewKnowledgeMemory } from '../../contracts/types.js';
import { nowSeconds } from '../../core/validation.js';
import type { Condition } from '../shared/conditions.js';
import { EVENTS, FACTS, PAST_CLAIMS, SUMMARIES, TURNS } from '../shared/domain/index.js';
import type { Table, TableRequest, Where } from '../shared/domain/port.js';
import {
  conditionOf,
  fromColumns,
  sqlOf,
  toColumns,
  type Dialect,
} from '../shared/domain/sql.js';
import { record } from '../shared/recorder.js';
import type { PgClient } from './pool.js';

export interface TableHost {
  query: PgClient['query'];
  log(events: NewMemoryEventRecord[]): Promise<{ event_id: string }[]>;
  lockHeads(tenants: string[]): Promise<void>;
  hasVersion(version: 23 | 24): Promise<boolean>;
  /** Adds the texts of new rows to the word index. */
  indexWords(rows: MemoryScope[]): Promise<void>;
  logger?: Logger;
}

/** The payload as it was given. A host may have deleted the earlier event. */
export const WITH_BEFORE = `CASE WHEN event.before_event_id IS NULL THEN event.payload
  ELSE event.payload || jsonb_build_object('before', (
    SELECT payload->'after' FROM memory_event_log earlier
    WHERE earlier.event_id = event.before_event_id
  )) END AS payload`;

/** The largest number that an INTEGER column holds: as a date, 19 January 2038. */
const MAX_INTEGER = 2_147_483_647;

/** What the schema of 5.1.0 has no column for. */
const LATE = ['retired_reason', 'extracted_at'];

/** For JSON: half a surrogate pair is replaced, and a number that is not finite kept, as in a parameter of its own. */
function asParameter(_key: string, value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\p{Surrogate}/gu, '\ufffd');
  return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value;
}

/** Gives the question marks of a condition their numbers, behind so many parameters. */
export const numbered = (clause: string, behind = 0): string =>
  clause.replace(/\?/g, () => `$${(behind += 1)}`);

const dialect: Dialect = {
  in: (column, kind) => `${column} = ANY(?::${kind === 'number' ? 'bigint' : 'text'}[])`,
  has: (column) =>
    `EXISTS (SELECT FROM jsonb_array_elements_text(${column}) AS held WHERE held = ANY(?::text[]))`,
  // The index of a scope's turns is on the status.
  isNull: (column) => (column === 'archived_at' ? `status = 'active'` : `${column} IS NULL`),
};
const dialectOf510: Dialect = {
  ...dialect,
  isNull: (column) => (LATE.includes(column) ? 'TRUE' : dialect.isNull(column)),
};

/** With a question mark for each value. */
export function conditionFor(table: Table, where: Where): Condition {
  const { clause, params } = conditionOf(table, where, dialect);
  return { clause: clause || 'TRUE', params };
}

/** Turns and summaries also have a column that says whether they are in use. */
function statusAfter(table: Table, patch: object): object {
  if (table === TURNS && 'archived_at' in patch) return { status: 'archived' };
  return table === SUMMARIES && 'expires_at' in patch ? { status: 'expired' } : {};
}

/**
 * Answers the operations of the shared domain. Whoever adds a row, or reads one to change it, holds
 * the head of its tenant from then on, so what was read stays true until the write is done.
 */
export function createTableStore(host: TableHost) {
  const { query, log, lockHeads, hasVersion, indexWords, logger } = host;

  async function ownersOf(table: Table, { id, scope, tests = [] }: Where): Promise<string[]> {
    if (scope) return [normalizeScope(scope).tenant_id];
    const valueOf = (name: string) => tests.find(([field]) => field === name)?.[2];
    const tenant = valueOf('tenant_id');
    if (tenant !== undefined) return [tenant as string];
    // Rows asked for by anything else belong to one that was read before them.
    const ids = id === undefined ? valueOf('id') : [id];
    if (ids === undefined) return [];
    const sql = `SELECT DISTINCT tenant_id FROM ${table.name} WHERE id = ANY($1::bigint[])`;
    const { rows } = await query(sql, [ids]);
    return rows.map((row) => String(row.tenant_id));
  }

  /** A date that the column cannot hold is left out and reported; the fact still says it. */
  async function dateThatFits(name: 'valid_from' | 'valid_until', date: number | null) {
    if (date === null || date <= MAX_INTEGER) return date;
    const { rows } = await query(
      `SELECT atttypid = 'integer'::regtype AS narrow FROM pg_attribute
       WHERE attrelid = to_regclass('knowledge_memory') AND attname = $1`,
      [name],
    );
    if (!rows[0]?.narrow) return date;
    const instant = new Date(date * 1000);
    const shown = Number.isFinite(instant.getTime()) ? instant.toISOString() : String(date);
    const warning =
      `memory-layer: ${name} ${shown} ` +
      'is stored as null, because this database holds no date after 2038-01-19. ' +
      'widenPostgresColumns(pool) changes that.';
    if (logger?.warn) logger.warn(warning);
    else process.emitWarning(warning);
    return null;
  }

  /** The fields of a row, less those that the schema has no column for yet. */
  async function storable(row: object): Promise<object> {
    if (!LATE.some((name) => name in row) || (await hasVersion(23))) return row;
    return Object.fromEntries(Object.entries(row).filter(([name]) => !LATE.includes(name)));
  }

  /** For `jsonb_populate_record`. */
  const columnsOf = async (table: Table, row: object): Promise<Record<string, unknown>> =>
    toColumns(table, await storable(row), (value) => value);

  type Insert = Extract<TableRequest, { op: 'insert' }>;
  async function insert({ table, rows: given, isDated }: Insert): Promise<object[]> {
    if (given.length === 0) return [];
    const owners = given.map((row) => (row as MemoryScope).tenant_id);
    if (!table.isUnlogged) await lockHeads([...new Set(owners)]);
    const all: Record<string, unknown>[] = [];
    for (const row of given) {
      const columns = await columnsOf(table, row);
      // The 5.1.0 contract for input dates in integer columns is to round down.
      for (const key of ['created_at', 'updated_at', 'last_accessed_at']) {
        const at = columns[key];
        if (typeof at === 'number') columns[key] = Math.floor(at);
      }
      for (const name of ['valid_from', 'valid_until'] as const) {
        if (name in columns) columns[name] = await dateThatFits(name, columns[name] as number);
      }
      all.push(columns);
    }
    const names = Object.keys(all[0]).join(', ');
    let [into, values] = [names, names];
    if (table === FACTS && (await hasVersion(24))) {
      into += ', said_at';
      // At the date that the caller gave, or else now by the clock of belief programs.
      values += `, LEAST(said_at, GREATEST(${nowSeconds()},
        (SELECT last_recorded_at FROM memory_head WHERE memory_head.tenant_id = given.tenant_id)))`;
      all.forEach((row, i) => (row.said_at = isDated?.[i] ? row.created_at : null));
    }
    const { rows } = await query(
      `INSERT INTO ${table.name} (${into})
       SELECT ${values} FROM jsonb_populate_recordset(NULL::${table.name}, $1) AS given
       ON CONFLICT DO NOTHING RETURNING *`,
      [JSON.stringify(all, asParameter)],
    );
    const added = rows.map((row) => fromColumns(table, row));
    if (table === TURNS || table === FACTS) await indexWords(added);
    return added;
  }

  async function patch(table: Table, patches: ReadonlyMap<number, object>): Promise<object[]> {
    const given: Array<{ id: number; patch: object }> = [];
    for (const [id, row] of patches) given.push({ id, patch: await columnsOf(table, row) });
    const names = [...new Set(given.flatMap((row) => Object.keys(row.patch)))].join(', ');
    // What a patch does not name, it takes from the row.
    const { rows } = await query(
      `UPDATE ${table.name} held
       SET (${names}) = (SELECT ${names} FROM jsonb_populate_record(held, change.patch))
       FROM jsonb_to_recordset($1) AS change (id BIGINT, patch JSONB)
       WHERE held.id = change.id RETURNING held.*`,
      [JSON.stringify(given, asParameter)],
    );
    return rows.map((row) => fromColumns(table, row));
  }

  // On an older installation, an unrepresentable date is omitted with
  // a warning, including dates outside the range of JavaScript dates.
  async function prepare(input: NewKnowledgeMemory): Promise<NewKnowledgeMemory> {
    for (const name of ['valid_from', 'valid_until'] as const) {
      const value = input[name];
      if (value != null && Number.isFinite(value) && value > MAX_INTEGER) {
        input = { ...input, [name]: await dateThatFits(name, value) };
      }
    }
    return input;
  }

  async function answer(request: TableRequest): Promise<unknown> {
    if (request.op === 'record') {
      return (await log(request.changes.map(record))).map((event) => event.event_id);
    }
    const { table } = request;
    // The schema of 5.1.0 has no place for them.
    if (table === PAST_CLAIMS && !(await hasVersion(23))) return [];
    if (request.op === 'insert') return insert(request);
    if (request.op === 'patch') return patch(table, request.patches);
    const asksForLate = request.where.tests?.some(([field]) => LATE.includes(field));
    const isLate = !asksForLate || (await hasVersion(23));
    const locked = request.op === 'select' && request.lock;
    if (locked) await lockHeads(await ownersOf(table, request.where));
    if (request.op === 'update') {
      const row = await storable(request.patch);
      request = { ...request, patch: { ...row, ...statusAfter(table, row) } };
    }
    const isEvents = table === EVENTS && (await hasVersion(24));
    const { clause, params } = sqlOf(request, isLate ? dialect : dialectOf510, {
      hint: isEvents ? 'AS event' : '',
      shown: isEvents ? `*, ${WITH_BEFORE}` : '*',
    });
    const { rows, rowCount } = await query(
      numbered(clause) + (locked ? ' FOR UPDATE' : ''),
      params,
    );
    if (request.op !== 'select') return rowCount;
    return rows.map((row) => fromColumns(table, row));
  }
  return { answer, prepare };
}
