/** Corrections: what a ruling takes out of memory, what it leaves, and what takes it back. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runBeliefs } from '../adapters/shared/beliefs.js';
import { isBaseVisible } from '../adapters/shared/visibility.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { OPERATOR, REACHES } from '../contracts/belief.js';
import type { CorrectionReport, Principal, Reach, Ref } from '../contracts/belief.js';
import { isMemoryDomainError, ProposalOnlyError, ResourceNotFoundError } from '../contracts/errors.js';
import { normalizeScope } from '../contracts/identity.js';
import { getNativeSyncAdapter } from '../contracts/native-sync.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { admit } from '../core/belief/admit.js';
import * as programs from '../core/belief/correct.js';
import type { Caller, Corrected, Correction } from '../core/belief/correct.js';
import type { Program } from '../core/belief/program.js';
import { createMemoryManager } from '../core/manager.js';
import type { MemoryManager } from '../core/manager.js';
import { difference, MEMORY as IN_MEMORY, openPostgres, POSTGRES_ENABLED, SQLITE } from './property/backends.js';
import type { Backend } from './property/backends.js';
import { broken } from './property/belief-faults.js';
import type { Fault } from './property/belief-faults.js';
import { crosses, genLife } from './property/belief-histories.js';
import type { Life, Step } from './property/belief-histories.js';
import { expectedStandings } from './property/belief-oracle.js';
import { closeStores, DRIVERS, failingAt, FALLBACK, Injected, live, MEMORY, oneAtATime, planted, withFault } from './property/belief-store.js';
import type { Driver, StoreWorld } from './property/belief-store.js';
import { check, dropStretches, findFailure, violated } from './property/kit.js';
import type { Property, Rng } from './property/kit.js';
import { makeScope } from './test-helpers.js';

/** Grows with the number of cases, so that a long run ends in a result. */
const TIMEOUT = Math.max(600_000, 5_000 * Number(process.env.PROPERTY_RUNS ?? 0));
const DAY = 86_400;
const MODEL: Principal = { id: 'planner', voice: 'model' };
const believed = (standing: string): boolean => ['trusted', 'provisional', 'candidate'].includes(standing);

afterAll(closeStores);

// ── Laws over random histories ──────────────────────────────────────────────

type Programs = Pick<typeof programs, 'correct' | 'restore' | 'confirm' | 'proposals'>;
interface Case {
  life: Life;
  reach: Reach;
}

/** Two wordings of what is corrected in these histories, what it is corrected to, and other words for it. */
const [MYSQL, POSTGRES, REWORDED, UNSLOTTED] = [0, 1, 2, 9];
const isMysql = (claim: number): boolean => claim === MYSQL || claim === REWORDED;
const PIECES = ['0 10', '10 20', '5 15', '0 20'];

const oneByOne = (rng: Rng): Life => oneAtATime(genLife(rng, 25)) as Life;
const genCase = (rng: Rng): Case => ({ life: oneByOne(rng), reach: rng.pick(['scope', 'workspace', 'tenant']) });

function* shrinkCase<T extends Case>(input: T): Iterable<T> {
  for (const steps of dropStretches(input.life.steps)) yield { ...input, life: { ...input.life, steps } };
}

const home = (world: StoreWorld, scope = 0) => normalizeScope(world.row(MYSQL, scope));
const callerOf = (world: StoreWorld, principal = OPERATOR, scope = 0, ceiling: Reach = 'tenant'): Caller => ({ scope: home(world, scope), principal, ceiling });

/** Takes a step and looks at what the store holds after it. */
async function take(world: StoreWorld, step: Step): Promise<void> {
  await world.step(step);
  await world.look();
}

/** Runs a correcting program a second later than all before it. */
async function runLater(world: StoreWorld, program: () => Program<Corrected>): Promise<CorrectionReport> {
  world.now += 1;
  vi.setSystemTime(world.now * 1000);
  const { report } = await world.subject.run(program, home(world));
  await world.look();
  return report;
}

const wrong = (world: StoreWorld, ref: Ref, reach: Reach, more: Partial<Correction> = {}): Correction => ({
  ref, home: home(world), kind: 'wrong', to: world.row(POSTGRES).fact, reason: 'wrong', reach, occasion: 's', alike: [], ...more,
});

/** The best standing of each claim and line that is believed, whatever rows hold it. */
function beliefs(world: StoreWorld): string {
  const held = new Map<string, string[]>();
  for (const node of world.nodes()) {
    if (node.kind === 'source' || !believed(node.standing)) continue;
    const about = node.claim_key ?? `${node.ref_kind} ${node.start_offset}`;
    const key = [node.system_id, node.workspace_id, about].join(' / ');
    held.set(key, [...(held.get(key) ?? []), node.standing]);
  }
  const best = (standings: string[]) => ['trusted', 'provisional', 'candidate'].find((standing) => standings.includes(standing));
  return [...held].map(([key, standings]) => `${key}: ${best(standings)}`).sort().join('\n');
}

/**
 * A history that can be told again without a claim. Left out are the steps that would then mean
 * something else: rulings on the claim itself, what names a ruling by its number, rows from before
 * the upgrade, rows for other readers, and one stretch that is read as two values of one slot.
 */
function genRetold(rng: Rng): Case {
  const { life, reach } = genCase(rng);
  const kept = life.steps.flatMap((step): Step[] => {
    if (step.op === 'undo' || step.op === 'approve' || step.op === 'adopt') return [];
    if (step.op === 'rule') return isMysql(step.claim) ? [] : [{ ...step, who: 2 }];
    if (step.op === 'withdraw') return [{ ...step, who: 2 }];
    if (step.op === 'line') return [{ ...step, scope: 0 }];
    return [step.op === 'teach' ? { ...step, visibility: undefined } : step];
  });
  const claim = rng.pick([MYSQL, REWORDED]);
  const said: Step = { op: 'say', turn: rng.int(life.turns.length), piece: rng.int(4), claim, scope: 0, stance: 'asserted', role: 'for' };
  kept.splice(rng.int(kept.length + 1), 0, said);
  const slots = ['db', 'db', 'db', 'host', 'host'];
  const heard = new Map<string, number>();
  const steps = kept.filter((step) => {
    if (step.op !== 'say') return true;
    const place = [step.turn, PIECES[step.piece].split(' ')[0], slots[step.claim] ?? step.claim, step.scope].join();
    if (!heard.has(place)) heard.set(place, step.claim);
    return heard.get(place) === step.claim;
  });
  return { life: { ...life, steps }, reach };
}

/** What a history was when it was lived, for telling it again without the claim. */
interface Lived {
  steps: { step: Step; known: boolean; from: number[] }[];
  /** The stretches and documents that said the claim. */
  turns: { turn: number; piece: number }[];
  documents: number[];
}

async function lived(world: StoreWorld, life: Life, isFalse: (claim: number, scope: number) => boolean): Promise<Lived> {
  const steps: Lived['steps'] = [];
  for (const step of life.steps) {
    const from = 'from' in step ? step.from.filter((claim) => world.ref(claim, step.scope)) : [];
    steps.push({ step, from, known: 'claim' in step && world.ref(step.claim, step.scope) !== null });
    await take(world, step);
  }
  const { nodes, supports } = await world.rows();
  const byId = new Map(nodes.map((node) => [node.node_id, node]));
  const scopes = [0, 1, 2].map((scope) => world.row(MYSQL, scope));
  const words = supports
    .filter(({ role, recipe, out_node }) => {
      const { value_key, system_id, workspace_id } = byId.get(out_node)!;
      const scope = scopes.findIndex((row) => row.system_id === system_id && row.workspace_id === workspace_id);
      return role === 'for' && recipe === null && value_key === 'mysql' && isFalse(MYSQL, scope);
    })
    .flatMap(({ inputs }) => inputs.map((id) => byId.get(id)!))
    .filter((node) => node.standing !== 'rejected');
  return {
    steps,
    turns: words
      .filter(({ ref_kind }) => ref_kind === 'turn')
      .map((node) => ({ turn: node.ref_id - 1, piece: PIECES.indexOf(`${node.start_offset} ${node.end_offset}`) })),
    documents: words.filter(({ ref_kind }) => ref_kind === 'document').map((node) => node.ref_id - 1),
  };
}

let compared = 0;

/** After a correction memory is what it would be had the words never been said, and the correction had. */
const neverSaid = (driver: Driver, { correct }: Programs = programs): Property<Case> => ({
  name: 'corrected is as if never said',
  runs: driver.runs,
  generate: genRetold,
  shrink: shrinkCase,
  async test({ life, reach }) {
    const isFalse = (claim: number, scope: number) =>
      isMysql(claim) && (reach === 'tenant' || scope === 0 || (reach === 'workspace' && scope === 1));
    const corrected = await live(driver, life, async (world) => {
      const before = await lived(world, life, isFalse);
      const ref = world.ref(MYSQL) ?? world.ref(REWORDED);
      if (!ref) return null;
      const report = await runLater(world, () => correct(callerOf(world), wrong(world, ref, reach)));
      const after = beliefs(world);
      const row = (await world.subject.fact(report.replacement!.id))!;
      const now = world.now;
      // Everything old is read once more, as it was and in other words.
      for (const { step } of before.steps) {
        if (step.op !== 'say' && step.op !== 'read' && step.op !== 'derive') continue;
        if (isFalse(step.claim, step.scope)) await take(world, step);
        if (step.op === 'say' && before.turns.some(({ turn, piece }) => turn === step.turn && crosses(piece, step.piece))) {
          await take(world, { ...step, claim: UNSLOTTED, role: 'for', stance: 'asserted' });
        }
      }
      for (const [scope, claim] of [0, 1, 2].flatMap((scope) => [MYSQL, REWORDED, UNSLOTTED].map((claim) => [scope, claim]))) {
        if ((claim === UNSLOTTED || isFalse(claim, scope)) && believed(world.standing(claim, scope) ?? '')) violated('came back', `claim ${claim}`);
      }
      return { before, after, row, now };
    });
    if (!corrected) return;

    const { before, after, row, now } = corrected;
    const isGone = (turn: number, piece: number) => before.turns.some((said) => said.turn === turn && crosses(said.piece, piece));
    const falls = ({ step, from }: Lived['steps'][number]): boolean =>
      ('claim' in step && isFalse(step.claim, step.scope)) ||
      (step.op === 'read' && before.documents.includes(step.document)) ||
      (step.op === 'say' && isGone(step.turn, step.piece)) ||
      ('from' in step && ((step.turn !== undefined && isGone(step.turn, 0)) || from.some((claim) => isFalse(claim, step.scope))));
    const retold = await live(driver, life, async (world) => {
      for (const past of before.steps) {
        if (falls(past)) continue;
        const { step, known, from } = past;
        // Without the words there may be nothing here to rule on or to draw from. Then the two do not compare.
        if (step.op === 'rule' && known && !world.ref(step.claim, step.scope)) return null;
        if ('from' in step && from.some((claim) => !world.ref(claim, step.scope))) return null;
        await take(world, step);
      }
      world.now = now;
      vi.setSystemTime(now * 1000);
      const { fact, slot_key, fact_value, normalized_fact, fact_type } = row;
      const claim = { ...world.row(MYSQL), fact, slot_key, fact_value, normalized_fact, fact_type };
      const statement = { ref: null, origin: OPERATOR.id, voice: OPERATOR.voice, occasion: 's', stance: 'asserted', saidAt: null } as const;
      await world.subject.run(() => admit({ scope: home(world), principal: OPERATOR, statement, claim, role: 'for' }), home(world));
      await world.look();
      return beliefs(world);
    });
    if (retold === null) return;
    compared += 1;
    if (after !== retold) violated('differs', `corrected:\n${after}\nnever said:\n${retold}`);
  },
});

/** Holds what is stored against the oracle, which states the rules apart from the engine. */
async function ruled(world: StoreWorld): Promise<void> {
  const rows = await world.rows();
  const expected = expectedStandings(rows);
  for (const { node_id, kind, claim_key, standing } of rows.nodes) {
    const rule = expected.get(node_id);
    if (rule && rule.standing !== standing) violated('not by the rules', `${kind} ${claim_key}: ${standing}, the rules say ${rule.standing}`);
  }
}

/** The rows that a list of facts would show, by their text and state. */
async function shown(world: StoreWorld): Promise<string[]> {
  const { facts } = await world.rows();
  return facts
    .filter((row) => row.retired_at === null && (row.superseded_by_id ?? null) === null && believed(row.knowledge_state))
    .map((row) => `${row.system_id} ${row.workspace_id} ${row.fact}: ${row.knowledge_state}`);
}

/** A correction made twice is one, and restoring it gives back every standing, voice and row. */
const undone = (driver: Driver, { correct, restore }: Programs = programs): Property<Case> => ({
  name: 'restore gives back what was',
  runs: driver.runs / 2,
  generate: genCase,
  shrink: shrinkCase,
  test: ({ life, reach }) =>
    live(driver, life, async (world) => {
      for (const step of life.steps) await world.step(step);
      await world.look();
      const ref = world.ref(MYSQL) ?? world.ref(3) ?? world.ref(5);
      if (!ref) return;
      const all = () => world.nodes().map((node) => `${node.node_id} ${node.claim_key} ${node.standing} ${node.voice} ${node.voices}`);
      const before = all();
      const listed = await shown(world);
      const caller = callerOf(world);
      const again = () => runLater(world, () => correct(caller, wrong(world, ref, reach)));
      const { rulingId } = await again();
      const after = all();
      await ruled(world);
      const twice = await again();
      if (twice.rulingId !== rulingId || twice.changed.length > 0 || all().join() !== after.join()) violated('twice', all().join('\n'));
      const back = await runLater(world, () => restore(caller, rulingId, 'right after all'));
      const now = all();
      await ruled(world);
      const lost = before.find((node) => !now.includes(node));
      if (lost) violated('not given back', lost);
      const relisted = await shown(world);
      const hidden = listed.find((row) => !relisted.includes(row));
      if (hidden) violated('still hidden', hidden);
      await runLater(world, () => restore(caller, back.rulingId, 'wrong it was'));
      if (all().join() !== after.join()) violated('not corrected again', all().join('\n'));
      await ruled(world);
    }),
});

const TRIES = ['wrong', 'gone', 'changed', 'words', 'restore', 'confirm'] as const;
interface Attempt {
  act: (typeof TRIES)[number];
  claim: number;
  other: number;
  piece: number;
  reach: Reach;
}

const attempts = { applied: 0, proposed: 0, refused: 0 };

/**
 * Whatever a model tries, what people said stands as it did. What they said something else for,
 * so that a claim only rests on their words, may be freed of a denial by a model but does not fall.
 */
const outranked = (driver: Driver, { correct, restore, confirm }: Programs = programs): Property<Case & { tries: Attempt[] }> => ({
  name: 'a model does not overrule people',
  runs: driver === MEMORY ? driver.runs : driver.runs / 2,
  generate(rng) {
    const { life, reach } = genCase(rng);
    // What a model had ruled, it may take back.
    const steps = life.steps.map((step) => (step.op === 'rule' && step.who > 4 ? { ...step, who: 0 } : step));
    const tries = Array.from({ length: 6 }, () => ({
      act: rng.pick(TRIES), claim: rng.int(8), other: rng.int(8), piece: rng.int(4), reach: rng.pick(['scope', 'workspace', 'tenant'] as const),
    }));
    return { life: { ...life, steps }, reach, tries };
  },
  *shrink(input) {
    yield* shrinkCase(input);
    for (const tries of dropStretches(input.tries)) yield { ...input, tries };
  },
  test: ({ life, tries }) =>
    live(driver, life, async (world) => {
      for (const step of life.steps) await world.step(step);
      await world.look();
      const caller = callerOf(world, MODEL);
      const isPeople = (voice: string | null) => voice === 'person' || voice === 'operator';
      for (const { act, claim, other, piece, reach } of tries) {
        const target = act === 'words' ? world.stretch(claim % life.turns.length, piece) : world.ref(claim);
        const isRuling = act === 'restore' || act === 'confirm';
        if (!target && !isRuling) continue;
        const { nodes, supports } = await world.rows();
        const people = new Set(nodes.filter((node) => node.kind === 'source' && node.standing !== 'rejected' && isPeople(node.voice)).map((node) => node.node_id));
        const spoken = new Set(supports.filter(({ role, inputs }) => role === 'for' && inputs.length === 1 && people.has(inputs[0])).map((support) => support.out_node));
        const to = act === 'gone' ? undefined : world.row(other).fact;
        try {
          const { status } = await runLater(world, () => {
            if (act === 'restore') return restore(caller, other + 1, 'no');
            if (act === 'confirm') return confirm(caller, other + 1, 'yes');
            return correct(caller, wrong(world, target!, reach, { kind: act === 'changed' ? 'changed' : 'wrong', to }));
          });
          attempts[status] += 1;
        } catch (error) {
          if (!isMemoryDomainError(error)) throw error;
          attempts.refused += 1;
        }
        await world.look();
        const after = new Map(world.nodes().map((node) => [node.node_id, node.standing]));
        for (const { node_id, kind, claim_key, voice, standing } of nodes) {
          const now = after.get(node_id)!;
          const moved = spoken.has(node_id) ? now !== standing : believed(standing) && !believed(now);
          if (kind !== 'source' && isPeople(voice) && moved) violated('overruled', `${claim_key}: ${standing}, then ${now}`);
        }
      }
    }),
});

const VOICES: Principal[] = [OPERATOR, { id: 'ann', voice: 'person' }, { id: 'eve', voice: 'person' }, { id: 'ci', voice: 'tool' }, { id: 'hash-1', voice: 'document' }, MODEL];
interface Try {
  who: number;
  from: number;
  scope: number;
  ceiling: Reach;
  reach: Reach;
  act: 'wrong' | 'gone' | 'changed' | 'words';
  claim: number;
  other: number;
  piece: number;
}

const proposedBy = new Map<string, number>();

// A tenant-wide ruling binds even in a scope with no local row for the replacement.
const blockedElsewhere: Case & { tries: Try[] } = {
  life: {
    turns: [{ who: 1, at: -2 }, { who: 6, at: -2 }, { who: 3, at: -1 }, { who: 7, at: 2 }, { who: 2, at: 7 }],
    steps: [
      { op: 'say', turn: 4, piece: 3, claim: 0, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'rule', act: 'reject', claim: 0, scope: 0, who: 2, reach: 'tenant' },
    ],
  },
  reach: 'workspace',
  tries: [{ who: 1, from: 2, scope: 2, ceiling: 'workspace', reach: 'scope', act: 'words', claim: 2, other: 0, piece: 1 }],
};

/** Whoever proposes, and from wherever: until it is confirmed everything stands and is listed as before. */
const harmless = (driver: Driver, { correct }: Programs = programs): Property<Case & { tries: Try[] }> => ({
  name: 'a proposal changes nothing',
  examples: [blockedElsewhere],
  runs: driver === MEMORY ? driver.runs / 2 : driver.runs / 3,
  generate: (rng) => ({
    ...genCase(rng),
    tries: Array.from({ length: 6 }, () => ({
      who: rng.int(VOICES.length), from: rng.int(3), scope: rng.chance(0.8) ? 0 : rng.int(3), ceiling: rng.pick(REACHES), reach: rng.pick(REACHES),
      act: rng.pick(['wrong', 'gone', 'changed', 'words'] as const), claim: rng.int(8), other: rng.int(8), piece: rng.int(4),
    })),
  }),
  *shrink(input) {
    yield* shrinkCase(input);
    for (const tries of dropStretches(input.tries)) yield { ...input, tries };
  },
  test: ({ life, tries }) =>
    live(driver, life, async (world) => {
      for (const step of life.steps) await world.step(step);
      await world.look();
      for (const { who, from, scope, ceiling, reach, act, claim, other, piece } of tries) {
        const target = act === 'words' ? world.stretch(claim % life.turns.length, piece) : world.ref(claim, scope);
        if (!target || (act !== 'words' && claim === other)) continue;
        await world.settle();
        await world.look();
        const held = new Map(world.nodes().map((node) => [node.node_id, node]));
        const listed = await shown(world);
        const more = { home: home(world, scope), kind: act === 'changed' ? 'changed' : 'wrong', to: act === 'gone' ? undefined : world.row(other).fact } as const;
        const caller = callerOf(world, VOICES[who], from, ceiling);
        const { status } = await runLater(world, () => correct(caller, wrong(world, target, reach, more)));
        if (life === blockedElsewhere.life) expect(status).toBe('proposed');
        if (status !== 'proposed') continue;
        proposedBy.set(VOICES[who].voice, (proposedBy.get(VOICES[who].voice) ?? 0) + 1);
        for (const node of world.nodes()) {
          const was = held.get(node.node_id);
          const isSame = was ? (['standing', 'voice', 'voices'] as const).every((key) => was[key] === node[key]) : true;
          const isGuess = was !== undefined || node.kind === 'source' || !['trusted', 'provisional'].includes(node.standing);
          if (!isSame || !isGuess) violated('took effect', `${node.claim_key}: ${was?.standing ?? 'new'}, then ${node.standing}`);
        }
        const now = (await shown(world)).filter((row) => !row.endsWith(': candidate'));
        const kept = listed.filter((row) => !row.endsWith(': candidate'));
        if (now.join() !== kept.join()) violated('took effect', `listed ${kept.join()}, then ${now.join()}`);
      }
    }),
});

const OPERATIONS = ['correct', 'confirm', 'restore', 'proposals'] as const;
interface Access {
  operation: (typeof OPERATIONS)[number];
  visibility: 'private' | 'workspace' | 'tenant';
  /** Where the caller is. The claim is in the first scope, the second shares its workspace. */
  from: number;
  ceiling: Reach;
  reach: Reach;
}

/** An operator rules as far as the ceiling lets them, and learns of no ruling on what they may not read. */
const bounded = (driver: Driver, { correct, confirm, restore, proposals }: Programs = programs): Property<Access> => ({
  name: 'nobody rules beyond their ceiling',
  runs: driver.runs / 2,
  generate: (rng) => ({
    operation: rng.pick(OPERATIONS), visibility: rng.pick(['private', 'workspace', 'tenant'] as const), from: rng.int(3), ceiling: rng.pick(REACHES), reach: rng.pick(REACHES),
  }),
  shrink: () => [],
  test: ({ operation, visibility, from, ceiling, reach }) =>
    live(driver, { turns: [], steps: [] }, async (world) => {
      // How far away the caller is: 0 in the scope, 1 in the workspace, 2 in the tenant.
      const reads = from <= ['private', 'workspace', 'tenant'].indexOf(visibility);
      const mayRule = from <= REACHES.indexOf(ceiling) && REACHES.indexOf(reach) <= REACHES.indexOf(ceiling);
      await take(world, { op: 'teach', who: 0, claim: MYSQL, scope: 0, ago: 0, role: 'for', visibility });
      const input = wrong(world, world.ref(MYSQL)!, reach);
      const caller = callerOf(world, OPERATOR, from, ceiling);
      const isUp = () => believed(world.standing(MYSQL)!);
      const attempt = async (program: () => Program<Corrected>) => {
        try {
          return (await runLater(world, program)).status;
        } catch (error) {
          if (error instanceof ResourceNotFoundError) return 'not found';
          if (error instanceof ProposalOnlyError) return 'refused';
          throw error;
        }
      };
      const expected = (beyond: string) => (reads ? (mayRule ? 'applied' : beyond) : 'not found');
      const judge = (got: string, wanted: string) => {
        if (got === wanted) return;
        if (wanted === 'not found') violated('read', `${operation}: ${got}`);
        violated(got === 'applied' ? 'ruled too far' : 'held back', `${operation}: ${got}, not ${wanted}`);
      };
      if (operation === 'correct') {
        // Whether the caller may read the claim is asked before the program.
        if (!reads) return;
        judge(await attempt(() => correct(caller, input)), expected('proposed'));
        if (isUp() === mayRule) violated('ruled too far', 'the claim does not stand as the status says');
        return;
      }
      const by = operation === 'restore' ? OPERATOR : MODEL;
      const { rulingId } = await runLater(world, () => correct(callerOf(world, by), input));
      if (operation === 'proposals') {
        const { items } = await world.subject.run(() => proposals(caller, 10), home(world));
        if (items.some(({ id }) => id === rulingId) !== reads) violated('read', `the list has ${items.length}`);
        return;
      }
      const before = isUp();
      const program = operation === 'confirm' ? confirm : restore;
      const got = await attempt(() => program(caller, rulingId, 'r'));
      judge(got, expected(operation === 'confirm' ? 'refused' : 'proposed'));
      if ((isUp() !== before) !== (got === 'applied')) violated('ruled too far', 'the claim does not stand as the status says');
    }),
});

/** Everything in a report that names something. */
function refsIn(value: unknown): Ref[] {
  if (value === null || typeof value !== 'object') return [];
  const own = 'kind' in value && 'id' in value ? [value as Ref] : [];
  return [...own, ...Object.values(value).flatMap(refsIn)];
}

/** A report names what its reader may read, and counts the rest. */
const discreet = (driver: Driver, { correct, restore }: Programs = programs): Property<Case & { from: number }> => ({
  name: 'a report names nothing hidden',
  runs: driver.runs / 2,
  generate: (rng) => ({ ...genCase(rng), from: rng.int(3) }),
  shrink: shrinkCase,
  test: ({ life, reach, from }) =>
    live(driver, life, async (world) => {
      for (const step of life.steps) await world.step(step);
      await world.look();
      const ref = world.ref(MYSQL, from) ?? world.ref(3, from) ?? world.ref(5, from);
      if (!ref) return;
      const caller = callerOf(world, OPERATOR, from);
      const holds = async (report: CorrectionReport) => {
        const { nodes, rulings } = await world.rows();
        for (const { kind, id, start = -1, end = -1 } of refsIn(report)) {
          // Who may read a fact is said by its claim, not by each statement of it.
          const there = nodes.filter(
            (node) => node.ref_kind === kind && node.ref_id === id && node.start_offset === start && node.end_offset === end && (kind !== 'fact' || node.kind === 'claim'),
          );
          const hidden = there.find((node) => !isBaseVisible(kind === 'turn' || kind === 'document' ? 'private' : node.visibility_class, node, caller.scope));
          if (hidden) violated('told', `${kind} ${id}`);
        }
        const { event_id: event } = rulings.find((ruling) => ruling.ruling_id === report.rulingId)!;
        const taken = rulings.filter((ruling) => ruling.event_id === event && ruling.act === 'withdraw').length;
        if (report.withdrawn.length + report.unseen.withdrawn !== taken) violated('not counted', `${taken} withdrawn`);
      };
      const report = await runLater(world, () => correct(caller, wrong(world, ref, reach, { home: home(world, from) })));
      await holds(report);
      await holds(await runLater(world, () => restore(caller, report.rulingId, 'right after all')));
    }),
});

/** Of a sentence with one false half the other half stands as it did. */
const halves = (driver: Driver, { correct }: Programs = programs): Property<Life> => ({
  name: 'the true half survives',
  runs: 200,
  generate: (rng) => ({
    turns: Array.from({ length: 1 + rng.int(4) }, () => ({ who: rng.int(7), at: rng.int(8) })),
    steps: Array.from({ length: 1 + rng.int(4) }, () => 3 + rng.int(5)).flatMap((claim, i, { length }): Step[] => {
      const half = { op: 'say', turn: i % length, scope: 0, stance: 'asserted', role: 'for' } as const;
      return [{ ...half, piece: 0, claim: MYSQL }, { ...half, piece: 1, claim }];
    }),
  }),
  shrink: () => [],
  test: ({ turns, steps }) => {
    // One sentence per turn at least, so that no turn says the claim outside a compound.
    const life = { turns, steps: steps.map((step) => ('turn' in step ? { ...step, turn: step.turn! % turns.length } : step)) as Step[] };
    return live(driver, life, async (world) => {
      for (const step of life.steps) await world.step(step);
      await world.look();
      const others = () => world.nodes().filter((node) => node.kind === 'claim' && node.value_key !== 'mysql' && node.slot_key !== 'db').map((node) => `${node.claim_key} ${node.standing}`);
      const before = others();
      await runLater(world, () => correct(callerOf(world), wrong(world, world.ref(MYSQL)!, 'scope')));
      if (others().join() !== before.join()) violated('the true half fell', `${before.join()}, then ${others().join()}`);
      if (world.standing(MYSQL) !== 'rejected') violated('the false half stands', world.standing(MYSQL));
    });
  },
});

/** A correction that fails at any request has changed nothing, and can be made again. */
const allOrNothing = (driver: Driver): Property<Case> => ({
  name: 'a failed correction changes nothing',
  runs: 25,
  generate: (rng) => {
    const { life, reach } = genCase(rng);
    return { life: { ...life, steps: life.steps.slice(-12) }, reach };
  },
  shrink: shrinkCase,
  test: ({ life, reach }) =>
    live(driver, life, async (world) => {
      for (const step of life.steps) await world.step(step);
      await world.look();
      await world.settle();
      await world.look();
      const ref = world.ref(MYSQL) ?? world.ref(3) ?? world.ref(5);
      if (!ref) return;
      const program = () => programs.correct(callerOf(world), wrong(world, ref, reach));
      const before = await world.dump();
      for (let at = 0; ; at += 1) {
        const status = await runLater(world, () => failingAt(at)(program())).then((report) => report.status, (error: unknown) => {
          if (error instanceof Injected) return 'failed';
          throw error;
        });
        if (status !== 'failed') {
          const [claim] = world.nodes().filter((node) => node.kind === 'claim' && node.ref_id === ref.id);
          if (at < 5 || status !== 'applied' || believed(claim.standing)) violated('no retry', `after ${at} requests`);
          return;
        }
        const differing = difference({ ...before }, { ...(await world.dump()) });
        if (differing) violated('half done', `request ${at}: ${differing.path}`);
      }
    }),
});

describe.each([...DRIVERS, FALLBACK])('laws of corrections on $name', { timeout: TIMEOUT }, (driver) => {
  const law = it.runIf(driver.enabled);

  law('a correction leaves what there would be without the words, and reading them again brings nothing back', async () => {
    compared = 0;
    await check(neverSaid(driver));
    console.info(`${compared} histories told again`);
    expect(compared).toBeGreaterThan(0);
  });
  law('restore gives back the exact standings, and twice is once', () => check(undone(driver)));
  law('a model cannot change the standing of what people support', async () => {
    Object.assign(attempts, { applied: 0, proposed: 0, refused: 0 });
    await check(outranked(driver));
    console.info(JSON.stringify(attempts));
    expect(attempts.proposed).toBeGreaterThan(0);
  });
  law('a proposal by any voice from anywhere changes nothing', async () => {
    proposedBy.clear();
    await check(harmless(driver));
    console.info(JSON.stringify([...proposedBy]));
    expect(proposedBy.get('person')).toBeGreaterThan(0);
  });
  law('nobody rules beyond their ceiling or reads a ruling on what is hidden', () => check(bounded(driver)));
  law('a report names nothing that its reader may not read', () => check(discreet(driver)));
  law('in 200 compound sentences the true half stands', () => check(halves(driver)));
  law('a failure at any request leaves the store as it was', () => check(allOrNothing(driver)));
});

describe('planted faults', { timeout: TIMEOUT }, () => {
  const FAULTS: Record<string, [find: (faulty: Programs) => Promise<{ kind: string } | null>, kind: string, fault: Fault]> = {
    'the words are not withdrawn': [(faulty) => findFailure(neverSaid(MEMORY, faulty)), 'came back', ['correct', 'withdrawWords(draft, caller, ruling, said);', '']],
    'the whole sentence is withdrawn': [(faulty) => findFailure(halves(MEMORY, faulty)), 'the true half fell', ['stand', 'return whole || (node.start_offset < end && start < node.end_offset);', 'return true;']],
    'the replacement outlives a restore': [(faulty) => findFailure(undone(MEMORY, faulty)), 'not given back', ['correct', 'of said) {', 'of said.slice(said.length)) {']],
    'a second correction rules again': [(faulty) => findFailure(undone(MEMORY, faulty)), 'twice', ['correct', 'if (!ruling) {', 'if (ruling || !ruling) {']],
    'a lower voice takes the slot': [(faulty) => findFailure(outranked(MEMORY, faulty)), 'overruled', ['stand', '(holder.word.rank >= best ||', '(true ||']],
    'a proposal is said at once': [(faulty) => findFailure(harmless(MEMORY, faulty)), 'took effect', ['correct', "ruling.act === 'propose' ? suggest : sayAs", 'sayAs']],
    'the ceiling is not asked for': [(faulty) => findFailure(bounded(MEMORY, faulty)), 'ruled too far', ['correct', 'REACHES.indexOf(reach) <= REACHES.indexOf(ceiling) &&\n  matchesScopeLevel(home, scope, ceiling);', 'true;']],
    'confirm does not ask for the ceiling': [(faulty) => findFailure(bounded(MEMORY, faulty)), 'ruled too far', ['correct', 'if (!mayRule(caller, proposal.home_scope, proposal.reach)) {', 'if (!caller) {']],
    'anybody reads a ruling': [(faulty) => findFailure(bounded(MEMORY, faulty)), 'read', ['correct', 'if (!mayRead(caller, ruling, nodes)) throw noRuling(id);', '']],
    'withdrawn words are named to all': [(faulty) => findFailure(discreet(MEMORY, faulty)), 'told', ['report', 'about.every((node) => isSeen(node, scope))', 'about.every(() => true)']],
  };

  it.each(Object.entries(FAULTS))('are found: %s', async (_, [find, kind, fault]) => {
    const faulty = await broken<Programs>(['correct'], [fault]);
    expect(await find(faulty)).toMatchObject({ kind });
  });
  it('are found: a store that does not show a restored fact again', async () => {
    // The row that was made for a fact whose old one stayed hidden is hidden as well.
    const forgetful = planted(FALLBACK, (subject) => ({
      ...subject,
      async fact(id) {
        const row = await subject.fact(id);
        for (let old = 1; old < id; old += 1) {
          const was = await subject.fact(old);
          if (was?.superseded_by_id === id && was.fact === row?.fact) return { ...row, retired_at: 1 };
        }
        return row;
      },
    }));
    expect(await findFailure(undone(forgetful))).toMatchObject({ kind: 'still hidden' });
  });
  it('are found: a store that keeps half a correction', async () => {
    expect(await findFailure(allOrNothing(withFault(MEMORY)))).toMatchObject({ kind: 'half done' });
  });
});

// ── The capability ──────────────────────────────────────────────────────────

const HERE = normalizeScope(makeScope());
const WAS = 'The database is MySQL';
const IS = 'The database is PostgreSQL';

describe.each(['memory', 'sqlite', 'postgres', 'fallback'])('memory.belief on %s', { timeout: 60_000 }, (name) => {
  const isPostgres = name === 'postgres';
  if (isPostgres && !(POSTGRES_ENABLED && DRIVERS.some((driver) => driver.name === name && driver.enabled))) {
    return void it.skip('needs POSTGRES_TEST_URL and a belief store');
  }
  let postgres: Awaited<ReturnType<typeof openPostgres>>;
  let store: AsyncStorageAdapter;
  let memory: MemoryManager;

  const manage = (scope: MemoryScope = HERE): MemoryManager =>
    createMemoryManager({
      asyncAdapter: store, scope, sessionId: 's', autoCompact: false, closeAdapter: false,
      summarizer: async () => ({ summary: 'said', key_entities: [], topic_tags: [] }),
    });
  const learn = (fact: string, more: Partial<KnowledgeMemory> = {}) =>
    store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'reference', source: 'user_stated', confidence: 'high', slot_key: 'db', fact_value: /\w+$/.exec(fact)![0], ...more });
  const refTo = ({ id }: { id: number }): Ref => ({ kind: 'fact', id });
  const active = async () => (await store.getActiveKnowledgeMemory(HERE)).map(({ fact }) => fact).sort();
  /** Everything a correction could have written. */
  const written = async () => {
    // The first program of all gives the rows that are there their nodes, and logs that it did.
    await store.runBeliefProgram?.(function* () {}, HERE);
    const { items } = await memory.belief.proposals();
    const { events } = await store.listMemoryEvents(HERE, { limit: 200 });
    const facts = await Promise.all(Array.from({ length: 8 }, (_, i) => store.getKnowledgeMemoryById(i + 1)));
    return { items, events, facts };
  };
  /** Past the second that is running, which Postgres reads from its own clock. */
  const pass = async (seconds = 2) => {
    if (isPostgres) await new Promise((resolve) => setTimeout(resolve, 2_050));
    else vi.setSystemTime(Date.now() + seconds * 1000);
  };

  beforeEach(async () => {
    if (!isPostgres) vi.useFakeTimers({ toFake: ['Date'], now: 1_900_000_000_000 });
    if (isPostgres) store = (await (postgres ??= await openPostgres()).open()) as AsyncStorageAdapter;
    else store = wrapSyncAdapter((name === 'sqlite' ? (SQLITE as Backend) : IN_MEMORY).open() as StorageAdapter);
    if (name === 'fallback') store = wrapSyncAdapter(Object.assign(getNativeSyncAdapter(store)!, { runBeliefProgram: undefined }));
    memory = manage();
  });
  afterEach(() => void vi.useRealTimers());
  afterAll(async () => postgres?.close());

  it('takes a wrong claim out of every list and puts the right one in its place', async () => {
    const fact = await learn(WAS);
    await learn('MySQL backups run nightly', { slot_key: null, fact_value: null });
    await pass();
    const report = await memory.belief.correct(refTo(fact), { kind: 'wrong', to: IS, reason: 'misheard' });
    expect(report).toMatchObject({ status: 'applied', hidden: [refTo(fact)], lookalikes: [{ ref: { kind: 'fact', id: 2 }, match: 'text' }] });
    expect(await active()).toEqual(['MySQL backups run nightly', IS]);
    expect(await store.getKnowledgeMemoryById(fact.id)).toMatchObject({
      // The public methods, which is all that the last store has, keep the reason only here.
      dispute_reason: 'misheard', retired_reason: name === 'fallback' ? 'maintenance' : 'misheard',
    });
    expect(await store.getKnowledgeMemoryById(report.replacement!.id)).toMatchObject({ slot_key: 'db', knowledge_state: 'trusted' });
  });

  it('forgets a claim without another in its place, and gives it back', async () => {
    const fact = await learn(WAS);
    await pass();
    const { rulingId, replacement } = await memory.belief.forget(refTo(fact), { reason: 'private' });
    expect([replacement, await active()]).toEqual([null, []]);
    await pass();
    const { restored } = await memory.belief.restore(rulingId, { reason: 'needed' });
    // A store that cannot show the row again has another for it, and names that one.
    if (name !== 'fallback') expect(restored).toEqual([refTo(fact)]);
    expect(await store.getActiveKnowledgeMemory(HERE)).toMatchObject([{ id: restored[0].id, fact: WAS }]);
    expect(await active()).toEqual([WAS]);
  });

  it('keeps the old value as the answer for the time before a change', async () => {
    const fact = await learn(WAS);
    await pass(3 * DAY);
    const since = Math.floor(Date.now() / 1000) - 1;
    const report = await memory.belief.correct(refTo(fact), { kind: 'changed', to: IS, since, reason: 'moved' });
    await pass();
    expect(await active()).toEqual([IS]);
    expect(await store.getKnowledgeMemoryById(fact.id)).toMatchObject({
      knowledge_state: 'superseded', superseded_by_id: report.replacement!.id, disputed_at: null, retired_at: null,
    });
    expect(await store.getKnowledgeMemoryById(report.replacement!.id)).toMatchObject({ valid_from: since });
    const { knowledge } = await memory.temporal.getStateAt(since - 1);
    expect(knowledge.map((held) => [held.fact, held.knowledge_state])).toEqual([[WAS, fact.knowledge_state]]);
  });

  it("holds a model's correction back until a person confirms it", async () => {
    const fact = await learn(WAS);
    await pass();
    const bot = memory.belief.as(MODEL);
    const proposal = await bot.correct(refTo(fact), { kind: 'wrong', to: IS, reason: 'the config says so' });
    expect(proposal).toMatchObject({ status: 'proposed', labelled: [refTo(fact)], hidden: [] });
    expect((await memory.belief.proposals()).items).toMatchObject([
      { id: proposal.rulingId, act: 'propose', proposes: 'reject', by: MODEL, ref: refTo(fact), replacement: proposal.replacement },
    ]);
    expect(await store.getKnowledgeMemoryById(fact.id)).toMatchObject({ knowledge_state: fact.knowledge_state, retired_at: null });
    await expect(bot.confirm(proposal.rulingId, { reason: 'I am sure' })).rejects.toThrow();

    await pass();
    await memory.belief.as({ id: 'ann', voice: 'person' }).confirm(proposal.rulingId, { reason: 'yes' });
    expect(await active()).toEqual([IS]);
    expect((await memory.belief.proposals()).items).toEqual([]);
    await expect(memory.belief.confirm(proposal.rulingId, { reason: 'again' })).rejects.toThrow('has been decided');
  });

  it('confirms a proposal whose claim was turned down in the meantime', async () => {
    const fact = await learn(WAS);
    await pass();
    const { rulingId, replacement } = await memory.belief.as(MODEL).correct(refTo(fact), { kind: 'wrong', to: IS, reason: 'config' });
    await memory.belief.forget(replacement!, { reason: 'not sure' });
    await pass();
    const report = await memory.belief.confirm(rulingId, { reason: 'sure now' });
    expect(await active()).toEqual([IS]);
    expect(await store.getKnowledgeMemoryById(report.replacement!.id)).toMatchObject({ retired_at: null, knowledge_state: 'trusted' });
    await pass();
    await memory.belief.restore(report.rulingId, { reason: 'no' });
    expect(await active()).toEqual([WAS]);
  });

  it.each([
    ['wrong', { kind: 'wrong', to: IS, reason: 'r' }, OPERATOR],
    ['changed', { kind: 'changed', to: IS, reason: 'r' }, OPERATOR],
    ['gone', { kind: 'changed', reason: 'r' }, OPERATOR],
    ['proposed', { kind: 'wrong', to: IS, reason: 'r' }, MODEL],
  ] as const)('a dry run reports the same and writes nothing: %s', async (_, options, principal) => {
    const fact = await learn(WAS);
    await learn('MySQL backups run nightly', { slot_key: null, fact_value: null });
    await pass();
    const before = await written();
    const { belief } = memory;
    const dry = await belief.as(principal).correct(refTo(fact), { ...options, dryRun: true });
    expect(await written()).toEqual(before);
    const real = await belief.as(principal).correct(refTo(fact), options);
    // A sequence does not take back the ids that a dry run had.
    const shown = (report: CorrectionReport) => (isPostgres ? JSON.stringify(report).replace(/"(id|rulingId)":\d+/g, '') : report);
    expect(shown(dry)).toEqual(shown(real));
    expect(await written()).not.toEqual(before);
  });

  it.runIf(name === 'fallback')('refuses a dry run on a store that could not take it back', async () => {
    const fact = await learn(WAS);
    // A copy of the wrapper has no adapter behind it that could roll back.
    store = { ...store };
    await expect(manage().belief.correct(refTo(fact), { kind: 'wrong', to: IS, reason: 'r', dryRun: true })).rejects.toThrow('cannot roll back');
    expect(await active()).toEqual([WAS]);
  });

  it.each([['applied', OPERATOR], ['proposed', MODEL]] as const)('a correction made twice writes nothing more: %s', async (status, principal) => {
    const fact = await learn(WAS);
    await pass();
    const again = () => memory.belief.as(principal).correct(refTo(fact), { kind: 'wrong', to: IS, reason: 'r' });
    const { rulingId } = await again();
    const before = await written();
    await pass();
    expect(await again()).toMatchObject({ status, rulingId, changed: [] });
    expect(await written()).toEqual(before);
  });

  it('counts a match that the caller may not read and does not name it', async () => {
    const fact = await learn(WAS);
    const there = normalizeScope(makeScope({ scope_id: 'elsewhere' }));
    const said = { ref: null, origin: 'bob', voice: 'person', occasion: null, stance: 'asserted', saidAt: null } as const;
    const claim = { ...there, fact: WAS, fact_type: 'reference', source: 'user_stated', confidence: 'high', slot_key: 'db', fact_value: 'MySQL' } as const;
    const { row } = await runBeliefs(store, () => admit({ scope: there, principal: OPERATOR, statement: said, claim, role: 'for' }), there);
    const hidden = row!;
    await pass();
    const report = await memory.belief.correct(refTo(fact), { kind: 'wrong', to: IS, reason: 'misheard' });
    expect(report.unseen).toEqual({ changed: 0, withdrawn: 0, survived: 0, lookalikes: 1 });
    expect(report.lookalikes).toEqual([]);
    expect(JSON.stringify(report)).not.toContain(`"id":${hidden.id}}`);
    const denied = await memory.belief.forget(refTo(hidden), { reason: 'r' }).catch((error: Error) => error.message);
    const missing = await memory.belief.forget(refTo({ id: 999 }), { reason: 'r' }).catch((error: Error) => error.message);
    expect(denied).toBe(String(missing).replace('999', String(hidden.id)));
  });

  const NEXT_DOOR = normalizeScope(makeScope({ scope_id: 'next-door' }));

  it('counts the private words of another scope that a wide correction withdraws', async () => {
    const turn = await store.insertTurn({ ...NEXT_DOOR, session_id: 'x', actor: 'bob', role: 'user', content: WAS });
    const claim = { ...NEXT_DOOR, fact: WAS, fact_type: 'reference', source: 'user_stated', confidence: 'high', slot_key: 'db', fact_value: 'MySQL', visibility_class: 'workspace' } as const;
    const statement = { turnId: turn.id, start: 0, end: 21, claimStart: 0, claimEnd: 21, text: WAS, alsoSays: [], stance: 'asserted', speaker: 'bob', voice: 'person', occasion: 'x', saidAt: turn.created_at, subject: null, slotKey: 'db', valueKey: 'mysql' } as const;
    const { row } = await runBeliefs(store, () => admit({ scope: NEXT_DOOR, principal: OPERATOR, statement, claim, role: 'for' }), NEXT_DOOR);
    const fact = await learn(WAS);
    await pass();
    const report = await memory.belief.correct(refTo(fact), { kind: 'wrong', to: IS, reason: 'misheard', reach: 'tenant' });
    // The claim is shown to the workspace, the turn that it was said in is not.
    expect(report.hidden).toContainEqual(refTo(row!));
    expect([report.withdrawn, report.unseen.withdrawn]).toEqual([[], 1]);
    expect(JSON.stringify(report)).not.toContain('"turn"');
  });

  it('gives a neighbour no more than its ceiling', async () => {
    const [shared, secret] = [await learn(WAS, { visibility_class: 'workspace' }), await learn('The salary is 5', { slot_key: null })];
    const ann: Principal = { id: 'ann', voice: 'person' };
    const { belief } = manage(NEXT_DOOR);
    const context = async () => (await memory.getContext('database')).relevantKnowledge.map(({ fact, knowledge_state: state }) => `${fact}: ${state}`).sort();
    await pass();
    const before = await context();
    // `as` without a ceiling rules in its own scope only.
    const near = belief.as(ann);
    const proposal = await near.correct(refTo(shared), { kind: 'wrong', to: IS, reason: 'r' });
    expect(proposal.status).toBe('proposed');
    expect((await near.forget(refTo(shared), { reason: 'r' })).status).toBe('proposed');
    expect((await belief.as(ann, 'workspace').forget(refTo(shared), { reason: 'r', reach: 'tenant' })).status).toBe('proposed');
    expect(await context()).toEqual(before);
    expect((await store.getKnowledgeMemoryById(proposal.replacement!.id))!.knowledge_state).not.toBe('trusted');
    await expect(near.confirm(proposal.rulingId, { reason: 'r' })).rejects.toThrow('goes further');

    // A ruling on what the neighbour may not read is not there for it.
    const hidden = await memory.belief.as(MODEL).forget(refTo(secret), { reason: 'secret' });
    const ids = async (list = near.proposals()) => (await list).items.map(({ id }) => id);
    expect(await ids()).not.toContain(hidden.rulingId);
    expect(await ids(memory.belief.proposals())).toContain(hidden.rulingId);
    for (const take of [near.confirm, near.restore, belief.confirm, belief.restore]) {
      await expect(take(hidden.rulingId, { reason: 'r' })).rejects.toThrow(`there is no ruling ${hidden.rulingId}`);
    }

    await pass();
    expect((await belief.as(ann, 'workspace').confirm(proposal.rulingId, { reason: 'r' })).status).toBe('applied');
    expect((await context()).some((line) => line.startsWith(WAS))).toBe(false);
    expect(await active()).toContain(IS);
  });

  it('a person does not say something in the place of an operator', async () => {
    const said = { ref: null, origin: OPERATOR.id, voice: OPERATOR.voice, occasion: null, stance: 'asserted', saidAt: null } as const;
    const claim = { ...HERE, fact: 'The budget is 5', fact_type: 'reference', source: 'manual', confidence: 'high' } as const;
    const { row } = await runBeliefs(store, () => admit({ scope: HERE, principal: OPERATOR, statement: said, claim, role: 'for' }), HERE);
    await pass();
    const report = await memory.belief.as({ id: 'ann', voice: 'person' }).correct(refTo(row!), { kind: 'wrong', to: 'The budget is 6', reason: 'r' });
    expect(report.status).toBe('proposed');
    expect((await store.getKnowledgeMemoryById(report.replacement!.id))!.knowledge_state).toBe('candidate');
    expect((await store.getKnowledgeMemoryById(row!.id))!.knowledge_state).toBe('trusted');
  });

  it('names what an earlier correction of the same claim had put in its place', async () => {
    const fact = await learn('The port is 80', { slot_key: null });
    await pass();
    const first = await memory.belief.correct(refTo(fact), { kind: 'wrong', to: 'The port is 81', reason: 'r' });
    await pass();
    const second = await memory.belief.correct(refTo(fact), { kind: 'wrong', to: 'The port is 82', reason: 'r' });
    expect(second.lookalikes).toEqual([{ ref: first.replacement, match: 'earlier_correction' }]);
  });

  it.each([
    [{ kind: 'wrong', reason: ' ' }],
    [{ kind: 'wrong', to: IS, since: 5, reason: 'r' }],
    [{ kind: 'changed', to: IS, since: 9_999_999_999, reason: 'r' }],
    [{ kind: 'changed', since: 5, reason: 'r' }],
    [{ kind: 'wrong', to: WAS, reason: 'r' }],
  ] as const)('refuses what makes no sense: %j', async (options) => {
    const fact = await learn(WAS);
    await expect(memory.belief.correct(refTo(fact), options)).rejects.toThrow();
    expect(await active()).toEqual([WAS]);
  });
});
