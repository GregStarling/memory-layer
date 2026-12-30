/** Two corrections of what the same people said, from two connections at once. */
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import { OPERATOR } from '../../contracts/belief.js';
import type { BeliefNode, Ref, StoreRequest } from '../../contracts/belief.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { admit, derive } from '../../core/belief/admit.js';
import { commit, open } from '../../core/belief/commit.js';
import { BeliefMap } from '../../core/belief/map-store.js';
import { ask, run as runSync } from '../../core/belief/program.js';
import type { Program } from '../../core/belief/program.js';
import { decide } from '../../core/belief/rule.js';
import { createRng, firstSeed } from '../property/kit.js';
import type { Rng } from '../property/kit.js';
import { makeBarrier, POSTGRES_TEST_URL, setupPgConcurrency } from './concurrency-harness.js';
import type { PgConcurrencyEnv } from './concurrency-harness.js';

/** Later than the clock of the server, so that this second dates everything. */
const NOW = 2_000_000_000;
/** The facts of a round: two that somebody taught, and what was concluded from them. */
const FACTS = ['the database is mysql', 'the team is small', 'needs a schema', 'can move to postgres'] as const;
const FROM = [[], [], [0], [0, 1]] as const;

type Scope = { tenant_id: string; system_id: string; scope_id: string };
type Run = <T>(program: () => Program<T>) => Promise<T>;
type Correction = { act: 'reject' | 'withdraw' | 'refuse'; fact: number } | { act: 'teach' | 'deny'; fact: number; who: 'operator' | 'person' };

const claimOf = (scope: Scope, fact: number) => {
  const text = FACTS[fact];
  const [, slot, value] = /^the (\w+) is (\w+)$/.exec(text) ?? [];
  return {
    ...scope, fact: text, normalized_fact: text, fact_type: 'reference' as const, source: 'manual' as const, confidence: 'high' as const,
    ...(slot && { slot_key: slot, fact_value: value }),
  };
};
const teach = (scope: Scope, fact: number, who: 'operator' | 'person', role: 'for' | 'against') =>
  admit({
    scope, role, now: NOW, claim: claimOf(scope, fact),
    principal: who === 'operator' ? OPERATOR : { id: 'ann', voice: 'person' },
    statement: { ref: null, origin: who === 'operator' ? 'operator' : 'ann', voice: who, occasion: null, stance: role === 'for' ? 'asserted' : 'denied', saidAt: NOW },
  });

async function prepare(run: Run, scope: Scope): Promise<number[]> {
  const ids: number[] = [];
  for (const [fact, from] of FROM.entries()) {
    const { row } = await run((): Program<{ row: KnowledgeMemory | null }> =>
      from.length === 0
        ? teach(scope, fact, 'person', 'for')
        : derive({
            scope, principal: { id: 'host', voice: 'model' }, recipe: 'rule', now: NOW, out: { claim: claimOf(scope, fact) },
            from: from.map((premise): Ref => ({ kind: 'fact', id: ids[premise] })),
          }));
    ids.push(row!.id);
  }
  return ids;
}

function* correct(scope: Scope, ids: number[], step: Correction): Program<void> {
  if (step.act === 'teach' || step.act === 'deny') {
    yield* teach(scope, step.fact, step.who, step.act === 'teach' ? 'for' : 'against');
    return;
  }
  const draft = yield* open(scope, NOW);
  yield* decide(draft, OPERATOR, { act: step.act, target: { kind: 'fact', id: ids[step.fact] }, reason: 'wrong' });
  yield* commit(draft);
}

/** All that the store holds, each row by its place among those of its kind. */
function* everything(): Program<unknown> {
  const nodes = yield* ask({ op: 'page', after: 0, limit: 1_000 });
  const claims = nodes.filter((node) => node.kind === 'claim');
  const supports = yield* ask({ op: 'supports', out: nodes.map((node) => node.node_id) });
  const rulings = yield* ask({ op: 'rulings', keys: [...claims.map((node) => node.claim_key!), ...nodes.map((node) => `${node.ref_kind}:${node.ref_id}`)] });
  const facts = yield* ask({ op: 'facts', ids: claims.map((node) => node.ref_id) });
  const places = (ids: number[]) => {
    const sorted = [...new Set(ids)].sort((a, b) => a - b);
    return (id: number | null) => (id === null ? null : sorted.indexOf(id));
  };
  const [node, support, fact] = [places(nodes.map((row) => row.node_id)), places(supports.map((row) => row.support_id)), places(facts.map((row) => row.id))];
  const about = ({ kind, claim_key, standing, voice, voices, authority, level, stance, origin, ref_id, witness }: BeliefNode) => ({
    kind, claim_key, standing, voice, voices, authority, level, stance, origin, of: fact(ref_id), witness: support(witness),
  });
  return {
    nodes: nodes.map(about),
    supports: supports.map(({ out_node, role, recipe, inputs }) => ({ out: node(out_node), role, recipe, inputs: inputs.map(node) })),
    rulings: rulings.map(({ act, node_id, claim_key, settled }) => ({ act, node: node(node_id), claim_key, settled })),
    facts: facts.map(({ fact: text, knowledge_state, retired_at, evidence_count, superseded_by_id }) => ({
      text, knowledge_state, retired_at: retired_at ?? null, evidence_count, by: fact(superseded_by_id ?? null),
    })),
  };
}

/** What one correction after the other leaves in the store that the engine is tested with. */
async function serially(scope: Scope, order: Correction[]): Promise<unknown> {
  const facts = new Map<number, KnowledgeMemory>();
  const keep = (row: KnowledgeMemory) => (facts.set(row.id, row), row);
  let events = 0;
  const map = new BeliefMap({
    record: () => ({ event: String((events += 1)), time: NOW }),
    insertFact: (row) => keep({ retired_at: null, ...row, id: facts.size + 1 } as KnowledgeMemory),
    patchFact: (id, patch) => keep({ ...facts.get(id)!, ...patch }),
  });
  const run: Run = async (program) => runSync(program(), (request: StoreRequest) => map.answer(request));
  const ids = await prepare(run, scope);
  for (const step of order) await run(() => correct(scope, ids, step));
  return run(everything);
}

function genCorrection(rng: Rng): Correction {
  const act = rng.pick(['reject', 'withdraw', 'refuse', 'teach', 'deny'] as const);
  const fact = rng.int(act === 'withdraw' ? 2 : FACTS.length);
  return act === 'teach' || act === 'deny' ? { act, fact, who: rng.pick(['operator', 'person'] as const) } : { act, fact };
}

describe.skipIf(!POSTGRES_TEST_URL)('two corrections at once', { timeout: 300_000 }, () => {
  let env: PgConcurrencyEnv;
  let stores: AsyncStorageAdapter[];
  beforeAll(async () => {
    env = await setupPgConcurrency();
    stores = await env.spawnRacers(2);
  }, 60_000);
  afterAll(() => env.teardown(), 60_000);

  const on = (store: AsyncStorageAdapter, scope: Scope): Run => (program) => store.runBeliefProgram!(program, scope);
  /** The planted fault: every request has a transaction, and so a lock, of its own. */
  const unlocked = (store: AsyncStorageAdapter, scope: Scope): Run => async (program) => {
    const steps = program();
    let step = steps.next();
    while (!step.done) {
      const request = step.value;
      step = steps.next(await store.runBeliefProgram!(() => ask(request as never) as Program<never>, scope));
    }
    return step.value;
  };

  /** Runs rounds of two corrections. Tells which gave what neither order gives, and in how many the order matters. */
  async function race(rounds: number, seed: number, runner: typeof on) {
    const wrong: string[] = [];
    let ordered = 0;
    for (let round = 0; round < rounds; round += 1) {
      const rng = createRng(seed + round);
      const pair = [genCorrection(rng), genCorrection(rng)];
      const scope = { tenant_id: `${runner.name}-${seed + round}`, system_id: 's', scope_id: 'x' };
      const ids = await prepare(on(env.control, scope), scope);
      const barrier = makeBarrier();
      const racing = pair.map(async (step, i) => {
        await barrier.gate;
        await runner(stores[i], scope)(() => correct(scope, ids, step));
      });
      barrier.release();
      const failed = (await Promise.allSettled(racing)).find((result) => result.status === 'rejected');
      const found = await on(env.control, scope)(everything);
      const orders = [await serially(scope, pair), await serially(scope, [...pair].reverse())];
      if (!isDeepStrictEqual(orders[0], orders[1])) ordered += 1;
      if (failed || !orders.some((order) => isDeepStrictEqual(order, found))) wrong.push(`seed ${seed + round}: ${JSON.stringify(pair)}`);
    }
    return { wrong, ordered };
  }

  it('leave what one after the other would leave, in 300 rounds', async () => {
    const seed = process.env.PROPERTY_SEED ? firstSeed('two corrections at once') : Math.floor(Math.random() * 1e9);
    expect(Number.isSafeInteger(seed)).toBe(true);
    const { wrong, ordered } = await race(300, seed, on);
    expect(wrong).toEqual([]);
    expect(ordered, `seed ${seed}`).toBeGreaterThan(50);
  });

  it('would not without the lock, and these rounds show it', async () => {
    const { wrong } = await race(30, 1, unlocked);
    expect(wrong.length).toBeGreaterThan(0);
  });
});
