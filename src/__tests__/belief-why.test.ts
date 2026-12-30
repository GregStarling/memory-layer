/** Why something is believed, since when, and what rests on it: held against brute force, on every store. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { referee } from '../../evals/causality/referee.mjs';
import { migratePostgres } from '../adapters/postgres/migrations.js';
import { runBeliefs } from '../adapters/shared/beliefs.js';
import { isBaseVisible } from '../adapters/shared/visibility.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { OPERATOR } from '../contracts/belief.js';
import type { BeliefNode, BeliefSupport, Dependents, Ref, Standing, Witness } from '../contracts/belief.js';
import { ResourceNotFoundError, ValidationError } from '../contracts/errors.js';
import { normalizeScope } from '../contracts/identity.js';
import type { MemoryScope } from '../contracts/identity.js';
import { getNativeSyncAdapter } from '../contracts/native-sync.js';
import type { Statement } from '../contracts/statement.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { MemoryEventRecord } from '../contracts/temporal.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { admit, derive } from '../core/belief/admit.js';
import type { Program } from '../core/belief/program.js';
import * as programs from '../core/belief/why.js';
import { createMemoryManager } from '../core/manager.js';
import type { MemoryManager } from '../core/manager.js';
import { backTo510 } from './helpers/postgres-5.1.0.js';
import { MEMORY as IN_MEMORY, openPostgres, POSTGRES_ENABLED, SQLITE } from './property/backends.js';
import type { Backend } from './property/backends.js';
import { broken } from './property/belief-faults.js';
import type { Fault } from './property/belief-faults.js';
import { genLife, hasLoop, World } from './property/belief-histories.js';
import { expectedStandings } from './property/belief-oracle.js';
import type { Rows } from './property/belief-oracle.js';
import { closeStores, DRIVERS, engine, genStoreLife, live, oneAtATime, shrinkStoreLife } from './property/belief-store.js';
import type { Driver, StoreLife } from './property/belief-store.js';
import { check, findFailure, violated } from './property/kit.js';
import type { MaybePromise, Property, Rng } from './property/kit.js';
import { turnInto510 } from './sqlite-old-files.js';
import { makeScope } from './test-helpers.js';

type Programs = typeof programs;
type Ask = <T>(program: () => Program<T>) => MaybePromise<T>;

const TIMEOUT = Math.max(600_000, 100 * Number(process.env.PROPERTY_RUNS ?? 0));

afterAll(closeStores);

// ── The oracle ──────────────────────────────────────────────────────────────

const believed = (standing: Standing): boolean => ['trusted', 'provisional', 'candidate'].includes(standing);
const isWords = ({ kind }: BeliefNode): boolean => kind === 'source';
/** Said by a row that no program wrote: nobody knows whose words it holds. */
const isStandIn = (node: BeliefNode): boolean => node.carried_state !== null;

const upTo = ({ nodes, supports, rulings }: Rows, event: number): Rows => {
  const isThen = (row: { event_id: string }) => Number(row.event_id) <= event;
  return { nodes: nodes.filter(isThen), supports: supports.filter(isThen), rulings: rulings.filter(isThen) };
};

/** What stands by the rules, and for which support all inputs do. */
function judge(rows: Rows) {
  const byId = new Map(rows.nodes.map((node) => [node.node_id, node]));
  const standings = expectedStandings(rows);
  const isUp = (id: number, reader: BeliefNode) => {
    const { standing } = standings.get(id)!;
    return isWords(byId.get(id)!) ? standing !== 'rejected' : believed(standing) || (reader.kind === 'part' && standing === 'superseded');
  };
  const isHolding = ({ role, inputs, out_node }: BeliefSupport) => role === 'for' && inputs.every((id) => isUp(id, byId.get(out_node)!));
  return { byId, standings, isHolding };
}

/** Sets of more sources than this are not tried one by one. */
const MOST = 9;

/** Every least set of sources that is enough by itself, found by trying all of them. Null when they are too many. */
function enoughAlone(rows: Rows, target: number): { sources: number[]; completed: number }[] | null {
  const { byId, standings, isHolding } = judge(rows);
  const { standing, voice } = standings.get(target)!;
  if (voice === null) return [];
  const line = new Set([target]);
  for (let before = 0; before !== line.size; ) {
    before = line.size;
    for (const support of rows.supports) if (line.has(support.out_node) && isHolding(support)) for (const id of support.inputs) line.add(id);
  }
  const sources = [...line].filter((id) => isWords(byId.get(id)!));
  if (sources.length > MOST) return null;
  /** Whether these words are enough, drawn from by no later than an event. */
  const isEnough = (some: number[], by = Infinity) => {
    const isLeft = (support: BeliefSupport) =>
      support.role !== 'for' || !line.has(support.out_node) ||
      (Number(support.event_id) <= by && isHolding(support) && support.inputs.every((id) => !isWords(byId.get(id)!) || some.includes(id)));
    const alone = expectedStandings({ ...rows, supports: rows.supports.filter(isLeft) }).get(target)!;
    return alone.voice !== null && (believed(alone.standing) || !believed(standing));
  };
  const events = [...new Set(rows.supports.map((support) => Number(support.event_id)))].sort((a, b) => a - b);
  const found: { sources: number[]; completed: number }[] = [];
  const tries = Array.from({ length: 2 ** sources.length }, (_, mask) => sources.filter((_, i) => mask & (1 << i)));
  for (const some of tries.sort((a, b) => a.length - b.length)) {
    if (found.some((set) => set.sources.every((id) => some.includes(id)))) continue;
    if (isEnough(some)) found.push({ sources: some, completed: events.find((event) => isEnough(some, event))! });
  }
  return found;
}

/** The first and the last event of the change that an event is part of. */
type SpanOf = (event: number) => [first: number, last: number];

/** Nobody sees the middle of a change, so what its events have in common tells them apart. */
function spansIn(events: MemoryEventRecord[] | null): SpanOf {
  const spans = new Map<string, number[]>();
  for (const { causation_id: mark, event_id: event } of events ?? []) spans.set(mark!, [...(spans.get(mark!) ?? []), Number(event)]);
  const markOf = new Map((events ?? []).map((event) => [Number(event.event_id), event.causation_id!]));
  return (event) => {
    const span = spans.get(markOf.get(event)!) ?? [event];
    return [span[0], span.at(-1)!];
  };
}

/** How a node stood after each change that turned it. */
function past(rows: Rows, node: BeliefNode, spanOf: SpanOf): { standing: Standing; event: number; last: number }[] {
  const events = [...rows.nodes, ...rows.supports, ...rows.rulings].map((row) => spanOf(Number(row.event_id))[1]);
  const turns: ReturnType<typeof past> = [];
  for (const last of [...new Set(events)].sort((a, b) => a - b)) {
    if (last < Number(node.event_id)) continue;
    const { standing } = expectedStandings(upTo(rows, last)).get(node.node_id)!;
    if (standing !== turns.at(-1)?.standing) turns.push({ standing, event: spanOf(last)[0], last });
  }
  return turns;
}

// ── Laws ────────────────────────────────────────────────────────────────────

const seen = { graphs: 0, loops: 0, several: 0, joint: 0, notSure: 0, tooMany: 0, pasts: 0, hidden: 0 };
const text = (value: unknown): string => JSON.stringify(value);
const refOf = ({ ref_kind, ref_id, start_offset, end_offset }: BeliefNode): Ref => ({
  kind: ref_kind, id: ref_id, ...(start_offset >= 0 && { start: start_offset, end: end_offset }),
});
const witnessOf = (node: BeliefNode) => text([node.origin, node.voice, node.said_at, refOf(node)]);
const family = (sets: string[][]): string => sets.map((set) => [...set].sort().join(' + ')).sort().join('\n');

/** The sets that why() gives at an event are those that are enough, and it says when there may be others. */
async function explains(rows: Rows, node: BeliefNode, ask: Ask, { why }: Programs, at?: number): Promise<boolean> {
  const answer = (await ask(() => why(node, refOf(node), { at: at === undefined ? undefined : { event: String(at) } })))!;
  const { byId, standings } = judge(rows);
  const { standing, voice, voices } = standings.get(node.node_id)!;
  if (answer.standing !== standing || answer.voices !== voices) violated('standing', text([answer.standing, answer.voices, standing, voices]));
  if (standing === 'disputed' && answer.against.length + answer.unseen === 0 && !rows.nodes.some(isStandIn)) violated('disputed by nobody', text(answer));
  const all = enoughAlone(rows, node.node_id);
  if (all === null) {
    seen.tooMany += 1;
    return false;
  }
  const isKnown = (id: number) => byId.get(id)!.origin !== 'legacy:5.1.0';
  const wanted = all.filter(({ sources }) => sources.every(isKnown)).map(({ sources }) => sources.map((id) => witnessOf(byId.get(id)!)));
  const given = answer.sets.map((set) => set.map(({ origin, voice, saidAt, ref }) => text([origin, voice, saidAt, ref])));
  if (wanted.length > 1) seen.several += 1;
  if (wanted.some((set) => set.length > 1)) seen.joint += 1;
  if (!answer.complete) {
    if (!rows.nodes.some(isStandIn)) seen.notSure += 1;
    const known = wanted.map((set) => family([set]));
    const other = given.find((set) => !known.includes(family([set])));
    if (other) violated('no reason', family([other]));
    return false;
  }
  if (wanted.length < all.length) violated('sure', 'and an origin is not known');
  if (given.length === 0 && voice !== null) violated('sure', 'and it gives no reason');
  if (family(given) !== family(wanted)) violated('sets', `given:\n${family(given)}\nwanted:\n${family(wanted)}`);
  return true;
}

/** Every time in which it was believed is told, with the events between which it was. */
async function dates(turns: ReturnType<typeof past>, node: BeliefNode, ask: Ask, { when }: Programs): Promise<void> {
  const told = (await ask(() => when(node, refOf(node))))!.map(({ standing, from, to }) => [standing, from.event, to?.event ?? null]);
  const wanted = turns.flatMap(({ standing, event }, i) => {
    const to = turns[i + 1]?.event;
    return believed(standing) ? [[standing, String(event), to === undefined ? null : String(to)]] : [];
  });
  if (text(told) !== text(wanted)) violated('when', `given ${text(told)}, wanted ${text(wanted)}`);
}

/** The words blamed are the last of the set that was enough first when it came to be believed. */
async function blames(rows: Rows, turns: ReturnType<typeof past>, node: BeliefNode, ask: Ask, given: Programs, spanOf: SpanOf): Promise<void> {
  const { cause, completedAt, grade } = (await ask(() => given.blame(node, refOf(node))))!;
  const began = turns.filter(({ standing }, i) => believed(standing) && !(i > 0 && believed(turns[i - 1].standing))).at(-1);
  if (!began) {
    if (cause) violated('blame', `never believed, and ${text(cause)}`);
    return;
  }
  const then = upTo(rows, began.last);
  if (!(await explains(then, node, ask, given, began.event))) return;
  const all = enoughAlone(then, node.node_id)!;
  const first = Math.min(...all.map(({ completed }) => completed));
  const byId = new Map(rows.nodes.map((some) => [some.node_id, some]));
  const order = (some: BeliefNode) => [some.event_id, some.said_at!, some.ref_id, some.start_offset + 1].map((part) => String(part).padStart(12, '0')).join();
  const last = all
    .filter(({ completed }) => completed === first)
    .map(({ sources }) => sources.map((id) => byId.get(id)!).sort((a, b) => (order(a) < order(b) ? -1 : 1)).at(-1)!);
  const blamed = cause && text([cause.origin, cause.voice, cause.saidAt, cause.ref]);
  if (!last.some((source) => witnessOf(source) === blamed)) violated('blame', `${blamed}, not ${last.map(witnessOf).join(' or ')}`);
  if (completedAt?.event !== String(spanOf(first)[0]) || grade !== 'recorded') violated('blame', `${grade} at ${completedAt?.event}, not ${first}`);
}

/** Whatever can be reached through supports in force is counted, once for each thing. */
async function counts(rows: Rows, node: BeliefNode, ask: Ask, { dependents }: Programs): Promise<void> {
  const { byId, standings, isHolding } = judge(rows);
  const count = (roots: BeliefNode[]): Pick<Dependents, 'total' | 'byKind'> => {
    const reached = new Set(roots.map((root) => root.node_id));
    for (let before = -1; before !== reached.size; ) {
      before = reached.size;
      for (const support of rows.supports) {
        const isLinked = isHolding(support) && support.inputs.some((id) => reached.has(id));
        if (isLinked && standings.get(support.out_node)!.standing !== 'rejected') reached.add(support.out_node);
      }
    }
    for (const root of roots) reached.delete(root.node_id);
    const kinds = [...new Set([...reached].map((id) => `${byId.get(id)!.ref_kind}:${byId.get(id)!.ref_id}`))].map((key) => key.split(':')[0]);
    return { total: kinds.length, byKind: Object.fromEntries([...new Set(kinds)].map((kind) => [kind, kinds.filter((other) => other === kind).length])) };
  };
  const holds = ({ total, byKind }: Dependents, wanted: ReturnType<typeof count>) => {
    const sorted = (kinds: Dependents['byKind']) => text(Object.entries(kinds).sort());
    if (total !== wanted.total || sorted(byKind) !== sorted(wanted.byKind)) violated('dependents', `${text([total, byKind])}, not ${text(wanted)}`);
  };
  holds(await ask(() => dependents(node, refOf(node))), count([node]));
  const origin = rows.nodes.find(isWords)?.origin;
  if (origin) holds(await ask(() => dependents(node, { origin })), count(rows.nodes.filter((some) => some.origin === origin)));
}

/** A reader elsewhere is told the same without what is hidden, and how much that is. */
async function hides(rows: Rows, node: BeliefNode, reader: BeliefNode, ask: Ask, { why, blame, dependents }: Programs): Promise<void> {
  const isShown = (some: BeliefNode) =>
    isBaseVisible(some.ref_kind === 'turn' || some.ref_kind === 'document' ? 'private' : some.visibility_class, some, reader);
  // A turn is in one scope, and what is made of it too. Other lives say nothing here.
  const homes = new Map<string, string>();
  const isTorn = rows.nodes.some((some) => {
    const [place, scope] = [`${some.ref_kind}:${some.ref_id}`, text([some.system_id, some.workspace_id])];
    if (!homes.has(place)) homes.set(place, scope);
    return homes.get(place) !== scope;
  }) || rows.supports.some(({ inputs, out_node }) => {
    const [out, ...from] = [out_node, ...inputs].map((id) => rows.nodes.find((some) => some.node_id === id)!);
    return from.some((input) => isWords(input) && (input.system_id !== out.system_id || input.workspace_id !== out.workspace_id));
  });
  if (isTorn || !isShown(node)) return;
  // Who may read a fact is said by its claim, not by each statement of it.
  const isSecret = (ref: Ref) =>
    rows.nodes.some((some) => text(refOf(some)) === text(ref) && !isShown(some) && (ref.kind !== 'fact' || !isWords(some)));
  const heard = ({ origin, voice, saidAt, ref }: Witness) =>
    rows.nodes.filter((some) => isWords(some) && witnessOf(some) === text([origin, voice, saidAt, ref])).map(isShown);
  const isHeard = (witness: Witness) => heard(witness).every(Boolean);
  const refsIn = (value: unknown): Ref[] => {
    if (value === null || typeof value !== 'object') return [];
    return ['kind' in value && 'id' in value ? [value as Ref] : [], ...Object.values(value).map(refsIn)].flat();
  };
  const [whole, answer] = [(await ask(() => why(node, refOf(node))))!, (await ask(() => why(reader, refOf(node))))!];
  for (const told of [answer, await ask(() => blame(reader, refOf(node))), await ask(() => dependents(reader, refOf(node)))]) {
    const secret = refsIn(told).find(isSecret);
    if (secret) violated('told', text(secret));
  }
  // Said twice in one second, for all and for some: the two cannot be told apart by what is given.
  if ([...whole.sets.flat(), ...whole.against].some((witness) => new Set(heard(witness)).size > 1)) return;
  const shown = whole.sets.filter((set) => set.every(isHeard));
  if (text(answer.sets) !== text(shown)) violated('sets', `${text(answer.sets)}, not ${text(shown)}`);
  const lost = [...whole.sets.flat(), ...whole.against].filter((witness) => !isHeard(witness));
  if (lost.length > 0) seen.hidden += 1;
  if (answer.unseen < new Set(lost.map(text)).size || (shown.length < whole.sets.length && answer.complete)) violated('not counted', text(answer));
}

async function examine(rows: Rows, pick: number, ask: Ask, given: Programs, spanOf: SpanOf = (event) => [event, event]): Promise<void> {
  const made = rows.nodes.filter((node) => !isWords(node));
  if (made.length === 0) return;
  seen.graphs += 1;
  const node = made[pick % made.length];
  await explains(rows, node, ask, given);
  const turns = past(rows, node, spanOf);
  await dates(turns, node, ask, given);
  await blames(rows, turns, node, ask, given, spanOf);
  const { event, last } = turns[pick % turns.length];
  if (await explains(upTo(rows, last), node, ask, given, event)) seen.pasts += 1;
  await counts(rows, node, ask, given);
  const nextDoor = { ...node, system_id: node.system_id === 'a' ? 'b' : 'a' };
  for (const reader of [rows.nodes[pick % rows.nodes.length], nextDoor]) await hides(rows, node, reader, ask, given);
  const { wrong, unseen } = await ask(() => given.verify(node));
  if (wrong.length + unseen > 0) violated('verify', text(wrong));
}

interface Case {
  life: StoreLife;
  pick: number;
}

/** Lives in the process memory of the engine, where one is a matter of a millisecond. */
const agrees = (runs: number, given: Programs = programs): Property<Case> => ({
  name: 'the answers agree with brute force',
  // Exercise a private source of a shared claim before a wrong attribution can mask a disclosure.
  examples: [{
    life: {
      turns: [{ who: 4, at: -4 }, { who: 4, at: 6 }, { who: 1, at: -1 }],
      steps: [
        { op: 'say', turn: 0, piece: 0, claim: 3, scope: 0, stance: 'quoted', role: 'for' },
        { op: 'teach', who: 0, claim: 3, scope: 0, ago: 0, role: 'for', visibility: 'workspace' },
        { op: 'say', turn: 0, piece: 0, claim: 0, scope: 0, stance: 'asserted', role: 'for', reader: 0 },
      ],
    },
    pick: 400,
  }],
  runs,
  generate: (rng: Rng) => ({ life: genLife(rng, 25), pick: rng.int(1_000) }),
  *shrink({ life, pick }) {
    for (const less of shrinkStoreLife(life)) yield { life: less, pick };
  },
  async test({ life, pick }) {
    const world = new World(engine, life.turns);
    for (const step of life.steps) world.take(step as Parameters<World['take']>[0]);
    if (hasLoop(world)) seen.loops += 1;
    const { supports, rulings } = world.map;
    await examine({ nodes: world.nodes(), supports: [...supports.values()], rulings: [...rulings.values()] }, pick, (program) => world.run(program()), given);
  },
});

/** Lives on a store, where rulings may still wait to be settled. */
const agreesOn = (driver: Driver): Property<Case> => ({
  ...agrees(driver.runs),
  name: `the answers agree with brute force on ${driver.name}`,
  generate: (rng) => ({ life: oneAtATime(genStoreLife(rng, 20)), pick: rng.int(1_000) }),
  test: ({ life, pick }) =>
    live(driver, life, async (world) => {
      for (const step of life.steps) await world.step(step);
      await examine(await world.rows(), pick, (program) => world.subject.run(program, normalizeScope(world.row(0))), programs, spansIn(await world.written()));
    }),
});

describe('against brute force', { timeout: TIMEOUT }, () => {
  it('why, when, blame and dependents agree on random graphs, half of them with loops', async () => {
    await check(agrees(3_000));
    console.info(text(seen));
    expect(seen.loops / seen.graphs).toBeGreaterThan(0.4);
    expect(seen.notSure / seen.graphs).toBeLessThan(0.05);
    expect(Math.min(seen.several, seen.joint, seen.pasts, seen.hidden)).toBeGreaterThan(0);
  });
  it.each(DRIVERS)('they agree on $name', async (driver) => {
    if (driver.enabled) await check(agreesOn(driver));
  });
});

describe('graphs that were answered wrongly', () => {
  const [ONE, OTHER] = [{ who: 0, at: 0 }, { who: 1, at: 0 }];
  type Steps = Record<string, unknown>[];
  /** Holds all of it against brute force, and gives the reasons for the line, or for a fact. */
  async function answers(turns: object[], steps: Steps, fact?: number) {
    const world = new World(engine, turns as StoreLife['turns']);
    for (const step of steps) world.take(step as never);
    const { supports, rulings } = world.map;
    const rows = { nodes: world.nodes(), supports: [...supports.values()], rulings: [...rulings.values()] };
    const ask: Ask = (program) => world.run(program());
    for (let pick = 0; pick < rows.nodes.length; pick += 1) await examine(rows, pick, ask, programs);
    const about = rows.nodes.find(({ kind, ref_id: id }) => (fact ? kind === 'claim' && id === fact : kind === 'part'));
    if (!about) return null;
    const { sets, complete } = (await ask(() => programs.why(about, refOf(about))))!;
    return { origins: sets.map((set) => set.map(({ origin }) => origin).sort()).sort(), complete };
  }
  const line = (from: number) => ({ op: 'line', line: 0, from: [from], scope: 0 });
  const teach = (who: number, claim: number, more = {}) => ({ op: 'teach', who, claim, scope: 0, ago: 0, role: 'for', ...more });

  it('a line keeps standing on a document alone, whose voice is lower than what the graph has now', async () => {
    const turns = [{ who: 3, at: 6 }, { who: 2, at: 7 }, { who: 1, at: 1 }, { who: 2, at: 4 }, { who: 3, at: -2 }, { who: 0, at: 5 }];
    const steps = [
      { op: 'read', document: 0, content: 0, claim: 2, scope: 0 },
      { op: 'say', turn: 0, piece: 0, claim: 1, scope: 0, stance: 'asserted', role: 'for' },
      line(1),
      { op: 'derive', claim: 6, from: [2], scope: 0, back: true },
      { op: 'derive', claim: 6, from: [5], scope: 0, back: true, turn: 1 },
      { op: 'say', turn: 4, piece: 0, claim: 1, scope: 0, stance: 'denied', role: 'against', reader: 0 },
      { op: 'derive', claim: 2, from: [1], scope: 0, back: true },
    ];
    expect(await answers(turns, steps)).toEqual({ origins: [['ci'], ['hash-0']], complete: true });
  });

  it('or on a person alone, whose voice is higher', async () => {
    const steps = [
      { op: 'read', document: 0, content: 0, claim: 1, scope: 0 },
      { op: 'derive', claim: 6, from: [1], scope: 0, back: false },
      { op: 'rule', act: 'close', claim: 6, scope: 0, who: 5, reach: 'scope' },
      teach(0, 1), teach(3, 6), line(6),
    ];
    const { origins, complete } = (await answers([ONE], steps))!;
    expect(origins).toContainEqual(['ann']);
    expect(origins).toContainEqual(['ci']);
    expect(complete).toBe(true);
  });

  it('or on a conclusion and the word that ends the ruling on it', async () => {
    const freed = [
      { op: 'say', turn: 0, piece: 0, claim: 7, scope: 0, stance: 'asserted', role: 'for', reader: 0 },
      { op: 'rule', act: 'refuse', claim: 7, scope: 0, who: 5, reach: 'workspace' },
      teach(5, 7),
      { op: 'derive', claim: 0, from: [7], scope: 0, back: true },
      teach(0, 0),
      { op: 'derive', claim: 6, from: [7], scope: 0, back: true },
      teach(5, 1),
      { op: 'read', document: 0, content: 0, claim: 6, scope: 0 },
    ];
    expect(await answers([{ who: 5, at: 7 }], freed, 3)).toEqual({ origins: [['ann'], ['assistant', 'hash-0']], complete: true });
  });

  it.each<[string, object[], Steps]>([
    ['said in one place in the voice of a tool and then of a person', [{ who: 0, at: 7 }], [
      { op: 'derive', claim: 6, from: [5], scope: 0, back: true, turn: 0 },
      { op: 'derive', claim: 4, from: [6], scope: 0, back: true },
      { op: 'say', turn: 0, piece: 2, claim: 3, scope: 0, stance: 'asserted', role: 'for', reader: 3 },
      { op: 'say', turn: 0, piece: 2, claim: 3, scope: 0, stance: 'quoted', role: 'for' },
    ]],
    ['a ruling on a fact of another scope', [{ who: 2, at: 5 }], [
      teach(0, 7),
      { op: 'derive', claim: 7, from: [7], scope: 1, back: false, turn: 0 },
      { op: 'rule', act: 'refuse', claim: 7, scope: 1, who: 0, reach: 'tenant' },
      line(7), teach(0, 0, { visibility: 'workspace' }),
      { op: 'approve', ruling: 0, who: 2 },
    ]],
    ['a word that is one reason and the rival of another', [{ who: 2, at: -4 }], [
      teach(0, 6),
      { op: 'say', turn: 0, piece: 0, claim: 4, scope: 0, stance: 'planned', role: 'for' },
      { op: 'say', turn: 0, piece: 0, claim: 3, scope: 0, stance: 'denied', role: 'against' },
      { op: 'rule', act: 'reject', claim: 3, scope: 0, who: 5, reach: 'workspace' },
      { op: 'derive', claim: 3, from: [6, 4], scope: 0, back: false },
      { op: 'say', turn: 0, piece: 0, claim: 3, scope: 0, stance: 'asserted', role: 'for', reader: 3 },
      line(3),
    ]],
    ['words kept in a private fact that also speak of a shared one', [{ who: 3, at: 4 }], [
      { op: 'say', turn: 0, piece: 0, claim: 4, scope: 0, stance: 'hedged', role: 'for' },
      teach(0, 4, { role: 'against', visibility: 'workspace' }), teach(1, 4, { visibility: 'workspace' }),
    ]],
    ['an old row whose premise is gone, and the words that a new one was given', [OTHER, OTHER], [
      { op: 'derive', claim: 4, from: [4], scope: 0, back: false, turn: 0 },
      { op: 'rule', act: 'reject', claim: 4, scope: 0, who: 0, reach: 'scope' },
      { op: 'say', turn: 0, piece: 0, claim: 0, scope: 0, stance: 'asserted', role: 'for' },
      { op: 'adopt', rows: [
        { claim: 4, state: 'provisional', retired: false, premise: false, ours: false },
        { claim: 0, state: 'provisional', retired: false, premise: true, ours: true },
        { claim: 0, state: 'disputed', retired: true, premise: false, ours: false },
      ] },
    ]],
  ])('%s', async (_, turns, steps) => {
    await answers(turns, steps);
  });
});

describe('planted faults', { timeout: TIMEOUT }, () => {
  /** The kinds of violation by which each is found, and what is planted. */
  const FAULTS: Record<string, [kind: string, fault: Fault]> = {
    'any reason will do, enough or not': ['sets', ['why', 'reasons.filter(({ sources }) => isEnough(sources))', 'reasons']],
    'an unknown origin is passed over': ['sure|not counted', ['why', 'complete: complete && told.length === sets.length', 'complete: true']],
    'reasons beyond the cap are not mentioned': ['sets', ['why', '      if (kept.length === most) {\n        complete = false;', '      if (kept.length === 1) {']],
    'the later reason is blamed': ['blame', ['why', 'sets.sort((a, b) => completed(a) - completed(b))', 'sets.sort((a, b) => completed(b) - completed(a))']],
    'the past is judged with what came later': ['when', ['why', 'const then = upTo(rows, cut);', 'const then = rows;']],
    'words of another scope are named': ['told', ['why', 'const isShown = (some: BeliefNode): boolean => isSeen(some, reader);', 'const isShown = (_: BeliefNode): boolean => true;']],
    'what is hidden is not counted': ['not counted|disputed by nobody', ['why', 'unseen: new Set(hidden).size + rulings.length - readable.length', 'unseen: 0']],
    'only what rests on it directly is counted': ['dependents', ['why', 'wave = next.map(({ id }) => id);', 'wave = [];']],
  };

  it.each(Object.entries(FAULTS))('are found: %s', async (_, [kind, fault]) => {
    expect(await findFailure(agrees(12_000, await broken<Programs>(['why'], [fault])))).toMatchObject({ kind: expect.stringMatching(kind) });
  });
});

// ── The capability ──────────────────────────────────────────────────────────

const HERE = normalizeScope(makeScope());
const NEXT_DOOR = normalizeScope(makeScope({ scope_id: 'next-door' }));
const manage = (asyncAdapter: AsyncStorageAdapter, scope: MemoryScope = HERE): MemoryManager =>
  createMemoryManager({
    asyncAdapter, scope, sessionId: 's', autoCompact: false, closeAdapter: false,
    summarizer: async () => ({ summary: 'said', key_entities: [], topic_tags: [] }),
  });
const refTo = ({ id }: { id: number }): Ref => ({ kind: 'fact', id });
const rowOf = (fact: string, more: Partial<KnowledgeMemory> = {}) =>
  ({ ...HERE, fact, fact_type: 'reference', source: 'user_stated', confidence: 'high', ...more }) as const;

describe.each(['memory', 'sqlite', 'postgres', 'fallback'])('memory.belief on %s', { timeout: 60_000 }, (name) => {
  const isPostgres = name === 'postgres';
  if (isPostgres && !(POSTGRES_ENABLED && DRIVERS.some((driver) => driver.name === name && driver.enabled))) {
    return void it.skip('needs POSTGRES_TEST_URL and a belief store');
  }
  let postgres: Awaited<ReturnType<typeof openPostgres>>;
  let store: AsyncStorageAdapter;
  let memory: MemoryManager;

  beforeEach(async () => {
    if (!isPostgres) vi.useFakeTimers({ toFake: ['Date'], now: 1_900_000_000_000 });
    if (isPostgres) store = (await (postgres ??= await openPostgres()).open()) as AsyncStorageAdapter;
    else store = wrapSyncAdapter((name === 'sqlite' ? (SQLITE as Backend) : IN_MEMORY).open() as StorageAdapter);
    if (name === 'fallback') store = wrapSyncAdapter(Object.assign(getNativeSyncAdapter(store)!, { runBeliefProgram: undefined }));
    memory = manage(store);
  });
  afterEach(() => void vi.useRealTimers());
  afterAll(async () => postgres?.close());

  /** Past the second that is running, which Postgres reads from its own clock. */
  const pass = async () => {
    if (isPostgres) await new Promise((resolve) => setTimeout(resolve, 2_050));
    else vi.setSystemTime(Date.now() + 2_000);
  };
  /** A sentence in a turn, and the fact that is read from it. */
  async function hear(who: string, text: string, scope = HERE, more: Partial<KnowledgeMemory> = {}, role: 'for' | 'against' = 'for') {
    const turn = await store.insertTurn({ ...scope, session_id: 's', actor: who, role: 'user', content: `Hello. ${text}. Bye.` });
    const statement: Statement = {
      turnId: turn.id, start: 7, end: 7 + text.length, claimStart: 7, claimEnd: 7 + text.length, text, alsoSays: [],
      stance: role === 'for' ? 'asserted' : 'denied', speaker: who, voice: 'person', occasion: 's', saidAt: turn.created_at, subject: null, slotKey: null, valueKey: null,
    };
    const claim = rowOf(text, { ...scope, ...more });
    const { row } = await runBeliefs(store, () => admit({ scope, principal: OPERATOR, statement, claim, role }), scope);
    return { turn, fact: refTo(row!) };
  }
  const PARIS = 'the office is in Paris';

  it('names each sentence that is enough, and blames the first', async () => {
    const { turn: first, fact } = await hear('ann', PARIS);
    await pass();
    const { turn: second } = await hear('bob', PARIS);
    const explained = await memory.belief.why(fact);
    const said = ({ id, created_at }: typeof first, origin: string) =>
      ({ origin, voice: 'person', ref: { kind: 'turn', id, start: 7, end: 7 + PARIS.length }, saidAt: created_at, occasion: 's', text: PARIS });
    expect(explained).toMatchObject({ ref: fact, standing: 'trusted', complete: true, voices: 2, echoes: [], against: [], rulings: [], unseen: 0 });
    expect(explained.sets).toEqual([[said(first, 'ann')], [said(second, 'bob')]]);
    expect(explained.path).toEqual([first, second].map(({ id }) => ({ from: { kind: 'turn', id, start: 7, end: 7 + PARIS.length }, to: fact, grade: 'recorded', step: 'said' })));
    expect(await memory.belief.why(fact, { maxSets: 1 })).toMatchObject({ sets: [[{ origin: 'ann' }]], complete: false, voices: 2 });
    const blamed = await memory.belief.blame(fact);
    expect(blamed).toMatchObject({ cause: said(first, 'ann'), grade: 'recorded', unseen: 0 });
    // The clock of Postgres may turn between the turn and the fact.
    expect([0, 1]).toContain((blamed.completedAt as { time: number }).time - first.created_at);
    expect(await memory.belief.dependents({ kind: 'turn', id: first.id })).toMatchObject({ total: 1, byKind: { fact: 1 }, sample: [{ to: fact }], unseen: 0 });
    expect(await memory.belief.dependents({ origin: 'bob' })).toMatchObject({ total: 1 });
    expect(await memory.belief.verify()).toMatchObject({ wrong: [], unseen: 0 });
  });

  it('follows conclusions to the sentence, however many steps away, and lists what rests on it', async () => {
    const { turn, fact } = await hear('ann', PARIS);
    let last = fact;
    for (const step of ['the team is in France', 'the team is in Europe', 'the team is on Earth']) {
      const { row } = await runBeliefs(store, () => derive({ scope: HERE, principal: OPERATOR, out: { claim: rowOf(step) }, from: [last], recipe: 'step' }), HERE);
      last = refTo(row!);
    }
    const line: Ref = { kind: 'summary', id: (await store.insertWorkingMemory({ ...HERE, session_id: 's', summary: 'All on Earth.', key_entities: [], topic_tags: [], turn_id_start: turn.id, turn_id_end: turn.id, turn_count: 1, compaction_trigger: 'manual' })).id };
    const { why, when, blame, dependents } = memory.belief;
    for (const ask of [why, when, blame, dependents]) await expect(ask(line)).rejects.toThrow(ResourceNotFoundError);
    await runBeliefs(store, () => derive({ scope: HERE, principal: OPERATOR, out: { part: { ...line, start: 0, end: 13 } }, from: [last], recipe: 'summary' }), HERE);

    const { sets, path } = await memory.belief.why(last, { maxSets: 1 });
    expect(sets).toMatchObject([[{ ref: { kind: 'turn', id: turn.id }, text: PARIS }]]);
    expect(path.map(({ from }) => from.kind).sort()).toEqual(['fact', 'fact', 'fact', 'turn']);
    expect(await memory.belief.why({ ...line, start: 0, end: 13 })).toMatchObject({ sets, complete: true });
    expect(await memory.belief.dependents(fact)).toMatchObject({ total: 4, byKind: { fact: 3, summary: 1 }, unseen: 0 });
    expect(await memory.belief.dependents(line)).toMatchObject({ total: 0 });
  });

  it('answers for the past by event and by time, and tells when belief began and ended', async () => {
    const { turn, fact } = await hear('ann', PARIS);
    await pass();
    const { rulingId } = await memory.belief.forget(fact, { reason: 'private' });
    const [was, ...others] = await memory.belief.when(fact);
    expect(others).toEqual([]);
    expect(was).toMatchObject({ standing: 'trusted', because: { kind: 'turn', id: turn.id }, exact: true });
    expect(was.to!.time).toBeGreaterThan(was.from.time);
    expect(await memory.belief.why(fact)).toMatchObject({ standing: 'rejected', sets: [], rulings: [{ id: rulingId, act: 'reject' }, { act: 'withdraw' }] });
    for (const at of [{ event: was.from.event }, { time: was.from.time }]) {
      expect(await memory.belief.why(fact, { at })).toMatchObject({ standing: 'trusted', sets: [[{ text: PARIS }]], rulings: [] });
    }
    for (const ask of [memory.belief.why, memory.belief.blame]) {
      await expect(ask(fact, { at: { time: was.from.time - 100 } })).rejects.toThrow(ResourceNotFoundError);
    }
    expect(await memory.belief.blame(fact)).toMatchObject({ cause: { ref: { id: turn.id } } });
    await pass();
    await memory.belief.restore(rulingId, { reason: 'needed' });
    if (name !== 'fallback') expect(await memory.belief.when(fact)).toMatchObject([{ to: was.to }, { standing: 'trusted', to: null }]);
  });

  it('counts a private source of another scope and shows it nowhere', async () => {
    const SECRET = 'the salary of Zoe is 9000';
    const { turn, fact } = await hear('zoe', SECRET, NEXT_DOOR, { visibility_class: 'workspace' });
    await hear('mallory', SECRET, NEXT_DOOR, { visibility_class: 'workspace' }, 'against');
    const { belief } = memory;
    const answers = [await belief.why(fact), await belief.blame(fact), await belief.when(fact), await belief.dependents(fact)];
    expect(answers[0]).toMatchObject({ sets: [], against: [], path: [], complete: false, voices: 1, unseen: 2 });
    expect(answers[1]).toMatchObject({ cause: null, unseen: 1 });
    for (const word of ['salary', 'zoe', 'mallory', '"turn"']) expect(JSON.stringify(answers)).not.toContain(word);
    expect((await manage(store, NEXT_DOOR).belief.why(fact)).sets).toMatchObject([[{ text: SECRET, origin: 'zoe' }]]);
    await expect(belief.dependents({ kind: 'turn', id: turn.id })).rejects.toThrow(ResourceNotFoundError);
    const hidden = await hear('zoe', 'the door code is 1234', NEXT_DOOR);
    for (const ask of [belief.why, belief.when, belief.blame, belief.dependents]) {
      await expect(ask(hidden.fact)).rejects.toThrow(ResourceNotFoundError);
    }
  });

  it('counts what else is hidden: a private summary, what was made in private, and where a fact was seen', async () => {
    const summary = await store.insertWorkingMemory({ ...NEXT_DOOR, session_id: 's', summary: 'zoe is ill', key_entities: [], topic_tags: [], turn_id_start: 1, turn_id_end: 1, turn_count: 1, compaction_trigger: 'manual' });
    const turn = await store.insertTurn({ ...NEXT_DOOR, session_id: 's', actor: 'zoe', role: 'user', content: 'zoe is ill' });
    const shared = { ...NEXT_DOOR, visibility_class: 'workspace' } as const;
    const [noted, seen] = [await store.insertKnowledgeMemory(rowOf('the lift is broken', shared)), await store.insertKnowledgeMemory(rowOf('the gate is open', shared))];
    const evidence = { ...NEXT_DOOR, support_polarity: 'supports', excerpt: 'zoe is ill' } as const;
    await store.insertKnowledgeEvidence({ ...evidence, knowledge_memory_id: noted.id, working_memory_id: summary.id, source_type: 'working_memory_summary' });
    await store.insertKnowledgeEvidence({ ...evidence, knowledge_memory_id: seen.id, turn_id: turn.id, source_type: 'user_turn' });
    const { belief } = memory;
    for (const fact of [noted, seen]) expect(await belief.why(refTo(fact))).toMatchObject({ path: [], unseen: 1 });
    expect((await manage(store, NEXT_DOOR).belief.why(refTo(noted))).path).toMatchObject([{ from: { kind: 'summary', id: summary.id } }]);
    const isNoted = name !== 'fallback';
    expect(await belief.blame(refTo(seen))).toMatchObject({ cause: null, ...(isNoted ? { grade: 'attributed', unseen: 1 } : { grade: 'not_recorded' }) });

    const { fact } = await hear('zoe', PARIS, NEXT_DOOR, { visibility_class: 'workspace' });
    await runBeliefs(store, () => derive({ scope: NEXT_DOOR, principal: OPERATOR, out: { claim: rowOf('zoe moves to France', NEXT_DOOR) }, from: [fact], recipe: 'step' }), NEXT_DOOR);
    expect(await belief.dependents(fact)).toEqual({ total: 1, byKind: { fact: 1 }, sample: [], unseen: 1 });
  });

  it('shows a ruling to all who may read what it names, and to nobody else', async () => {
    const { fact: shared } = await hear('bob', PARIS, NEXT_DOOR, { visibility_class: 'workspace' });
    const { fact: own } = await hear('ann', PARIS);
    await pass();
    await manage(store, NEXT_DOOR).belief.forget(shared, { reason: 'it moved', reach: 'workspace' });
    const { standing, rulings } = await memory.belief.why(own);
    expect(standing).toBe('rejected');
    expect(rulings).toContainEqual(expect.objectContaining({ act: 'reject', reason: 'it moved', ref: shared }));

    const { fact: hidden } = await hear('bob', 'the team is in Rome', NEXT_DOOR);
    const { turn, fact } = await hear('ann', 'the team is in Rome');
    await pass();
    await manage(store, NEXT_DOOR).belief.forget(hidden, { reason: 'bob left', reach: 'workspace' });
    const told = await memory.belief.why(fact);
    expect(told.standing).toBe('rejected');
    // Of her own words she may know that they were taken back.
    expect(told.rulings).toMatchObject([{ act: 'withdraw', ref: { kind: 'turn', id: turn.id } }]);
    expect(told.unseen).toBeGreaterThan(0);
  });

  it('reads no more for a fact that has often been read', async () => {
    const row = await store.insertKnowledgeMemory(rowOf(PARIS));
    for (let i = 0; i < 40; i += 1) await store.touchKnowledgeMemory(row.id);
    await pass();
    const at = { time: Math.floor(Date.now() / 1000) - 1 };
    let events = 0;
    const list = store.listMemoryEvents.bind(store);
    const { belief } = manage({ ...store, listMemoryEvents: async (scope, query) => {
      const page = await list(scope, query);
      events += page.events.length;
      return page;
    } });
    await belief.why(refTo(row)); // Gives it a node, which is later than the time asked about.
    expect(await belief.why(refTo(row), { at })).toMatchObject({ standing: 'trusted' });
    expect(await belief.when(refTo(row))).toMatchObject([{ standing: 'trusted', to: null }]);
    await belief.blame(refTo(row));
    expect(events).toBeGreaterThan(0);
    expect(events).toBeLessThan(10);
  });

  it('says of a fact that was stored without its origin what is known, and writes nothing twice', async () => {
    const [greeting, turn] = await store.insertTurns(
      ['Where is the office?', PARIS].map((content) => ({ ...HERE, session_id: 's', actor: 'ann', role: 'user' as const, content })),
    );
    const row = await store.insertKnowledgeMemory(rowOf(PARIS));
    for (const { id, content } of [greeting, turn]) {
      await store.insertKnowledgeEvidence({
        ...HERE, knowledge_memory_id: row.id, turn_id: id, source_type: 'user_turn', support_polarity: 'supports', excerpt: content,
      });
    }
    const { standing, sets, path } = await memory.belief.why(refTo(row));
    expect(standing).toBe('trusted');
    // The host has not said whose words they are.
    expect(sets).toEqual([]);
    for (const { id } of [greeting, turn]) {
      expect(path).toContainEqual({ from: { kind: 'turn', id }, to: refTo(row), grade: 'attributed', step: 'noted' });
    }
    // Of the two, the one with its words.
    const blamed = { cause: { ref: { kind: 'turn', id: turn.id }, text: PARIS }, grade: 'attributed' };
    expect(await memory.belief.blame(refTo(row))).toMatchObject(name === 'fallback' ? { cause: null, grade: 'not_recorded' } : blamed);
    const written = async () => (isPostgres ? postgres.held() : (await store.listMemoryEvents(HERE, { limit: 200 })).events);
    const before = await written();
    const { belief } = memory;
    for (const ask of [belief.why, belief.when, belief.blame, belief.dependents]) await ask(refTo(row));
    await belief.verify();
    expect(await written()).toEqual(before);
  });

  it('refuses what is no question', async () => {
    const { turn, fact } = await hear('ann', PARIS);
    const { belief } = memory;
    for (const ask of [belief.why, belief.when, belief.blame]) {
      await expect(ask({ kind: 'turn', id: turn.id })).rejects.toThrow(ValidationError);
      await expect(ask({ kind: 'fact', id: 999 })).rejects.toThrow(ResourceNotFoundError);
    }
    await expect(belief.why(fact, { at: { time: NaN } })).rejects.toThrow(ValidationError);
    await expect(belief.why(fact, { at: { event: 'soon' } })).rejects.toThrow(ValidationError);
    await expect(belief.why(fact, { maxSets: 0 })).rejects.toThrow("'maxSets' must be");
  });
});

describe('asking on SQLite', () => {
  it('leaves every table as it was, once the facts have their nodes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'belief-why-'));
    const path = join(directory, 'memory.db');
    const sync = createSQLiteAdapter(path);
    const db = new Database(path, { readonly: true });
    try {
      const { belief } = manage(wrapSyncAdapter(sync));
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%' AND name NOT GLOB '*_words'").pluck().all();
      const held = () => tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]);
      const fact = refTo(sync.insertKnowledgeMemory(rowOf('the database is MySQL')));
      const { replacement } = await belief.correct(fact, { kind: 'wrong', to: 'the database is PostgreSQL', reason: 'never was' });
      await belief.why(fact);
      const before = held();
      for (const ref of [fact, replacement!]) {
        for (const ask of [belief.why, belief.when, belief.blame, belief.dependents]) await ask(ref);
      }
      await belief.verify();
      expect(held()).toEqual(before);

      const other = new Database(path);
      other.prepare("UPDATE belief_node SET standing = 'candidate' WHERE kind = 'claim' AND ref_id = ?").run(replacement!.id);
      other.close();
      expect(await belief.verify()).toMatchObject({ wrong: [replacement], unseen: 0 });
      expect(await manage(wrapSyncAdapter(sync), NEXT_DOOR).belief.verify()).toMatchObject({ wrong: [], unseen: 1 });
    } finally {
      db.close();
      sync.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('the cost on SQLite', () => {
  it('does not grow with what the tenant has stored', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'belief-why-'));
    const path = join(directory, 'memory.db');
    const sync = createSQLiteAdapter(path);
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    try {
      sync.transaction(() => {
        for (let i = 0; i < 1_000; i += 1) sync.insertKnowledgeMemory(rowOf(`item ${i} uses part ${i % 90}`, { slot_key: `item ${i}`, fact_value: `${i % 90}` }));
      });
      let rows = 0;
      const { runBeliefProgram: run } = sync;
      const counting = <T>(program: () => Program<T>, scope: MemoryScope) =>
        run!(function* () {
          const steps = program();
          let step = steps.next();
          while (!step.done) {
            const reply = yield step.value;
            if (Array.isArray(reply)) rows += reply.length;
            step = steps.next(reply);
          }
          return step.value;
        }, scope);
      const { belief } = manage(wrapSyncAdapter({ ...sync, runBeliefProgram: counting as typeof run }));
      await belief.why({ kind: 'fact', id: 1 }); // Gives all of them their nodes.
      for (const ask of [belief.why, belief.when, belief.blame, belief.dependents]) {
        rows = 0;
        await ask({ kind: 'fact', id: 500 });
        expect(rows).toBeLessThan(20);
      }
      const db = new Database(path);
      const read = [...new Set(prepare.mock.calls.map(([sql]) => sql))].filter((sql) => /^\s*SELECT.*(json_each|entity_id = \?|recorded_at)/s.test(sql));
      const plans = read.flatMap((sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/\?|@\w+/g, "'[]'")}`).all() as { detail: string }[]);
      db.close();
      expect(read.length).toBeGreaterThan(5);
      // All of a tenant or of a scope. Rulings that wait to be settled have an index of their own, which is empty in between.
      const walks = plans.map(({ detail }) => detail).filter((detail) => /^(SEARCH|SCAN) (belief|memory_event|event\b).*(\(tenant_id=\?\)|[^)]$|created_at)/.test(detail) && !detail.includes('unsettled'));
      expect(walks).toEqual([]);
    } finally {
      prepare.mockRestore();
      sync.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

interface Told {
  id: number;
  at: number;
  text: string;
  speaker: string;
  says: { slot: string; value: string } | null;
  legacy?: boolean;
}

/** memory.belief on a store whose facts were read without a mistake. */
const perfectReader = {
  name: 'memory-layer behind a perfect reader',
  async open({ events }: { events: Told[] }) {
    vi.useFakeTimers({ toFake: ['Date'], now: events[0].at * 1000 });
    const store = wrapSyncAdapter(IN_MEMORY.open() as StorageAdapter);
    const refs = new Map<number, Ref>();
    const facts = new Map<string, Ref>();
    for (const { id, at, text, speaker, says, legacy } of events) {
      vi.setSystemTime(at * 1000);
      const claim = says && rowOf(`The ${says.slot} is ${says.value}`, { slot_key: says.slot, fact_value: says.value, knowledge_state: 'trusted' });
      if (legacy) {
        refs.set(id, refTo(await store.insertKnowledgeMemory(claim!)));
        facts.set(says!.value, refs.get(id)!);
        continue;
      }
      const turn = await store.insertTurn({ ...HERE, session_id: 's', actor: speaker, role: 'user', content: text });
      refs.set(id, { kind: 'turn', id: turn.id });
      if (!claim) continue;
      const statement: Statement = {
        turnId: turn.id, start: 0, end: text.length, claimStart: 0, claimEnd: text.length, text, alsoSays: [], stance: 'asserted', speaker,
        voice: 'person', occasion: 's', saidAt: turn.created_at, subject: null, slotKey: says.slot, valueKey: says.value.toLowerCase(),
      };
      const { row } = await runBeliefs(store, () => admit({ scope: HERE, principal: OPERATOR, statement, claim, role: 'for' }), HERE);
      facts.set(says.value, refTo(row!));
    }
    const { why, blame } = manage(store).belief;
    return {
      belief: { why, blame },
      refs,
      claim: async (value: string) => facts.get(value) ?? null,
      receipt: async () => null,
      close: async () => void vi.useRealTimers(),
    };
  },
};

describe('the referee of the debugger', () => {
  it('finds every true cause in the answers, no bystander, and no claim above the evidence', async () => {
    const seed = Math.floor(Math.random() * 1e9);
    const report = await referee(perfectReader as never, { seed, cases: 2_000 });
    expect(report.failures.slice(0, 3), `seed ${seed}`).toEqual([]);
    for (const question of ['why', 'blame']) {
      expect(report.rows[question].asked, question).toBeGreaterThan(1_000);
      expect(report.rows[question].right, `${question}, seed ${seed}`).toBe(report.rows[question].asked);
    }
    expect(report.checks.filter(({ result }: { result: string }) => result === 'missed'), `seed ${seed}`).toEqual([]);
  });
});

describe('rows from before the upgrade', { timeout: 120_000 }, () => {
  /** A fact of 5.1.0 that has the same words as a turn. */
  async function store510(store: AsyncStorageAdapter) {
    const turn = await store.insertTurn({ ...HERE, session_id: 's', actor: 'ann', role: 'user', content: 'uses mysql' });
    const fact = await store.insertKnowledgeMemory(rowOf('uses mysql', { knowledge_state: 'trusted' }));
    await store.insertKnowledgeEvidence({
      ...HERE, knowledge_memory_id: fact.id, turn_id: turn.id, source_type: 'user_turn', support_polarity: 'supports', excerpt: 'uses mysql',
    });
    const retired = await store.insertKnowledgeMemory(rowOf('uses redis', { knowledge_state: 'trusted' }));
    await store.retireKnowledgeMemory(retired.id);
    const disputed = await store.insertKnowledgeMemory(rowOf('uses kafka', { knowledge_state: 'disputed' }));
    return { turn, fact: refTo(fact), others: [retired, disputed].map(refTo) };
  }
  async function saysSo(store: AsyncStorageAdapter, { turn, fact, others }: Awaited<ReturnType<typeof store510>>) {
    const { belief } = manage(store);
    for (const other of others) {
      expect(await belief.why(other)).toMatchObject({ sets: [] });
      expect(await belief.blame(other)).toMatchObject({ cause: null, completedAt: null, grade: 'not_recorded' });
    }
    expect(await belief.why(fact)).toMatchObject({
      standing: 'trusted', sets: [], complete: false, path: [{ from: { kind: 'turn', id: turn.id }, to: fact, grade: 'attributed' }],
    });
    expect(await belief.blame(fact)).toMatchObject({ cause: null, completedAt: null, grade: 'not_recorded' });
    expect(await belief.when(fact)).toMatchObject([{ standing: 'trusted', because: null, exact: false, to: null }]);
  }

  it('answer that nothing was recorded on SQLite', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'belief-why-'));
    try {
      const path = join(directory, 'memory.db');
      const old = createSQLiteAdapter(path);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 60_000 });
      const rows = await store510(wrapSyncAdapter(old));
      vi.useRealTimers();
      old.close();
      turnInto510(path);
      const store = createSQLiteAdapter(path);
      await saysSo(wrapSyncAdapter(store), rows);
      store.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.runIf(POSTGRES_ENABLED)('answer that nothing was recorded on Postgres', async () => {
    const postgres = await openPostgres();
    try {
      const store = (await postgres.open()) as AsyncStorageAdapter;
      const rows = await store510(store);
      await new Promise((resolve) => setTimeout(resolve, 2_050));
      await backTo510(postgres.pool as never);
      await migratePostgres(postgres.pool as never);
      await saysSo(store, rows);
    } finally {
      await postgres.close();
    }
  });
});
