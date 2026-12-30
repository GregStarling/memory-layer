/**
 * A small deterministic property-testing kit. No dependencies.
 *
 * - `createRng`: seeded PRNG. Only the choice of the first seed reads the clock.
 * - `gen*`: generators for scopes, Unicode text, timestamps, facts, turns and
 *   whole operation histories.
 * - `check`: runs a property, prints the seed of a failing case, shrinks it until
 *   no single deletion or simplification still fails, and prints the result as
 *   code that can be pasted into a test.
 *
 * Environment: PROPERTY_RUNS sets the number of cases per property, PROPERTY_SEED
 * the first seed. Case `i` uses seed `first + i`, so the printed seed with
 * PROPERTY_RUNS=1 replays exactly the case that failed. Without PROPERTY_SEED the
 * first seed follows from the name of the property alone, so an unrelated change or
 * a release never meets a new case. PROPERTY_SEED=today, which CI sets, looks at new
 * cases every day.
 */
import type { ActorRef, MemoryVisibilityClass } from '../../contracts/coordination.js';
import type { MemoryScope, ScopeLevel } from '../../contracts/identity.js';
import type { MemoryEventEntityKind, MemoryEventType } from '../../contracts/temporal.js';
import { ASSOCIATION_TYPES, FACT_TYPES, KNOWLEDGE_CLASSES, KNOWLEDGE_STATES } from '../../contracts/types.js';
import type {
  AssociationTargetKind,
  AssociationType,
  FactType,
  KnowledgeClass,
  KnowledgeState,
  PlaybookStatus,
  TurnRole,
  WorkItemStatus,
} from '../../contracts/types.js';
import type { ContextEscalationPolicy } from '../../contracts/context-contract.js';
import * as fields from './fields.js';
import { some, T0 } from './fields.js';
import type { Makers } from './fields.js';

export { T0 };

export type MaybePromise<T> = T | Promise<T>;

// ── Randomness ──────────────────────────────────────────────────────────────

export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Uniform integer in [0, limit). */
  int(limit: number): number;
  chance(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

/** mulberry32: the same seed gives the same stream on every platform. */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (limit: number): number => Math.floor(next() * limit);
  return {
    next,
    int,
    chance: (probability) => next() < probability,
    pick: (items) => items[int(items.length)],
  };
}

function hashText(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

// ── Value generators ────────────────────────────────────────────────────────

/**
 * Named scopes. Each differs from A in exactly one field, apart from G, which
 * swaps the values of two fields, and H, which leaves the optional fields out.
 */
export const SCOPES = {
  A: { tenant_id: 't1', system_id: 's1', workspace_id: 'w1', collaboration_id: 'c1', scope_id: 'p1' },
  B: { tenant_id: 't1', system_id: 's1', workspace_id: 'w1', collaboration_id: 'c1', scope_id: 'p2' },
  C: { tenant_id: 't1', system_id: 's1', workspace_id: 'w1', collaboration_id: 'c2', scope_id: 'p1' },
  D: { tenant_id: 't1', system_id: 's2', workspace_id: 'w1', collaboration_id: 'c1', scope_id: 'p1' },
  E: { tenant_id: 't1', system_id: 's1', workspace_id: 'w2', collaboration_id: 'c1', scope_id: 'p1' },
  F: { tenant_id: 't2', system_id: 's1', workspace_id: 'w1', collaboration_id: 'c1', scope_id: 'p1' },
  G: { tenant_id: 't1', system_id: 'p1', workspace_id: 'w1', collaboration_id: 'c1', scope_id: 's1' },
  H: { tenant_id: 't1', system_id: 's1', scope_id: 'p1' },
} as const satisfies Record<string, MemoryScope>;
export type ScopeName = keyof typeof SCOPES;
export const LEVELS: readonly ScopeLevel[] = ['scope', 'workspace', 'system', 'tenant'];
export const VISIBILITIES: readonly MemoryVisibilityClass[] = [
  'private',
  'shared_collaboration',
  'workspace',
  'tenant',
];

/** A scope from tiny alphabets, so that fields often collide, are swapped or are left out. */
export function genScope(rng: Rng): MemoryScope {
  const name = (): string => rng.pick(['x', 'y', 'default', 'é', 'a::b']);
  const scope: MemoryScope = { tenant_id: name(), system_id: name(), scope_id: name() };
  if (rng.chance(0.6)) scope.workspace_id = rng.pick(['', name(), ' x ']);
  if (rng.chance(0.6)) scope.collaboration_id = rng.pick(['', name(), ' x ']);
  return scope;
}

/**
 * Words every search engine keeps whole: none is an English stop word, none is a
 * prefix of another, and none shares a stem with another.
 */
export const WORDS = ['alpha', 'bravo', 'kilo', 'tango', 'zulu', 'mango7'] as const;
export const HASHES = ['h1', 'h2'] as const;
/** Names of projections. The adapters move the one named "temporal" themselves with every event. */
export const WATERMARKS = ['x', 'y'] as const;
export const genWords = (rng: Rng, max = 4): string =>
  Array.from({ length: 1 + rng.int(max) }, () => rng.pick(WORDS)).join(' ');

const ODD_TEXT = [
  '"', "'", '*', ':', '(', ')', '-', '^', '\\', '%', '_', ';', '--', 'AND', 'OR', 'NOT', 'NEAR', '->', '?', '#',
  'é', 'e\u0301', 'ß', 'İ', '中文', '日本語', 'العربية', '👩‍👩‍👧', '\u200b', '\u202e', '\n', '\t', ' ', '\r\n',
  '__proto__', 'constructor', '$1', '{}', '[]', '</script>',
] as const;

/** Text with operators, accents, scripts, emoji and control characters. Always well-formed Unicode. */
export function genText(rng: Rng, max = 6): string {
  const parts = Array.from({ length: 1 + rng.int(max) }, () =>
    rng.chance(0.4) ? rng.pick(WORDS) : rng.pick(ODD_TEXT),
  );
  const text = parts.join(rng.pick(['', ' ']));
  return text.trim().length > 0 ? text : `${text}${rng.pick(WORDS)}`;
}

/** An offset from {@link T0}: often equal to an earlier one, sometimes far back or ahead. */
export function genOffset(rng: Rng): number {
  return rng.pick([0, 0, 1, 1, 2, -1, -5, 10, 3600, -86_400, 400 * 86_400, -400 * 86_400]);
}

// ── Operation histories ─────────────────────────────────────────────────────

export const ACTORS = {
  ann: { actor_kind: 'agent', actor_id: 'ann', system_id: 's1', display_name: 'Ann', metadata: null },
  bob: { actor_kind: 'agent', actor_id: 'bob', system_id: null, display_name: null, metadata: { team: 'red' } },
  // The same id as Ann, but another kind of actor.
  ann2: { actor_kind: 'human', actor_id: 'ann', system_id: 's1', display_name: null, metadata: null },
} as const satisfies Record<string, ActorRef>;
export type ActorName = keyof typeof ACTORS;

/** A reference to an entity by the label its creating operation gave it. */
export type Ref = string;
export type LinkEnd = [kind: AssociationTargetKind, ref: Ref];

/** Fields given under the names and with the values of the contract, times included. See fields.ts. */
interface With<T> { with?: Partial<T> }
export interface TurnOp extends With<fields.TurnRest> { op: 'turn'; as: Ref; scope: ScopeName; session: string; role: TurnRole; text: string; at?: number; priority?: number; tokens?: number }
export interface FactOp extends With<fields.FactRest> {
  op: 'fact'; as: Ref; scope: ScopeName; text: string; type?: FactType; state?: KnowledgeState; class?: KnowledgeClass;
  visibility?: MemoryVisibilityClass; trust?: number; tags?: string[]; at?: number; from?: number; until?: number; slot?: string;
  why?: string; negated?: boolean; turns?: Ref[]; summary?: Ref; retired?: number; superseded?: number;
}
export interface CandidateOp extends With<fields.CandidateRest> { op: 'candidate'; as: Ref; scope: ScopeName; summary: Ref; text: string; trust?: number; at?: number; fact?: Ref }
export interface EvidenceOp extends With<fields.EvidenceRest> { op: 'evidence'; as: Ref; scope: ScopeName; fact?: Ref; candidate?: Ref; turn?: Ref; summary?: Ref; text: string; at?: number }

/** Exactly one storage call each, apart from `wait` and `look` (none), `batch` (one) and `atomic` (a transaction). */
export type Op =
  | { op: 'wait'; seconds: number }
  /** Reads everything there is to read. Without it only the end does, and an answer kept from before cannot show. */
  | { op: 'look' }
  | TurnOp
  | { op: 'archive'; turn: Ref; log: Ref; at: number }
  | { op: 'summary'; as: Ref; scope: ScopeName; session: string; text: string; from: Ref; to: Ref; tags?: string[]; until?: number } & With<fields.SummaryRest>
  | { op: 'expireSummary'; summary: Ref }
  | { op: 'extract'; summary: Ref; at: number }
  | { op: 'markPromoted'; summary: Ref; fact: Ref }
  | { op: 'log'; as: Ref; scope: ScopeName; session: string; summary: Ref; from: Ref; to: Ref; model?: boolean; error?: string; at?: number } & With<fields.LogRest>
  | FactOp
  | {
      op: 'updateFact'; fact: Ref; state?: KnowledgeState; trust?: number; notes?: string | null; confirmed?: number; disputed?: number | null; used?: number;
    } & With<fields.FactPatchRest>
  | { op: 'touch'; fact: Ref }
  | { op: 'touchAll'; facts: Ref[] }
  | { op: 'retire'; fact: Ref; at?: number; maintenance?: boolean }
  | { op: 'supersede'; fact: Ref; by: Ref }
  | CandidateOp
  | { op: 'promote'; as: Ref; candidate: Ref; scope: ScopeName; text: string; visibility?: MemoryVisibilityClass } & With<fields.FactRest>
  | { op: 'dropCandidates'; scope: ScopeName; before: number }
  | EvidenceOp
  | { op: 'audit'; as: Ref; scope: ScopeName; text: string; fact?: Ref; related?: Ref; summary?: Ref; at?: number } & With<fields.AuditRest>
  | { op: 'work'; as: Ref; scope: ScopeName; title: string; status?: WorkItemStatus; visibility?: MemoryVisibilityClass; session?: string; detail?: string; summary?: Ref; at?: number } & With<fields.WorkRest>
  | { op: 'setStatus'; work: Ref; status: WorkItemStatus }
  | { op: 'updateWork'; work: Ref; title?: string; status?: WorkItemStatus; visibility?: MemoryVisibilityClass; detail?: string | null; expect?: number }
  | { op: 'deleteWork'; work: Ref }
  | { op: 'claim'; as: Ref; scope: ScopeName; work: Ref; by: ActorName; visibility: MemoryVisibilityClass; lease?: number; session?: string; at?: number }
  | { op: 'renew'; claim: Ref; by: ActorName; lease?: number }
  | { op: 'release'; claim: Ref; by: ActorName; reason?: string }
  | { op: 'reapClaims'; scope: ScopeName }
  | { op: 'handoff'; as: Ref; scope: ScopeName; work: Ref; from: ActorName; to: ActorName; text: string; visibility: MemoryVisibilityClass; until?: number; at?: number; session?: string; bundle?: string }
  | { op: 'accept' | 'reject' | 'cancel'; handoff: Ref; by: ActorName; reason?: string }
  | { op: 'reapHandoffs'; scope: ScopeName }
  | { op: 'playbook'; as: Ref; scope: ScopeName; title: string; text: string; status?: PlaybookStatus; visibility?: MemoryVisibilityClass; tags?: string[]; summary?: Ref; at?: number } & With<fields.PlaybookRest>
  | { op: 'revise'; as: Ref; playbook: Ref; text: string; at?: number } & With<fields.RevisionRest>
  | { op: 'editPlaybook'; playbook: Ref; title?: string; text?: string; status?: PlaybookStatus; why?: string | null } & With<fields.PlaybookPatchRest>
  | { op: 'usePlaybook'; playbook: Ref }
  | { op: 'link'; as: Ref; scope: ScopeName; from: LinkEnd; to: LinkEnd; type: AssociationType; visibility?: MemoryVisibilityClass; confidence?: number; at?: number } & With<fields.LinkRest>
  | { op: 'unlink'; link: Ref }
  | { op: 'state'; scope: ScopeName; session: string; objective: string; at: number } & With<fields.StateRest>
  | { op: 'doc'; as: Ref; scope: ScopeName; title: string; hash: string } & With<fields.DocRest>
  | { op: 'updateDoc'; doc: Ref; status?: 'pending' | 'processed' | 'failed'; hash?: string; count?: number; processed?: number | null }
  | { op: 'config'; scope: ScopeName; key: string; value: string }
  | { op: 'contract'; scope: ScopeName; name: string | null; budget: number | null } & With<fields.ContractRest>
  | { op: 'dropContract'; scope: ScopeName; name: string }
  | { op: 'invariant'; scope: ScopeName; id: string; text: string } & With<fields.InvariantRest>
  | { op: 'dropInvariant'; scope: ScopeName; id: string }
  | { op: 'policy'; scope: ScopeName } & With<ContextEscalationPolicy>
  | { op: 'monitor'; scope: ScopeName; turns: number } & With<fields.MonitorRest>
  /** An event written by the caller. `about` is not a label: it may name nothing the adapter knows. */
  | { op: 'event'; scope: ScopeName; kind: MemoryEventEntityKind; about: string; type: MemoryEventType; session?: string; at?: number } & With<fields.EventRest>
  | { op: 'watermark'; name: string; last: number } & With<fields.WatermarkRest>
  /** One batch insert. An item with empty text is invalid, and then nothing may be stored. */
  | { op: 'batch'; items: TurnOp[] | FactOp[] | CandidateOp[] | EvidenceOp[] }
  /** A transaction. With `fail` its body throws after the last operation. */
  | { op: 'atomic'; ops: Op[]; fail?: boolean }
  /** A nested transaction that throws, the throw being caught by the outer one. */
  | { op: 'caught'; ops: Op[] };
export type OpName = Op['op'];
export type History = Op[];

function optional<K extends string, V>(rng: Rng, probability: number, key: K, make: () => V): { [P in K]?: V } {
  return rng.chance(probability) ? ({ [key]: make() } as { [P in K]?: V }) : {};
}

/** Now and then a few of the fields that have no short name. */
function rest<T>(rng: Rng, makers: Makers<T>): { with?: Partial<T> } {
  const picked = rng.chance(0.4) ? some(rng, makers) : {};
  return Object.keys(picked).length > 0 ? { with: picked } : {};
}

export function genTurn(rng: Rng, as: Ref, scope: ScopeName, text: (rng: Rng) => string = genWords): TurnOp {
  return {
    op: 'turn', as, scope,
    session: rng.pick(['s1', 's2']),
    role: rng.pick(['user', 'assistant', 'system'] as const),
    text: text(rng),
    ...optional(rng, 0.5, 'at', () => genOffset(rng)),
    ...optional(rng, 0.2, 'priority', () => rng.pick([0, 0.5, 2])),
    ...optional(rng, 0.2, 'tokens', () => rng.int(50)),
    ...rest(rng, fields.TURN),
  };
}

export function genFact(rng: Rng, as: Ref, scope: ScopeName, text: (rng: Rng) => string = genWords): FactOp {
  return {
    op: 'fact', as, scope,
    text: text(rng),
    ...optional(rng, 0.3, 'type', () => rng.pick(FACT_TYPES)),
    ...optional(rng, 0.3, 'state', () => rng.pick(KNOWLEDGE_STATES)),
    ...optional(rng, 0.3, 'class', () => rng.pick(KNOWLEDGE_CLASSES)),
    ...optional(rng, 0.5, 'visibility', () => rng.pick(VISIBILITIES)),
    ...optional(rng, 0.3, 'trust', () => rng.pick([0, 0.25, 0.5, 1])),
    ...optional(rng, 0.3, 'tags', () => rng.pick([['red'], ['red', 'blue'], ['é']])),
    ...optional(rng, 0.5, 'at', () => genOffset(rng)),
    ...optional(rng, 0.1, 'from', () => 0),
    ...optional(rng, 0.1, 'until', () => 3600),
    ...optional(rng, 0.2, 'slot', () => rng.pick(['db', 'os'])),
    ...optional(rng, 0.1, 'why', () => text(rng)),
    ...optional(rng, 0.1, 'negated', () => true),
    ...optional(rng, 0.03, 'retired', () => genOffset(rng)),
    ...optional(rng, 0.03, 'superseded', () => genOffset(rng)),
    ...rest(rng, fields.FACT),
  };
}

export interface HistoryOptions {
  /** Most operations. The length is drawn from 1 to this. */
  max?: number;
  /** Drawn from for each operation. Without it: A and two others, which are drawn for each history. */
  scopes?: readonly ScopeName[];
  /** Relative weight of each operation. Missing ones never occur. */
  weights?: Partial<Record<OpName, number>>;
  text?: (rng: Rng) => string;
  /** How often a reference points at something that was never created. */
  dangling?: number;
  visibilities?: readonly MemoryVisibilityClass[];
}

export const ALL_OPS: Partial<Record<OpName, number>> = {
  wait: 6, look: 3, turn: 6, archive: 3, summary: 4, expireSummary: 1, extract: 1, markPromoted: 1, log: 2,
  fact: 9, updateFact: 3, touch: 2, touchAll: 2, retire: 4, supersede: 3,
  candidate: 3, promote: 2, dropCandidates: 1, evidence: 2, audit: 2,
  work: 5, setStatus: 3, updateWork: 4, deleteWork: 1,
  claim: 7, renew: 3, release: 4, reapClaims: 1,
  handoff: 4, accept: 3, reject: 1, cancel: 1, reapHandoffs: 1,
  playbook: 3, revise: 2, editPlaybook: 2, usePlaybook: 1, link: 4, unlink: 1,
  state: 1, doc: 1, updateDoc: 1, config: 1, contract: 1, dropContract: 1, invariant: 1, dropInvariant: 1, policy: 1, monitor: 1, event: 1, watermark: 1,
  batch: 2, atomic: 2, caught: 1,
};

const PREFIX = {
  turn: 't', summary: 'm', log: 'l', fact: 'f', candidate: 'n', evidence: 'e', work: 'w', claim: 'c', handoff: 'h',
  playbook: 'p', revision: 'r', link: 'k', doc: 'd', audit: 'a',
} as const;
type LabelKind = keyof typeof PREFIX;

/** What has to exist before an operation can do anything. */
const NEEDS: Partial<Record<OpName, LabelKind[]>> = {
  archive: ['turn', 'log'], summary: ['turn'], expireSummary: ['summary'], extract: ['summary'], markPromoted: ['summary', 'fact'], log: ['summary', 'turn'],
  updateFact: ['fact'], touch: ['fact'], touchAll: ['fact'], retire: ['fact'], supersede: ['fact'], candidate: ['summary'], promote: ['candidate'],
  setStatus: ['work'], updateWork: ['work'], deleteWork: ['work'], claim: ['work'], renew: ['claim'], release: ['claim'], handoff: ['work'],
  accept: ['handoff'], reject: ['handoff'], cancel: ['handoff'], revise: ['playbook'], editPlaybook: ['playbook'], usePlaybook: ['playbook'],
  link: ['fact'], unlink: ['link'], updateDoc: ['doc'],
};

/**
 * Leaves out about half of the operations. Histories of a few kinds of operation
 * go deeper into one lifecycle than histories that do a little of everything.
 */
function someOf(rng: Rng, weights: Partial<Record<OpName, number>>): OpName[] {
  const names = (Object.keys(weights) as OpName[]).filter((name) => weights[name]! > 0);
  const kept = new Set(rng.chance(0.25) ? names : names.filter(() => rng.chance(0.4)));
  const add = (name: OpName): void => {
    kept.add(name);
    // Each kind is made by the operation of the same name, apart from revisions, which nothing needs.
    for (const kind of NEEDS[name] ?? []) if (!kept.has(kind as OpName)) add(kind as OpName);
  };
  [...kept].forEach(add);
  // There has to be something that can always be done.
  if (![...kept].some((name) => name in PREFIX && !NEEDS[name])) kept.add(names.find((name) => name in PREFIX && !NEEDS[name]) ?? 'fact');
  return [...kept];
}

/**
 * A random history. Operations name what they act on by label, so deleting one
 * operation never changes what another refers to. That is what makes shrinking work.
 */
export function genHistory(rng: Rng, options: HistoryOptions = {}): History {
  const { max = 24, scopes = ['A', ...Array.from({ length: 2 }, () => rng.pick(Object.keys(SCOPES) as ScopeName[]))], weights = ALL_OPS, text = genWords, dangling = 0, visibilities = VISIBILITIES } = options;
  const made = new Map<LabelKind, Ref[]>();
  const counts = new Map<LabelKind, number>();
  const label = (kind: LabelKind): Ref => {
    const count = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, count);
    const ref = `${PREFIX[kind]}${count}`;
    made.set(kind, [...(made.get(kind) ?? []), ref]);
    return ref;
  };
  const known = (kind: LabelKind): boolean => (made.get(kind)?.length ?? 0) > 0;
  const ref = (kind: LabelKind): Ref => {
    const refs = made.get(kind) ?? [];
    if (refs.length === 0 || (dangling > 0 && rng.chance(dangling))) return `${PREFIX[kind]}0`;
    // Recent things are acted on more often, so that lifecycles get deep.
    return rng.chance(0.6) ? refs[refs.length - 1] : rng.pick(refs);
  };
  const scope = (): ScopeName => rng.pick(scopes);
  const session = (): string => rng.pick(['s1', 's2']);
  const visibility = (): MemoryVisibilityClass => rng.pick(visibilities);
  const actor = (): ActorName => rng.pick(['ann', 'ann', 'bob', 'ann2'] as const);
  const fact = (): FactOp => {
    const op = genFact(rng, label('fact'), scope(), text);
    if (op.visibility) op.visibility = visibility();
    if (known('turn') && rng.chance(0.2)) op.turns = [ref('turn')];
    if (known('summary') && rng.chance(0.2)) op.summary = ref('summary');
    return op;
  };
  const candidate = (): CandidateOp => ({
    op: 'candidate', as: label('candidate'), scope: scope(), summary: ref('summary'), text: text(rng),
    ...optional(rng, 0.3, 'trust', () => rng.pick([0, 0.5, 1])),
    ...optional(rng, 0.3, 'at', () => genOffset(rng)),
    ...(known('fact') && rng.chance(0.05) ? { fact: ref('fact') } : {}),
    ...rest(rng, fields.CANDIDATE),
  });
  const evidence = (): EvidenceOp => ({
    op: 'evidence', as: label('evidence'), scope: scope(), text: text(rng),
    ...(known('fact') && rng.chance(0.7) ? { fact: ref('fact') } : {}),
    ...(known('candidate') && rng.chance(0.4) ? { candidate: ref('candidate') } : {}),
    ...(known('turn') && rng.chance(0.4) ? { turn: ref('turn') } : {}),
    ...(known('summary') && rng.chance(0.3) ? { summary: ref('summary') } : {}),
    ...optional(rng, 0.3, 'at', () => genOffset(rng)),
    ...rest(rng, fields.EVIDENCE),
  });

  const make = (name: OpName, nested: boolean): Op | null => {
    if (dangling === 0 && (NEEDS[name] ?? []).some((kind) => !known(kind))) return null;
    switch (name) {
      case 'wait': return { op: 'wait', seconds: rng.pick([1, 1, 5, 30, 300, 301, 90_000]) };
      case 'look': return { op: 'look' };
      case 'turn': return genTurn(rng, label('turn'), scope(), text);
      case 'archive': return { op: 'archive', turn: ref('turn'), log: ref('log'), at: genOffset(rng) };
      case 'summary': return {
        op: 'summary', as: label('summary'), scope: scope(), session: session(), text: text(rng), ...(() => { const turn = ref('turn'); return { from: turn, to: turn }; })(),
        ...optional(rng, 0.3, 'tags', () => ['red']), ...optional(rng, 0.3, 'until', () => rng.pick([1, 60])),
        ...rest(rng, fields.SUMMARY),
      };
      case 'expireSummary': return { op: 'expireSummary', summary: ref('summary') };
      case 'extract': return { op: 'extract', summary: ref('summary'), at: genOffset(rng) };
      case 'markPromoted': return { op: 'markPromoted', summary: ref('summary'), fact: ref('fact') };
      case 'log': return {
        op: 'log', as: label('log'), scope: scope(), session: session(), summary: ref('summary'), ...(() => { const turn = ref('turn'); return { from: turn, to: turn }; })(),
        ...optional(rng, 0.4, 'model', () => rng.chance(0.5)), ...optional(rng, 0.2, 'error', () => text(rng)), ...optional(rng, 0.3, 'at', () => genOffset(rng)),
        ...rest(rng, fields.LOG),
      };
      case 'fact': return fact();
      case 'updateFact': return {
        op: 'updateFact', fact: ref('fact'),
        ...optional(rng, 0.4, 'state', () => rng.pick(['provisional', 'trusted', 'disputed'] as const)),
        ...optional(rng, 0.4, 'trust', () => rng.pick([0, 0.5, 1])), ...optional(rng, 0.2, 'notes', () => rng.pick([null, 'seen'])),
        ...optional(rng, 0.2, 'confirmed', () => rng.int(4)), ...optional(rng, 0.2, 'disputed', () => rng.pick([null, 0])), ...optional(rng, 0.2, 'used', () => rng.int(4)),
        ...rest(rng, fields.FACT_PATCH),
      };
      case 'touch': return { op: 'touch', fact: ref('fact') };
      case 'touchAll': return { op: 'touchAll', facts: Array.from({ length: 1 + rng.int(3) }, () => ref('fact')) };
      case 'retire': return { op: 'retire', fact: ref('fact'), ...optional(rng, 0.3, 'at', () => genOffset(rng)), ...optional(rng, 0.3, 'maintenance', () => true) };
      case 'supersede': return { op: 'supersede', fact: ref('fact'), by: ref('fact') };
      case 'candidate': return candidate();
      case 'promote': return { op: 'promote', as: label('fact'), candidate: ref('candidate'), scope: scope(), text: text(rng), ...optional(rng, 0.4, 'visibility', visibility), ...rest(rng, fields.FACT) };
      case 'dropCandidates': return { op: 'dropCandidates', scope: scope(), before: rng.pick([0, 1, 3600]) };
      case 'evidence': return evidence();
      case 'audit': return {
        op: 'audit', as: label('audit'), scope: scope(), text: text(rng), ...(known('fact') && rng.chance(0.7) ? { fact: ref('fact') } : {}), ...(known('fact') && rng.chance(0.3) ? { related: ref('fact') } : {}),
        ...(known('summary') && rng.chance(0.3) ? { summary: ref('summary') } : {}), ...optional(rng, 0.4, 'at', () => genOffset(rng)), ...rest(rng, fields.AUDIT),
      };
      case 'work': return {
        op: 'work', as: label('work'), scope: scope(), title: text(rng), ...optional(rng, 0.3, 'status', () => rng.pick(['open', 'in_progress', 'blocked', 'done'] as const)),
        ...optional(rng, 0.5, 'visibility', visibility), ...optional(rng, 0.3, 'session', session), ...optional(rng, 0.2, 'detail', () => text(rng)), ...optional(rng, 0.4, 'at', () => genOffset(rng)),
        ...(known('summary') && rng.chance(0.2) ? { summary: ref('summary') } : {}), ...rest(rng, fields.WORK),
      };
      case 'setStatus': return { op: 'setStatus', work: ref('work'), status: rng.pick(['open', 'in_progress', 'blocked', 'done'] as const) };
      case 'updateWork': return {
        op: 'updateWork', work: ref('work'), ...optional(rng, 0.4, 'title', () => text(rng)), ...optional(rng, 0.3, 'status', () => rng.pick(['open', 'blocked', 'done'] as const)),
        ...optional(rng, 0.3, 'visibility', visibility), ...optional(rng, 0.2, 'detail', () => rng.pick([null, 'more'])), ...optional(rng, 0.5, 'expect', () => 1 + rng.int(3)),
      };
      case 'deleteWork': return { op: 'deleteWork', work: ref('work') };
      case 'claim': return { op: 'claim', as: label('claim'), scope: scope(), work: ref('work'), by: actor(), visibility: visibility(), ...optional(rng, 0.7, 'lease', () => rng.pick([1, 5, 30])), ...optional(rng, 0.3, 'session', session) };
      case 'renew': return { op: 'renew', claim: ref('claim'), by: actor(), ...optional(rng, 0.5, 'lease', () => rng.pick([1, 5, 30])) };
      case 'release': return { op: 'release', claim: ref('claim'), by: actor(), ...optional(rng, 0.3, 'reason', () => 'done') };
      case 'reapClaims': return { op: 'reapClaims', scope: scope() };
      case 'handoff': return {
        op: 'handoff', as: label('handoff'), scope: scope(), work: ref('work'), from: actor(), to: actor(), text: text(rng), visibility: visibility(),
        ...optional(rng, 0.5, 'until', () => rng.pick([1, 30])), ...optional(rng, 0.2, 'at', () => genOffset(rng)),
        ...optional(rng, 0.3, 'session', session), ...optional(rng, 0.2, 'bundle', () => text(rng)),
      };
      case 'accept': case 'reject': case 'cancel': return { op: name, handoff: ref('handoff'), by: actor(), ...optional(rng, 0.3, 'reason', () => 'ok') };
      case 'reapHandoffs': return { op: 'reapHandoffs', scope: scope() };
      case 'playbook': return {
        op: 'playbook', as: label('playbook'), scope: scope(), title: text(rng), text: text(rng), ...optional(rng, 0.5, 'status', () => rng.pick(['draft', 'active', 'deprecated', 'archived'] as const)),
        ...optional(rng, 0.5, 'visibility', visibility), ...optional(rng, 0.3, 'tags', () => ['red']), ...optional(rng, 0.4, 'at', () => genOffset(rng)),
        ...(known('summary') && rng.chance(0.2) ? { summary: ref('summary') } : {}), ...rest(rng, fields.PLAYBOOK),
      };
      case 'revise': return { op: 'revise', as: label('revision'), playbook: ref('playbook'), text: text(rng), ...optional(rng, 0.3, 'at', () => genOffset(rng)), ...rest(rng, fields.REVISION) };
      case 'editPlaybook': return {
        op: 'editPlaybook', playbook: ref('playbook'), ...optional(rng, 0.4, 'title', () => text(rng)), ...optional(rng, 0.4, 'text', () => text(rng)),
        ...optional(rng, 0.4, 'status', () => rng.pick(['active', 'archived'] as const)), ...optional(rng, 0.2, 'why', () => rng.pick([null, 'because'])),
        ...rest(rng, fields.PLAYBOOK_PATCH),
      };
      case 'usePlaybook': return { op: 'usePlaybook', playbook: ref('playbook') };
      case 'link': {
        const others: LinkEnd[] = [
          ...(known('work') ? [['work_item', ref('work')] as LinkEnd] : []), ...(known('playbook') ? [['playbook', ref('playbook')] as LinkEnd] : []),
          ...(known('summary') ? [['working_memory', ref('summary')] as LinkEnd] : []),
        ];
        const end = (): LinkEnd => (others.length > 0 && rng.chance(0.4) ? rng.pick(others) : ['knowledge', ref('fact')]);
        return {
          op: 'link', as: label('link'), scope: scope(), from: end(), to: end(), type: rng.pick(ASSOCIATION_TYPES),
          ...optional(rng, 0.4, 'visibility', visibility), ...optional(rng, 0.3, 'confidence', () => rng.pick([0, 0.5, 1])), ...optional(rng, 0.3, 'at', () => genOffset(rng)),
          ...rest(rng, fields.LINK),
        };
      }
      case 'unlink': return { op: 'unlink', link: ref('link') };
      case 'state': return { op: 'state', scope: scope(), session: session(), objective: text(rng), at: genOffset(rng), ...rest(rng, fields.STATE) };
      case 'doc': return { op: 'doc', as: label('doc'), scope: scope(), title: text(rng), hash: rng.pick(HASHES), ...rest(rng, fields.DOC) };
      case 'updateDoc': return {
        op: 'updateDoc', doc: ref('doc'), ...optional(rng, 0.5, 'status', () => rng.pick(['processed', 'failed'] as const)), ...optional(rng, 0.5, 'count', () => rng.int(5)),
        ...optional(rng, 0.3, 'processed', () => rng.pick([null, 0, 5])), ...optional(rng, 0.3, 'hash', () => rng.pick(HASHES)),
      };
      case 'config': return { op: 'config', scope: scope(), key: rng.pick(['aliases', '__proto__']), value: text(rng) };
      case 'contract': return { op: 'contract', scope: scope(), name: rng.pick([null, 'x', '__default__', '__proto__']), budget: rng.pick([null, 100, 200]), ...rest(rng, fields.CONTRACT) };
      case 'dropContract': return { op: 'dropContract', scope: scope(), name: rng.pick(['x', '__default__', '__proto__']) };
      case 'invariant': return { op: 'invariant', scope: scope(), id: rng.pick(['i1', 'i2']), text: text(rng), ...rest(rng, fields.INVARIANT) };
      case 'dropInvariant': return { op: 'dropInvariant', scope: scope(), id: rng.pick(['i1', 'i2']) };
      case 'policy': return { op: 'policy', scope: scope(), ...rest(rng, fields.POLICY) };
      case 'monitor': return { op: 'monitor', scope: scope(), turns: rng.int(9), ...rest(rng, fields.MONITOR) };
      // Of kinds that replay leaves alone, because what it would make of a made-up thing is up to the caller.
      case 'event': return {
        op: 'event', scope: scope(), kind: 'source_document', about: rng.pick(['x', 'y']), type: rng.pick(['source_document.created', 'source_document.updated'] as const),
        ...optional(rng, 0.5, 'session', session), ...optional(rng, 0.5, 'at', () => genOffset(rng)), ...rest(rng, fields.EVENT),
      };
      case 'watermark': return { op: 'watermark', name: rng.pick(WATERMARKS), last: rng.int(9), ...rest(rng, fields.WATERMARK) };
      case 'batch': {
        const build = rng.pick([() => genTurn(rng, label('turn'), scope(), text), fact, ...(known('summary') ? [candidate] : []), evidence]) as () => FactOp;
        const items = Array.from({ length: 1 + rng.int(3) }, build);
        if (rng.chance(0.4)) items[rng.int(items.length)].text = '';
        return { op: 'batch', items };
      }
      case 'atomic': case 'caught': {
        if (nested) return null;
        const ops = Array.from({ length: 1 + rng.int(3) }, () => draw(true)).filter((op) => op.op !== 'wait' && op.op !== 'look');
        return name === 'caught' ? { op: 'caught', ops } : { op: 'atomic', ops, ...optional(rng, 0.5, 'fail', () => true) };
      }
    }
  };

  const table = someOf(rng, weights).flatMap((name) => Array.from({ length: weights[name] ?? 1 }, () => name));
  const draw = (nested: boolean): Op => {
    for (;;) {
      const op = make(rng.pick(table), nested);
      if (op) return op;
    }
  };
  const length = 1 + rng.int(max);
  return Array.from({ length }, () => draw(false));
}

// ── Shrinking ───────────────────────────────────────────────────────────────

/** Fields that may be left out of an operation. Shrinking tries that first. */
const OPTIONAL_FIELDS = new Set([
  'at', 'priority', 'tokens', 'type', 'state', 'class', 'visibility', 'trust', 'tags', 'from', 'until', 'slot', 'why', 'negated', 'turns', 'summary',
  'model', 'error', 'status', 'session', 'detail', 'expect', 'lease', 'reason', 'title', 'text', 'notes', 'confirmed', 'disputed', 'used', 'confidence', 'count',
  'fact', 'candidate', 'turn', 'fail', 'with', 'related', 'bundle', 'processed', 'retired', 'superseded', 'maintenance',
]);
/** Fields an operation cannot do without, although others may leave a field of that name out. */
const REQUIRED: Partial<Record<OpName, readonly string[]>> = {
  turn: ['text', 'session'], archive: ['turn', 'at'], summary: ['text', 'session', 'from'], expireSummary: ['summary'], extract: ['summary', 'at'], markPromoted: ['summary', 'fact'],
  log: ['session', 'summary', 'from'], fact: ['text'], updateFact: ['fact'], touch: ['fact'], retire: ['fact'], supersede: ['fact'], candidate: ['summary', 'text'],
  promote: ['candidate', 'text'], evidence: ['text'], work: ['title'], setStatus: ['status'], claim: ['visibility'], handoff: ['from', 'text', 'visibility'],
  playbook: ['title', 'text'], revise: ['text'], link: ['from', 'type'], state: ['session', 'at'], doc: ['title'], invariant: ['text'], audit: ['text'], event: ['type'],
};
/** The plainest value of a field that holds one of a few names. */
const PLAINEST: Record<string, unknown> = {
  scope: 'A', session: 's1', role: 'user', by: 'ann', visibility: 'private', type: undefined, state: 'trusted', class: 'project_fact', status: 'open', slot: 'db', hash: 'h1',
};
const NEVER = new Set(['op', 'as', 'kind']);
const REFERENCE = /^[a-z]\d+$/;

export function* shrinkText(text: string): Iterable<string> {
  if (text === 'a' || text === '') return;
  yield 'a';
  const words = text.split(' ');
  if (words.length > 1) for (let i = 0; i < words.length; i += 1) yield words.filter((_, j) => j !== i).join(' ');
  const characters = Array.from(text);
  if (characters.length > 1) {
    const half = Math.ceil(characters.length / 2);
    yield characters.slice(0, half).join('');
    yield characters.slice(half).join('');
    if (characters.length <= 12) for (let i = 0; i < characters.length; i += 1) yield characters.filter((_, j) => j !== i).join('');
  }
}

/** Zero first, then ever smaller steps towards zero, so that a threshold is found by bisection. */
export function* shrinkNumber(value: number): Iterable<number> {
  if (value === 0) return;
  yield 0;
  if (!Number.isFinite(value)) return;
  if (value < 0) yield -value;
  const whole = Math.trunc(value);
  if (whole !== value) yield whole;
  for (let step = Math.trunc(whole / 2); step !== 0; step = Math.trunc(step / 2)) yield whole - step;
}

/** Every array with one stretch removed, longest stretches first. */
export function* dropStretches<T>(items: readonly T[]): Iterable<T[]> {
  for (let size = items.length; size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let start = 0; start < items.length; start += size) yield [...items.slice(0, start), ...items.slice(start + size)];
  }
}

/** Simpler versions of any JSON-like value: shorter lists, fewer keys, plainer text, smaller numbers. */
export function* shrinkValue(value: unknown): Iterable<unknown> {
  if (typeof value === 'string') yield* shrinkText(value);
  else if (typeof value === 'number') yield* shrinkNumber(value);
  else if (value === true) yield false;
  else if (Array.isArray(value)) {
    yield* dropStretches(value);
    for (let i = 0; i < value.length; i += 1) {
      for (const smaller of shrinkValue(value[i])) yield value.map((item, j) => (j === i ? smaller : item));
    }
  } else if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    for (const [key, held] of entries) {
      for (const smaller of shrinkValue(held)) yield Object.fromEntries(entries.map(([k, v]) => [k, k === key ? smaller : v]));
    }
  }
}

/** Fewer fields, then plainer values. Names from a fixed set stay as they are, since no other word may be valid. */
function* shrinkFields(held: Record<string, unknown>): Iterable<Record<string, unknown>> {
  const entries = Object.entries(held);
  for (const fewer of dropStretches(entries)) if (fewer.length > 0) yield Object.fromEntries(fewer);
  for (const [key, value] of entries) {
    const smaller = typeof value === 'string' && /^[a-z_]+$/.test(value) ? [] : value !== null && typeof value === 'object' && !Array.isArray(value) ? [] : shrinkValue(value);
    for (const next of smaller) yield { ...held, [key]: next };
  }
}

function* shrinkOp(op: Op): Iterable<Op> {
  const required = new Set(REQUIRED[op.op] ?? []);
  for (const [key, value] of Object.entries(op) as Array<[string, unknown]>) {
    if (NEVER.has(key)) continue;
    if (OPTIONAL_FIELDS.has(key) && !required.has(key) && value !== undefined) {
      const { [key]: _gone, ...rest } = op as unknown as Record<string, unknown>;
      yield rest as unknown as Op;
    }
    const replace = (next: unknown): Op => ({ ...op, [key]: next }) as Op;
    if (key === 'with') {
      for (const smaller of shrinkFields(value as Record<string, unknown>)) yield replace(smaller);
    } else if (key === 'ops' || key === 'items') {
      const nested = value as Op[];
      for (const shorter of dropStretches(nested)) if (shorter.length > 0) yield replace(shorter);
      for (let i = 0; i < nested.length; i += 1) {
        for (const smaller of shrinkOp(nested[i])) yield replace(nested.map((item, j) => (j === i ? smaller : item)));
      }
    } else if (key in PLAINEST) {
      if (PLAINEST[key] !== undefined && value !== PLAINEST[key]) yield replace(PLAINEST[key]);
    } else if (typeof value === 'string' && !REFERENCE.test(value) && !(value in ACTORS)) {
      for (const smaller of shrinkText(value)) yield replace(smaller);
    } else if (typeof value === 'number') {
      for (const smaller of shrinkNumber(value)) yield replace(smaller);
    } else if (Array.isArray(value) && (key === 'tags' || key === 'turns' || key === 'facts')) {
      for (const shorter of dropStretches(value)) if (shorter.length > 0) yield replace(shorter);
    }
  }
}

/** Shorter histories first, then a transaction replaced by its contents, then plainer operations. */
export function* shrinkHistory(history: History): Iterable<History> {
  yield* dropStretches(history);
  for (let i = 0; i < history.length; i += 1) {
    const op = history[i];
    const swap = (...next: Op[]): History => [...history.slice(0, i), ...next, ...history.slice(i + 1)];
    if (op.op === 'atomic' || op.op === 'caught') yield swap(...op.ops);
    if (op.op === 'batch') yield swap(...(op.items as Op[]));
    for (const smaller of shrinkOp(op)) yield swap(smaller);
  }
}

// ── Failures ────────────────────────────────────────────────────────────────

/**
 * How a property says that it does not hold. `kind` names what went wrong without
 * any detail of the case, so that shrinking cannot slip from one fault to another.
 */
export class Violation extends Error {
  constructor(readonly kind: string, message: string) {
    super(`[${kind}] ${message}`);
    this.name = 'Violation';
  }
}

export function violated(kind: string, message = ''): never {
  throw new Violation(kind, message);
}

export function failureKind(error: unknown): string {
  if (error instanceof Violation) return error.kind;
  if (error instanceof Error) return `${error.name}: ${error.message.split('\n')[0].replace(/\d+/g, '#')}`;
  return String(error);
}

/** A value as TypeScript source. Unlike JSON it keeps undefined, NaN, Infinity and -0. */
export function toSource(value: unknown): string {
  if (typeof value === 'string') return `'${JSON.stringify(value).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (value === null || typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return `[${value.map(toSource).join(', ')}]`;
  const entries = Object.entries(value).map(([key, held]) => {
    // `{ __proto__: x }` sets the prototype, so that name has to be computed.
    const name = key === '__proto__' ? "['__proto__']" : /^[A-Za-z_$][\w$]*$/.test(key) ? key : toSource(key);
    return `${name}: ${toSource(held)}`;
  });
  return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`;
}

export const showHistory = (history: History): string =>
  `const history: History = [\n${history.map((op) => `  ${toSource(op)},\n`).join('')}];`;

// ── Runner ──────────────────────────────────────────────────────────────────

export interface Property<T> {
  name: string;
  generate(rng: Rng): T;
  /** Throws, preferably a {@link Violation}, when the property does not hold for this value. */
  test(value: T): MaybePromise<void>;
  /** Simpler versions of a value, most promising first. Defaults to {@link shrinkValue}. */
  shrink?(value: T): Iterable<T>;
  show?(value: T): string;
  /** Tried before anything random, and never shrunk. */
  examples?: readonly T[];
  /** Cases without PROPERTY_RUNS. */
  runs?: number;
  /** Tries allowed for shrinking. The report says so if they ran out. */
  maxShrinks?: number;
}

export interface Failure<T> {
  /** Null when an example failed. */
  seed: number | null;
  /** Number of cases that passed before this one. */
  passed: number;
  kind: string;
  original: T;
  shrunk: T;
  /** False only when shrinking ran out of tries. */
  minimal: boolean;
  tries: number;
  error: unknown;
}

const DEFAULT_RUNS = 25;
const readNumber = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number, not "${raw}".`);
  return value;
};

/** Read once, before any test stops the clock. Days are far enough apart never to share a case. */
const TODAY = Math.imul(Math.floor(Date.now() / 86_400_000), 1_000_003);
if (process.env.PROPERTY_SEED === 'today') console.log(`PROPERTY_SEED=today: each property starts at the hash of its name plus ${TODAY}.`);
export function firstSeed(name: string): number {
  if (process.env.PROPERTY_SEED === 'today') return (hashText(name) + TODAY) >>> 0;
  return readNumber('PROPERTY_SEED') ?? hashText(name) >>> 0;
}

async function failureOf<T>(property: Property<T>, value: T): Promise<{ error: unknown; kind: string } | null> {
  try {
    await property.test(value);
    return null;
  } catch (error) {
    return { error, kind: failureKind(error) };
  }
}

/**
 * Greedy descent: take the first simpler value that fails in the same way, and
 * stop when a full round finds none. The result is locally minimal: none of the
 * steps `shrink` offers can be taken any more.
 */
export async function minimize<T>(
  property: Property<T>,
  start: T,
  kind: string,
): Promise<{ value: T; minimal: boolean; tries: number; error: unknown }> {
  const shrink = property.shrink ?? (shrinkValue as unknown as (value: T) => Iterable<T>);
  const budget = property.maxShrinks ?? 3000;
  let value = start;
  let error: unknown;
  let tries = 0;
  // Start the next round where the last one succeeded: what failed to help before rarely helps now.
  let offset = 0;
  for (;;) {
    const candidates = [...shrink(value)];
    let next = -1;
    for (let step = 0; step < candidates.length; step += 1) {
      const index = (offset + step) % candidates.length;
      if (tries >= budget) return { value, minimal: false, tries, error };
      tries += 1;
      const failure = await failureOf(property, candidates[index]);
      if (failure?.kind === kind) {
        next = index;
        error = failure.error;
        break;
      }
    }
    if (next < 0) return { value, minimal: true, tries, error };
    value = candidates[next];
    offset = next;
  }
}

/** Runs the property and returns its first failure, shrunk, or null. */
export async function findFailure<T>(property: Property<T>): Promise<Failure<T> | null> {
  let passed = 0;
  for (const example of property.examples ?? []) {
    const failure = await failureOf(property, example);
    if (failure) return { seed: null, passed, original: example, shrunk: example, minimal: true, tries: 0, ...failure };
    passed += 1;
  }
  const first = firstSeed(property.name);
  const runs = readNumber('PROPERTY_RUNS') ?? property.runs ?? DEFAULT_RUNS;
  for (let run = 0; run < runs; run += 1) {
    const seed = (first + run) >>> 0;
    const original = property.generate(createRng(seed));
    const failure = await failureOf(property, original);
    if (failure) {
      const again = await failureOf(property, original);
      if (again?.kind !== failure.kind) {
        const second = again ? `failed with "${again.kind}"` : 'passed';
        return { seed, passed, original, shrunk: original, minimal: false, tries: 0, kind: 'not-repeatable', error: new Error(`The same case failed with "${failure.kind}" and then ${second}.`) };
      }
      const { value, minimal, tries, error } = await minimize(property, original, failure.kind);
      return { seed, passed, kind: failure.kind, original, shrunk: value, minimal, tries, error: error ?? failure.error };
    }
    passed += 1;
  }
  return null;
}

export class PropertyError<T> extends Error {
  constructor(property: Property<T>, readonly failure: Failure<T>) {
    const { seed, passed, shrunk, minimal, tries, error } = failure;
    const show = property.show ?? ((value: T) => `const input = ${toSource(value)};`);
    super(
      [
        `Property failed: ${property.name}`,
        seed === null ? 'A given example failed.' : `Seed ${seed}, after ${passed} passing cases. Replay it with PROPERTY_SEED=${seed} PROPERTY_RUNS=1.`,
        seed === null ? '' : `Shrunk in ${tries} tries${minimal ? '; no smaller step still fails.' : ', which ran out: a smaller case may exist.'}`,
        '',
        show(shrunk),
        '',
        error instanceof Error ? error.message : String(error),
      ].join('\n'),
      { cause: error },
    );
    this.name = 'PropertyError';
  }
}

/** Runs the property and throws a readable, replayable error if it fails. */
export async function check<T>(property: Property<T>): Promise<void> {
  const failure = await findFailure(property);
  if (failure) throw new PropertyError(property, failure);
}

/**
 * The body of an `it.fails` test for a law that is broken today. `examples` holds the
 * shrunk counterexample and `kind` what it shows. The test turns red when the fault is
 * gone, and also when the example starts to fail in another way: a pin must never hide a
 * second fault behind the first. Once fixed, change `it.fails` to `it`, and it stays as a guard.
 */
export async function pinned<T>(property: Property<T> & { kind: string; examples: readonly [T, ...T[]] }): Promise<void> {
  try {
    await check(property);
  } catch (error) {
    const kind = error instanceof PropertyError ? error.failure.kind : failureKind(error);
    if (kind === property.kind) throw error;
    console.error(`Pinned as "${property.kind}", but it now fails with "${kind}".`, error);
  }
}

/** The parts of a property over histories that never change. */
export const overHistories = (options: HistoryOptions = {}): Pick<Property<History>, 'generate' | 'shrink' | 'show'> => ({
  generate: (rng) => genHistory(rng, options),
  shrink: shrinkHistory,
  show: showHistory,
});
