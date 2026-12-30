/** Branches: memory at a cut that can be corrected, with nothing of it in the store. */
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { BeliefNode, BeliefRead, CorrectionReport, Cut, MemoryBranch, Principal, Ref } from '../contracts/belief.js';
import { OPERATOR } from '../contracts/belief.js';
import { isMemoryDomainError, ResourceNotFoundError, ValidationError } from '../contracts/errors.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../contracts/types.js';
import { admit, derive } from '../core/belief/admit.js';
import * as branches from '../core/belief/branch.js';
import type { BranchContext } from '../core/belief/branch.js';
import { commit, open } from '../core/belief/commit.js';
import { ask } from '../core/belief/program.js';
import type { Program } from '../core/belief/program.js';
import type { MemoryContext } from '../core/context.js';
import { beliefsOf, branchContext, closeStores, openOldFile, STORES } from './belief-past.js';
import type { Stored, StoredDriver } from './belief-past.js';
import { broken } from './property/belief-faults.js';
import type { Fault } from './property/belief-faults.js';
import { genStoreLife, live, oneAtATime, shownOf } from './property/belief-store.js';
import type { StoreLife, StoreWorld } from './property/belief-store.js';
import { check, dropStretches, findFailure, violated } from './property/kit.js';
import type { Property, Rng } from './property/kit.js';

const TIMEOUT = 3_600_000;
const PERSON: Principal = { id: 'ann', voice: 'person' };
const MODEL: Principal = { id: 'planner', voice: 'model' };
const SCOPE: MemoryScope = { tenant_id: 't', system_id: 'a', workspace_id: 'w', scope_id: 's' };

type Branch = MemoryBranch<MemoryContext>;
type CreateBranch = typeof branches.createBranch;

afterAll(closeStores);

// ── A change on a branch and the same change of the store ───────────────────

interface Rows {
  nodes: BeliefNode[];
  facts: KnowledgeMemory[];
}

function* allRows(): Program<Rows> {
  const nodes = yield* ask({ op: 'page', after: 0, limit: 10_000 });
  const ids = nodes.filter((node) => node.kind === 'claim').map((node) => node.ref_id);
  return { nodes, facts: yield* ask({ op: 'facts', ids }) };
}

/** Ends a program that has done its work, so that the store takes all of it back. */
class Tried<T> extends Error {
  constructor(readonly result: T, readonly rows: Rows) {
    super('tried');
  }
}

/** The adapter with what programs do to it taken back at once, and what they had made of it. */
function trying(adapter: AsyncStorageAdapter): { adapter: AsyncStorageAdapter; rows: Rows | null } {
  const tried: { adapter: AsyncStorageAdapter; rows: Rows | null } = {
    rows: null,
    adapter: {
      ...adapter,
      async runBeliefProgram<T>(program: () => Program<T>, scope: MemoryScope): Promise<T> {
        try {
          return await adapter.runBeliefProgram!(function* (): Program<T> {
            const result = yield* program();
            throw new Tried(result, yield* allRows());
          }, scope);
        } catch (error) {
          if (!(error instanceof Tried)) throw error;
          tried.rows = error.rows;
          return error.result;
        }
      },
    },
  };
  return tried;
}

/** A branch, and all rows of it. */
async function branchOf(ctx: BranchContext, at?: Cut, make: CreateBranch = branches.createBranch): Promise<{ branch: Branch; rows(): Promise<Rows> }> {
  let on: AsyncStorageAdapter;
  const branch = await make({ ...ctx, beliefsOn: (store) => ((on = store.asyncAdapter), ctx.beliefsOn(store)) }, { at });
  return { branch, rows: async () => on.runBeliefProgram!(allRows, ctx.config.scope) };
}

/** The rows as text, with no numbers for what is not among the known ones, and no times for what was done to a fact. */
function shown({ nodes, facts }: Rows, known: Rows): string[] {
  const [knownNodes, knownFacts] = [new Set(known.nodes.map((node) => node.node_id)), new Set(known.facts.map((row) => row.id))];
  const fact = (of: number | null) => (of === null || knownFacts.has(of) ? of : 'new');
  const told = facts.map((row) => ({ id: fact(row.id), by: fact(row.superseded_by_id), ...shownOf(row), retired_at: row.retired_at !== null, disputed_at: row.disputed_at !== null, superseded_at: row.superseded_at !== null }));
  const believed = nodes.map(({ node_id, ref_kind, ref_id, witness: _, event_id: __, said_at, ...node }) => ({
    ...node, ref_kind, ref: ref_kind === 'fact' ? fact(ref_id) : ref_id, ...(knownNodes.has(node_id) ? { node_id, said_at } : {}),
  }));
  return [...told, ...believed].map((row) => JSON.stringify(Object.entries(row).sort())).sort();
}

function compare(when: string, branch: string[], store: string[]): void {
  const [more, less] = [branch.filter((row) => !store.includes(row)), store.filter((row) => !branch.includes(row))];
  if (more.length + less.length > 0 || branch.length !== store.length) violated(when, `on the branch:\n${more.join('\n')}\nin the store:\n${less.join('\n')}`);
}

/** Without the facts in like words: a store looks for them before it settles what waits, a branch after. */
const withoutAlike = (report: CorrectionReport | string): CorrectionReport | string =>
  typeof report === 'string'
    ? report
    : { ...report, lookalikes: report.lookalikes.filter(({ match }) => match !== 'text'), unseen: { ...report.unseen, lookalikes: 0 } };

/** A report without the numbers of what was new in it. */
function told(report: CorrectionReport | string, { facts }: Rows): string {
  const isNew = (id: number) => !facts.some((row) => row.id === id);
  const naming = (key: string, value: unknown) =>
    key === 'rulingId' ? 'new' : value !== null && typeof value === 'object' && 'kind' in value && value.kind === 'fact' && 'id' in value && isNew(value.id as number) ? 'new' : value;
  return JSON.stringify(report, naming, 1).replace(/fact (\d+)/g, (name, id) => (isNew(Number(id)) ? 'fact new' : name));
}

interface Case {
  life: StoreLife;
  /** After how many steps the branch is taken. */
  cut: number;
  act: 'wrong' | 'changed' | 'gone' | 'words';
  claim: number;
  other: number;
  piece: number;
  reach: 'scope' | 'workspace' | 'tenant';
  by: Principal;
}

function genCase(rng: Rng): Case {
  const life = oneAtATime(genStoreLife(rng, 25));
  return {
    life,
    cut: 1 + rng.int(life.steps.length),
    act: rng.pick(['wrong', 'wrong', 'changed', 'gone', 'words']),
    claim: rng.int(8),
    other: rng.int(8),
    piece: rng.int(4),
    reach: rng.pick(['scope', 'workspace', 'tenant']),
    by: rng.pick([OPERATOR, OPERATOR, PERSON, MODEL]),
  };
}

function* shrinkCase(input: Case): Iterable<Case> {
  const { steps } = input.life;
  const [past, later] = [steps.slice(0, input.cut), steps.slice(input.cut)];
  for (const kept of dropStretches(later)) yield { ...input, life: { ...input.life, steps: [...past, ...kept] } };
  for (const kept of dropStretches(past)) {
    if (kept.length > 0) yield { ...input, cut: kept.length, life: { ...input.life, steps: [...kept, ...later] } };
  }
}

async function change(on: Pick<Branch, 'correct' | 'forget'>, world: StoreWorld, { act, other, reach }: Case, ref: Ref): Promise<CorrectionReport | string> {
  try {
    if (act === 'gone' || act === 'words') return await on.forget(ref, { reason: 'no', reach });
    return await on.correct(ref, { kind: act, to: world.row(other).fact, reason: 'no', reach });
  } catch (error) {
    if (!isMemoryDomainError(error)) throw error;
    return error.message;
  }
}

/** Rare in random histories: what a host's retirement left waiting at the cut is settled later. */
const WAITING: Case = {
  life: {
    turns: [{ who: 1, at: 3 }],
    steps: [
      { op: 'teach', claim: 2, scope: 0, who: 0, ago: 0, role: 'for' },
      { op: 'retire', claim: 2, scope: 0 },
      { op: 'say', turn: 0, piece: 0, claim: 6, scope: 0, stance: 'asserted', role: 'for' },
    ],
  },
  ...{ cut: 2, act: 'wrong', claim: 7, other: 0, piece: 2, reach: 'workspace', by: OPERATOR },
};

/** Rare too: facts that match a search equally well, and one that is only found when all is settled. */
const ALIKE: Case[] = [
  {
    life: {
      turns: [{ who: 7, at: -1 }],
      steps: [
        { op: 'say', turn: 0, piece: 3, claim: 4, scope: 0, stance: 'quoted', role: 'for' },
        {
          op: 'adopt',
          rows: [
            { claim: 4, state: 'superseded', retired: false, premise: true, ours: true },
            { claim: 3, state: 'provisional', retired: false, premise: false, ours: false },
            { claim: 4, state: 'provisional', retired: false, premise: false, ours: false },
          ],
        },
        {
          op: 'adopt',
          rows: [
            { claim: 4, state: 'provisional', retired: true, premise: false, ours: false },
            { claim: 4, state: 'trusted', retired: false, premise: true, ours: false },
            { claim: 4, state: 'provisional', retired: false, premise: false, ours: false },
          ],
        },
      ],
    },
    ...{ cut: 2, act: 'gone', claim: 3, other: 5, piece: 0, reach: 'workspace', by: MODEL },
  },
  {
    life: {
      turns: [{ who: 7, at: 0 }],
      steps: [
        { op: 'read', document: 1, content: 1, claim: 4, scope: 0 },
        { op: 'say', turn: 0, piece: 2, claim: 3, scope: 0, stance: 'asserted', role: 'for' },
        { op: 'retire', claim: 3, scope: 0 },
        { op: 'say', turn: 0, piece: 0, claim: 3, scope: 0, stance: 'asserted', role: 'for', reader: 7 },
      ],
    },
    ...{ cut: 3, act: 'gone', claim: 3, other: 5, piece: 1, reach: 'tenant', by: MODEL },
  },
];

/**
 * What a change does on a branch from the middle of a history is what it would have done to the
 * store at that time. Nothing that came later is seen, and the store holds what it held.
 */
const asThen = (driver: StoredDriver, make?: CreateBranch): Property<Case> => ({
  name: 'a change on a branch is what the store would have made of it then',
  runs: driver.runs,
  examples: [WAITING, ...ALIKE],
  generate: genCase,
  shrink: shrinkCase,
  test: (input) =>
    live(driver, input.life, async (world) => {
      const { life, cut, act, claim, piece, by } = input;
      const { adapter, digest } = world.subject as Stored;
      const scope = world.row(0);
      const ctx = branchContext(adapter, { scope, principal: by });
      for (const step of life.steps.slice(0, cut)) await world.step(step);
      await world.look();
      const ref = act === 'words' ? world.stretch(claim % life.turns.length, piece) : world.ref(claim);
      const isWaiting = ((await adapter.readBeliefs!({ op: 'unsettled' }, scope)) as unknown[]).length > 0;
      const tried = trying(adapter);
      // Settled first, as it is before anything else is done.
      await tried.adapter.runBeliefProgram!(function* () {
        yield* commit(yield* open(scope));
      }, scope);
      const before = tried.rows!;
      tried.rows = null;
      const really = ref && (await change(beliefsOf(tried.adapter, ctx.config, by), world, input, ref));
      const head = await adapter.getTemporalWatermark('temporal', scope);

      for (const step of life.steps.slice(cut)) await world.step(step);
      vi.setSystemTime(world.now * 1000);
      const held = await digest();
      const isPresent = cut === life.steps.length;
      const { branch, rows } = await branchOf(ctx, isPresent ? undefined : { event: head?.last_event_id ?? '0' }, make);
      compare('not as it was', shown(await rows(), before), shown(before, before));
      if (really) {
        const [onBranch, inStore] = [await change(branch, world, input, ref), really]
          .map((report) => (isWaiting ? withoutAlike(report) : report))
          .map((report) => told(report, before));
        if (onBranch !== inStore) violated('another report', `on the branch:\n${onBranch}\nin the store:\n${inStore}`);
        if (tried.rows) compare('another outcome', shown(await rows(), before), shown(tried.rows, before));
      }
      if ((await digest()) !== held) violated('the store has changed');
    }),
});

// ── What a branch reads and shows ───────────────────────────────────────────

const learn = (adapter: AsyncStorageAdapter, fact: string, more: Partial<NewKnowledgeMemory> = {}) =>
  adapter.insertKnowledgeMemory({ ...SCOPE, fact, fact_type: 'reference', source: 'manual', confidence: 'high', ...more });

/** Adds a fact, and others that were drawn from it, with a program. */
async function teach(adapter: AsyncStorageAdapter, fact: string, drawn: string[] = []): Promise<number[]> {
  const claim = (text: string) => ({ ...SCOPE, fact: text, normalized_fact: text, fact_type: 'reference', source: 'manual', confidence: 'high' }) as const;
  const statement = { ref: null, origin: 'ann', voice: 'person', occasion: 's', stance: 'asserted', saidAt: null } as const;
  const { row } = await adapter.runBeliefProgram!(() => admit({ scope: SCOPE, principal: OPERATOR, statement, claim: claim(fact), role: 'for' }), SCOPE);
  const ids = [row!.id];
  for (const text of drawn) {
    const out = { claim: claim(text) };
    const from = [{ kind: 'fact', id: row!.id }] as const;
    const made = await adapter.runBeliefProgram!(() => derive({ scope: SCOPE, principal: OPERATOR, out, from: [...from], recipe: 'rule' }), SCOPE);
    ids.push(made.row!.id);
  }
  return ids;
}

async function withStore<T>(driver: StoredDriver, body: (store: Stored) => Promise<T>): Promise<T> {
  const store = await driver.open();
  try {
    return await body(store);
  } finally {
    await store.close();
  }
}

/** The ids of all rows that programs or a branch were given, by what they are. */
function reading(adapter: AsyncStorageAdapter): { adapter: AsyncStorageAdapter; given: Set<string>; requests: string[] } {
  const [given, requests] = [new Set<string>(), [] as string[]];
  function note(request: { op: string }, reply: unknown): void {
    requests.push(request.op);
    if (!Array.isArray(reply) || request.op === 'commits') return;
    // Of what holds some words only the ids are asked first.
    if (request.op === 'holding') return;
    for (const row of reply) given.add(['node_id', 'support_id', 'ruling_id', 'id'].map((key) => (key in row ? `${key} ${row[key]}` : '')).find(Boolean)!);
  }
  const reads: Partial<AsyncStorageAdapter> = {
    async readBeliefs(request: BeliefRead, scope: MemoryScope) {
      const reply = await adapter.readBeliefs!(request, scope);
      note(request, reply);
      return reply;
    },
    runBeliefProgram: async <T>(program: () => Program<T>, scope: MemoryScope) =>
      adapter.runBeliefProgram!(function* (): Program<T> {
        const steps = program();
        let step = steps.next();
        while (!step.done) {
          const reply = yield step.value;
          note(step.value, reply);
          step = steps.next(reply);
        }
        return step.value;
      }, scope),
  };
  return { adapter: { ...adapter, ...reads }, given, requests };
}

const wrong = { kind: 'wrong', reason: 'no' } as const;
const fact = (id: number): Ref => ({ kind: 'fact', id });

for (const driver of STORES) {
  describe.runIf(driver.enabled)(`branches on ${driver.name}`, () => {
    it('does on a branch what the store would have done', { timeout: TIMEOUT }, () => check(asThen(driver)));

    it('leaves every table as it was, whatever 1,000 branches do', { timeout: TIMEOUT }, () =>
      withStore(driver, async ({ adapter, digest }) => {
        const [mysql, ...drawn] = await teach(adapter, 'uses mysql', ['needs mysql backups', 'needs a mysql expert']);
        // One that no program has seen yet: the store would first give it its node.
        const raw = await learn(adapter, 'hosted in dublin');
        const before = await digest();
        const ctx = branchContext(adapter, { scope: SCOPE });
        for (let i = 0; i < 1_000; i += 1) {
          const branch = await branches.createBranch(ctx);
          const [target, act] = [[mysql, drawn[0], raw.id][i % 3], i % 5];
          if (act === 0) await branch.correct(fact(target), { ...wrong, to: `uses postgres ${i}` });
          if (act === 1) await branch.forget(fact(target), { reason: 'no' });
          if (act === 2) await branch.assert(`uses redis ${i}`, PERSON);
          if (act === 3) await branch.standing(fact(target));
          if (act < 3) expect(await branch.diff()).not.toEqual([]);
          if (i % 100 === 0) await branch.getContext('which database?');
        }
        expect(await digest()).toBe(before);
      }));

    it('reads for a correction what the store reads for it', () =>
      withStore(driver, async ({ adapter }) => {
        const [mysql] = await teach(adapter, 'uses mysql', ['needs mysql backups', 'needs a mysql expert']);
        for (let i = 0; i < 50; i += 1) await teach(adapter, `something else ${i}`);
        const { config } = branchContext(adapter, { scope: SCOPE });
        const [apart, really] = [reading(adapter), reading(adapter)];
        const branch = await branches.createBranch(branchContext(apart.adapter, { scope: SCOPE }));
        const report = await branch.correct(fact(mysql), { ...wrong, to: 'uses postgres' });
        expect((await beliefsOf(really.adapter, config).correct(fact(mysql), { ...wrong, to: 'uses postgres' })).hidden).toEqual(report.hidden);
        expect(report.hidden).toHaveLength(3);
        expect([...apart.given].sort()).toEqual([...really.given].filter((row) => !row.includes('undefined')).sort());
        expect(apart.requests).not.toContain('commit');
        expect(really.requests).toContain('commit');
      }));

    it('takes facts that no program has seen as the store would, now and before it adopted them', () =>
      withStore(driver, async ({ adapter, digest }) => {
        const dublin = await learn(adapter, 'hosted in dublin');
        const cut = (await adapter.getTemporalWatermark('temporal', SCOPE))!.last_event_id;
        const ctx = branchContext(adapter, { scope: SCOPE });
        const early = await branches.createBranch(ctx);
        expect(await early.standing(fact(dublin.id))).toBe('trusted');
        expect(await early.diff()).toEqual([]);
        await beliefsOf(adapter, ctx.config).forget(fact(dublin.id), { reason: 'moved' });
        const held = await digest();
        const [late, now] = [await branches.createBranch(ctx, { at: { event: cut } }), await branches.createBranch(ctx)];
        expect(await late.standing(fact(dublin.id))).toBe('trusted');
        expect((await late.facts()).items.map((row) => row.fact)).toEqual(['hosted in dublin']);
        expect(await now.standing(fact(dublin.id))).toBe('rejected');
        expect((await now.facts()).items).toEqual([]);
        expect((await late.forget(fact(dublin.id), { reason: 'no' })).hidden).toEqual([fact(dublin.id)]);
        expect(await late.diff()).toEqual([{ ref: fact(dublin.id), before: 'trusted', after: 'rejected' }]);
        expect(await digest()).toBe(held);
      }));

    it('takes no fact for changed because it was retired before the upgrade', () =>
      withStore(driver, async ({ adapter }) => {
        const [dublin, old] = [await learn(adapter, 'hosted in dublin'), await learn(adapter, 'hosted in oslo', { retired_at: 1 })];
        const branch = await branches.createBranch(branchContext(adapter, { scope: SCOPE }));
        expect(await branch.standing(fact(old.id))).toBe('rejected');
        expect(await branch.diff()).toEqual([]);
        await branch.forget(fact(dublin.id), { reason: 'no' });
        expect(await branch.diff()).toEqual([{ ref: fact(dublin.id), before: 'trusted', after: 'rejected' }]);
      }));

    it('stays at its cut while the store goes on', () =>
      withStore(driver, async ({ adapter }) => {
        const [mysql, backups] = await teach(adapter, 'uses mysql', ['needs mysql backups']);
        const ctx = branchContext(adapter, { scope: SCOPE });
        const branch = await branches.createBranch(ctx);
        await beliefsOf(adapter, ctx.config).correct(fact(mysql), { ...wrong, to: 'uses postgres' });
        await teach(adapter, 'uses redis');
        expect(await branch.standing(fact(backups))).toBe('provisional');
        expect((await branch.facts()).items.map((row) => row.fact).sort()).toEqual(['needs mysql backups', 'uses mysql']);
        const { hidden } = await branch.correct(fact(mysql), { ...wrong, to: 'uses sqlite' });
        expect(hidden).toEqual(expect.arrayContaining([fact(mysql), fact(backups)]));
        expect((await branch.facts()).items.map((row) => row.fact)).toEqual(['uses sqlite']);
        expect((await branch.search('sqlite')).map(({ item }) => item.fact)).toEqual(['uses sqlite']);
        expect(await branch.search('postgres')).toEqual([]);
      }));

    it('shows what was changed in contexts, searches and lists', () =>
      withStore(driver, async ({ adapter }) => {
        await adapter.insertTurn({ ...SCOPE, session_id: 's', actor: 'ann', role: 'user', content: 'Which database?' });
        const [mysql, backups] = await teach(adapter, 'uses mysql', ['needs mysql backups']);
        const branch = await branches.createBranch(branchContext(adapter, { scope: SCOPE }));
        const texts = async () => (await branch.getContext('mysql or postgres?')).relevantKnowledge.map((row) => row.fact);
        expect(await texts()).toContain('uses mysql');
        const { replacement } = await branch.correct(fact(mysql), { ...wrong, to: 'uses postgres' });
        expect(await texts()).toEqual(['uses postgres']);
        expect((await branch.getContext()).activeTurns).toHaveLength(1);
        const made = await branch.assert('hosted in frankfurt', PERSON);
        expect(await branch.standing(made)).toBe('trusted');
        const { items, hasMore, nextCursor } = await branch.facts({ limit: 1 });
        expect([items[0].fact, hasMore]).toEqual(['uses postgres', true]);
        expect((await branch.facts({ limit: 1, cursor: nextCursor! })).items[0].fact).toBe('hosted in frankfurt');
        expect(await branch.diff()).toEqual([
          { ref: fact(mysql), before: 'trusted', after: 'rejected' },
          { ref: fact(backups), before: 'provisional', after: 'rejected' },
          { ref: replacement, before: null, after: 'trusted' },
          { ref: made, before: null, after: 'trusted' },
        ]);
        // What was made here can be corrected here too.
        await branch.correct(made, { ...wrong, to: 'hosted in dublin' });
        expect(await branch.standing(made)).toBe('rejected');
        expect((await branch.why(replacement!)).standing).toBe('trusted');
      }));

    it('tries, refuses and queues as the store does', () =>
      withStore(driver, async ({ adapter }) => {
        const [mysql, backups] = await teach(adapter, 'uses mysql', ['needs mysql backups']);
        const branch = await branches.createBranch(branchContext(adapter, { scope: SCOPE }));
        const tried = await branch.correct(fact(mysql), { ...wrong, to: 'uses postgres', dryRun: true });
        expect(tried.hidden).toHaveLength(2);
        expect([await branch.diff(), (await branch.facts()).items.length]).toEqual([[], 2]);
        await expect(branch.correct(fact(999), wrong)).rejects.toThrow(ResourceNotFoundError);
        await expect(branch.correct(fact(mysql), { ...wrong, to: 'uses mysql' })).rejects.toThrow(ValidationError);
        await expect(branch.assert('  ', PERSON)).rejects.toThrow(ValidationError);
        expect(await branch.diff()).toEqual([]);
        await Promise.all([branch.forget(fact(backups), { reason: 'no' }), branch.correct(fact(mysql), { ...wrong, to: 'uses postgres' }), branch.assert('uses redis', PERSON)]);
        expect((await branch.facts()).items.map((row) => row.fact).sort()).toEqual(['uses postgres', 'uses redis']);
      }));

    it('goes back to an event or a time, and says whether that is exact', () =>
      withStore(driver, async ({ adapter }) => {
        const [mysql] = await teach(adapter, 'uses mysql');
        const { last_event_id: event } = (await adapter.getTemporalWatermark('temporal', SCOPE))!;
        const ctx = branchContext(adapter, { scope: SCOPE });
        const branch = await branches.createBranch(ctx, { at: { event } });
        expect([branch.cut, branch.exact]).toEqual([event, true]);
        const start = await branches.createBranch(ctx, { at: { event: '0' } });
        expect([start.cut, (await start.facts()).items, await start.standing(fact(mysql))]).toEqual(['0', [], null]);
        const later = await branches.createBranch(ctx, { at: { time: Date.now() / 1000 + 5 } });
        expect(await later.standing(fact(mysql))).toBe('trusted');
        await expect(branches.createBranch(ctx, { at: { event: '999999999' } })).rejects.toThrow(ValidationError);
        const old = { ...adapter, readBeliefs: undefined };
        await expect(branches.createBranch(branchContext(old, { scope: SCOPE }))).rejects.toThrow('readBeliefs');
      }));
  });
}

describe('a branch of a file from an older version', () => {
  const VERSIONS = ['2.0.0', '3.0.0', '4.1.0', '5.0.0', '5.1.0', 'schema-23', 'schema-24', 'back-to-5.1.0'];
  it.each(VERSIONS)('names only what was changed there: %s', { timeout: 60_000 }, async (version) => {
    const { adapter, scopes, close } = openOldFile(version);
    for (const scope of scopes) {
      const ctx = branchContext(adapter, { scope });
      const branch = await branches.createBranch(ctx);
      const [{ id }] = (await branch.facts({ limit: 1 })).items;
      await branch.standing(fact(id));
      expect(await branch.diff()).toEqual([]);
      await branch.forget(fact(id), { reason: 'no' });
      const changed = await branch.diff();
      expect(changed.map(({ ref }) => ref)).toContainEqual(fact(id));
      // As it is once the store has given all of them their nodes.
      await adapter.runBeliefProgram!(function* () {
        yield* commit(yield* open(scope));
      }, scope);
      const later = await branches.createBranch(ctx);
      await later.forget(fact(id), { reason: 'no' });
      expect(await later.diff()).toEqual(changed);
    }
    await close();
  });
});

describe('planted faults', () => {
  const [MEMORY] = STORES;
  const FAULTS: Record<string, Fault> = {
    'standings as they are today': ['branch-store', '...this.before.get(node.node_id)', ''],
    'rows from after the cut': ['branch-store', 'compareTemporalIds(event, this.store.cut.eventId) <= 0', 'true'],
    'facts as they are today': ['branch-store', 'if (last === cut.eventId) return rows;', 'return rows;'],
    'rulings that are settled today': ['branch-store', 'row.settled && !this.settledLater.has(row.ruling_id)', 'row.settled'],
  };
  it.each(Object.entries(FAULTS))('are found: %s', { timeout: TIMEOUT }, async (_, fault) => {
    const { createBranch } = await broken<typeof branches>(['branch'], [fault]);
    expect(await findFailure({ ...asThen(MEMORY, createBranch), maxShrinks: 1 })).not.toBeNull();
  });
});
