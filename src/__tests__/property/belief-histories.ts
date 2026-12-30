/** Random histories for the belief engine, and a world of one tenant to run them in. */
import type { BeliefNode, Principal, Ref, StoreRequest } from '../../contracts/belief.js';
import { ProposalOnlyError, ResourceNotFoundError } from '../../contracts/errors.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { Stance, Statement, Voice } from '../../contracts/statement.js';
import type { MemoryVisibilityClass } from '../../contracts/visibility-class.js';
import type { KnowledgeMemory, KnowledgeState, NewKnowledgeMemory } from '../../contracts/types.js';
import type * as Adopt from '../../core/belief/adopt.js';
import type * as Admit from '../../core/belief/admit.js';
import type * as Commit from '../../core/belief/commit.js';
import type * as GraphModule from '../../core/belief/graph.js';
import type * as MapStore from '../../core/belief/map-store.js';
import type { Program } from '../../core/belief/program.js';
import type * as Rule from '../../core/belief/rule.js';
import { dropStretches } from './kit.js';
import type { Rng } from './kit.js';

/** The engine under test: the real one, or a copy with a planted fault. */
export type Engine = typeof Adopt & typeof Admit & typeof Commit & typeof GraphModule & typeof MapStore & typeof Rule;

export const START = 1_000;
/** What a row says that was concluded from others. */
export const CONCLUDED = { fact_subject: 'derived:x', tags: ['derived:x'] };
const SCOPES: MemoryScope[] = [
  { tenant_id: 't', system_id: 'a', workspace_id: 'w', scope_id: 's' },
  { tenant_id: 't', system_id: 'b', workspace_id: 'w', scope_id: 's' },
  { tenant_id: 't', system_id: 'a', workspace_id: 'v', scope_id: 's' },
];
/** 0 and 2 are two wordings of one value. The last ones have no slot. */
const CLAIMS: { fact: string; slot?: string; value?: string }[] = [
  { fact: 'uses mysql', slot: 'db', value: 'mysql' },
  { fact: 'uses postgres', slot: 'db', value: 'postgres' },
  { fact: 'the database is mysql', slot: 'db', value: 'mysql' },
  { fact: 'hosted in frankfurt', slot: 'host', value: 'frankfurt' },
  { fact: 'hosted in dublin', slot: 'host', value: 'dublin' },
  { fact: 'small team' },
  { fact: 'no review needed' },
  { fact: 'ships weekly' },
];
/** Other words for something, never used by a random step. */
const REWORDED = CLAIMS.length;
CLAIMS.push({ fact: 'mysql holds the data', slot: 'db', value: 'mysql' }, { fact: 'the dolphin one' }, { fact: 'data lives in mysql' });
/** Stretches of a turn. The third crosses the first two, the last is the whole sentence. */
const PIECES = [[0, 10], [10, 20], [5, 15], [0, 20]] as const;
export const SPEAKERS: Principal[] = [
  { id: 'ann', voice: 'person' },
  { id: 'bob', voice: 'person' },
  { id: 'operator', voice: 'operator' },
  { id: 'ci', voice: 'tool' },
  { id: 'linter', voice: 'tool' },
  { id: 'assistant', voice: 'model' },
  { id: 'planner', voice: 'model' },
  { id: 'hash-1', voice: 'document' },
];
const HOST: Principal = { id: 'operator', voice: 'operator' };

export type Step =
  | { op: 'say'; turn: number; piece: number; claim: number; scope: number; stance: Stance; role: 'for' | 'against' | 'echo'; reader?: number }
  | { op: 'teach'; who: number; claim: number; scope: number; ago: number; role: 'for' | 'against'; visibility?: MemoryVisibilityClass }
  /** Maintenance retires the row of a claim. */
  | { op: 'putAway'; claim: number; scope: number }
  | { op: 'read'; document: number; content: number; claim: number; scope: number }
  /** With `back` the first input is in turn derived from the claim, as when two notes quote each other. */
  | { op: 'derive'; claim: number; from: number[]; scope: number; turn?: number; back?: boolean }
  | { op: 'line'; line: number; from: number[]; scope: number; turn?: number }
  | { op: 'rule'; act: 'reject' | 'refuse' | 'close'; claim: number; scope: number; who: number; reach: 'scope' | 'workspace' | 'tenant' }
  | { op: 'withdraw'; turn: number; piece: number; who: number }
  | { op: 'undo'; ruling: number; who: number }
  | { op: 'approve'; ruling: number; who: number }
  | { op: 'adopt'; rows: { claim: number; state: KnowledgeState; retired: boolean; premise: boolean; ours?: boolean }[] }
  | { op: 'wait'; seconds: number };

export interface Life {
  /** Who said each turn, and how long after the start. */
  turns: { who: number; at: number }[];
  steps: Step[];
}

const pick = <T>(rng: Rng, items: readonly T[]): T => items[rng.int(items.length)];
const some = (rng: Rng, most: number, from: number[]) => Array.from({ length: 1 + rng.int(most) }, () => pick(rng, from));

function genStep(rng: Rng, turns: number, claims: number[]): Step {
  const claim = pick(rng, claims);
  const scope = rng.chance(0.85) ? 0 : rng.int(SCOPES.length);
  const who = rng.int(SPEAKERS.length);
  const turn = rng.int(turns);
  const beside = rng.chance(0.2) ? { turn } : {};
  const roll = rng.int(100);
  if (roll < 30) {
    const role = rng.chance(0.75) ? 'for' : rng.chance(0.7) ? 'against' : 'echo';
    const stance = role === 'against' ? 'denied' : rng.chance(0.75) ? 'asserted' : pick(rng, ['hedged', 'planned', 'quoted'] as const);
    return { op: 'say', turn, piece: rng.int(PIECES.length), claim, scope, stance, role, ...(rng.chance(0.3) && { reader: who }) };
  }
  if (roll < 40) return { op: 'teach', who, claim, scope, ago: rng.chance(0.7) ? 0 : rng.int(6), role: rng.chance(0.8) ? 'for' : 'against', ...(rng.chance(0.15) && { visibility: 'workspace' }) };
  if (roll < 43) return { op: 'read', document: rng.int(3), content: rng.int(2), claim, scope };
  if (roll < 67) return { op: 'derive', claim, from: some(rng, 2, claims), scope, back: rng.chance(0.4), ...beside };
  if (roll < 71) return { op: 'line', line: rng.int(3), from: some(rng, 2, claims), scope, ...beside };
  if (roll < 81) return { op: 'rule', act: pick(rng, ['reject', 'reject', 'refuse', 'close'] as const), claim, scope, who, reach: pick(rng, ['scope', 'workspace', 'tenant'] as const) };
  if (roll < 88) return { op: 'withdraw', turn, piece: rng.int(PIECES.length), who };
  if (roll < 92) return { op: rng.chance(0.7) ? 'undo' : 'approve', ruling: rng.int(8), who };
  if (roll < 94) {
    const state = () => pick(rng, ['trusted', 'trusted', 'provisional', 'candidate', 'disputed', 'superseded'] as const);
    return { op: 'adopt', rows: some(rng, 4, claims).map((claim) => ({ claim, state: state(), retired: rng.chance(0.3), premise: rng.chance(0.3), ours: rng.chance(0.5) })) };
  }
  if (roll < 96) return { op: 'putAway', claim, scope };
  return { op: 'wait', seconds: 1 + rng.int(3) };
}

export function genLife(rng: Rng, longest = 40): Life {
  const turns = Array.from({ length: 1 + rng.int(8) }, () => ({ who: rng.int(SPEAKERS.length), at: rng.int(12) - 4 }));
  const steps: Step[] = [];
  // The fewer things a life is about, the more its steps have to do with each other.
  const claims = some(rng, 8, CLAIMS.slice(0, REWORDED).map((_, i) => i));
  // People repeat themselves, often at once.
  for (let left = 2 + rng.int(longest - 1); left > 0; left -= 1) {
    const last = steps.at(-1);
    if (last?.op === 'putAway' && rng.chance(0.6)) steps.push({ ...last, op: 'teach', who: rng.int(SPEAKERS.length), ago: 0, role: 'for' });
    else steps.push(steps.length > 0 && rng.chance(0.15) ? pick(rng, steps.slice(-4)) : genStep(rng, turns.length, claims));
  }
  return { turns, steps };
}

export interface Rewording {
  life: Life;
  /** The step before which an operator withdraws each stretch, then who says what of it in other words. */
  withdrawn: { turn: number; piece: number; at: number }[];
  again: { which: number; piece: number; claim: number; scope: number }[];
}

export function genRewording(rng: Rng): Rewording {
  const life = genLife(rng, 14);
  life.steps = life.steps.filter((step) => step.op !== 'undo');
  const { turns, steps } = life;
  const withdrawn = Array.from({ length: 1 + rng.int(3) }, () => ({ turn: rng.int(turns.length), piece: rng.int(PIECES.length), at: rng.int(steps.length + 1) }));
  const again = Array.from({ length: 1 + rng.int(4) }, () => ({ which: rng.int(withdrawn.length), piece: rng.int(PIECES.length), claim: REWORDED + rng.int(3), scope: rng.int(2) }));
  return { life, withdrawn, again };
}

export const crosses = (left: number, right: number): boolean => PIECES[left][0] < PIECES[right][1] && PIECES[right][0] < PIECES[left][1];

export function* shrinkLife(life: Life): Iterable<Life> {
  for (const steps of dropStretches(life.steps)) yield { ...life, steps };
  for (let i = 0; i < life.steps.length; i += 1) {
    const step = life.steps[i] as Record<string, unknown>;
    for (const [key, value] of Object.entries(step)) {
      const plainer = typeof value === 'number' && value > 0 ? [0, value - 1] : Array.isArray(value) && value.length > 1 ? [...dropStretches(value)].filter((v) => v.length > 0) : [];
      for (const next of plainer) yield { ...life, steps: life.steps.map((held, j) => (j === i ? ({ ...step, [key]: next } as Step) : held)) };
    }
  }
}

/** One tenant in process memory, driven only through the programs of the engine. */
export class World {
  now = START;
  readonly facts = new Map<number, KnowledgeMemory>();
  private events = 0;
  readonly map: MapStore.BeliefMap;
  requests: StoreRequest['op'][] = [];
  /** What the last step asked to be recorded, and what was believed of each node before. */
  asked: { admission: Admit.Admission; before: Map<number, BeliefNode> } | null = null;

  constructor(private readonly engine: Engine, private readonly turns: Life['turns'] = []) {
    this.map = new engine.BeliefMap({
      record: () => ({ event: String((this.events += 1)), time: this.now }),
      insertFact: (row) => this.keep({ created_at: this.now, retired_at: null, ...row, id: this.facts.size + 1 } as KnowledgeMemory),
      patchFact: (id, patch) => this.keep({ ...this.facts.get(id)!, ...patch }),
    });
  }

  private keep(row: KnowledgeMemory): KnowledgeMemory {
    this.facts.set(row.id, row);
    return row;
  }

  run<T>(program: Program<T>): T {
    let step = program.next();
    while (!step.done) {
      this.requests.push(step.value.op);
      // A database answers with new objects each time.
      step = program.next(structuredClone(this.map.answer(step.value)));
    }
    return step.value;
  }

  row(claim: number, scope = 0): NewKnowledgeMemory {
    const { fact, slot, value } = CLAIMS[claim];
    return { ...SCOPES[scope], fact, normalized_fact: fact, slot_key: slot ?? null, fact_value: value ?? null, fact_type: 'reference', source: 'manual', confidence: 'high' };
  }

  statement(turn: number, piece: number, stance: Stance = 'asserted'): Statement {
    const { id, voice } = SPEAKERS[this.turns[turn].who];
    const [claimStart, claimEnd] = PIECES[piece];
    return {
      turnId: turn + 1, text: '', start: 0, end: 20, claimStart, claimEnd, alsoSays: [], stance, speaker: id, voice,
      occasion: 'one', saidAt: START + this.turns[turn].at, subject: null, slotKey: null, valueKey: null,
    };
  }

  private admit(admission: Admit.Admission): Admit.Admitted {
    this.asked = { admission, before: new Map(this.map.nodes) };
    return this.run(this.engine.admit(admission));
  }

  putAway(claim: number, scope = 0): void {
    const row = this.facts.get(this.ref(claim, scope)?.id ?? 0);
    if (row?.retired_at === null) this.keep({ ...row, retired_at: this.now, retired_reason: 'maintenance' });
  }

  /** The latest fact for a claim in a scope. */
  ref(claim: number, scope = 0): Ref | null {
    const { system_id, workspace_id } = SCOPES[scope];
    const node = this.nodes().filter((n) => n.kind === 'claim' && n.claim_key === CLAIMS[claim].fact && n.system_id === system_id && n.workspace_id === workspace_id).at(-1);
    return node ? { kind: 'fact', id: node.ref_id } : null;
  }

  nodes(): BeliefNode[] {
    return [...this.map.nodes.values()];
  }

  /** What is believed about a claim now, in the first scope. */
  standing(claim: number, scope = 0): string | undefined {
    const ref = this.ref(claim, scope);
    return this.nodes().find((node) => node.kind === 'claim' && node.ref_id === ref?.id)?.standing;
  }

  teach(who: Principal, claim: number, { scope = 0, ago = 0, role = 'for' as 'for' | 'against', stance = (role === 'for' ? 'asserted' : 'denied') as Stance, visibility = undefined as MemoryVisibilityClass | undefined } = {}): Admit.Admitted {
    const statement = { ref: null, origin: who.id, voice: who.voice, occasion: null, stance, saidAt: ago === 0 ? null : this.now - ago };
    const row = { ...this.row(claim, scope), ...(visibility && { visibility_class: visibility }) };
    return this.admit({ scope: SCOPES[scope], principal: who, statement, claim: row, role, now: this.now });
  }

  say(turn: number, claim: number, { piece = 0, scope = 0, stance = 'asserted' as Stance, role = 'for' as 'for' | 'against' | 'echo', reader = HOST as Principal | number } = {}): Admit.Admitted {
    const statement = this.statement(turn, piece, stance);
    const principal = typeof reader === 'number' ? SPEAKERS[reader] : reader;
    return this.admit({ scope: SCOPES[scope], principal, statement, claim: this.row(claim, scope), role, now: this.now });
  }

  derive(claim: number, from: Admit.Basis[], scope = 0): number {
    return this.run(this.engine.derive({ scope: SCOPES[scope], principal: HOST, out: { claim: this.row(claim, scope) }, from, recipe: 'rule', now: this.now })).node;
  }

  rule(who: Principal, act: Rule.RulingInput['act'], target: Ref, reach: 'scope' | 'workspace' | 'tenant' = 'scope', scope = 0): { ruling: number; act: string } {
    return this.decide(scope, (draft) => this.engine.decide(draft, who, { act, target, reason: 'wrong', reach }));
  }

  undo(who: Principal, ruling: number): { ruling: number; act: string } {
    return this.decide(0, (draft) => this.engine.undo(draft, who, ruling, 'right after all'));
  }

  approve(who: Principal, ruling: number): { ruling: number; act: string } {
    return this.decide(0, (draft) => this.engine.approve(draft, who, ruling, 'agreed'));
  }

  private decide(scope: number, step: (draft: Commit.Draft) => ReturnType<typeof Rule.decide>) {
    const { open, commit } = this.engine;
    const now = this.now;
    return this.run(
      (function* () {
        const draft = yield* open(SCOPES[scope], now);
        const { ruling_id, act } = yield* step(draft);
        const { ids } = yield* commit(draft);
        return { ruling: ids.get(ruling_id)!, act };
      })(),
    );
  }

  /** Rows that no program wrote, adopted in one batch: as an older version left them, or as a host of `ours` did. */
  adopt(rows: { claim: number; state: KnowledgeState; retired?: boolean; premise?: boolean; ours?: boolean }[]): KnowledgeMemory[] {
    const old = rows.map(({ claim, state, retired, premise }, i) =>
      this.keep({ ...this.row(claim), ...(premise && i > 0 ? CONCLUDED : { tags: [] }), id: this.facts.size + 1, knowledge_state: state, created_at: this.now - rows.length + i, retired_at: retired ? this.now : null, evidence_count: 9 } as unknown as KnowledgeMemory),
    );
    const legacy = old.map((row, i) => ({ row, ...(rows[i].premise && i > 0 && { premises: [old[i - 1].id] }), ...(rows[i].ours && { saidAt: row.created_at }) }));
    this.run(this.engine.adopt(SCOPES[0], legacy, this.now));
    return old;
  }

  /** False when the step names something that is not there or may not be done. */
  take(step: Step): boolean {
    try {
      this.apply(step);
      return true;
    } catch (error) {
      if (error instanceof ResourceNotFoundError || error instanceof ProposalOnlyError) return false;
      throw error;
    }
  }

  private apply(step: Step): void {
    this.asked = null;
    if (step.op === 'wait') this.now += step.seconds;
    else if (step.op === 'say') this.say(step.turn, step.claim, step);
    else if (step.op === 'teach') this.teach(SPEAKERS[step.who], step.claim, step);
    else if (step.op === 'putAway') this.putAway(step.claim, step.scope);
    else if (step.op === 'adopt') this.adopt(step.rows);
    else if (step.op === 'withdraw') this.rule(SPEAKERS[step.who], 'withdraw', this.stretch(step.turn, step.piece));
    else if (step.op === 'undo') this.undo(SPEAKERS[step.who], step.ruling + 1);
    else if (step.op === 'approve') {
      if (this.map.rulings.get(step.ruling + 1)?.act === 'propose') this.approve(SPEAKERS[step.who], step.ruling + 1);
    } else if (step.op === 'rule') {
      const target = this.ref(step.claim, step.scope);
      if (target) this.rule(SPEAKERS[step.who], step.act, target, step.reach, step.scope);
    } else if (step.op === 'read') {
      const statement = { ref: { kind: 'document', id: step.document + 1, start: 0, end: 9 } as const, origin: `hash-${step.content}`, voice: 'document' as Voice, occasion: null, stance: 'asserted' as const, saidAt: START };
      this.admit({ scope: SCOPES[step.scope], principal: HOST, statement, claim: this.row(step.claim, step.scope), role: 'for', now: this.now });
    } else {
      const from: Admit.Basis[] = step.from.flatMap((claim) => this.ref(claim, step.scope) ?? []);
      if (step.turn !== undefined) from.push(this.statement(step.turn, 0));
      if (from.length === 0) return;
      const part: Ref | null = step.op === 'line' ? { kind: 'summary', id: 1, start: step.line * 10, end: step.line * 10 + 9 } : null;
      const out = step.op === 'derive' ? { claim: this.row(step.claim, step.scope) } : { part: part! };
      this.run(this.engine.derive({ scope: SCOPES[step.scope], principal: HOST, out, from, recipe: 'rule', now: this.now }));
      const [first] = step.from;
      if (step.op === 'derive' && step.back && this.ref(first, step.scope)) this.derive(first, [this.ref(step.claim, step.scope)!], step.scope);
    }
  }

  stretch(turn: number, piece: number): Ref {
    const [start, end] = PIECES[piece];
    return { kind: 'turn', id: turn + 1, start, end };
  }

  rebuild(): ReturnType<GraphModule.Graph['rebuild']> extends Program<infer T> ? T : never {
    return this.run(new this.engine.Graph().rebuild(100));
  }
}

/** Whether some claim or part can reach itself through its supports. */
export function hasLoop({ map }: World): boolean {
  const next = new Map<number, number[]>();
  for (const support of map.supports.values()) {
    if (support.role !== 'for') continue;
    for (const id of support.inputs) next.set(id, [...(next.get(id) ?? []), support.out_node]);
  }
  return [...next.keys()].some((start) => {
    const seen = new Set<number>();
    for (let wave = next.get(start)!; wave.length > 0; wave = wave.flatMap((id) => (seen.has(id) ? [] : (seen.add(id), next.get(id) ?? [])))) {
      if (wave.includes(start)) return true;
    }
    return false;
  });
}
