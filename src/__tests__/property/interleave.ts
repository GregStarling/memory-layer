/**
 * Runs several calls to Postgres at once, one statement at a time and in a given order,
 * so that a race between them always ends the same way, however busy the machine is.
 *
 * Every caller has an adapter and a connection of its own. Each statement waits for its
 * turn. After one was sent, nobody goes on until it is answered or waits for a lock that
 * another caller holds: the order alone decides what is seen and what is locked.
 */
import type { Pool, PoolClient } from 'pg';

import { createPostgresAdapter } from '../../adapters/postgres/index.js';
import { Session, after } from './backends.js';
import type { Backend, Outcome, Row, Store } from './backends.js';
import { SCOPES, failureKind, violated } from './kit.js';
import type { History, Op, Property } from './kit.js';

type State = 'thinking' | 'ready' | 'sent' | 'done';

/** Is given a store and the pool below it, both on the one connection of its caller. */
type OnStore<T> = (store: Store, pool: Pool) => Promise<T>;

/** Callers with their own connections, for one race after another. */
export interface Callers {
  /** Before each statement `next` says who of those that can go on does. */
  race<T>(calls: ReadonlyArray<OnStore<T>>, next: (ready: Array<{ place: number; does: string }>) => number): Promise<Array<PromiseSettledResult<T>>>;
  close(): void;
}

export async function openCallers(pool: Pool, count: number): Promise<Callers> {
  const clients: PoolClient[] = [];
  // Closed, not reused: a caller that failed may have left anything open.
  const close = (): void => { for (const client of clients.splice(0)) client.release(true); };
  try {
    for (let i = 0; i < count; i += 1) clients.push(await pool.connect());
    // Only a superuser may set this. Without it a deadlock takes a second to be noticed.
    for (const client of clients) await client.query('SET deadlock_timeout = 100').catch(() => undefined);
    const pids = (await Promise.all(clients.map((client) => client.query('SELECT pg_backend_pid() AS pid')))).map(({ rows }) => (rows[0] as { pid: number }).pid);

    const states: State[] = clients.map(() => 'done');
    const go: Array<() => void> = [];
    const sql: string[] = [];
    let gated = false;
    const send = async (i: number, args: unknown[]): Promise<unknown> => {
      if (gated) {
        sql[i] = String(args[0]);
        await new Promise<void>((resolve) => { go[i] = resolve; states[i] = 'ready'; });
        states[i] = 'sent';
      }
      try {
        return await (clients[i].query as (...given: unknown[]) => Promise<unknown>)(...args);
      } finally {
        states[i] = 'thinking';
      }
    };
    // A caller has one connection: what it sends at once goes one after the other.
    const last: Array<Promise<unknown>> = clients.map(() => Promise.resolve());
    const statement = (i: number) => (...args: unknown[]): Promise<unknown> => {
      const answer = last[i].then(() => send(i, args));
      last[i] = answer.catch(() => undefined);
      return answer;
    };
    const pools = clients.map((_client, i) => {
      const query = statement(i);
      return { query, connect: async () => ({ query, release: () => undefined }) } as unknown as Pool;
    });
    const stores = pools.map((own) => createPostgresAdapter(own));
    // The first use of an adapter reads the version of the schema, which is no part of the race.
    for (const store of stores) await store.getTemporalWatermark();

    /** Waits until every caller is at its next statement, waits for a lock, or is done. */
    const settle = async (): Promise<void> => {
      for (;;) {
        await new Promise((resolve) => setImmediate(resolve));
        if (states.includes('thinking')) continue;
        const sent = pids.filter((_pid, i) => states[i] === 'sent');
        if (sent.length === 0) return;
        // Only for each other: who waits for a vacuum goes on by itself.
        const { rows } = await pool.query('SELECT count(*)::int AS waiting FROM unnest($1::int[]) AS pid WHERE pg_blocking_pids(pid) && $2::int[]', [sent, pids]);
        // Asked again if an answer came in the meantime. If all wait for each other, Postgres ends one of them.
        const same = sent.length === states.filter((state) => state === 'sent').length && !states.includes('thinking');
        if (same && (rows[0] as { waiting: number }).waiting === sent.length && states.includes('ready')) return;
      }
    };

    return {
      async race(calls, next) {
        states.fill('done');
        calls.forEach((_call, i) => { states[i] = 'thinking'; });
        gated = true;
        const results = Promise.allSettled(calls.map(async (call, i) => { try { return await call(stores[i], pools[i]); } finally { states[i] = 'done'; } }));
        for (;;) {
          await settle();
          const ready = states.flatMap((state, place) => (state === 'ready' ? [{ place, does: sql[place] }] : []));
          if (ready.length === 0) break;
          const caller = next(ready);
          states[caller] = 'thinking';
          go[caller]();
        }
        gated = false;
        return results;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * `order` holds the numbers of the callers. Those that cannot go on when it is their turn
 * are passed over. After the last one, the first caller that can go on does.
 */
export async function interleave<T>(pool: Pool, calls: ReadonlyArray<OnStore<T>>, order: readonly number[]): Promise<Array<PromiseSettledResult<T>>> {
  const callers = await openCallers(pool, calls.length);
  const turns = [...order];
  try {
    return await callers.race(calls, (ready) => {
      const canGo = (caller: number | undefined): boolean => ready.some(({ place }) => place === caller);
      let next = turns.shift();
      while (next !== undefined && !canGo(next)) next = turns.shift();
      return next ?? ready[0].place;
    });
  } finally {
    callers.close();
  }
}

// ── Races ───────────────────────────────────────────────────────────────────

const BEFORE: History = [
  { op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }, { op: 'summary', as: 'm1', scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' },
  { op: 'candidate', as: 'n1', scope: 'A', summary: 'm1', text: 'a' }, { op: 'fact', as: 'f1', scope: 'A', text: 'a' }, { op: 'fact', as: 'f2', scope: 'A', text: 'b' },
  { op: 'playbook', as: 'p1', scope: 'A', title: 'a', text: 'a' }, { op: 'work', as: 'w1', scope: 'A', title: 'a' }, { op: 'work', as: 'w2', scope: 'A', title: 'a' },
  { op: 'handoff', as: 'h1', scope: 'A', work: 'w1', from: 'ann', to: 'bob', text: 'a', visibility: 'private' }, { op: 'claim', as: 'c1', scope: 'A', work: 'w2', by: 'ann', visibility: 'private' },
];
/** The calls that race, after BEFORE. `i` is the number of the caller. */
const CALLS = {
  claim: (i) => ({ op: 'claim', as: `c${i + 2}`, scope: 'A', work: 'w1', by: i === 0 ? 'ann' : 'bob', visibility: 'private' }),
  accept: () => ({ op: 'accept', handoff: 'h1', by: 'bob' }),
  reject: () => ({ op: 'reject', handoff: 'h1', by: 'bob' }),
  cancel: () => ({ op: 'cancel', handoff: 'h1', by: 'ann' }),
  release: () => ({ op: 'release', claim: 'c1', by: 'ann' }),
  renew: () => ({ op: 'renew', claim: 'c1', by: 'ann' }),
  edit: (i) => ({ op: 'updateWork', work: 'w1', title: `by ${i}`, expect: 1 }),
  remove: () => ({ op: 'deleteWork', work: 'w1' }),
  promote: (i) => ({ op: 'promote', as: `f${i + 3}`, candidate: 'n1', scope: 'A', text: 'a' }),
  touch: (i) => ({ op: 'touchAll', facts: i === 0 ? ['f1', 'f2'] : ['f2', 'f1'] }),
  supersede: (i) => (i === 0 ? { op: 'supersede', fact: 'f1', by: 'f2' } : { op: 'supersede', fact: 'f2', by: 'f1' }),
  retire: () => ({ op: 'retire', fact: 'f1' }),
  rewrite: () => ({ op: 'editPlaybook', playbook: 'p1', title: 'b' }),
  revise: (i) => ({ op: 'revise', as: `r${i + 1}`, playbook: 'p1', text: 'b' }),
} satisfies Record<string, (i: number) => Op>;
export type Call = keyof typeof CALLS;
export interface Race { calls: readonly [Call, Call]; order: readonly number[] }

const DECISIONS: readonly Call[] = ['accept', 'reject', 'cancel'];
/** Only one of these two can have what it asks for. */
const exclusive = ([a, b]: Race['calls']): boolean => (DECISIONS.includes(a) && DECISIONS.includes(b)) || (a === b && (a === 'claim' || a === 'edit' || a === 'release'));

export const overRaces: Pick<Property<Race>, 'generate' | 'shrink'> = {
  generate: (rng) => {
    const names = Object.keys(CALLS) as Call[];
    return { calls: [rng.pick(names), rng.pick(names)], order: Array.from({ length: 24 }, () => rng.int(2)) };
  },
  *shrink({ calls, order }) {
    for (let size = order.length; size > 0; size = size >> 1) {
      for (let i = 0; i < order.length; i += size) yield { calls, order: [...order.slice(0, i), ...order.slice(i + size)] };
    }
    for (const [i, caller] of order.entries()) if (caller > 0) yield { calls, order: order.map((held, j) => (j === i ? 0 : held)) };
  },
};

const race = <T>(postgres: Backend & { pool: Pool }, { calls, order }: Race, look: (session: Session, outcomes: Outcome[], errors: unknown[]) => Promise<T>): Promise<T> =>
  after(postgres, BEFORE, async (session) => {
    const callers: Session[] = [];
    const results = await interleave(postgres.pool, calls.map((call, i) => (store: Store) => {
      callers[i] = new Session(postgres, store, session.scopes, session.labels);
      return callers[i].apply(CALLS[call](i));
    }), order);
    return look(session, results.map((result) => (result as PromiseFulfilledResult<Outcome>).value), callers.map(({ lastError }) => lastError));
  });

/** No call ends in an error the package does not define, and only one gets what only one can have. */
export const endsWell = (postgres: () => Backend & { pool: Pool }) => (value: Race): Promise<void> =>
  race(postgres(), value, async (_session, outcomes, errors) => {
    const what = value.calls.join(' and ');
    outcomes.forEach(({ error }, i) => { if (error === 'untyped') violated(`${what}: ${failureKind(errors[i])}`, `from ${value.calls[i]}`); });
    const won = outcomes.filter(({ error, value: row }) => error === null && row !== null);
    if (exclusive(value.calls) && won.length !== 1) violated(`${what}: ${won.length === 0 ? 'neither' : 'both'} succeed`);
    outcomes.forEach(({ value: row }, i) => { if (value.calls[i] === 'renew' && row !== null && (row as Row).status !== 'active') violated(`${what}: renews a claim that has ended`); });
  });

/** Who reads the events while two calls write, and later goes on from the last one it saw, misses none. */
export const missesNoEvent = (postgres: () => Backend & { pool: Pool }) => ({ calls, order }: Race): Promise<void> =>
  after(postgres(), BEFORE, async (session) => {
    const caller = (call: Call, i: number) => async (store: Store): Promise<string | null> => {
      await new Session(postgres(), store, session.scopes, session.labels).apply(CALLS[call](i));
      return null;
    };
    const read = async (store: Store): Promise<string | null> => (await store.listMemoryEvents(SCOPES.A, { limit: 200 })).events.map(({ event_id }) => event_id).join();
    const results = await interleave(postgres().pool, [...calls.map(caller), read], order);
    const first = (results[2] as PromiseFulfilledResult<string>).value.split(',');
    const later = (await session.eventsAfter('A', first.at(-1))).map(({ event_id }) => event_id);
    const all = (await session.eventsAfter('A')).map(({ event_id }) => event_id);
    if (first.length + later.length < all.length) violated('a reader misses an event', `it saw ${first.length} and then ${later.length} of ${all.length}`);
  });

/** Ids are given in the order of the writes, so the watermark ends at the newest event. */
export const watermarkIsNewest = (postgres: () => Backend & { pool: Pool }) => (value: Race): Promise<void> =>
  race(postgres(), value, async (session) => {
    const newest = (await session.eventsAfter('A')).at(-1)!.event_id;
    const { last_event_id } = (await session.store.getTemporalWatermark())!;
    if (last_event_id !== newest) violated('the watermark goes back', `${BigInt(newest) - BigInt(last_event_id)} before the newest event`);
  });
