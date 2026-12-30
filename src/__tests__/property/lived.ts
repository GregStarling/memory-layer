/**
 * Random lives of a memory as a host drives it: talk and compaction, teaching, documents,
 * bundles, corrections and what takes them back, branches, restarts, crashes and a clock that
 * jumps, mixed with the storage operations of kit.ts on the same store, and another tenant
 * beside it. `Lived` runs one and keeps its own account of what was said and taken back,
 * which is what the laws in history.test.ts hold the memory to.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { vi } from 'vitest';

import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { CorrectionReport } from '../../contracts/belief.js';
import { isMemoryDomainError } from '../../contracts/errors.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { createRegexExtractor } from '../../core/extractor.js';
import type { MemoryContext } from '../../core/context.js';
import { createMemoryManager, type MemoryManager } from '../../core/manager.js';
import { createExtractiveSummarizer } from '../../summarizers/extractive.js';
import { beliefRows, digestOfFile } from '../belief-past.js';
import { openPostgres, POSTGRES_ENABLED, Session, type Store } from './backends.js';
import { SPEAKERS } from './belief-histories.js';
import {
  createRng,
  dropStretches,
  genHistory,
  SCOPES,
  shrinkHistory,
  shrinkNumber,
  T0,
  toSource,
  type History,
  type Op,
  type Rng,
} from './kit.js';

/** Sentences the offline extractor keeps whole. The first two are two values of one thing. */
export const CLAIMS = [
  'The database is MySQL.',
  'The database is PostgreSQL.',
  'The service is hosted in Frankfurt.',
  'We do not require code review.',
  'The build tool is Gradle.',
] as const;

/**
 * What a host does, each one call. `claim` and `to` are places in {@link CLAIMS}, `by` one in
 * {@link SPEAKERS} of belief-histories.ts; without it the operator rules.
 */
export type Act =
  | { op: 'say'; claim: number; assistant?: true }
  | { op: 'compact' }
  | { op: 'learn'; claim: number }
  | { op: 'ingest'; claim: number }
  /** A turn of the assistant, promoted into knowledge. */
  | { op: 'promoteResponse'; claim: number }
  | { op: 'import'; claim: number; preserveTrust?: true }
  | { op: 'derive' }
  | { op: 'maintain' }
  /** The host takes a fact back, as 5.1.0 let it. */
  | { op: 'takeBack'; claim: number }
  | { op: 'correct'; claim: number; to?: number; changed?: true; by?: number }
  | { op: 'forget'; claim: number; by?: number }
  /** These name the n-th ruling that the history made. */
  | { op: 'confirm'; nth: number }
  | { op: 'restore'; nth: number }
  | { op: 'dryRun'; claim: number; to?: number }
  | { op: 'branch'; claim: number; to?: number }
  | { op: 'ask'; claim: number; budget?: number }
  | { op: 'reopen' }
  /** The n-th write of the act fails. */
  | { op: 'crash'; at: number; act: Act }
  | { op: 'clock'; seconds: number }
  /** The same by another tenant. */
  | { op: 'other'; act: Act };
export type Deed = Act | Op;

const ACTS: ReadonlySet<string> = new Set<Act['op']>([
  'say', 'compact', 'learn', 'ingest', 'promoteResponse', 'import', 'derive', 'maintain',
  'takeBack', 'correct', 'forget', 'confirm', 'restore', 'dryRun', 'branch', 'ask', 'reopen',
  'crash', 'clock', 'other',
]);
export const isAct = (deed: Deed): deed is Act => ACTS.has(deed.op);

// ── Generating ──────────────────────────────────────────────────────────────

const WEIGHTS: Record<Act['op'], number> = {
  say: 8, compact: 6, learn: 4, ingest: 2, promoteResponse: 1, import: 2, derive: 1, maintain: 2,
  takeBack: 1, correct: 6, forget: 2, confirm: 3, restore: 2, dryRun: 1, branch: 2, ask: 3,
  reopen: 1, crash: 2, clock: 2, other: 3,
};

function genAct(rng: Rng, claims: readonly number[], names: readonly Act['op'][]): Act {
  const claim = rng.pick(claims);
  const op = rng.pick(names);
  const to = rng.chance(0.6) ? { to: rng.int(CLAIMS.length) } : {};
  const by = rng.chance(0.4) ? { by: rng.int(SPEAKERS.length) } : {};
  switch (op) {
    case 'say':
      return { op, claim, ...(rng.chance(0.3) && { assistant: true }) };
    case 'import':
      return { op, claim, ...(rng.chance(0.3) && { preserveTrust: true }) };
    case 'correct':
      return { op, claim, ...to, ...(rng.chance(0.3) && { changed: true }), ...by };
    case 'forget':
      return { op, claim, ...by };
    case 'confirm':
    case 'restore':
      return { op, nth: rng.pick([0, 0, 0, 1, 2]) };
    case 'dryRun':
    case 'branch':
      return { op, claim, ...to };
    case 'ask':
      return { op, claim, ...(rng.chance(0.5) && { budget: 1 + rng.int(200) }) };
    case 'crash': {
      const inner = names.filter((name) => !['crash', 'other', 'clock'].includes(name));
      return { op, at: rng.pick([0, 0, 0, 1, 2, 5]), act: genAct(rng, claims, inner) };
    }
    case 'other': {
      const inner = names.filter((name) => !['other', 'clock', 'reopen'].includes(name));
      return { op, act: genAct(rng, claims, inner) };
    }
    case 'clock':
      return { op, seconds: rng.pick([60, 86_400, 100 * 86_400, -60, -86_400]) };
    case 'compact':
    case 'derive':
    case 'maintain':
    case 'reopen':
      return { op };
    default:
      return { op, claim };
  }
}

export interface Shape {
  /** Most steps. */
  max?: number;
  /** Acts that never occur. */
  without?: readonly Act['op'][];
  /** How often a step is a storage operation of kit.ts, in scope A or that of another tenant. */
  storage?: number;
}

/**
 * Without the fields that tell a store how to file a row, which would make another claim of the
 * same sentence, and without dates of its own: a row dated ahead counts as said later.
 */
function plain(op: Op): Op {
  if (op.op === 'atomic') return { ...op, ops: op.ops.map(plain) };
  if (op.op === 'batch') return { ...op, items: op.items.map(plain) } as Op;
  const { at: _, with: __, ...named } = op as Op & { at?: number; with?: object };
  return named as Op;
}

export function genLived(rng: Rng, shape: Shape = {}): Deed[] {
  const { max = 16, without = [], storage = 0.2 } = shape;
  // The fewer things a life is about, the more its steps have to do with each other.
  const claims = Array.from({ length: 1 + rng.int(3) }, () => rng.int(CLAIMS.length));
  const names = (Object.keys(WEIGHTS) as Act['op'][])
    .filter((name) => !without.includes(name))
    .flatMap((name) => Array.from({ length: WEIGHTS[name] }, () => name));
  const below: History = genHistory(createRng(rng.int(2 ** 31)), {
    max: Math.max(1, Math.round(max * storage * 2)),
    scopes: ['A', 'A', 'F'],
    text: (words) => CLAIMS[words.pick(claims)],
  })
    .filter((op) => op.op !== 'look' && op.op !== 'wait')
    // A row that supersedes itself means nothing, and the adapters differ on it.
    .filter((op) => op.op !== 'supersede' || op.by !== op.fact)
    // Fields that tell a store how to file a row would make another claim of the same sentence.
    .map(plain);
  const length = 2 + rng.int(max - 1);
  return Array.from({ length }, () => {
    const next = storage > 0 && rng.chance(storage) ? below.shift() : undefined;
    return next ?? genAct(rng, claims, names);
  });
}

// ── Shrinking and showing ───────────────────────────────────────────────────

function* shrinkAct(act: Act): Iterable<Act> {
  if (act.op === 'crash' || act.op === 'other') {
    yield act.act;
    for (const inner of shrinkAct(act.act)) yield { ...act, act: inner };
  }
  for (const [key, value] of Object.entries(act)) {
    if (value === true || key === 'to' || key === 'by' || key === 'budget') {
      const { [key]: _gone, ...rest } = act as unknown as Record<string, unknown>;
      yield rest as unknown as Act;
    }
    if (typeof value === 'number') {
      for (const smaller of shrinkNumber(value)) {
        if (key !== 'budget' || smaller > 0) yield { ...act, [key]: smaller };
      }
    }
  }
}

export function* shrinkLived(life: Deed[]): Iterable<Deed[]> {
  yield* dropStretches(life);
  for (const [i, deed] of life.entries()) {
    const smaller = isAct(deed) ? shrinkAct(deed) : shrinkHistory([deed]);
    for (const next of smaller) {
      const replaced = Array.isArray(next) ? next : [next];
      yield [...life.slice(0, i), ...replaced, ...life.slice(i + 1)];
    }
  }
}

export const showLived = (life: Deed[]): string =>
  `const life: Deed[] = [\n${life.map((deed) => `  ${toSource(deed)},\n`).join('')}];`;

// ── Stores ──────────────────────────────────────────────────────────────────

export interface Held {
  store: Store;
  /** A print of everything the store holds. Equal prints mean that nothing was written. */
  digest(): Promise<string>;
  /** The same data, opened anew. Absent for a store that lives in the process. */
  reopen?(): Store;
  close(): Promise<void>;
}

/** The log, facts, turns and beliefs of both tenants: all of memory that a belief write touches. */
async function memoryDigest(store: AsyncStorageAdapter): Promise<string> {
  const held = [];
  for (const scope of [SCOPES.A, SCOPES.F]) {
    held.push(
      await store.listMemoryEventsCrossScope(scope, 'tenant', { limit: 100_000 }),
      await store.getKnowledgeByTimeRange(scope, {}),
      await store.getTurnsByTimeRange(scope, {}),
      await beliefRows(store, scope),
    );
  }
  return createHash('sha256').update(JSON.stringify(held)).digest('hex');
}

export interface Home {
  name: 'memory' | 'sqlite' | 'postgres';
  enabled: boolean;
  open(): Promise<Held>;
}

let postgres: Awaited<ReturnType<typeof openPostgres>> | null = null;
export async function closeHomes(): Promise<void> {
  await postgres?.close();
  postgres = null;
}

export const MEMORY_HOME: Home = {
  name: 'memory',
  enabled: true,
  async open() {
    const store = createInMemoryAdapter();
    return {
      store,
      digest: () => memoryDigest(store as unknown as AsyncStorageAdapter),
      close: async () => store.close(),
    };
  },
};

export const SQLITE_HOME: Home = {
  name: 'sqlite',
  enabled: true,
  async open() {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lived-'));
    const file = path.join(folder, 'memory.db');
    let store = createSQLiteAdapter(file);
    return {
      store,
      digest: async () => digestOfFile(file),
      reopen() {
        store.close();
        return (store = createSQLiteAdapter(file));
      },
      async close() {
        store.close();
        fs.rmSync(folder, { recursive: true, force: true });
      },
    };
  },
};

export const POSTGRES_HOME: Home = {
  name: 'postgres',
  enabled: POSTGRES_ENABLED,
  async open() {
    postgres ??= await openPostgres();
    return { store: await postgres.open(), digest: postgres.held, close: async () => undefined };
  },
};

export const HOMES: readonly Home[] = [MEMORY_HOME, SQLITE_HOME, POSTGRES_HOME];

/** A write that was made to fail. */
export class Crash extends Error {}

const WRITES = new RegExp(
  '^(insert|create|update|upsert|retire|supersede|archive|expire|mark|promote|claim|release' +
    '|renew|accept|reject|cancel|delete|record|touch|set|add|remove|runBeliefProgram)',
);

/** Counts down the writes of a store, and fails the one that is due. */
function fused(store: Store, fuse: { left: number | null }): Store {
  return new Proxy(store, {
    get(target, key, receiver) {
      const held = Reflect.get(target, key, receiver) as unknown;
      if (typeof held !== 'function' || !WRITES.test(String(key))) return held;
      return (...args: unknown[]) => {
        if (fuse.left !== null && fuse.left-- === 0) throw new Crash();
        return (held as (...given: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

// ── A life ──────────────────────────────────────────────────────────────────

/** A correction that was proposed or made, by the claim it takes and the one it puts there. */
interface Ruled {
  id: number;
  claim: number;
  to?: number;
  /** The step in which it was asked for. */
  step: number;
}

const claimOf = (text: string): number | undefined => {
  const at = (CLAIMS as readonly string[]).indexOf(text);
  return at < 0 ? undefined : at;
};

export class Lived {
  /** Claims that a person or the host has said. Only these may be trusted. */
  readonly voiced = new Set<number>();
  /** Claims that were corrected or forgotten and not said again. */
  readonly taken = new Set<number>();
  /** What the last step was given back, if it was a ruling or a question. */
  report: CorrectionReport | null = null;
  context: MemoryContext | null = null;
  private readonly rulings: Ruled[] = [];
  private readonly lastSaid = new Map<number, number>();
  private step = 0;
  private readonly fuse = { left: null as number | null };
  private readonly managers = new Map<string, MemoryManager>();
  private session: Session;
  /** Seconds since the start of the clock of the life. */
  private at = 0;

  private constructor(
    readonly home: Home,
    private held: Held,
  ) {
    const backend = { name: home.name, sync: home.name !== 'postgres' };
    this.session = new Session(backend, held.store, ['A', 'F']);
  }

  static async run<T>(home: Home, body: (lived: Lived) => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0 * 1000);
    try {
      const lived = new Lived(home, await home.open());
      // Far enough past the making of the store that a clock set back stays after it.
      lived.pass(10 * 86_400);
      try {
        return await body(lived);
      } finally {
        await lived.held.close();
      }
    } finally {
      vi.useRealTimers();
    }
  }

  get store(): AsyncStorageAdapter {
    return this.held.store as AsyncStorageAdapter;
  }

  digest(): Promise<string> {
    return this.held.digest();
  }

  /** The newest time under which anything is recorded. */
  async newestMoment(): Promise<number> {
    const all = { limit: 100_000 };
    const { events } = await this.store.listMemoryEventsCrossScope(SCOPES.A, 'tenant', all);
    return Math.max(0, ...events.map((event) => event.recorded_at ?? event.created_at));
  }

  /** What memory says it held at a time, or null where it says that it cannot know. */
  async stateAt(time: number): Promise<Record<string, unknown> | null> {
    const state = await this.manager().temporal.getStateAt(time);
    if (!state.exact) return null;
    const { watermarkEventId, knowledge, workItems, turns, playbooks, workClaims } = state;
    const held = { watermarkEventId, knowledge, workItems, turns, playbooks, workClaims };
    return JSON.parse(JSON.stringify(held));
  }

  get now(): number {
    return T0 + this.at;
  }

  pass(seconds: number): void {
    this.at += seconds;
    vi.setSystemTime(this.now * 1000);
  }

  manager(tenant: 'A' | 'F' = 'A'): MemoryManager {
    let manager = this.managers.get(tenant);
    if (!manager) {
      const store = fused(this.held.store, this.fuse);
      manager = createMemoryManager({
        ...(this.home.name === 'postgres'
          ? { asyncAdapter: store as AsyncStorageAdapter }
          : { adapter: store as never }),
        scope: SCOPES[tenant],
        sessionId: 's1',
        summarizer: createExtractiveSummarizer(),
        extractor: createRegexExtractor(),
        autoCompact: false,
        closeAdapter: false,
        monitorPolicy: {
          softTurnThreshold: 2,
          hardTurnThreshold: 3,
          softRetainTurns: 1,
          hardRetainTurns: 1,
          floorTurns: 0,
          floorTokens: 0,
        },
      });
      this.managers.set(tenant, manager);
    }
    return manager;
  }

  /** The facts of a tenant that memory shows as current. */
  async facts(tenant: 'A' | 'F' = 'A'): Promise<KnowledgeMemory[]> {
    const found: KnowledgeMemory[] = [];
    let cursor: number | undefined;
    do {
      const page = await this.manager(tenant).listKnowledge({ limit: 200, cursor });
      found.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    // A host's own row may carry such a state without the date or the link that goes with it.
    return found.filter((row) => !['retired', 'superseded'].includes(row.knowledge_state));
  }

  /** What is shown as current, without the numbers that the store gave. */
  async shown(tenant: 'A' | 'F' = 'A'): Promise<string[]> {
    return (await this.facts(tenant)).map((row) => `${row.fact} | ${row.knowledge_state}`).sort();
  }

  private async factOf(claim: number, tenant: 'A' | 'F'): Promise<KnowledgeMemory | undefined> {
    return (await this.facts(tenant)).find((row) => row.fact === CLAIMS[claim]);
  }

  /** Takes one step, two seconds after the last. What memory refuses changes nothing. */
  async take(deed: Deed): Promise<void> {
    this.pass(2);
    this.step += 1;
    this.report = null;
    this.context = null;
    try {
      if (isAct(deed)) await this.act(deed, 'A');
      else await this.stored(deed);
    } catch (error) {
      if (!isMemoryDomainError(error)) throw error;
    }
  }

  /** A storage operation, and what its host said by it. */
  private async stored(op: Op): Promise<void> {
    const { error } = await this.session.apply(op);
    if (error !== null) return;
    const said = (claim: number | undefined, scope: string): void => {
      if (claim !== undefined && scope === 'A') this.say(claim);
    };
    const kept = op.op === 'atomic' && !op.fail ? op.ops : [op];
    for (const one of op.op === 'batch' ? (op.items as Op[]) : kept) {
      if (one.op === 'fact' || one.op === 'promote') said(claimOf(one.text), one.scope);
      if (one.op === 'turn' && one.role !== 'assistant') said(claimOf(one.text), one.scope);
      // A host may set any state on a row of its own.
      if (one.op === 'updateFact' && one.state === 'trusted') {
        const id = this.session.labels.id('fact', one.fact);
        const row = await this.store.getKnowledgeMemoryById(id);
        if (row) said(claimOf(row.fact), row.tenant_id === SCOPES.A.tenant_id ? 'A' : 'F');
      }
    }
  }

  private async act(act: Act, tenant: 'A' | 'F'): Promise<void> {
    const manager = this.manager(tenant);
    const mine = tenant === 'A';
    const said = (claim: number): void => {
      if (mine) this.say(claim);
    };
    switch (act.op) {
      case 'say':
        if (!act.assistant) said(act.claim);
        await manager.processTurn(act.assistant ? 'assistant' : 'user', CLAIMS[act.claim]);
        return;
      case 'compact':
        await manager.forceCompact();
        return;
      case 'learn':
        said(act.claim);
        await manager.learnFact(CLAIMS[act.claim], 'reference');
        return;
      case 'ingest':
        await manager.curation.ingestDocument(CLAIMS[act.claim], { title: `about ${act.claim}` });
        return;
      case 'promoteResponse': {
        const turn = await manager.processTurn('assistant', CLAIMS[act.claim]);
        await manager.curation.promoteResponse(turn.id);
        return;
      }
      case 'import': {
        const row = bundled(CLAIMS[act.claim], this.now);
        if (act.preserveTrust) said(act.claim);
        const rest = { playbooks: [], metadata: {}, exportedAt: '' };
        const bundle = { name: 'b', version: 1, facts: [row], ...rest } as never;
        await manager.curation.importBundle(bundle, {
          targetScope: SCOPES[tenant],
          conflictResolution: 'skip',
          preserveTrust: act.preserveTrust,
        });
        return;
      }
      case 'derive':
        await manager.curation.derive();
        return;
      case 'maintain':
        await manager.runMaintenance();
        return;
      case 'takeBack': {
        const rows = (await this.facts(tenant)).filter((row) => row.fact === CLAIMS[act.claim]);
        for (const row of rows) await this.store.retireKnowledgeMemory(row.id);
        if (mine && rows.length > 0) this.taken.add(act.claim);
        return;
      }
      case 'correct':
      case 'forget':
        return this.rule(act, tenant);
      case 'confirm':
      case 'restore': {
        const ruled = this.rulings[act.nth];
        if (!ruled || !mine) return;
        this.report = await manager.belief[act.op](ruled.id, { reason: 'checked' });
        if (this.report.status !== 'applied') return;
        if (act.op === 'restore') this.taken.delete(ruled.claim);
        else {
          // What is confirmed may be restored by the number of the ruling that confirmed it.
          this.rulings.push({ ...ruled, id: this.report.rulingId! });
          this.accept(ruled);
        }
        return;
      }
      case 'dryRun':
      case 'branch': {
        const row = await this.factOf(act.claim, tenant);
        const ref = row && ({ kind: 'fact', id: row.id } as const);
        const to = act.to === undefined ? undefined : CLAIMS[act.to];
        if (act.op === 'dryRun') {
          const verdict = { kind: 'wrong', to, reason: 'no', dryRun: true } as const;
          if (ref) await manager.belief.correct(ref, verdict);
          return;
        }
        const branch = await manager.belief.branch();
        if (ref) await branch.correct(ref, { kind: 'wrong', to, reason: 'no' });
        await branch.assert(CLAIMS[act.claim], { id: 'ann', voice: 'person' });
        await branch.getContext(CLAIMS[act.claim]);
        await branch.diff();
        return;
      }
      case 'ask':
        this.context = await manager.getContext(CLAIMS[act.claim], {
          ...(act.budget !== undefined && { contract: { tokenBudget: act.budget } }),
        });
        await manager.search(CLAIMS[act.claim]);
        return;
      case 'reopen':
        if (this.held.reopen) {
          this.held.store = this.held.reopen();
          this.managers.clear();
          const { backend, labels } = this.session;
          this.session = new Session(backend, this.held.store, ['A', 'F'], labels);
        }
        return;
      case 'crash':
        return this.crash(act, tenant);
      case 'clock':
        this.pass(act.seconds);
        return;
      case 'other':
        return this.act(act.act, 'F');
    }
  }

  private async rule(
    act: Extract<Act, { op: 'correct' | 'forget' }>,
    tenant: 'A' | 'F',
  ): Promise<void> {
    const row = await this.factOf(act.claim, tenant);
    if (!row) return;
    const { belief: operator } = this.manager(tenant);
    const belief = act.by === undefined ? operator : operator.as(SPEAKERS[act.by]!);
    const ref = { kind: 'fact', id: row.id } as const;
    const to = act.op === 'correct' && act.to !== act.claim ? act.to : undefined;
    const report =
      act.op === 'forget'
        ? await belief.forget(ref, { reason: 'no' })
        : await belief.correct(ref, {
            kind: act.changed && to !== undefined ? 'changed' : 'wrong',
            ...(to !== undefined && { to: CLAIMS[to] }),
            reason: 'no',
          });
    if (tenant !== 'A') return;
    this.report = report;
    if (report.rulingId === null) return;
    const ruled = { id: report.rulingId, claim: act.claim, to, step: this.step };
    this.rulings.push(ruled);
    if (report.status === 'applied') this.accept(ruled);
  }

  private say(claim: number): void {
    this.voiced.add(claim);
    this.taken.delete(claim);
    this.lastSaid.set(claim, this.step);
  }

  private accept({ claim, to, step }: Ruled): void {
    // What was said again while the proposal waited was not what it was about.
    if ((this.lastSaid.get(claim) ?? 0) <= step) this.taken.add(claim);
    if (to !== undefined) this.say(to);
  }

  private async crash(act: Extract<Act, { op: 'crash' }>, tenant: 'A' | 'F'): Promise<void> {
    const before = new Set(this.taken);
    this.fuse.left = act.at;
    try {
      await this.act(act.act, tenant);
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
      // Whether it took hold is not known, so nothing is held to have been taken back by it.
      for (const claim of this.taken) if (!before.has(claim)) this.taken.delete(claim);
    } finally {
      this.fuse.left = null;
    }
  }
}

/** A fact as a bundle of another memory carries it. */
const bundled = (fact: string, now: number) => ({
  fact,
  fact_type: 'reference',
  knowledge_class: 'project_fact',
  knowledge_state: 'trusted',
  normalized_fact: fact.toLowerCase().replace(/\.$/, ''),
  slot_key: null,
  is_negated: false,
  source: 'manual',
  confidence: 'high',
  confidence_score: 1,
  trust_score: 1,
  grounding_strength: 'strong',
  tags: [],
  created_at: now,
});
