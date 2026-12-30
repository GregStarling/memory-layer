/** Replay: history told again without a source, and what may be said of decisions after it. */
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { OPERATOR } from '../contracts/belief.js';
import type { BeliefNode, ContextReceipt, Cut, Decide, MemoryView, Principal, Reach, Rederive, Ref, SourceInput } from '../contracts/belief.js';
import { isMemoryDomainError, ResourceNotFoundError, ValidationError } from '../contracts/errors.js';
import { matchesScope, normalizeScope } from '../contracts/identity.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { ActorRef } from '../contracts/coordination.js';
import type { Voice } from '../contracts/statement.js';
import { compareTemporalIds } from '../contracts/temporal.js';
import type { NewKnowledgeMemory } from '../contracts/types.js';
import { admit, derive } from '../core/belief/admit.js';
import { BranchStore, openStore } from '../core/belief/branch-store.js';
import { createBranch, pointAt } from '../core/belief/branch.js';
import type { BranchContext } from '../core/belief/branch.js';
import { confirm, correct, restore } from '../core/belief/correct.js';
import type { Corrected } from '../core/belief/correct.js';
import type { Program } from '../core/belief/program.js';
import * as replays from '../core/belief/replay.js';
import * as retelling from '../core/belief/retell.js';
import type { MemoryContext } from '../core/context.js';
import { addWords, beliefRows, beliefsOf, branchContext, closeStores, receiptNow, STORES } from './belief-past.js';
import type { Stored, StoredDriver } from './belief-past.js';
import { broken } from './property/belief-faults.js';
import type { Fault } from './property/belief-faults.js';
import { crosses, genLife } from './property/belief-histories.js';
import type { Life, Step } from './property/belief-histories.js';
import { live } from './property/belief-store.js';
import type { StoreStep, StoreWorld } from './property/belief-store.js';
import { check, dropStretches, findFailure, violated } from './property/kit.js';
import type { Property, Rng } from './property/kit.js';

const TIMEOUT = 3_600_000;

afterAll(closeStores);

// ── A history without a source, and one that never had it ───────────────────

const CALLERS: Principal[] = [
  { id: 'operator', voice: 'operator' },
  { id: 'ann', voice: 'person' },
  { id: 'ci', voice: 'tool' },
  { id: 'planner', voice: 'model' },
];

/** The claims that share a slot, or have none. A correction gives a slot another value. */
const SLOTS = [[0, 1, 2], [3, 4], [5, 6, 7]];

/** What people and tools ask of `memory.belief`. */
type Ruling =
  | { op: 'correct'; kind: 'wrong' | 'changed' | 'gone' | 'words'; claim: number; scope: number; to: number; turn: number; piece: number; who: number; reach: Reach }
  /** These name what the n-th correction of the history came to. */
  | { op: 'restore' | 'confirm'; of: number; who: number };
type Told = StoreStep | Ruling;

/** What is left out: the words of a turn or some of them, a document, or a claim of the first scope. */
type Left = { turn: number; piece: number | null } | { document: number } | { claim: number };

interface Case {
  turns: Life['turns'];
  steps: Told[];
  left: Left;
  /** After how many steps an answer was given. Another one is given at the end. */
  asked: number;
}

function genRuling(rng: Rng, turns: number): Ruling {
  if (rng.chance(0.35)) return { op: rng.pick(['restore', 'restore', 'confirm']), of: rng.int(4), who: rng.int(3) };
  const claim = rng.int(8);
  return {
    op: 'correct',
    kind: rng.pick(['wrong', 'wrong', 'changed', 'gone', 'words']),
    claim, scope: rng.chance(0.85) ? 0 : rng.int(3), to: rng.pick(SLOTS.find((slot) => slot.includes(claim))!), turn: rng.int(turns), piece: rng.int(4),
    who: rng.int(CALLERS.length), reach: rng.pick(['scope', 'scope', 'workspace', 'tenant']),
  };
}

function genCase(rng: Rng): Case {
  const { turns, steps } = genLife(rng, 25) as { turns: Life['turns']; steps: Step[] };
  const left = rng.pick<Left>([
    { turn: rng.int(turns.length), piece: null },
    { turn: rng.int(turns.length), piece: rng.int(4) },
    { document: rng.int(3) },
    { claim: rng.int(8) },
  ]);
  const told = steps.map((step): Told => {
    if (step.op === 'adopt' && 'claim' in left) {
      // Rows are dated by how many come at once, so that some cannot be taken away.
      const ofIt = step.rows.filter((row) => row.claim === left.claim);
      return ofIt.length > 0 ? { ...step, rows: ofIt } : step;
    }
    if (step.op === 'rule' || step.op === 'withdraw' || step.op === 'undo' || step.op === 'approve') return genRuling(rng, turns.length);
    if (step.op === 'derive') return { ...step, back: false };
    // A summary is in one scope.
    if (step.op === 'line') return { ...step, scope: 0 };
    if (step.op === 'teach') return { ...step, visibility: undefined };
    return rng.chance(0.04) && 'claim' in step ? { op: 'retire', claim: step.claim, scope: step.scope } : step;
  });
  // Words dated ahead of the clock are heard at another time each time they are read, and which is not recorded.
  const dated = turns.map((turn) => ({ ...turn, at: turn.at - 8 }));
  return { turns: dated, steps: told, left, asked: rng.int(told.length + 1) };
}

function* shrinkCase(input: Case): Iterable<Case> {
  for (const steps of dropStretches(input.steps)) yield { ...input, steps, asked: Math.min(input.asked, steps.length) };
}

/** Lives a history, where the rulings are made as `memory.belief` makes them. */
class Teller {
  /** What each correction came to, by its place in the history. */
  private readonly corrections: (number | undefined)[] = [];
  /** @param unsaid The claim of the first scope that nobody puts in the place of another. */
  constructor(readonly world: StoreWorld, private readonly unsaid?: number) {}

  /** A correction that is not made counts too: later steps name them by their number. */
  async take(step: Told, isGone = false): Promise<void> {
    const { world } = this;
    if (step.op === 'correct') this.corrections.push(undefined);
    if (isGone) return;
    if (step.op !== 'correct' && step.op !== 'restore' && step.op !== 'confirm') {
      await world.step(step as StoreStep);
      return world.look();
    }
    if (step.op === 'correct') {
      const ref = step.kind === 'words' ? world.stretch(step.turn, step.piece) : world.ref(step.claim, step.scope);
      if (!ref) return;
      const home = normalizeScope(world.row(0, step.kind === 'words' ? 0 : step.scope));
      // Others than the operator rule no further than the scope unless a host says so.
      const caller = { scope: home, principal: CALLERS[step.who], ceiling: step.who === 0 ? 'tenant' : 'scope' } as const;
      const isUnsaid = step.to === this.unsaid && step.scope === 0;
      const to = (step.kind === 'wrong' || step.kind === 'changed') && !isUnsaid ? world.row(step.to).fact : undefined;
      const kind = step.kind === 'changed' ? 'changed' : 'wrong';
      const id = await this.rule(() => correct(caller, { ref, home, kind, to, reason: 'no', reach: step.reach, occasion: 's', alike: [] }));
      this.corrections[this.corrections.length - 1] = id;
      return;
    }
    const id = this.corrections[step.of];
    if (id === undefined) return;
    const caller = { scope: normalizeScope(world.row(0)), principal: CALLERS[step.who], ceiling: 'tenant' } as const;
    await this.rule(() => (step.op === 'restore' ? restore(caller, id, 'yes') : confirm(caller, id, 'yes')));
  }

  /** The ruling that was made, if it was not made before. */
  private async rule(program: () => Program<Corrected>): Promise<number | undefined> {
    const { world } = this;
    vi.setSystemTime(world.now * 1000);
    try {
      const before = await lastEvent(contextOf(world));
      const { rulingId } = (await world.subject.run(program, world.row(0))).report;
      return before === (await lastEvent(contextOf(world))) ? undefined : rulingId;
    } catch (error) {
      if (!isMemoryDomainError(error)) throw error;
      return undefined;
    } finally {
      await world.look();
    }
  }
}

const BEST = ['trusted', 'provisional', 'candidate', 'disputed', 'superseded'];

/** The best standing of each claim and line, whatever rows hold it. */
function beliefs(nodes: Iterable<BeliefNode>): string {
  const held = new Map<string, string>();
  for (const node of nodes) {
    if (node.kind === 'source' || node.standing === 'rejected') continue;
    const key = [node.system_id, node.workspace_id, node.claim_key ?? `${node.ref_kind} ${node.start_offset}`].join(' / ');
    const known = held.get(key);
    if (!known || BEST.indexOf(node.standing) < BEST.indexOf(known)) held.set(key, node.standing);
  }
  return [...held].map(([key, standing]) => `${key}: ${standing}`).sort().join('\n');
}

const listed: Decide<MemoryContext> = async (_, view) => {
  const { items } = await view.facts({ limit: 1_000 });
  const told = items.map(async ({ id, fact, knowledge_state: state, evidence_count: counted }) => {
    const { standing, voices } = await view.why({ kind: 'fact', id });
    return `${fact}: ${state}, counted ${counted}. ${standing}, ${voices} voices`;
  });
  return [...new Set(await Promise.all(told))].sort();
};

const contextOf = (world: StoreWorld) => branchContext((world.subject as Stored).adapter, { scope: world.row(0) });

/** The receipt of an answer. What a retirement has left to be done is done before, in every history at the same time. */
async function answered(world: StoreWorld, question: string): Promise<ContextReceipt> {
  await world.settle();
  await world.look();
  return receiptNow(contextOf(world), question);
}

const lastEvent = async (ctx: BranchContext) => (await ctx.asyncAdapter.getTemporalWatermark('temporal', ctx.config.scope))!.last_event_id;

/** What tells that a step was taken. One that was drawn again before may only settle an earlier ruling. */
const traces = async (ctx: BranchContext, step: Told) =>
  'from' in step ? (await beliefRows(ctx.asyncAdapter, ctx.config.scope)).supports.length : lastEvent(ctx);

type Code = { replay: typeof replays.replay } & Pick<typeof retelling, 'readHistory' | 'Telling'>;

/**
 * Rare in random histories:
 * - a fact that maintenance puts away, or that its host takes back after an upgrade, even if it
 *   was retired before that
 * - the same where without the source another row holds the claim
 * - words that something else was heard in first: in another scope than the caller may rule in,
 *   or withdrawn before they were heard
 * - a claim said again after a correction that is left out had put it there
 */
const RARE: Case[] = [
  {
    turns: [{ who: 2, at: -11 }, { who: 7, at: -8 }],
    steps: [
      { op: 'say', turn: 0, piece: 1, claim: 5, scope: 0, stance: 'quoted', role: 'for' },
      { op: 'say', turn: 1, piece: 2, claim: 5, scope: 0, stance: 'denied', role: 'against' },
      { op: 'putAway', claim: 5, scope: 0 },
    ],
    left: { turn: 0, piece: null },
    asked: 3,
  },
  {
    turns: [{ who: 5, at: -7 }, { who: 2, at: -2 }],
    steps: [
      { op: 'say', turn: 1, piece: 2, claim: 2, scope: 0, stance: 'asserted', role: 'for' },
      {
        op: 'adopt',
        rows: [
          { claim: 2, state: 'disputed', retired: true, premise: false, ours: true },
          { claim: 2, state: 'provisional', retired: false, premise: true, ours: true },
          { claim: 2, state: 'provisional', retired: false, premise: false, ours: false },
          { claim: 2, state: 'superseded', retired: false, premise: false, ours: false },
        ],
      },
      { op: 'retire', claim: 2, scope: 0 },
    ],
    left: { turn: 1, piece: null },
    asked: 3,
  },
  {
    turns: [{ who: 0, at: -5 }, { who: 3, at: -6 }],
    steps: [
      { op: 'say', turn: 1, piece: 0, claim: 0, scope: 1, stance: 'asserted', role: 'for' },
      { op: 'say', turn: 1, piece: 0, claim: 5, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'correct', kind: 'gone', claim: 5, scope: 0, to: 5, turn: 1, piece: 0, who: 2, reach: 'scope' },
    ],
    left: { turn: 1, piece: 2 },
    asked: 3,
  },
  {
    turns: [{ who: 1, at: -9 }, { who: 4, at: -6 }],
    steps: [
      { op: 'derive', claim: 1, from: [6, 7], scope: 0, back: false, turn: 1 },
      { op: 'correct', kind: 'changed', claim: 1, scope: 0, to: 0, turn: 1, piece: 0, who: 2, reach: 'scope' },
      { op: 'say', turn: 1, piece: 2, claim: 2, scope: 0, stance: 'hedged', role: 'for' },
      { op: 'say', turn: 0, piece: 1, claim: 0, scope: 0, stance: 'asserted', role: 'for' },
    ],
    left: { claim: 1 },
    asked: 4,
  },
  {
    turns: [{ who: 4, at: -9 }, { who: 3, at: -4 }],
    steps: [
      { op: 'say', turn: 0, piece: 2, claim: 7, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'retire', claim: 7, scope: 0 },
      { op: 'say', turn: 1, piece: 1, claim: 7, scope: 0, stance: 'planned', role: 'for' },
      { op: 'teach', claim: 7, scope: 0, who: 2, ago: 0, role: 'for' },
      { op: 'putAway', claim: 7, scope: 0 },
    ],
    left: { turn: 0, piece: null },
    asked: 5,
  },
  {
    turns: [{ who: 3, at: -3 }, { who: 6, at: -7 }],
    steps: [
      { op: 'say', turn: 0, piece: 1, claim: 6, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'say', turn: 1, piece: 2, claim: 6, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'correct', kind: 'gone', claim: 6, scope: 0, to: 6, turn: 1, piece: 0, who: 3, reach: 'scope' },
      { op: 'teach', claim: 6, scope: 0, who: 0, ago: 0, role: 'for' },
      { op: 'retire', claim: 6, scope: 0 },
    ],
    left: { turn: 0, piece: 1 },
    asked: 3,
  },
  {
    turns: [{ who: 5, at: -5 }],
    steps: [
      { op: 'say', turn: 0, piece: 1, claim: 4, scope: 2, stance: 'asserted', role: 'for' },
      { op: 'say', turn: 0, piece: 2, claim: 6, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'say', turn: 0, piece: 1, claim: 2, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'derive', claim: 0, from: [6], scope: 0, back: false },
      { op: 'correct', kind: 'wrong', claim: 2, scope: 0, to: 1, turn: 0, piece: 1, who: 2, reach: 'scope' },
    ],
    left: { turn: 0, piece: 0 },
    asked: 5,
  },
  {
    turns: [{ who: 5, at: -3 }],
    steps: [
      {
        op: 'adopt',
        rows: [
          { claim: 2, state: 'disputed', retired: false, premise: false, ours: true },
          { claim: 2, state: 'superseded', retired: true, premise: false, ours: true },
        ],
      },
      { op: 'retire', claim: 2, scope: 0 },
    ],
    left: { claim: 2 },
    asked: 2,
  },
  {
    turns: [{ who: 5, at: -2 }],
    steps: [
      { op: 'correct', kind: 'words', claim: 2, scope: 1, to: 2, turn: 0, piece: 2, who: 0, reach: 'scope' },
      { op: 'derive', claim: 1, from: [1, 3], scope: 0, back: false, turn: 0 },
      { op: 'say', turn: 0, piece: 0, claim: 3, scope: 0, stance: 'asserted', role: 'for' },
    ],
    left: { claim: 3 },
    asked: 3,
  },
  {
    turns: [{ who: 4, at: -8 }, { who: 5, at: -12 }],
    steps: [
      { op: 'correct', kind: 'words', claim: 7, scope: 0, to: 6, turn: 0, piece: 3, who: 0, reach: 'scope' },
      { op: 'teach', who: 2, claim: 2, scope: 0, ago: 1, role: 'for' },
      { op: 'say', turn: 0, piece: 2, claim: 5, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'say', turn: 1, piece: 3, claim: 2, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'say', turn: 0, piece: 2, claim: 2, scope: 0, stance: 'asserted', role: 'for', reader: 3 },
    ],
    left: { turn: 1, piece: 2 },
    asked: 5,
  },
];

/** What is left of a history without some words is what there would be had they never been said. */
const neverHeld = (driver: StoredDriver, { replay, readHistory, Telling }: Code = { ...replays, ...retelling }): Property<Case> => ({
  name: 'replayed without a source it is as if never held',
  runs: driver.runs,
  examples: RARE,
  generate: genCase,
  shrink: shrinkCase,
  async test({ turns, steps, left, asked }) {
    const isLeft = (turn: number, piece: number) => 'turn' in left && left.turn === turn && (left.piece === null || crosses(left.piece, piece));
    /** Of each step, which of the claims that it was drawn from were there. */
    const drawn: string[] = [];
    /** What changed nothing left no trace, so nobody can know that it was tried. */
    const isRecorded: boolean[] = [];
    const inputs = (world: StoreWorld, step: Told) => ('from' in step ? step.from.map((claim) => world.ref(claim, step.scope) !== null).join() : '');

    const without = await live(driver, { turns, steps: [] }, async (world) => {
      const teller = new Teller(world);
      const ctx = contextOf(world);
      await addWords(ctx.asyncAdapter, ctx.config.scope, turns.length);
      const receipts: ContextReceipt[] = [];
      const recorded: unknown[] = [];
      const answer = async (question: string) => {
        receipts.push(await answered(world, question));
        recorded.push(await listed(null as never, await createBranch(ctx)));
      };
      for (const [i, step] of steps.entries()) {
        if (i === asked) await answer('then');
        drawn.push(inputs(world, step));
        const before = await traces(ctx, step);
        await teller.take(step);
        isRecorded.push(before !== (await traces(ctx, step)));
      }
      await answer('now');
      let refs: Ref[];
      if ('turn' in left) refs = [left.piece === null ? { kind: 'turn', id: left.turn + 1 } : world.stretch(left.turn, left.piece)];
      else if ('document' in left) refs = [{ kind: 'document', id: left.document + 1 }];
      else refs = world.nodes().flatMap((node) => (node.kind === 'claim' && node.claim_key === world.row(left.claim).fact && matchesScope(node, ctx.config.scope) ? { kind: 'fact', id: node.ref_id } : []));

      const { cut, at } = await pointAt(ctx.asyncAdapter, ctx.config.scope);
      const store = openStore(ctx.asyncAdapter, ctx.config.scope, cut);
      const history = await readHistory(store, new BranchStore(store, at), refs);
      const control = new Telling(history);
      await control.advance();
      const changed = new Telling(history, { control, isWithout: true });
      await changed.advance();
      const { rulings } = await beliefRows(ctx.asyncAdapter, ctx.config.scope);
      const replacements = new Set(rulings.map((ruling) => ruling.replacement));
      const others = world.nodes().filter((node) => !history.nodes.has(node.node_id));
      const report = await replay({ ...ctx, receipts: async () => receipts }, { without: refs, decide: listed, samples: 1 });
      return {
        held: beliefs(world.nodes()),
        control: beliefs([...others, ...control.nodes().values()]),
        changed: beliefs([...others, ...changed.nodes().values()]),
        // Where nothing of it was there yet, the answer is as it was.
        decided: receipts.map((receipt, i) => {
          const again = report.decisions.find((decision) => decision.receipt === receipt);
          return again ? again.after : recorded[i];
        }),
        put: world.nodes().filter((node) => replacements.has(node.node_id)).map((node) => node.ref_id),
        report,
      };
    });
    if (without.control !== without.held) violated('the control differs', `recorded:\n${without.held}\ntold again:\n${without.control}`);

    const never = await live(driver, { turns, steps: [] }, async (world) => {
      const teller = new Teller(world, 'claim' in left ? left.claim : undefined);
      const ctx = contextOf(world);
      await addWords(ctx.asyncAdapter, ctx.config.scope, turns.length);
      const shown: unknown[] = [];
      const show = async () => {
        await world.settle();
        await world.look();
        shown.push(await listed(null as never, await createBranch(ctx)));
      };
      for (const [i, step] of steps.entries()) {
        if (i === asked) await show();
        const isGone =
          (!isRecorded[i] && step.op !== 'wait') ||
          ('claim' in left && step.op === 'adopt' && step.rows[0].claim === left.claim) ||
          ('claim' in left && 'claim' in step && step.op !== 'correct' && step.op !== 'retire' && step.claim === left.claim && step.scope === 0) ||
          (step.op === 'read' && 'document' in left && step.document === left.document) ||
          (step.op === 'say' && isLeft(step.turn, step.piece)) ||
          ('from' in step && ((step.turn !== undefined && isLeft(step.turn, 0)) || inputs(world, step) !== drawn[i]));
        await teller.take(step, isGone);
      }
      await show();
      return { held: beliefs(world.nodes()), shown };
    });
    const { report } = without;
    if (report.control === 'failed') violated('the control fails', report.limits.slice(6).join('\n'));
    // The slot and value that a claim was said with are not recorded when a correction had put it there before.
    if (report.unknown.some(({ kind, id }) => kind === 'fact' && without.put.includes(id))) {
      if (report.grade !== 'recorded') violated('says what it cannot know', report.grade);
      return;
    }
    const { decided } = without;
    if (JSON.stringify(decided) !== JSON.stringify(never.shown)) violated('decided otherwise', `told without:\n${JSON.stringify(decided, null, 1)}\nnever held:\n${JSON.stringify(never.shown, null, 1)}`);
    if (without.changed !== never.held) violated('differs', `told without:\n${without.changed}\nnever held:\n${never.held}\nrecorded:\n${without.held}`);
  },
});

// ── What may be said of a decision ──────────────────────────────────────────

const SCOPE: MemoryScope = { tenant_id: 't', system_id: 'a', workspace_id: 'w', scope_id: 's' };
const claimOf = (fact: string, scope = SCOPE): NewKnowledgeMemory => ({
  ...scope, fact, normalized_fact: fact, fact_type: 'reference', source: 'manual', confidence: 'high',
});

/** Somebody says something in a turn, and it is heard as a fact. */
async function say(
  adapter: AsyncStorageAdapter,
  origin: string,
  fact: string,
  scope = SCOPE,
  voice: Voice = 'person',
): Promise<{ turn: Ref; fact: Ref }> {
  const { id } = await adapter.insertTurn({ ...scope, session_id: 's', actor: origin, role: 'user', content: fact });
  const statement = { ref: { kind: 'turn', id }, origin, voice, occasion: 's', stance: 'asserted', saidAt: null } as const;
  const { row } = await adapter.runBeliefProgram!(() => admit({ scope, principal: OPERATOR, statement, claim: claimOf(fact, scope), role: 'for' }), scope);
  return { turn: { kind: 'turn', id }, fact: { kind: 'fact', id: row!.id } };
}

async function draw(adapter: AsyncStorageAdapter, fact: string, from: Ref[], scope = SCOPE): Promise<Ref> {
  const { row } = await adapter.runBeliefProgram!(() => derive({ scope, principal: OPERATOR, out: { claim: claimOf(fact, scope) }, from, recipe: 'model' }), scope);
  return { kind: 'fact', id: row!.id };
}

const summaryOf = (summary: string, first = 1, last = first) =>
  ({
    ...SCOPE, session_id: 's', summary, key_entities: ['mysql'], topic_tags: [],
    turn_id_start: first, turn_id_end: last, turn_count: last - first + 1, compaction_trigger: 'manual',
  }) as const;

/** A summary of one line, and what it was drawn from. */
async function line(adapter: AsyncStorageAdapter, text: string, from: Ref[]): Promise<Ref> {
  const { id } = await adapter.insertWorkingMemory(summaryOf(text));
  const part: Ref = { kind: 'summary', id, start: 0, end: text.length };
  await adapter.runBeliefProgram!(() => derive({ scope: SCOPE, principal: OPERATOR, out: { part }, from, recipe: 'model' }), SCOPE);
  return part;
}

async function withStore<T>(driver: StoredDriver, body: (store: Stored) => Promise<T>): Promise<T> {
  const store = await driver.open();
  try {
    return await body(store);
  } finally {
    await store.close();
  }
}

/** The context of a replay in which these answers were given. */
const answering = (ctx: BranchContext, ...receipts: ContextReceipt[]): replays.ReplayContext => ({
  ...ctx,
  receipts: async (after, to) => receipts.filter(({ cut }) => compareTemporalIds(cut, after) > 0 && compareTemporalIds(cut, to) <= 0),
});

const facts = async (view: MemoryView<MemoryContext>): Promise<string[]> => (await view.facts()).items.map((row) => row.fact).sort();
const usesMysql: Decide<MemoryContext> = async (_, view) => ((await facts(view)).includes('uses mysql') ? 'mysql' : 'ask');

// ── Conclusions from conclusions, with a model that words them by what it is given ──

/** People say things, and each next thing is drawn from things that were there before it. */
interface Chain {
  said: number;
  drawn: { as: 'claim' | 'line'; from: number[] }[];
  left: number[];
}

const genChain = (rng: Rng): Chain => {
  const said = 1 + rng.int(4);
  const drawn = Array.from({ length: 1 + rng.int(5) }, (_, i) => ({
    as: rng.pick(['claim', 'claim', 'line'] as const),
    from: [...new Set(Array.from({ length: 1 + rng.int(3) }, () => rng.int(said + i)))],
  }));
  return { said, drawn, left: [...new Set([rng.int(said), rng.int(said)])] };
};

function* shrinkChain(input: Chain): Iterable<Chain> {
  // Only from the end: the others are named by their place.
  if (input.drawn.length > 1) yield { ...input, drawn: input.drawn.slice(0, -1) };
  if (input.left.length > 1) yield { ...input, left: input.left.slice(1) };
  for (const [i, { from }] of input.drawn.entries()) {
    if (from.length < 2) continue;
    for (const one of from) {
      yield { ...input, drawn: input.drawn.map((step, j) => (i === j ? { ...step, from: from.filter((other) => other !== one) } : step)) };
    }
  }
}

/** What the model says, by the name of the step and the texts that it is given. */
const worded = (name: string, texts: string[]): string => `${name} of (${[...texts].sort().join('; ')})`;
const rewording: Rederive = async ({ inputs, recorded }) => worded(recorded.split(' ')[0], inputs.map((input) => input.text));

/** Lives a chain. What is left out was never said, and from nothing nothing is drawn. */
async function liveChain(adapter: AsyncStorageAdapter, { said, drawn }: Chain, unsaid: number[] = []): Promise<Ref[]> {
  const things: ({ ref: Ref; text: string } | null)[] = [];
  const turns: Ref[] = [];
  for (let i = 0; i < said; i += 1) {
    if (unsaid.includes(i)) {
      things.push(null);
      continue;
    }
    const text = `thing${i}`;
    const { turn, fact } = await say(adapter, `person ${i}`, text);
    turns.push(turn);
    things.push({ ref: fact, text });
  }
  for (const [i, { as, from }] of drawn.entries()) {
    const held = from.flatMap((place) => things[place] ?? []);
    const text = worded(`step${i}`, held.map((thing) => thing.text));
    if (held.length === 0) things.push(null);
    else if (as === 'claim') things.push({ ref: await draw(adapter, text, held.map((thing) => thing.ref)), text });
    else things.push({ ref: await line(adapter, text, held.map((thing) => thing.ref)), text });
  }
  return turns;
}

/** What is shown of facts and summaries, by their texts. */
const texts: Decide<MemoryContext> = async (context, view) => ({
  facts: (await view.facts({ limit: 100 })).items.map((row) => `${row.fact}: ${row.knowledge_state}`).sort(),
  lines: [context.workingMemory, ...context.recentSummaries].flatMap((row) => row?.summary ?? []).sort(),
});

const POLICY = { maxRecentSummaries: 20 };

const wordedAnew = (driver: StoredDriver, { replay }: Pick<typeof replays, 'replay'> = replays): Property<Chain> => ({
  name: 'with a model, what is drawn from less is drawn as if the rest had never been said',
  runs: driver.name === 'memory' ? 500 : 100,
  examples: [
    { said: 2, drawn: [{ as: 'claim', from: [0, 1] }, { as: 'claim', from: [2] }], left: [0] },
    // The summary covers what is left out, but its line was drawn from something else.
    { said: 2, drawn: [{ as: 'line', from: [1] }], left: [0] },
    { said: 2, drawn: [{ as: 'line', from: [0, 1] }, { as: 'claim', from: [2, 1] }], left: [0] },
  ],
  generate: genChain,
  shrink: shrinkChain,
  async test(chain) {
    const shown = async (adapter: AsyncStorageAdapter) => {
      const ctx = branchContext(adapter, { scope: SCOPE, contextPolicy: POLICY });
      const view = await createBranch(ctx);
      return JSON.stringify(await texts(await view.getContext('step'), view));
    };
    const never = await withStore(driver, async ({ adapter }) => {
      await liveChain(adapter, chain, chain.left);
      return shown(adapter);
    });
    await withStore(driver, async ({ adapter }) => {
      const turns = await liveChain(adapter, chain);
      const recorded = await shown(adapter);
      const ctx = branchContext(adapter, { scope: SCOPE, contextPolicy: POLICY });
      const replayed = answering(ctx, await receiptNow(ctx, 'step'));
      const without = chain.left.map((i) => turns[i]);
      const report = await replay(replayed, { without, decide: texts, rederive: rewording, samples: 1 });
      const [{ before, after }] = report.decisions;
      if (report.control !== 'reproduced') violated('the control fails', report.limits.join('\n'));
      if (report.unknown.length > 0) violated('something is unknown', JSON.stringify(report.unknown));
      if (JSON.stringify(before) !== recorded) violated('the arm with it differs', `${JSON.stringify(before)}\nrecorded:\n${recorded}`);
      if (JSON.stringify(after) !== never) violated('differs', `${JSON.stringify(after)}\nnever said:\n${never}`);
    });
  },
});

for (const driver of STORES) {
  describe.runIf(driver.enabled)(`replay on ${driver.name}`, () => {
    it('words anew all that follows from what a model words anew', { timeout: TIMEOUT }, () => check(wordedAnew(driver)));

    it('without a source gives what a store has that never held it', { timeout: TIMEOUT }, async () => {
      await check(neverHeld(driver));
    });

    it('tells the cause of a decision from what was only there, and writes nothing', () =>
      withStore(driver, async ({ adapter, digest }) => {
        const cause = await say(adapter, 'ann', 'uses mysql');
        const bystander = await say(adapter, 'bob', 'mysql has a blue logo');
        const ctx = branchContext(adapter, { scope: SCOPE });
        const replayed = answering(ctx, await receiptNow(ctx, 'which database?'));
        const held = await digest();
        const caused = await replays.replay(replayed, { without: [cause.turn], decide: usesMysql });
        expect(caused).toMatchObject({ control: 'reproduced', grade: 'demonstrated', decisions: [{ before: 'mysql', after: 'ask', changed: true }], unknown: [] });
        expect(caused.standings).toEqual([{ ref: cause.fact, before: 'trusted', after: null }]);
        const idle = await replays.replay(replayed, { without: [bystander.turn], decide: usesMysql });
        expect(idle).toMatchObject({ control: 'reproduced', grade: 'recorded', decisions: [{ before: 'mysql', after: 'mysql', changed: false }] });
        expect(await digest()).toBe(held);
      }));

    it('knows that nothing is drawn when all that it was drawn from is gone', () =>
      withStore(driver, async ({ adapter }) => {
        const { turn, fact } = await say(adapter, 'ann', 'uses mysql');
        const drawn = await draw(adapter, 'needs mysql backups', [fact]);
        const ctx = branchContext(adapter, { scope: SCOPE });
        const replayed = answering(ctx, await receiptNow(ctx, 'backups?'));
        const decide: Decide<MemoryContext> = async (_, view) => (await facts(view)).includes('needs mysql backups');
        const report = await replays.replay(replayed, { without: [turn], decide });
        expect(report).toMatchObject({ grade: 'demonstrated', unknown: [], decisions: [{ before: true, after: false }] });
        expect(report.steps).toEqual({ recomputed: 2, reused: 0, skipped: 0 });
        expect(report.standings.map(({ ref }) => ref)).toEqual([fact, drawn]);
        const rederive = vi.fn<Rederive>(async ({ recorded }) => recorded);
        expect(await replays.replay(replayed, { without: [turn], decide, rederive, samples: 5 })).toMatchObject({ grade: 'sampled', arms: { with: { true: 5 }, without: { false: 5 } } });
        for (const [{ inputs }] of rederive.mock.calls) expect(inputs).not.toEqual([]);
      }));

    it('keeps what somebody else said too, and shows the decision only what is left', () =>
      withStore(driver, async ({ adapter }) => {
        const [ann, bob] = [await say(adapter, 'ann', 'uses mysql'), await say(adapter, 'bob', 'uses mysql')];
        const ctx = branchContext(adapter, { scope: SCOPE });
        const replayed = answering(ctx, await receiptNow(ctx, 'which database?'));
        expect(await replays.replay(replayed, { without: [ann.turn], decide: usesMysql })).toMatchObject({ grade: 'recorded', decisions: [{ changed: false }] });
        expect(await replays.replay(replayed, { without: [ann.turn, bob.turn], decide: usesMysql })).toMatchObject({ grade: 'demonstrated', decisions: [{ changed: true }] });
        const turns: Decide<MemoryContext> = (context) => context.activeTurns.map((turn) => turn.id);
        const { decisions } = await replays.replay(replayed, { without: [ann.turn], decide: turns });
        expect(decisions[0]).toMatchObject({ before: [ann.turn.id, bob.turn.id], after: [bob.turn.id] });
      }));

    it('does not count a voice that is left out, though what it said still stands', () =>
      withStore(driver, async ({ adapter }) => {
        const [ann, bob] = [await say(adapter, 'ann', 'uses mysql'), await say(adapter, 'bob', 'uses mysql')];
        const ctx = branchContext(adapter, { scope: SCOPE });
        const replayed = answering(ctx, await receiptNow(ctx, 'which database?'));
        const voices: Decide<MemoryContext> = async (_, view) => (await view.why(ann.fact)).voices;
        const counted: Decide<MemoryContext> = async (_, view) => (await view.facts()).items[0].evidence_count;
        for (const { turn } of [ann, bob]) {
          for (const decide of [voices, counted]) {
            expect(await replays.replay(replayed, { without: [turn], decide })).toMatchObject({ grade: 'demonstrated', decisions: [{ before: 2, after: 1 }] });
          }
        }
      }));

    it('does not know what a model would have drawn from less, unless it is given one', () =>
      withStore(driver, async ({ adapter }) => {
        const [ann, bob] = [await say(adapter, 'ann', 'uses mysql'), await say(adapter, 'bob', 'hosted in dublin')];
        const drawn = await draw(adapter, 'mysql runs in dublin', [ann.fact, bob.fact]);
        const ctx = branchContext(adapter, { scope: SCOPE });
        const replayed = answering(ctx, await receiptNow(ctx, 'where?'));
        const decide: Decide<MemoryContext> = async (_, view) => (await facts(view)).filter((fact) => fact.includes('dublin'));
        const unknown = await replays.replay(replayed, { without: [ann.turn], decide });
        expect(unknown).toMatchObject({ control: 'reproduced', grade: 'recorded', unknown: [drawn] });
        expect(unknown.arms).toBeUndefined();
        expect(unknown.limits.at(-1)).toContain('was not recorded');
        // From nothing nothing is drawn: that is known, as it is when the facts are corrected.
        const both = await replays.replay(replayed, { without: [ann.turn, bob.turn], decide });
        expect(both).toMatchObject({ grade: 'demonstrated', unknown: [] });
        expect(both.standings).toContainEqual(expect.objectContaining({ ref: drawn, after: null }));
        expect(both.limits.join()).not.toContain('What is named as unknown');

        const given: string[][] = [];
        const rederive: Rederive = async ({ inputs, recorded }) => {
          given.push(inputs.map((input) => input.text));
          return inputs.length === 2 ? recorded : 'something runs in dublin';
        };
        const sampled = await replays.replay(replayed, { without: [ann.turn], decide, rederive, samples: 5 });
        const [whole, less] = [['hosted in dublin', 'mysql runs in dublin'], ['hosted in dublin', 'something runs in dublin']].map((held) => JSON.stringify(held));
        expect(sampled).toMatchObject({ grade: 'sampled', unknown: [], arms: { n: 5, with: { [whole]: 5 }, without: { [less]: 5 } } });
        expect(given).toHaveLength(10);
        expect(given).toContainEqual(['hosted in dublin']);
      }));

    it('does not know whether a proposal that was outvoiced would have reached so far, with a model or without', () =>
      withStore(driver, async ({ adapter }) => {
        const [ann, ci] = [await say(adapter, 'ann', 'uses mysql'), await say(adapter, 'ci', 'uses mysql', SCOPE, 'tool')];
        const caller = { scope: normalizeScope(SCOPE), principal: { id: 'bot', voice: 'tool' }, ceiling: 'scope' } as const;
        const wrong = { ref: ann.fact, home: caller.scope, kind: 'wrong', reason: 'no', reach: 'workspace', occasion: 's' } as const;
        const { report } = await adapter.runBeliefProgram!(() => correct(caller, { ...wrong, alike: [] }), SCOPE);
        expect(report.status).toBe('proposed');
        const ctx = branchContext(adapter, { scope: SCOPE });
        const replayed = answering(ctx, await receiptNow(ctx, 'which database?'));
        const voices: Decide<MemoryContext> = async (_, view) => (await view.why(ci.fact)).voices;
        for (const rederive of [undefined, (async ({ recorded }) => recorded) satisfies Rederive]) {
          const told = await replays.replay(replayed, { without: [ann.turn], decide: voices, rederive, samples: 2 });
          expect(told).toMatchObject({ control: 'reproduced', grade: 'recorded', unknown: [ann.fact], decisions: [{ before: 2, after: 1 }] });
        }
      }));

    it('takes only the answers of the time it is asked about', () =>
      withStore(driver, async ({ adapter }) => {
        const ctx = branchContext(adapter, { scope: SCOPE });
        const { turn } = await say(adapter, 'ann', 'uses mysql');
        const first = await receiptNow(ctx, 'first');
        await say(adapter, 'bob', 'hosted in dublin');
        const second = await receiptNow(ctx, 'second');
        const questions = async (range: { from?: Cut; to?: Cut }) =>
          (await replays.replay(answering(ctx, second, first), { without: [turn], decide: usesMysql, ...range })).decisions.map(({ receipt }) => receipt.question);
        expect(await questions({})).toEqual(['first', 'second']);
        expect(await questions({ from: { event: first.cut } })).toEqual(['second']);
        expect(await questions({ to: { event: first.cut } })).toEqual(['first']);
      }));

    it('counts what the caller may not see, and does not find it', () =>
      withStore(driver, async ({ adapter }) => {
        const elsewhere = { ...SCOPE, scope_id: 'other' };
        const { turn, fact } = await say(adapter, 'ann', 'uses mysql');
        const hidden = await draw(adapter, 'secret backups', [fact], elsewhere);
        const report = await replays.replay(answering(branchContext(adapter, { scope: SCOPE })), { without: [turn] });
        expect(report.standings).toEqual([{ ref: fact, before: 'trusted', after: null }]);
        expect(report.limits.at(-1)).toMatch(/^1 thing/);
        expect(JSON.stringify(report)).not.toContain('secret');
        await expect(replays.replay(answering(branchContext(adapter, { scope: SCOPE })), { without: [hidden] })).rejects.toThrow(ResourceNotFoundError);
      }));

    it('shows a model nothing that the caller may not see, and says that something is not known', () =>
      withStore(driver, async ({ adapter }) => {
        const elsewhere = { ...SCOPE, scope_id: 'other' };
        const [mine, too] = [await say(adapter, 'ann', 'uses mysql'), await say(adapter, 'bob', 'hosted in dublin')];
        const secret = await say(adapter, 'eve', 'secret sale in may', elsewhere);
        await draw(adapter, 'mysql runs in dublin', [mine.fact, too.fact]);
        // One hides an input, one only the conclusion.
        await draw(adapter, 'secret end of mysql', [mine.fact, secret.fact], elsewhere);
        await draw(adapter, 'secret move of mysql', [mine.fact, too.fact], elsewhere);
        const ctx = branchContext(adapter, { scope: SCOPE });
        const rederive = vi.fn<Rederive>(async ({ inputs, recorded }) => (inputs.length === 2 ? recorded : 'something runs in dublin'));
        const report = await replays.replay(answering(ctx, await receiptNow(ctx, 'where?')), { without: [mine.turn], decide: (_, view) => facts(view), rederive });
        expect(rederive).toHaveBeenCalled();
        expect(JSON.stringify([rederive.mock.calls, report])).not.toContain('secret');
        expect(report).toMatchObject({ control: 'reproduced', grade: 'sampled', unknown: [], decisions: [{ changed: true }] });
        expect(report.limits.join('\n')).toMatch(/What became of 2 things that this caller may not see is not known/);
      }));

    it('leaves out a thing of any kind, and what hangs on it', () =>
      withStore(driver, async ({ adapter }) => {
        const HERE = normalizeScope(SCOPE);
        const [ann, bob] = [{ actor_kind: 'human', actor_id: 'ann' }, { actor_kind: 'human', actor_id: 'bob' }].map((actor) => ({
          ...{ system_id: null, display_name: null, metadata: null }, ...actor,
        })) as [ActorRef, ActorRef];
        const { turn, fact } = await say(adapter, 'ann', 'uses mysql');
        const other = await say(adapter, 'bob', 'hosted in dublin');
        const summary = await adapter.insertWorkingMemory(summaryOf('ann uses mysql', other.turn.id));
        const item = await adapter.insertWorkItem({ ...SCOPE, session_id: 's', kind: 'objective', title: 'move to mysql' });
        const claim = await adapter.claimWorkItem({ ...HERE, work_item_id: item.id, actor: ann, visibility_class: 'private' });
        const handoff = await adapter.createHandoff({ ...HERE, work_item_id: item.id, from_actor: ann, to_actor: bob, summary: 'yours now', visibility_class: 'private' });
        const playbook = await adapter.insertPlaybook({ ...SCOPE, title: 'mysql', description: '', instructions: 'use mysql', status: 'active' });
        const link = await adapter.insertAssociation({ ...SCOPE, source_kind: 'knowledge', source_id: fact.id, target_kind: 'knowledge', target_id: other.fact.id, association_type: 'supports' });
        const base = branchContext(adapter, { scope: SCOPE });
        const ctx: BranchContext = {
          ...base,
          async openPast(cut, at) {
            const past = await base.openPast(cut, at);
            const contextOf: typeof past.contextOf = async (state, question) => {
              const context = await past.contextOf(state, question);
              const lists = Object.entries(state).filter(([, list]) => Array.isArray(list));
              const rows = lists.map(([name, list]) => [name, (list as { id?: number }[]).map(({ id }) => id)]);
              return Object.assign(context, { rows: Object.fromEntries(rows) });
            };
            return { ...past, contextOf };
          },
        };
        const decide: Decide<MemoryContext> = (context) => (context as MemoryContext & { rows: Record<string, number[]> }).rows;
        const receipt = await receiptNow(ctx, 'mysql');
        const all = {
          turns: [turn.id, other.turn.id], workingMemory: [summary.id], knowledge: [fact.id, other.fact.id], workItems: [item.id],
          workClaims: [claim.id], handoffs: [handoff.id], associations: [link.id], playbooks: [playbook.id],
        };
        const cases: [Ref, Partial<typeof all>][] = [
          [other.turn, { turns: [turn.id], workingMemory: [], knowledge: [fact.id] }],
          [fact, { knowledge: [other.fact.id] }],
          [{ kind: 'summary', id: summary.id }, { workingMemory: [] }],
          [{ kind: 'work_item', id: item.id }, { workItems: [], workClaims: [], handoffs: [] }],
          [{ kind: 'handoff', id: handoff.id }, { handoffs: [] }],
          [{ kind: 'association', id: link.id }, { associations: [] }],
          [{ kind: 'playbook', id: playbook.id }, { playbooks: [] }],
        ];
        for (const [ref, gone] of cases) {
          const report = await replays.replay(answering(ctx, receipt), { without: [ref], decide, samples: 2 });
          expect(report.decisions).toMatchObject([{ control: 'reproduced', before: all, after: { ...all, ...gone }, changed: true }]);
          // Nobody knows what a summary would say of fewer turns.
          const isLost = ref === other.turn;
          expect(report).toMatchObject({ grade: isLost ? 'recorded' : 'demonstrated', unknown: isLost ? [{ kind: 'summary', id: summary.id }] : [] });
        }
        const part = (ref: Ref) => replays.replay(answering(ctx, receipt), { without: [ref], samples: 1 });
        for (const ref of [{ ...fact, start: 0, end: 4 }, { kind: 'work_item', id: item.id, start: 0, end: 4 }, { ...turn, start: 4, end: 4 }, { ...turn, start: 3 }] as Ref[]) {
          await expect(part(ref)).rejects.toThrow(ValidationError);
        }
      }));

    it('leaves out a part of a text, and does not know what was made with a summary that changes', () =>
      withStore(driver, async ({ adapter }) => {
        const { turn } = await say(adapter, 'ann', 'hello');
        const summary = await adapter.insertWorkingMemory(summaryOf('uses mysql, hosted in dublin', turn.id));
        const playbook = await adapter.insertPlaybook({ ...SCOPE, title: 'back up', description: '', instructions: 'dump mysql, then sleep', status: 'active', source_working_memory_id: summary.id });
        const ctx = branchContext(adapter, { scope: SCOPE });
        const replayed = answering(ctx, await receiptNow(ctx, 'back up'));
        const decide: Decide<MemoryContext> = ({ workingMemory, relevantPlaybooks }) => ({
          summary: workingMemory && [workingMemory.summary.trim(), workingMemory.key_entities],
          playbooks: relevantPlaybooks?.map((row) => row.instructions.trim()),
        });
        const before = { summary: ['uses mysql, hosted in dublin', ['mysql']], playbooks: ['dump mysql, then sleep'] };
        const cut = await replays.replay(replayed, { without: [{ kind: 'playbook', id: playbook.id, start: 0, end: 11 }], decide });
        expect(cut).toMatchObject({ grade: 'demonstrated', unknown: [], decisions: [{ before, after: { ...before, playbooks: ['then sleep'] } }] });
        const moved = await replays.replay(replayed, { without: [{ kind: 'summary', id: summary.id, start: 0, end: 11 }], decide });
        expect(moved).toMatchObject({
          grade: 'recorded', unknown: [{ kind: 'playbook', id: playbook.id }],
          decisions: [{ before, after: { summary: ['hosted in dublin', []], playbooks: [] } }],
        });
      }));

    it('does not bring words back through the state of the session', () =>
      withStore(driver, async ({ adapter }) => {
        await say(adapter, 'bob', 'hello');
        const { turn } = await say(adapter, 'ann', 'we are blocked by mysql');
        const state = { currentObjective: null, blockers: ['we are blocked by mysql'], assumptions: [], pendingDecisions: [], activeTools: [], recentOutputs: [] };
        await adapter.upsertSessionState({ ...normalizeScope(SCOPE), session_id: 's', ...state, updatedAt: Math.floor(Date.now() / 1000) + 5 });
        const ctx = branchContext(adapter, { scope: SCOPE });
        const decide: Decide<MemoryContext> = (context) => context.sessionState.blockers;
        const report = await replays.replay(answering(ctx, await receiptNow(ctx, 'mysql')), { without: [turn], decide });
        expect(report).toMatchObject({ grade: 'demonstrated', decisions: [{ before: state.blockers, after: [] }] });
      }));

    it('knows how a fact stands that a model worded anew', () =>
      withStore(driver, async ({ adapter }) => {
        // Drawn from the words themselves, so that it is the first fact there is.
        const words: (SourceInput & { ref: Ref })[] = [];
        for (const [origin, content] of [['ann', 'uses mysql'], ['bob', 'hosted in dublin']]) {
          const { id } = await adapter.insertTurn({ ...SCOPE, session_id: 's', actor: origin, role: 'user', content });
          words.push({ ref: { kind: 'turn', id }, origin, voice: 'person', occasion: 's', stance: 'asserted', saidAt: null });
        }
        const out = { claim: claimOf('mysql runs in dublin') };
        await adapter.runBeliefProgram!(() => derive({ scope: SCOPE, principal: OPERATOR, out, from: words, recipe: 'model' }), SCOPE);
        const ctx = branchContext(adapter, { scope: SCOPE });
        const rederive: Rederive = async ({ inputs, recorded }) => (inputs.length === 2 ? recorded : 'something runs in dublin');
        const decide: Decide<MemoryContext> = async (_, view) => {
          const told = (await view.facts()).items.map(async ({ id, fact }) => [fact, await view.standing({ kind: 'fact', id }), (await view.why({ kind: 'fact', id })).standing]);
          return (await Promise.all(told)).sort();
        };
        const { decisions } = await replays.replay(answering(ctx, await receiptNow(ctx, 'where?')), { without: [words[0].ref], decide, rederive, samples: 5 });
        expect(decisions[0].after).toEqual([['something runs in dublin', 'provisional', 'provisional']]);
      }));

    it('does not know what somebody who rejected a conclusion would say of another wording', () =>
      withStore(driver, async ({ adapter }) => {
        const [ann, bob] = [await say(adapter, 'ann', 'uses mysql'), await say(adapter, 'bob', 'hosted in dublin')];
        const drawn = await draw(adapter, 'mysql runs in dublin', [ann.fact, bob.fact]);
        const ctx = branchContext(adapter, { scope: SCOPE });
        await beliefsOf(adapter, ctx.config).forget(drawn, { reason: 'no' });
        const rederive: Rederive = async ({ inputs, recorded }) => (inputs.length === 2 ? recorded : 'something runs in dublin');
        const report = await replays.replay(answering(ctx, await receiptNow(ctx, 'where?')), { without: [ann.turn], decide: (_, view) => facts(view), rederive });
        expect(report).toMatchObject({ control: 'reproduced', grade: 'recorded', unknown: [drawn] });
      }));

    it('takes no answer again that came before what is left out, and builds each context once', () =>
      withStore(driver, async ({ adapter }) => {
        const base = branchContext(adapter, { scope: SCOPE });
        const built = vi.fn();
        const ctx: BranchContext = {
          ...base,
          async openPast(cut, at) {
            const past = await base.openPast(cut, at);
            return { ...past, contextOf: (state, question) => (built(), past.contextOf(state, question)) };
          },
        };
        await say(adapter, 'bob', 'hosted in dublin');
        // One of them could not be put together again.
        const early = [await receiptNow(base, 'first'), { ...(await receiptNow(base, 'second')), digest: 'of older code' }];
        const { turn } = await say(adapter, 'ann', 'uses mysql');
        const idle = await replays.replay(answering(ctx, ...early), { without: [turn], decide: usesMysql });
        expect(idle).toMatchObject({ control: 'reproduced', grade: 'recorded', decisions: [] });
        expect(idle.limits.join()).toContain('2 of the answers were given before');
        expect(built).not.toHaveBeenCalled();
        const late = await receiptNow(base, 'third');
        const report = await replays.replay(answering(ctx, ...early, late), { without: [turn], decide: usesMysql });
        expect(report).toMatchObject({ control: 'reproduced', grade: 'demonstrated', decisions: [{ receipt: late, changed: true }] });
        expect(built).toHaveBeenCalledTimes(2);
      }));

    it('says of each decision whether it came out as recorded', () =>
      withStore(driver, async ({ adapter }) => {
        const { turn } = await say(adapter, 'ann', 'uses mysql');
        const ctx = branchContext(adapter, { scope: SCOPE });
        const [broke, fine] = [{ ...(await receiptNow(ctx, 'first')), digest: 'of older code' }, await receiptNow(ctx, 'second')];
        const report = await replays.replay(answering(ctx, broke, fine), { without: [turn], decide: usesMysql });
        expect(report).toMatchObject({ control: 'failed', grade: 'coincident', decisions: [{ control: 'failed' }, { control: 'reproduced', changed: true }] });
      }));
  });
}

describe('the control', () => {
  const [MEMORY] = STORES;
  /** Leaves the only cause of a fact out of a decision. */
  const deciding = (decide: Decide<MemoryContext>, { replay }: Pick<typeof replays, 'replay'> = replays, samples?: number, alter = (receipt: ContextReceipt) => receipt) =>
    withStore(MEMORY, async ({ adapter }) => {
      const { turn } = await say(adapter, 'ann', 'uses mysql');
      const ctx = branchContext(adapter, { scope: SCOPE });
      return replay(answering(ctx, alter(await receiptNow(ctx, 'which database?'))), { without: [turn], decide, samples });
    });
  /** A coin that comes up heads once in so many throws, and never in the first ones. */
  const coin = (oneIn: number): Decide<MemoryContext> => {
    let thrown = 0;
    return () => (thrown += 1) % oneIn === 0;
  };
  /** A decision that turns when the first arm has been run. */
  const clock = (after: number): Decide<MemoryContext> => {
    let asked = 0;
    return () => (asked += 1) > after;
  };

  it('fails for a coin, and then nothing is demonstrated', async () => {
    for (const oneIn of [2, 3, 10, 20]) {
      const report = await deciding(coin(oneIn));
      expect(report).toMatchObject({ control: 'failed', grade: 'coincident' });
      expect(report.limits.join()).toContain('did not always come out the same');
    }
    expect(await deciding(usesMysql)).toMatchObject({ control: 'reproduced', grade: 'demonstrated' });
  });

  it('fails when it was the clock that turned, and not memory', async () => {
    for (const after of [19, 20, 21, 39, 40]) expect(await deciding(clock(after))).toMatchObject({ control: 'failed', grade: 'coincident' });
  });

  it('fails when the answer cannot be put together as it was recorded', async () => {
    const report = await deciding(usesMysql, replays, undefined, (receipt) => ({ ...receipt, digest: 'other' }));
    expect(report).toMatchObject({ control: 'failed', grade: 'coincident' });
  });

  it('runs as often as it is told, and says how often', async () => {
    const asked = vi.fn(usesMysql);
    const report = await deciding(asked, replays, 3);
    expect(asked).toHaveBeenCalledTimes(3 + 3 + 1);
    expect(report.limits.join()).toContain('3 times');
    for (const samples of [0, 1.5, -1]) await expect(deciding(usesMysql, replays, samples)).rejects.toThrow(ValidationError);
  });

  it('always lists what cannot be reproduced', async () => {
    const limits = (await deciding(usesMysql)).limits.join(' ');
    for (const word of ['model', 'thinking', 'upgrade', 'code', 'mbeddings']) expect(limits).toContain(word);
  });
});

describe('a difference between the arms', () => {
  const [MEMORY] = STORES;
  /** Whether a model that says heads so often, whatever it is given, passes for one that the source has an effect on. */
  const thrown = (heads: (inputs: number) => number, samples?: number) =>
    withStore(MEMORY, async ({ adapter }) => {
      const [ann, bob] = [await say(adapter, 'ann', 'uses mysql'), await say(adapter, 'bob', 'hosted in dublin')];
      await draw(adapter, 'mysql runs in dublin', [ann.fact, bob.fact]);
      const ctx = branchContext(adapter, { scope: SCOPE });
      const decide: Decide<MemoryContext> = async (_, view) => (await facts(view)).includes('heads');
      const rederive: Rederive = async ({ inputs }) => (Math.random() < heads(inputs.length) ? 'heads' : 'tails');
      return replays.replay(answering(ctx, await receiptNow(ctx, 'where?')), { without: [ann.turn], decide, rederive, samples });
    });

  it('is not made by a coin', { timeout: TIMEOUT }, async () => {
    let found = 0;
    for (let i = 0; i < 200; i += 1) if ((await thrown(() => 0.5)).decisions[0].changed) found += 1;
    // One in 100 is allowed. More than 9 of 200 come once in 10,000 times then.
    expect(found).toBeLessThan(10);
  });

  it('is found when the model heeds what it is given', async () => {
    const report = await thrown((inputs) => (inputs === 2 ? 1 : 0));
    expect(report).toMatchObject({ control: 'reproduced', grade: 'sampled', decisions: [{ changed: true }] });
  });

  it('is not claimed from too few runs', async () => {
    const report = await thrown((inputs) => (inputs === 2 ? 1 : 0), 2);
    expect(report).toMatchObject({ grade: 'recorded', decisions: [{ changed: false }], arms: { with: { true: 2 }, without: { false: 2 } } });
    expect(report.limits.join()).toContain('no more than chance');
  });

  it('is measured as Fisher did', () => {
    expect(replays.chanceOf(5, 0, 5)).toBeCloseTo(2 / 252, 10);
    expect(replays.chanceOf(3, 1, 4)).toBeCloseTo(34 / 70, 10);
    expect(replays.chanceOf(10, 10, 20)).toBeCloseTo(1, 10);
    expect(replays.chanceOf(1000, 0, 1000)).toBeLessThan(1e-300);
  });
});

describe('planted faults', () => {
  const [MEMORY] = STORES;
  const FAULTS: Record<string, Fault> = {
    'words that are left out are heard': ['retell', 'if (this.isLeft(source) || this.isLeft(claim)) return;', ''],
    'a conclusion without one of its premises': ['retell', 'from.length < support.inputs.length && !isRewritten', 'false'],
    'maintenance is forgotten': ['retell', "if (row?.retired_reason !== 'maintenance' || before?.retired_at !== null) continue;", 'continue;'],
    'what waited is never settled': ['retell', 'if (event) at(event).settles = true;', ''],
  };
  it.each(Object.entries(FAULTS))('are found: %s', { timeout: TIMEOUT }, async (_, fault) => {
    const code = await broken<Code>(['replay', 'retell'], [fault]);
    expect(await findFailure({ ...neverHeld(MEMORY, code), maxShrinks: 1 })).not.toBeNull();
  });

  const WITH_A_MODEL: Record<string, Fault> = {
    'what follows from other words is forgotten': ['retell', 'worded.set(out.node_id, node)', 'worded.size'],
    'a model is given the words of then': ['replay', 'text ?? (await textOf(ctx, store, node))', 'await textOf(ctx, store, node)'],
  };
  it.each(Object.entries(WITH_A_MODEL))('are found with a model: %s', { timeout: TIMEOUT }, async (_, fault) => {
    const code = await broken<Code>(['replay', 'retell'], [fault]);
    expect(await findFailure({ ...wordedAnew(MEMORY, code), maxShrinks: 1 })).not.toBeNull();
  });
});
