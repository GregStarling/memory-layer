/**
 * A model of a store that several callers use at once. The calls are the product's own, from
 * adapters/shared/domain. Modelled is only what a store adds to them: tables, the lock on the head
 * of the tenant, and transactions that others see once they are committed. Each request of a call
 * is a step. Between two of them anybody else may come in, and the caller may stop for ever.
 */
import { vi } from 'vitest';

import { createJournal, createTableStore } from '../../adapters/memory/tables.js';
import type { Operation, Table, TableRequest } from '../../adapters/shared/domain/port.js';
import { run } from '../../core/belief/program.js';

export type Row = { id: number } & Record<string, unknown>;
export type Tables = Readonly<Record<string, readonly Row[]>>;

export interface Call {
  name: string;
  /** Begins the call. `claim` is the last one that the caller was given. */
  run(claim: number): Operation<unknown>;
}

export interface Caller {
  /** What it may do next, a list for each call that it has left. */
  plan: readonly (readonly Call[])[];
  /** The call it is in the midst of, with every answer so far and when it came. */
  doing: { call: Call; answers: readonly { answer: unknown; at: number }[] } | null;
  /** The tables as its transaction has them, from the lock or the first write on. */
  own: Tables | null;
  claim: number;
  told: readonly unknown[];
}

export interface StoreState {
  now: number;
  tables: Tables;
  /** Who holds the head of the tenant. */
  holder: number | null;
  callers: readonly Caller[];
  nextId: number;
  /** The events of the last commit, each with its row as others saw it until then. */
  news: readonly { type: string; was: Row | undefined }[];
}

/** What a store does. All but TODAY are faults that a release once had. */
export interface Rules {
  /** Whether a read that is about to write keeps everybody else out until the commit. */
  locks: boolean;
  /** What a write asks of the row it read: its version, its holder and status, or nothing. */
  compares: 'version' | 'holder' | 'nothing';
  /** Whether a new claim takes the row, and so the id, of the one before it. */
  reusesClaims: boolean;
}
export const TODAY: Rules = { locks: true, compares: 'version', reusesClaims: false };

export const CLAIMS = 'work_claims_current';
export const HANDOFFS = 'handoff_records';

export const callerWith = (plan: Caller['plan'], claim = 0): Caller => ({
  plan,
  doing: null,
  own: null,
  claim,
  told: [],
});

let clock = 0;

/** Runs with the clock of the calls in the hands of the model, and without chance. */
export function withModelClock<T>(body: () => T): T {
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock * 1000);
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    return body();
  } finally {
    now.mockRestore();
    random.mockRestore();
  }
}

/** What a table answers, by the rules of the in-memory store, and its rows after that. */
function ask(table: Table, rows: readonly Row[], request: TableRequest) {
  const store = createTableStore(createJournal(), () => '');
  const held = store.rowsOf(table as Table<Row>);
  for (const row of rows) held.put(row.id, row);
  return { answer: store.answer(request), rows: held.all() };
}

/** Answers the reads of a finished state. */
export const readFrom =
  (tables: Tables) =>
  <T>(operation: Operation<T>): T =>
    run(operation, (request) => {
      if (request.op === 'record') throw new Error('A read logs nothing');
      return ask(request.table, tables[request.table.name] ?? [], request).answer;
    });

/** The claim that the answer of a call gives to the caller, if it does. */
function claimGiven(told: unknown, tables: Tables): number | undefined {
  if (told === null || typeof told !== 'object') return undefined;
  const { id, status, claim_token: token } = told as Partial<Row>;
  if (token !== undefined) return id;
  return status === 'accepted' ? tables[CLAIMS]?.at(-1)?.id : undefined;
}

const isWrite = ({ op }: TableRequest): boolean => op !== 'select';
const needsLock = (request: TableRequest): boolean =>
  request.op === 'select' ? request.lock === true : true;

/** Lets a caller take its next step. Null when it has to wait for the lock. */
export function advance(
  state: StoreState,
  place: number,
  call: Call,
  rules: Rules,
): StoreState | null {
  const caller = state.callers[place];
  const answers = [...(caller.doing?.answers ?? [])];
  const news: { type: string; was: Row | undefined }[] = [];
  let { own } = caller;
  let { holder, nextId } = state;

  const replaced = (next: Caller): StoreState['callers'] =>
    state.callers.map((other, i) => (i === place ? next : other));

  function finish(told: unknown, isKept: boolean): StoreState {
    const tables = isKept && own ? own : state.tables;
    return {
      now: state.now,
      tables,
      holder: holder === place ? null : holder,
      nextId,
      news: isKept ? news : [],
      callers: replaced({
        ...callerWith(caller.plan.slice(1), claimGiven(told, tables) ?? caller.claim),
        told: [...caller.told, told],
      }),
    };
  }

  function record(row: Row, type: string): string {
    const table = 'claim_token' in row ? CLAIMS : HANDOFFS;
    news.push({ type, was: state.tables[table]?.find(({ id }) => id === row.id) });
    return String(news.length);
  }

  function answerTo(request: TableRequest): unknown {
    if (isWrite(request)) own ??= state.tables;
    if (request.op === 'record') {
      return request.changes.map(({ before, after, type }) => record((after ?? before) as Row, type));
    }
    const { table } = request;
    const tables = own ?? state.tables;
    const rows = tables[table.name] ?? [];
    let asked: TableRequest = request;
    if (request.op === 'insert') {
      if (request.rows.length !== 1) throw new Error('A job operation inserts one row at a time');
      const row = request.rows[0] as Row;
      const isTaken = ({ work_item_id: item }: Row): boolean => item === row.work_item_id;
      // The unique index of the table: an item has one claim at most.
      if (table.name === CLAIMS && rows.some(isTaken)) return [];
      const id = row.id ?? (rules.reusesClaims && table.name === CLAIMS ? 1 : nextId++);
      asked = { ...request, rows: [{ ...row, id }] };
    }
    if (request.op === 'update' && request.where.tests?.length && rules.compares !== 'version') {
      const { id } = request.where;
      const all = answers.flatMap(({ answer }) => (Array.isArray(answer) ? (answer as Row[]) : []));
      const read = all.find((row) => row.id === id && 'version' in row);
      const held = rows.find((row) => row.id === id);
      const holderOf = (row?: Row): string => JSON.stringify([row?.actor, row?.status]);
      if (rules.compares === 'holder' && holderOf(read) !== holderOf(held)) return 0;
      asked = { ...request, where: { id } };
    }
    const given = ask(table, rows, asked);
    if (isWrite(request)) own = { ...tables, [table.name]: given.rows };
    return given.answer;
  }

  try {
    clock = answers[0]?.at ?? state.now;
    const operation = call.run(caller.claim);
    let step = operation.next();
    for (const { answer, at } of answers) {
      clock = at;
      step = operation.next(answer);
    }
    clock = state.now;
    while (!step.done) {
      const request = step.value;
      if (rules.locks && needsLock(request) && holder !== place) {
        if (holder !== null) return null;
        holder = place;
        own = state.tables;
      }
      const answer = answerTo(request);
      answers.push({ answer, at: state.now });
      step = operation.next(answer);
      // Nobody sees what it writes before the commit. Without the lock on the head, the rows that
      // it has written keep others out from then on.
      if (rules.locks ? !isWrite(request) : !own) break;
    }
    if (step.done) return finish(step.value ?? null, true);
  } catch (error) {
    const { name, message } = error as Error;
    return finish(name === 'ConflictError' ? name : `${name}: ${message}`, false);
  }
  const doing = { call, answers };
  return { ...state, news, holder, nextId, callers: replaced({ ...caller, doing, own }) };
}

/** A caller stops in the midst of a call: its connection ends, and with it the transaction. */
export function stop(state: StoreState, place: number): StoreState {
  const { plan, claim, told } = state.callers[place];
  const stopped = { ...callerWith(plan.slice(1), claim), told: [...told, 'stopped'] };
  return {
    ...state,
    news: [],
    holder: state.holder === place ? null : state.holder,
    callers: state.callers.map((other, i) => (i === place ? stopped : other)),
  };
}
