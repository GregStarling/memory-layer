/**
 * Runs operation histories against a storage adapter and reports everything the
 * storage contract lets a caller see, with database ids replaced by the labels
 * the history uses. Two backends that behave alike give equal observations.
 */
import { isDeepStrictEqual } from 'node:util';

import type { Pool } from 'pg';

import { vi } from 'vitest';

import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import { changeAfter } from '../../adapters/shared/recorder.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { PersistedGovernanceState } from '../../contracts/context-contract.js';
import { normalizeScope } from '../../contracts/identity.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { compareTemporalIds } from '../../contracts/temporal.js';
import type { MemoryEventEntityKind, MemoryEventQuery, MemoryEventRecord, TimelineResult } from '../../contracts/temporal.js';
import type { NewKnowledgeCandidate, NewKnowledgeEvidence, NewKnowledgeMemory, NewTurn } from '../../contracts/types.js';
import { ensurePgVectorExtension, POSTGRES_ENABLED } from '../helpers/verification-harness.js';
import { ACTORS, HASHES, LEVELS, SCOPES, T0, WATERMARKS, WORDS } from './kit.js';
import type { CandidateOp, EvidenceOp, FactOp, History, MaybePromise, Op, Ref, ScopeName, TurnOp } from './kit.js';

export type Store = StorageAdapter | AsyncStorageAdapter;

export interface Backend {
  name: string;
  /** True when every call returns its value at once, and transaction bodies must too. */
  sync: boolean;
  /** A new, empty store. */
  open(): MaybePromise<Store>;
}

// ── Time ────────────────────────────────────────────────────────────────────

export interface Clock {
  /** Seconds since {@link T0}. */
  now: number;
  set(offset: number): void;
}

/**
 * Runs with `Date` stopped at T0. Only `wait` moves it, so results never depend
 * on how fast the machine is. Timers stay real because the pg driver needs them.
 */
export async function withClock<T>(run: (clock: Clock) => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  const clock: Clock = {
    now: 0,
    set(offset) {
      clock.now = offset;
      vi.setSystemTime((T0 + offset) * 1000);
    },
  };
  clock.set(0);
  try {
    return await run(clock);
  } finally {
    vi.useRealTimers();
  }
}

// ── Backends ────────────────────────────────────────────────────────────────

export const MEMORY: Backend = { name: 'memory', sync: true, open: () => createInMemoryAdapter() };
export const SQLITE: Backend = { name: 'sqlite', sync: true, open: () => createSQLiteAdapter(':memory:') };
/** The in-memory adapter through the wrapper that the manager puts around every synchronous one. */
export const WRAPPED: Backend = { name: 'wrapped', sync: false, open: () => wrapSyncAdapter(createInMemoryAdapter()) };
export { POSTGRES_ENABLED };

/**
 * A Postgres backend in a schema of its own, emptied before each history. `held` is a hash of
 * every row of every table. Close it to drop the schema.
 */
export async function openPostgres(): Promise<Backend & { pool: Pool; held(): Promise<string>; close(): Promise<void> }> {
  const { readFileSync } = await import('node:fs');
  const { default: pg } = await import('pg');
  const { createPostgresAdapter } = await import('../../adapters/postgres/index.js');
  const schema = `property_${process.pid}_${process.env.VITEST_WORKER_ID ?? 0}_${process.hrtime.bigint()}`;
  const url = new URL(process.env.POSTGRES_TEST_URL!);
  const bootstrap = new pg.Pool({ connectionString: url.toString(), max: 1 });
  try {
    await ensurePgVectorExtension(bootstrap);
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
  } finally {
    await bootstrap.end();
  }
  url.searchParams.set('options', `-c search_path=${schema},public -c synchronous_commit=off -c client_min_messages=warning`);
  const pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
  await pool.query(readFileSync(new URL('../../adapters/postgres/schema.sql', import.meta.url), 'utf8'));
  const { rows } = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> 'schema_version'", [schema]);
  // As a replica, where neither foreign keys nor the refusal to delete belief rows apply. TRUNCATE takes most of a second here.
  // A new store signs exports. Keep that installation row and include it in every integrity check.
  const deletes = rows.filter(({ tablename }) => tablename !== 'store_secret').map((row: { tablename: string }) => `DELETE FROM "${row.tablename}";`).join(' ');
  const empty = `BEGIN; SET LOCAL session_replication_role = replica; ${deletes} COMMIT`;
  const hashes = rows.map((row: { tablename: string }) => `(SELECT md5(string_agg(t::text, ',' ORDER BY t::text)) FROM "${row.tablename}" t)`);
  // Named, so that it is planned once on each connection.
  const held = { name: 'held', text: `SELECT concat_ws(',', ${hashes.join(', ')}) AS held` };
  // One for all histories, since a new one looks up the version of the schema again.
  const adapter = createPostgresAdapter(pool);
  return {
    name: 'postgres',
    sync: false,
    pool,
    async held() {
      return (await pool.query(held)).rows[0].held as string;
    },
    async open() {
      await pool.query(empty);
      // What migrating a new database leaves in it.
      const now = Math.floor(Date.now() / 1000);
      await pool.query(`INSERT INTO projection_watermarks (projection_name, last_event_id, updated_at, cutover_at) VALUES ('temporal', 0, $1, $1)`, [now]);
      return adapter;
    },
    async close() {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    },
  };
}

// ── Labels ──────────────────────────────────────────────────────────────────

export type Kind =
  | 'turn' | 'summary' | 'log' | 'fact' | 'candidate' | 'evidence' | 'work' | 'claim' | 'handoff' | 'playbook' | 'revision' | 'link' | 'doc' | 'audit';

/** The id that references to things never created resolve to. */
export const MISSING_ID = 987_654_321;

const ENTITY_KINDS: Partial<Record<MemoryEventEntityKind, Kind>> = {
  turn: 'turn', working_memory: 'summary', knowledge_memory: 'fact', knowledge_candidate: 'candidate', work_item: 'work', work_claim: 'claim',
  handoff: 'handoff', playbook: 'playbook', playbook_revision: 'revision', association: 'link', source_document: 'doc',
};
const LINK_KINDS = { knowledge: 'fact', playbook: 'playbook', working_memory: 'summary', work_item: 'work' } as const;

/** Which fields of a row hold ids, and of what. */
const ID_FIELDS: Record<Kind, Record<string, Kind>> = {
  turn: { compaction_log_id: 'log' },
  summary: { turn_id_start: 'turn', turn_id_end: 'turn', promoted_to_knowledge_id: 'fact' },
  log: { turn_id_start: 'turn', turn_id_end: 'turn', working_memory_id: 'summary' },
  fact: { superseded_by_id: 'fact', source_working_memory_id: 'summary', source_turn_ids: 'turn' },
  candidate: { working_memory_id: 'summary', promoted_knowledge_id: 'fact' },
  evidence: { knowledge_memory_id: 'fact', knowledge_candidate_id: 'candidate', working_memory_id: 'summary', turn_id: 'turn' },
  work: { source_working_memory_id: 'summary' },
  claim: { work_item_id: 'work' },
  handoff: { work_item_id: 'work' },
  playbook: { source_working_memory_id: 'summary' },
  revision: { playbook_id: 'playbook' },
  link: {},
  doc: {},
  audit: { working_memory_id: 'summary', created_knowledge_id: 'fact', related_knowledge_id: 'fact' },
};

/** Everything an operation refers to. */
export function references(op: Op): Array<[Kind, Ref]> {
  const of = (kind: Kind, ...refs: Array<Ref | undefined>): Array<[Kind, Ref]> => refs.flatMap((ref) => (ref === undefined ? [] : [[kind, ref] as [Kind, Ref]]));
  switch (op.op) {
    case 'archive': return [...of('turn', op.turn), ...of('log', op.log)];
    case 'summary': return of('turn', op.from, op.to);
    case 'expireSummary': case 'extract': return of('summary', op.summary);
    case 'markPromoted': return [...of('summary', op.summary), ...of('fact', op.fact)];
    case 'log': return [...of('summary', op.summary), ...of('turn', op.from, op.to)];
    case 'fact': return [...of('turn', ...(op.turns ?? [])), ...of('summary', op.summary)];
    case 'updateFact': case 'touch': case 'retire': return of('fact', op.fact);
    case 'touchAll': return of('fact', ...op.facts);
    case 'supersede': return of('fact', op.fact, op.by);
    case 'candidate': return [...of('summary', op.summary), ...of('fact', op.fact)];
    case 'promote': return of('candidate', op.candidate);
    case 'evidence': return [...of('fact', op.fact), ...of('candidate', op.candidate), ...of('turn', op.turn), ...of('summary', op.summary)];
    case 'audit': return [...of('fact', op.fact, op.related), ...of('summary', op.summary)];
    case 'work': case 'playbook': return of('summary', op.summary);
    case 'setStatus': case 'updateWork': case 'deleteWork': case 'claim': case 'handoff': return of('work', op.work);
    case 'renew': case 'release': return of('claim', op.claim);
    case 'accept': case 'reject': case 'cancel': return of('handoff', op.handoff);
    case 'revise': case 'editPlaybook': case 'usePlaybook': return of('playbook', op.playbook);
    case 'link': return [[LINK_KINDS[op.from[0]], op.from[1]], [LINK_KINDS[op.to[0]], op.to[1]]];
    case 'unlink': return of('link', op.link);
    case 'updateDoc': return of('doc', op.doc);
    case 'batch': return (op.items as Op[]).flatMap(references);
    case 'atomic': case 'caught': return op.ops.flatMap(references);
    default: return [];
  }
}

/** Everything an operation creates, if it succeeds. */
export function creations(op: Op): Array<[Kind, Ref]> {
  if (op.op === 'batch') return (op.items as Op[]).flatMap(creations);
  if (op.op === 'atomic') return op.fail ? [] : op.ops.flatMap(creations);
  if (!('as' in op)) return [];
  const kind = op.op === 'promote' ? 'fact' : op.op === 'revise' ? 'revision' : op.op;
  return [[kind, op.as]];
}

class Labels {
  private ids = new Map<string, number>();
  private refs = new Map<string, Ref>();
  /** Everything of a kind that was ever there, deleted things too: the id and the label it is shown as. */
  private ever = new Map<Kind, Map<number, Ref>>();

  id(kind: Kind, ref: Ref): number {
    return this.ids.get(`${kind} ${ref}`) ?? MISSING_ID;
  }

  all(kind: Kind): Array<[id: number, ref: Ref]> {
    return [...(this.ever.get(kind) ?? [])];
  }

  ref(kind: Kind, id: number): Ref {
    // An adapter that gives an id as text has to show, by the label: its digits differ between two stores that behave alike.
    if (typeof id !== 'number') return `(${kind} as text ${this.ref(kind, Number(id))})`;
    return id === MISSING_ID ? '(missing)' : this.refs.get(`${kind} ${id}`) ?? `(unknown ${kind})`;
  }

  has(kind: Kind, ref: Ref): boolean {
    return this.ids.has(`${kind} ${ref}`);
  }

  /** What was deleted can no longer be referred to, but old events still show its label. */
  forget(kind: Kind, ref: Ref): void {
    this.ids.delete(`${kind} ${ref}`);
  }

  /** The first label an id gets is the one it is shown as. */
  set(kind: Kind, ref: Ref, id: number): void {
    this.ids.set(`${kind} ${ref}`, id);
    if (this.refs.has(`${kind} ${id}`)) return;
    this.refs.set(`${kind} ${id}`, ref);
    this.ever.set(kind, new Map(this.ever.get(kind)).set(id, ref));
  }

  save(): () => void {
    const [ids, refs, ever] = [new Map(this.ids), new Map(this.refs), new Map(this.ever)];
    return () => {
      this.ids = ids;
      this.refs = refs;
      this.ever = ever;
    };
  }
}

// ── Observations ────────────────────────────────────────────────────────────

export type Plain = null | string | number | boolean | Plain[] | { [key: string]: Plain };
export type Row = { [key: string]: Plain };

/** What an operation gave back: a value, or the class of its error. */
export type Outcome = { error: string | null; value: Plain };

export interface Step {
  outcome: Outcome;
  /** What the operation names or makes, read by id. */
  things: Row;
  /** Events the operation added, by scope, in event order. */
  events: Row;
  /** What the lists of current things in every scope of the history now hold. */
  current: Row;
}

/** Errors the package defines are told apart by class. All others count as one. */
export function errorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : 'none';
  return ['ValidationError', 'ConflictError', 'UniqueConstraintError', 'ResourceNotFoundError', 'ScopeMismatchError'].includes(name) ? name : 'untyped';
}

/** Thrown by `atomic` and `caught` to make a transaction fail. */
class Abort extends Error {
  override name = 'Abort';
}

const at = (offset: number | undefined): number | undefined => (offset === undefined ? undefined : T0 + offset);

const FIRST = 'watermark of events';

/** Without those of belief rows, which not every store writes. Their own laws compare them. */
const told = (events: MemoryEventRecord[]): MemoryEventRecord[] => events.filter((event) => event.entity_kind !== 'belief');

/** What the last history left open, so that a run can be checked while it goes on. */
export class Session {
  /** The claims made on each work item, oldest first. All but the last have been displaced. */
  readonly claimsOn = new Map<Ref, number[]>();
  /** What the last operation that failed threw. An outcome only names its class. */
  lastError: unknown = null;
  private readonly cursors = new Map<ScopeName, string>();

  constructor(
    readonly backend: Pick<Backend, 'name' | 'sync'>,
    readonly store: Store,
    readonly scopes: readonly ScopeName[],
    /** Pass those of another session to go on with its things. */
    readonly labels = new Labels(),
  ) {}

  // ── Doing ──

  private idOf = (kind: Kind, ref: Ref | undefined): number | undefined => (ref === undefined ? undefined : this.labels.id(kind, ref));

  private newTurn = (op: TurnOp): NewTurn => ({
    ...SCOPES[op.scope], session_id: op.session, actor: op.role, role: op.role, content: op.text, priority: op.priority, token_estimate: op.tokens, created_at: at(op.at), ...op.with,
  });

  private newFact = (op: FactOp): NewKnowledgeMemory => ({
    ...SCOPES[op.scope], fact: op.text, fact_type: op.type ?? 'reference', source: 'manual', confidence: 'high',
    knowledge_state: op.state, knowledge_class: op.class, visibility_class: op.visibility, trust_score: op.trust, tags: op.tags, created_at: at(op.at),
    valid_from: at(op.from), valid_until: at(op.until), slot_key: op.slot, rationale: op.why, is_negated: op.negated,
    source_turn_ids: op.turns?.map((ref) => this.labels.id('turn', ref)),
    source_working_memory_id: this.idOf('summary', op.summary), retired_at: at(op.retired), superseded_at: at(op.superseded), ...op.with,
  });

  private newCandidate = (op: CandidateOp): NewKnowledgeCandidate => ({
    ...SCOPES[op.scope], working_memory_id: this.labels.id('summary', op.summary), fact: op.text, fact_type: 'reference', knowledge_class: 'project_fact',
    normalized_fact: op.text, confidence: 'medium', trust_score: op.trust, created_at: at(op.at), promoted_knowledge_id: this.idOf('fact', op.fact), ...op.with,
  });

  private newEvidence = (op: EvidenceOp): NewKnowledgeEvidence => ({
    ...SCOPES[op.scope], source_type: 'user_turn', support_polarity: 'supports', excerpt: op.text, created_at: at(op.at),
    knowledge_memory_id: this.idOf('fact', op.fact), knowledge_candidate_id: this.idOf('candidate', op.candidate), turn_id: this.idOf('turn', op.turn),
    working_memory_id: this.idOf('summary', op.summary), ...op.with,
  });

  /** The one storage call an operation stands for. */
  private call(op: Op): unknown {
    const { store, labels } = this;
    const scope = 'scope' in op ? SCOPES[op.scope] : SCOPES.A;
    switch (op.op) {
      case 'turn': return store.insertTurn(this.newTurn(op));
      case 'archive': return store.archiveTurn(labels.id('turn', op.turn), T0 + op.at, labels.id('log', op.log));
      case 'summary': return store.insertWorkingMemory({
        ...scope, session_id: op.session, summary: op.text, key_entities: [], topic_tags: op.tags ?? [], turn_id_start: labels.id('turn', op.from), turn_id_end: labels.id('turn', op.to),
        turn_count: 1, compaction_trigger: 'manual', expires_at: at(op.until), ...op.with,
      });
      case 'expireSummary': return store.expireWorkingMemory(labels.id('summary', op.summary));
      case 'extract': return store.markWorkingMemoryExtracted!(labels.id('summary', op.summary), T0 + op.at);
      case 'markPromoted': return store.markWorkingMemoryPromoted(labels.id('summary', op.summary), labels.id('fact', op.fact));
      case 'log': return store.insertCompactionLog({
        ...scope, session_id: op.session, trigger_type: 'manual', turn_id_start: labels.id('turn', op.from), turn_id_end: labels.id('turn', op.to), turns_compacted: 1,
        tokens_compacted_estimate: 1, working_memory_id: labels.id('summary', op.summary), active_turn_count_before: 1, active_turn_count_after: 0, duration_ms: 1,
        model_call_made: op.model, error: op.error, created_at: at(op.at), ...op.with,
      });
      case 'fact': return store.insertKnowledgeMemory(this.newFact(op));
      case 'updateFact': return store.updateKnowledgeMemory(labels.id('fact', op.fact), {
        ...(op.state === undefined ? {} : { knowledge_state: op.state }), ...(op.trust === undefined ? {} : { trust_score: op.trust }),
        ...(op.notes === undefined ? {} : { verification_notes: op.notes }), ...(op.confirmed === undefined ? {} : { confirmation_count: op.confirmed }),
        ...(op.disputed === undefined ? {} : { disputed_at: op.disputed === null ? null : T0 + op.disputed }), ...(op.used === undefined ? {} : { successful_use_count: op.used }),
        ...op.with,
      });
      case 'touch': return store.touchKnowledgeMemory(labels.id('fact', op.fact));
      case 'touchAll': return store.touchKnowledgeMemories(op.facts.map((ref) => labels.id('fact', ref)));
      case 'retire': return store.retireKnowledgeMemory(labels.id('fact', op.fact), at(op.at), op.maintenance ? { reason: 'maintenance' } : undefined);
      case 'supersede': return store.supersedeKnowledgeMemory(labels.id('fact', op.fact), labels.id('fact', op.by));
      case 'candidate': return store.insertKnowledgeCandidate(this.newCandidate(op));
      case 'promote': return store.promoteKnowledgeCandidate(labels.id('candidate', op.candidate), {
        ...scope, fact: op.text, fact_type: 'reference', source: 'promoted_from_working', confidence: 'medium', visibility_class: op.visibility, ...op.with,
      });
      case 'dropCandidates': return store.deleteExpiredKnowledgeCandidates(scope, T0 + op.before);
      case 'evidence': return store.insertKnowledgeEvidence(this.newEvidence(op));
      case 'audit': return store.insertKnowledgeMemoryAudit({
        ...scope, fact: op.text, fact_type: 'reference', confidence: 'medium', decision: 'created', created_knowledge_id: this.idOf('fact', op.fact), related_knowledge_id: this.idOf('fact', op.related),
        working_memory_id: this.idOf('summary', op.summary), created_at: at(op.at), ...op.with,
      });
      case 'work': return store.insertWorkItem({
        ...scope, kind: 'objective', title: op.title, status: op.status, visibility_class: op.visibility, session_id: op.session, detail: op.detail,
        source_working_memory_id: this.idOf('summary', op.summary), created_at: at(op.at), ...op.with,
      });
      case 'setStatus': return store.updateWorkItemStatus(labels.id('work', op.work), op.status);
      case 'updateWork': return store.updateWorkItem(
        labels.id('work', op.work),
        {
          ...(op.title === undefined ? {} : { title: op.title }), ...(op.status === undefined ? {} : { status: op.status }),
          ...(op.visibility === undefined ? {} : { visibility_class: op.visibility }), ...(op.detail === undefined ? {} : { detail: op.detail }),
        },
        op.expect === undefined ? undefined : { expectedVersion: op.expect },
      );
      case 'deleteWork': return store.deleteWorkItem(labels.id('work', op.work));
      case 'claim': return store.claimWorkItem({
        ...normalizeScope(scope), work_item_id: labels.id('work', op.work), actor: ACTORS[op.by], visibility_class: op.visibility, lease_seconds: op.lease,
        session_id: op.session, claimed_at: at(op.at),
      });
      case 'renew': return store.renewWorkClaim(labels.id('claim', op.claim), ACTORS[op.by], op.lease);
      case 'release': return store.releaseWorkClaim(labels.id('claim', op.claim), ACTORS[op.by], op.reason);
      case 'reapClaims': return store.expireStaleClaims(scope, Math.floor(Date.now() / 1000));
      case 'handoff': return store.createHandoff({
        ...normalizeScope(scope), work_item_id: labels.id('work', op.work), from_actor: ACTORS[op.from], to_actor: ACTORS[op.to], summary: op.text,
        visibility_class: op.visibility, expires_at: at(op.until), created_at: at(op.at), session_id: op.session, context_bundle_ref: op.bundle,
      });
      case 'accept': return store.acceptHandoff(labels.id('handoff', op.handoff), ACTORS[op.by], op.reason);
      case 'reject': return store.rejectHandoff(labels.id('handoff', op.handoff), ACTORS[op.by], op.reason);
      case 'cancel': return store.cancelHandoff(labels.id('handoff', op.handoff), ACTORS[op.by], op.reason);
      case 'reapHandoffs': return store.expireStaleHandoffs(scope, Math.floor(Date.now() / 1000));
      case 'playbook': return store.insertPlaybook({
        ...scope, title: op.title, description: op.title, instructions: op.text, status: op.status, visibility_class: op.visibility, tags: op.tags,
        source_working_memory_id: this.idOf('summary', op.summary), created_at: at(op.at), ...op.with,
      });
      case 'revise': return store.insertPlaybookRevision({ ...scope, playbook_id: labels.id('playbook', op.playbook), instructions: op.text, revision_reason: 'better', created_at: at(op.at), ...op.with });
      case 'editPlaybook': return store.updatePlaybook(labels.id('playbook', op.playbook), {
        ...(op.title === undefined ? {} : { title: op.title }), ...(op.text === undefined ? {} : { instructions: op.text }),
        ...(op.status === undefined ? {} : { status: op.status }), ...(op.why === undefined ? {} : { rationale: op.why }), ...op.with,
      });
      case 'usePlaybook': return store.recordPlaybookUse(labels.id('playbook', op.playbook));
      case 'link': return store.insertAssociation({
        ...scope, source_kind: op.from[0], source_id: labels.id(LINK_KINDS[op.from[0]], op.from[1]), target_kind: op.to[0], target_id: labels.id(LINK_KINDS[op.to[0]], op.to[1]),
        association_type: op.type, visibility_class: op.visibility, confidence: op.confidence, created_at: at(op.at), ...op.with,
      });
      case 'unlink': return store.deleteAssociation(labels.id('link', op.link));
      case 'state': return store.upsertSessionState({
        ...normalizeScope(scope), session_id: op.session, currentObjective: op.objective, blockers: [], assumptions: [], pendingDecisions: [], activeTools: [], recentOutputs: [], updatedAt: T0 + op.at, ...op.with,
      });
      case 'doc': return store.insertSourceDocument({ ...scope, title: op.title, content_hash: op.hash, ...op.with });
      case 'updateDoc': return store.updateSourceDocument(labels.id('doc', op.doc), {
        ...(op.status === undefined ? {} : { status: op.status }), ...(op.count === undefined ? {} : { fact_count: op.count }), ...(op.hash === undefined ? {} : { content_hash: op.hash }),
        ...(op.processed === undefined ? {} : { processed_at: op.processed === null ? null : T0 + op.processed }),
      });
      case 'config': return store.setScopeConfig(scope, op.key, op.value);
      case 'contract': return op.name === null
        ? store.upsertDefaultContextContract!(scope, op.budget === null ? null : { tokenBudget: op.budget, ...op.with })
        : store.upsertNamedContextContract!(scope, op.name, op.budget === null ? {} : { tokenBudget: op.budget, ...op.with });
      case 'dropContract': return store.deleteNamedContextContract!(scope, op.name);
      case 'invariant': return store.upsertContextInvariant!(scope, { id: op.id, title: op.text, instruction: op.text, ...op.with });
      case 'dropInvariant': return store.deleteContextInvariant!(scope, op.id);
      case 'policy': return store.upsertContextEscalationPolicy!(scope, { ...op.with });
      case 'monitor': return store.upsertContextMonitor({ ...scope, compaction_state: 'idle', active_turn_count: op.turns, active_token_estimate: 0, compaction_score: 0, ...op.with });
      case 'event': return store.insertMemoryEvent({
        ...normalizeScope(scope), entity_kind: op.kind, entity_id: op.about, event_type: op.type, session_id: op.session, created_at: at(op.at), payload: {}, ...op.with,
      });
      case 'watermark': return store.upsertTemporalWatermark({ projection_name: op.name, last_event_id: op.last, ...op.with });
      case 'batch': {
        const items = op.items as Array<TurnOp | FactOp | CandidateOp | EvidenceOp>;
        if (items.length === 0) return store.insertTurns([]);
        switch (items[0].op) {
          case 'turn': return store.insertTurns((items as TurnOp[]).map(this.newTurn));
          case 'fact': return store.insertKnowledgeMemories((items as FactOp[]).map(this.newFact));
          case 'candidate': return store.insertKnowledgeCandidates((items as CandidateOp[]).map(this.newCandidate));
          case 'evidence': return store.insertKnowledgeEvidenceBatch((items as EvidenceOp[]).map(this.newEvidence));
        }
      }
      // eslint-disable-next-line no-fallthrough
      default: throw new Error(`No storage call for "${op.op}"`);
    }
  }

  /** Give what an operation created the label it asked for, and return the result with labels for ids. */
  private take(op: Op, result: unknown): Plain {
    const label = (kind: Kind): Plain => {
      if (result === null || result === undefined) return null;
      if ('as' in op) this.labels.set(kind, op.as, (result as { id: number }).id);
      return this.row(kind, result);
    };
    const refs = (kind: Kind): Plain => (result as number[]).map((id) => this.labels.ref(kind, id)).sort();
    switch (op.op) {
      case 'turn': case 'summary': case 'log': case 'fact': case 'candidate': case 'evidence': case 'work': case 'claim': case 'handoff': case 'playbook': case 'link': case 'doc': case 'audit':
        return label(op.op);
      case 'promote': case 'updateFact': return label('fact');
      case 'updateWork': return label('work');
      case 'renew': case 'release': return label('claim');
      case 'accept': case 'reject': case 'cancel': return label('handoff');
      case 'revise': return label('revision');
      case 'editPlaybook': return label('playbook');
      case 'updateDoc': return label('doc');
      case 'dropCandidates': {
        const gone = refs('candidate') as string[];
        gone.forEach((ref) => this.labels.forget('candidate', ref));
        return gone;
      }
      case 'deleteWork': this.labels.forget('work', op.work); return null;
      case 'unlink': this.labels.forget('link', op.link); return null;
      case 'reapClaims': return refs('claim');
      case 'reapHandoffs': return refs('handoff');
      case 'state': return eventIdHidden(result);
      case 'event': return this.event(result as MemoryEventRecord);
      case 'watermark': return plain(result);
      case 'monitor': return plain({ ...(result as object), id: null });
      case 'dropContract': case 'dropInvariant': return result as boolean;
      case 'batch': return (result as unknown[]).map((item, i) => {
        const made = op.items[i];
        this.labels.set(made.op, made.as, (item as { id: number }).id);
        return this.row(made.op, item);
      });
      default: return null;
    }
  }

  private transact(op: Op & { op: 'atomic' | 'caught' }): MaybePromise<Plain> {
    const fails = op.op === 'caught' || op.fail === true;
    const undo = this.labels.save();
    const results: Plain[] = [];
    if (this.backend.sync) {
      const store = this.store as StorageAdapter;
      const body = (): void => {
        for (const inner of op.ops) results.push(this.take(inner, this.call(inner)));
        if (fails) throw new Abort();
      };
      try {
        if (op.op === 'atomic') store.transaction(body);
        else store.transaction(() => { try { store.transaction(body); } catch { undo(); } });
        return op.op === 'caught' ? 'caught' : results;
      } catch (error) {
        undo();
        throw error;
      }
    }
    return (async () => {
      const store = this.store as AsyncStorageAdapter;
      const body = async (): Promise<void> => {
        for (const inner of op.ops) results.push(this.take(inner, await this.call(inner)));
        if (fails) throw new Abort();
      };
      try {
        if (op.op === 'atomic') await store.transaction(body);
        else await store.transaction(async () => { await store.transaction(body).catch(undo); });
        return op.op === 'caught' ? 'caught' : results;
      } catch (error) {
        undo();
        throw error;
      }
    })();
  }

  private noteClaim(work: Ref, id: number): void {
    const ids = this.claimsOn.get(work) ?? [];
    if (!ids.includes(id)) this.claimsOn.set(work, [...ids, id]);
  }

  async apply(op: Op): Promise<Outcome> {
    if (op.op === 'wait' || op.op === 'look') return { error: null, value: null };
    try {
      if (op.op === 'atomic' || op.op === 'caught') return { error: null, value: await this.transact(op) };
      const value = this.take(op, await this.call(op));
      // Accepting a handoff claims the item for the new owner without saying so in the result.
      if (op.op === 'accept' && value !== null) {
        const handoff = await this.store.getHandoffById(this.labels.id('handoff', op.handoff));
        const claim = handoff && await this.store.getActiveWorkClaim(handoff.work_item_id);
        if (claim) {
          this.labels.set('claim', `${op.handoff}/claim`, claim.id);
          this.noteClaim(this.labels.ref('work', claim.work_item_id), claim.id);
        }
      }
      if (op.op === 'claim') this.noteClaim(op.work, this.labels.id('claim', op.as));
      return { error: null, value };
    } catch (error) {
      this.lastError = error;
      return { error: error instanceof Abort ? 'Abort' : errorClass(error), value: null };
    }
  }

  /**
   * What an operation would give, make and change, without keeping it. Only for stores that
   * answer at once. `store` may be another one over the same data, with a fault in it.
   */
  rehearse(op: Op, store: Store = this.store): Plain {
    const trial = new Session(this.backend, store, this.scopes, this.labels);
    const sound = this.store as StorageAdapter;
    const undo = this.labels.save();
    const cursor = sound.getTemporalWatermark()!.last_event_id;
    let seen: Plain = null;
    try {
      sound.transaction(() => {
        let outcome: Plain;
        try {
          outcome = trial.take(op, trial.call(op));
        } catch (error) {
          outcome = errorClass(error);
        }
        seen = {
          outcome,
          things: [...references(op), ...creations(op)].map(([kind, ref]) => { const row = this.byId(kind, this.labels.id(kind, ref)); return row ? this.row(kind, row) : null; }),
          events: this.scopes.flatMap((scope) => told(sound.listMemoryEvents(SCOPES[scope], { cursor }).events).map((event) => this.event(event))),
          rules: 'scope' in op ? rulesOf(sound.getGovernanceState!(SCOPES[op.scope])) : null,
          config: 'scope' in op ? sound.getScopeConfig(SCOPES[op.scope], 'aliases') : null,
        };
        throw new Abort();
      });
    } catch (error) {
      if (!(error instanceof Abort)) throw error;
    } finally {
      undo();
    }
    return seen;
  }

  // ── Looking ──

  /** A row with ids replaced by labels, and without what is random or a matter of the backend alone. */
  row(kind: Kind, value: unknown): Row {
    const source = value as Record<string, unknown>;
    const row: Record<string, unknown> = { ...source, id: this.labels.ref(kind, source.id as number) };
    for (const [field, target] of Object.entries(ID_FIELDS[kind])) {
      const held = source[field];
      if (Array.isArray(held)) row[field] = held.map((id) => this.labels.ref(target, id as number));
      else if (held !== null && held !== undefined) row[field] = this.labels.ref(target, held as number);
    }
    if (kind === 'link') {
      row.source_id = this.labels.ref(LINK_KINDS[source.source_kind as keyof typeof LINK_KINDS], source.source_id as number);
      row.target_id = this.labels.ref(LINK_KINDS[source.target_kind as keyof typeof LINK_KINDS], source.target_id as number);
    }
    // Random, but there has to be one.
    if (kind === 'claim' && typeof source.claim_token === 'string' && source.claim_token !== '') row.claim_token = '(a token)';
    return kind === 'claim' || kind === 'handoff' ? eventIdHidden(row) : (plain(row) as Row);
  }

  /** The events of a scope after a cursor. All of them, whatever the page size. */
  async eventsAfter(scope: ScopeName, cursor?: string): Promise<MemoryEventRecord[]> {
    const events: MemoryEventRecord[] = [];
    for (;;) {
      const page = await this.store.listMemoryEvents(SCOPES[scope], { cursor, limit: 200 });
      events.push(...page.events);
      if (page.nextCursor === null) return events;
      cursor = page.nextCursor;
    }
  }

  event(event: MemoryEventRecord): Row {
    const { event_id: _own, entity_id, payload, created_at, recorded_at, causation_id: mark, ...held } = event;
    const kind = ENTITY_KINDS[event.entity_kind];
    // An event that a caller wrote may be about something that no operation made.
    const about = kind && /^\d+$/.test(entity_id) ? kind : null;
    const shown = (state: unknown): Plain => (state === undefined || state === null ? null : about ? this.row(about, state) : event.entity_kind === 'session_state' ? eventIdHidden(state) : plain(state));
    return plain({
      // Which events are one change is told by the number of another event.
      ...held, causation_id: changeAfter(event) === null ? mark : '(a change)', ...(recorded_at === undefined ? {} : { recorded_at: this.recorded(recorded_at) }), at: created_at - T0, entity: about ? this.labels.ref(about, Number(entity_id)) : entity_id, after: shown(payload.after),
      ...(payload.before === undefined ? {} : { before: shown(payload.before) }),
    }) as Row;
  }

  /** Postgres dates what it records by the clock of the server, which no test sets. */
  private recorded(at: number): number | string {
    return this.backend.name === 'postgres' ? '(server time)' : at;
  }

  private async newEvents(): Promise<Row> {
    const added: Row = {};
    const found = await Promise.all(this.scopes.map((scope) => this.eventsAfter(scope, this.cursors.get(scope))));
    for (const [i, scope] of this.scopes.entries()) {
      const events = found[i];
      if (events.length === 0) continue;
      this.cursors.set(scope, events[events.length - 1].event_id);
      if (told(events).length > 0) added[scope] = told(events).map((event) => this.event(event));
    }
    return added;
  }

  /** The lists of what is current in a scope, in the order they are given. */
  private lists(name: ScopeName): Record<string, () => Promise<Plain>> {
    const { store } = this;
    const scope = SCOPES[name];
    const rows = (kind: Kind, read: () => MaybePromise<readonly unknown[]>) => async (): Promise<Plain> => (await read()).map((item) => this.row(kind, item));
    return {
      turns: rows('turn', () => store.getActiveTurns(scope)),
      summaries: rows('summary', () => store.getActiveWorkingMemory(scope)),
      unextracted: rows('summary', () => store.listUnextractedWorkingMemory!(scope, 100)),
      facts: rows('fact', () => store.getActiveKnowledgeMemory(scope)),
      work: rows('work', () => store.getActiveWorkItems(scope)),
      claims: rows('claim', () => store.listWorkClaims(scope, { includeExpired: true, includeReleased: true })),
      handoffs: rows('handoff', () => store.listHandoffs(scope)),
      playbooks: rows('playbook', () => store.getActivePlaybooks(scope)),
      links: rows('link', () => store.listAssociations(scope)),
    };
  }

  async look(): Promise<Row> {
    return together(Object.fromEntries(this.scopes.map((name) => [name, () => together(this.lists(name))])));
  }

  async step(op: Op): Promise<Step> {
    const outcome = await this.apply(op);
    const named = new Set([...references(op), ...creations(op)].map(([kind, ref]) => `${kind} ${ref}`));
    return { outcome, things: await together(this.things((name) => named.has(name))), events: await this.newEvents(), current: await this.look() };
  }

  /** Reads one thing by its id. Null for a kind that cannot be read that way. */
  private byId(kind: Kind, id: number): MaybePromise<unknown> {
    const { store } = this;
    switch (kind) {
      case 'turn': return store.getTurnById(id);
      case 'summary': return store.getWorkingMemoryById(id);
      case 'log': return store.getCompactionLogById(id);
      case 'fact': return store.getKnowledgeMemoryById(id);
      case 'candidate': return store.getKnowledgeCandidateById(id);
      case 'work': return store.getWorkItemById(id);
      case 'claim': return store.getWorkClaimById(id);
      case 'handoff': return store.getHandoffById(id);
      case 'playbook': return store.getPlaybookById(id);
      case 'link': return store.getAssociationById(id);
      case 'doc': return store.getSourceDocumentById(id);
      default: return null;
    }
  }

  /** Everything that was ever made, or some of it, read by id. */
  private things(wanted: (name: string) => boolean = () => true): Record<string, () => Promise<Plain>> {
    const read = (kind: Kind, id: number) => async (): Promise<Plain> => { const row = await this.byId(kind, id); return row ? this.row(kind, row) : null; };
    return Object.fromEntries((Object.keys(ID_FIELDS) as Kind[]).flatMap((kind) => this.labels.all(kind).map(([id, ref]) => [`${kind} ${ref}`, read(kind, id)] as const)).filter(([name]) => wanted(name)));
  }

  /**
   * Every read of the contract, from every scope of the history and at every level, in the
   * order it was given, by the place it is shown at. coverage.test.ts shows that none is
   * left out: it breaks each one in turn.
   */
  reads(words: readonly string[] = WORDS): Record<string, () => MaybePromise<Plain>> {
    const { store, labels } = this;
    const out: Record<string, () => MaybePromise<Plain>> = {};
    const list = async (kind: Kind, items: MaybePromise<readonly unknown[]>): Promise<Plain> => (await items).map((item) => this.row(kind, item));
    const one = async (kind: Kind, item: MaybePromise<unknown>): Promise<Plain> => { const row = await item; return row ? this.row(kind, row) : null; };
    const found = async (kind: Kind, hits: MaybePromise<ReadonlyArray<{ item: unknown; rank: number }>>): Promise<Plain> => foundRows(this, kind, await hits);
    const events = async (page: MaybePromise<{ events: MemoryEventRecord[] }>): Promise<Plain> => told((await page).events).map((event) => this.event(event));
    const everything = { start_at: 0, end_at: 2_147_483_647 };
    const recent = { start_at: T0, end_at: T0 + 10 };
    const ended = { includeExpired: true, includeReleased: true };

    out[FIRST] = () => this.watermark();
    // Reads that ask for no scope.
    const existing = async (kind: Kind, read: ((ids: number[]) => MaybePromise<number[]>) | undefined): Promise<Plain> => {
      const ids = labels.all(kind).map(([id]) => id).reverse();
      return (await read!.call(store, [MISSING_ID, ...ids, ...ids])).map((id) => labels.ref(kind, id));
    };
    out['existing summaries'] = () => existing('summary', store.getExistingWorkingMemoryIds);
    out['existing facts'] = () => existing('fact', store.getExistingKnowledgeMemoryIds);
    out['existing work'] = () => existing('work', store.getExistingWorkItemIds);
    // One by one too, because work items can be deleted.
    for (const [id, ref] of labels.all('work')) out[`existence of ${ref}`] = async () => (await store.getExistingWorkItemIds!([id])).length;
    out['existing playbooks'] = () => existing('playbook', store.getExistingPlaybookIds);
    for (const [name, read] of Object.entries(this.things())) out[`thing ${name}`] = read;
    for (const [id, ref] of labels.all('fact')) out[`evidence of ${ref}`] = () => list('evidence', store.listKnowledgeEvidenceForKnowledge(id));
    for (const [id, ref] of labels.all('candidate')) out[`evidence of ${ref}`] = () => list('evidence', store.listKnowledgeEvidenceForCandidate(id));
    for (const [id, ref] of labels.all('playbook')) out[`revisions of ${ref}`] = () => list('revision', store.getPlaybookRevisions(id));
    for (const [id, ref] of labels.all('work')) out[`claim of ${ref}`] = () => one('claim', store.getActiveWorkClaim(id));
    for (const name of WATERMARKS) out[`watermark ${name}`] = async () => plain(await store.getTemporalWatermark(name));

    for (const name of this.scopes) {
      const scope = SCOPES[name];
      const put = (key: string, read: () => MaybePromise<Plain>): void => { out[`${name} ${key}`] = read; };
      for (const [key, read] of Object.entries(this.lists(name))) put(`current ${key}`, read);
      put('events', () => this.eventsAfter(name).then((all) => told(all).map((event) => this.event(event))));
      put('events, filtered', () => events(store.listMemoryEvents(scope, { limit: 500, entityKind: 'knowledge_memory', startAt: T0, endAt: T0 + 10 })));
      put('turns by time', () => list('turn', store.getTurnsByTimeRange(scope, everything)));
      put('turns, recent', () => list('turn', store.getTurnsByTimeRange(scope, recent)));
      put('turns since', () => list('turn', store.getTurnsByTimeRange(scope, { start_at: T0 })));
      put('turns, paged', () => list('turn', pages((cursor) => store.getActiveTurnsPaginated(scope, { limit: 2, cursor }))));
      put('turns, second page', async () => list('turn', (await store.getActiveTurnsPaginated(scope, { limit: 2, offset: 1 })).items));
      put('latest summary', () => one('summary', store.getLatestWorkingMemory(scope)));
      put('first unextracted', () => list('summary', store.listUnextractedWorkingMemory!(scope, 1)));
      put('head', () => this.watermark(name));
      for (const session of ['s1', 's2']) {
        put(`turns of ${session}`, () => list('turn', store.getActiveTurns(scope, session)));
        for (const [id, count] of [[0, 1], [0, 9], [MISSING_ID, -2]]) put(`${count} turns of ${session} beside ${id}`, () => list('turn', store.getTurnsBeside!(scope, { id, session_id: session }, count)));
        put(`archived turns of ${session}`, () => list('turn', store.getArchivedTurnRange(session, 0, MISSING_ID - 1, scope)));
        put(`first archived turn of ${session}`, () => list('turn', store.getArchivedTurnRange(session, labels.id('turn', 't1'), labels.id('turn', 't1'), scope)));
        put(`summaries of ${session}`, () => list('summary', store.getWorkingMemoryBySession(session, scope)));
        put(`active summaries of ${session}`, () => list('summary', store.getActiveWorkingMemory(scope, session)));
        put(`latest summary of ${session}`, () => one('summary', store.getLatestWorkingMemory(scope, session)));
        put(`state of ${session}`, async () => { const state = await store.getSessionState(scope, session); return state && eventIdHidden(state); });
        put(`events of ${session}`, () => events(store.getMemoryEventsBySession(scope, session, { limit: 500 })));
      }
      put('summaries by time', () => list('summary', store.getWorkingMemoryByTimeRange(scope, everything)));
      put('summaries, recent', () => list('summary', store.getWorkingMemoryByTimeRange(scope, recent)));
      put('facts by time', () => list('fact', store.getKnowledgeByTimeRange(scope, everything)));
      put('facts, recent', () => list('fact', store.getKnowledgeByTimeRange(scope, recent)));
      put('facts, paged', () => list('fact', pages((cursor) => store.getActiveKnowledgeMemoryPaginated(scope, { limit: 2, cursor }))));
      put('candidates', () => list('candidate', store.listKnowledgeCandidates(scope)));
      put('provisional candidates', () => list('candidate', store.listKnowledgeCandidates(scope, { state: ['provisional'] })));
      put('audits', () => list('audit', store.getRecentKnowledgeMemoryAudits(scope, 100)));
      put('audits, first two', () => list('audit', store.getRecentKnowledgeMemoryAudits(scope, 2)));
      put('work by time', () => list('work', store.getWorkItemsByTimeRange(scope, everything)));
      put('work, recent', () => list('work', store.getWorkItemsByTimeRange(scope, recent)));
      put('active claims', () => list('claim', store.listWorkClaims(scope)));
      put('claims of ann', () => list('claim', store.listWorkClaims(scope, { ...ended, actor: ACTORS.ann })));
      put('claims of s1', () => list('claim', store.listWorkClaims(scope, { ...ended, sessionId: 's1' })));
      put('claims, private', () => list('claim', store.listWorkClaims(scope, { ...ended, visibilityClass: 'private' })));
      put('claims, first', () => list('claim', store.listWorkClaims(scope, { ...ended, limit: 1 })));
      put('pending handoffs', () => list('handoff', store.listHandoffs(scope, { statuses: ['pending'] })));
      for (const direction of ['inbound', 'outbound', 'all'] as const) put(`handoffs of ann, ${direction}`, () => list('handoff', store.listHandoffs(scope, { actor: ACTORS.ann, direction })));
      put('handoffs of s1', () => list('handoff', store.listHandoffs(scope, { sessionId: 's1' })));
      put('handoffs, first', () => list('handoff', store.listHandoffs(scope, { limit: 1 })));
      put('logs', () => list('log', store.getRecentCompactionLogs(scope, 50)));
      put('logs, first', () => list('log', store.getRecentCompactionLogs(scope, 1)));
      put('documents', () => list('doc', pages((cursor) => store.listSourceDocuments(scope, { limit: 2, cursor }))));
      for (const hash of HASHES) put(`document ${hash}`, () => one('doc', store.getSourceDocumentByHash(hash, scope)));
      put('monitor', async () => { const monitor = await store.getContextMonitor(scope); return monitor && plain({ ...monitor, id: null }); });
      for (const key of ['aliases', '__proto__', 'nothing']) put(`config ${key}`, async () => plain(await store.getScopeConfig(scope, key)));
      put('rules', async () => rulesOf(await store.getGovernanceState!(scope)));
      for (const [id, ref] of labels.all('fact')) put(`audits of ${ref}`, () => list('audit', store.getKnowledgeMemoryAuditsForKnowledge(scope, id, 100)));
      for (const [target, kind] of Object.entries(LINK_KINDS) as Array<[keyof typeof LINK_KINDS, Kind]>) {
        for (const [id, ref] of labels.all(kind)) {
          put(`links from ${kind} ${ref}`, () => list('link', store.getAssociationsFrom(target, id, scope)));
          put(`links to ${kind} ${ref}`, () => list('link', store.getAssociationsTo(target, id, scope)));
        }
      }
      for (const [entity, kind] of Object.entries(ENTITY_KINDS) as Array<[MemoryEventEntityKind, Kind]>) {
        for (const [id, ref] of labels.all(kind)) put(`events about ${kind} ${ref}`, () => events(store.getMemoryEventsByEntity(scope, entity, String(id), { limit: 500 })));
      }
      for (const word of words) {
        put(`turns with ${word}`, () => found('turn', store.searchTurns(scope, word, { limit: 100 })));
        put(`all turns with ${word}`, () => found('turn', store.searchTurns(scope, word, { limit: 100, activeOnly: false })));
        put(`facts with ${word}`, () => found('fact', store.searchKnowledge(scope, word, { limit: 100 })));
        put(`all facts with ${word}`, () => found('fact', store.searchKnowledge(scope, word, { limit: 100, activeOnly: false, includeProvisional: true, includeDisputed: true })));
        put(`playbooks with ${word}`, () => found('playbook', store.searchPlaybooks(scope, word, { limit: 100 })));
        put(`all playbooks with ${word}`, () => found('playbook', store.searchPlaybooks(scope, word, { limit: 100, activeOnly: false })));
      }
      const word = words[0] ?? WORDS[0];
      put('facts, filtered', () => found('fact', store.searchKnowledge(scope, word, { limit: 100, minimumTrustScore: 0.5, tags: ['red'], knowledgeClasses: ['project_fact', 'identity'] })));
      put('disputed facts', () => found('fact', store.searchKnowledge(scope, word, { limit: 100, knowledgeStates: ['disputed'], includeDisputed: true })));
      for (const level of LEVELS) {
        put(`facts at ${level}`, () => list('fact', store.getActiveKnowledgeCrossScope(scope, level)));
        put(`new facts at ${level}`, () => list('fact', store.getKnowledgeSince(scope, level, T0)));
        put(`found facts at ${level}`, () => found('fact', store.searchKnowledgeCrossScope(scope, level, word, { limit: 100 })));
        put(`work at ${level}`, () => list('work', store.getActiveWorkItemsCrossScope(scope, level)));
        put(`all work at ${level}`, () => list('work', store.getWorkItemsByTimeRangeCrossScope(scope, level, everything)));
        put(`claims at ${level}`, () => list('claim', store.listWorkClaimsCrossScope(scope, level, ended)));
        put(`handoffs at ${level}`, () => list('handoff', store.listHandoffsCrossScope(scope, level)));
        put(`first handoff at ${level}`, () => list('handoff', store.listHandoffsCrossScope(scope, level, { limit: 1 })));
        put(`playbooks at ${level}`, () => list('playbook', store.getActivePlaybooksCrossScope(scope, level)));
        put(`found playbooks at ${level}`, () => found('playbook', store.searchPlaybooksCrossScope(scope, level, word, { limit: 100 })));
        put(`events at ${level}`, () => events(store.listMemoryEventsCrossScope(scope, level, { limit: 500 })));
      }
      for (const [what, size] of Object.entries(this.sizes(name, word))) put(`number of ${what}`, size);
    }
    return out;
  }

  /** Does all these reads. */
  async dump(words?: readonly string[]): Promise<Row> {
    const places = Object.entries(this.reads(words));
    // First and alone, because Postgres writes this watermark when events are first read.
    const watermark = await together(Object.fromEntries(places.filter(([key]) => key === FIRST)));
    return shown({ ...watermark, ...(await together(Object.fromEntries(places.filter(([key]) => key !== FIRST)))) });
  }

  /** How many items each list gives when nobody says how many. */
  private sizes(name: ScopeName, word: string): Record<string, () => Promise<number>> {
    const { store, labels } = this;
    const scope = SCOPES[name];
    const count = (read: () => MaybePromise<readonly unknown[] | { items: unknown[] } | { events: unknown[] }>) => async (): Promise<number> => {
      const held = await read();
      return ('items' in held ? held.items : 'events' in held ? held.events : held).length;
    };
    const events = (read: (query?: MemoryEventQuery) => MaybePromise<TimelineResult>) => async (): Promise<number> => {
      let page = await read();
      const limit = page.events.length;
      let found = told(page.events).length;
      while (page.nextCursor !== null && found < limit) {
        page = await read({ cursor: page.nextCursor });
        found += told(page.events).length;
      }
      return Math.min(found, limit);
    };
    /** The first fact of this scope: which others there are must not show here. */
    const fact = async (): Promise<number> => {
      for (const [id] of labels.all('fact')) if (isDeepStrictEqual(normalizeScope((await store.getKnowledgeMemoryById(id))!), normalizeScope(scope))) return id;
      return MISSING_ID;
    };
    return {
      turns: count(() => store.getActiveTurnsPaginated(scope)), facts: count(() => store.getActiveKnowledgeMemoryPaginated(scope)), documents: count(() => store.listSourceDocuments(scope)),
      logs: count(() => store.getRecentCompactionLogs(scope)), audits: count(() => store.getRecentKnowledgeMemoryAudits(scope)), 'audits of a fact': count(async () => store.getKnowledgeMemoryAuditsForKnowledge(scope, await fact())),
      'found turns': count(() => store.searchTurns(scope, word)), 'found facts': count(() => store.searchKnowledge(scope, word)), 'found facts of all': count(() => store.searchKnowledgeCrossScope(scope, 'tenant', word)),
      'found playbooks': count(() => store.searchPlaybooks(scope, word)), 'found playbooks of all': count(() => store.searchPlaybooksCrossScope(scope, 'tenant', word)),
      events: events((query) => store.listMemoryEvents(scope, query)), 'events of all': events((query) => store.listMemoryEventsCrossScope(scope, 'tenant', query)), 'events of a session': count(() => store.getMemoryEventsBySession(scope, 's1')),
      'events about a fact': count(async () => store.getMemoryEventsByEntity(scope, 'knowledge_memory', String(await fact()))),
    };
  }

  /**
   * The watermark the adapter moves itself, or with a scope the head of its tenant's log. The
   * event id is compared only for being that of the newest event.
   */
  private async watermark(of?: ScopeName): Promise<Plain> {
    const watermark = await this.store.getTemporalWatermark('temporal', of && SCOPES[of]);
    if (!watermark) return null;
    const scopes = of ? this.scopes.filter((scope) => SCOPES[scope].tenant_id === SCOPES[of].tenant_id) : this.scopes;
    const ids = (await Promise.all(scopes.map((scope) => this.eventsAfter(scope)))).flat().map(({ event_id }) => event_id);
    const newest = ids.reduce((most, id) => (compareTemporalIds(id, most) > 0 ? id : most), '0');
    return plain({ ...watermark, updated_at: this.recorded(watermark.updated_at), last_event_id: watermark.last_event_id === newest ? '(newest)' : '(another)' });
  }
}

/** Leaves out what is about one thing where there is nothing to show. */
export const shown = (seen: Row): Row =>
  Object.fromEntries(Object.entries(seen).filter(([key, value]) => !(/ (of|about|from|to) /.test(key) && (value === null || (Array.isArray(value) && value.length === 0)))));

/** Named contracts as a list, because an object cannot tell a contract named __proto__ from its prototype. */
const rulesOf = (rules: PersistedGovernanceState | null): Plain =>
  rules && plain({ ...rules, namedContracts: Object.entries(rules.namedContracts).sort(([a], [b]) => (a < b ? -1 : 1)) });

/** Does all the reads. Those of a backend with a connection pool then overlap, which is much faster. */
async function together(reads: Record<string, () => MaybePromise<Plain>>): Promise<Row> {
  const held = await Promise.all(Object.values(reads).map((read) => read()));
  return Object.fromEntries(Object.keys(reads).map((key, i) => [key, held[i]]));
}

/**
 * The hits, in one list for each text, in the order they were given: hits of equal text have
 * equal ranks, so their order is a matter of the tie-break alone. Of the ranks it checks
 * what the contract pins, which is (0,1] and best first.
 */
function foundRows(session: Session, kind: Kind, hits: ReadonlyArray<{ item: unknown; rank: number }>): Plain {
  const ranks = hits.map(({ rank }) => rank);
  const sound = ranks.every((rank, i) => rank > 0 && rank <= 1 && (i === 0 || rank <= ranks[i - 1]));
  const textOf = (item: unknown): string => { const row = item as Record<string, unknown>; return JSON.stringify([row.content, row.fact, row.title, row.description, row.instructions]); };
  const byText = new Map<string, Row[]>();
  for (const { item } of hits) byText.set(textOf(item), [...(byText.get(textOf(item)) ?? []), session.row(kind, item)]);
  const items = [...byText].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, rows]) => rows);
  return sound ? items : { unsoundRanks: ranks, items };
}

async function pages<T>(fetch: (cursor?: number) => MaybePromise<{ items: T[]; nextCursor: number | null }>): Promise<T[]> {
  const items: T[] = [];
  let cursor: number | undefined;
  for (;;) {
    const page = await fetch(cursor);
    items.push(...page.items);
    if (page.nextCursor === null) return items;
    if (page.nextCursor === cursor) throw new Error('The cursor did not move.');
    cursor = page.nextCursor;
  }
}

/** Event ids are the backend's own, so only whether there is one can be compared. */
const eventIdHidden = (value: unknown): Row => {
  const { source_event_id, ...rest } = value as Record<string, unknown>;
  return plain({ ...rest, source_event_id: source_event_id == null ? null : '(event)' }) as Row;
};

/** Sorted by label if the items are rows, and otherwise by what they hold. */
export function sorted<T>(items: readonly T[]): T[] {
  const keyOf = (item: T): string => {
    const id = item !== null && typeof item === 'object' ? (item as { id?: unknown }).id : undefined;
    return typeof id === 'string' ? id : JSON.stringify(item);
  };
  return items.map((item) => ({ item, key: keyOf(item) })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ item }) => item);
}

/** A copy that holds only plain values, with keys in a fixed order. Keeps apart what JSON would merge. */
export function plain(value: unknown): Plain {
  if (value === undefined) return '(undefined)';
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? value : `(${Object.is(value, -0) ? '-0' : value})`;
  if (typeof value === 'bigint') return `${value}n`;
  if (value === null || typeof value !== 'object') return value as Plain;
  if (Array.isArray(value)) return value.map(plain);
  const held = value as Record<string, unknown>;
  const out: Row = {};
  for (const key of Object.keys(held).sort()) {
    if (held[key] === undefined) continue;
    // Setting this one would change the prototype.
    if (key === '__proto__') Object.defineProperty(out, key, { value: plain(held[key]), enumerable: true, configurable: true, writable: true });
    else out[key] = plain(held[key]);
  }
  return out;
}

export interface Difference { path: string; left: Plain; right: Plain }

/** What a comparison allows for. Nothing, unless told. */
export interface Allowance {
  /** Is this place left out? Gets the two objects that hold the field, too. */
  skip?: (path: string, field: string, left: Row, right: Row) => boolean;
  /** Puts a list into the order it is compared in. `first` tells the left one from the right one. */
  tidy?: (path: string, list: Plain[], first: boolean) => Plain[];
}

/**
 * The first place where two values differ, or null. `path` leaves positions in lists
 * out, so that it names the kind of difference. "(order)" says that two lists hold the
 * same rows and only their order differs.
 */
export function difference(left: Plain, right: Plain, allow: Allowance = {}, path = ''): Difference | null {
  if (left === right) return null;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) return { path, left, right };
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return { path, left, right };
    const first = (a: Plain[], b: Plain[]): Difference | null => {
      for (let i = 0; i < a.length; i += 1) {
        const found = difference(a[i], b[i], allow, path);
        if (found) return found;
      }
      return null;
    };
    const found = first(allow.tidy?.(path, left, true) ?? left, allow.tidy?.(path, right, false) ?? right);
    return found && left.length > 1 && !first(sorted(left), sorted(right)) ? { path: `${path} (order)`, left, right } : found;
  }
  const [a, b] = [left as Row, right as Row];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const inner = path === '' ? key : `${path}.${key}`;
    if (Object.hasOwn(a, key) && Object.hasOwn(b, key)) {
      if (a[key] === b[key] || allow.skip?.(inner, key, a, b)) continue;
      const found = difference(a[key], b[key], allow, inner);
      if (found) return found;
    } else if (!allow.skip?.(inner, key, a, b)) return { path: inner, left: Object.hasOwn(a, key) ? a[key] : '(absent)', right: Object.hasOwn(b, key) ? b[key] : '(absent)' };
  }
  return null;
}

/** The scopes a history touches, always at least one. */
export function scopesOf(history: History): ScopeName[] {
  const names = new Set<ScopeName>();
  const visit = (op: Op): void => {
    if ('scope' in op) names.add(op.scope);
    if (op.op === 'atomic' || op.op === 'caught') op.ops.forEach(visit);
    if (op.op === 'batch') (op.items as Op[]).forEach(visit);
  };
  history.forEach(visit);
  return names.size > 0 ? [...names].sort() : ['A'];
}

/** Opens a session, runs `body` and closes the store whatever happens. */
export async function withSession<T>(backend: Backend, scopes: readonly ScopeName[], body: (session: Session) => Promise<T>): Promise<T> {
  const store = await backend.open();
  try {
    return await body(new Session(backend, store, scopes));
  } finally {
    // A Postgres backend keeps its pool, which closing the adapter would end.
    if (backend.sync) await store.close();
  }
}

/**
 * Opens a store, runs a history on it, moving the clock at each `wait`, and hands it to
 * `look`. `each` sees every operation and its outcome.
 */
export async function after<T>(
  backend: Backend,
  history: History,
  look: (session: Session, clock: Clock) => MaybePromise<T>,
  each?: (session: Session, op: Op, outcome: Outcome, clock: Clock) => MaybePromise<void>,
): Promise<T> {
  return withClock((clock) =>
    withSession(backend, scopesOf(history), async (session) => {
      for (const op of history) {
        if (op.op === 'wait') clock.set(clock.now + op.seconds);
        const outcome = await session.apply(op);
        await each?.(session, op, outcome, clock);
      }
      return look(session, clock);
    }));
}
