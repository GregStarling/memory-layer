/**
 * Any two calls about a job, made at once: what the model says that they can end in, and what they
 * ended in on a store.
 */
import { coordinationReads } from '../../adapters/shared/domain/coordination.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type { MemoryEventRecord } from '../../contracts/temporal.js';
import {
  beginning,
  EDITS,
  jobModel,
  REPERTOIRE,
  SCOPE,
  STARTS,
  THINGS,
  type Act,
  type Start,
  type Things,
} from './coordination.js';
import { explore } from './explore.js';
import { readFrom, type Row } from './store.js';

export type Store = StorageAdapter | AsyncStorageAdapter;

export interface Pair {
  start: Start;
  acts: readonly [Act, Act];
}

const ACTS = [...Object.values(REPERTOIRE).flat(), ...EDITS];
export const PAIRS: Pair[] = STARTS.flatMap((start) =>
  ACTS.flatMap((one, i) => ACTS.slice(i).map((other): Pair => ({ start, acts: [one, other] }))),
);
export const nameOf = ({ start, acts }: Pair): string =>
  `${start}: ${acts.map(({ name }) => name).join(' || ')}`;

/** What two calls leave behind. */
interface End {
  told: readonly unknown[];
  job: unknown;
  claims: readonly object[];
  offers: readonly object[];
  log: readonly string[];
}

const EVERY_CLAIM = { includeExpired: true, includeReleased: true };
/** Different in every run, or named after the log. */
const BY_CHANCE = new Set(['claim_token', 'source_event_id', 'tenant_id']);

/** The end as text, with things named by what they are and not by their ids. */
function asText({ told, job, claims, offers, log }: End, { offers: of }: Things): string {
  const given = told.flat().filter((row) => typeof row === 'object' && row !== null) as Row[];
  const isClaim = (row: object): boolean => 'claim_token' in row;
  const ids = new Set([...given.filter(isClaim), ...(claims as Row[])].map(({ id }) => id));
  const order = [...ids].sort((a, b) => a - b);
  const nameOfRow = (row: Row): string => {
    if (isClaim(row)) return `claim ${order.indexOf(row.id)}`;
    if (!('to_actor' in row)) return 'job';
    return row.id === of.bob ? 'offer to bob' : 'offer to cat';
  };
  const plain = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(plain);
    if (typeof value === 'number') return 'an id';
    if (value === null || typeof value !== 'object') return value ?? null;
    const row = value as Row;
    const fields = Object.entries(row).filter(
      ([key]) => !BY_CHANCE.has(key) && !/^id$|_item_id$/.test(key),
    );
    return [nameOfRow(row), Object.fromEntries(fields.sort(([a], [b]) => (a < b ? -1 : 1)))];
  };
  return JSON.stringify([told, job, claims, offers].map(plain).concat([log]));
}

/** Every way in which the model lets the two calls end. */
export function endsOf({ start, acts }: Pair): Set<string> {
  const callers = acts.map((act) => ({ by: act.by, plan: [[act]] }));
  const { ends } = explore(jobModel({ start, callers, isRecorded: true }));
  return new Set(
    ends.map(({ callers: done, tables, log }) => {
      const read = readFrom(tables);
      const end = {
        told: done.map(({ told }) => told[0]),
        job: read(coordinationReads.getWorkItemById(THINGS.job)),
        claims: read(coordinationReads.listWorkClaims(SCOPE, EVERY_CLAIM)),
        offers: read(coordinationReads.listHandoffs(SCOPE)),
        log,
      };
      return asText(end, { ...THINGS, claim: 0 });
    }),
  );
}

type Making = Pick<Act, 'method' | 'args'>;
const make = (store: Store, { method, args }: Making, things: Things): unknown =>
  (store[method] as (...given: unknown[]) => unknown)(...args(things));

/** Makes the job in a tenant of its own. */
export async function prepare(store: Store, start: Start, tenant: string): Promise<Things> {
  const scope = { ...SCOPE, tenant_id: tenant };
  const things: Things = { scope, job: 0, offers: { bob: 0, cat: 0 }, claim: 0 };
  const made: number[] = [];
  for (const first of beginning(scope, start)) {
    made.push(((await make(store, first, things)) as Row).id);
    things.job = made[0];
  }
  const [, bob, cat, claim = 0] = made;
  return { ...things, offers: { bob, cat }, claim };
}

/** The calls on a store. Only ann knows of a claim, as the model has it. */
export const callsOf = ({ acts }: Pair, things: Things): Array<(store: Store) => unknown> =>
  acts.map((act) => (store) => {
    const known = act.by === 'ann' ? things : { ...things, claim: 0 };
    return make(store, act, known);
  });

/** What a call was told, as the model puts it. */
export function toldBy(result: PromiseSettledResult<unknown>): unknown {
  if (result.status === 'fulfilled') return result.value ?? null;
  const { name, message } = result.reason as Error;
  return name === 'ConflictError' ? name : `${name}: ${message}`;
}

/** An event whose `before` is not what the event before it left, as text. */
function brokenChain(events: MemoryEventRecord[]): string | null {
  const last = new Map<string, unknown>();
  const known = (row: unknown): string =>
    JSON.stringify({ ...(row as object), source_event_id: 0 });
  for (const { entity_kind: kind, entity_id: id, event_type: type, payload } of events) {
    const thing = `${kind} ${id}`;
    const { before, after } = payload as { before?: unknown; after?: unknown };
    if (before && last.has(thing) && known(before) !== known(last.get(thing))) {
      return `${type} of ${thing}`;
    }
    last.set(thing, after);
  }
  return null;
}

/** What is left on a store, or what is wrong with its log. */
export async function endOn(
  store: Store,
  { start }: Pair,
  things: Things,
  results: readonly PromiseSettledResult<unknown>[],
): Promise<string> {
  const { scope, job } = things;
  const { events } = await store.listMemoryEvents(scope, { limit: 1000 });
  const broken = brokenChain(events);
  if (broken) return `the log says something else of what was before: ${broken}`;
  const end = {
    told: results.map(toldBy),
    job: await store.getWorkItemById(job),
    claims: await store.listWorkClaims(scope, EVERY_CLAIM),
    offers: await store.listHandoffs(scope),
    log: events.slice(beginning(scope, start).length).map(({ event_type: type }) => type),
  };
  return asText(end, things);
}
