import type Database from 'better-sqlite3';

import type { MemoryEventRecord } from '../../contracts/temporal.js';
import { EVENTS, type TableRequest } from '../shared/domain/index.js';
import type { Condition } from '../shared/conditions.js';
import type { Table, Where } from '../shared/domain/port.js';
import {
  conditionOf,
  fromColumns,
  fromJson,
  sqlOf,
  toColumns,
  type Dialect,
} from '../shared/domain/sql.js';
import type { Change } from '../shared/recorder.js';
import { lacksLateChanges, pendingSummaries } from './schema.js';

type Row = Record<string, unknown>;

/** That a column holds one of the values of a list in JSON. */
export const IN_LIST = 'IN (SELECT value FROM json_each(?))';

/** A value as its column holds it. */
export function toColumn(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : (value ?? null);
}

/** For an event that names the one before it: how that one left the thing. */
const WITH_IMAGE_BEFORE = `*, (
  SELECT earlier.payload -> '$.after' FROM memory_event_log AS earlier
  WHERE earlier.event_id = memory_event_log.before_event_id
) AS image_before`;

/** How an event left the thing. A row that names its last event names this one, whose id its payload could not know. */
export function imageLeftBy(eventId: number, after: string): object | null {
  const image = fromJson(after) as Row | null;
  if (image && 'source_event_id' in image) image.source_event_id = String(eventId);
  return image;
}

function eventFrom(row: Row): MemoryEventRecord {
  const event = fromColumns(EVENTS, row);
  const { before_event_id: id, image_before: after } = row;
  if (after) event.payload.before = imageLeftBy(id as number, after as string);
  return event;
}

/** Answers the operations of the shared domain. */
export function createTableStore(db: Database.Database, log: (changes: Change[]) => number[]) {
  const dialect: Dialect = {
    in: (column) => `${column} ${IN_LIST}`,
    has: (column) => `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value ${IN_LIST})`,
    isNull: (column) => (column === 'extracted_at' ? pendingSummaries(db) : `${column} IS NULL`),
  };
  /** An older file gets its new indexes with the first write, and is read without them until then. */
  const using = (index: string): string => (lacksLateChanges(db) ? '' : `INDEXED BY ${index}`);

  /** `more` are columns that the table does not show. */
  function insertRow(table: Table, row: object, more: Row = {}): Database.RunResult {
    const columns = { ...toColumns(table, row), ...more };
    const names = Object.keys(columns);
    const into = `${table.name} (${names.join(', ')})`;
    return db
      .prepare(`INSERT INTO ${into} VALUES (${names.map(() => '?')}) ON CONFLICT DO NOTHING`)
      .run(...Object.values(columns).map(toColumn));
  }

  function insert(table: Table, row: object): Row[] {
    const { changes, lastInsertRowid } = insertRow(table, row);
    // RETURNING would take SQLite longer than to look the row up.
    return changes === 0 ? [] : rowsOf(table, 'rowid = ?', Number(lastInsertRowid));
  }

  const rowsOf = (table: Table, where: string, ...values: unknown[]): Row[] =>
    (db.prepare(`SELECT * FROM ${table.name} WHERE ${where}`).all(...values) as Row[]).map(
      (row) => fromColumns(table, row),
    );

  function patch(table: Table, patches: ReadonlyMap<number, object>): Row[] {
    const alike = new Map<string, { values: Row; ids: number[] }>();
    for (const [id, given] of patches) {
      const values = toColumns(table, given);
      const key = JSON.stringify(values);
      const group = alike.get(key) ?? { values, ids: [] };
      alike.set(key, group);
      group.ids.push(id);
    }
    for (const { values, ids } of alike.values()) {
      const sets = Object.keys(values).map((column) => `${column} = ?`);
      db.prepare(`UPDATE ${table.name} SET ${sets.join(', ')} WHERE id ${IN_LIST}`).run(
        ...Object.values(values).map(toColumn),
        JSON.stringify(ids),
      );
    }
    return rowsOf(table, `id ${IN_LIST}`, JSON.stringify([...patches.keys()]));
  }

  function answer(request: TableRequest): unknown {
    if (request.op === 'record') return log(request.changes).map(String);
    const { table } = request;
    if (request.op === 'insert') return request.rows.flatMap((row) => insert(table, row));
    if (request.op === 'patch') return patch(table, request.patches);
    const { clause, params } = sqlOf(request, dialect, {
      shown: table === EVENTS ? WITH_IMAGE_BEFORE : '*',
      hint: request.op === 'select' && request.via ? using(request.via) : '',
    });
    const statement = db.prepare(clause);
    const values = params.map(toColumn);
    if (request.op !== 'select') return statement.run(...values).changes;
    const toRow = table === EVENTS ? eventFrom : (row: Row) => fromColumns(table, row);
    return (statement.all(...values) as Row[]).map(toRow);
  }

  function conditionFor(table: Table, where: Where): Condition {
    const { clause, params } = conditionOf(table, where, dialect);
    return { clause: clause || '1', params: params.map(toColumn) };
  }

  return { answer, conditionFor, insertRow, using };
}
