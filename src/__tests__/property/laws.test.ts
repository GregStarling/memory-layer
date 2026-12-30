/**
 * Every law mined from the project's fixed bugs that can be stated on the storage
 * contract or the public API. One property per law, named by its id; laws from
 * different sources that say the same thing share a property. The comment above
 * each names the historical bugs it generalizes.
 *
 *   E-L  git history up to 942e3bf       C-L  git history since then
 *   R    regression tests                P-L  changelog and remediation plan
 *   XC   Experience Compiler, its tests, and comments in the source
 *
 * `broken` marks a law that does not hold today. It gives the shrunk counterexample
 * and one line on the cause. Fixing the cause turns the test red until `broken` is
 * removed. docs/laws.json lists what holds each law; law-index.ts checks it.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createInMemoryAdapterWithEmbeddings } from '../../adapters/memory/index.js';
import { createPostgresEmbeddingAdapter } from '../../adapters/postgres/index.js';
import { createSQLiteAdapter, createSQLiteAdapterWithEmbeddings } from '../../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import { runExperienceCommand } from '../../cli/experience.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import { ResourceNotFoundError, ValidationError } from '../../contracts/errors.js';
import type { NewLivedDecision } from '../../contracts/experience.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { compareTemporalIds } from '../../contracts/temporal.js';
import { settle } from '../../core/belief/commit.js';
import { createRegexExtractor } from '../../core/extractor.js';
import { createMemoryManager } from '../../core/manager.js';
import type { MemoryManager } from '../../core/manager.js';
import type { MemoryManagerConfig } from '../../core/manager-config.js';
import { extractKnowledge } from '../../core/orchestrator.js';
import { foldTemporalState, normalizeReplayedTemporalState } from '../helpers/fold.js';
import { createCachedEmbeddingGenerator } from '../../embeddings/resilience.js';
import { createLocalEmbeddingGenerator } from '../../embeddings/local.js';
import {
  compileExperience, countTokensConservatively, createExperienceLedger, parseExperienceLedger, readExperience, renderExperience,
} from '../../experience.js';
import { createExtractiveSummarizer } from '../../summarizers/extractive.js';
import {
  MEMORY, POSTGRES_ENABLED, SQLITE, Session, after, creations, difference, errorClass, openPostgres, plain, references, scopesOf, sorted, withClock, withSession,
} from './backends.js';
import type { Backend, Kind, Plain, Row, Store } from './backends.js';
import { endsWell, missesNoEvent, overRaces, watermarkIsNewest } from './interleave.js';
import type { Race } from './interleave.js';
import {
  ACTORS, LEVELS, SCOPES, T0, VISIBILITIES, check, createRng, dropStretches, genHistory, genScope, genText, genWords, overHistories, pinned, violated,
} from './kit.js';
import type { ActorName, FactOp, History, HistoryOptions, MaybePromise, Op, Property, Rng, ScopeName } from './kit.js';

let postgres: Awaited<ReturnType<typeof openPostgres>> | null = null;
beforeAll(async () => {
  if (POSTGRES_ENABLED) postgres = await openPostgres();
}, 60_000);
afterAll(async () => {
  await postgres?.close();
});

const TIMEOUT = 3_600_000;

/** States a law. `ids` are the laws the property covers. */
function law<T>(ids: string, claim: string, property: Omit<Property<T>, 'name'>, enabled = true): void {
  it.skipIf(!enabled)(`${ids}: ${claim}`, { timeout: TIMEOUT }, () => check({ name: `${ids}: ${claim}`, ...property }));
}

/** States a law that does not hold today, with what shows it and why. */
function broken<T>(ids: string, reason: string, kind: string, example: T, property: Omit<Property<T>, 'name'>, enabled = true): void {
  it.skipIf(!enabled).fails(`${ids} is broken: ${reason}`, { timeout: TIMEOUT }, () =>
    pinned({ name: `${ids}: ${reason}`, ...property, kind, examples: [example], runs: Math.min(property.runs ?? 5, 5) }));
}

const same = (kind: string, left: Plain, right: Plain, skip?: (path: string) => boolean): void => {
  const found = difference(left, right, { skip });
  if (found) violated(`${kind}: ${found.path.replace(/^[A-H] /, '')}`, `${JSON.stringify(found.left)} and ${JSON.stringify(found.right)}`);
};

// ── The storage contract, on every adapter ──────────────────────────────────

const STORES: ReadonlyArray<{ name: string; get: () => Backend; enabled: boolean; runs: number }> = [
  { name: 'memory', get: () => MEMORY, enabled: true, runs: 15 },
  { name: 'sqlite', get: () => SQLITE, enabled: true, runs: 5 },
  { name: 'postgres', get: () => postgres!, enabled: POSTGRES_ENABLED, runs: 8 },
];

const COORDINATION: HistoryOptions = {
  max: 24, scopes: ['A'],
  weights: { work: 2, claim: 8, renew: 3, release: 4, handoff: 3, accept: 3, reject: 1, cancel: 1, setStatus: 1, wait: 4, reapClaims: 1, reapHandoffs: 1 },
};

describe.each(STORES)('storage contract: $name', ({ name, get, enabled, runs }) => {
  const holds = (ids: string, claim: string, options: HistoryOptions, test: (history: History) => Promise<void>, share = 1, examples: readonly History[] = []): void =>
    law(ids, claim, { runs: Math.max(3, Math.round(runs * share)), examples, ...overHistories(options), test }, enabled);
  // Postgres gives the id of this summary back as text, a number of its own in every session.
  const auditOfSummary = (scope: ScopeName): History => [
    { op: 'turn', as: 't1', scope, session: 's1', role: 'user', text: 'a' }, { op: 'summary', as: 'm1', scope, session: 's1', text: 'a', from: 't1', to: 't1' },
    { op: 'audit', as: 'a1', scope, text: 'a', summary: 'm1' },
  ];
  const HALF_A_BATCH: History = [
    { op: 'batch', items: [{ op: 'fact', as: 'f1', scope: 'A', text: 'a' }, { op: 'fact', as: 'f2', scope: 'A', text: '' }] },
  ];
  // The laws compare two Postgres sessions, so where the rows of one happen to lie must not show.
  if (name === 'postgres') {
    const mine = { scope: 'A', visibility: 'private' } as const;
    const TIED: History = [
      { op: 'fact', as: 'f1', scope: 'A', text: 'a' }, { op: 'fact', as: 'f2', scope: 'A', text: 'b' },
      { op: 'work', as: 'w1', scope: 'A', title: 'a' }, { op: 'work', as: 'w2', scope: 'A', title: 'a' },
      { op: 'claim', as: 'c1', work: 'w1', by: 'ann', ...mine }, { op: 'claim', as: 'c2', work: 'w2', by: 'ann', ...mine },
      { op: 'handoff', as: 'h1', work: 'w1', from: 'ann', to: 'ann', text: 'a', ...mine }, { op: 'handoff', as: 'h2', work: 'w1', from: 'ann', to: 'ann', text: 'b', ...mine },
      { op: 'playbook', as: 'p1', scope: 'A', title: 'a', text: 'a' }, { op: 'revise', as: 'r1', playbook: 'p1', text: 'b' }, { op: 'revise', as: 'r2', playbook: 'p1', text: 'c' },
      { op: 'invariant', scope: 'A', id: 'i1', text: 'a' }, { op: 'invariant', scope: 'A', id: 'i2', text: 'a' },
    ];
    it.skipIf(!enabled)('Postgres gives equals in one order, wherever their rows lie, in a dump and in a step', { timeout: TIMEOUT }, async () => {
      // Tables of its own, so that a row written again lies after the others.
      const fresh = await openPostgres();
      try {
        await after(fresh, TIED, async (session) => {
          const read = async (): Promise<Row> => ({ ...(await session.dump(['alpha'])), current: await session.look() });
          const before = await read();
          for (const table of ['knowledge_memory', 'work_claims_current', 'handoff_records', 'playbook_revisions']) {
            await fresh.pool.query(`WITH gone AS (DELETE FROM ${table} WHERE ctid = (SELECT MIN(ctid) FROM ${table}) RETURNING *) INSERT INTO ${table} SELECT * FROM gone`);
          }
          const moved = await read();
          expect(Object.keys(before).filter((key) => difference(before[key], moved[key]))).toEqual([]);
        });
      } finally {
        await fresh.close();
      }
    });
  }

  // 8c81a6f 0.3, 19c11e9 2.1 and 2.2: a row without its event, half a promotion. 612ad96: no rollback in memory.
  // memory-phase2-foundations.test.ts:186: a bad item in a batch left the items before it.
  const leavesNothing = async (history: History): Promise<void> => {
    const failed = new Set<Op>();
    const kept: Op[] = [];
    const whole = await after(get(), history, (session) => session.dump(['alpha']), (_session, op, { error }) => {
      if (error !== null || op.op === 'caught') failed.add(op);
      else kept.push(op);
    });
    const clean = await after(get(), kept, (session) => session.dump(['alpha']));
    // Without its failed operations a history may touch fewer scopes. What one of the two shows and the other does not is a difference.
    const inBoth = (dump: Row): Row => Object.fromEntries(Object.entries(dump).filter(([key]) => !/^[A-H] /.test(key) || [history, kept].every((ops) => (scopesOf(ops) as string[]).includes(key[0]))));
    same('left behind', inBoth(whole), inBoth(clean));
  };
  holds('E-L3 C-L1 R2 P-L4 XC10', 'an operation that fails leaves nothing behind', { max: 14, dangling: 0.05 },
    leavesNothing, 1, [auditOfSummary('A'), HALF_A_BATCH]);

  law('E-L3 C-L1 R2 P-L4 XC10', 'a missing or foreign summary leaves no part of a fact batch', {
    examples: [0, 1], runs: 6, generate: (rng) => rng.int(8),
    test: (position) => withClock(() => withSession(get(), ['A', 'F'], async (session) => {
      for (const op of auditOfSummary('F').slice(0, 2)) await session.apply(op);
      const { store, labels } = session;
      const foreign = labels.id('summary', 'm1');
      expect(await store.getWorkingMemoryById(foreign)).toBeTruthy();
      const source = position % 2 ? foreign : foreign + 100_000;
      const batch = Array.from({ length: position + 2 }, (_, i) => ({
        ...SCOPES.A, fact: `fact ${i}`, fact_type: 'reference' as const, source: 'manual' as const, confidence: 'high' as const,
        source_working_memory_id: i === position ? source : undefined,
      }));
      await expect((async () => store.insertKnowledgeMemories(batch))()).rejects.toBeInstanceOf(ResourceNotFoundError);
      expect(await store.getActiveKnowledgeMemory(SCOPES.A)).toEqual([]);
      expect((await store.listMemoryEvents(SCOPES.A)).events).toEqual([]);
    })),
  }, enabled);

  // 8c81a6f 0.1: an expired or released claim kept the item unclaimable. 0.2: a second actor took a live claim.
  // The model: an item has at most one holder, until its lease ends, it is released or a handoff is accepted.
  const oneHolder = async (history: History): Promise<void> => {
    type Holder = { claim: string; by: ActorName; until: number };
    const holders = new Map<string, Holder>();
    const offers = new Map<string, Extract<Op, { op: 'handoff' }>>();
    const done = new Set<string>();
    const works = history.flatMap(creations).filter(([kind]) => kind === 'work').map(([, ref]) => ref);
    await after(get(), history, () => undefined, async ({ store, labels }, op, { error, value }, { now }) => {
      const live = (work: string): Holder | undefined => {
        const holder = holders.get(work);
        return holder && holder.until > now ? holder : undefined;
      };
      const did = error === null && value !== null;
      const demand = (should: boolean, what: string): void => {
        if (did !== should) violated(`${op.op} of ${what} was ${did ? 'allowed' : 'refused'}`, JSON.stringify({ error, value }));
      };
      if (op.op === 'work' && op.status === 'done') done.add(op.as);
      if (op.op === 'setStatus') done[op.status === 'done' ? 'add' : 'delete'](op.work);
      if (op.op === 'claim' && labels.has('work', op.work)) {
        const holder = live(op.work);
        if (done.has(op.work)) demand(false, 'finished work');
        else if (holder && holder.by !== op.by) demand(false, 'an item that somebody else holds');
        else {
          demand(true, 'a free item');
          holders.set(op.work, { claim: op.as, by: op.by, until: (holder?.until ?? now) + (op.lease ?? 300) });
        }
      }
      if ((op.op === 'renew' || op.op === 'release') && labels.has('claim', op.claim)) {
        const work = works.find((ref) => live(ref) && labels.id('claim', live(ref)!.claim) === labels.id('claim', op.claim));
        const holder = work === undefined ? undefined : holders.get(work)!;
        // One that has lapsed is not released: it comes back as it ended, which is a law of its own, below.
        if (holder || op.op === 'renew') demand(holder?.by === op.by, 'a claim');
        if (did && holder && op.op === 'renew') holder.until += op.lease ?? 300;
        if (did && holder && op.op === 'release') holders.delete(work!);
      }
      if (op.op === 'handoff' && did) offers.set(op.as, op);
      if (op.op === 'accept' || op.op === 'reject' || op.op === 'cancel') {
        const offer = offers.get(op.handoff);
        if (!offer) return;
        const holder = live(offer.work);
        const mine = op.op === 'cancel' ? offer.from : offer.to;
        demand(mine === op.by && (offer.until ?? Infinity) > now && (op.op !== 'accept' || (!done.has(offer.work) && (!holder || holder.by === offer.from))), 'a handoff');
        if (did) offers.delete(op.handoff);
        else if (mine === op.by && (offer.until ?? Infinity) <= now) offers.delete(op.handoff);
        if (did && op.op === 'accept') holders.set(offer.work, { claim: `${op.handoff}/claim`, by: op.by, until: now + 300 });
      }
      for (const work of works.filter((ref) => labels.has('work', ref))) {
        const claim = await store.getActiveWorkClaim(labels.id('work', work));
        const seen = claim && (Object.keys(ACTORS) as ActorName[]).find((key) => ACTORS[key].actor_id === claim.actor.actor_id && ACTORS[key].actor_kind === claim.actor.actor_kind)!;
        const holder = live(work);
        if (seen !== (holder?.by ?? null)) violated(`wrong holder after ${op.op}`, `${seen} instead of ${holder?.by ?? null}`);
        if (claim && claim.expires_at !== T0 + holder!.until) violated(`wrong lease after ${op.op}`, `${claim.expires_at - T0} instead of ${holder!.until}`);
      }
    });
  };
  holds('C-L2 R1 P-L3 XC11', 'an item has at most one holder, and a free one can always be claimed', COORDINATION,
    oneHolder, 2);

  // 8c81a6f 0.2: checking and then writing let every racer win. postgres/index.ts:1985: two promotions deadlocked.
  // Only an adapter with several connections can race, so this says nothing about the other two.
  type Crowd = { change: 'claim' | 'edit' | 'promotion'; callers: number };
  const oneWins = ({ change, callers }: Crowd): Promise<void> =>
    after(get(), [
      { op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }, { op: 'summary', as: 'm1', scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' },
      { op: 'candidate', as: 'n1', scope: 'A', summary: 'm1', text: 'a' }, { op: 'work', as: 'w1', scope: 'A', title: 'a' },
    ], async ({ store, labels }) => {
      const attempts: Record<Crowd['change'], (i: number) => MaybePromise<unknown>> = {
        claim: (i) => store.claimWorkItem({ ...SCOPES.A, work_item_id: labels.id('work', 'w1'), actor: { ...ACTORS.ann, actor_id: `caller ${i}` }, visibility_class: 'private' }),
        edit: (i) => store.updateWorkItem(labels.id('work', 'w1'), { title: `caller ${i}` }, { expectedVersion: 1 }),
        promotion: () => store.promoteKnowledgeCandidate(labels.id('candidate', 'n1'), { ...SCOPES.A, fact: 'a', fact_type: 'reference', source: 'promoted_from_working', confidence: 'medium' }),
      };
      const results = await Promise.allSettled(Array.from({ length: callers }, async (_, i) => attempts[change](i)));
      const untyped = results.find((result) => result.status === 'rejected' && errorClass(result.reason) === 'untyped');
      if (untyped) violated(`${change}: an untyped error`, String((untyped as PromiseRejectedResult).reason));
      const won = results.filter((result) => result.status === 'fulfilled' && result.value !== null).length;
      if (change === 'promotion') {
        const conflicts = results.filter((r) => r.status === 'rejected' && errorClass(r.reason) === 'ConflictError');
        expect(conflicts).toHaveLength(callers - 1);
        const facts = await store.getActiveKnowledgeMemory(SCOPES.A);
        expect(facts).toHaveLength(1);
        const row = await store.getKnowledgeCandidateById(labels.id('candidate', 'n1'));
        expect(row?.promoted_knowledge_id).toBe(facts[0].id);
      }
      if (won !== 1) violated(`${change}: ${won === 0 ? 'nobody' : 'more than one'} wins`, `${won} of ${callers}`);
    });
  const racing = enabled && name === 'postgres';
  law('C-L2 R1 P-L3 XC11', 'of several callers who race for one change, one wins', {
    runs, generate: (rng: Rng): Crowd => ({ change: rng.pick(['claim', 'edit', 'promotion'] as const), callers: 2 + rng.int(6) }), test: oneWins,
    examples: [{ change: 'promotion', callers: 4 }],
  }, enabled);
  // The same one statement at a time, in an order that is part of the case, so that a case always ends the same.
  law('C-L2 R1 P-L3 XC11', 'two calls at once end well, whatever the order of their statements', { runs: 6, ...overRaces, test: endsWell(() => postgres!) }, racing);
  // contracts/temporal.ts: an event_id is "the true causal order of writes", and cursors say `event_id > ?`.
  law('C-L2 R1 P-L3 XC11', 'who reads the events during two writes and goes on from there misses none', { runs: 6, ...overRaces, test: missesNoEvent(() => postgres!) }, racing);
  law('C-L2 R1 P-L3 XC11', 'the watermark ends at the newest event', { runs: 6, ...overRaces, test: watermarkIsNewest(() => postgres!) }, racing);

  // 19c11e9 2.2 made a promotion atomic, but not final.
  const promotesOnce = (history: History): Promise<void> => after(get(), history, async ({ store }) => {
    const events = (await store.listMemoryEvents(SCOPES.A, { limit: 500 })).events.filter(({ event_type }) => event_type === 'knowledge_candidate.promoted');
    if (new Set(events.map(({ entity_id }) => entity_id)).size < events.length) violated('one candidate gives two facts');
    const facts = await store.getActiveKnowledgeMemory(SCOPES.A);
    if (facts.length > events.length) violated('promotion left an unlinked fact');
  });
  holds('P-L15 E-L11 R15', 'one candidate can produce only one promoted fact', {
    max: 12, scopes: ['A'], weights: { turn: 1, summary: 1, candidate: 2, promote: 4 },
  }, promotesOnce, 1, [[
    { op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }, { op: 'summary', as: 'm1', scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' },
    { op: 'candidate', as: 'n1', scope: 'A', summary: 'm1', text: 'a' },
    { op: 'promote', as: 'f1', candidate: 'n1', scope: 'A', text: 'a' }, { op: 'promote', as: 'f2', candidate: 'n1', scope: 'A', text: 'a' },
  ]]);

  // 8c81a6f 0.7: the version was checked outside the UPDATE, so of two editors the first was overwritten.
  const versionsTell = async (history: History): Promise<void> => {
    const contents = new Map<string, Plain>();
    await after(get(), history, () => undefined, async ({ store, labels }) => {
      for (const [kind, ref] of history.flatMap(creations)) {
        if (kind !== 'work' || !labels.has(kind, ref)) continue;
        const { version, ...content } = (await store.getWorkItemById(labels.id(kind, ref)))!;
        const key = `${ref} ${version}`;
        if (contents.has(key) && difference(contents.get(key)!, plain(content))) violated('one version, two contents', `Version ${version} of ${ref}.`);
        contents.set(key, plain(content));
      }
    });
  };
  const EDITS: HistoryOptions = { max: 10, scopes: ['A'], weights: { work: 1, updateWork: 5, wait: 1 } };
  holds('C-L2 R1 P-L3', 'two different contents of a work item never share a version', { ...EDITS, weights: { ...EDITS.weights, setStatus: 3 } }, versionsTell, 1,
    [[{ op: 'work', as: 'w1', scope: 'A', title: 'a' }, { op: 'setStatus', work: 'w1', status: 'done' }]]);
  // And an edit that named the version of before the other's was not refused.
  law('C-L2 R1 P-L3', 'an edit that names a version that has passed is refused', {
    runs: 3, generate: (rng: Rng) => Array.from({ length: 1 + rng.int(4) }, () => rng.chance(0.5)),
    examples: [[false, true]],
    test: (late: boolean[]) => after(get(), [{ op: 'work', as: 'w1', scope: 'A', title: 'a' }], async ({ store, labels }) => {
      const id = labels.id('work', 'w1');
      for (const [i, old] of late.entries()) {
        const { version } = (await store.getWorkItemById(id))!;
        const passed = old && version > 1;
        const edit = async () => store.updateWorkItem(id, { title: `${i}` }, { expectedVersion: passed ? version - 1 : version });
        const refused = await edit().then(() => false, () => true);
        if (refused !== passed) violated(passed ? 'an edit of an old version is taken' : 'an edit of this version is refused');
      }
    }),
  }, enabled);

  // 612ad96: Postgres took the rules of a context and kept none of them.
  law('E-L8 P-L10 C-L8', 'a rule that is saved is read back', {
    runs: 4, ...overHistories({ max: 8, scopes: ['A', 'F'], weights: { contract: 3, invariant: 2 } }),
    examples: [[{ op: 'invariant', scope: 'A', id: 'base', text: 'a' }]],
    test: (history) => after(get(), history, () => undefined, async ({ store }, op, { error }) => {
      if (error !== null || (op.op !== 'contract' && op.op !== 'invariant')) return;
      // These two names have a meaning to the stores, and a law of their own.
      if (op.op === 'contract' && (op.name === '__proto__' || op.name === '__default__' || op.budget === null)) return;
      const saved = await store.getGovernanceState!(SCOPES[op.scope]);
      const there = op.op === 'invariant' ? saved?.invariants.some(({ id }) => id === op.id)
        : op.name === null ? saved?.defaultContract?.state === 'set' : Object.hasOwn(saved?.namedContracts ?? {}, op.name);
      if (!there) violated('a saved rule is gone', op.op);
    }),
  }, enabled);

  // 19c11e9 2.5: listing claims wrote their expiry, so two readers emitted two events. Handoffs did the same.
  const readsTwice = async (history: History): Promise<void> => {
    await after(get(), history, async (session, clock) => {
      // Past the end of most leases, which is when reads used to write.
      clock.set(clock.now + 301);
      const first = await session.dump(['alpha']);
      same('the second read differs', first, await session.dump(['alpha']));
    });
  };
  holds('C-L3 R3 P-L6', 'reading twice gives the same and writes nothing', { max: 14 }, readsTwice, 0.5);

  // contracts/storage.ts, "Result ordering (P3)": one canonical order for every list, with the id as the tie-break.
  const keepsOrder = async (history: History): Promise<void> => {
    let before: string[] = [];
    await after(get(), history, () => undefined, async ({ store, labels }, op) => {
      const order = (await store.getActiveKnowledgeMemory(SCOPES.A)).map(({ id }) => labels.ref('fact', id));
      if (op.op === 'updateFact' && order.join() !== before.join()) violated('an edit changes the order of a list', `${before.join()} became ${order.join()}`);
      before = order;
    });
  };
  const FACT_EDITS: HistoryOptions = { max: 12, scopes: ['A'], weights: { fact: 3, updateFact: 3 } };
  holds('E-L6 C-L7', 'editing a fact leaves the order of the facts as it was', FACT_EDITS, keepsOrder);

  const LAPSED: History = [{ op: 'work', as: 'w1', scope: 'A', title: 'a' }, { op: 'claim', as: 'c1', scope: 'A', work: 'w1', by: 'ann', visibility: 'private', lease: 0 }];
  // 758f836, memory-phase2-foundations.test.ts:301: a claim was active by id and expired in the list.
  const endedStaysEnded = async (history: History): Promise<void> => {
    const ended = new Map<string, Row>();
    await after(get(), history, () => undefined, async (session, op) => {
      const current = (await session.look()) as Record<string, Record<string, Plain[]>>;
      const facts = await Promise.all(history.flatMap(creations).filter(([kind, ref]) => kind === 'fact' && session.labels.has(kind, ref))
        .map(async ([, ref]) => session.row('fact', await session.store.getKnowledgeMemoryById(session.labels.id('fact', ref)))));
      const rows = [
        ...Object.values(current).flatMap(({ claims, handoffs }) => [...claims, ...handoffs] as Row[]).filter(({ status }) => status !== 'active' && status !== 'pending'),
        ...facts.filter((fact) => fact.retired_at !== null),
      ];
      for (const row of rows) {
        const seen = Object.fromEntries(['status', 'released_at', 'retired_at', 'release_reason'].filter((field) => field in row).map((field) => [field, row[field]]));
        const before = ended.get(String(row.id));
        if (before) same(`an ended record changed after ${op.op}`, before, seen);
        else ended.set(String(row.id), seen);
      }
    });
  };
  holds('C-L3 R3', 'a claim, handoff or fact that has ended stays as it ended', { max: 16, scopes: ['A'], weights: { work: 2, claim: 5, renew: 2, handoff: 3, accept: 2, reject: 1, cancel: 1, wait: 3, reapClaims: 1, reapHandoffs: 1, fact: 3, retire: 1, release: 3 } },
    endedStaysEnded, 1, [[...LAPSED, { op: 'release', claim: 'c1', by: 'ann' }], [...LAPSED, { op: 'wait', seconds: 1 }, { op: 'reapClaims', scope: 'A' }]]);

  // 19c11e9 2.2: changes without events. D1: a playbook revision replayed with the wrong count. 758f836: expired claims replayed as active.
  const replays = async (history: History): Promise<void> => {
    const points: Array<{ at: number; last: Map<ScopeName, string>; live: Row; op: string }> = [];
    await after(get(), history, async (session) => {
      for (const scope of session.scopes) {
        const events = await session.eventsAfter(scope);
        for (const { at, last, live, op } of points) {
          const until = last.get(scope);
          const state = normalizeReplayedTemporalState(foldTemporalState(events.filter(({ event_id }) => until !== undefined && compareTemporalIds(event_id, until) <= 0)), T0 + at);
          const rows = (kind: Kind, items: readonly unknown[]): Plain => sorted(items.map((item) => session.row(kind, item)));
          const replayed: Row = {
            turns: rows('turn', state.turns.filter((turn) => turn.archived_at == null)),
            summaries: rows('summary', state.workingMemory.filter((item) => item.expires_at == null || item.expires_at > T0 + at)),
            unextracted: rows('summary', state.workingMemory.filter((item) => item.extracted_at === null)),
            facts: rows('fact', state.knowledge.filter((fact) => fact.superseded_by_id == null && fact.retired_at == null)),
            work: rows('work', state.workItems.filter((item) => item.status !== 'done')),
            claims: rows('claim', state.workClaims),
            handoffs: rows('handoff', state.handoffs),
            playbooks: rows('playbook', state.playbooks.filter((item) => item.status === 'draft' || item.status === 'active')),
            links: rows('link', state.associations),
          };
          const seen = live[scope] as Record<string, Plain[]>;
          same(`replay differs after ${op}`, replayed, Object.fromEntries(Object.entries(seen).map(([key, items]) => [key, sorted(items)])), (path) => path.endsWith('source_event_id'));
        }
      }
    }, async (session, op, _outcome, clock) => {
      const last = new Map<ScopeName, string>();
      for (const scope of session.scopes) {
        const newest = (await session.eventsAfter(scope)).at(-1);
        if (newest) last.set(scope, newest.event_id);
      }
      points.push({ at: clock.now, last, live: await session.look(), op: op.op });
    });
  };
  // The id of an event is only known after its own payload is written.
  holds('E-L4 C-L7 R4 P-L5 XC14', 'the events up to any moment rebuild what was live at that moment', { max: 18, scopes: ['A', 'B'] },
    replays);

  // 19c11e9 2.3: the cursor was on event_id and the order on created_at, so pages skipped and repeated events.
  holds('E-L6 C-L7', 'pages of any size give every item once, in order', { max: 20, scopes: ['A', 'B'], weights: { turn: 4, fact: 4, retire: 1, doc: 3, wait: 1, updateFact: 2 } }, async (history) => {
    await after(get(), history, async ({ store }) => {
      const scope = SCOPES.A;
      const lists: Record<string, (limit: number, cursor?: never) => MaybePromise<{ items?: unknown[]; events?: unknown[]; nextCursor: unknown }>> = {
        turns: (limit, cursor) => store.getActiveTurnsPaginated(scope, { limit, cursor }),
        facts: (limit, cursor) => store.getActiveKnowledgeMemoryPaginated(scope, { limit, cursor }),
        documents: (limit, cursor) => store.listSourceDocuments(scope, { limit, cursor }),
        events: (limit, cursor) => store.listMemoryEvents(scope, { limit, cursor }),
        'events of all': (limit, cursor) => store.listMemoryEventsCrossScope(scope, 'tenant', { limit, cursor }),
      };
      for (const [what, page] of Object.entries(lists)) {
        const whole = await page(500);
        for (const limit of [1, 2, 3]) {
          const found: unknown[] = [];
          for (let cursor: unknown, turns = 0; ; turns += 1) {
            const next = await page(limit, cursor as never);
            found.push(...(next.items ?? next.events)!);
            if (next.nextCursor === null) break;
            if (turns > 100) violated(`${what} never end`);
            cursor = next.nextCursor;
          }
          same(`pages of ${what}`, plain(found), plain(whole.items ?? whole.events));
        }
      }
    });
  });

  // 612ad96 P4: filters applied after LIMIT. 8a838a6: active turns not filtered by session. Phase 2.4: model ignored.
  holds('E-L7 P-L1', 'a filter gives exactly the items it describes, and a limit the first of them', { max: 20, scopes: ['A', 'B'], dangling: 0 }, async (history) => {
    await after(get(), history, async ({ store }) => {
      const scope = SCOPES.A;
      const match = (what: string, given: readonly unknown[], all: readonly unknown[]): void => same(what, plain(sorted(given)), plain(sorted(all)));
      const everything = { limit: 100, activeOnly: false, includeProvisional: true, includeDisputed: true };
      const hits = async (options: object) => (await store.searchKnowledge(scope, 'alpha bravo', { ...everything, ...options })).map(({ item }) => item);
      const facts = await hits({});
      match('minimumTrustScore', await hits({ minimumTrustScore: 0.5 }), facts.filter((fact) => fact.trust_score >= 0.5));
      match('knowledgeClasses', await hits({ knowledgeClasses: ['project_fact'] }), facts.filter((fact) => fact.knowledge_class === 'project_fact'));
      match('knowledgeStates', await hits({ knowledgeStates: ['trusted'] }), facts.filter((fact) => fact.knowledge_state === 'trusted'));
      match('tags', await hits({ tags: ['red'] }), facts.filter((fact) => fact.tags.includes('red')));
      match('activeOnly', await hits({ activeOnly: true }), facts.filter((fact) => fact.retired_at === null && fact.superseded_by_id === null));
      same('limit', plain((await hits({ limit: 2, minimumTrustScore: 0.5 })).map(({ id }) => id)), plain((await hits({ minimumTrustScore: 0.5 })).slice(0, 2).map(({ id }) => id)));
      const claims = await store.listWorkClaims(scope, { includeExpired: true, includeReleased: true });
      const ended = { includeExpired: true, includeReleased: true };
      match('claims by actor', await store.listWorkClaims(scope, { ...ended, actor: ACTORS.ann }), claims.filter(({ actor }) => actor.actor_id === 'ann' && actor.actor_kind === ACTORS.ann.actor_kind));
      match('claims by visibility', await store.listWorkClaims(scope, { ...ended, visibilityClass: 'tenant' }), claims.filter((claim) => claim.visibility_class === 'tenant'));
      match('claims that are over', await store.listWorkClaims(scope), claims.filter(({ status }) => status === 'active'));
      const handoffs = await store.listHandoffs(scope);
      match('handoffs by status', await store.listHandoffs(scope, { statuses: ['pending'] }), handoffs.filter(({ status }) => status === 'pending'));
      const { events } = await store.listMemoryEvents(scope, { limit: 500 });
      const some = async (query: object) => (await store.listMemoryEvents(scope, { limit: 500, ...query })).events;
      match('events by kind', await some({ entityKind: 'knowledge_memory' }), events.filter((event) => event.entity_kind === 'knowledge_memory'));
      match('events by session', await some({ sessionId: 's1' }), events.filter((event) => event.session_id === 's1'));
      match('events by time', await some({ startAt: T0 + 1, endAt: T0 + 5 }), events.filter((event) => event.created_at >= T0 + 1 && event.created_at <= T0 + 5));
    });
  });
  const TWO_CLAIMS: History = ['w1', 'w2'].flatMap((work, i): Op[] => [{ op: 'work', as: work, scope: 'A', title: 'a' }, { op: 'claim', as: `c${i + 1}`, scope: 'A', work, by: 'ann', visibility: 'private' }]);
  const ENDED = { includeExpired: true, includeReleased: true };
  holds('E-L7 P-L1', 'WorkClaimQuery.limit is kept', COORDINATION, (history) =>
    after(get(), history, async ({ store }) => {
      const lists = [await store.listWorkClaims(SCOPES.A, { ...ENDED, limit: 1 }), await store.listWorkClaimsCrossScope(SCOPES.A, 'tenant', { ...ENDED, limit: 1 })];
      if (lists.some((list) => list.length > 1)) violated('more claims than asked for');
    }), 0.5, [TWO_CLAIMS]);
  const handoffLimit = (history: History): Promise<void> => after(get(), history, async ({ store }) => {
    const lists = [await store.listHandoffs(SCOPES.A, { limit: 1 }), await store.listHandoffsCrossScope(SCOPES.A, 'tenant', { limit: 1 })];
    if (lists.some((list) => list.length > 1)) violated('more handoffs than asked for');
  });
  const TWO_HANDOFFS: History = [{ op: 'work', as: 'w1', scope: 'A', title: 'a' }, ...['h1', 'h2'].map((as): Op => ({ op: 'handoff', as, scope: 'A', work: 'w1', from: 'ann', to: 'ann', text: 'a', visibility: 'private' }))];
  holds('E-L7 P-L1', 'HandoffQuery.limit is kept', COORDINATION, handoffLimit, 0.5, [TWO_HANDOFFS]);
  holds('E-L7 P-L1', 'MemoryEventQuery.visibilityClass is kept', { max: 5, weights: { fact: 1 } }, (history) =>
    after(get(), history, async ({ store }) => {
      const { events } = await store.listMemoryEvents(SCOPES.A, { visibilityClass: 'tenant' });
      if (events.some(({ payload }) => (payload.after as { visibility_class?: string }).visibility_class !== 'tenant')) violated('events of another visibility');
    }), 0.5, [[{ op: 'fact', as: 'f1', scope: 'A', text: 'a' }]]);

  // 8c81a6f 0.4 and 0.6: Postgres search and SQLite vector search returned retired facts. e912a53: archived playbooks stayed active.
  holds('C-L4 R6 P-L2', 'what is retired, superseded, archived or deleted is in no default read', { max: 20, scopes: ['A', 'B'], visibilities: ['tenant'] }, async (history) => {
    await after(get(), history, async ({ store }) => {
      const scope = SCOPES.A;
      const gone = (item: object): boolean => {
        const row = item as { retired_at?: number | null; superseded_by_id?: number | null; status?: string; archived_at?: number | null };
        return (row.retired_at ?? null) !== null || (row.superseded_by_id ?? null) !== null || (row.archived_at ?? null) !== null || row.status === 'archived' || row.status === 'deprecated';
      };
      const items = (hits: ReadonlyArray<{ item: object }>): object[] => hits.map(({ item }) => item);
      const reads: Record<string, readonly object[]> = {
        getActiveKnowledgeMemory: await store.getActiveKnowledgeMemory(scope),
        getActiveKnowledgeMemoryPaginated: (await store.getActiveKnowledgeMemoryPaginated(scope)).items,
        searchKnowledge: items(await store.searchKnowledge(scope, 'alpha bravo')),
        searchTurns: items(await store.searchTurns(scope, 'alpha bravo')),
        getActiveTurns: await store.getActiveTurns(scope),
        searchPlaybooks: items(await store.searchPlaybooks(scope, 'alpha')),
        getActivePlaybooks: await store.getActivePlaybooks(scope),
      };
      for (const level of LEVELS) {
        reads[`getActiveKnowledgeCrossScope ${level}`] = await store.getActiveKnowledgeCrossScope(scope, level);
        reads[`getKnowledgeSince ${level}`] = await store.getKnowledgeSince(scope, level, 0);
        reads[`searchKnowledgeCrossScope ${level}`] = items(await store.searchKnowledgeCrossScope(scope, level, 'alpha bravo'));
        reads[`getActivePlaybooksCrossScope ${level}`] = await store.getActivePlaybooksCrossScope(scope, level);
        reads[`searchPlaybooksCrossScope ${level}`] = items(await store.searchPlaybooksCrossScope(scope, level, 'alpha'));
      }
      for (const [read, found] of Object.entries(reads)) if (found.some(gone)) violated(`${read} returns what is gone`);
    });
  });

  // 612ad96 P5 and P6: Postgres dropped created_at, visibility_class and more on insert. 81b1814: model_call_made read back differently.
  // A lease becomes a time. For a source_ field of null, every adapter takes that of the scope itself.
  const NOT_KEPT = new Set(['lease_seconds']);
  // A revision takes that of its playbook.
  const SCOPE_FIELDS = ['tenant_id', 'system_id', 'workspace_id', 'collaboration_id', 'scope_id'];
  const BY_DEFAULT = new Set(['source_system_id', 'source_scope_id', 'source_collaboration_id']);
  const keeps = (ignore: Readonly<Record<string, readonly string[]>>) => async (history: History): Promise<void> => {
    const lost: Array<[string, Plain, Plain]> = [];
    const recording: Backend = {
      ...get(),
      async open() {
        const store = await get().open();
        return new Proxy(store, {
          get(target, key, receiver) {
            const held = Reflect.get(target, key, receiver) as unknown;
            if (typeof held !== 'function' || !/^(insert|create|claim|promote|update|upsert(SessionState|ContextMonitor|TemporalWatermark))/.test(String(key))) return held;
            return (...args: unknown[]) => {
              const result = (held as (...given: unknown[]) => unknown).apply(target, args);
              // The input comes first, or after the id of what it changes.
              const input = typeof args[0] === 'number' ? args[1] : args[0];
              const one = (from: Record<string, unknown>, row: Record<string, unknown> | null): void => {
                for (const [field, given] of Object.entries(from)) {
                  if (given === undefined || row === null || (ignore[String(key)] ?? []).includes(field) || NOT_KEPT.has(field) || (given === null && BY_DEFAULT.has(field))) continue;
                  // An event id may be given as a number and is always a string afterwards.
                  if (difference(plain(field.endsWith('event_id') && given !== null ? String(given) : given), plain(row[field]))) lost.push([`${String(key)}.${field}`, plain(given), plain(row[field])]);
                }
              };
              const compare = (made: unknown): unknown => {
                if (Array.isArray(input)) input.forEach((item, i) => one(item as Record<string, unknown>, (made as Array<Record<string, unknown>>)[i]));
                // Who claims an item again extends the claim held, and that one stays as it was.
                else if (typeof input === 'object' && !(key === 'claimWorkItem' && (made as { version: number }).version > 1)) one(input as Record<string, unknown>, made as Record<string, unknown> | null);
                return made;
              };
              return result instanceof Promise ? result.then(compare) : compare(result);
            };
          },
        }) as Store;
      },
    };
    await after(recording, history, () => undefined);
    if (lost.length > 0) violated(`${lost[0][0]} is not kept`, `${JSON.stringify(lost[0][1])} became ${JSON.stringify(lost[0][2])}`);
  };
  holds('C-L8 R8 P-L10 XC8', 'every field that is accepted reads back as it was given', {
    max: 20, text: genText, weights: {
      turn: 2, summary: 2, log: 2, fact: 6, candidate: 1, evidence: 1, work: 3, handoff: 1, playbook: 3, link: 2, state: 1, doc: 1,
      claim: 1, revise: 1, audit: 1, batch: 1, promote: 1, updateFact: 2, updateWork: 1, editPlaybook: 1, updateDoc: 1, monitor: 1, event: 1, watermark: 1,
    },
  }, keeps({ insertPlaybookRevision: SCOPE_FIELDS }));

  // Follows from C-L8: a row that a caller can change from outside does not read back as it was stored.
  const ownRows = async (history: History): Promise<void> => {
    await after(get(), history, async (session) => {
      const { store } = session;
      const lists: Record<string, () => MaybePromise<readonly object[]>> = {
        getActiveTurns: () => store.getActiveTurns(SCOPES.A), getActiveKnowledgeMemory: () => store.getActiveKnowledgeMemory(SCOPES.A), getActiveWorkItems: () => store.getActiveWorkItems(SCOPES.A),
        getActivePlaybooks: () => store.getActivePlaybooks(SCOPES.A), listWorkClaims: () => store.listWorkClaims(SCOPES.A), listHandoffs: () => store.listHandoffs(SCOPES.A),
        getActiveWorkingMemory: () => store.getActiveWorkingMemory(SCOPES.A), listAssociations: () => store.listAssociations(SCOPES.A),
        listMemoryEvents: async () => (await store.listMemoryEvents(SCOPES.A, { limit: 500 })).events,
        searchKnowledge: async () => (await store.searchKnowledge(SCOPES.A, 'alpha')).map(({ item }) => item),
      };
      for (const read of Object.keys(lists)) {
        const before = plain(await lists[read]());
        // Unlike an assignment, this does not throw on a frozen row.
        for (const row of await lists[read]()) for (const [field, value] of Object.entries({ created_at: 1, tags: ['changed'] })) Reflect.set(row, field, value);
        if (difference(before, plain(await lists[read]()))) violated(`changing what ${read} returned changes the store`);
      }
    });
  };
  holds('C-L8 P-L10', 'changing a returned row does not change the store', { max: 16, scopes: ['A'] }, ownRows, 0.5);

  // 612ad96 P1 and P2: FTS operators threw, ranks were 1 or an array index. F2-class: an empty query crashed to_tsquery.
  law('E-L13 C-L10 R9 P-L9', 'search takes any text and ranks within (0, 1], best first', {
    runs: runs * 2,
    generate: (rng: Rng) => ({ history: genHistory(rng, { max: 6, scopes: ['A'], text: genText, weights: { turn: 2, fact: 3, playbook: 2 } }), query: rng.chance(0.1) ? rng.pick(['', ' ', '\0', '\ud800']) : genText(rng) }),
    test: ({ history, query }) => after(get(), history, async ({ store }) => {
      for (const [what, hits] of Object.entries({
        searchTurns: await store.searchTurns(SCOPES.A, query), searchKnowledge: await store.searchKnowledge(SCOPES.A, query), searchPlaybooks: await store.searchPlaybooks(SCOPES.A, query),
        searchKnowledgeCrossScope: await store.searchKnowledgeCrossScope(SCOPES.A, 'tenant', query),
      })) {
        const ranks = hits.map(({ rank }) => rank);
        if (!ranks.every((rank, i) => rank > 0 && rank <= 1 && (i === 0 || rank <= ranks[i - 1]))) violated(`${what} gives unsound ranks`, JSON.stringify(ranks));
      }
    }),
  }, enabled);

  // Q-C27: Infinity gave everything in memory and a driver error on Postgres; -1 gave everything on SQLite and dropped the last row in memory.
  law('E-L14 XC9 R9', 'a limit is a positive whole number or refused, everywhere with the same words', {
    runs, generate: (rng: Rng) => rng.pick([0, -1, -rng.int(100), rng.int(100) + 0.5, NaN, -Infinity]), examples: [Infinity, 2.5, -1],
    test: (limit) => withClock(() => withSession(get(), ['A'], async ({ store }) => {
      const lists: Record<string, () => MaybePromise<unknown>> = {
        searchTurns: () => store.searchTurns(SCOPES.A, 'alpha', { limit }), searchKnowledge: () => store.searchKnowledge(SCOPES.A, 'alpha', { limit }),
        searchKnowledgeCrossScope: () => store.searchKnowledgeCrossScope(SCOPES.A, 'tenant', 'alpha', { limit }),
        getActiveTurnsPaginated: () => store.getActiveTurnsPaginated(SCOPES.A, { limit }), getActiveKnowledgeMemoryPaginated: () => store.getActiveKnowledgeMemoryPaginated(SCOPES.A, { limit }),
      };
      for (const [list, read] of Object.entries(lists)) {
        const said = await (async () => read())().then(() => 'nothing', (error: Error) => `${error.name}: ${error.message}`);
        if (said !== `ValidationError: Memory validation: 'limit' must be a positive whole number, got '${limit}'`) violated(`${list} takes a limit that is none`, `${limit}: ${said}`);
      }
    })),
  }, enabled);

  // F5: a float created_at gave 22P02 on Postgres. b18f27f: an unbounded range bound -Infinity. XC9: what is not understood is refused.
  type Odd = { insert: keyof typeof INPUTS; field: string; value: string | number };
  const checkValue = async ({ insert, field, value }: Odd, wholeSeconds: boolean): Promise<void> =>
    withClock(() => withSession(get(), ['A'], async ({ store }) => {
      const input = { ...SCOPES.A, ...INPUTS[insert], [field]: value };
      let row: Record<string, unknown>;
      try {
        row = await (store[insert] as unknown as (given: object) => MaybePromise<Record<string, unknown>>)(input);
      } catch (error) {
        if (wholeSeconds) throw error;
        const { events } = await store.listMemoryEvents(SCOPES.A);
        if (events.length > 0) violated('a refused insert left an event');
        if (errorClass(error) === 'untyped') violated(`${typeof value === 'number' ? 'a number' : 'a text'} gives an untyped error`, `${insert}.${field}: ${(error as Error).message}`);
        return;
      }
      if (typeof value === 'number' && !Number.isFinite(value)) violated('a number that is not finite is stored', `${insert}.${field} = ${value} became ${String(row[field])}`);
      if (wholeSeconds) {
        const seconds = Math.floor(value as number);
        same('creation date', seconds, plain(row.created_at));
        if (insert === 'insertKnowledgeMemory') {
          const stored = await store.getKnowledgeMemoryById(row.id as number);
          same('stored timestamp', seconds, plain(stored?.created_at));
          same('initial access', seconds, plain(stored?.last_accessed_at));
        }
        return;
      }
      same(`${typeof value === 'number' ? 'a number' : 'a text'} changes`, plain(value), plain(row[field]));
    }));
  const refuses = (given: Odd) => checkValue(given, false);
  const byContract = (given: Odd) => checkValue(given, name === 'postgres' &&
    given.field === 'created_at' &&
    Number.isFinite(given.value) && !Number.isInteger(given.value));
  const ODD_NUMBERS = [0, -1, 1.5, NaN, Infinity, 2 ** 31, 2 ** 53];
  const ODD_TEXTS = [' ', '', '\0', 'a\0b', '\u{1F600}', '__proto__', '\ufeff'];
  const genOdd = (rng: Rng): Odd => {
    const insert = rng.pick(Object.keys(INPUTS) as Array<keyof typeof INPUTS>);
    const [field, value] = rng.pick(Object.entries(INPUTS[insert]));
    return { insert, field, value: rng.pick<string | number>(typeof value === 'number' ? ODD_NUMBERS : ODD_TEXTS) };
  };
  law('E-L14 XC9 R9 P-L9', 'an odd value is stored as it is or refused with a typed error', {
    runs: runs * 2, generate: genOdd, shrink: () => [], test: byContract,
    examples: [NaN, Infinity, -Infinity].map((value) => ({ insert: 'insertTurn' as const, field: 'token_estimate', value })),
  }, enabled);
  const exactNumber = (claim: string, example: Odd): void =>
    law('E-L14 XC9 R9 P-L9', claim, {
      generate: genOdd, shrink: () => [], test: byContract, runs: 1, examples: [example],
    }, enabled);
  exactNumber('rejects NaN as a turn date', { insert: 'insertTurn', field: 'created_at', value: NaN });
  exactNumber('rejects an infinite turn date', { insert: 'insertTurn', field: 'created_at', value: Infinity });
  const fraction: Odd = { insert: 'insertKnowledgeMemory', field: 'created_at', value: 1.5 };
  law('E-L14 XC9 R9 P-L9', 'records fractional fact dates at the precision of the store', {
    generate: (rng) => ({ ...fraction, value: rng.int(200_000) + 0.125 }),
    shrink: () => [], test: byContract, runs: 12, examples: [fraction],
  }, enabled);
  // The documented behavior still loses precision. Keep the original counterexample to exact storage.
  if (name === 'postgres') broken('E-L14 XC9 R9 P-L9', 'a time with a fraction is cut to a whole second.', 'a number changes: ', fraction, {
    generate: () => fraction, shrink: () => [], test: refuses, runs: 1,
  }, enabled);
  exactNumber('preserves or refuses large priorities', { insert: 'insertTurn', field: 'priority', value: 2 ** 31 });

  // e912a53, 612ad96, a0d39c2: traversal, search, events and replay showed private things of other scopes. 8a838a6: scope fields swapped.
  holds('E-L1 C-L5 R5 P-L7 XC13', 'private things of other scopes change nothing that a scope shows', { max: 24, scopes: ['A', 'A', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'], visibilities: ['private'] }, async (history) => {
    // An event is as private as the thing its payload shows, and a caller may say what it likes there.
    const hushed = (op: Op): Op => (op.op === 'event' ? { ...op, with: { ...op.with, payload: {} } } : op.op === 'atomic' || op.op === 'caught' ? { ...op, ops: op.ops.map(hushed) } : op);
    const { all, own } = separate(history.map(hushed));
    if (!scopesOf(own).includes('A') || !scopesOf(all).includes('A')) return;
    const seen = async (part: History): Promise<Row> => {
      const dump = await after(get(), part, (session) => session.dump(['alpha']));
      // The head of the log is that of the whole tenant.
      return Object.fromEntries(Object.entries(dump).filter(([key]) => key.startsWith('A ') && key !== 'A head'));
    };
    same('others show', await seen(all), await seen(own));
  });

  // 612ad96: nothing could be shared once the gates worked. af87e63, a0d39c2: widening used the wrong column and differed by adapter.
  holds('E-L1 C-L5 R5', 'a fact shows at a level exactly when its scope and visibility allow it', { max: 14, scopes: Object.keys(SCOPES) as ScopeName[], weights: { fact: 1 } }, async (history) => {
    const facts = history as FactOp[];
    await after(get(), history, async (session) => {
      for (const reader of session.scopes) {
        for (const level of LEVELS) {
          const found = (await session.store.getActiveKnowledgeCrossScope(SCOPES[reader], level)).map(({ id }) => session.labels.ref('fact', id));
          const allowed = facts.filter((fact) => fact.retired === undefined && mayRead(SCOPES[fact.scope], fact.visibility ?? 'private', SCOPES[reader], level)).map(({ as }) => as);
          same(`facts at ${level}`, sorted(found), sorted(allowed));
        }
      }
    });
  });
  type Pair = { tenants: [string, string] };
  const tenantsApart = ({ tenants }: Pair): Promise<void> => withClock(() => withSession(get(), ['A'], async ({ store }) => {
    const [one, two] = tenants.map((tenant_id) => ({ ...SCOPES.A, tenant_id }));
    await store.insertKnowledgeMemory({ ...one, fact: 'secret', fact_type: 'reference', source: 'manual', confidence: 'high' });
    if (tenants[0].trim() !== tenants[1].trim() && (await store.getActiveKnowledgeMemory(two)).length > 0) violated('a tenant reads what another one wrote');
  }));
  const names = (rng: Rng): Pair => ({ tenants: [genText(rng, 2), genText(rng, 2)].map((text) => text.trim() || 'x') as [string, string] });
  law('E-L1 C-L5 R5 P-L7 XC13', 'tenants with different names never share anything', { runs, generate: names, test: (pair) => (pair.tenants.some((tenant) => !tenant.trim()) ? undefined : tenantsApart(pair)) }, enabled);
  type BadScope = { field: keyof MemoryScope; tenants: [string, string] };
  law<BadScope>('E-L1 C-L5 R5 P-L7 XC13', 'malformed scope names are rejected before encoding', {
    runs: 12, examples: [{ field: 'tenant_id', tenants: ['\ud800', '\ud801'] }],
    generate: (rng) => ({
      field: rng.pick(['tenant_id', 'workspace_id', 'scope_id', 'collaboration_id', 'system_id'] as const),
      tenants: ['\ud800', '\udc00'].map((bad) => genText(rng, 1) + bad) as [string, string],
    }),
    test: ({ field, tenants }) => withSession(get(), ['A'], async ({ store }) => {
      const insert = async (value: string) => store.insertKnowledgeMemory({
        ...SCOPES.A, [field]: value, fact: 'secret', fact_type: 'reference', source: 'manual', confidence: 'high',
      });
      await expect(insert(tenants[0])).rejects.toBeInstanceOf(ValidationError);
      const valid = tenants[1].slice(0, -1) + '\ufffd';
      await insert(valid);
      const read = async (value: string) => store.getActiveKnowledgeMemory({ ...SCOPES.A, [field]: value });
      // An in-memory tenant lookup must stay empty. SQL must refuse the key before encoding it.
      if (name === 'memory' && field === 'tenant_id') expect(await read(tenants[1])).toEqual([]);
      else await expect(read(tenants[1])).rejects.toBeInstanceOf(ValidationError);
      expect(await read(valid)).toHaveLength(1);
      expect(await read(valid + '😀')).toHaveLength(0);
    }),
  }, enabled);

  // 784d9f0, 8a838a6: a field missing from a key, or two fields swapped, made two scopes one.
  law('E-L1 P-L11 R13', 'two spelled scopes share a fact exactly when they mean the same scope', {
    runs: runs * 2, generate: (rng: Rng) => [genScope(rng), genScope(rng)] as const,
    test: ([one, two]) => withClock(() => withSession(get(), ['A'], async ({ store }) => {
      const meaning = (scope: MemoryScope): string => JSON.stringify([scope.tenant_id, scope.system_id, scope.workspace_id?.trim() || 'default', scope.collaboration_id?.trim() || '', scope.scope_id]);
      await store.insertKnowledgeMemory({ ...one, fact: 'alpha', fact_type: 'reference', source: 'manual', confidence: 'high' });
      for (const found of [await store.getActiveKnowledgeMemory(two), await store.searchKnowledge(two, 'alpha'), await store.getActiveKnowledgeCrossScope(two, 'scope')]) {
        if ((found.length === 1) !== (meaning(one) === meaning(two))) violated(found.length === 1 ? 'two scopes share a fact' : 'one scope does not find its own fact');
      }
    })),
  }, enabled);

  // 9b5982e, 21c8737, 2b1b720: '' and 'default' and a missing field were different scopes on some paths.
  holds('P-L11 R13', 'a scope spelled with or without its defaults is the same scope', { max: 14, scopes: ['H'] }, async (history) => {
    const short = await after(get(), history, (session) => session.dump(['alpha']));
    const spelled = { ...SCOPES.H, workspace_id: ' default ', collaboration_id: ' ' } as MemoryScope;
    const explicit: Backend = {
      ...get(),
      open: async () => new Proxy(await get().open(), {
        get(target, key, receiver) {
          const held = Reflect.get(target, key, receiver) as unknown;
          if (typeof held !== 'function') return held;
          const swap = (value: unknown): unknown => (isScopeH(value) ? { ...(value as object), ...(('workspace_id' in (value as object)) ? {} : spelled) } : value);
          return (...args: unknown[]) => (held as (...given: unknown[]) => unknown).apply(target, args.map((arg) => (Array.isArray(arg) ? arg.map(swap) : swap(arg))));
        },
      }) as Store,
    };
    same('the spelling of a scope shows', short, await after(explicit, history, (session) => session.dump(['alpha'])));
  }, 0.5, [auditOfSummary('H')]);

  // 1328a7d: a migration failed when applied again. 19c11e9 2.5: a lapse gave two events.
  holds('P-L15 C-L3', 'cleaning up a second time does nothing', COORDINATION, async (history) => {
    await after(get(), history, async ({ store }, clock) => {
      const now = T0 + clock.now;
      const clean = async (): Promise<number> => (await store.expireStaleClaims(SCOPES.A, now)).length + (await store.expireStaleHandoffs(SCOPES.A, now)).length;
      await clean();
      const events = async (): Promise<number> => (await store.listMemoryEvents(SCOPES.A, { limit: 500 })).events.length;
      const before = await events();
      if ((await clean()) > 0 || (await events()) !== before) violated('a second clean-up did something');
    });
  });
});

// ── SQLite files ────────────────────────────────────────────────────────────

describe('a SQLite file', () => {
  const reopened = async (history: History): Promise<void> => {
    const directory = mkdtempSync(join(tmpdir(), 'property-'));
    const path = join(directory, 'memory.db');
    try {
      await after({ name: 'sqlite', sync: true, open: () => createSQLiteAdapter(path) }, history, async (session) => {
        const before = await session.dump(['alpha']);
        session.store.close();
        for (const time of ['once', 'twice']) {
          const again = new Session(SQLITE, createSQLiteAdapter(path), session.scopes, session.labels);
          try {
            same(`opening it ${time} changes`, before, await again.dump(['alpha']));
          } finally {
            again.store.close();
          }
        }
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  // 8c81a6f 0.3, 19c11e9, 612ad96: versions stamped too early, columns only one adapter made, backfills that ran again.
  law('E-L10 R11 P-L15 E-L8', 'opening it again changes nothing, rules and settings included', {
    // Few and short, because every write to a file waits for the disk.
    runs: 3, ...overHistories({ max: 14 }), test: reopened,
    examples: [[{ op: 'fact', as: 'f1', scope: 'A', text: 'a' }, { op: 'link', as: 'k1', scope: 'A', from: ['knowledge', 'f1'], to: ['knowledge', 'f1'], type: 'related_to', confidence: 0.5 }]],
  });
});

// ── The manager ─────────────────────────────────────────────────────────────

const managerOn = (store: Store, options: Partial<MemoryManagerConfig> = {}): MemoryManager =>
  createMemoryManager({
    adapter: store as StorageAdapter, scope: SCOPES.A, sessionId: 's1', summarizer: createExtractiveSummarizer(), extractor: createRegexExtractor(),
    autoCompact: false, autoExtract: false, closeAdapter: false, ...options,
  });

/** The rules of a manager. Nothing gives invariants an order, so they are compared as a set. */
const rulesOf = async (manager: MemoryManager): Promise<Row> => {
  const rules = plain(await manager.getContextGovernance()) as { invariants: Row[] };
  const invariants = [...rules.invariants].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
  return { ...rules, invariants };
};

const WITH_VECTORS = {
  memory: createInMemoryAdapterWithEmbeddings,
  sqlite: () => createSQLiteAdapterWithEmbeddings(':memory:'),
};

describe.each([{ name: 'memory', backend: MEMORY }, { name: 'sqlite', backend: SQLITE }] as const)('manager on $name', ({ name, backend }) => {
  const texts = (rng: Rng): string[] => Array.from({ length: 1 + rng.int(12) }, () => genText(rng, 12));

  // 612ad96 P3.7: wrapped adapters had no rollback. sync-to-async.ts still runs async bodies without one.
  type Exchange = { user: string; assistant: string };
  const wholeExchange = ({ user, assistant }: Exchange): Promise<void> => after(backend, [], async ({ store }) => {
    const failed = await managerOn(store).processExchange(user, assistant).then(() => false, () => true);
    const turns = (await store.getActiveTurns(SCOPES.A)).length;
    if (turns !== (failed ? 0 : 2)) violated('part of an exchange stays', `${turns} turns after ${failed ? 'an error' : 'success'}`);
  });
  law('E-L3 C-L1 R2 P-L4 XC10', 'processExchange stores both turns or neither', {
    runs: 6, examples: [{ user: 'a', assistant: '' }], generate: (rng) => ({ user: genWords(rng), assistant: rng.pick(['', genWords(rng)]) }), test: wholeExchange,
  });

  // 19c11e9 2.5 removed writes from claim and handoff reads; knowledge reads still write.
  const pureReads = (read: (manager: MemoryManager) => Promise<unknown>) => (facts: string[]): Promise<void> => after(backend, [], async ({ store }) => {
    const manager = managerOn(store);
    for (const fact of facts) if (fact.trim()) await manager.learnFact(fact, 'reference');
    const state = async (): Promise<Plain> => plain([await store.getActiveKnowledgeMemory(SCOPES.A), (await store.listMemoryEvents(SCOPES.A, { limit: 500 })).events]);
    const before = await state();
    await read(manager);
    if (difference(before, await state())) violated('reading writes');
  });
  law('R3 P-L6', 'making a context, searching, recalling and looking back write nothing', {
    runs: 5, generate: texts,
    test: pureReads(async (manager) => { await manager.search('alpha'); await manager.getContext('alpha'); await manager.recall({ start_at: 0, end_at: T0 }); await manager.getProfile(); await manager.getStateAt(T0); await manager.listKnowledge(); }),
  });

  // context.ts:1217 (playbooks pushed the context over budget), P4.4: no budget by default.
  type Budgeted = { facts: string[]; turns: string[]; budget: number };
  law('E-L12 C-L12 XC12', 'context stays within its token budget, or says what it could not leave out', {
    runs: name === 'memory' ? 20 : 5, generate: (rng: Rng): Budgeted => ({ facts: texts(rng), turns: texts(rng), budget: 1 + rng.int(300) }),
    test: ({ facts, turns, budget }) => after(backend, [], async ({ store }) => {
      const manager = managerOn(store);
      for (const fact of facts) if (fact.trim()) await manager.learnFact(fact, 'reference');
      for (const turn of turns) if (turn.trim()) await manager.processTurn('user', turn);
      const context = await manager.getContext('alpha', { contract: { tokenBudget: budget } });
      if (context.tokenEstimate > budget && !context.degradedContext?.isDegraded) violated('over budget without a word', `${context.tokenEstimate} tokens for a budget of ${budget}`);
    }),
  });

  // e5be709: saved rules replaced the configured ones. 2b1b720: two spellings of a scope kept separate caches.
  law('E-L8 P-L11 R13', 'saved rules reach every manager and leave configured ones in place', {
    runs: 6, ...overHistories({ max: 10, scopes: ['A'], weights: { contract: 4, dropContract: 2, invariant: 2, dropInvariant: 1 } }),
    test: (history) => after(backend, [], async ({ store }) => {
      const config: Partial<MemoryManagerConfig> = { contextContracts: { base: { tokenBudget: 7 } }, invariants: [{ id: 'base', title: 'a', instruction: 'a' }] };
      const [one, two] = [managerOn(store, config), managerOn(store, { ...config, scope: { ...SCOPES.A, workspace_id: ' w1 ' } })];
      for (const op of history) {
        // These names have a law of their own among the storage breaks.
        if ('name' in op && op.name === '__proto__') continue;
        if (op.op === 'contract') await (op.name === null ? one.setDefaultContextContract(op.budget === null ? null : { tokenBudget: op.budget }) : one.putContextContract(op.name, op.budget === null ? {} : { tokenBudget: op.budget }));
        if (op.op === 'dropContract') await one.deleteContextContract(op.name);
        if (op.op === 'invariant') await one.putContextInvariant({ id: op.id, title: op.text, instruction: op.text });
        if (op.op === 'dropInvariant') await one.deleteContextInvariant(op.id);
      }
      const rules = await rulesOf(one);
      // SQLite gives back null for what was left out, which is among the breaks in differential.ts.
      same('another manager sees other rules', rules, await rulesOf(two), (path) => /invariants\.(severity|scopeLevel)$/.test(path));
      const { contracts, invariants } = rules as { contracts: Row; invariants: Row[] };
      if (!Object.hasOwn(contracts, 'base') || !invariants.some(({ id }) => id === 'base')) violated('a configured rule is gone');
    }),
  });

  // e5be709: a cleared default and deleted rules came back from the configuration.
  law('E-L8 P-L11 R10', 'what a manager cleared or deleted stays so for the next one', {
    runs: 8, generate: (rng: Rng) => Array.from({ length: 1 + rng.int(5) }, () => rng.int(6)),
    test: (steps) => after(backend, [], async ({ store }) => {
      const base = { id: 'base', title: 'a', instruction: 'a' };
      const config = { contextContract: { tokenBudget: 9 }, contextContracts: { base: { tokenBudget: 7 } }, invariants: [base] };
      const one = managerOn(store, config);
      const changes = [
        () => one.setDefaultContextContract(null),
        () => one.setDefaultContextContract({ tokenBudget: 5 }),
        () => one.deleteContextContract('base'),
        () => one.putContextContract('base', { tokenBudget: 5 }),
        () => one.deleteContextInvariant('base'),
        () => one.putContextInvariant({ ...base, title: 'b' }),
      ];
      for (const step of steps) await changes[step]!();
      same('a restart shows other rules', await rulesOf(one), await rulesOf(managerOn(store, config)), (path) => /invariants\.(severity|scopeLevel)$/.test(path));
    }),
  });

  // 2c41f3e: the semantic path of a search ignored its options.
  type Filtered = { facts: Array<{ state: 'trusted' | 'provisional' | 'candidate'; trust: number; tagged: boolean }>; state: boolean; trust: number; tag: boolean };
  law('E-L7 P-L1', 'a search by meaning gives exactly the facts that pass its filters', {
    runs: 6,
    generate: (rng: Rng): Filtered => ({
      facts: Array.from({ length: 1 + rng.int(6) }, () => ({ state: rng.pick(['trusted', 'provisional', 'candidate'] as const), trust: rng.pick([0.2, 0.8]), tagged: rng.chance(0.5) })),
      state: rng.chance(0.5), trust: rng.pick([0, 0.5]), tag: rng.chance(0.5),
    }),
    test: async ({ facts, state, trust, tag }) => {
      const store = WITH_VECTORS[name]();
      const embed = () => new Float32Array(4).fill(1);
      const wanted: number[] = [];
      try {
        for (const [i, item] of facts.entries()) {
          const { id } = store.insertKnowledgeMemory({ ...SCOPES.A, fact: `beta ${i}`, fact_type: 'reference', source: 'manual', confidence: 'high', knowledge_state: item.state, trust_score: item.trust, tags: item.tagged ? ['x'] : [] });
          await store.embeddings.storeEmbedding(id, embed());
          if ((!state || item.state === 'trusted') && item.trust >= trust && (!tag || item.tagged)) wanted.push(id);
        }
        const manager = managerOn(store, { embeddingAdapter: store.embeddings, embeddingGenerator: async (texts) => texts.map(embed) });
        // No word of the query is in any fact, so only the vectors find them.
        const found = await manager.search('gamma', {
          limit: 20, includeProvisional: true, minimumTrustScore: trust,
          ...(state && { knowledgeStates: ['trusted'] }), ...(tag && { tags: ['x'] }),
        });
        same('facts found by meaning', plain(found.knowledge.map(({ item }) => item.id).sort((a, b) => a - b)), plain(wanted));
      } finally {
        store.close();
      }
    },
  });

  // 1eb4df6, 9fa8b71: snapshots took in later writes. manager.ts:1476: the live index leaked into the past.
  const pastIsFixed = (history: History): Promise<void> => {
    const at = history.findIndex(({ op }) => op === 'wait');
    return after(backend, [], async (session, clock) => {
      const manager = managerOn(session.store);
      const state = async (when: number): Promise<Plain> => {
        const { knowledge, workItems, turns, playbooks, workClaims } = await manager.getStateAt(T0 + when);
        return plain({ knowledge, workItems, turns, playbooks, workClaims });
      };
      for (const op of history.slice(0, at < 0 ? undefined : at)) await session.apply(op);
      const then = clock.now;
      clock.set(then + 1);
      const before = await state(then);
      for (const op of at < 0 ? [] : history.slice(at)) {
        if (op.op === 'wait') clock.set(clock.now + op.seconds);
        await session.apply(op);
      }
      same('the past changed', before, await state(then));
    });
  };
  const DATED = { fact: 5, turn: 2, work: 2, playbook: 1, retire: 2, supersede: 1, claim: 2, wait: 3 };
  law('E-L5 XC14 P-L5', 'the state at a past moment does not depend on what was recorded later, whatever date that has', { runs: name === 'memory' ? 60 : 20, ...overHistories({ max: 16, scopes: ['A'], weights: DATED }), test: pastIsFixed });

  // F3 and F4 of the audit: what was retired came back when the summary it came from was read again.
  const staysRetired = ({ claims }: { claims: string[] }): Promise<void> => after(backend, [], async ({ store }) => {
    const text = claims.map((claim) => `The database is ${claim}.`).join(' ');
    const turn = await store.insertTurn({ ...SCOPES.A, session_id: 's1', actor: 'user', role: 'user', content: text });
    const summary = await store.insertWorkingMemory({
      ...SCOPES.A, session_id: 's1', summary: text, key_entities: [], topic_tags: [], turn_id_start: turn.id, turn_id_end: turn.id, turn_count: 1, compaction_trigger: 'manual',
    });
    const read = () => extractKnowledge(wrapSyncAdapter(store as StorageAdapter), summary.id, SCOPES.A, createRegexExtractor());
    const learned = await read();
    if (learned.length === 0) violated('nothing was learned');
    for (const { id } of learned) await store.retireKnowledgeMemory(id);
    if ((await read()).length > 0) violated('a retired fact is learned again');
  });
  law('C-L4 R6 P-L2 XC1', 'reading the same summary again does not restore retired facts', {
    runs: 5, generate: (rng) => ({ claims: [rng.pick(['MySQL', 'Oracle'])] }), test: staysRetired,
  });

  // F8 of the audit, episodic.test.ts:372: repeating a claim made it look better supported.
  const repeating = ({ times }: { times: number }): Promise<void> => after(backend, [], async ({ store }) => {
    const text = 'The database is MySQL.';
    const support = async (count: number, session: string): Promise<number> => {
      const turns = await store.insertTurns(Array.from({ length: count }, () => ({ ...SCOPES.A, session_id: session, actor: 'user', role: 'user' as const, content: text })));
      const summary = await store.insertWorkingMemory({
        ...SCOPES.A, session_id: session, summary: text, key_entities: [], topic_tags: [], turn_id_start: turns[0].id, turn_id_end: turns.at(-1)!.id, turn_count: count, compaction_trigger: 'manual',
      });
      const facts = await extractKnowledge(wrapSyncAdapter(store as StorageAdapter), summary.id, SCOPES.A, createRegexExtractor());
      const most = Math.max(0, ...facts.map(({ evidence_count }) => evidence_count));
      // Put away and not taken back, or nothing would be learned the second time.
      for (const { id } of facts) await store.retireKnowledgeMemory(id, undefined, { reason: 'maintenance' });
      return most;
    };
    const [once, often] = [await support(1, 's1'), await support(times, 's2')];
    if (once === 0 || often === 0) violated('nothing was learned');
    if (often > once) violated('repeating a sentence adds evidence', `${often} instead of ${once}`);
  });
  law('E-L11 C-L11 R15 XC2 XC4', 'the same sentence said twice by one person counts as one piece of evidence', {
    runs: 5, generate: (rng) => ({ times: 2 + rng.int(4) }), test: repeating,
  });

  // 89a15d7 and OPERATIONS alerts: retirement without a trace.
  const reported = (history: History): Promise<void> => after(backend, history, async ({ store }) => {
    const active = async (): Promise<number[]> => (await store.getActiveKnowledgeMemory(SCOPES.A)).map(({ id }) => id);
    // What the host inserted is filed first, as by any other call: a fact that it had taken back is
    // hidden by that decision, and not by maintenance.
    await store.runBeliefProgram!(() => settle(SCOPES.A), SCOPES.A);
    const before = await active();
    const { retiredKnowledgeIds } = await managerOn(store).runMaintenance({ maxActiveKnowledgeItems: 3 });
    const kept = await active();
    same('maintenance took more or less than it says', plain(before.filter((id) => !kept.includes(id)).sort()), plain([...new Set(retiredKnowledgeIds)].sort()));
    if (new Set(retiredKnowledgeIds).size < retiredKnowledgeIds.length) violated('a fact is retired twice', retiredKnowledgeIds.join(', '));
  });
  const AGEING: HistoryOptions = { max: 20, scopes: ['A'], weights: { fact: 8, retire: 1, supersede: 1, touch: 1, wait: 2 } };
  law('P-L14 P-L15', 'maintenance reports every fact it takes away, and each once', {
    runs: name === 'memory' ? 10 : 4, ...overHistories(AGEING), examples: [TWICE], test: reported,
  });

  // 942e3bf and 8a838a6: closing one user of a shared adapter closed it for the others.
  law('E-L9', 'closing one manager leaves an adapter it does not own open', {
    runs: 3, generate: (rng: Rng) => 1 + rng.int(4),
    test: (count) => after(backend, [], async ({ store }) => {
      const managers = Array.from({ length: count + 1 }, () => managerOn(store));
      for (const manager of managers.slice(0, count)) await manager.close();
      await managers[count].learnFact('a', 'reference');
      if ((await store.getActiveKnowledgeMemory(SCOPES.A)).length !== 1) violated('a shared adapter stopped working');
    }),
  });

  // e912a53, core-cross-scope-leaks.test.ts:40: ids of other scopes were accepted.
  law('E-L1 C-L5 R5 P-L7 XC13', 'a manager neither shows nor changes a thing of another scope by its id', {
    runs: name === 'memory' ? 10 : 4, generate: (rng: Rng) => rng.pick(['B', 'C', 'D', 'E', 'F', 'G'] as const),
    test: (other) => after(backend, [
      { op: 'fact', as: 'f1', scope: other, text: 'alpha' }, { op: 'work', as: 'w1', scope: other, title: 'alpha' }, { op: 'claim', as: 'c1', scope: other, work: 'w1', by: 'ann', visibility: 'private' },
      { op: 'handoff', as: 'h1', scope: other, work: 'w1', from: 'ann', to: 'bob', text: 'alpha', visibility: 'private' },
    ], async ({ store, labels }) => {
      const manager = managerOn(store);
      const state = async (): Promise<Plain> => plain([(await store.listMemoryEvents(SCOPES[other], { limit: 500 })).events, await store.getActiveKnowledgeMemory(SCOPES[other]), await store.getActiveWorkItems(SCOPES[other])]);
      const before = await state();
      const [fact, work, claim, handoff] = [labels.id('fact', 'f1'), labels.id('work', 'w1'), labels.id('claim', 'c1'), labels.id('handoff', 'h1')];
      const attempts: Record<string, () => Promise<unknown>> = {
        inspectKnowledge: async () => (await manager.inspectKnowledge(fact)).knowledge, updateWorkItem: () => manager.updateWorkItem(work, { title: 'b' }),
        claimWorkItem: () => manager.claimWorkItem({ workItemId: work, actor: ACTORS.ann }), renewWorkClaim: () => manager.renewWorkClaim(claim, ACTORS.ann),
        releaseWorkClaim: () => manager.releaseWorkClaim(claim, ACTORS.ann), acceptHandoff: () => manager.acceptHandoff(handoff, ACTORS.bob), rejectHandoff: () => manager.rejectHandoff(handoff, ACTORS.bob),
        cancelHandoff: () => manager.cancelHandoff(handoff, ACTORS.ann), handoffWorkItem: () => manager.handoffWorkItem({ workItemId: work, fromActor: ACTORS.ann, toActor: ACTORS.bob, summary: 'a' }),
      };
      for (const [what, attempt] of Object.entries(attempts)) {
        const result = await attempt().catch(() => null);
        if (result !== null) violated(`${what} reaches another scope`);
        if (difference(before, await state())) violated(`${what} changes another scope`);
      }
    }),
  });
});

describe('cost', () => {
  /** Calls made to the storage and rows it returned while `use` ran, with this many facts stored. */
  const cost = (facts: number, use: (manager: MemoryManager) => Promise<unknown>): Promise<{ calls: number; rows: number }> => after(MEMORY, [], async ({ store }) => {
    await store.insertKnowledgeMemories(Array.from({ length: facts }, (_, i) => ({ ...SCOPES.A, fact: `alpha ${i}`, fact_type: 'reference' as const, source: 'manual' as const, confidence: 'high' as const })));
    const spent = { calls: 0, rows: 0 };
    await use(managerOn(new Proxy(store, {
      get(target, key, receiver) {
        const held = Reflect.get(target, key, receiver) as unknown;
        if (typeof held !== 'function') return held;
        return (...args: unknown[]) => {
          const result = (held as (...given: unknown[]) => unknown).apply(target, args);
          spent.calls += 1;
          spent.rows += Array.isArray(result) ? result.length : 1;
          return result;
        };
      },
    })));
    return spent;
  });
  // CL 3.1.0: one query per hit. cbc0009: search cost grew with the square of the scope.
  law('R14', 'ten times the facts take at most about ten times the storage work', {
    runs: 3, generate: (rng: Rng) => 5 + rng.int(20),
    test: async (facts) => {
      for (const [what, use] of Object.entries({ getContext: (manager: MemoryManager) => manager.getContext('alpha'), search: (manager: MemoryManager) => manager.search('alpha'), learnFact: (manager: MemoryManager) => manager.learnFact('bravo', 'reference') })) {
        const [small, large] = [await cost(facts, use), await cost(facts * 10, use)];
        if (large.calls > small.calls * 12 || large.rows > small.rows * 12) violated(`${what} takes more than its share`, `${JSON.stringify(small)} and ${JSON.stringify(large)}`);
      }
    },
  });
  const flat = async (facts: number): Promise<void> => {
    const use = (manager: MemoryManager) => manager.getContext('alpha', { contract: { maxKnowledgeItems: 3 } });
    const [small, large] = [await cost(facts, use), await cost(facts * 10, use)];
    if (large.rows > small.rows * 3) violated('the same answer takes more rows', `${small.rows} and ${large.rows}`);
  };
  broken('P-L13', 'getContext loads every active fact to choose a few, so its cost follows what is stored.', 'the same answer takes more rows', 20,
    { generate: (rng) => 20 + rng.int(20), shrink: (facts) => (facts > 20 ? [20, facts - 1] : []), test: flat });

  // F5 of the audit: one default pass kept 500 of 3,000 trusted facts.
  const keepsTrusted = (facts: number): Promise<void> => after(MEMORY, [], async ({ store }) => {
    await store.insertKnowledgeMemories(Array.from({ length: facts }, (_, i) => ({ ...SCOPES.A, fact: `alpha ${i}`, fact_type: 'reference' as const, source: 'manual' as const, confidence: 'high' as const, knowledge_state: 'trusted' as const })));
    const { retiredKnowledgeIds } = await managerOn(store).runMaintenance();
    if (retiredKnowledgeIds.length > 0) violated('default maintenance retires fresh trusted facts', `${retiredKnowledgeIds.length} of ${facts}`);
  });
  law('R17', 'default maintenance keeps every fresh trusted fact, above 500 too', { runs: 3, generate: (rng: Rng) => rng.pick([1 + rng.int(60), 501]), test: keepsTrusted });
});

// ── Vectors ─────────────────────────────────────────────────────────────────

describe('embeddings', () => {
  type Stored = { model: string; size: number; retired: boolean };
  const MODELS = ['unknown', 'm1', 'm2'];
  const comparable = (open: () => ReturnType<typeof createInMemoryAdapterWithEmbeddings>) => async ({ stored, model, size }: { stored: Stored[]; model: string; size: number }): Promise<void> => {
    const store = open();
    try {
      const wanted: number[] = [];
      for (const item of stored) {
        const { id } = store.insertKnowledgeMemory({ ...SCOPES.A, fact: 'a', fact_type: 'reference', source: 'manual', confidence: 'high' });
        await store.embeddings.storeEmbedding(id, new Float32Array(item.size).fill(1), { model: item.model, dimensions: item.size });
        if (item.retired) store.retireKnowledgeMemory(id);
        else if (item.size === size && (model === 'unknown' || item.model === 'unknown' || item.model === model)) wanted.push(id);
      }
      const found = await store.embeddings.findSimilar(SCOPES.A, new Float32Array(size).fill(1), { limit: 100, filter: { model, dimensions: size } });
      same('vectors found', plain(found.map(({ knowledgeMemoryId }) => knowledgeMemoryId).sort((a, b) => a - b)), plain(wanted));
    } finally {
      store.close();
    }
  };
  const genVectors = (rng: Rng) => ({
    stored: Array.from({ length: rng.int(8) }, (): Stored => ({ model: rng.pick(MODELS), size: 2 + rng.int(2), retired: rng.chance(0.2) })), model: rng.pick(MODELS), size: 2 + rng.int(2),
  });
  // 19c11e9 2.4: mixed sizes threw, a model "unknown" hid everything. 8c81a6f 0.6: retired facts were found.
  for (const [name, open] of [['memory', () => createInMemoryAdapterWithEmbeddings()], ['sqlite', () => createSQLiteAdapterWithEmbeddings(':memory:')]] as const) {
    law('C-L9 R12 E-L13', `${name} compares exactly the vectors that can be compared`, {
      runs: name === 'memory' ? 20 : 6, generate: genVectors, test: comparable(open as never),
      examples: [{ stored: [{ model: 'm1', size: 2, retired: true }], model: 'm1', size: 2 }],
    });
  }

  // Without a filter for the dimension, or with one that is no whole number, Postgres once refused
  // what the other stores answer.
  type Search = { sizes: number[]; size: number; asked: number | null };
  const searches = async ({ sizes, size, asked }: Search): Promise<void> => {
    const store = (await postgres!.open()) as AsyncStorageAdapter;
    const embeddings = createPostgresEmbeddingAdapter(postgres!.pool);
    const wanted: number[] = [];
    for (const length of sizes) {
      const { id } = await store.insertKnowledgeMemory({ ...SCOPES.A, fact: 'a', fact_type: 'reference', source: 'manual', confidence: 'high' });
      await embeddings.storeEmbedding(id, new Float32Array(length).fill(1));
      if (length === size && (asked === null || asked === length)) wanted.push(id);
    }
    const options = { limit: 100, ...(asked !== null && { filter: { dimensions: asked } }) };
    const found = await embeddings.findSimilar(SCOPES.A, new Float32Array(size).fill(1), options).catch(() => violated('the search is refused'));
    same('vectors found', plain(found.map(({ knowledgeMemoryId }) => knowledgeMemoryId).sort((a, b) => a - b)), plain(wanted));
  };
  const genSearch = (rng: Rng): Search => {
    const size = 2 + rng.int(2);
    return { sizes: Array.from({ length: rng.int(6) }, () => 2 + rng.int(2)), size, asked: rng.pick([size, null, 2.5]) };
  };
  // 19c11e9 2.1: the lock was taken on one pooled connection and given back on another.
  let size = 100;
  law('C-L2 R12', 'postgres holds no lock once it has stored vectors of new sizes', {
    runs: 3, generate: (rng: Rng) => 2 + rng.int(4),
    test: async (count) => {
      const store = (await postgres!.open()) as AsyncStorageAdapter;
      const embeddings = createPostgresEmbeddingAdapter(postgres!.pool);
      // A size is indexed once, under a lock named after it.
      const sizes = Array.from({ length: count }, () => (size += 1));
      const fact = { ...SCOPES.A, fact: 'a', fact_type: 'reference', source: 'manual', confidence: 'high' } as const;
      const ids = await Promise.all(sizes.map(async () => (await store.insertKnowledgeMemory(fact)).id));
      await Promise.all(sizes.map((length, i) => embeddings.storeEmbedding(ids[i]!, new Float32Array(length).fill(1))));
      const { rows } = await postgres!.pool.query(`SELECT objid FROM pg_locks WHERE locktype = 'advisory' AND objid = ANY($1::int[]::oid[])`, [sizes]);
      if (rows.length > 0) violated('a lock is still held');
    },
  }, POSTGRES_ENABLED);
  // Only the stored vectors shrink: a size of its own would be refused for another reason.
  const fewer = (search: Search): Search[] => [...dropStretches(search.sizes)].map((sizes) => ({ ...search, sizes }));
  law('C-L9 R12 R9 E-L13', 'postgres compares the vectors that can be compared, of the dimension that is asked for if one is', {
    runs: 6, generate: genSearch, shrink: fewer, test: searches, examples: [{ sizes: [2, 3], size: 2, asked: null }, { sizes: [2], size: 2, asked: 2.5 }],
  }, POSTGRES_ENABLED);

  // 8c81a6f 0.5, a0d39c2: deleting a vector by scope did nothing.
  const deletes = async ({ workspace_id }: { workspace_id: string }): Promise<void> => {
    const store = createInMemoryAdapterWithEmbeddings();
    const scope: MemoryScope = { tenant_id: 't', system_id: 's', scope_id: 'p', workspace_id };
    const { id } = store.insertKnowledgeMemory({ ...scope, fact: 'a', fact_type: 'reference', source: 'manual', confidence: 'high' });
    await store.embeddings.storeEmbedding(id, Float32Array.from([1]));
    await store.embeddings.deleteEmbedding(id, scope);
    if ((await store.embeddings.getEmbedding(id)) !== null) violated('the vector is still there');
  };
  law('C-L9 R12 P-L11', 'in memory, a vector is deleted however its scope is spelled', { runs: 10, generate: (rng) => ({ workspace_id: rng.pick(['', ' w ', 'w']) }), examples: [{ workspace_id: '' }], test: deletes });

  const alone = async (texts: string[]): Promise<void> => {
    const embed = createLocalEmbeddingGenerator();
    const together = await embed(texts);
    for (const [i, text] of texts.entries()) if (difference(plain(Array.from((await embed([text]))[0])), plain(Array.from(together[i])))) violated('a vector depends on its neighbours');
  };
  const genTexts = (rng: Rng): string[] => Array.from({ length: 1 + rng.int(4) }, () => genWords(rng));
  broken('E-L13 C-L9', 'local embeddings weigh words by the batch they are in, so stored vectors and queries are on different scales.', 'a vector depends on its neighbours',
    ['a', 'pha'], { generate: genTexts, test: alone });

  const cached = (room: number) => async (texts: string[]): Promise<void> => {
    const vector = (text: string) => [text.length, ...Array.from(text, (c) => c.charCodeAt(0))];
    const embed = createCachedEmbeddingGenerator(async (batch) => batch.map((text) => Float32Array.from(vector(text))), room);
    for (const batch of [texts, [...texts].reverse()]) {
      same('cached vectors', plain((await embed(batch)).map((vector) => Array.from(vector))), plain(batch.map(vector)));
    }
  };
  law('E-L13 C-L9 R12', 'a cache with room for the batch gives what the generator gives', { runs: 20, generate: genTexts, test: cached(100) });
  law('E-L13 C-L9', 'a batch larger than the cache retains every vector in order', {
    runs: 25, examples: [['a', 'b'], ['', 'abc', 'a', 'abc', '']], generate: genTexts,
    test: async (texts) => {
      for (const room of [1, 0, 2]) await cached(room)(texts);
    },
  });
});

// ── The Experience Compiler ─────────────────────────────────────────────────

describe('experience', () => {
  /** A small world with a few random rules, noise and several sources. */
  const genWorld = (rng: Rng, most = 120): NewLivedDecision[] => {
    const [facts, values, actions, sources] = [1 + rng.int(3), 2 + rng.int(2), 2 + rng.int(3), 1 + rng.int(4)];
    const rules = Array.from({ length: 1 + rng.int(4) }, () => ({ fact: `k${rng.int(facts)}`, value: `v${rng.int(values)}`, action: `a${rng.int(actions)}` }));
    const noise = rng.next() * 0.25;
    return Array.from({ length: 10 + rng.int(most) }, (_, i) => {
      const situation = Object.fromEntries(Array.from({ length: facts }, (_unused, fact) => [`k${fact}`, `v${rng.int(values)}`]));
      const best = rules.find(({ fact, value }) => situation[fact] === value)?.action ?? 'a0';
      const action = rng.chance(0.5) ? best : `a${rng.int(actions)}`;
      const outcome = Number((action === best) !== rng.chance(noise));
      return { id: `d${i}`, source: `s${rng.int(sources)}`, at: i, situation, action, outcome, ...(!outcome && rng.chance(0.3) ? { correction: best } : {}) };
    });
  };
  const ledgerOf = (decisions: readonly NewLivedDecision[]) => {
    const ledger = createExperienceLedger();
    ledger.observe(decisions);
    return ledger;
  };
  const compile = (decisions: readonly NewLivedDecision[], options: Parameters<typeof compileExperience>[1] = {}) => compileExperience(ledgerOf(decisions).lived(), options);
  const shuffled = <T>(items: readonly T[], seed: number): T[] => {
    const order = [...items];
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.imul(seed + i, 2654435761) >>> 0;
      [order[i], order[j % (i + 1)]] = [order[j % (i + 1)], order[i]];
    }
    return order;
  };
  const world = { generate: (rng: Rng) => genWorld(rng), runs: 12 };

  // experience.test.ts:48, 249, 508: the same decision told again counted again.
  law('XC2 R15 E-L11', 'telling the same decisions again, in any batches, adds nothing', {
    ...world, test: (decisions) => {
      const ledger = ledgerOf(decisions);
      const [digest, text] = [ledger.digest(), compileExperience(ledger.lived()).artifact.text];
      if (ledger.observe(shuffled(decisions, 7)) !== 0) violated('a known decision counts as new');
      ledger.merge(ledgerOf(decisions.slice(0, 5)));
      ledger.merge(ledger);
      if (ledger.digest() !== digest || compileExperience(ledger.lived()).artifact.text !== text) violated('retelling changes the lessons');
    },
  });

  // experience.test.ts:57, 157, 841: the result depended on arrival and merge order.
  law('XC3 R16', 'arrival order and merge direction do not matter to what counts', {
    ...world, test: (decisions) => {
      const half = Math.ceil(decisions.length / 2);
      const [a, b] = [ledgerOf(decisions.slice(0, half)), ledgerOf(decisions.slice(half))];
      a.revoke('s0', 'wrong', 3);
      b.revoke('s0', 'later', 5);
      const [ab, ba] = [ledgerOf([]), ledgerOf([])];
      for (const part of [a, b]) ab.merge(part);
      for (const part of [b, a]) ba.merge(part);
      same('merge direction shows', plain([ab.digest(), ab.revocations(), compileExperience(ab.lived()).artifact.text]), plain([ba.digest(), ba.revocations(), compileExperience(ba.lived()).artifact.text]));
      const other = compileExperience(shuffled(ab.lived(), 11));
      if (other.artifact.text !== compileExperience(ab.lived()).artifact.text) violated('arrival order shows');
    },
  });
  const keepsRevoked = (decisions: NewLivedDecision[]): void => {
    const [a, b] = [ledgerOf(decisions), ledgerOf([])];
    a.revoke('s0', 'wrong', 0);
    const count = a.sources().find(({ source }) => source === 's0')!.decisions;
    b.merge(a);
    if (b.sources().find(({ source }) => source === 's0')!.decisions !== count) violated('merging loses revoked decisions');
  };
  law('XC3', 'merge copies the revoked decisions of the other ledger', { generate: (rng) => genWorld(rng, 5), test: keepsRevoked });
  law('XC3 XC8', 'a revocation reads back from the log as it was, or is refused', {
    examples: [NaN, Infinity, -Infinity],
    generate: (rng) => rng.pick([0, 1, NaN, Infinity]),
    test: (at) => {
      const ledger = ledgerOf([]);
      try {
        ledger.revoke('s0', 'wrong', at);
      } catch (error) {
        if (Number.isFinite(at) || !(error instanceof ValidationError)) violated('a revocation is refused without a reason', String(error));
      }
      if (difference(plain(ledger.revocations()), plain(parseExperienceLedger(ledger.toJSONL()).revocations()))) violated('a revocation changes in the log');
    },
  });

  // experience.test.ts:487, 495, 612, 743: revoked sources still counted, were cited, or broke the promise of minSources.
  law('XC1 C-L4 R6', 'after revoking a source everything is as if it had never been heard', {
    ...world, test: (decisions) => {
      const ledger = ledgerOf(decisions);
      ledger.revoke('s0', 'wrong', 0);
      const options = { minSources: 1 + (decisions.length % 2) };
      const [left, never] = [compileExperience(ledger.lived(), options), compile(decisions.filter(({ source }) => source !== 's0'), options)];
      same('a revoked source shows', plain(left.artifact), plain(never.artifact));
      if (left.provenance.lessons.some(({ evidence, counterexamples }) => 's0' in evidence || counterexamples.some(({ source }) => source === 's0'))) violated('a revoked source is cited');
    },
  });

  // experience.test.ts:392, 230: passing a guess on made it a firm rule.
  law('XC4 C-L11 R15', 'passing lessons on without new evidence never makes a guess firm, and soon changes nothing', {
    ...world, test: (decisions) => {
      let now = compile(decisions);
      const firm = (text: string): Set<string> => new Set(readExperience(text).lessons.filter(({ tentative }) => !tentative).map(({ when, action }) => JSON.stringify([when, action])));
      const first = firm(now.artifact.text);
      for (let heir = 0; heir < 4; heir += 1) now = compileExperience([], { inherit: { text: now.artifact.text, provenance: now.provenance } });
      for (const lesson of firm(now.artifact.text)) if (!first.has(lesson)) violated('a guess became firm', lesson);
      const next = compileExperience([], { inherit: { text: now.artifact.text, provenance: now.provenance } });
      if (next.artifact.text !== now.artifact.text) violated('passing on keeps changing the lessons');
    },
  });

  // experience.test.ts:244, 403, 557: a wrong inherited lesson outlived every failure.
  law('XC5', 'a lesson that keeps failing is given up, however it came', {
    runs: 12, generate: (rng: Rng) => ({ good: 8 + rng.int(20), extra: rng.int(20), inherited: rng.chance(0.5) }),
    test: ({ good, extra, inherited }) => {
      const live = (count: number, from: number, action: string, outcome: number, source: string): NewLivedDecision[] =>
        Array.from({ length: count }, (_, i) => ({ id: `${source}-${action}-${from + i}`, source, at: from + i, situation: { k: 'v' }, action, outcome }));
      const early = [...live(good, 0, 'old', 1, 'elder'), ...live(good, 0, 'new', 0, 'elder')];
      const bad = good * 3 + 20 + extra;
      const late = [...live(bad, 1000, 'old', 0, 'heir'), ...live(bad, 1000, 'new', 1, 'heir')];
      const elder = compile(early);
      const result = inherited ? compile(late, { inherit: { text: elder.artifact.text, provenance: elder.provenance } }) : compile([...early, ...late]);
      if (readExperience(elder.artifact.text).decide({ k: 'v' }).action !== 'old') violated('the first lesson was not learned');
      if (readExperience(result.artifact.text).decide({ k: 'v' }).action === 'old') violated('a failing lesson stays');
    },
  });

  // experience.test.ts: failures that no one generation saw enough of never added up.
  law('XC5', 'a lesson that heirs keep failing with is given up, however few failures each saw', {
    runs: 20,
    generate: (rng: Rng) => ({ good: rng.int(20), each: rng.int(4), more: rng.int(12), rarely: rng.chance(0.5) }),
    test: ({ good, each, more, rarely }) => {
      const guessValue = rarely ? 0.05 : 0.2;
      const tried = (source: string, count: number, kind: string, action: string, outcome: number) =>
        Array.from({ length: count }, (_, i): NewLivedDecision => ({ id: `${source}-${kind}-${i}`, source, at: i, situation: { kind }, action, outcome }));
      let now = compile([...tried('elder', 10 + good, 'rare', 'wrong', 1), ...tried('elder', 10 + good, 'usual', 'fine', 1)], { guessValue });
      // The elder's source counts for ten cases, so this many failures outweigh it.
      for (let heir = 0; heir * (1 + each) < 12 + more; heir += 1) {
        now = compile(tried(`heir${heir}`, 1 + each, 'rare', 'wrong', 0), { guessValue, inherit: { text: now.artifact.text, provenance: now.provenance } });
      }
      if (readExperience(now.artifact.text).decide({ kind: 'rare' }).action === 'wrong') violated('a failing lesson stays');
    },
  });

  // experience.test.ts: a lesson that did not fit was dropped without a word.
  law('R16 E-L12', 'what a budget leaves out of an inheritance is reported', {
    generate: (rng: Rng) => ({ more: rng.int(20), budget: rng.int(200) }),
    test: ({ more, budget }) => {
      const text = Array.from({ length: 1 + more }, (_, i) => `place=p${i} -> go\n`).join('');
      const { artifact } = compile([], { inherit: { text }, budget: 1 + budget });
      if (artifact.lessonCount <= more && !artifact.full) violated('a lesson is left out without a word');
    },
  });

  // experience.test.ts: exceptions learned first forced the shared rule to be written for every team.
  law('XC7', 'a rule with exceptions is written once, however many groups have one', {
    runs: 3, generate: (rng: Rng) => rng.int(1000),
    test: (seed) => {
      const rng = createRng(seed);
      const right = ({ state, region, size }: Record<string, string>): string =>
        state!.endsWith('frozen') ? 'wait' : region === 'east' && size === 'big' ? 'canary' : 'ship';
      const decisions = Array.from({ length: 1500 }, (_, i): NewLivedDecision => {
        const state = `${rng.pick(['red', 'blue', 'green'])}-${rng.pick(['frozen', 'open', 'busy'])}`;
        const situation = { state, region: rng.pick(['east', 'west']), size: rng.pick(['big', 'small']) };
        const action = rng.pick(['ship', 'canary', 'wait']);
        return { id: `t${i}`, source: 's', at: i, situation, action, outcome: Number(action === right(situation)) };
      });
      // Three exceptions, the two rules beneath them and at most two hunches.
      const { lessonCount } = compile(decisions).artifact;
      if (lessonCount > 7) violated('a shared rule is written over and over', `${lessonCount} lessons`);
    },
  });

  // experience.test.ts: inherited conditions there was no room to search swayed what was learned.
  law('XC6 R14', 'inherited conditions there is no room to search change nothing that is learned', {
    runs: 6, generate: (rng: Rng) => rng.int(1_000_000),
    test: (seed) => {
      const rng = createRng(seed);
      const facts = Array.from({ length: 10 }, (_, i) => `h${i}`);
      const often = facts.map(() => 0.2 + 0.6 * rng.next());
      const [driver, twin] = [rng.pick(facts), rng.pick(facts)];
      const rows = Array.from({ length: 200 }, (_, i): NewLivedDecision => {
        const situation = Object.fromEntries(facts.map((fact, f) => [fact, rng.next() < often[f]! ? 'on' : 'off']));
        const act = rng.int(2);
        if (act === 0 && situation[driver] === 'on') situation[twin] = 'on';
        return { id: `d${i}`, source: 's', at: i, situation, action: `act${act}`, outcome: Number((situation[driver] === 'on') === (act === 0)) };
      });
      const seen = (fact: string): number => rows.filter(({ situation }) => situation[fact] === 'on').length;
      const searched = [...facts].sort((a, b) => seen(b) - seen(a) || (a < b ? -1 : 1)).slice(0, 4);
      const reduced = rows.map((row) => ({ ...row, situation: Object.fromEntries(searched.filter((fact) => row.situation[fact] === 'on').map((fact) => [fact, 'on'])) }));
      const inherit = { text: facts.map((fact) => `${fact}=on q=never -> other\n`).join('') };
      const learned = (from: NewLivedDecision[]): string[] =>
        compile(from, { maxLiterals: 4, inherit }).artifact.text.split('\n').filter((line) => !line.endsWith('other'));
      same('inherited conditions sway what is learned', learned(rows), learned(reduced));
    },
  });

  // experience.test.ts:582, 805: inherited conditions that could never apply changed what was learned.
  law('XC6', 'inherited lessons about things that never occur change nothing that is learned', {
    ...world, test: (decisions) => {
      const foreign = Array.from({ length: 40 }, (_, i): NewLivedDecision => ({ id: `f${i}`, source: 'far', at: i, situation: { planet: i % 2 ? 'mars' : 'venus' }, action: i % 2 ? 'b1' : 'b2', outcome: 1 }));
      const elder = compile(foreign);
      const lines = (text: string): string[] => text.split('\n').filter((line) => line && !line.startsWith('#') && !line.includes('planet'));
      const [plainly, heir] = [compile(decisions), compile(decisions, { inherit: { text: elder.artifact.text, provenance: elder.provenance }, guessValue: 0.4 })];
      same('unrelated lessons sway the learner', lines(compile(decisions, { guessValue: 0.4 }).artifact.text), lines(heir.artifact.text));
      if (plainly.artifact.text.includes('planet')) violated('a lesson from nowhere');
      const about = (text: string): string[] => text.split('\n').filter((line) => line.includes('planet')).sort();
      same('lessons about places not seen here are lost', about(elder.artifact.text), about(heir.artifact.text));
    },
  });

  // experience.test.ts:687, 778, 805: unreachable lines, lessons on too few trials, a rare case advised to everyone.
  law('XC7 R16', 'every lesson can be reached and rests on enough tried cases', {
    ...world, test: (decisions) => {
      const reader = readExperience(compile(decisions).artifact.text);
      const values = new Map<string, Set<string>>();
      for (const { situation } of decisions) for (const [fact, value] of Object.entries(situation)) values.set(fact, (values.get(fact) ?? new Set(['(other)'])).add(value));
      let situations: Array<Record<string, string>> = [{}];
      for (const [fact, known] of values) situations = situations.flatMap((situation) => [...known].map((value) => ({ ...situation, [fact]: value })));
      const reached = new Set(situations.map((situation) => reader.decide(situation).lessonIndex));
      reader.lessons.forEach((lesson, i) => { if (!reached.has(i)) violated('a line can never be reached', JSON.stringify(lesson)); });
      for (const lesson of reader.lessons) {
        // A correction that names the action counts as a case of it.
        const cases = decisions.filter(({ situation, action, correction }) =>
          (action === lesson.action || correction === lesson.action) && lesson.when.every(({ attribute, value }) => situation[attribute] === value)).length;
        if (cases < (lesson.tentative ? 4 : 8)) violated('a lesson on too few cases', `${cases} cases for ${JSON.stringify(lesson)}`);
      }
    },
  });

  // experience.test.ts:430, 826, 834: "->", lone surrogates and __proto__ broke files.
  law('XC8 C-L8 R8', 'ledgers and lessons read back exactly, whatever words they hold', {
    runs: 40,
    generate: (rng: Rng) => Array.from({ length: 1 + rng.int(4) }, (_, i): NewLivedDecision => {
      const odd = (): string => genText(rng, 3) || 'a';
      return { id: `${i}${odd()}`, source: odd(), at: rng.pick([0, -1, 1e308, -1e308, 0.5]), situation: Object.fromEntries([[odd(), odd()], ['__proto__', odd()]]), action: odd(), outcome: rng.pick([0, 0.5, 1]) };
    }),
    test: (decisions) => {
      const ledger = ledgerOf(decisions);
      ledger.revoke(decisions[0].source, decisions[0].action, 1);
      const again = parseExperienceLedger(ledger.toJSONL());
      same('the log changes', plain([ledger.lived(), ledger.revocations(), ledger.sources()]), plain([again.lived(), again.revocations(), again.sources()]));
      const lessons = decisions.map(({ situation, action }, i) => ({ when: Object.entries(situation).map(([attribute, value]) => ({ attribute, value })), action, tentative: i % 2 === 0 }));
      same('the lessons change', plain(lessons), plain(readExperience(renderExperience(lessons)).lessons));
    },
  });

  // experience.test.ts:149, 519: the budget was exceeded under another way of counting.
  law('XC12 E-L12 R16', 'lessons fit the budget by the reader\'s own count', {
    ...world, generate: (rng) => ({ decisions: genWorld(rng), budget: 1 + rng.int(120), price: rng.pick([0.25, 1, 2]) }),
    test: ({ decisions, budget, price }) => {
      const countTokens = (text: string): number => Math.ceil(text.length * price) + (text ? 3 : 0);
      for (const count of [countTokens, countTokensConservatively]) {
        const { artifact } = compile(decisions, { budget, countTokens: count });
        if (count(artifact.text) > budget) violated('over budget', `${count(artifact.text)} of ${budget}`);
      }
    },
  } as Omit<Property<{ decisions: NewLivedDecision[]; budget: number; price: number }>, 'name'>);

  // experience.test.ts:80, 88, 552, 639: bad or conflicting entries vanished, or changed half a batch.
  law('XC9 XC10 E-L14', 'a batch with one bad decision is refused and changes nothing', {
    runs: 30, generate: (rng: Rng) => ({
      good: genWorld(rng, 5),
      bad: rng.pick<Record<string, unknown>>([{ at: NaN }, { outcome: 2 }, { outcome: NaN }, { corection: 'a0' }, { situation: { k: 1 } }, { situation: null }, { action: '' }, { kind: 'dreamed' }, { id: 'd0', action: 'another' }]),
    }),
    test: ({ good, bad }) => {
      const ledger = ledgerOf(good);
      const before = ledger.toJSONL();
      try {
        ledger.observe([{ ...good[0], id: 'new' }, { ...good[0], id: 'odd', ...bad } as NewLivedDecision]);
      } catch (error) {
        if (errorClass(error) === 'untyped') violated('an untyped refusal');
        if (ledger.toJSONL() !== before) violated('a refused batch left something');
        return;
      }
      violated('a bad decision is accepted', JSON.stringify(bad));
    },
  });
});

// ── Exports and revocations ─────────────────────────────────────────────────

describe('operations tools', () => {
  // A script of its own, outside the compiled package.
  const script = new URL('../../../scripts/export-memory.mjs', import.meta.url).href;
  const EVENTS = ['memory_event_log', 'session_state_current', 'work_claims_current', 'work_claims_history', 'projection_watermarks', 'memory_head'];
  /** What was shown to whom belongs to the events. */
  const SHOWN = ['belief_notice', 'belief_receipt'];

  const inFile = async (body: (file: string) => Promise<unknown>): Promise<void> => {
    const directory = mkdtempSync(join(tmpdir(), 'export-'));
    try {
      await body(join(directory, 'memory.db'));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  /** Compares the export of tenant A with its rows in every table that names a tenant. */
  const exportHolds = async (file: string, leftOut: string[]): Promise<void> => {
    const { exportMemory } = await import(script);
    const tenant = SCOPES.A.tenant_id;
    const database = new Database(file, { readonly: true });
    try {
      const exported = exportMemory(database, { scope: { tenant_id: tenant }, allTenants: false }) as Record<string, Row[]>;
      const tables = database.prepare(`SELECT t.name FROM sqlite_master t JOIN pragma_table_info(t.name) c WHERE t.type = 'table' AND c.name = 'tenant_id'`).pluck().all() as string[];
      for (const table of tables.filter((name) => !leftOut.includes(name))) {
        const rows = database.prepare(`SELECT * FROM ${table} WHERE tenant_id = ?`).all(tenant) as Row[];
        same(`the export of ${table} differs`, plain(rows), plain(exported[table] ?? []));
      }
    } finally {
      database.close();
    }
  };
  const bothTenants = overHistories({ max: 20, scopes: ['A', 'F'] });
  const EVERY_KIND: History = (['A', 'F'] as const).flatMap((scope): History => [
    { op: 'fact', as: `f${scope}`, scope, text: 'a' },
    { op: 'playbook', as: `p${scope}`, scope, text: 'a' },
    { op: 'link', as: `k${scope}`, scope, from: ['knowledge', `f${scope}`], to: ['knowledge', `f${scope}`], type: 'related_to', confidence: 1 },
  ]);

  // 89a15d7: an export held every tenant, and left out tables of the one it was asked for.
  law('C-L5 E-L1 R5 R8 P-L10', 'an export of a tenant holds every row of its own and none of another', {
    runs: 6, ...bothTenants, examples: [EVERY_KIND],
    test: (history) => inFile((file) =>
      after({ name: 'sqlite', sync: true, open: () => createSQLiteAdapter(file) }, history, () => exportHolds(file, [...EVENTS, ...SHOWN]))),
  });
  const corrected = (fact: string): Promise<void> => inFile(async (file) => {
    const store = createSQLiteAdapter(file);
    try {
      const manager = managerOn(store);
      const { id } = await manager.learnFact(fact, 'reference');
      await manager.belief.correct({ kind: 'fact', id }, { kind: 'wrong', reason: 'no' });
      await exportHolds(file, [...EVENTS, ...SHOWN]);
    } finally {
      store.close();
    }
  });
  law('R8 R6 P-L10', 'an export holds what was ruled, and on whose word', {
    runs: 3, generate: (rng: Rng) => rng.pick(['The database is MySQL.', 'We deploy on Fridays.', 'a']), test: corrected,
  });

  // 3fe5a4e: the source was marked as revoked although the lessons could not be built again.
  law('R2 XC1 E-L3', 'a revocation that cannot rewrite every file rewrites none', {
    runs: 4, generate: (rng: Rng) => rng.int(3), examples: [1],
    test: (readOnly) => {
      const directory = mkdtempSync(join(tmpdir(), 'revoke-'));
      const [log, out] = [join(directory, 'log.jsonl'), join(directory, 'lessons.md')];
      const files = [log, out, `${out}.provenance.json`];
      const contents = (): string[] => files.map((file) => readFileSync(file, 'utf8'));
      const ledger = createExperienceLedger();
      ledger.observe(Array.from({ length: 40 }, (_, i) => ({ id: `d${i}`, source: `s${i % 2}`, at: i, situation: { k: 'v' }, action: 'go', outcome: 1 })));
      try {
        writeFileSync(log, ledger.toJSONL());
        runExperienceCommand(['compile', '--log', log, '--out', out]);
        const before = contents();
        chmodSync(files[readOnly]!, 0o444);
        try {
          runExperienceCommand(['revoke', '--log', log, '--out', out, '--source', 's0', '--reason', 'wrong']);
        } catch {
          same('a failed revocation leaves a change', before, contents());
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  });
});

// ── Coverage ────────────────────────────────────────────────────────────────

const TWICE: History = [
  { op: 'fact', as: 'f1', scope: 'A', text: 'a' },
  { op: 'fact', as: 'f2', scope: 'A', text: 'a' },
  { op: 'fact', as: 'f3', scope: 'A', text: 'a', state: 'disputed', at: -7776001 },
  { op: 'fact', as: 'f4', scope: 'A', text: 'a' },
];

/** Valid values of the fields that hold plain text or numbers. */
const INPUTS = {
  insertTurn: { session_id: 's', actor: 'a', role: 'user', content: 'a', created_at: T0, token_estimate: 1, priority: 1 },
  insertKnowledgeMemory: { fact: 'a', fact_type: 'reference', source: 'manual', confidence: 'high', created_at: T0, trust_score: 0.5, rationale: 'a', slot_key: 'a' },
  insertWorkItem: { kind: 'objective', title: 'a', detail: 'a', created_at: T0 },
  insertPlaybook: { title: 'a', description: 'a', instructions: 'a', rationale: 'a', created_at: T0 },
} as const;

const isScopeH = (value: unknown): boolean => value !== null && typeof value === 'object' && (value as MemoryScope).tenant_id === SCOPES.H.tenant_id && (value as MemoryScope).scope_id === SCOPES.H.scope_id;

/** The rules of docs/SCOPE_MODEL.md, written down once more, independently of the code under test. */
function mayRead(item: MemoryScope, visibility: (typeof VISIBILITIES)[number], reader: MemoryScope, level: (typeof LEVELS)[number]): boolean {
  const [a, b] = [item, reader].map((scope) => ({ collaboration_id: '', workspace_id: 'default', ...scope }));
  const equal = (...fields: Array<keyof typeof a>): boolean => fields.every((field) => a[field] === b[field]);
  const near = { scope: equal('system_id', 'workspace_id', 'collaboration_id', 'scope_id'), workspace: equal('workspace_id'), system: equal('system_id'), tenant: true }[level];
  const open = {
    private: equal('system_id', 'workspace_id', 'collaboration_id', 'scope_id'), shared_collaboration: a.collaboration_id !== '' && equal('workspace_id', 'collaboration_id'),
    workspace: equal('workspace_id'), tenant: true,
  }[visibility];
  return equal('tenant_id') && near && open;
}

/** The operations that touch things of one scope only, and among them those of scope A. */
function separate(history: History): { all: History; own: History } {
  const owner = new Map<string, ScopeName>();
  const scopeOf = (op: Op): ScopeName | null | 'several' => {
    const parts = op.op === 'atomic' || op.op === 'caught' ? op.ops : op.op === 'batch' ? (op.items as Op[]) : null;
    if (parts) {
      const found = new Set(parts.map(scopeOf));
      return found.size === 1 ? [...found][0] : 'several';
    }
    const found = new Set<ScopeName>('scope' in op ? [op.scope] : []);
    for (const [kind, ref] of references(op)) if (owner.has(`${kind} ${ref}`)) found.add(owner.get(`${kind} ${ref}`)!);
    if (found.size > 1) return 'several';
    const [only = null] = found;
    if (only) for (const [kind, ref] of creations(op)) owner.set(`${kind} ${ref}`, only);
    return only;
  };
  const scoped = history.map((op) => ({ op, scope: scopeOf(op) })).filter(({ scope }) => scope !== 'several');
  return { all: scoped.map(({ op }) => op), own: scoped.filter(({ scope }) => scope === null || scope === 'A').map(({ op }) => op) };
}
