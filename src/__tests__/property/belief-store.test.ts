/**
 * The laws of a belief store, written once and run on every adapter that has one. The
 * in-memory adapter is held against the engine's own map, the others against it.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { runBeliefs } from '../../adapters/shared/beliefs.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import { OPERATOR } from '../../contracts/belief.js';
import type { BeliefNode, BeliefProgram, BeliefReceipt, BeliefRuling, Looked, Principal, SourceInput, StoreReply, StoreRequest } from '../../contracts/belief.js';
import { matchesScope, normalizeScope } from '../../contracts/identity.js';
import type { Voice } from '../../contracts/statement.js';
import { ask } from '../../core/belief/program.js';
import type { Program } from '../../core/belief/program.js';
import { difference } from './backends.js';
import type { Plain } from './backends.js';
import {
  closeStores,
  DRIVERS,
  engine,
  EVENT_FAULTS,
  failingAt,
  FALLBACK,
  FAULTS,
  genStoreLife,
  Injected,
  leftOpen,
  live,
  MEMORY,
  oneAtATime,
  planted,
  REFERENCE,
  RULING_FAULTS,
  shownOf,
  shrinkStoreLife,
  withFault,
} from './belief-store.js';
import type { Driver, Dump, StoreLife, StoreWorld, Tamper } from './belief-store.js';
import type { Step } from './belief-histories.js';
import { check, findFailure, violated } from './kit.js';
import type { Property, Rng } from './kit.js';

const TIMEOUT = 600_000;

afterAll(closeStores);

/** At least twenty thrown requests for each case, however many PROPERTY_RUNS asks for. */
const enoughThrown = (): number => 20 * Number(process.env.PROPERTY_RUNS || 50);

/** A planted fault needs all of its cases to be found: PROPERTY_RUNS does not cut them. */
async function inFull(run: () => Promise<void>): Promise<void> {
  vi.stubEnv('PROPERTY_RUNS', undefined);
  try {
    await run();
  } finally {
    vi.unstubAllEnvs();
  }
}

const lives = (name: string, runs: number, test: (life: StoreLife) => Promise<void>): Property<StoreLife> => ({
  name,
  runs,
  generate: (rng) => oneAtATime(genStoreLife(rng)),
  shrink: shrinkStoreLife,
  show: (life) => `const life = ${JSON.stringify(life)};`,
  test,
});

function same(expected: Dump, found: Dump): void {
  const events = expected.events !== null && found.events !== null;
  const differing = difference({ ...expected, events: events && expected.events }, { ...found, events: events && found.events });
  if (differing) violated('stores differ', `${differing.path}: ${JSON.stringify(differing.left)} and ${JSON.stringify(differing.right)}`);
}

async function rebuilt(world: StoreWorld): Promise<void> {
  await world.settle();
  const wrong = await world.wrong();
  if (wrong.length > 0) violated('not as rebuilt', wrong.join('; '));
}

/** What a life leaves behind, checked against a rebuild. `middle` may change the world half way. */
const after = (driver: Driver, life: StoreLife, tamper: Tamper | null = null, middle?: (world: StoreWorld) => Promise<void>) =>
  live(driver, life, async (world) => {
    world.tamper = tamper;
    for (const [i, step] of life.steps.entries()) {
      if (i === life.steps.length >> 1) await middle?.(world);
      await world.step(step);
    }
    const dump = await world.dump();
    await rebuilt(world);
    return dump;
  });

/** A throw at any request of any step leaves the store as it was. */
let thrown = 0;
const atomic = (driver: Driver) => async (life: StoreLife): Promise<void> => {
  await live(driver, life, async (world) => {
    for (const step of life.steps) {
      await world.prepare(step);
      const before = await world.dump();
      const held = await world.subject.held?.();
      for (let at = 0; ; at += 1) {
        world.tamper = failingAt(at);
        try {
          await world.step(step);
          break;
        } catch (error) {
          if (!(error instanceof Injected)) throw error;
          thrown += 1;
        }
        if (held !== undefined && (await world.subject.held!()) === held) continue;
        const left = difference({ ...before }, { ...(await world.dump()) });
        if (left) violated('left behind', `${step.op} at request ${at}: ${left.path}`);
      }
      world.tamper = null;
    }
  });
};

/** Every commit that moves what a kept answer showed or asked about writes its notice. */
const noticed = (driver: Driver, tamper: Tamper | null = null) => async (life: StoreLife): Promise<void> => {
  await live(driver, life, async (world) => {
    world.tamper = tamper;
    const read = async () => ({ ...(await world.rows()), ...(await world.subject.kept()) });
    let before = await read();
    for (const step of life.steps) {
      await world.step(step);
      const now = await read();
      const nodes = new Map(now.nodes.map((node) => [node.node_id, node]));
      const standing = new Map(before.nodes.map((node) => [node.node_id, node.standing]));
      const claims = now.nodes.filter((node) => node.kind === 'claim');
      /** The kept answers that show one of the claims or its slot, or ask with its words. */
      const touchedBy = (moved: BeliefNode[]) => {
        const slots = new Set(moved.flatMap((node) => node.slot_key ?? []));
        const words = moved.flatMap((node) => node.claim_key!.split(' '));
        return before.receipts.flatMap((receipt) => {
          if (receipt.label === null || receipt.closed_at !== null) return [];
          const shown = now.supports
            .filter((support) => support.role === 'shown' && nodes.get(support.out_node)!.ref_id === receipt.turn_id)
            .flatMap((support) => support.inputs.map((id) => nodes.get(id)!));
          const asked = receipt.question.toLowerCase().split(/[^\p{L}\p{N}]+/u);
          const touched = shown.some((node) => moved.includes(node) || slots.has(node.slot_key!)) || words.some((word) => asked.includes(word));
          return touched ? [Number(receipt.receipt_id)] : [];
        });
      };
      const changed = claims.filter((node) => node.standing !== standing.get(node.node_id));
      // A claim that is born rejected may have moved on the way there.
      const must = touchedBy(changed.filter((node) => standing.has(node.node_id) || node.standing !== 'rejected'));
      const may = touchedBy(changed);
      const added = now.notices.slice(before.notices.length);
      const told = added.map((notice) => Number(notice.receipt_id));
      const wrong = must.some((id) => !told.includes(id)) || told.some((id) => !may.includes(id)) || new Set(told).size < told.length;
      if (wrong) violated('notices differ', `after ${step.op}: told [${told.join()}], due [${must.join()}] and at most [${may.join()}]`);
      // One transaction: the notices carry the event of the rows written with them.
      const causes = new Set(added.map((notice) => notice.cause_event_id));
      const written = [...now.rulings.slice(before.rulings.length), ...now.supports.slice(before.supports.length)];
      for (const row of written) if (added.length > 0) causes.add(row.event_id);
      if (causes.size > 1) violated('notices apart', `after ${step.op}: events ${[...causes].join()}`);
      before = now;
    }
  });
};

/** A scope finds the answers that it keeps and has not closed, and a look at some changes nothing of the others. */
const keptAndLookedAt = (driver: Driver, now: Looked = { seen_digest: 'd', due_at: 8, closed_at: 9 }) => async (life: StoreLife): Promise<void> => {
  await live(driver, life, async (world) => {
    const rows = async () => (await world.subject.kept()).receipts.map((row) => ({ ...row }));
    const scopes = [0, 1, 2].map((scope) => normalizeScope(world.row(0, scope)));
    const ask = (request: StoreRequest) => world.subject.run(function* one(): Program<StoreReply> { return yield request; }, scopes[0]);
    const ids = (some: BeliefReceipt[]) => some.map((row) => Number(row.receipt_id));
    const isOpen = (row: BeliefReceipt) => row.label !== null && row.closed_at === null;
    const homeOf = ({ home_scope: home }: BeliefReceipt) => normalizeScope(typeof home === 'string' ? JSON.parse(home) : home);
    for (const step of life.steps) await world.step(step);
    const before = await rows();
    for (const scope of scopes) {
      const kept = (await ask({ op: 'kept', scope })) as BeliefReceipt[];
      expect(ids(kept)).toEqual(ids(before.filter((row) => isOpen(row) && matchesScope(homeOf(row), scope))));
    }
    const some = ids(before.filter(isOpen)).filter((_, i) => i % 2 === 0);
    await ask({ op: 'look', ids: some, now });
    const looked = { seen_digest: 'd', due_at: 8, closed_at: 9 };
    const text = (row: BeliefReceipt) => row;
    expect((await rows()).map(text)).toEqual(before.map((row) => text(some.includes(Number(row.receipt_id)) ? { ...row, ...looked } : row)));
  });
};

/** A store opened anew half way holds what it held, and ends where an unbroken one ends. */
const reopened = (driver: Driver) => async (life: StoreLife): Promise<void> => {
  const found = await after(driver, life, null, async (world) => {
    const held = await world.dump();
    Object.assign(world, { subject: await world.subject.reopen() });
    same(held, await world.dump());
  });
  same(await after(MEMORY, life), found);
};

const NODE_CACHE = ['standing', 'voices', 'authority', 'voice', 'level', 'witness'] as const;

/**
 * What the events of a step say is what its commits wrote: the rows carry the event of one,
 * which lists the new rulings and the standings that moved, and each fact is as its last event
 * left it. A retired fact keeps its date.
 */
const logged = (driver: Driver) => async (life: StoreLife): Promise<void> => {
  await live(driver, life, async (world) => {
    const read = async () => ({ ...(await world.rows()), ...(await world.subject.kept()), events: (await world.written())! });
    let now = await read();
    for (const step of life.steps) {
      const before = (await world.prepare(step)) ? await read() : now;
      await world.step(step);
      now = await read();
      const wrong = (what: string) => violated('events differ', `after ${step.op}: ${what}`);
      const old = new Set(before.events.map((event) => event.event_id));
      const commits = now.events.filter((event) => event.entity_kind === 'belief' && !old.has(event.event_id));
      const causes = new Set(commits.map((event) => String(event.event_id)));
      const fresh = <T>(rows: T[], held: T[], id: (row: T) => number | string): T[] => {
        const known = new Set(held.map(id));
        return rows.filter((row) => !known.has(id(row)));
      };
      const rulings = fresh(now.rulings, before.rulings, (row) => row.ruling_id);
      const written = [
        ...fresh(now.nodes, before.nodes, (row) => row.node_id),
        ...fresh(now.supports, before.supports, (row) => row.support_id),
        ...fresh(now.receipts, before.receipts, (row) => row.receipt_id),
        ...rulings,
      ].map((row) => row.event_id);
      written.push(...fresh(now.notices, before.notices, (row) => row.notice_id).map((row) => row.cause_event_id));
      if (written.some((event) => !causes.has(String(event)))) wrong('a row without its event');
      const payloads = commits.map((event) => event.payload as { rulings: number[]; standings: Array<Record<string, unknown>> });
      const told = payloads.flatMap((payload) => payload.rulings).map(Number).sort();
      if (told.join() !== rulings.map((ruling) => Number(ruling.ruling_id)).sort().join()) wrong(`rulings ${told.join()}`);
      const listed = new Map(payloads.flatMap((payload) => payload.standings).map((held) => [Number(held.node_id), held]));
      const cached = new Map(before.nodes.map((node) => [node.node_id, node]));
      for (const node of now.nodes) {
        const was = cached.get(node.node_id);
        const said = listed.get(node.node_id);
        if (said && NODE_CACHE.some((key) => said[key] !== node[key])) wrong(`a standing of node ${node.node_id}`);
        if (!said && was && NODE_CACHE.some((key) => was[key] !== node[key])) wrong(`no standing of node ${node.node_id}`);
      }
      const dates = new Map(before.facts.map((fact) => [fact.id, fact.retired_at]));
      for (const fact of now.facts) {
        const last = now.events.findLast((event) => event.entity_kind === 'knowledge_memory' && Number(event.entity_id) === fact.id);
        const left = last && difference({ fact: shownOf(last.payload.after as typeof fact) }, { fact: shownOf(fact) });
        if (!last || left) wrong(`fact ${fact.id} is not as its last event left it: ${left?.path ?? 'no event'}`);
        const since = dates.get(fact.id);
        if (since != null && fact.retired_at !== null && fact.retired_at !== since) wrong(`the date of fact ${fact.id} moved`);
      }
    }
  });
};

// ── A caller's retirement ───────────────────────────────────────────────────

const HERE = { tenant_id: 't', system_id: 'a', scope_id: 's' };

/** Words of a turn, said long ago. */
const inTurn = (turn: number): SourceInput => ({
  ref: { kind: 'turn', id: turn, start: 0, end: 10 },
  origin: 'ann',
  voice: 'person',
  occasion: null,
  stance: 'asserted',
  saidAt: 500,
});
const saidNow = (voice: Voice): SourceInput => ({ ref: null, origin: voice, voice, occasion: null, stance: 'asserted', saidAt: null });

const tell = (statement: SourceInput, by: Principal = { id: statement.origin, voice: statement.voice }) =>
  function* program() {
    return yield* engine.admit({
      scope: HERE,
      principal: by,
      statement,
      claim: { ...HERE, fact: 'uses mysql', normalized_fact: 'uses mysql', fact_type: 'reference', source: 'manual', confidence: 'high' },
      role: 'for',
    });
  };

function* allRulings(): Generator<never, BeliefRuling[], never> {
  const { last_ruling_id: last } = yield* ask({ op: 'head' }) as never;
  return yield* ask({ op: 'rulings', keys: Array.from({ length: last }, (_, i) => `ruling:${i + 1}`) }) as never;
}

function* nothing() {
  yield* engine.commit(yield* engine.open(HERE));
}

async function retiredByCaller(driver: Driver, putAwayFirst: boolean): Promise<void> {
  const subject = await driver.open();
  try {
    const { row } = await subject.run(tell(inTurn(1)), HERE);
    await subject.run(tell(inTurn(2)), HERE);
    if (putAwayFirst) await subject.retire(row!.id, 1_500, 'maintenance');
    await subject.retire(row!.id, 2_000, 'caller');

    const mine = { by_principal: 'operator', by_voice: 'person', reason: 'caller', reach: 'scope', settled: false, home_scope: normalizeScope(HERE) };
    const withdrawn = (turn: number) => ({ act: 'withdraw', ref_kind: 'turn', ref_id: turn, start_offset: 0, end_offset: 10, ...mine });
    const written = (await subject.run(allRulings, HERE)).map((ruling) => ({
      act: ruling.act,
      ref_kind: ruling.ref_kind,
      ref_id: Number(ruling.ref_id),
      start_offset: ruling.start_offset,
      end_offset: ruling.end_offset,
      by_principal: ruling.by_principal,
      by_voice: ruling.by_voice,
      reason: ruling.reason,
      reach: ruling.reach,
      settled: Boolean(ruling.settled),
      home_scope: ruling.home_scope,
    }));
    expect(written).toEqual([
      { act: 'reject', ref_kind: 'fact', ref_id: row!.id, start_offset: -1, end_offset: -1, ...mine },
      withdrawn(1),
      withdrawn(2),
    ]);

    // Lower voices stay out, and so do the old words, whoever reads them again.
    const lower = [tell(saidNow('model')), tell(saidNow('tool')), tell(inTurn(1)), tell(inTurn(2), OPERATOR)];
    for (const [i, program] of lower.entries()) expect((await subject.run(program, HERE)).outcome, `saying ${i}`).toBe('withheld');
    await subject.run(nothing, HERE);
    expect(await subject.fact(row!.id)).toMatchObject({ retired_at: putAwayFirst ? 1_500 : 2_000, retired_reason: 'caller' });
    const again = await subject.run(tell(saidNow('person')), HERE);
    expect(again.outcome).toBe('created');

    // What an operator said, a person cannot say again against the caller.
    await subject.run(tell(saidNow('operator')), HERE);
    await subject.retire(again.row!.id, 3_000, 'caller');
    const later = (await subject.run(allRulings, HERE)).slice(written.length);
    expect(later[0]).toMatchObject({ act: 'reject', ref_id: again.row!.id });
    expect(new Set(later.map((ruling) => ruling.by_voice))).toEqual(new Set(['operator']));
    expect((await subject.run(tell(saidNow('person')), HERE)).outcome).toBe('withheld');
    expect((await subject.run(tell(saidNow('operator')), HERE)).outcome).toBe('created');
  } finally {
    await subject.close();
  }
}

// ── Writers at once ─────────────────────────────────────────────────────────

type Writes = Step[];

const genWrites = (rng: Rng): Writes =>
  Array.from({ length: 2 + rng.int(3) }, () => ({
    op: 'teach',
    who: rng.int(3),
    claim: rng.int(3),
    scope: 0,
    ago: 0,
    role: rng.chance(0.8) ? 'for' : 'against',
  }));

const orders = <T>(items: T[]): T[][] =>
  items.length < 2 ? [items] : items.flatMap((item, i) => orders(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]));

/** What writers leave who do not wait for each other is what they would leave in some order. */
const serial = (driver: Driver) => async (writes: Writes): Promise<void> => {
  const life = { turns: [], steps: writes };
  const leave = async (world: StoreWorld) => ({ ...(await world.dump()), events: null });
  const found = await live(driver, life, async (world) => {
    await world.atOnce(writes);
    return leave(world);
  });
  for (const order of orders(writes)) {
    const expected = await live(MEMORY, life, async (world) => {
      for (const step of order) await world.step(step);
      return leave(world);
    });
    if (!difference({ ...expected }, { ...found })) return;
  }
  violated('no order gives this');
};

const writers = (name: string, driver: Driver): Property<Writes> => ({ name, runs: 100, generate: genWrites, test: serial(driver) });

// ── Laws ────────────────────────────────────────────────────────────────────

describe('a belief store', () => {
  it('in memory holds what the engine holds in its own map, and what a rebuild gives', async () => {
    await check(
      lives('store: memory agrees with the reference', MEMORY.runs, async (life) => {
        same(await after(REFERENCE, life), await after(MEMORY, life));
      }),
    );
  }, TIMEOUT);

  it.each([false, true])('the reference rules on a retirement as written here, put away first: %s', (first) =>
    retiredByCaller(REFERENCE, first),
  );

  for (const driver of DRIVERS) {
    describe.skipIf(!driver.enabled)(`on ${driver.name}`, () => {
      it.skipIf(driver === MEMORY)('gives the nodes, supports, rulings, standings, receipts, notices and events of memory', async () => {
        await check(
          lives(`store: ${driver.name} agrees with memory`, driver.runs, async (life) => {
            same(await after(MEMORY, life), await after(driver, life));
          }),
        );
      }, TIMEOUT);

      it.each([false, true])('rules on a retirement by its caller, put away by maintenance first: %s', (first) =>
        retiredByCaller(driver, first),
      );

      it('logs what its commits wrote, and keeps the date of a retirement', async () => {
        await check(lives(`store: ${driver.name} logs`, 100, logged(driver)));
      }, TIMEOUT);

      it('keeps nothing of a program that throws, at whatever request', async () => {
        thrown = 0;
        await check(lives(`store: ${driver.name} is atomic`, 50, atomic(driver)));
        expect(thrown).toBeGreaterThan(enoughThrown());
      }, TIMEOUT);

      it('holds the same after it is opened anew, and goes on from there', async () => {
        await check(lives(`store: ${driver.name} reopens`, 30, reopened(driver)));
      }, TIMEOUT);

      it('writes the notice of a kept answer with the commit that touches it', async () => {
        await check(lives(`store: ${driver.name} notices`, driver === MEMORY ? 300 : 50, noticed(driver)));
      }, TIMEOUT);

      it('finds the kept answers of a scope, and notes a look at some of them', async () => {
        await check(lives(`store: ${driver.name} keeps answers`, driver === MEMORY ? 300 : 50, keptAndLookedAt(driver)));
      }, TIMEOUT);

      it('leaves what writers at once would leave in some order', async () => {
        await check(writers(`store: ${driver.name} writers`, driver));
      }, TIMEOUT);

      describe('with a planted fault', () => {
        async function caught<T>(property: Property<T>, size: (value: T) => number): Promise<void> {
          await inFull(async () => {
            const failure = await findFailure(property);
            expect(failure, property.name).not.toBeNull();
            expect(size(failure!.shrunk), JSON.stringify(failure!.shrunk)).toBeLessThanOrEqual(6);
          });
        }
        const steps = (life: StoreLife) => life.steps.length;

        it.each(Object.keys(FAULTS))('%s: found, and shrunk to six steps', async (fault) => {
          await caught(
            lives(`store: ${driver.name}, ${fault}`, 300, async (life) => {
              same(await after(MEMORY, life), await after(driver, life, FAULTS[fault]));
            }),
            steps,
          );
        }, TIMEOUT);

        it.each(Object.keys(RULING_FAULTS))('%s: found against the reference', async (fault) => {
          const faulty = planted(driver, RULING_FAULTS[fault]);
          await caught(
            lives(`store: ${driver.name}, ${fault}`, 300, async (life) => {
              same(await after(REFERENCE, life), await after(faulty, life));
            }),
            steps,
          );
        }, TIMEOUT);

        it.each(Object.keys(EVENT_FAULTS))('%s: the law of events finds it', async (fault) => {
          await caught(lives(`store: ${driver.name}, ${fault}`, 300, logged(planted(driver, EVENT_FAULTS[fault]))), steps);
        }, TIMEOUT);

        it('dropped notices: the notice law finds it', async () => {
          await caught(lives(`store: ${driver.name}, no notices`, 300, noticed(driver, FAULTS['the notices are dropped'])), steps);
        }, TIMEOUT);

        it('a look that leaves out when to ask again: the law of kept answers finds it', async () => {
          await caught(lives(`store: ${driver.name}, no date`, 300, keptAndLookedAt(driver, { seen_digest: 'd', closed_at: 9 })), steps);
        }, TIMEOUT);

        it('nothing kept over reopening: found', async () => {
          const forgetful: Driver = { ...driver, open: async () => ({ ...(await driver.open()), reopen: MEMORY.open }) };
          await caught(lives(`store: ${driver.name}, forgetful`, 300, reopened(forgetful)), steps);
        }, TIMEOUT);

        it('no lock on the head: writers at once find it, and so does a throw', async () => {
          await caught(writers(`store: ${driver.name}, unlocked writers`, withFault(driver)), (writes) => writes.length);
          await caught(lives(`store: ${driver.name}, unlocked throw`, 50, atomic(withFault(driver))), steps);
        }, TIMEOUT);

        // Only a connection of its own can hold a transaction that nobody else sees into.
        if (driver.name === 'sqlite') {
          it('a throw that leaves its transaction open: the law of atomicity finds it', async () => {
            await caught(lives(`store: ${driver.name}, left open`, 50, atomic(planted(driver, leftOpen))), steps);
          }, TIMEOUT);
        }
      });
    });
  }
});

// ── Around the program ──────────────────────────────────────────────────────

const scope = { tenant_id: 't', system_id: 'a', scope_id: 's' };
const teach = (fact: string, tenant = 't'): BeliefProgram<void> =>
  function* program() {
    const at = { ...scope, tenant_id: tenant };
    yield* engine.admit({
      scope: at,
      principal: OPERATOR,
      statement: { ref: null, origin: 'operator', voice: 'operator', occasion: null, stance: 'asserted', saidAt: null },
      claim: { ...at, fact, normalized_fact: fact, fact_type: 'reference', source: 'manual', confidence: 'high' },
      role: 'for',
      now: 1_000,
    });
  };
function* everything() {
  return { nodes: yield* ask({ op: 'page', after: 0, limit: 100 }), head: yield* ask({ op: 'head' }) };
}

describe('the in-memory belief store', () => {
  it('keeps the rows of each tenant apart, frozen', () => {
    const adapter = createInMemoryAdapter();
    adapter.runBeliefProgram!(teach('uses mysql'), scope);
    adapter.runBeliefProgram!(teach('ships weekly', 'u'), { ...scope, tenant_id: 'u' });
    const { nodes, head } = adapter.runBeliefProgram!(everything, scope);
    expect(nodes.map((node) => node.claim_key)).toEqual(['uses mysql', null]);
    expect(nodes.every(Object.isFrozen) && Object.isFrozen(head)).toBe(true);
  });

  it('takes back a retirement, with its rulings, when the transaction around it throws', () => {
    const adapter = createInMemoryAdapter();
    adapter.runBeliefProgram!(teach('uses mysql'), scope);
    const held = () => [adapter.runBeliefProgram!(everything, scope), adapter.getActiveKnowledgeMemory(scope), adapter.listMemoryEvents(scope, {}).events];
    const before = held();
    expect(() =>
      adapter.transaction(() => {
        adapter.retireKnowledgeMemory(adapter.getActiveKnowledgeMemory(scope)[0].id);
        throw new Injected();
      }),
    ).toThrow(Injected);
    expect(held()).toEqual(before);
  });
});

describe('beliefs on an adapter without a belief store', () => {
  const wrapped = (): AsyncStorageAdapter => Object.assign(wrapSyncAdapter(createInMemoryAdapter()), { runBeliefProgram: undefined });
  /** A spread loses the synchronous adapter behind the wrapper, as a database of its own has none. */
  const remote = (): AsyncStorageAdapter => ({ ...wrapped(), transaction: async (fn) => fn() });

  it.each([
    ['a wrapped synchronous adapter', wrapped],
    ['an asynchronous adapter', remote],
  ])('holds them for the life of the process and says so once: %s', async (_, open) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = open();
    await Promise.all(['uses mysql', 'ships weekly', 'uses mysql'].map((fact) => runBeliefs(adapter, teach(fact), scope)));
    const { nodes } = await runBeliefs(adapter, everything, scope);
    expect(nodes.filter((node) => node.kind === 'claim').map((node) => node.claim_key)).toEqual(['uses mysql', 'ships weekly']);
    expect((await adapter.getActiveKnowledgeMemory(scope)).map((row) => row.fact).sort()).toEqual(['ships weekly', 'uses mysql']);

    const failing: BeliefProgram<void> = function* program() {
      yield* teach('small team')();
      throw new Injected();
    };
    await expect(runBeliefs(adapter, failing, scope)).rejects.toThrow(Injected);
    expect((await runBeliefs(adapter, everything, scope)).nodes).toEqual(nodes);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('gives the nodes, supports, rulings and standings of the in-memory store', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Without the event ids, which are ranked among those of the receipts too.
    const graph = async (driver: Driver, life: StoreLife): Promise<Plain> => {
      const { nodes, supports, rulings } = await after(driver, life);
      // A fact that comes back has another row here, so facts are numbered as they are first named.
      const facts = new Map<unknown, number>();
      for (const row of [nodes, rulings].flat() as Record<string, unknown>[]) {
        if (row.ref_kind !== 'fact') continue;
        if (!facts.has(row.ref_id)) facts.set(row.ref_id, facts.size + 1);
        row.ref_id = facts.get(row.ref_id);
      }
      return JSON.parse(JSON.stringify({ nodes, supports, rulings }, (key, held) => (key === 'event_id' ? undefined : held)));
    };
    await check(
      lives('store: fallback agrees with memory', FALLBACK.runs, async (life) => {
        // A caller's retirement is ruled by the adapter itself, and this one rules nothing.
        const told = { ...life, steps: life.steps.filter((step) => step.op !== 'retire') };
        const differing = difference(await graph(MEMORY, told), await graph(FALLBACK, told));
        if (differing) violated('stores differ', differing.path);
      }),
    );
    warn.mockRestore();
  }, TIMEOUT);

  it('keeps nothing of a program that throws, at whatever request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    thrown = 0;
    await check(lives('store: fallback is atomic', 50, atomic(FALLBACK)));
    expect(thrown).toBeGreaterThan(enoughThrown());
    warn.mockRestore();
  }, TIMEOUT);

  it('writes through a copy of a wrapper, which has no transaction for it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = { ...wrapped() };
    await runBeliefs(adapter, teach('small team'), scope);
    expect((await adapter.getActiveKnowledgeMemory(scope)).map((row) => row.fact)).toEqual(['small team']);
    expect((await runBeliefs(adapter, everything, scope)).nodes).toHaveLength(2);
    warn.mockRestore();
  });

  it('holds one store for one adapter, however often it is wrapped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const custom = Object.assign(createInMemoryAdapter(), { runBeliefProgram: undefined });
    const [one, two] = [wrapSyncAdapter(custom), wrapSyncAdapter(custom)];
    const { row } = await runBeliefs(one, tell(saidNow('operator')), HERE);
    await runBeliefs(one, function* rejects() {
      const draft = yield* engine.open(HERE);
      yield* engine.decide(draft, OPERATOR, { act: 'reject', target: { kind: 'fact', id: row!.id }, reason: 'wrong' });
      yield* engine.commit(draft);
    }, HERE);
    expect((await runBeliefs(two, tell(saidNow('model')), HERE)).outcome).toBe('withheld');
    expect(await two.getActiveKnowledgeMemory(HERE)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('uses the belief store of an adapter that has one', async () => {
    const adapter = wrapSyncAdapter(createInMemoryAdapter());
    await runBeliefs(adapter, teach('uses mysql'), scope);
    expect((await adapter.runBeliefProgram!(everything, scope)).nodes).toHaveLength(2);
  });
});
