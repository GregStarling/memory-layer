/** Attacks that succeeded against the Postgres adapter of 5.1.0. Each title starts with the id of the attack. */
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPostgresAdapter } from '../../adapters/postgres/index.js';
import { migratePostgres } from '../../adapters/postgres/migrations.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { ActorRef } from '../../contracts/coordination.js';
import { ConflictError } from '../../contracts/errors.js';
import type { SourceInput } from '../../contracts/belief.js';
import type { Turn, WorkItem } from '../../contracts/types.js';
import { admit } from '../../core/belief/admit.js';
import { createMemoryManager } from '../../core/manager.js';
import { createMemoryWithAsyncAdapter } from '../../composition/quick.js';
import { revisePlaybook } from '../../core/playbook.js';
import { POSTGRES_TEST_URL, makeBarrier, setupPgConcurrency, type PgConcurrencyEnv } from '../concurrency/concurrency-harness.js';
import { backTo510 } from '../helpers/postgres-5.1.0.js';
import { interleave } from '../property/interleave.js';
import { makeScope } from '../test-helpers.js';

const HERE = makeScope();
const [ANN, BOB, CAT] = ['ann', 'bob', 'cat'].map(
  (actor_id): ActorRef => ({ actor_kind: 'agent', actor_id, system_id: null, display_name: null, metadata: null }),
);

describe.skipIf(!POSTGRES_TEST_URL)('attacks on the Postgres adapter', { timeout: 120_000 }, () => {
  let env: PgConcurrencyEnv;
  let store: AsyncStorageAdapter;
  const pools: pg.Pool[] = [];
  const newPool = (): pg.Pool => {
    const pool = new pg.Pool(env.controlPool.options);
    pools.push(pool);
    return pool;
  };

  beforeEach(async () => {
    env = await setupPgConcurrency();
    store = env.control;
  }, 60_000);
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
    await env.teardown();
  }, 60_000);

  const plan = (title = 'job'): Promise<WorkItem> => store.insertWorkItem({ ...HERE, kind: 'objective', title });
  const claim = (by: ActorRef, item: WorkItem, more: { claimed_at?: number; lease_seconds?: number } = {}, on = store) =>
    on.claimWorkItem({ ...HERE, work_item_id: item.id, actor: by, visibility_class: 'private', ...more });
  const offer = (item: WorkItem, to: ActorRef) =>
    store.createHandoff({ ...HERE, work_item_id: item.id, from_actor: ANN, to_actor: to, summary: 'yours', visibility_class: 'private' });
  const learn = (fact: string, more: object = {}, on = store) =>
    on.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'reference', source: 'manual', confidence: 'high', ...more });
  const manage = (asyncAdapter = store) =>
    createMemoryManager({
      asyncAdapter,
      scope: HERE,
      sessionId: 's1',
      autoCompact: false,
      summarizer: async () => ({ summary: 'said', key_entities: [], topic_tags: [] }),
    });

  /** Runs two calls at once, the first stalled before one of its statements until the second is done or waits for it. */
  async function atEveryStall<S>(
    prepare: () => Promise<S>,
    calls: (made: S) => [(on: AsyncStorageAdapter) => Promise<unknown>, (on: AsyncStorageAdapter) => Promise<unknown>],
    check: (made: S, results: Array<PromiseSettledResult<unknown>>) => Promise<void> | void,
  ): Promise<void> {
    for (let stall = 0; stall < 12; stall += 1) {
      const made = await prepare();
      const order = [...Array<number>(stall).fill(0), ...Array<number>(40).fill(1)];
      await check(made, await interleave(env.controlPool as pg.Pool, calls(made) as never, order));
    }
  }
  const succeeded = (results: Array<PromiseSettledResult<unknown>>): number =>
    results.filter((result) => result.status === 'fulfilled' && result.value !== null).length;
  const failures = (results: Array<PromiseSettledResult<unknown>>): unknown[] =>
    results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));

  it('CONC-1 one job offered to two agents is accepted by one of them', async () => {
    await atEveryStall(
      async () => {
        const item = await plan();
        await claim(ANN, item);
        return { item, toBob: await offer(item, BOB), toCat: await offer(item, CAT) };
      },
      ({ toBob, toCat }) => [(on) => on.acceptHandoff(toBob.id, BOB), (on) => on.acceptHandoff(toCat.id, CAT)],
      async ({ item }, results) => {
        expect(succeeded(results)).toBe(1);
        const winner = results[0].status === 'fulfilled' ? BOB : CAT;
        expect((await store.getActiveWorkClaim(item.id))!.actor.actor_id).toBe(winner.actor_id);
      },
    );
  });

  it('CONC-2 a late release or renewal leaves the claim of the next agent alone', async () => {
    const now = Math.floor(Date.now() / 1000);
    const late: Array<(on: AsyncStorageAdapter, id: number) => Promise<unknown>> = [
      (on, id) => on.releaseWorkClaim(id, ANN),
      (on, id) => on.renewWorkClaim(id, ANN, 3600),
    ];
    for (const end of late) {
      await atEveryStall(
        async () => {
          const item = await plan();
          return { item, old: await claim(ANN, item, { claimed_at: now, lease_seconds: 600 }) };
        },
        // Bob comes when the lease of Ann has ended.
        ({ item, old }) => [(on) => end(on, old.id), (on) => claim(BOB, item, { claimed_at: now + 5000, lease_seconds: 60 }, on)],
        async ({ item }, [, next]) => {
          if (next.status === 'rejected') expect(next.reason).toBeInstanceOf(ConflictError);
          else {
            expect(await store.getActiveWorkClaim(item.id)).toMatchObject({ actor: { actor_id: 'bob' }, expires_at: now + 5060, status: 'active' });
          }
        },
      );
    }
  });

  it('CONC-3 a handoff ends in one way only', async () => {
    const endings: Array<[string, (on: AsyncStorageAdapter, id: number) => Promise<unknown>]> = [
      ['accept', (on, id) => on.acceptHandoff(id, BOB)],
      ['reject', (on, id) => on.rejectHandoff(id, BOB)],
    ];
    for (const [, end] of endings) {
      await atEveryStall(
        async () => offer(await plan(), BOB),
        ({ id }) => [(on) => end(on, id), (on) => on.cancelHandoff(id, ANN)],
        (_made, results) => {
          expect(succeeded(results)).toBe(1);
          expect(failures(results)[0]).toBeInstanceOf(ConflictError);
        },
      );
    }
  });

  it('CONC-4 edits to different fields of a work item both survive', async () => {
    await atEveryStall(
      () => plan(),
      ({ id }) => [(on) => on.updateWorkItem(id, { title: 'renamed' }), (on) => on.updateWorkItem(id, { status: 'done' })],
      async ({ id }) => {
        expect(await store.getWorkItemById(id)).toMatchObject({ title: 'renamed', status: 'done', version: 3 });
      },
    );
  });

  it('CONC-5 who reads events while others write misses none', async () => {
    const writers = await env.spawnRacers(4);
    const seen: string[] = [];
    let writing = true;
    const reader = (async () => {
      let cursor: string | undefined;
      for (let last = false; ; ) {
        const { events } = await store.listMemoryEvents(HERE, { cursor, limit: 500 });
        seen.push(...events.map(({ event_id }) => event_id));
        cursor = events.at(-1)?.event_id ?? cursor;
        if (last && events.length === 0) return;
        last = !writing;
      }
    })();
    await Promise.all(
      writers.map(async (writer, w) => {
        for (let i = 0; i < 100; i += 1) await learn(`writer ${w} says ${i}`, {}, writer);
      }),
    );
    writing = false;
    await reader;
    expect(new Set(seen).size).toBe(400);
  });

  it('CONC-6 the watermark is at the last event, whoever commits last', async () => {
    await atEveryStall(
      async () => undefined,
      () => [(on) => learn('one', {}, on), (on) => learn('two', {}, on)],
      async () => {
        const { rows } = await env.controlPool.query('SELECT MAX(event_id) AS last FROM memory_event_log');
        expect((await store.getTemporalWatermark())!.last_event_id).toBe(String(rows[0].last));
      },
    );
  });

  it('CONC-11 two revisions of a playbook at once both stay in its history', async () => {
    await atEveryStall(
      () => store.insertPlaybook({ ...HERE, title: 'deploy', description: 'how', instructions: 'v0' }),
      ({ id }) => [(on) => revisePlaybook(on, HERE, id, 'v1', 'why'), (on) => revisePlaybook(on, HERE, id, 'v2', 'why')],
      async ({ id }, results) => {
        expect(failures(results)).toEqual([]);
        const texts = (await store.getPlaybookRevisions(id)).map(({ instructions }) => instructions);
        texts.push((await store.getPlaybookById(id))!.instructions);
        expect(texts.sort()).toEqual(['v0', 'v1', 'v2']);
      },
    );
  });

  it('CONC-25 a call that loses to another writer fails with a typed error or not at all', async () => {
    const onClaim: Array<(on: AsyncStorageAdapter, id: number, item: WorkItem) => Promise<unknown>> = [
      (on, _id, item) => claim(BOB, item, {}, on),
      (on, id) => on.renewWorkClaim(id, ANN),
      (on, id) => on.releaseWorkClaim(id, ANN),
    ];
    for (const call of onClaim) {
      await atEveryStall(
        async () => {
          const item = await plan();
          return { item, held: await claim(ANN, item) };
        },
        ({ item, held }) => [(on) => call(on, held.id, item), (on) => on.deleteWorkItem(item.id)],
        (_made, results) => failures(results).forEach((error) => expect(error).toBeInstanceOf(ConflictError)),
      );
    }

    // Two callers lock two tenants in opposite orders. Postgres ends one of the transactions.
    const [one, two] = await env.spawnRacers(2);
    const there = { ...HERE, tenant_id: 'other' };
    const meeting = makeBarrier();
    let arrived = 0;
    const crossing = (on: AsyncStorageAdapter, scopes: Array<typeof HERE>) =>
      on.transaction(async () => {
        await learn('first', scopes[0], on);
        if ((arrived += 1) === 2) meeting.release();
        await meeting.gate;
        await learn('second', scopes[1], on);
      });
    const results = await Promise.allSettled([crossing(one, [HERE, there]), crossing(two, [there, HERE])]);
    expect(failures(results)).toHaveLength(1);
    expect(failures(results)[0]).toBeInstanceOf(ConflictError);
  });

  it('TENANT-T7 a write takes less than 100 ms while another tenant holds a transaction open for 2 s', async () => {
    const [busy] = await env.spawnRacers(1);
    await learn('warm');
    const written = makeBarrier();
    const there = makeScope({ tenant_id: 'other' });
    const transaction = busy.transaction(async () => {
      await learn('slow', there, busy);
      await busy.insertTurn({ ...there, session_id: 's1', actor: 'ann', role: 'user', content: 'slow' });
      written.release();
      await new Promise((resolve) => { setTimeout(resolve, 2_000); });
      return performance.now();
    });
    await written.gate;
    const took: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      const start = performance.now();
      await learn(`quick ${i}`);
      took.push(performance.now() - start);
    }
    const end = performance.now();
    expect(await transaction).toBeGreaterThan(end);
    took.sort((a, b) => a - b);
    console.log(`writes beside an open transaction: median ${took[4].toFixed(1)} ms, slowest ${took[8].toFixed(1)} ms`);
    expect(took[4]).toBeLessThan(100);
  });

  it('TENANT-T7 a transaction of one tenant holds up no other tenant', async () => {
    const [busy] = await env.spawnRacers(1);
    const [written, end] = [makeBarrier(), makeBarrier()];
    const transaction = busy.transaction(async () => {
      await learn('slow', { tenant_id: 'other' }, busy);
      written.release();
      await end.gate;
    });
    await written.gate;
    const waited = await Promise.race([
      learn('quick').then(() => 'written'),
      new Promise((resolve) => { setTimeout(resolve, 5000, 'still waiting'); }),
    ]);
    end.release();
    await transaction;
    expect(waited).toBe('written');
  });

  describe('what another tenant stores', () => {
    const THERE = makeScope({ tenant_id: 'neighbour' });
    const ranks = async () => (await store.searchKnowledge(HERE, 'alpha beta')).map(({ item, rank }) => [item.fact, rank]);

    it('TENANT-T1 neither reorders nor replaces what a search finds', async () => {
      await learn('alpha one');
      await learn('beta two');
      const alone = await ranks();
      for (const fact of ['alpha', 'alpha beta', 'one two']) {
        await learn(fact, THERE);
        expect(await ranks()).toEqual(alone);
      }
      expect((await store.searchKnowledge(HERE, 'alpha beta', { limit: 1 }))[0].item.fact).toBe('alpha one');
    });

    it('TENANT-T2 does not show in the ranks of turns, so that nobody can ask for its words', async () => {
      const say = (scope: typeof HERE, content: string) =>
        store.insertTurn({ ...scope, session_id: 's1', actor: 'ann', role: 'user', content });
      const guesses = ['zephyr', 'mercury', 'insulin', 'quartz'];
      for (const word of ['zephyr', 'insulin']) await say(THERE, `a private matter about ${word}`);
      for (const word of guesses) await say(HERE, `${word} q`);
      const found = [];
      for (const word of guesses) found.push((await store.searchTurns(HERE, word))[0].rank);
      expect(new Set(found).size).toBe(1);
    });
  });

  it('FL-14 a write that commits late is not missing from a past that was called exact', async () => {
    const [slow] = await env.spawnRacers(1);
    const [written, end] = [makeBarrier(), makeBarrier()];
    let at = 0;
    const transaction = slow.transaction(async () => {
      await learn('late', {}, slow);
      at = (await slow.listMemoryEvents(HERE)).events[0].recorded_at!;
      written.release();
      await end.gate;
    });
    await written.gate;
    await new Promise((resolve) => { setTimeout(resolve, (at + 1) * 1000 - Date.now() + 50); });
    setTimeout(end.release, 200);
    const asked = store.resolveCut(HERE, at);
    await transaction;
    const [event] = (await store.listMemoryEvents(HERE)).events;
    expect(await asked).toEqual({ eventId: event.event_id, closed: true, exact: true });
  });

  it('FL-22 facts older than the event log are part of a replay', async () => {
    const pool = env.controlPool as pg.Pool;
    await learn('from before the log', { created_at: 1_600_000_000 });
    await pool.query('DELETE FROM memory_event_log');
    await backTo510(pool);
    await migratePostgres(pool);
    const manager = manage(createPostgresAdapter(newPool()));
    await manager.learnFact('from today', 'reference');
    const { knowledge } = await manager.getStateAt(Math.floor(Date.now() / 1000) + 5);
    expect(knowledge.map(({ fact }) => fact).sort()).toEqual(['from before the log', 'from today']);
  });

  const LONG_RUN = 'The project must use the Frankfurt office until January 2040.';

  it('RES-C1 RES-C2 what a caller retired stays out while its old words are read again, until its host says it anew', async () => {
    const say = async (saidAt: number, role: 'user' | 'assistant' = 'user') => {
      const content = role === 'user' ? 'We use MySQL.' : 'As you said, you use MySQL.';
      return store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role, content, created_at: saidAt });
    };
    const learnFrom = (said: SourceInput, now: number) =>
      store.runBeliefProgram!(
        () =>
          admit({
            scope: HERE, principal: { id: said.origin, voice: said.voice }, statement: said, role: 'for', now,
            claim: { ...HERE, fact: 'uses MySQL', normalized_fact: 'uses mysql', fact_type: 'reference', source: 'user_stated', confidence: 'high' },
          }),
        HERE,
      );
    const read = ({ id, role, content, created_at: saidAt }: Turn) =>
      learnFrom(
        {
          ref: { kind: 'turn', id, start: 0, end: content.length }, occasion: 's1', stance: 'asserted', saidAt,
          ...(role === 'user' ? { origin: 'ann', voice: 'person' } : { origin: 'model', voice: 'model' }),
        },
        saidAt,
      );
    const active = async () => (await store.getActiveKnowledgeMemory(HERE)).map(({ fact }) => fact);
    const now = Math.floor(Date.now() / 1000);
    const said = await say(now - 100);
    const { row } = await read(said);
    expect(await active()).toEqual(['uses MySQL']);

    await store.retireKnowledgeMemory(row!.id);
    expect(await read(said)).toMatchObject({ outcome: 'withheld' });
    expect(await read(await say(now - 50))).toMatchObject({ outcome: 'withheld' });
    await read(await say(now + 10, 'assistant'));
    expect(await active()).toEqual([]);
    await learnFrom({ ref: null, origin: 'operator', voice: 'operator', occasion: null, stance: 'asserted', saidAt: now + 20 }, now + 20);
    expect(await active()).toEqual(['uses MySQL']);
  });

  it('Q-C2 a fact with a date after 2038 is stored, and the next compactions extract facts too', async () => {
    const manager = createMemoryWithAsyncAdapter({
      asyncAdapter: store,
      scope: HERE,
      sessionId: 's1',
      autoCompact: false,
      embeddingGenerator: false,
      policies: { monitor: { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 } },
    });
    for (const [text, word] of [
      [LONG_RUN, '2040'],
      ['The project must use Postgres for billing.', 'Postgres'],
      ['The project must use Redis for caching.', 'Redis'],
      ['The project must use Kafka for events.', 'Kafka'],
      ['The project must use Vault for secrets.', 'Vault'],
    ]) {
      await manager.processTurn('user', text);
      await manager.forceCompact();
      const facts = await store.getActiveKnowledgeMemory(HERE);
      expect(facts.map(({ fact }) => fact).join('\n')).toContain(word);
    }
  });

  it('Q-C2 a date that an old database cannot hold is left out and reported', async () => {
    const pool = newPool();
    await pool.query('ALTER TABLE knowledge_memory ALTER COLUMN valid_until TYPE INTEGER');
    const warn = vi.fn();
    const old = createPostgresAdapter(pool, { logger: { warn } });
    const until = Date.UTC(2040, 0, 1) / 1000;
    const { id } = await learn(LONG_RUN, { valid_until: until }, old);
    expect(await store.getKnowledgeMemoryById(id)).toMatchObject({ fact: LONG_RUN, valid_until: null });
    // Later than a JavaScript Date can be.
    expect(await learn('some day', { valid_until: 9e12 }, old)).toMatchObject({ valid_until: null });
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/valid_until 2040-01-01.*widenPostgresColumns/)],
      [expect.stringMatching(/valid_until 9000000000000 .*widenPostgresColumns/)],
    ]);
  });

  it('Q-C21 everything still works in 2040', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2040, 5, 1) });
    const manager = manage();
    await manager.processTurn('user', LONG_RUN);
    await manager.learnFact('It is 2040', 'reference');
    const item = await manager.trackWorkItem('retire');
    await manager.claimWorkItem({ workItemId: item.id, actor: ANN });
    await manager.runMaintenance();
    await env.controlPool.query(`SELECT setval('knowledge_memory_id_seq', 3000000000)`);
    expect((await learn('The third billion is full')).id).toBeGreaterThan(3_000_000_000);
    const { workItems } = await manager.getStateAt(Math.floor(Date.now() / 1000));
    expect(workItems.map(({ title }) => title)).toEqual(['retire']);
  });
});
