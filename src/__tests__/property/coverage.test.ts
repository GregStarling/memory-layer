/**
 * Does the comparison look at everything? A read that it never makes, or makes and does not
 * compare, would hide any fault. So every read of the storage contract is broken in turn, in
 * a way that changes nothing but its answer, and every write loses one field or argument at
 * a time. The comparison has to notice each, with all the known breaks allowed for: what a
 * break hides beyond its own fault shows here too. What cannot be noticed is in UNSEEN
 * and LOST_UNSEEN, each with the reason.
 *
 * Writes are broken on SQLite only, because each try is undone in the same breath. Postgres
 * gets the same writes with the same fields, and has to show the same as memory.
 */
import { isDeepStrictEqual } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import type { MemoryScope } from '../../contracts/identity.js';
import { MEMORY, POSTGRES_ENABLED, SQLITE, Session, difference, openPostgres, shown } from './backends.js';
import type { Allowance, Backend, Row, Store } from './backends.js';
import { BREAKS, compare } from './differential.js';
import { EVERYTHING, MANY, NEIGHBOUR, NEIGHBOURS } from './everything.js';
import { NAMED, REST } from './fields.js';
import { SCOPES } from './kit.js';

const TIMEOUT = 3_600_000;
type Call = (...args: unknown[]) => unknown;
/** Checked by upkeep.test.ts against looking at every fact and changing each: a store need not have them. */
const UPKEEP = ['countKnowledge', 'filterKnowledge', 'listBrokenAssociations', 'listDueKnowledge', 'listIdleKnowledge', 'listMisdatedKnowledge', 'retireKnowledgeMemories', 'updateKnowledgeMemories'];
/** Checked by contract-new-members.ts, belief-store.test.ts and indexes.test.ts, one adapter at a time. */
const ELSEWHERE = [...UPKEEP, 'close', 'transaction', 'findRetiredWithoutReason', 'findRulings', 'findTurnsByWords', 'listEntitiesAt', 'readBeliefs', 'resolveCut', 'runBeliefProgram', 'runRankProgram', 'sign'];
const METHODS = (() => {
  const store = createSQLiteAdapter(':memory:');
  store.close();
  return Object.keys(store).filter((key) => typeof (store as unknown as Record<string, unknown>)[key] === 'function' && !ELSEWHERE.includes(key)).sort();
})();
const READS = METHODS.filter((method) => /^(get|list|search)/.test(method));

/** The same store, with every call of a method going through `through`. */
const wrapped = (store: Store, through: (method: string, call: Call, args: unknown[]) => unknown): Store =>
  new Proxy(store, {
    get(target, key, receiver) {
      const held = Reflect.get(target, key, receiver) as unknown;
      return typeof held === 'function' ? (...args: unknown[]) => through(String(key), (...given) => (held as Call).apply(target, given), args) : held;
    },
  });

// ── Faults in answers ───────────────────────────────────────────────────────

/** Changes an answer that may be a promise. */
const then = (value: unknown, change: (value: unknown) => unknown): unknown => (value instanceof Promise ? value.then(change) : change(value));
type Hit = { item: Record<string, unknown> };
/** Changes the list in an answer: a plain one, a page of items or events, or none. */
function ofList(answer: unknown, change: (items: unknown[]) => unknown[]): unknown {
  if (Array.isArray(answer)) return change(answer);
  const page = answer as { items?: unknown[]; events?: unknown[] } | null;
  if (Array.isArray(page?.items)) return { ...page, items: change(page.items) };
  if (Array.isArray(page?.events)) return { ...page, events: change(page.events) };
  return answer;
}
const listOf = (answer: unknown): unknown[] => { let found = answer === null || typeof answer !== 'object' ? [] : [answer]; ofList(answer, (items) => { found = items as object[]; return items; }); return found; };
const isRow = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const rowOf = (item: unknown): Record<string, unknown> | null => (!isRow(item) ? null : 'rank' in item && 'item' in item ? (item as Hit).item : item);
const other = (value: unknown): unknown => {
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'boolean') return !value;
  if (typeof value === 'string') return `${value}1`;
  if (Array.isArray(value)) return value.length > 0 ? [] : ['a'];
  return value === null ? 'a' : Object.keys(value as object).length > 0 ? {} : { a: 1 };
};
const changing = (field: string) => (item: unknown): unknown => {
  const row = rowOf(item);
  if (!row || !Object.hasOwn(row, field)) return item;
  const changed = { ...row, [field]: other(row[field]) };
  return row === item ? changed : { ...(item as Hit), item: changed };
};
const isScope = (value: unknown): value is MemoryScope => isRow(value) && 'tenant_id' in value;

const otherTenant = (arg: unknown): unknown => (isScope(arg) ? { ...arg, tenant_id: arg.tenant_id === 't1' ? 't2' : 't1' } : arg);
/** Whether an answer is one thing or none, and no list. */
const isSingle = (answer: unknown): boolean => listOf(answer)[0] === answer || (!isRow(answer) && !Array.isArray(answer));

type Fault = (call: Call, args: unknown[]) => unknown;
/** Each makes a fault of its own, because the first one remembers. */
const FAULTS: Record<string, () => Fault> = {
  'keeps its first answer': () => {
    const kept = new Map<string, unknown>();
    return (call, args) => {
      const key = JSON.stringify(args);
      if (!kept.has(key)) kept.set(key, then(call(...args), (answer) => structuredClone(answer)));
      return kept.get(key);
    };
  },
  'leaves out the last one': () => (call, args) => then(call(...args), (answer) => (Array.isArray(answer) || isRow(ofList(answer, () => [])) && listOf(answer)[0] !== answer ? ofList(answer, (items) => items.slice(0, -1)) : null)),
  'turns the order around': () => (call, args) => then(call(...args), (answer) => ofList(answer, (items) => [...items].reverse())),
  'shows another tenant too': () => (call, args) =>
    then(call(...args), (own) => then(call(...args.map(otherTenant)), (theirs) =>
      (isSingle(own) ? theirs ?? own : ofList(own, (items) => [...items, ...listOf(theirs)])))),
  'shows another tenant instead of nothing': () => (call, args) =>
    then(call(...args), (own) => (own === null || listOf(own).length === 0 ? call(...args.map(otherTenant)) : own)),
};
/** Those that change nothing of what a method can answer. */
const POINTLESS: Record<string, (answers: { lists: boolean; scoped: boolean }) => boolean> = {
  'turns the order around': ({ lists }) => !lists,
  'shows another tenant too': ({ scoped }) => !scoped,
  'shows another tenant instead of nothing': ({ scoped }) => !scoped,
};

/** What the comparison cannot notice. Each line has to be true of every adapter it names. */
const UNSEEN: ReadonlyArray<{ on: readonly string[]; faults: RegExp; why: string }> = [
  { on: ['sqlite', 'postgres'], faults: /^getCompactionLogById keeps its first answer$/, why: 'A log never changes.' },
  { on: ['sqlite', 'postgres'], faults: /^getExisting(KnowledgeMemory|Playbook|WorkingMemory)Ids keeps its first answer$/, why: 'These things are never deleted, so what once existed still does.' },
  { on: ['sqlite', 'postgres'], faults: / changes claim_token$/, why: 'DOCUMENTED: a random value.' },
  { on: ['sqlite', 'postgres'], faults: /^getContextMonitor changes id$/, why: 'DOCUMENTED: the id of the row.' },
  { on: ['sqlite', 'postgres'], faults: / changes (source_)?event_id$/, why: 'DOCUMENTED: the numbers used as event ids.' },
  { on: ['sqlite', 'postgres'], faults: /^getMemoryEventsByEntity changes causation_id$/, why: 'It names a change by the number of an event. whole-changes.test.ts holds it.' },
  { on: ['postgres'], faults: / changes recorded_at$|^getTemporalWatermark changes updated_at$/, why: 'The break postgres-server-time.' },
];
/** The head of the log is that of the tenant, whatever else the scope says. */
const UNSEEN_LEAKS = Object.keys(NEIGHBOUR).filter((field) => field !== 'tenant_id').map((field) => `getTemporalWatermark forgets ${field}`);
/** The same for lost fields. */
const LOST_UNSEEN: Record<string, string> = {
  ...Object.fromEntries(['tenant_id', 'system_id', 'workspace_id', 'collaboration_id', 'scope_id'].map((field) => [`insertPlaybookRevision without ${field}`, 'A revision gets the scope of its playbook, in every adapter.'])),
};

interface Attempt { method: string; fault: Fault; ofField: boolean; noticed: boolean }

/**
 * Makes every read of a session, telling `heard` what each call answered. The result breaks
 * the reads: it tries a fault at every place its method is used for, and says whether one of
 * them then shows something else.
 */
async function listen(session: Session, words: readonly string[], sound: Row, allow: Allowance, heard: (method: string, args: unknown[], answer: unknown) => void): Promise<(attempt: Attempt) => Promise<boolean>> {
  const reading = (store: Store) => new Session(session.backend, store, session.scopes, session.labels).reads(words);
  const places = new Map<string, Set<string>>();
  let place = '';
  for (const [key, read] of Object.entries(reading(wrapped(session.store, (method, call, args) => {
    places.set(method, (places.get(method) ?? new Set()).add(place));
    return then(call(...args), (answer) => { heard(method, args, answer); return answer; });
  })))) {
    place = key;
    await read();
  }
  let current: Attempt;
  const faulty = reading(wrapped(session.store, (method, call, args) => (method === current.method ? current.fault(call, args) : call(...args))));
  return async (attempt) => {
    current = attempt;
    // One place is enough to notice a fault. If there is none, the fault has seen them all.
    for (const key of places.get(attempt.method) ?? []) {
      // There is no field to change where nothing is shown.
      if (attempt.ofField && (!Object.hasOwn(sound, key) || sound[key] === null || (Array.isArray(sound[key]) && sound[key].length === 0))) continue;
      const seen = await Promise.resolve().then(faulty[key]).catch(() => '(it throws)');
      if (difference(shown(Object.hasOwn(sound, key) ? { [key]: sound[key] } : {}), shown({ [key]: seen }), allow, 'reads')) return true;
    }
    return false;
  };
}

const breakable = async (backend: Backend): Promise<{ missed: string[]; read: string[] }> => {
  const attempts = new Map<string, Attempt>();
  const read = new Set<string>();
  await compare([MEMORY, backend], EVERYTHING, BREAKS, {
    steps: false,
    atLook: async ([, session], [sound], words, allow) => {
      const notices = await listen(session, words, sound, allow, (method, args, answer) => {
        read.add(method);
        const kinds = { lists: !isSingle(answer), scoped: args.some(isScope) };
        const add = (name: string, make: () => Fault): void => { if (!attempts.has(`${method} ${name}`)) attempts.set(`${method} ${name}`, { method, fault: make(), ofField: name.startsWith('changes '), noticed: false }); };
        for (const [name, make] of Object.entries(FAULTS)) if (!POINTLESS[name]?.(kinds)) add(name, make);
        for (const item of listOf(answer)) {
          for (const field of Object.keys(rowOf(item) ?? {})) add(`changes ${field}`, () => (call, given) => then(call(...given), (found) => (isSingle(found) ? changing(field)(found) : ofList(found, (items) => items.map(changing(field))))));
        }
      });
      for (const attempt of attempts.values()) attempt.noticed ||= await notices(attempt);
    },
  });
  return { missed: [...attempts].filter(([, { noticed }]) => !noticed).map(([name]) => name).sort(), read: [...read].sort() };
};

/** The reads that show A, where there is nothing, a neighbour of A when they forget a field of the scope, and nobody notices. */
const leaking = async (backend: Backend): Promise<string[]> => {
  const missed: string[] = [];
  await compare([MEMORY, backend], NEIGHBOURS, BREAKS, {
    steps: false,
    atLook: async ([, session], [sound], words, allow) => {
      const scoped = new Set<string>();
      const notices = await listen(session, words, sound, allow, (method, args) => { if (args.some(isScope)) scoped.add(method); });
      for (const method of scoped) {
        for (const [field, neighbour] of Object.entries(NEIGHBOUR)) {
          const forgets = (arg: unknown): unknown => (isScope(arg) && isDeepStrictEqual(arg, SCOPES.A) ? SCOPES[neighbour] : arg);
          if (!(await notices({ method, fault: (call, args) => call(...args.map(forgets)), ofField: false, noticed: false }))) missed.push(`${method} forgets ${field}`);
        }
      }
    },
  });
  return missed;
};

let postgres: Awaited<ReturnType<typeof openPostgres>> | null = null;
beforeAll(async () => {
  if (POSTGRES_ENABLED) postgres = await openPostgres();
}, 60_000);
afterAll(async () => {
  await postgres?.close();
});

const ADAPTERS = [{ name: 'sqlite', get: (): Backend => SQLITE }, ...(POSTGRES_ENABLED ? [{ name: 'postgres', get: (): Backend => postgres! }] : [])];

describe('every read', () => {
  it.each(ADAPTERS)('of $name is made, and no fault in its answer stays unseen', { timeout: TIMEOUT }, async ({ name, get }) => {
    const { missed, read } = await breakable(get());
    expect(read).toEqual(READS);
    const excused = UNSEEN.filter(({ on }) => on.includes(name));
    expect(missed.filter((fault) => !excused.some(({ faults }) => faults.test(fault)))).toEqual([]);
    expect(excused.filter(({ faults }) => !missed.some((fault) => faults.test(fault)))).toEqual([]);
  });
});

describe('every scope', () => {
  it.each(ADAPTERS)('of $name shows nothing of one that differs in a single field, and a read that forgets the field is noticed', { timeout: TIMEOUT }, async ({ get }) => {
    expect(await leaking(get())).toEqual(UNSEEN_LEAKS);
  });
});

describe('every write', () => {
  it('is made with every field, and none can be lost unseen', { timeout: TIMEOUT }, async () => {
    const tried = new Map<string, boolean>();
    await compare([MEMORY, SQLITE], EVERYTHING, BREAKS, {
      steps: false,
      before: ([memory, sqlite], op, allow) => {
        if (['wait', 'look', 'atomic', 'caught'].includes(op.op)) return;
        const calls: Array<{ method: string; args: unknown[] }> = [];
        const sound = memory.rehearse(op);
        const against = (store: Store) => difference(sound, sqlite.rehearse(op, store), allow, op.op);
        expect(against(wrapped(sqlite.store, (method, call, args) => { calls.push({ method, args }); return call(...args); }))).toBeNull();
        for (const { method, args } of calls) {
          const attempt = (what: string, change: (given: unknown[]) => unknown[]): void => {
            const name = `${method} ${what}`;
            if (!tried.get(name)) tried.set(name, against(wrapped(sqlite.store, (_method, call, given) => call(...change(given)))) !== null);
          };
          args.forEach((arg, i) => {
            const put = (value: unknown) => (given: unknown[]): unknown[] => given.map((old, j) => (j === i ? value : old));
            if (Array.isArray(arg)) attempt(`without the last of argument ${i}`, put(arg.slice(0, -1)));
            else if (method in NAMED && isRow(arg) && !(isScope(arg) && i > 0)) {
              for (const [key, given] of Object.entries(arg)) if (given !== undefined) attempt(`without ${key}`, put({ ...arg, [key]: undefined }));
            } else if (arg !== undefined) attempt(`without argument ${i}`, put(undefined));
          });
        }
      },
    });
    const wanted = Object.entries(NAMED).flatMap(([method, names]) => [...names, ...Object.keys(REST[method as keyof typeof NAMED] ?? {})].map((field) => `${method} without ${field}`));
    expect(wanted.filter((name) => !tried.has(name))).toEqual([]);
    const written = new Set([...tried.keys()].map((name) => name.split(' ')[0]));
    expect(METHODS.filter((method) => !READS.includes(method) && !written.has(method))).toEqual([]);
    expect([...tried].filter(([, noticed]) => !noticed).map(([name]) => name).sort()).toEqual(Object.keys(LOST_UNSEEN).sort());
  });
});

describe('every list', () => {
  it.each(ADAPTERS)('of $name gives as many as in memory when nobody says how many', { timeout: TIMEOUT }, async ({ get }) => {
    await compare([MEMORY, get()], MANY, BREAKS, { steps: false });
  });
});
