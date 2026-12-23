import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

import type Database from 'better-sqlite3';

import type { EmbeddingAdapter } from '../../contracts/embedding.js';
import {
  normalizeScope,
  scopeValues as baseScopeValues,
  type ScopeLevel,
} from '../../contracts/identity.js';
import type {
  ActorRef,
  HandoffQuery,
  HandoffRecord,
  NewHandoffInput,
  NewWorkClaimInput,
  WorkClaim,
  WorkClaimQuery,
  WorkItemPatch,
} from '../../contracts/coordination.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { UniqueConstraintError } from '../../contracts/storage.js';
import { ConflictError } from '../../contracts/errors.js';
import type {
  ContextContract,
  ContextInvariant,
  ContextEscalationPolicy,
  PersistedGovernanceState,
} from '../../contracts/context-contract.js';
import type {
  MemoryEventEntityKind,
  MemoryEventQuery,
  MemoryEventRecord,
  NewMemoryEventRecord,
  NewSessionStateProjection,
  NewTemporalProjectionWatermark,
  SessionStateProjection,
  TemporalId,
  TemporalProjectionWatermark,
  TimelineResult,
} from '../../contracts/temporal.js';
import { compareTemporalIds, normalizeTemporalId } from '../../contracts/temporal.js';
import type {
  Association,
  AssociationTargetKind,
  CompactionLog,
  ContextMonitor,
  KnowledgeCandidate,
  KnowledgeEvidence,
  KnowledgeMemory,
  KnowledgeMemoryAudit,
  NewAssociation,
  NewCompactionLog,
  NewKnowledgeCandidate,
  NewKnowledgeEvidence,
  NewKnowledgeMemoryAudit,
  NewKnowledgeMemory,
  NewPlaybook,
  NewPlaybookRevision,
  NewSourceDocument,
  NewWorkItem,
  NewTurn,
  NewWorkingMemory,
  Playbook,
  PlaybookRevision,
  PaginationOptions,
  PaginatedResult,
  SearchOptions,
  SearchResult,
  SourceDocument,
  SourceDocumentStatus,
  TimeRange,
  Turn,
  WorkItem,
  WorkingMemory,
} from '../../contracts/types.js';
import { estimateTokens } from '../../core/tokens.js';
import { emitMemoryEvent, type TelemetryOptions } from '../../core/telemetry.js';
import { matchesKnowledgeSearchOptions } from '../../core/retrieval.js';
import {
  resolveSearchOptions,
  resolvePaginationOptions,
  toSafeFtsQuery,
  scoreLexical,
  normalizeBm25Rank,
} from '../shared/search.js';
import { isBaseVisible } from '../shared/visibility.js';
import {
  assertActorRef,
  assertArchiveInput,
  assertMemoryVisibilityClass,
  nowSeconds,
  validateContextMonitorUpsert,
  validateNewCompactionLog,
  validateNewKnowledgeCandidate,
  validateNewKnowledgeEvidence,
  validateNewKnowledgeMemoryAudit,
  validateNewKnowledgeMemory,
  validateNewWorkItem,
  validateTimeRange,
  validateNewTurn,
  validateNewWorkingMemory,
} from '../../core/validation.js';
import {
  rowToCompactionLog,
  rowToContextMonitor,
  rowToKnowledgeCandidate,
  rowToKnowledgeEvidence,
  rowToKnowledgeMemory,
  rowToKnowledgeMemoryAudit,
  rowToMemoryEvent,
  rowToAssociation,
  rowToTurn,
  rowToPlaybook,
  rowToPlaybookRevision,
  rowToSessionStateProjection,
  rowToTemporalProjectionWatermark,
  rowToWorkItem,
  rowToWorkingMemory,
  serializeObject,
  serializeNumberArray,
  serializeStringArray,
  type CompactionLogRow,
  type MemoryEventRow,
  type PlaybookRow,
  type KnowledgeCandidateRow,
  type KnowledgeEvidenceRow,
  type KnowledgeMemoryAuditRow,
  type KnowledgeMemoryRow,
  type SessionStateProjectionRow,
  type TemporalProjectionWatermarkRow,
  type WorkingMemoryRow,
} from './mappers.js';
import { createSQLiteEmbeddingAdapter } from './embeddings.js';
import { createSQLiteSchema } from './schema.js';

const SCOPE_WHERE =
  `tenant_id = ? AND system_id = ? AND workspace_id = ? ` +
  `AND collaboration_id = ? AND scope_id = ?`;
const require = createRequire(import.meta.url);


function scopeValues(scope: Parameters<typeof normalizeScope>[0]): [string, string, string, string, string] {
  return baseScopeValues(normalizeScope(scope));
}

type BetterSqliteConstructor = typeof import('better-sqlite3');

function loadBetterSqlite3(): BetterSqliteConstructor {
  try {
    return require('better-sqlite3') as BetterSqliteConstructor;
  } catch (error) {
    throw new Error(
      'memory-layer: SQLite support requires the optional "better-sqlite3" package. Install it with: npm install better-sqlite3',
      { cause: error },
    );
  }
}

function scopeWhereForLevel(scope: Parameters<typeof normalizeScope>[0], level: ScopeLevel): string {
  if (level === 'tenant') return 'tenant_id = ?';
  if (level === 'system') return 'tenant_id = ? AND system_id = ?';
  if (level === 'workspace') return 'tenant_id = ? AND workspace_id = ?';
  return SCOPE_WHERE;
}

function scopeWhereForLevelWithPrefix(
  scope: Parameters<typeof normalizeScope>[0],
  level: ScopeLevel,
  prefix: string,
): string {
  return scopeWhereForLevel(scope, level)
    .replaceAll('tenant_id', `${prefix}.tenant_id`)
    .replaceAll('system_id', `${prefix}.system_id`)
    .replaceAll('workspace_id', `${prefix}.workspace_id`)
    .replaceAll('collaboration_id', `${prefix}.collaboration_id`)
    .replaceAll('scope_id', `${prefix}.scope_id`);
}

/**
 * Keeps a full-text search inside its scope. Join the content table with CROSS
 * JOIN, which makes SQLite read the full-text table first. Left to choose, it can
 * start at the scope index and repeat the whole MATCH for every row in the scope.
 *
 * For a single scope, the index tells which rows belong to it before any is
 * loaded, so a small scope in a large database stays fast. Wider levels can cover
 * most of the table, where listing their rows first costs more than it saves.
 */
function searchScopeWhere(
  table: 'turns' | 'knowledge_memory' | 'playbooks',
  scope: Parameters<typeof normalizeScope>[0],
  level: ScopeLevel = 'scope',
  alias: string = table,
): string {
  return level === 'scope'
    ? `+${table}_fts.rowid IN (SELECT id FROM ${table} WHERE ${SCOPE_WHERE})`
    : scopeWhereForLevelWithPrefix(scope, level, alias);
}

function scopeParamsForLevel(scope: Parameters<typeof normalizeScope>[0], level: ScopeLevel): string[] {
  const normalized = normalizeScope(scope);
  if (level === 'tenant') return [normalized.tenant_id];
  if (level === 'system') return [normalized.tenant_id, normalized.system_id];
  if (level === 'workspace') return [normalized.tenant_id, normalized.workspace_id];
  return [...scopeValues(normalized)];
}

function timeRangeWhere(range: TimeRange, column = 'created_at'): { clause: string; params: number[] } {
  validateTimeRange(range);
  const clauses: string[] = [];
  const params: number[] = [];
  if (range.start_at !== undefined) {
    clauses.push(`${column} >= ?`);
    params.push(range.start_at);
  }
  if (range.end_at !== undefined) {
    clauses.push(`${column} <= ?`);
    params.push(range.end_at);
  }
  return {
    clause: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
    params,
  };
}

function sessionWhere(sessionId?: string, column = 'session_id'): { clause: string; params: string[] } {
  if (!sessionId) {
    return { clause: '', params: [] };
  }
  return {
    clause: ` AND ${column} = ?`,
    params: [sessionId],
  };
}

type RankedTurnRow = Turn & { raw_rank: number | null };
type RankedKnowledgeRow = KnowledgeMemoryRow & { raw_rank: number | null };

/**
 * SQL-side visibility predicate mirroring `shared/visibility.isBaseVisible`
 * (P6). Produces a boolean WHERE expression + bound params (all strings) that,
 * when ANDed with a scope-level widening clause, admits a row only if the
 * reader's `queryScope` is permitted to see it given the row's
 * `visibility_class`. Same-tenant is already guaranteed by the scope-level
 * clause (every widening level binds `tenant_id = ?`), so this predicate only
 * constrains system/workspace/collaboration/scope. `visibility_class` is NOT
 * NULL DEFAULT 'private', but a NULL or unrecognized value is treated as
 * `private` to match the shared helper's default branch. `column` optionally
 * qualifies the column names (e.g. a table alias/prefix).
 */
function visibilityWhereForScope(
  scope: Parameters<typeof normalizeScope>[0],
  prefix = '',
): { clause: string; params: string[] } {
  const n = normalizeScope(scope);
  const q = prefix ? `${prefix}.` : '';
  const clause =
    `(${q}visibility_class = 'tenant'` +
    ` OR (${q}visibility_class = 'workspace' AND ${q}workspace_id = ?)` +
    ` OR (${q}visibility_class = 'shared_collaboration' AND ${q}workspace_id = ?` +
    ` AND ${q}collaboration_id <> '' AND ${q}collaboration_id = ?)` +
    ` OR ((${q}visibility_class IS NULL OR ${q}visibility_class NOT IN ('tenant', 'workspace', 'shared_collaboration'))` +
    ` AND ${q}system_id = ? AND ${q}workspace_id = ? AND ${q}collaboration_id = ? AND ${q}scope_id = ?))`;
  return {
    clause,
    params: [
      n.workspace_id,
      n.workspace_id,
      n.collaboration_id,
      n.system_id,
      n.workspace_id,
      n.collaboration_id,
      n.scope_id,
    ],
  };
}

/**
 * F4 event-log variant of {@link visibilityWhereForScope}. Memory events have no
 * `visibility_class` COLUMN — they carry the full entity snapshot in
 * `payload.after` (or `payload.before` for deletions), which includes the fact
 * text. So the cross-scope event read must derive the visibility class from the
 * payload and gate on it, or a `private` fact's `knowledge.created` event would
 * leak its fact text to another scope. Mirrors
 * `shared/visibility.eventVisibilityClass`: coalesce
 * `payload.after.visibility_class` → `payload.before.visibility_class` →
 * `'private'` (most restrictive default), then apply the same scope predicate as
 * `visibilityWhereForScope` against the event row's real scope columns. Same 7
 * string params in the same order as `visibilityWhereForScope`.
 */
function eventVisibilityWhereForScope(
  scope: Parameters<typeof normalizeScope>[0],
): { clause: string; params: string[] } {
  const n = normalizeScope(scope);
  const vc =
    "coalesce(json_extract(payload, '$.after.visibility_class')," +
    " json_extract(payload, '$.before.visibility_class'), 'private')";
  const clause =
    `(${vc} = 'tenant'` +
    ` OR (${vc} = 'workspace' AND workspace_id = ?)` +
    ` OR (${vc} = 'shared_collaboration' AND workspace_id = ?` +
    ` AND collaboration_id <> '' AND collaboration_id = ?)` +
    ` OR (${vc} NOT IN ('tenant', 'workspace', 'shared_collaboration')` +
    ` AND system_id = ? AND workspace_id = ? AND collaboration_id = ? AND scope_id = ?))`;
  return {
    clause,
    params: [
      n.workspace_id,
      n.workspace_id,
      n.collaboration_id,
      n.system_id,
      n.workspace_id,
      n.collaboration_id,
      n.scope_id,
    ],
  };
}

/**
 * F1 any-term (OR-of-terms) FTS5 MATCH builder. `toSafeFtsQuery` sanitizes user
 * text into space-joined literal terms, which FTS5 interprets as implicit AND
 * (a row must contain EVERY term). The manager decision standardizes multi-term
 * KNOWLEDGE/turn search on any-term (OR) semantics across all three adapters to
 * match the in-memory `scoreLexical` reference (rank > 0 on ≥1 term match). We
 * keep `toSafeFtsQuery`'s sanitization + empty-token guard, then re-join the
 * literal terms with the FTS5 `OR` operator. Returns '' when no usable tokens
 * remain (callers short-circuit before MATCH). Playbook search intentionally
 * still uses `toSafeFtsQuery` (implicit AND) to match the memory adapter's
 * `tokens.every(...)` playbook semantics.
 */
function toAnyTermFtsQuery(query: string): string {
  const safe = toSafeFtsQuery(query);
  if (safe.length === 0) return '';
  return safe.split(' ').join(' OR ');
}

/**
 * SQL fragment + params implementing `matchesKnowledgeSearchOptions` (P4) so the
 * trust/state/class/tag predicates run in the WHERE clause — before LIMIT —
 * rather than as a post-filter that could starve high-trust matches beyond the
 * first LIMIT lexical hits. Semantics are identical to the shared JS helper:
 * provisional/disputed excluded unless opted in, minimum trust score,
 * state/class membership, and tag containment (json_each EXISTS). `column`
 * optionally qualifies the column names.
 */
function knowledgeSearchOptionsWhere(
  options: Required<SearchOptions>,
  prefix = 'knowledge_memory',
): { clause: string; params: unknown[] } {
  const q = `${prefix}.`;
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (!options.includeProvisional) {
    clauses.push(`${q}knowledge_state <> 'provisional'`);
  }
  if (!options.includeDisputed) {
    clauses.push(`${q}knowledge_state <> 'disputed'`);
  }
  if (options.minimumTrustScore > 0) {
    clauses.push(`${q}trust_score >= ?`);
    params.push(options.minimumTrustScore);
  }
  if (options.knowledgeStates.length > 0) {
    clauses.push(`${q}knowledge_state IN (${options.knowledgeStates.map(() => '?').join(', ')})`);
    params.push(...options.knowledgeStates);
  }
  if (options.knowledgeClasses.length > 0) {
    clauses.push(`${q}knowledge_class IN (${options.knowledgeClasses.map(() => '?').join(', ')})`);
    params.push(...options.knowledgeClasses);
  }
  if (options.tags.length > 0) {
    // Tag containment: at least one requested tag is present in the JSON tags
    // array. json_each iterates the array; EXISTS keeps the predicate in SQL.
    clauses.push(
      `EXISTS (SELECT 1 FROM json_each(${q}tags) WHERE json_each.value IN (${options.tags
        .map(() => '?')
        .join(', ')}))`,
    );
    params.push(...options.tags);
  }
  return {
    clause: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
    params,
  };
}

function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

function resolveEventQuery(query?: MemoryEventQuery): {
  sessionId: string;
  entityKind: MemoryEventEntityKind | null;
  entityId: string;
  startAt: number;
  endAt: number;
  limit: number;
  cursor: TemporalId | null;
} {
  return {
    sessionId: query?.sessionId ?? '',
    entityKind: query?.entityKind ?? null,
    entityId: query?.entityId ?? '',
    startAt: query?.startAt ?? Number.NEGATIVE_INFINITY,
    endAt: query?.endAt ?? Number.POSITIVE_INFINITY,
    limit: query?.limit ?? 100,
    cursor: query?.cursor != null ? normalizeTemporalId(query.cursor) : null,
  };
}

export function createSQLiteAdapter(
  dbPath: string | ':memory:',
  telemetry?: TelemetryOptions,
): StorageAdapter {
  const db = openSQLiteDatabase(dbPath);
  return createAdapterFromDatabase(db, telemetry);
}

export function createSQLiteAdapterWithEmbeddings(
  dbPath: string | ':memory:',
  telemetry?: TelemetryOptions,
): StorageAdapter & { embeddings: EmbeddingAdapter } {
  const db = openSQLiteDatabase(dbPath);
  const adapter = createAdapterFromDatabase(db, telemetry);
  const embeddings = createSQLiteEmbeddingAdapter(db, telemetry?.logger);
  return Object.assign(adapter, { embeddings });
}

function openSQLiteDatabase(dbPath: string | ':memory:'): Database.Database {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const BetterSqlite3 = loadBetterSqlite3();
  const db = new BetterSqlite3(dbPath);
  createSQLiteSchema(db);
  return db;
}

function createAdapterFromDatabase(
  db: Database.Database,
  telemetry?: TelemetryOptions,
): StorageAdapter {
  // Phase 2.1: run a row-mutation-plus-event primitive atomically. Always wrap
  // `fn` in a native better-sqlite3 transaction. better-sqlite3 nests
  // transactions with SAVEPOINTs — a nested `.transaction()` does NOT throw
  // "cannot start a transaction within a transaction"; it opens a savepoint and,
  // if `fn` throws, rolls back to it. This gives the correct semantics on BOTH
  // paths:
  //   - Uncaught throw: the savepoint rolls back AND the error propagates to the
  //     enclosing transaction, which also rolls back — so a composition
  //     (batch insert, promoteKnowledgeCandidate) stays all-or-nothing.
  //   - Caught inner throw: only the inner primitive's writes are undone (rolled
  //     back to its savepoint) while the outer composition continues — which the
  //     prior "reuse the ambient frame with no savepoint" form could not do (a
  //     caught inner throw left its partial writes stranded in the ambient txn).
  // Verified empirically against better-sqlite3's savepoint behavior.
  function atomic<T>(fn: () => T): T {
    return db.transaction(fn)();
  }

  function readTemporalWatermark(
    projectionName = 'temporal',
  ): TemporalProjectionWatermark | null {
    const row = db
      .prepare('SELECT * FROM projection_watermarks WHERE projection_name = ?')
      .get(projectionName) as TemporalProjectionWatermarkRow | undefined;
    return row ? rowToTemporalProjectionWatermark(row) : null;
  }

  function writeTemporalWatermark(
    input: NewTemporalProjectionWatermark,
  ): TemporalProjectionWatermark {
    const lastEventId = normalizeTemporalId(input.last_event_id);
    const updatedAt = input.updated_at ?? nowSeconds();
    db.prepare(
      `INSERT INTO projection_watermarks
        (projection_name, last_event_id, updated_at, cutover_at, metadata)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(projection_name) DO UPDATE SET
         last_event_id = excluded.last_event_id,
         updated_at = excluded.updated_at,
         cutover_at = excluded.cutover_at,
         metadata = excluded.metadata`,
    ).run(
      input.projection_name,
      lastEventId,
      updatedAt,
      input.cutover_at ?? null,
      serializeObject(input.metadata ?? null),
    );
    return readTemporalWatermark(input.projection_name)!;
  }

  function insertMemoryEventInternal(input: NewMemoryEventRecord): MemoryEventRecord {
    const normalized = normalizeScope(input);
    const createdAt = input.created_at ?? nowSeconds();
    const result = db
      .prepare(
        `INSERT INTO memory_event_log
          (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id, actor_id,
           actor_kind, actor_system_id, actor_display_name, actor_metadata,
           entity_kind, entity_id, event_type, payload, causation_id, correlation_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        normalized.tenant_id,
        normalized.system_id,
        normalized.workspace_id,
        normalized.collaboration_id,
        normalized.scope_id,
        input.session_id ?? null,
        input.actor_id ?? null,
        input.actor_kind ?? null,
        input.actor_system_id ?? null,
        input.actor_display_name ?? null,
        input.actor_metadata ? JSON.stringify(input.actor_metadata) : null,
        input.entity_kind,
        input.entity_id,
        input.event_type,
        JSON.stringify(input.payload ?? {}),
        input.causation_id ?? null,
        input.correlation_id ?? null,
        createdAt,
      );
    const eventId = normalizeTemporalId(result.lastInsertRowid as string | number | bigint);
    writeTemporalWatermark({
      projection_name: 'temporal',
      last_event_id: eventId,
      updated_at: createdAt,
      cutover_at: readTemporalWatermark('temporal')?.cutover_at ?? createdAt,
      metadata: readTemporalWatermark('temporal')?.metadata ?? null,
    });
    const row = db
      .prepare('SELECT * FROM memory_event_log WHERE event_id = ?')
      .get(eventId) as MemoryEventRow | undefined;
    return rowToMemoryEvent(row!);
  }

  function insertMemoryEventsBatchInternal(
    inputs: NewMemoryEventRecord[],
  ): MemoryEventRecord[] {
    if (inputs.length === 0) return [];
    const tx = db.transaction((batch: NewMemoryEventRecord[]) => {
      const normalizedBatch = batch.map((input) => ({
        normalized: normalizeScope(input),
        input,
        createdAt: input.created_at ?? nowSeconds(),
      }));
      const values = normalizedBatch.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const { normalized, input, createdAt } of normalizedBatch) {
        params.push(
          normalized.tenant_id,
          normalized.system_id,
          normalized.workspace_id,
          normalized.collaboration_id,
          normalized.scope_id,
          input.session_id ?? null,
          input.actor_id ?? null,
          input.actor_kind ?? null,
          input.actor_system_id ?? null,
          input.actor_display_name ?? null,
          input.actor_metadata ? JSON.stringify(input.actor_metadata) : null,
          input.entity_kind,
          input.entity_id,
          input.event_type,
          JSON.stringify(input.payload ?? {}),
          input.causation_id ?? null,
          input.correlation_id ?? null,
          createdAt,
        );
      }
      const result = db.prepare(
        `INSERT INTO memory_event_log
          (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id, actor_id,
           actor_kind, actor_system_id, actor_display_name, actor_metadata,
           entity_kind, entity_id, event_type, payload, causation_id, correlation_id, created_at)
         VALUES ${values}`,
      ).run(...params);
      const lastEventId = normalizeTemporalId(result.lastInsertRowid as string | number | bigint);
      const firstEventId = normalizeTemporalId(
        BigInt(lastEventId) - BigInt(normalizedBatch.length) + 1n,
      );
      const records = (
        db
          .prepare(
            `SELECT * FROM memory_event_log
             WHERE event_id BETWEEN ? AND ?
             ORDER BY event_id ASC`,
          )
          .all(firstEventId, lastEventId) as MemoryEventRow[]
      ).map(rowToMemoryEvent);
      if (lastEventId != null) {
        writeTemporalWatermark({
          projection_name: 'temporal',
          last_event_id: lastEventId,
          updated_at: normalizedBatch[normalizedBatch.length - 1]!.createdAt,
          cutover_at:
            readTemporalWatermark('temporal')?.cutover_at ??
            normalizedBatch[normalizedBatch.length - 1]!.createdAt,
          metadata: readTemporalWatermark('temporal')?.metadata ?? null,
        });
      }
      return records;
    });
    return tx(inputs);
  }

  function listScopedMemoryEvents(
    scope: Parameters<StorageAdapter['listMemoryEvents']>[0],
    query?: MemoryEventQuery,
  ): TimelineResult {
    const resolved = resolveEventQuery(query);
    const clauses = [SCOPE_WHERE, 'created_at >= ?', 'created_at <= ?'];
    const params: unknown[] = [...scopeValues(scope), resolved.startAt, resolved.endAt];
    if (resolved.cursor != null && compareTemporalIds(resolved.cursor, '0') > 0) {
      clauses.push('event_id > ?');
      params.push(resolved.cursor);
    }
    if (resolved.sessionId) {
      clauses.push('session_id = ?');
      params.push(resolved.sessionId);
    }
    if (resolved.entityKind) {
      clauses.push('entity_kind = ?');
      params.push(resolved.entityKind);
    }
    if (resolved.entityId) {
      clauses.push('entity_id = ?');
      params.push(resolved.entityId);
    }
    const rows = db
      .prepare(
        // Ordering contract (Phase 2.3): event_id ASC alone. event_id is the
        // append-only AUTOINCREMENT id assigned inside the mutation's
        // transaction, so it is the true causal write order. created_at is
        // display metadata only and may be caller-supplied/backdated, so it is
        // never an ORDER BY key — ordering by it while the cursor is
        // `event_id > ?` risks skips/repeats when timestamps are backdated.
        `SELECT * FROM memory_event_log
         WHERE ${clauses.join(' AND ')}
         ORDER BY event_id ASC
         LIMIT ?`,
      )
      .all(...params, resolved.limit + 1) as MemoryEventRow[];
    const pageRows = rows.slice(0, resolved.limit).map(rowToMemoryEvent);
    return {
      events: pageRows,
      nextCursor:
        rows.length > resolved.limit ? pageRows[pageRows.length - 1]?.event_id ?? null : null,
    };
  }

  function listScopedMemoryEventsCrossScope(
    scope: Parameters<StorageAdapter['listMemoryEvents']>[0],
    level: ScopeLevel,
    query?: MemoryEventQuery,
  ): TimelineResult {
    const resolved = resolveEventQuery(query);
    // F4: cross-scope event reads must gate on the event's DERIVED visibility
    // class (from payload.after/before), or a private fact's knowledge.created
    // event leaks its full fact text (payload.after) to another scope.
    const visibility = eventVisibilityWhereForScope(scope);
    const clauses = [
      scopeWhereForLevel(scope, level),
      'created_at >= ?',
      'created_at <= ?',
      visibility.clause,
    ];
    const params: unknown[] = [
      ...scopeParamsForLevel(scope, level),
      resolved.startAt,
      resolved.endAt,
      ...visibility.params,
    ];
    if (resolved.cursor != null && compareTemporalIds(resolved.cursor, '0') > 0) {
      clauses.push('event_id > ?');
      params.push(resolved.cursor);
    }
    if (resolved.sessionId) {
      clauses.push('session_id = ?');
      params.push(resolved.sessionId);
    }
    if (resolved.entityKind) {
      clauses.push('entity_kind = ?');
      params.push(resolved.entityKind);
    }
    if (resolved.entityId) {
      clauses.push('entity_id = ?');
      params.push(resolved.entityId);
    }
    const rows = db
      .prepare(
        // Ordering contract (Phase 2.3): event_id ASC alone — see
        // listScopedMemoryEvents for rationale.
        `SELECT * FROM memory_event_log
         WHERE ${clauses.join(' AND ')}
         ORDER BY event_id ASC
         LIMIT ?`,
      )
      .all(...params, resolved.limit + 1) as MemoryEventRow[];
    const pageRows = rows.slice(0, resolved.limit).map(rowToMemoryEvent);
    return {
      events: pageRows,
      nextCursor:
        rows.length > resolved.limit ? pageRows[pageRows.length - 1]?.event_id ?? null : null,
    };
  }

  function readSessionStateProjection(
    scope: Parameters<StorageAdapter['getSessionState']>[0],
    sessionId: string,
  ): SessionStateProjection | null {
    const row = db
      .prepare(
        `SELECT * FROM session_state_current
         WHERE ${SCOPE_WHERE} AND session_id = ?`,
      )
      .get(...scopeValues(scope), sessionId) as SessionStateProjectionRow | undefined;
    return row ? rowToSessionStateProjection(row) : null;
  }

  function writeSessionStateProjection(
    input: NewSessionStateProjection,
  ): SessionStateProjection {
    const normalized = normalizeScope(input);
    db.prepare(
      `INSERT INTO session_state_current
        (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
         current_objective, blockers, assumptions, pending_decisions, active_tools, recent_outputs,
         updated_at, source_event_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id) DO UPDATE SET
         current_objective = excluded.current_objective,
         blockers = excluded.blockers,
         assumptions = excluded.assumptions,
         pending_decisions = excluded.pending_decisions,
         active_tools = excluded.active_tools,
         recent_outputs = excluded.recent_outputs,
         updated_at = excluded.updated_at,
         source_event_id = excluded.source_event_id`,
    ).run(
      normalized.tenant_id,
      normalized.system_id,
      normalized.workspace_id,
      normalized.collaboration_id,
      normalized.scope_id,
      input.session_id,
      input.currentObjective,
      serializeStringArray(input.blockers),
      serializeStringArray(input.assumptions),
      serializeStringArray(input.pendingDecisions),
      serializeStringArray(input.activeTools),
      serializeStringArray(input.recentOutputs),
      input.updatedAt,
      input.source_event_id != null ? normalizeTemporalId(input.source_event_id) : null,
    );
    return readSessionStateProjection(normalized, input.session_id)!;
  }

  function serializeActorMetadata(actor: ActorRef): [string, string, string | null, string | null, string | null] {
    return [
      actor.actor_kind,
      actor.actor_id,
      actor.system_id ?? null,
      actor.display_name ?? null,
      actor.metadata ? JSON.stringify(actor.metadata) : null,
    ];
  }

  function parseActorRef(
    row: Record<string, unknown>,
    prefix: '' | 'from_' | 'to_' = '',
  ): ActorRef {
    const value = (field: string) => row[`${prefix}${field}`];
    let metadata: Record<string, unknown> | null = null;
    if (value('actor_metadata') != null) {
      try {
        const parsed = JSON.parse(String(value('actor_metadata')));
        metadata = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        metadata = null;
      }
    }
    return {
      actor_kind: String(value('actor_kind')) as ActorRef['actor_kind'],
      actor_id: String(value('actor_id')),
      system_id: value('actor_system_id') != null ? String(value('actor_system_id')) : null,
      display_name:
        value('actor_display_name') != null ? String(value('actor_display_name')) : null,
      metadata,
    };
  }

  function mapWorkClaim(row: Record<string, unknown>): WorkClaim {
    return {
      id: Number(row.id),
      tenant_id: String(row.tenant_id),
      system_id: String(row.system_id),
      workspace_id: String(row.workspace_id ?? ''),
      collaboration_id: String(row.collaboration_id ?? ''),
      scope_id: String(row.scope_id),
      work_item_id: Number(row.work_item_id),
      actor: parseActorRef(row),
      session_id: row.session_id != null ? String(row.session_id) : null,
      claim_token: String(row.claim_token),
      status: String(row.status) as WorkClaim['status'],
      claimed_at: Number(row.claimed_at),
      expires_at: Number(row.expires_at),
      released_at: row.released_at != null ? Number(row.released_at) : null,
      release_reason: row.release_reason != null ? String(row.release_reason) : null,
      source_event_id: row.source_event_id != null ? String(row.source_event_id) : null,
      visibility_class: (row.visibility_class as WorkClaim['visibility_class']) ?? 'private',
      version: Number(row.version ?? 1),
    };
  }

  // Compute the EFFECTIVE view of a claim at `now` WITHOUT mutating stored
  // state (Phase 2.5). A read that observes an active-but-lapsed claim
  // (`status = 'active'` but `expires_at <= now`) returns a copy whose status is
  // `expired`; the underlying row is left untouched. Durable expiry writes
  // happen only in claim/renew/release and in `expireStaleClaims` (the reaper).
  // This removes the write-on-read that let two concurrent readers each emit a
  // `work_claim.expired` event for the same lapse (audit ~2337-2369).
  function effectiveClaim(claim: WorkClaim, now: number): WorkClaim {
    if (claim.status !== 'active' || claim.expires_at > now) return claim;
    return {
      ...claim,
      status: 'expired',
      released_at: claim.released_at ?? now,
      release_reason: claim.release_reason ?? 'expired',
    };
  }

  // Move a displaced (dead) claim row out of work_claims_current and into
  // work_claims_history, preserving its original id and all columns. This frees
  // the single UNIQUE(work_item_id) slot in work_claims_current for a fresh
  // claim while keeping the historical claim retrievable by id and via claim
  // listings (0.1). Must be called inside the claim transaction.
  function archiveWorkClaimToHistory(claimId: number): void {
    db.prepare(
      `INSERT INTO work_claims_history
        (id, tenant_id, system_id, workspace_id, collaboration_id, scope_id, work_item_id,
         session_id, actor_kind, actor_id, actor_system_id, actor_display_name, actor_metadata,
         claim_token, status, claimed_at, expires_at, released_at, release_reason,
         source_event_id, visibility_class, version)
       SELECT
         id, tenant_id, system_id, workspace_id, collaboration_id, scope_id, work_item_id,
         session_id, actor_kind, actor_id, actor_system_id, actor_display_name, actor_metadata,
         claim_token, status, claimed_at, expires_at, released_at, release_reason,
         source_event_id, visibility_class, version
       FROM work_claims_current
       WHERE id = ?`,
    ).run(claimId);
    db.prepare('DELETE FROM work_claims_current WHERE id = ?').run(claimId);
  }

  function mapHandoff(row: Record<string, unknown>): HandoffRecord {
    return {
      id: Number(row.id),
      tenant_id: String(row.tenant_id),
      system_id: String(row.system_id),
      workspace_id: String(row.workspace_id ?? ''),
      collaboration_id: String(row.collaboration_id ?? ''),
      scope_id: String(row.scope_id),
      work_item_id: Number(row.work_item_id),
      from_actor: parseActorRef(row, 'from_'),
      to_actor: parseActorRef(row, 'to_'),
      session_id: row.session_id != null ? String(row.session_id) : null,
      summary: String(row.summary),
      context_bundle_ref: row.context_bundle_ref != null ? String(row.context_bundle_ref) : null,
      status: String(row.status) as HandoffRecord['status'],
      created_at: Number(row.created_at),
      accepted_at: row.accepted_at != null ? Number(row.accepted_at) : null,
      rejected_at: row.rejected_at != null ? Number(row.rejected_at) : null,
      canceled_at: row.canceled_at != null ? Number(row.canceled_at) : null,
      expires_at: row.expires_at != null ? Number(row.expires_at) : null,
      decision_reason: row.decision_reason != null ? String(row.decision_reason) : null,
      source_event_id: row.source_event_id != null ? String(row.source_event_id) : null,
      visibility_class: (row.visibility_class as HandoffRecord['visibility_class']) ?? 'private',
      version: Number(row.version ?? 1),
    };
  }

  // Compute the EFFECTIVE view of a handoff at `now` WITHOUT mutating stored
  // state (Phase 2.5, D5 — handoff analogue of effectiveClaim). A read that
  // observes a pending-but-expired handoff returns a copy whose status is
  // `expired`; the underlying row is left untouched. Durable expiry writes
  // happen only in accept/reject/cancel and `expireStaleHandoffs` (the reaper).
  function effectiveHandoff(handoff: HandoffRecord, now: number): HandoffRecord {
    if (handoff.status !== 'pending' || handoff.expires_at == null || handoff.expires_at > now) {
      return handoff;
    }
    return {
      ...handoff,
      status: 'expired',
      decision_reason: handoff.decision_reason ?? 'expired',
    };
  }

  function mapSourceDocumentRow(row: Record<string, unknown>): SourceDocument {
    return {
      id: Number(row.id),
      tenant_id: String(row.tenant_id ?? ''),
      system_id: String(row.system_id ?? ''),
      workspace_id: String(row.workspace_id ?? ''),
      collaboration_id: String(row.collaboration_id ?? ''),
      scope_id: String(row.scope_id ?? ''),
      title: String(row.title),
      content_hash: String(row.content_hash),
      mime_type: String(row.mime_type ?? 'text/plain'),
      url: row.url != null ? String(row.url) : null,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : {},
      status: String(row.status ?? 'pending') as SourceDocumentStatus,
      fact_count: Number(row.fact_count ?? 0),
      token_estimate: Number(row.token_estimate ?? 0),
      created_at: Number(row.created_at),
      processed_at: row.processed_at != null ? Number(row.processed_at) : null,
    };
  }

  function getTurnById(id: number): Turn | null {
    const row = db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as Turn | undefined;
    return row ? rowToTurn(row) : null;
  }

  function getWorkingMemoryById(id: number): WorkingMemory | null {
    const row = db
      .prepare('SELECT * FROM working_memory WHERE id = ?')
      .get(id) as WorkingMemoryRow | undefined;
    return row ? rowToWorkingMemory(row) : null;
  }

  function getExistingIds(
    table: 'working_memory' | 'knowledge_memory' | 'work_items' | 'playbooks',
    ids: number[],
  ): number[] {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) {
      return [];
    }
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT id FROM ${table} WHERE id IN (${placeholders})`)
      .all(...uniqueIds) as Array<{ id: number }>;
    const existing = new Set(rows.map((row) => Number(row.id)));
    return uniqueIds.filter((id) => existing.has(id));
  }

  function getKnowledgeMemoryById(id: number): KnowledgeMemory | null {
    const row = db
      .prepare('SELECT * FROM knowledge_memory WHERE id = ?')
      .get(id) as KnowledgeMemoryRow | undefined;
    return row ? rowToKnowledgeMemory(row) : null;
  }

  function getKnowledgeCandidateById(id: number): KnowledgeCandidate | null {
    const row = db
      .prepare('SELECT * FROM knowledge_candidate WHERE id = ?')
      .get(id) as KnowledgeCandidateRow | undefined;
    return row ? rowToKnowledgeCandidate(row) : null;
  }

  function getContextMonitor(scope: Parameters<StorageAdapter['getContextMonitor']>[0]): ContextMonitor | null {
    const row = db
      .prepare(`SELECT * FROM context_monitor WHERE ${SCOPE_WHERE}`)
      .get(...scopeValues(scope)) as ContextMonitor | undefined;
    return row ? rowToContextMonitor(row) : null;
  }

  function getCompactionLogById(id: number): CompactionLog | null {
    const row = db
      .prepare('SELECT * FROM compaction_log WHERE id = ?')
      .get(id) as CompactionLogRow | undefined;
    return row ? rowToCompactionLog(row) : null;
  }

  function getRecentKnowledgeMemoryAudits(
    scope: Parameters<StorageAdapter['getRecentKnowledgeMemoryAudits']>[0],
    limit = 10,
  ): KnowledgeMemoryAudit[] {
    const rows = db
      .prepare(
        `SELECT * FROM knowledge_memory_audit
         WHERE ${SCOPE_WHERE}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(...scopeValues(scope), limit) as KnowledgeMemoryAuditRow[];
    return rows.map(rowToKnowledgeMemoryAudit);
  }

  function getKnowledgeMemoryAuditsForKnowledge(
    scope: Parameters<StorageAdapter['getKnowledgeMemoryAuditsForKnowledge']>[0],
    knowledgeId: number,
    limit = 10,
  ): KnowledgeMemoryAudit[] {
    const rows = db
      .prepare(
        `SELECT * FROM knowledge_memory_audit
         WHERE ${SCOPE_WHERE}
           AND (created_knowledge_id = ? OR related_knowledge_id = ?)
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(...scopeValues(scope), knowledgeId, knowledgeId, limit) as KnowledgeMemoryAuditRow[];
    return rows.map(rowToKnowledgeMemoryAudit);
  }

  function insertValidatedTurn(input: NewTurn): Turn {
    const scope = validateNewTurn(input);
    const tokenEstimate = input.token_estimate ?? estimateTokens(input.content);
    const createdAt = input.created_at ?? nowSeconds();
    return atomic(() => {
      const result = db
        .prepare(
          `INSERT INTO turns
            (session_id, tenant_id, system_id, workspace_id, collaboration_id, scope_id, actor, role, content, priority, token_estimate, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.session_id,
          scope.tenant_id,
          scope.system_id,
          scope.workspace_id,
          scope.collaboration_id,
          scope.scope_id,
          input.actor,
          input.role,
          input.content,
          input.priority ?? (input.role === 'system' ? 1.5 : 1),
          tokenEstimate,
          createdAt,
        );
      const turn = getTurnById(Number(result.lastInsertRowid))!;
      insertMemoryEventInternal({
        ...scope,
        session_id: turn.session_id,
        actor_id: turn.actor,
        entity_kind: 'turn',
        entity_id: String(turn.id),
        event_type: 'turn.created',
        payload: {
          after: cloneValue(turn),
        },
        created_at: turn.created_at,
      });
      return turn;
    });
  }

  function insertValidatedKnowledgeMemory(input: NewKnowledgeMemory): KnowledgeMemory {
    const scope = validateNewKnowledgeMemory(input);
    // P5/F5: honor a caller-supplied created_at (imports, time-travel, replay);
    // stamp now only when omitted. last_accessed_at follows created_at on insert.
    const createdAt = input.created_at ?? nowSeconds();
    return atomic(() => {
    const result = db
      .prepare(
        `INSERT INTO knowledge_memory
          (tenant_id, system_id, workspace_id, collaboration_id, scope_id, fact, fact_type, knowledge_state,
           knowledge_class, fact_subject, fact_attribute, fact_value, normalized_fact, slot_key,
           is_negated, source, confidence, confidence_score, grounding_strength, evidence_count,
           trust_score, verification_status, verification_notes, last_verified_at,
           next_reverification_at, last_confirmed_at, confirmation_count,
           source_system_id, source_scope_id, source_collaboration_id, source_working_memory_id,
           source_turn_ids, successful_use_count, failed_use_count, disputed_at, dispute_reason,
           contradiction_score, superseded_at, retired_at, valid_from, valid_until, rationale, tags,
           visibility_class, created_at, last_accessed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        scope.tenant_id,
        scope.system_id,
        scope.workspace_id,
        scope.collaboration_id,
        scope.scope_id,
        input.fact,
        input.fact_type,
        input.knowledge_state ?? 'trusted',
        input.knowledge_class ?? 'project_fact',
        input.fact_subject ?? null,
        input.fact_attribute ?? null,
        input.fact_value ?? null,
        input.normalized_fact ?? null,
        input.slot_key ?? null,
        input.is_negated ? 1 : 0,
        input.source,
        input.confidence,
        input.confidence_score ?? 0.5,
        input.grounding_strength ?? 'moderate',
        input.evidence_count ?? Math.max(1, (input.source_turn_ids ?? []).length),
        input.trust_score ?? (input.confidence_score ?? 0.5),
        input.verification_status ?? 'unverified',
        input.verification_notes ?? null,
        input.last_verified_at ?? null,
        input.next_reverification_at ?? null,
        input.last_confirmed_at ?? null,
        input.confirmation_count ?? 0,
        input.source_system_id ?? scope.system_id,
        input.source_scope_id ?? scope.scope_id,
        input.source_collaboration_id ?? scope.collaboration_id,
        input.source_working_memory_id ?? null,
        serializeNumberArray(input.source_turn_ids ?? []),
        input.successful_use_count ?? 0,
        input.failed_use_count ?? 0,
        input.disputed_at ?? null,
        input.dispute_reason ?? null,
        input.contradiction_score ?? 0,
        input.superseded_at ?? null,
        input.retired_at ?? null,
        input.valid_from ?? null,
        input.valid_until ?? null,
        input.rationale ?? null,
        JSON.stringify(input.tags ?? []),
        input.visibility_class ?? 'private',
        createdAt,
        createdAt,
      );
    const knowledge = getKnowledgeMemoryById(Number(result.lastInsertRowid))!;
    insertMemoryEventInternal({
      ...scope,
      entity_kind: 'knowledge_memory',
      entity_id: String(knowledge.id),
      event_type: 'knowledge.created',
      payload: {
        after: cloneValue(knowledge),
      },
      created_at: knowledge.created_at,
    });
    return knowledge;
    });
  }

  function bootstrapTemporalCutover(): void {
    const existing = readTemporalWatermark('temporal');
    if (existing?.cutover_at != null) {
      return;
    }

    const cutoverAt = nowSeconds();
    const correlationId = 'temporal-cutover-v1';
    db.transaction(() => {
      writeTemporalWatermark({
        projection_name: 'temporal',
        last_event_id: existing?.last_event_id ?? 0,
        updated_at: cutoverAt,
        cutover_at: cutoverAt,
        metadata: {
          correlation_id: correlationId,
        },
      });

      const turnRows = db.prepare('SELECT * FROM turns ORDER BY created_at ASC, id ASC').all() as Turn[];
      for (const row of turnRows.map(rowToTurn)) {
        insertMemoryEventInternal({
          ...normalizeScope(row),
          session_id: row.session_id,
          actor_id: row.actor,
          entity_kind: 'turn',
          entity_id: String(row.id),
          event_type: 'turn.seeded',
          payload: { after: cloneValue(row) },
          correlation_id: correlationId,
          created_at: cutoverAt,
        });
      }

      const workingRows = db
        .prepare('SELECT * FROM working_memory ORDER BY created_at ASC, id ASC')
        .all() as WorkingMemoryRow[];
      for (const row of workingRows.map(rowToWorkingMemory)) {
        insertMemoryEventInternal({
          ...normalizeScope(row),
          session_id: row.session_id,
          entity_kind: 'working_memory',
          entity_id: String(row.id),
          event_type: 'working_memory.seeded',
          payload: { after: cloneValue(row) },
          correlation_id: correlationId,
          created_at: cutoverAt,
        });
      }

      const knowledgeRows = db
        .prepare('SELECT * FROM knowledge_memory ORDER BY created_at ASC, id ASC')
        .all() as KnowledgeMemoryRow[];
      for (const row of knowledgeRows.map(rowToKnowledgeMemory)) {
        insertMemoryEventInternal({
          ...normalizeScope(row),
          entity_kind: 'knowledge_memory',
          entity_id: String(row.id),
          event_type: 'knowledge.seeded',
          payload: { after: cloneValue(row) },
          correlation_id: correlationId,
          created_at: cutoverAt,
        });
      }

      const workItemRows = db
        .prepare('SELECT * FROM work_items ORDER BY created_at ASC, id ASC')
        .all() as WorkItem[];
      for (const row of workItemRows.map(rowToWorkItem)) {
        insertMemoryEventInternal({
          ...normalizeScope(row),
          session_id: row.session_id,
          entity_kind: 'work_item',
          entity_id: String(row.id),
          event_type: 'work_item.seeded',
          payload: { after: cloneValue(row) },
          correlation_id: correlationId,
          created_at: cutoverAt,
        });
      }

      const associationRows = db
        .prepare('SELECT * FROM associations ORDER BY created_at ASC, id ASC')
        .all() as Array<Record<string, unknown>>;
      for (const row of associationRows.map((item) =>
        rowToAssociation({
          id: Number(item.id),
          tenant_id: String(item.tenant_id),
          system_id: String(item.system_id),
          workspace_id: String(item.workspace_id ?? ''),
          collaboration_id: String(item.collaboration_id ?? item.workspace_id ?? ''),
          scope_id: String(item.scope_id),
          visibility_class: (item.visibility_class as Association['visibility_class']) ?? 'private',
          source_kind: item.source_kind as AssociationTargetKind,
          source_id: Number(item.source_id),
          target_kind: item.target_kind as AssociationTargetKind,
          target_id: Number(item.target_id),
          association_type: item.association_type as Association['association_type'],
          confidence: Number(item.confidence ?? 0),
          auto_generated: Number(item.auto_generated ?? 0) === 1,
          created_at: Number(item.created_at),
        } as Association),
      )) {
        insertMemoryEventInternal({
          ...normalizeScope(row),
          entity_kind: 'association',
          entity_id: String(row.id),
          event_type: 'association.seeded',
          payload: { after: cloneValue(row) },
          correlation_id: correlationId,
          created_at: cutoverAt,
        });
      }

      const playbookRows = db.prepare('SELECT * FROM playbooks ORDER BY created_at ASC, id ASC').all() as PlaybookRow[];
      for (const row of playbookRows.map(rowToPlaybook)) {
        insertMemoryEventInternal({
          ...normalizeScope(row),
          session_id: row.source_session_id,
          entity_kind: 'playbook',
          entity_id: String(row.id),
          event_type: 'playbook.seeded',
          payload: { after: cloneValue(row) },
          correlation_id: correlationId,
          created_at: cutoverAt,
        });
      }
    })();
  }

  bootstrapTemporalCutover();

  return {
    insertTurn(input: NewTurn): Turn {
      return insertValidatedTurn(input);
    },

    insertTurns(inputs): Turn[] {
      return db.transaction(() => inputs.map((input) => insertValidatedTurn(input)))();
    },

    getTurnById,

    getActiveTurns(scope, sessionId): Turn[] {
      const session = sessionWhere(sessionId);
      const rows = db
        .prepare(
          `SELECT * FROM turns
           WHERE ${SCOPE_WHERE} AND archived_at IS NULL${session.clause}
           ORDER BY id ASC`,
        )
        .all(...scopeValues(scope), ...session.params) as Turn[];
      return rows.map(rowToTurn);
    },

    getActiveTurnsPaginated(scope, options): PaginatedResult<Turn> {
      const resolved = resolvePaginationOptions(options);
      const cursorClause = resolved.cursor > 0 ? ' AND id > ?' : '';
      const offsetClause = resolved.cursor > 0 ? '' : ' OFFSET ?';
      const rows = db
        .prepare(
          `SELECT * FROM turns
           WHERE ${SCOPE_WHERE} AND archived_at IS NULL${cursorClause}
           ORDER BY id ASC
           LIMIT ?${offsetClause}`,
        )
        .all(
          ...scopeValues(scope),
          ...(resolved.cursor > 0 ? [resolved.cursor] : []),
          resolved.limit + 1,
          ...(resolved.cursor > 0 ? [] : [resolved.offset]),
        ) as Turn[];
      const pageRows = rows.slice(0, resolved.limit).map(rowToTurn);
      return {
        items: pageRows,
        hasMore: rows.length > resolved.limit,
        nextCursor: rows.length > resolved.limit ? pageRows[pageRows.length - 1]?.id ?? null : null,
      };
    },

    getTurnsByTimeRange(scope, range): Turn[] {
      const time = timeRangeWhere(range, 'created_at');
      const rows = db
        .prepare(
          `SELECT * FROM turns
           WHERE ${SCOPE_WHERE}${time.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeValues(scope), ...time.params) as Turn[];
      return rows.map(rowToTurn);
    },

    searchTurns(scope, query, options): SearchResult<Turn>[] {
      const startedAt = Date.now();
      const resolved = resolveSearchOptions(options);
      // P1: sanitize user text into literal FTS5 terms BEFORE the MATCH. Passing
      // the raw query risked a stray operator char (a bare quote, '*', a column
      // filter) throwing SQLITE_ERROR; sanitizing first makes the MATCH total and
      // aligns the exact-term result set with the other adapters. Operator syntax
      // is intentionally not honored here (opt-in only). F1: any-term (OR) so a
      // multi-term query returns rows matching ANY term (matches memory's
      // scoreLexical), not only rows containing every term (implicit AND).
      const safeQuery = toAnyTermFtsQuery(query);
      if (safeQuery.length === 0) {
        emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
          entity: 'turns',
          query,
          resultCount: 0,
        });
        return [];
      }
      try {
        const rows = db.prepare(
          `SELECT turns.*, bm25(turns_fts) AS raw_rank
           FROM turns_fts
           CROSS JOIN turns ON turns_fts.rowid = turns.id
           WHERE turns_fts MATCH ?
             AND ${searchScopeWhere('turns', scope)}
             AND (? = 0 OR turns.archived_at IS NULL)
           ORDER BY bm25(turns_fts), turns.id ASC
           LIMIT ?`,
        ).all(
          safeQuery,
          ...scopeValues(scope),
          resolved.activeOnly ? 1 : 0,
          resolved.limit,
        ) as RankedTurnRow[];
        const results = rows.map((row) => ({
          item: rowToTurn(row),
          rank: normalizeBm25Rank(row.raw_rank),
        }));
        emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
          entity: 'turns',
          query,
          resultCount: results.length,
        });
        return results;
      } catch {
        emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
          entity: 'turns',
          query,
          resultCount: 0,
          invalidQuery: true,
        });
        return [];
      }
    },

    archiveTurn(id: number, archivedAt: number, compactionLogId: number): void {
      assertArchiveInput(id, archivedAt, compactionLogId);
      atomic(() => {
      const before = getTurnById(id);
      db.prepare(
        `UPDATE turns
         SET archived_at = ?, compaction_log_id = ?
         WHERE id = ? AND archived_at IS NULL`,
      ).run(archivedAt, compactionLogId, id);
      const after = getTurnById(id);
      if (before && after && before.archived_at !== after.archived_at) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.session_id,
          actor_id: after.actor,
          entity_kind: 'turn',
          entity_id: String(after.id),
          event_type: 'turn.archived',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            patch: {
              archived_at: archivedAt,
              compaction_log_id: compactionLogId,
            },
          },
          created_at: archivedAt,
        });
      }
      });
    },

    getArchivedTurnRange(sessionId: string, startId: number, endId: number, scope): Turn[] {
      const query = `SELECT * FROM turns
           WHERE session_id = ? AND id >= ? AND id <= ? AND archived_at IS NOT NULL
             AND ${SCOPE_WHERE}
           ORDER BY id ASC`;
      const rows = db
        .prepare(query)
        .all(sessionId, startId, endId, ...scopeValues(scope)) as Turn[];
      return rows.map(rowToTurn);
    },

    insertWorkingMemory(input: NewWorkingMemory): WorkingMemory {
      const scope = validateNewWorkingMemory(input);
      const createdAt = nowSeconds();
      const expiresAt = input.expires_at ?? createdAt + 86400;
      return atomic(() => {
      const result = db
        .prepare(
          `INSERT INTO working_memory
            (session_id, tenant_id, system_id, workspace_id, collaboration_id, scope_id, summary, key_entities, topic_tags,
             turn_id_start, turn_id_end, turn_count, compaction_trigger, created_at, expires_at, episode_recap)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.session_id,
          scope.tenant_id,
          scope.system_id,
          scope.workspace_id,
          scope.collaboration_id,
          scope.scope_id,
          input.summary,
          serializeStringArray(input.key_entities),
          serializeStringArray(input.topic_tags),
          input.turn_id_start,
          input.turn_id_end,
          input.turn_count,
          input.compaction_trigger,
          createdAt,
          expiresAt,
          input.episode_recap ? JSON.stringify(input.episode_recap) : null,
        );
      const workingMemory = getWorkingMemoryById(Number(result.lastInsertRowid))!;
      insertMemoryEventInternal({
        ...scope,
        session_id: workingMemory.session_id,
        entity_kind: 'working_memory',
        entity_id: String(workingMemory.id),
        event_type: 'working_memory.created',
        payload: {
          after: cloneValue(workingMemory),
        },
        created_at: workingMemory.created_at,
      });
      return workingMemory;
      });
    },

    getWorkingMemoryById,

    getExistingWorkingMemoryIds(ids: number[]): number[] {
      return getExistingIds('working_memory', ids);
    },

    getWorkingMemoryBySession(sessionId: string, scope): WorkingMemory[] {
      const query = `SELECT * FROM working_memory
           WHERE session_id = ? AND ${SCOPE_WHERE}
           ORDER BY created_at ASC, id ASC`;
      const rows = db
        .prepare(query)
        .all(sessionId, ...scopeValues(scope)) as WorkingMemoryRow[];
      return rows.map(rowToWorkingMemory);
    },

    getActiveWorkingMemory(scope, sessionId): WorkingMemory[] {
      const now = nowSeconds();
      const session = sessionWhere(sessionId);
      const rows = db
        .prepare(
          `SELECT * FROM working_memory
           WHERE ${SCOPE_WHERE}
             AND (expires_at IS NULL OR expires_at > ?)${session.clause}
           ORDER BY id DESC`,
        )
        .all(...scopeValues(scope), now, ...session.params) as WorkingMemoryRow[];
      return rows.map(rowToWorkingMemory);
    },

    getLatestWorkingMemory(scope, sessionId): WorkingMemory | null {
      const now = nowSeconds();
      const session = sessionWhere(sessionId);
      const row = db
        .prepare(
          `SELECT * FROM working_memory
           WHERE ${SCOPE_WHERE}
             AND (expires_at IS NULL OR expires_at > ?)${session.clause}
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(...scopeValues(scope), now, ...session.params) as WorkingMemoryRow | undefined;
      return row ? rowToWorkingMemory(row) : null;
    },

    getWorkingMemoryByTimeRange(scope, range): WorkingMemory[] {
      const time = timeRangeWhere(range, 'created_at');
      const rows = db
        .prepare(
          `SELECT * FROM working_memory
           WHERE ${SCOPE_WHERE}${time.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeValues(scope), ...time.params) as WorkingMemoryRow[];
      return rows.map(rowToWorkingMemory);
    },

    expireWorkingMemory(id: number): void {
      atomic(() => {
      const before = getWorkingMemoryById(id);
      const expiredAt = nowSeconds();
      db.prepare('UPDATE working_memory SET expires_at = ? WHERE id = ?').run(expiredAt, id);
      const after = getWorkingMemoryById(id);
      if (before && after) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.session_id,
          entity_kind: 'working_memory',
          entity_id: String(after.id),
          event_type: 'working_memory.expired',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            patch: {
              expires_at: expiredAt,
            },
          },
          created_at: expiredAt,
        });
      }
      });
    },

    markWorkingMemoryPromoted(id: number, knowledgeMemoryId: number): void {
      atomic(() => {
      const before = getWorkingMemoryById(id);
      db.prepare(
        'UPDATE working_memory SET promoted_to_knowledge_id = ? WHERE id = ?',
      ).run(knowledgeMemoryId, id);
      const after = getWorkingMemoryById(id);
      if (before && after) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.session_id,
          entity_kind: 'working_memory',
          entity_id: String(after.id),
          event_type: 'working_memory.promoted',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            refs: {
              knowledge_memory_id: knowledgeMemoryId,
            },
          },
          created_at: nowSeconds(),
        });
      }
      });
    },

    insertKnowledgeMemory(input: NewKnowledgeMemory): KnowledgeMemory {
      return insertValidatedKnowledgeMemory(input);
    },

    insertKnowledgeMemories(inputs): KnowledgeMemory[] {
      return db.transaction(() => inputs.map((input) => insertValidatedKnowledgeMemory(input)))();
    },

    insertKnowledgeCandidate(input): KnowledgeCandidate {
      const scope = validateNewKnowledgeCandidate(input);
      const createdAt = input.created_at ?? nowSeconds();
      return atomic(() => {
      const result = db
        .prepare(
          `INSERT INTO knowledge_candidate
            (tenant_id, system_id, workspace_id, collaboration_id, scope_id, working_memory_id, fact, fact_type,
             knowledge_class, normalized_fact, slot_key, confidence, source_summary, source_turns,
             grounding_strength, evidence_count, trust_score, state, promoted_knowledge_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope.tenant_id,
          scope.system_id,
          scope.workspace_id,
          scope.collaboration_id,
          scope.scope_id,
          input.working_memory_id,
          input.fact,
          input.fact_type,
          input.knowledge_class,
          input.normalized_fact,
          input.slot_key ?? null,
          input.confidence,
          input.source_summary ? 1 : 0,
          input.source_turns === false ? 0 : 1,
          input.grounding_strength ?? 'weak',
          input.evidence_count ?? 0,
          input.trust_score ?? 0,
          input.state ?? 'candidate',
          input.promoted_knowledge_id ?? null,
          createdAt,
        );
      const candidate = getKnowledgeCandidateById(Number(result.lastInsertRowid))!;
      // Phase 2.2: candidate lifecycle audit event (mirrors in-memory).
      insertMemoryEventInternal({
        ...scope,
        entity_kind: 'knowledge_candidate',
        entity_id: String(candidate.id),
        event_type: 'knowledge_candidate.created',
        payload: {
          after: cloneValue(candidate),
        },
        created_at: candidate.created_at,
      });
      return candidate;
      });
    },

    insertKnowledgeCandidates(inputs): KnowledgeCandidate[] {
      return db.transaction(() => inputs.map((input) => this.insertKnowledgeCandidate(input)))();
    },

    getKnowledgeCandidateById,

    listKnowledgeCandidates(scope, options): KnowledgeCandidate[] {
      const rows = db
        .prepare(
          `SELECT * FROM knowledge_candidate
           WHERE ${SCOPE_WHERE}
           ORDER BY created_at DESC, id DESC`,
        )
        .all(...scopeValues(scope)) as KnowledgeCandidateRow[];
      return rows
        .map(rowToKnowledgeCandidate)
        .filter((item) => !options?.state || options.state.includes(item.state));
    },

    insertKnowledgeEvidence(input): KnowledgeEvidence {
      const scope = validateNewKnowledgeEvidence(input);
      const createdAt = input.created_at ?? nowSeconds();
      const result = db
        .prepare(
          `INSERT INTO knowledge_evidence
            (tenant_id, system_id, workspace_id, collaboration_id, scope_id, knowledge_memory_id, knowledge_candidate_id,
             working_memory_id, turn_id, source_type, support_polarity, speaker_role, actor, excerpt,
             start_offset, end_offset, is_explicit, explicitness_score, outcome, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope.tenant_id,
          scope.system_id,
          scope.workspace_id,
          scope.collaboration_id,
          scope.scope_id,
          input.knowledge_memory_id ?? null,
          input.knowledge_candidate_id ?? null,
          input.working_memory_id ?? null,
          input.turn_id ?? null,
          input.source_type,
          input.support_polarity,
          input.speaker_role ?? null,
          input.actor ?? null,
          input.excerpt,
          input.start_offset ?? null,
          input.end_offset ?? null,
          input.is_explicit ? 1 : 0,
          input.explicitness_score ?? 0,
          input.outcome ?? null,
          createdAt,
        );
      const row = db
        .prepare('SELECT * FROM knowledge_evidence WHERE id = ?')
        .get(Number(result.lastInsertRowid)) as KnowledgeEvidenceRow | undefined;
      return rowToKnowledgeEvidence(row!);
    },

    insertKnowledgeEvidenceBatch(inputs): KnowledgeEvidence[] {
      return db.transaction(() => inputs.map((input) => this.insertKnowledgeEvidence(input)))();
    },

    listKnowledgeEvidenceForKnowledge(knowledgeId): KnowledgeEvidence[] {
      const rows = db
        .prepare(
          'SELECT * FROM knowledge_evidence WHERE knowledge_memory_id = ? ORDER BY created_at DESC, id DESC',
        )
        .all(knowledgeId) as KnowledgeEvidenceRow[];
      return rows.map(rowToKnowledgeEvidence);
    },

    listKnowledgeEvidenceForCandidate(candidateId): KnowledgeEvidence[] {
      const rows = db
        .prepare(
          'SELECT * FROM knowledge_evidence WHERE knowledge_candidate_id = ? ORDER BY created_at DESC, id DESC',
        )
        .all(candidateId) as KnowledgeEvidenceRow[];
      return rows.map(rowToKnowledgeEvidence);
    },

    promoteKnowledgeCandidate(candidateId, input): KnowledgeMemory {
      // Phase 2.2: candidate flip + knowledge insert + both events are one
      // all-or-nothing transaction. A throw from insertValidatedKnowledgeMemory
      // (e.g. validation) rolls back with no partial state; the candidate flip
      // and its event only commit alongside the knowledge row and its event.
      return atomic(() => {
        const before = getKnowledgeCandidateById(candidateId);
        const knowledge = insertValidatedKnowledgeMemory(input);
        db.prepare(
          'UPDATE knowledge_candidate SET promoted_knowledge_id = ?, state = ? WHERE id = ?',
        ).run(knowledge.id, 'provisional', candidateId);
        const after = getKnowledgeCandidateById(candidateId);
        if (before && after) {
          insertMemoryEventInternal({
            ...normalizeScope(after),
            entity_kind: 'knowledge_candidate',
            entity_id: String(after.id),
            event_type: 'knowledge_candidate.promoted',
            payload: {
              before: cloneValue(before),
              after: cloneValue(after),
              refs: {
                knowledge_memory_id: knowledge.id,
              },
            },
            created_at: nowSeconds(),
          });
        }
        return knowledge;
      });
    },

    deleteExpiredKnowledgeCandidates(scope, olderThan): number[] {
      return atomic(() => {
        const rows = db
          .prepare(
            `SELECT * FROM knowledge_candidate
             WHERE ${SCOPE_WHERE} AND promoted_knowledge_id IS NULL AND created_at < ?`,
          )
          .all(...scopeValues(scope), olderThan) as KnowledgeCandidateRow[];
        const candidates = rows.map(rowToKnowledgeCandidate);
        const ids = candidates.map((c) => c.id);
        if (ids.length > 0) {
          db.prepare(
            `DELETE FROM knowledge_candidate
             WHERE ${SCOPE_WHERE} AND promoted_knowledge_id IS NULL AND created_at < ?`,
          ).run(...scopeValues(scope), olderThan);
          // Phase 2.2: candidate lifecycle audit event (mirrors in-memory).
          for (const candidate of candidates) {
            insertMemoryEventInternal({
              ...normalizeScope(candidate),
              entity_kind: 'knowledge_candidate',
              entity_id: String(candidate.id),
              event_type: 'knowledge_candidate.expired',
              payload: {
                before: cloneValue(candidate),
              },
              created_at: nowSeconds(),
            });
          }
        }
        return ids;
      });
    },

    getKnowledgeMemoryById,

    getExistingKnowledgeMemoryIds(ids: number[]): number[] {
      return getExistingIds('knowledge_memory', ids);
    },

    getActiveKnowledgeMemory(scope): KnowledgeMemory[] {
      const rows = db
        .prepare(
          `SELECT * FROM knowledge_memory
           WHERE ${SCOPE_WHERE} AND superseded_by_id IS NULL AND retired_at IS NULL
           ORDER BY last_accessed_at DESC`,
        )
        .all(...scopeValues(scope)) as KnowledgeMemoryRow[];
      return rows.map(rowToKnowledgeMemory);
    },

    getActiveKnowledgeMemoryPaginated(scope, options): PaginatedResult<KnowledgeMemory> {
      const resolved = resolvePaginationOptions(options);
      const cursorClause = resolved.cursor > 0 ? ' AND id > ?' : '';
      const offsetClause = resolved.cursor > 0 ? '' : ' OFFSET ?';
      const rows = db
        .prepare(
          `SELECT * FROM knowledge_memory
           WHERE ${SCOPE_WHERE} AND superseded_by_id IS NULL AND retired_at IS NULL${cursorClause}
           ORDER BY id ASC
           LIMIT ?${offsetClause}`,
        )
        .all(
          ...scopeValues(scope),
          ...(resolved.cursor > 0 ? [resolved.cursor] : []),
          resolved.limit + 1,
          ...(resolved.cursor > 0 ? [] : [resolved.offset]),
        ) as KnowledgeMemoryRow[];
      const pageRows = rows.slice(0, resolved.limit).map(rowToKnowledgeMemory);
      return {
        items: pageRows,
        hasMore: rows.length > resolved.limit,
        nextCursor: rows.length > resolved.limit ? pageRows[pageRows.length - 1]?.id ?? null : null,
      };
    },

    getActiveKnowledgeCrossScope(scope, level): KnowledgeMemory[] {
      // P6: base visibility gate so a private fact in another scope never surfaces.
      const visibility = visibilityWhereForScope(scope);
      const rows = db
        .prepare(
          // F6(d): canonical cross-scope ordering created_at ASC, id ASC (was
          // last_accessed_at DESC) so all three adapters agree (memory sorts by
          // byCreatedAtThenId). id ASC is the stable tie-break because created_at
          // may be caller-supplied and non-monotonic vs insertion order.
          `SELECT * FROM knowledge_memory
           WHERE ${scopeWhereForLevel(scope, level)} AND superseded_by_id IS NULL AND retired_at IS NULL
             AND ${visibility.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeParamsForLevel(scope, level), ...visibility.params) as KnowledgeMemoryRow[];
      return rows.map(rowToKnowledgeMemory);
    },

    getKnowledgeSince(scope, level, since): KnowledgeMemory[] {
      // P6: base visibility gate on the cross-scope temporal read path.
      const visibility = visibilityWhereForScope(scope);
      const rows = db
        .prepare(
          `SELECT * FROM knowledge_memory
           WHERE ${scopeWhereForLevel(scope, level)}
             AND created_at >= ?
             AND superseded_by_id IS NULL
             AND retired_at IS NULL
             AND ${visibility.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeParamsForLevel(scope, level), since, ...visibility.params) as KnowledgeMemoryRow[];
      return rows.map(rowToKnowledgeMemory);
    },

    getKnowledgeByTimeRange(scope, range): KnowledgeMemory[] {
      const time = timeRangeWhere(range, 'created_at');
      const rows = db
        .prepare(
          `SELECT * FROM knowledge_memory
           WHERE ${SCOPE_WHERE}${time.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeValues(scope), ...time.params) as KnowledgeMemoryRow[];
      return rows.map(rowToKnowledgeMemory);
    },

    searchKnowledge(scope, query, options): SearchResult<KnowledgeMemory>[] {
      const startedAt = Date.now();
      const resolved = resolveSearchOptions(options);
      // P1: sanitize to literal FTS5 terms BEFORE the MATCH (never pass raw text).
      // F1: any-term (OR) multi-term semantics (matches memory's scoreLexical).
      const safeQuery = toAnyTermFtsQuery(query);
      // P4: trust/state/class/tag predicates run in the WHERE clause (before LIMIT)
      // so a high-trust match beyond the first LIMIT lexical hits is not starved.
      const filter = knowledgeSearchOptionsWhere(resolved);
      // Shared full-scan JS fallback (matches the in-memory adapter's algorithm)
      // for recall when FTS finds nothing; filters applied identically in JS.
      const jsFallback = (): SearchResult<KnowledgeMemory>[] => {
        const fallbackRows = db
          .prepare(
            `SELECT knowledge_memory.*
             FROM knowledge_memory
             WHERE ${SCOPE_WHERE}
               AND (? = 0 OR (knowledge_memory.superseded_by_id IS NULL AND knowledge_memory.retired_at IS NULL))`,
          )
          .all(...scopeValues(scope), resolved.activeOnly ? 1 : 0) as KnowledgeMemoryRow[];
        return fallbackRows
          .map((row) => {
            const item = rowToKnowledgeMemory(row);
            return { item, rank: scoreLexical(query, item.fact) };
          })
          .filter((result) => result.rank > 0 && matchesKnowledgeSearchOptions(result.item, resolved))
          .sort((a, b) => b.rank - a.rank || b.item.last_accessed_at - a.item.last_accessed_at)
          .slice(0, resolved.limit);
      };
      try {
        let results: SearchResult<KnowledgeMemory>[] = [];
        if (safeQuery.length > 0) {
          const rows = db.prepare(
            `SELECT knowledge_memory.*, bm25(knowledge_memory_fts) AS raw_rank
             FROM knowledge_memory_fts
             CROSS JOIN knowledge_memory ON knowledge_memory_fts.rowid = knowledge_memory.id
             WHERE knowledge_memory_fts MATCH ?
               AND ${searchScopeWhere('knowledge_memory', scope)}
               AND (? = 0 OR (knowledge_memory.superseded_by_id IS NULL AND knowledge_memory.retired_at IS NULL))${filter.clause}
             ORDER BY bm25(knowledge_memory_fts), knowledge_memory.id ASC
             LIMIT ?`,
          ).all(
            safeQuery,
            ...scopeValues(scope),
            resolved.activeOnly ? 1 : 0,
            ...filter.params,
            resolved.limit,
          ) as RankedKnowledgeRow[];
          results = rows.map((row) => ({
            item: rowToKnowledgeMemory(row),
            rank: normalizeBm25Rank(row.raw_rank),
          }));
        }
        if (results.length === 0) {
          results = jsFallback();
        }
        emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
          entity: 'knowledge',
          query,
          resultCount: results.length,
        });
        return results;
      } catch {
        const fallbackResults = jsFallback();
        emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
          entity: 'knowledge',
          query,
          resultCount: fallbackResults.length,
          fallbackQuery: true,
        });
        return fallbackResults;
      }
    },

    searchKnowledgeCrossScope(scope, level, query, options): SearchResult<KnowledgeMemory>[] {
      const startedAt = Date.now();
      const resolved = resolveSearchOptions(options);
      // P1 sanitize-first, P4 filters-in-WHERE, P6 base visibility gate in WHERE.
      // F1: any-term (OR) multi-term semantics (matches memory's scoreLexical).
      const safeQuery = toAnyTermFtsQuery(query);
      const filter = knowledgeSearchOptionsWhere(resolved);
      const visibility = visibilityWhereForScope(scope);
      // JS full-scan fallback (mirrors the in-memory cross-scope search): scope
      // widening + base visibility gate + option filters, ranked by scoreLexical.
      const jsFallback = (): SearchResult<KnowledgeMemory>[] => {
        const fallbackRows = db
          .prepare(
            `SELECT knowledge_memory.*
             FROM knowledge_memory
             WHERE ${scopeWhereForLevel(scope, level)}
               AND (? = 0 OR (knowledge_memory.superseded_by_id IS NULL AND knowledge_memory.retired_at IS NULL))`,
          )
          .all(...scopeParamsForLevel(scope, level), resolved.activeOnly ? 1 : 0) as KnowledgeMemoryRow[];
        return fallbackRows
          .map((row) => {
            const item = rowToKnowledgeMemory(row);
            return { item, rank: scoreLexical(query, item.fact) };
          })
          .filter(
            (result) =>
              result.rank > 0 &&
              isBaseVisible(result.item.visibility_class, result.item, scope) &&
              matchesKnowledgeSearchOptions(result.item, resolved),
          )
          .sort((a, b) => b.rank - a.rank || b.item.last_accessed_at - a.item.last_accessed_at)
          .slice(0, resolved.limit);
      };
      try {
        let results: SearchResult<KnowledgeMemory>[] = [];
        if (safeQuery.length > 0) {
          const rows = db.prepare(
            `SELECT knowledge_memory.*, bm25(knowledge_memory_fts) AS raw_rank
             FROM knowledge_memory_fts
             CROSS JOIN knowledge_memory ON knowledge_memory_fts.rowid = knowledge_memory.id
             WHERE knowledge_memory_fts MATCH ?
               AND ${searchScopeWhere('knowledge_memory', scope, level)}
               AND (? = 0 OR (knowledge_memory.superseded_by_id IS NULL AND knowledge_memory.retired_at IS NULL))${filter.clause}
               AND ${visibility.clause}
             ORDER BY bm25(knowledge_memory_fts), knowledge_memory.id ASC
             LIMIT ?`,
          ).all(
            safeQuery,
            ...scopeParamsForLevel(scope, level),
            resolved.activeOnly ? 1 : 0,
            ...filter.params,
            ...visibility.params,
            resolved.limit,
          ) as RankedKnowledgeRow[];
          results = rows.map((row) => ({
            item: rowToKnowledgeMemory(row),
            rank: normalizeBm25Rank(row.raw_rank),
          }));
        }
        if (results.length === 0) {
          results = jsFallback();
        }
        emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
          entity: 'knowledge',
          query,
          resultCount: results.length,
          scopeLevel: level,
        });
        return results;
      } catch {
        const fallbackResults = jsFallback();
        emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
          entity: 'knowledge',
          query,
          resultCount: fallbackResults.length,
          scopeLevel: level,
          fallbackQuery: true,
        });
        return fallbackResults;
      }
    },

    insertKnowledgeMemoryAudit(input: NewKnowledgeMemoryAudit): KnowledgeMemoryAudit {
      const scope = validateNewKnowledgeMemoryAudit(input);
      const createdAt = input.created_at ?? nowSeconds();
      const result = db
        .prepare(
          `INSERT INTO knowledge_memory_audit
            (tenant_id, system_id, workspace_id, collaboration_id, scope_id, working_memory_id, fact, fact_type,
             fact_subject, fact_attribute, fact_value, normalized_fact, slot_key, is_negated,
             confidence, confidence_score, verification_status, source_text, decision,
             created_knowledge_id, related_knowledge_id, detail, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope.tenant_id,
          scope.system_id,
          scope.workspace_id,
          scope.collaboration_id,
          scope.scope_id,
          input.working_memory_id ?? null,
          input.fact,
          input.fact_type,
          input.fact_subject ?? null,
          input.fact_attribute ?? null,
          input.fact_value ?? null,
          input.normalized_fact ?? null,
          input.slot_key ?? null,
          input.is_negated ? 1 : 0,
          input.confidence,
          input.confidence_score ?? 0.5,
          input.verification_status ?? 'unverified',
          input.source_text ?? null,
          input.decision,
          input.created_knowledge_id ?? null,
          input.related_knowledge_id ?? null,
          input.detail ?? null,
          createdAt,
        );
      const row = db
        .prepare('SELECT * FROM knowledge_memory_audit WHERE id = ?')
        .get(Number(result.lastInsertRowid)) as KnowledgeMemoryAuditRow;
      return rowToKnowledgeMemoryAudit(row);
    },

    getRecentKnowledgeMemoryAudits,

    getKnowledgeMemoryAuditsForKnowledge,

    updateKnowledgeMemory(id, patch): KnowledgeMemory | null {
      const before = getKnowledgeMemoryById(id);
      const assignments: string[] = [];
      const values: unknown[] = [];
      const push = (column: string, value: unknown) => {
        assignments.push(`${column} = ?`);
        values.push(value);
      };
      if (patch.knowledge_state !== undefined) push('knowledge_state', patch.knowledge_state);
      if (patch.knowledge_class !== undefined) push('knowledge_class', patch.knowledge_class);
      if (patch.trust_score !== undefined) push('trust_score', patch.trust_score);
      if (patch.verification_status !== undefined) push('verification_status', patch.verification_status);
      if (patch.verification_notes !== undefined) push('verification_notes', patch.verification_notes);
      if (patch.last_verified_at !== undefined) push('last_verified_at', patch.last_verified_at);
      if (patch.next_reverification_at !== undefined) {
        push('next_reverification_at', patch.next_reverification_at);
      }
      if (patch.last_confirmed_at !== undefined) push('last_confirmed_at', patch.last_confirmed_at);
      if (patch.confirmation_count !== undefined) push('confirmation_count', patch.confirmation_count);
      if (patch.disputed_at !== undefined) push('disputed_at', patch.disputed_at);
      if (patch.dispute_reason !== undefined) push('dispute_reason', patch.dispute_reason);
      if (patch.contradiction_score !== undefined) push('contradiction_score', patch.contradiction_score);
      if (patch.superseded_at !== undefined) push('superseded_at', patch.superseded_at);
      if (patch.successful_use_count !== undefined) push('successful_use_count', patch.successful_use_count);
      if (patch.failed_use_count !== undefined) push('failed_use_count', patch.failed_use_count);
      if (assignments.length === 0) {
        return getKnowledgeMemoryById(id);
      }
      return atomic(() => {
      db.prepare(`UPDATE knowledge_memory SET ${assignments.join(', ')} WHERE id = ?`).run(...values, id);
      const after = getKnowledgeMemoryById(id);
      if (before && after) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          entity_kind: 'knowledge_memory',
          entity_id: String(after.id),
          event_type: 'knowledge.updated',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            patch: cloneValue(patch as Record<string, unknown>),
          },
          created_at: nowSeconds(),
        });
      }
      return after;
      });
    },

    insertWorkItem(input: NewWorkItem): WorkItem {
      const scope = validateNewWorkItem(input);
      const createdAt = input.created_at ?? nowSeconds();
      return atomic(() => {
      const result = db
        .prepare(
          `INSERT INTO work_items
            (session_id, tenant_id, system_id, workspace_id, collaboration_id, scope_id, kind, title, detail, status,
             visibility_class, source_working_memory_id, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.session_id ?? null,
          scope.tenant_id,
          scope.system_id,
          scope.workspace_id,
          scope.collaboration_id,
          scope.scope_id,
          input.kind,
          input.title,
          input.detail ?? null,
          input.status ?? 'open',
          input.visibility_class ?? 'private',
          input.source_working_memory_id ?? null,
          1,
          createdAt,
          createdAt,
        );
      const row = db
        .prepare('SELECT * FROM work_items WHERE id = ?')
        .get(Number(result.lastInsertRowid)) as WorkItem;
      const workItem = rowToWorkItem(row);
      insertMemoryEventInternal({
        ...scope,
        session_id: workItem.session_id,
        entity_kind: 'work_item',
        entity_id: String(workItem.id),
        event_type: 'work_item.created',
        payload: {
          after: cloneValue(workItem),
        },
        created_at: workItem.created_at,
      });
      return workItem;
      });
    },

    getActiveWorkItems(scope): WorkItem[] {
      // Ordering contract (P3): created_at ASC, then id ASC.
      const rows = db
        .prepare(
          `SELECT * FROM work_items
           WHERE ${SCOPE_WHERE} AND status != 'done'
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeValues(scope)) as WorkItem[];
      return rows.map(rowToWorkItem);
    },

    getWorkItemById(id: number): WorkItem | null {
      const row = db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as WorkItem | undefined;
      return row ? rowToWorkItem(row) : null;
    },

    getExistingWorkItemIds(ids: number[]): number[] {
      return getExistingIds('work_items', ids);
    },

    getActiveWorkItemsCrossScope(scope, level): WorkItem[] {
      // Ordering contract (P3): created_at ASC, id ASC. P6: base visibility gate.
      const visibility = visibilityWhereForScope(scope);
      const rows = db
        .prepare(
          `SELECT * FROM work_items
           WHERE ${scopeWhereForLevel(scope, level)} AND status != 'done'
             AND ${visibility.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeParamsForLevel(scope, level), ...visibility.params) as WorkItem[];
      return rows.map(rowToWorkItem);
    },

    getWorkItemsByTimeRange(scope, range): WorkItem[] {
      const time = timeRangeWhere(range, 'created_at');
      const rows = db
        .prepare(
          `SELECT * FROM work_items
           WHERE ${SCOPE_WHERE}${time.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeValues(scope), ...time.params) as WorkItem[];
      return rows.map(rowToWorkItem);
    },

    getWorkItemsByTimeRangeCrossScope(scope, level, range): WorkItem[] {
      // Ordering contract (P3): created_at ASC, id ASC. P6: base visibility gate.
      const time = timeRangeWhere(range, 'created_at');
      const visibility = visibilityWhereForScope(scope);
      const rows = db
        .prepare(
          `SELECT * FROM work_items
           WHERE ${scopeWhereForLevel(scope, level)}${time.clause}
             AND ${visibility.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeParamsForLevel(scope, level), ...time.params, ...visibility.params) as WorkItem[];
      return rows.map(rowToWorkItem);
    },

    updateWorkItemStatus(id, status): void {
      atomic(() => {
      const before = db
        .prepare('SELECT * FROM work_items WHERE id = ?')
        .get(id) as WorkItem | undefined;
      const updatedAt = nowSeconds();
      db.prepare('UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?').run(
        status,
        updatedAt,
        id,
      );
      const after = db
        .prepare('SELECT * FROM work_items WHERE id = ?')
        .get(id) as WorkItem | undefined;
      if (before && after) {
        const afterItem = rowToWorkItem(after);
        insertMemoryEventInternal({
          ...normalizeScope(afterItem),
          session_id: afterItem.session_id,
          entity_kind: 'work_item',
          entity_id: String(afterItem.id),
          event_type: 'work_item.status_changed',
          payload: {
            before: cloneValue(rowToWorkItem(before)),
            after: cloneValue(afterItem),
            patch: {
              status,
              updated_at: updatedAt,
            },
          },
          created_at: updatedAt,
        });
      }
      });
    },

    updateWorkItem(id, patch: WorkItemPatch, options?: { expectedVersion?: number }): WorkItem | null {
      return atomic(() => {
      const before = db
        .prepare('SELECT * FROM work_items WHERE id = ?')
        .get(id) as WorkItem | undefined;
      if (!before) return null;
      const beforeItem = rowToWorkItem(before);
      const updatedAt = nowSeconds();
      const next = {
        title: patch.title ?? beforeItem.title,
        detail: patch.detail !== undefined ? patch.detail : beforeItem.detail,
        status: patch.status ?? beforeItem.status,
        visibility_class: patch.visibility_class ?? beforeItem.visibility_class,
      };
      // Optimistic locking: guard the version inside the UPDATE itself so a
      // concurrent writer that bumped the version between our SELECT and this
      // write cannot both succeed. Do not rely on the prior SELECT for the
      // conflict decision — zero rows affected is the authority.
      const result =
        options?.expectedVersion != null
          ? db
              .prepare(
                `UPDATE work_items
                 SET title = ?, detail = ?, status = ?, visibility_class = ?, version = version + 1, updated_at = ?
                 WHERE id = ? AND version = ?`,
              )
              .run(
                next.title,
                next.detail ?? null,
                next.status,
                next.visibility_class,
                updatedAt,
                id,
                options.expectedVersion,
              )
          : db
              .prepare(
                `UPDATE work_items
                 SET title = ?, detail = ?, status = ?, visibility_class = ?, version = version + 1, updated_at = ?
                 WHERE id = ?`,
              )
              .run(next.title, next.detail ?? null, next.status, next.visibility_class, updatedAt, id);
      if (options?.expectedVersion != null && result.changes === 0) {
        throw new ConflictError(`Work item ${id} version mismatch`);
      }
      const after = db
        .prepare('SELECT * FROM work_items WHERE id = ?')
        .get(id) as WorkItem | undefined;
      if (!after) return null;
      const afterItem = rowToWorkItem(after);
      insertMemoryEventInternal({
        ...normalizeScope(afterItem),
        session_id: afterItem.session_id,
        entity_kind: 'work_item',
        entity_id: String(afterItem.id),
        event_type:
          patch.visibility_class !== undefined &&
          patch.title === undefined &&
          patch.detail === undefined &&
          patch.status === undefined
            ? 'work_item.visibility_changed'
            : 'work_item.updated',
        payload: {
          before: cloneValue(beforeItem),
          after: cloneValue(afterItem),
          patch: cloneValue(patch as Record<string, unknown>),
        },
        created_at: updatedAt,
      });
      return afterItem;
      });
    },

    deleteWorkItem(id): void {
      atomic(() => {
      const before = db
        .prepare('SELECT * FROM work_items WHERE id = ?')
        .get(id) as WorkItem | undefined;
      db.prepare('DELETE FROM work_items WHERE id = ?').run(id);
      if (before) {
        const item = rowToWorkItem(before);
        insertMemoryEventInternal({
          ...normalizeScope(item),
          session_id: item.session_id,
          entity_kind: 'work_item',
          entity_id: String(item.id),
          event_type: 'work_item.deleted',
          payload: {
            before: cloneValue(item),
          },
          created_at: nowSeconds(),
        });
      }
      });
    },

    claimWorkItem(input: NewWorkClaimInput): WorkClaim {
      const tx = db.transaction((): WorkClaim => {
        assertActorRef(input.actor);
        const workItemRow = db.prepare('SELECT * FROM work_items WHERE id = ?').get(input.work_item_id) as
          | WorkItem
          | undefined;
        if (!workItemRow) throw new ConflictError(`Work item ${input.work_item_id} does not exist`);
        const workItem = rowToWorkItem(workItemRow);
        if (workItem.status === 'done') throw new ConflictError(`Work item ${input.work_item_id} is done`);
        const now = input.claimed_at ?? nowSeconds();
        const existingRow = db
          .prepare('SELECT * FROM work_claims_current WHERE work_item_id = ?')
          .get(input.work_item_id) as Record<string, unknown> | undefined;
        if (existingRow) {
          const existing = mapWorkClaim(existingRow);
          if (existing.status === 'active' && existing.expires_at > now) {
            if (
              existing.actor.actor_kind !== input.actor.actor_kind ||
              existing.actor.actor_id !== input.actor.actor_id
            ) {
              throw new ConflictError(`Work item ${input.work_item_id} is already claimed`);
            }
            return this.renewWorkClaim(existing.id, input.actor, input.lease_seconds ?? 300)!;
          }
          // The existing current claim is dead (released) or has lapsed
          // (active-but-expired). If it lapsed, transition it to 'expired' and
          // emit the expiry event, matching the prior behavior. Then displace
          // it into work_claims_history so the fresh claim below can occupy the
          // single UNIQUE(work_item_id) slot in work_claims_current.
          if (existing.status === 'active') {
            db.prepare(
              `UPDATE work_claims_current
               SET status = 'expired', released_at = ?, release_reason = 'expired', version = version + 1
               WHERE id = ?`,
            ).run(now, existing.id);
            const expired = mapWorkClaim(
              db.prepare('SELECT * FROM work_claims_current WHERE id = ?').get(existing.id) as Record<string, unknown>,
            );
            insertMemoryEventInternal({
              ...normalizeScope(expired),
              session_id: expired.session_id,
              actor_id: expired.actor.actor_id,
              actor_kind: expired.actor.actor_kind,
              actor_system_id: expired.actor.system_id,
              actor_display_name: expired.actor.display_name,
              actor_metadata: expired.actor.metadata,
              entity_kind: 'work_claim',
              entity_id: String(expired.id),
              event_type: 'work_claim.expired',
              payload: { after: cloneValue(expired) },
              created_at: now,
            });
          }
          archiveWorkClaimToHistory(existing.id);
        }
        const normalized = normalizeScope(input);
        const actorParts = serializeActorMetadata(input.actor);
        const claimToken = `claim-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const result = db.prepare(
          `INSERT INTO work_claims_current
            (tenant_id, system_id, workspace_id, collaboration_id, scope_id, work_item_id, session_id,
             actor_kind, actor_id, actor_system_id, actor_display_name, actor_metadata,
             claim_token, status, claimed_at, expires_at, visibility_class, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 1)`,
        ).run(
          normalized.tenant_id,
          normalized.system_id,
          normalized.workspace_id,
          normalized.collaboration_id,
          normalized.scope_id,
          input.work_item_id,
          input.session_id ?? null,
          ...actorParts,
          claimToken,
          now,
          now + (input.lease_seconds ?? 300),
          input.visibility_class,
        );
        const claim = mapWorkClaim(
          db.prepare('SELECT * FROM work_claims_current WHERE id = ?').get(Number(result.lastInsertRowid)) as Record<string, unknown>,
        );
        insertMemoryEventInternal({
          ...normalized,
          session_id: claim.session_id,
          actor_id: claim.actor.actor_id,
          actor_kind: claim.actor.actor_kind,
          actor_system_id: claim.actor.system_id,
          actor_display_name: claim.actor.display_name,
          actor_metadata: claim.actor.metadata,
          entity_kind: 'work_claim',
          entity_id: String(claim.id),
          event_type: 'work_claim.claimed',
          payload: { after: cloneValue(claim) },
          created_at: now,
        });
        return claim;
      });
      try {
        return tx();
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          (error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE'
        ) {
          throw new ConflictError(`Work item ${input.work_item_id} is already claimed`);
        }
        throw error;
      }
    },

    renewWorkClaim(claimId, actor, leaseSeconds = 300): WorkClaim | null {
      return db.transaction(() => {
        assertActorRef(actor);
        const before = db.prepare('SELECT * FROM work_claims_current WHERE id = ?').get(claimId) as Record<string, unknown> | undefined;
        if (!before) return null;
        const claim = mapWorkClaim(before);
        if (claim.actor.actor_kind !== actor.actor_kind || claim.actor.actor_id !== actor.actor_id) {
          throw new ConflictError(`Claim ${claimId} is owned by another actor`);
        }
        const now = nowSeconds();
        if (claim.status !== 'active') {
          throw new ConflictError(`Claim ${claimId} is no longer active`);
        }
        if (claim.expires_at <= now) {
          db.prepare(
            `UPDATE work_claims_current
             SET status = 'expired', released_at = ?, release_reason = 'expired', version = version + 1
             WHERE id = ?`,
          ).run(now, claimId);
          const expired = mapWorkClaim(
            db.prepare('SELECT * FROM work_claims_current WHERE id = ?').get(claimId) as Record<string, unknown>,
          );
          insertMemoryEventInternal({
            ...normalizeScope(expired),
            session_id: expired.session_id,
            actor_id: expired.actor.actor_id,
            actor_kind: expired.actor.actor_kind,
            actor_system_id: expired.actor.system_id,
            actor_display_name: expired.actor.display_name,
            actor_metadata: expired.actor.metadata,
            entity_kind: 'work_claim',
            entity_id: String(expired.id),
            event_type: 'work_claim.expired',
            payload: { before: cloneValue(claim), after: cloneValue(expired) },
            created_at: now,
          });
          return null;
        }
        db.prepare(
          `UPDATE work_claims_current
           SET expires_at = ?, version = version + 1
           WHERE id = ?`,
        ).run(Math.max(claim.expires_at, now) + leaseSeconds, claimId);
        const after = mapWorkClaim(
          db.prepare('SELECT * FROM work_claims_current WHERE id = ?').get(claimId) as Record<string, unknown>,
        );
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.session_id,
          actor_id: after.actor.actor_id,
          actor_kind: after.actor.actor_kind,
          actor_system_id: after.actor.system_id,
          actor_display_name: after.actor.display_name,
          actor_metadata: after.actor.metadata,
          entity_kind: 'work_claim',
          entity_id: String(after.id),
          event_type: 'work_claim.renewed',
          payload: { before: cloneValue(claim), after: cloneValue(after) },
          created_at: now,
        });
        return after;
      })();
    },

    releaseWorkClaim(claimId, actor, reason): WorkClaim | null {
      return db.transaction(() => {
        assertActorRef(actor);
        const before = db.prepare('SELECT * FROM work_claims_current WHERE id = ?').get(claimId) as Record<string, unknown> | undefined;
        if (!before) return null;
        const claim = mapWorkClaim(before);
        if (claim.actor.actor_kind !== actor.actor_kind || claim.actor.actor_id !== actor.actor_id) {
          throw new ConflictError(`Claim ${claimId} is owned by another actor`);
        }
        if (claim.status !== 'active') {
          throw new ConflictError(`Claim ${claimId} is no longer active`);
        }
        const now = nowSeconds();
        db.prepare(
          `UPDATE work_claims_current
           SET status = 'released', released_at = ?, release_reason = ?, version = version + 1
           WHERE id = ?`,
        ).run(now, reason ?? null, claimId);
        const after = mapWorkClaim(
          db.prepare('SELECT * FROM work_claims_current WHERE id = ?').get(claimId) as Record<string, unknown>,
        );
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.session_id,
          actor_id: after.actor.actor_id,
          actor_kind: after.actor.actor_kind,
          actor_system_id: after.actor.system_id,
          actor_display_name: after.actor.display_name,
          actor_metadata: after.actor.metadata,
          entity_kind: 'work_claim',
          entity_id: String(after.id),
          event_type: 'work_claim.released',
          payload: { before: cloneValue(claim), after: cloneValue(after) },
          created_at: now,
        });
        return after;
      })();
    },

    getWorkClaimById(claimId): WorkClaim | null {
      // Read path (D6): apply the same effective-status computation as the list
      // paths so status is consistent across read paths (no write).
      const now = nowSeconds();
      const row = db
        .prepare('SELECT * FROM work_claims_current WHERE id = ?')
        .get(claimId) as Record<string, unknown> | undefined;
      if (row) return effectiveClaim(mapWorkClaim(row), now);
      // Displaced claims live in history (0.1); a caller holding an old claim id
      // must still be able to resolve it.
      const historyRow = db
        .prepare('SELECT * FROM work_claims_history WHERE id = ?')
        .get(claimId) as Record<string, unknown> | undefined;
      if (!historyRow) return null;
      return effectiveClaim(mapWorkClaim(historyRow), now);
    },

    getActiveWorkClaim(workItemId): WorkClaim | null {
      // Read path (Phase 2.5): compute effective status without writing. A
      // lapsed active claim reads as no active claim; the durable expiry is
      // written by claim/renew/release or the reaper, never by this read.
      const now = nowSeconds();
      const row = db
        .prepare(
          `SELECT * FROM work_claims_current
           WHERE work_item_id = ? AND status = 'active'
           ORDER BY id DESC LIMIT 1`,
        )
        .get(workItemId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const claim = mapWorkClaim(row);
      return claim.expires_at > now ? claim : null;
    },

    listWorkClaims(scope, options?: WorkClaimQuery): WorkClaim[] {
      // Read path (Phase 2.5): compute effective status without writing. No
      // write-on-read expiry here — that removes the double-emission where two
      // concurrent readers each expired the same lapsed claim. Durable expiry
      // is the reaper's job (expireStaleClaims).
      const now = nowSeconds();
      // Displaced historical claims (0.1) are always expired/released, so they
      // only matter when the caller asks for them. Skip the history branch and its
      // scan entirely for the common default listing; otherwise UNION it in so
      // includeExpired/includeReleased listings still surface historical claims.
      const wantsHistory = Boolean(options?.includeExpired || options?.includeReleased);
      const rows = (
        wantsHistory
          ? db
              .prepare(
                `SELECT * FROM work_claims_current WHERE ${SCOPE_WHERE}
                 UNION ALL
                 SELECT * FROM work_claims_history WHERE ${SCOPE_WHERE}
                 ORDER BY claimed_at DESC`,
              )
              .all(...scopeValues(scope), ...scopeValues(scope))
          : db
              .prepare(
                `SELECT * FROM work_claims_current WHERE ${SCOPE_WHERE}
                 ORDER BY claimed_at DESC`,
              )
              .all(...scopeValues(scope))
      ) as Array<Record<string, unknown>>;
      return rows
        .map((row) => effectiveClaim(mapWorkClaim(row), now))
        .filter((claim) => {
          if (!options?.includeExpired && claim.status === 'expired') return false;
          if (!options?.includeReleased && claim.status === 'released') return false;
          if (options?.sessionId && claim.session_id !== options.sessionId) return false;
          if (options?.visibilityClass && claim.visibility_class !== options.visibilityClass) return false;
          if (options?.actor) {
            return (
              claim.actor.actor_kind === options.actor.actor_kind &&
              claim.actor.actor_id === options.actor.actor_id
            );
          }
          return true;
        });
    },

    listWorkClaimsCrossScope(scope, level, options?: WorkClaimQuery): WorkClaim[] {
      // Read path (Phase 2.5): compute effective status without writing.
      const now = nowSeconds();
      // Displaced historical claims (0.1) are always expired/released, so skip the
      // history branch and its scan for the common default cross-scope listing;
      // only UNION it in when includeExpired/includeReleased is requested.
      const wantsHistory = Boolean(options?.includeExpired || options?.includeReleased);
      const rows = (
        wantsHistory
          ? db
              .prepare(
                `SELECT * FROM work_claims_current WHERE ${scopeWhereForLevel(scope, level)}
                 UNION ALL
                 SELECT * FROM work_claims_history WHERE ${scopeWhereForLevel(scope, level)}
                 ORDER BY claimed_at DESC`,
              )
              .all(
                ...scopeParamsForLevel(scope, level),
                ...scopeParamsForLevel(scope, level),
              )
          : db
              .prepare(
                `SELECT * FROM work_claims_current WHERE ${scopeWhereForLevel(scope, level)}
                 ORDER BY claimed_at DESC`,
              )
              .all(...scopeParamsForLevel(scope, level))
      ) as Array<Record<string, unknown>>;
      return rows
        .map((row) => effectiveClaim(mapWorkClaim(row), now))
        .filter((claim) => {
          // P6: base visibility gate on the cross-scope claim read path.
          if (!isBaseVisible(claim.visibility_class, claim, scope)) return false;
          if (!options?.includeExpired && claim.status === 'expired') return false;
          if (!options?.includeReleased && claim.status === 'released') return false;
          if (options?.sessionId && claim.session_id !== options.sessionId) return false;
          if (options?.visibilityClass && claim.visibility_class !== options.visibilityClass) return false;
          if (options?.actor) {
            return (
              claim.actor.actor_kind === options.actor.actor_kind &&
              claim.actor.actor_id === options.actor.actor_id
            );
          }
          return true;
        });
    },

    expireStaleClaims(scope, now): number[] {
      // Phase 2.5 reaper. Transactional (composes with an ambient maintenance
      // transaction via `atomic`): transition every ACTIVE claim whose lease has
      // lapsed to 'expired', emitting exactly one work_claim.expired event per
      // claim. Exactly-once holds because the SELECT filter requires
      // `status = 'active'`, so an already-expired row is never re-selected on a
      // subsequent call. This is the ONLY read/maintenance path that writes an
      // expiry event; the list/get reads compute effective status without
      // writing (see effectiveClaim), so concurrent readers can never
      // double-emit.
      return atomic((): number[] => {
        const expiredRows = db
          .prepare(
            `SELECT * FROM work_claims_current
             WHERE ${SCOPE_WHERE} AND status = 'active' AND expires_at <= ?`,
          )
          .all(...scopeValues(scope), now) as Array<Record<string, unknown>>;
        const expiredIds: number[] = [];
        for (const row of expiredRows) {
          const before = mapWorkClaim(row);
          db.prepare(
            `UPDATE work_claims_current
             SET status = 'expired', released_at = ?, release_reason = 'expired', version = version + 1
             WHERE id = ?`,
          ).run(now, before.id);
          const after = mapWorkClaim(
            db.prepare('SELECT * FROM work_claims_current WHERE id = ?').get(before.id) as Record<string, unknown>,
          );
          insertMemoryEventInternal({
            ...normalizeScope(after),
            session_id: after.session_id,
            actor_id: after.actor.actor_id,
            actor_kind: after.actor.actor_kind,
            actor_system_id: after.actor.system_id,
            actor_display_name: after.actor.display_name,
            actor_metadata: after.actor.metadata,
            entity_kind: 'work_claim',
            entity_id: String(after.id),
            event_type: 'work_claim.expired',
            payload: { before: cloneValue(before), after: cloneValue(after) },
            created_at: now,
          });
          expiredIds.push(after.id);
        }
        return expiredIds;
      });
    },

    createHandoff(input: NewHandoffInput): HandoffRecord {
      assertActorRef(input.from_actor, 'from_actor');
      assertActorRef(input.to_actor, 'to_actor');
      const normalized = normalizeScope(input);
      const createdAt = input.created_at ?? nowSeconds();
      const fromParts = serializeActorMetadata(input.from_actor);
      const toParts = serializeActorMetadata(input.to_actor);
      return atomic(() => {
      const result = db.prepare(
        `INSERT INTO handoff_records
          (tenant_id, system_id, workspace_id, collaboration_id, scope_id, work_item_id, session_id,
           from_actor_kind, from_actor_id, from_actor_system_id, from_actor_display_name, from_actor_metadata,
           to_actor_kind, to_actor_id, to_actor_system_id, to_actor_display_name, to_actor_metadata,
           summary, context_bundle_ref, status, created_at, expires_at, visibility_class, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, 1)`,
      ).run(
        normalized.tenant_id,
        normalized.system_id,
        normalized.workspace_id,
        normalized.collaboration_id,
        normalized.scope_id,
        input.work_item_id,
        input.session_id ?? null,
        ...fromParts,
        ...toParts,
        input.summary,
        input.context_bundle_ref ?? null,
        createdAt,
        input.expires_at ?? null,
        input.visibility_class,
      );
      const handoff = mapHandoff(
        db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(Number(result.lastInsertRowid)) as Record<string, unknown>,
      );
      insertMemoryEventInternal({
        ...normalized,
        session_id: handoff.session_id,
        actor_id: handoff.from_actor.actor_id,
        actor_kind: handoff.from_actor.actor_kind,
        actor_system_id: handoff.from_actor.system_id,
        actor_display_name: handoff.from_actor.display_name,
        actor_metadata: handoff.from_actor.metadata,
        entity_kind: 'handoff',
        entity_id: String(handoff.id),
        event_type: 'handoff.created',
        payload: { after: cloneValue(handoff) },
        created_at: createdAt,
      });
      return handoff;
      });
    },

    getHandoffById(handoffId): HandoffRecord | null {
      // Read path (D6): apply the same effective-status computation as the list
      // paths so status is consistent across read paths (no write).
      const now = nowSeconds();
      const row = db
        .prepare('SELECT * FROM handoff_records WHERE id = ?')
        .get(handoffId) as Record<string, unknown> | undefined;
      if (!row) return null;
      return effectiveHandoff(mapHandoff(row), now);
    },

    acceptHandoff(handoffId, actor, reason): HandoffRecord | null {
      return db.transaction(() => {
        assertActorRef(actor);
        const before = db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown> | undefined;
        if (!before) return null;
        const handoff = mapHandoff(before);
        if (handoff.to_actor.actor_kind !== actor.actor_kind || handoff.to_actor.actor_id !== actor.actor_id) {
          throw new ConflictError(`Handoff ${handoffId} is assigned to another actor`);
        }
        const now = nowSeconds();
        if (handoff.status !== 'pending') {
          throw new ConflictError(`Handoff ${handoffId} is no longer pending`);
        }
        if (handoff.expires_at != null && handoff.expires_at <= now) {
          db.prepare(
            `UPDATE handoff_records
             SET status = 'expired', decision_reason = 'expired', version = version + 1
             WHERE id = ?`,
          ).run(handoffId);
          const expired = mapHandoff(
            db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown>,
          );
          insertMemoryEventInternal({
            ...normalizeScope(expired),
            session_id: expired.session_id,
            actor_id: expired.to_actor.actor_id,
            actor_kind: expired.to_actor.actor_kind,
            actor_system_id: expired.to_actor.system_id,
            actor_display_name: expired.to_actor.display_name,
            actor_metadata: expired.to_actor.metadata,
            entity_kind: 'handoff',
            entity_id: String(expired.id),
            event_type: 'handoff.expired',
            payload: { before: cloneValue(handoff), after: cloneValue(expired) },
            created_at: now,
          });
          return null;
        }
        const activeClaim = this.getActiveWorkClaim(handoff.work_item_id);
        if (activeClaim &&
          !(activeClaim.actor.actor_kind === handoff.from_actor.actor_kind && activeClaim.actor.actor_id === handoff.from_actor.actor_id)
        ) {
          throw new ConflictError(`Work item ${handoff.work_item_id} has another active owner`);
        }
        if (activeClaim) {
          this.releaseWorkClaim(activeClaim.id, handoff.from_actor, 'handoff_accepted');
        }
        this.claimWorkItem({
          ...normalizeScope(handoff),
          work_item_id: handoff.work_item_id,
          actor,
          session_id: handoff.session_id,
          visibility_class: handoff.visibility_class,
        });
        db.prepare(
          `UPDATE handoff_records
           SET status = 'accepted', accepted_at = ?, decision_reason = ?, version = version + 1
           WHERE id = ?`,
        ).run(now, reason ?? null, handoffId);
        const after = mapHandoff(
          db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown>,
        );
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.session_id,
          actor_id: actor.actor_id,
          actor_kind: actor.actor_kind,
          actor_system_id: actor.system_id,
          actor_display_name: actor.display_name,
          actor_metadata: actor.metadata,
          entity_kind: 'handoff',
          entity_id: String(after.id),
          event_type: 'handoff.accepted',
          payload: { before: cloneValue(handoff), after: cloneValue(after) },
          created_at: now,
        });
        return after;
      })();
    },

    rejectHandoff(handoffId, actor, reason): HandoffRecord | null {
      return db.transaction(() => {
        assertActorRef(actor);
        const before = db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown> | undefined;
        if (!before) return null;
        const handoff = mapHandoff(before);
        if (handoff.to_actor.actor_kind !== actor.actor_kind || handoff.to_actor.actor_id !== actor.actor_id) {
          throw new ConflictError(`Handoff ${handoffId} is assigned to another actor`);
        }
        const now = nowSeconds();
        if (handoff.status !== 'pending') {
          throw new ConflictError(`Handoff ${handoffId} is no longer pending`);
        }
        if (handoff.expires_at != null && handoff.expires_at <= now) {
          db.prepare(
            `UPDATE handoff_records
             SET status = 'expired', decision_reason = 'expired', version = version + 1
             WHERE id = ?`,
          ).run(handoffId);
          const expired = mapHandoff(
            db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown>,
          );
          insertMemoryEventInternal({
            ...normalizeScope(expired),
            session_id: expired.session_id,
            actor_id: expired.to_actor.actor_id,
            actor_kind: expired.to_actor.actor_kind,
            actor_system_id: expired.to_actor.system_id,
            actor_display_name: expired.to_actor.display_name,
            actor_metadata: expired.to_actor.metadata,
            entity_kind: 'handoff',
            entity_id: String(expired.id),
            event_type: 'handoff.expired',
            payload: { before: cloneValue(handoff), after: cloneValue(expired) },
            created_at: now,
          });
          return null;
        }
        db.prepare(
          `UPDATE handoff_records
           SET status = 'rejected', rejected_at = ?, decision_reason = ?, version = version + 1
           WHERE id = ?`,
        ).run(now, reason ?? null, handoffId);
        const after = mapHandoff(
          db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown>,
        );
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.session_id,
          actor_id: actor.actor_id,
          actor_kind: actor.actor_kind,
          actor_system_id: actor.system_id,
          actor_display_name: actor.display_name,
          actor_metadata: actor.metadata,
          entity_kind: 'handoff',
          entity_id: String(after.id),
          event_type: 'handoff.rejected',
          payload: { before: cloneValue(handoff), after: cloneValue(after) },
          created_at: now,
        });
        return after;
      })();
    },

    cancelHandoff(handoffId, actor, reason): HandoffRecord | null {
      return db.transaction(() => {
        assertActorRef(actor);
        const before = db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown> | undefined;
        if (!before) return null;
        const handoff = mapHandoff(before);
        if (handoff.from_actor.actor_kind !== actor.actor_kind || handoff.from_actor.actor_id !== actor.actor_id) {
          throw new ConflictError(`Handoff ${handoffId} was created by another actor`);
        }
        const now = nowSeconds();
        if (handoff.status !== 'pending') {
          throw new ConflictError(`Handoff ${handoffId} is no longer pending`);
        }
        if (handoff.expires_at != null && handoff.expires_at <= now) {
          db.prepare(
            `UPDATE handoff_records
             SET status = 'expired', decision_reason = 'expired', version = version + 1
             WHERE id = ?`,
          ).run(handoffId);
          const expired = mapHandoff(
            db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown>,
          );
          insertMemoryEventInternal({
            ...normalizeScope(expired),
            session_id: expired.session_id,
            actor_id: expired.from_actor.actor_id,
            actor_kind: expired.from_actor.actor_kind,
            actor_system_id: expired.from_actor.system_id,
            actor_display_name: expired.from_actor.display_name,
            actor_metadata: expired.from_actor.metadata,
            entity_kind: 'handoff',
            entity_id: String(expired.id),
            event_type: 'handoff.expired',
            payload: { before: cloneValue(handoff), after: cloneValue(expired) },
            created_at: now,
          });
          return null;
        }
        db.prepare(
          `UPDATE handoff_records
           SET status = 'canceled', canceled_at = ?, decision_reason = ?, version = version + 1
           WHERE id = ?`,
        ).run(now, reason ?? null, handoffId);
        const after = mapHandoff(
          db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(handoffId) as Record<string, unknown>,
        );
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.session_id,
          actor_id: actor.actor_id,
          actor_kind: actor.actor_kind,
          actor_system_id: actor.system_id,
          actor_display_name: actor.display_name,
          actor_metadata: actor.metadata,
          entity_kind: 'handoff',
          entity_id: String(after.id),
          event_type: 'handoff.canceled',
          payload: { before: cloneValue(handoff), after: cloneValue(after) },
          created_at: now,
        });
        return after;
      })();
    },

    listHandoffs(scope, options?: HandoffQuery): HandoffRecord[] {
      // Read path (D5): compute effective status without writing. Durable expiry
      // happens only in accept/reject/cancel and expireStaleHandoffs (the
      // maintenance reaper), so repeated list calls emit ZERO events. This
      // removes the write-on-read double-emission (same bug class as 2.5 claims).
      const now = nowSeconds();
      const rows = db
        .prepare(`SELECT * FROM handoff_records WHERE ${SCOPE_WHERE} ORDER BY created_at DESC`)
        .all(...scopeValues(scope)) as Array<Record<string, unknown>>;
      return rows.map((row) => effectiveHandoff(mapHandoff(row), now)).filter((handoff) => {
        if (options?.sessionId && handoff.session_id !== options.sessionId) return false;
        if (options?.statuses && !options.statuses.includes(handoff.status)) return false;
        if (!options?.actor) return true;
        const inbound =
          handoff.to_actor.actor_kind === options.actor.actor_kind &&
          handoff.to_actor.actor_id === options.actor.actor_id;
        const outbound =
          handoff.from_actor.actor_kind === options.actor.actor_kind &&
          handoff.from_actor.actor_id === options.actor.actor_id;
        if (options.direction === 'inbound') return inbound;
        if (options.direction === 'outbound') return outbound;
        return inbound || outbound;
      });
    },

    listHandoffsCrossScope(scope, level, options?: HandoffQuery): HandoffRecord[] {
      // Read path (D5): compute effective status without writing (see listHandoffs).
      const now = nowSeconds();
      const rows = db
        .prepare(`SELECT * FROM handoff_records WHERE ${scopeWhereForLevel(scope, level)} ORDER BY created_at DESC`)
        .all(...scopeParamsForLevel(scope, level)) as Array<Record<string, unknown>>;
      return rows.map((row) => effectiveHandoff(mapHandoff(row), now)).filter((handoff) => {
        // P6: base visibility gate on the cross-scope handoff read path.
        if (!isBaseVisible(handoff.visibility_class, handoff, scope)) return false;
        if (options?.sessionId && handoff.session_id !== options.sessionId) return false;
        if (options?.statuses && !options.statuses.includes(handoff.status)) return false;
        if (!options?.actor) return true;
        const inbound =
          handoff.to_actor.actor_kind === options.actor.actor_kind &&
          handoff.to_actor.actor_id === options.actor.actor_id;
        const outbound =
          handoff.from_actor.actor_kind === options.actor.actor_kind &&
          handoff.from_actor.actor_id === options.actor.actor_id;
        if (options.direction === 'inbound') return inbound;
        if (options.direction === 'outbound') return outbound;
        return inbound || outbound;
      });
    },

    expireStaleHandoffs(scope, now): number[] {
      // Phase 2.5 reaper, D5 (handoff analogue of expireStaleClaims).
      // Transactional (composes with an ambient maintenance transaction via
      // `atomic`): transition every PENDING handoff whose lease has lapsed to
      // 'expired', emitting exactly one handoff.expired event per handoff.
      // Exactly-once holds because the guarded UPDATE requires
      // `status = 'pending'` and rowCount is the authority — an already-expired
      // row is never re-selected/updated on a subsequent call. This is the ONLY
      // maintenance path that writes a handoff expiry event; the list/get reads
      // compute effective status without writing (see effectiveHandoff), so
      // concurrent readers can never double-emit.
      return atomic((): number[] => {
        const expiredRows = db
          .prepare(
            `SELECT * FROM handoff_records
             WHERE ${SCOPE_WHERE} AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
          )
          .all(...scopeValues(scope), now) as Array<Record<string, unknown>>;
        const expiredIds: number[] = [];
        for (const row of expiredRows) {
          const before = mapHandoff(row);
          // Guarded UPDATE: rowCount authority. Only claim the row if it is still
          // pending (defends against a concurrent accept/reject inside the txn).
          const result = db
            .prepare(
              `UPDATE handoff_records
               SET status = 'expired', decision_reason = COALESCE(decision_reason, 'expired'), version = version + 1
               WHERE id = ? AND status = 'pending'`,
            )
            .run(before.id);
          if (result.changes === 0) continue;
          const after = mapHandoff(
            db.prepare('SELECT * FROM handoff_records WHERE id = ?').get(before.id) as Record<string, unknown>,
          );
          insertMemoryEventInternal({
            ...normalizeScope(after),
            session_id: after.session_id,
            actor_id: after.to_actor.actor_id,
            actor_kind: after.to_actor.actor_kind,
            actor_system_id: after.to_actor.system_id,
            actor_display_name: after.to_actor.display_name,
            actor_metadata: after.to_actor.metadata,
            entity_kind: 'handoff',
            entity_id: String(after.id),
            event_type: 'handoff.expired',
            payload: { after: cloneValue(after) },
            created_at: now,
          });
          expiredIds.push(after.id);
        }
        return expiredIds;
      });
    },

    touchKnowledgeMemory(id: number): void {
      atomic(() => {
      const before = getKnowledgeMemoryById(id);
      const touchedAt = nowSeconds();
      db.prepare(
        `UPDATE knowledge_memory
         SET last_accessed_at = ?, access_count = access_count + 1
         WHERE id = ?`,
      ).run(touchedAt, id);
      const after = getKnowledgeMemoryById(id);
      if (before && after) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          entity_kind: 'knowledge_memory',
          entity_id: String(after.id),
          event_type: 'knowledge.touched',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            patch: {
              last_accessed_at: touchedAt,
              access_count: after.access_count,
            },
          },
          created_at: touchedAt,
        });
      }
      });
    },

    touchKnowledgeMemories(ids: number[]): void {
      const uniqueIds = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0);
      if (uniqueIds.length === 0) return;
      atomic(() => {
      const placeholders = uniqueIds.map(() => '?').join(', ');
      const beforeRows = db
        .prepare(`SELECT * FROM knowledge_memory WHERE id IN (${placeholders})`)
        .all(...uniqueIds) as KnowledgeMemoryRow[];
      if (beforeRows.length === 0) return;
      const touchedAt = nowSeconds();
      db.prepare(
        `UPDATE knowledge_memory
         SET last_accessed_at = ?, access_count = access_count + 1
         WHERE id IN (${placeholders})`,
      ).run(touchedAt, ...uniqueIds);
      const afterRows = db
        .prepare(`SELECT * FROM knowledge_memory WHERE id IN (${placeholders})`)
        .all(...uniqueIds) as KnowledgeMemoryRow[];
      const afterById = new Map(afterRows.map((row) => [Number(row.id), rowToKnowledgeMemory(row)]));
      insertMemoryEventsBatchInternal(
        beforeRows.flatMap((row) => {
          const before = rowToKnowledgeMemory(row);
          const after = afterById.get(before.id);
          if (!after) return [];
          return [{
            ...normalizeScope(after),
            entity_kind: 'knowledge_memory' as const,
            entity_id: String(after.id),
            event_type: 'knowledge.touched' as const,
            payload: {
              before: cloneValue(before),
              after: cloneValue(after),
              patch: {
                last_accessed_at: touchedAt,
                access_count: after.access_count,
              },
            },
            created_at: touchedAt,
          }];
        }),
      );
      });
    },

    retireKnowledgeMemory(id: number, retiredAt = nowSeconds()): void {
      atomic(() => {
      const before = getKnowledgeMemoryById(id);
      db.prepare('UPDATE knowledge_memory SET retired_at = ? WHERE id = ?').run(retiredAt, id);
      const after = getKnowledgeMemoryById(id);
      if (before && after) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          entity_kind: 'knowledge_memory',
          entity_id: String(after.id),
          event_type: 'knowledge.retired',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            patch: {
              retired_at: retiredAt,
            },
          },
          created_at: retiredAt,
        });
      }
      });
    },

    supersedeKnowledgeMemory(oldId: number, newId: number): void {
      atomic(() => {
      const before = getKnowledgeMemoryById(oldId);
      const supersededAt = nowSeconds();
      db.prepare(
        `UPDATE knowledge_memory
         SET superseded_by_id = ?, superseded_at = ?, knowledge_state = 'superseded'
         WHERE id = ?`,
      ).run(newId, supersededAt, oldId);
      const after = getKnowledgeMemoryById(oldId);
      if (before && after) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          entity_kind: 'knowledge_memory',
          entity_id: String(after.id),
          event_type: 'knowledge.superseded',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            refs: {
              new_id: newId,
            },
          },
          created_at: supersededAt,
        });
      }
      });
    },

    upsertContextMonitor(input) {
      const scope = validateContextMonitorUpsert(input);
      const updatedAt = nowSeconds();
      db.prepare(
        `INSERT INTO context_monitor
          (tenant_id, system_id, workspace_id, collaboration_id, scope_id, compaction_state, last_compaction_at,
           active_turn_count, active_token_estimate, compaction_score, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, system_id, workspace_id, collaboration_id, scope_id) DO UPDATE SET
           compaction_state = excluded.compaction_state,
           last_compaction_at = excluded.last_compaction_at,
           active_turn_count = excluded.active_turn_count,
           active_token_estimate = excluded.active_token_estimate,
           compaction_score = excluded.compaction_score,
           updated_at = excluded.updated_at`,
      ).run(
        scope.tenant_id,
        scope.system_id,
        scope.workspace_id,
        scope.collaboration_id,
        scope.scope_id,
        input.compaction_state,
        input.last_compaction_at ?? null,
        input.active_turn_count,
        input.active_token_estimate,
        input.compaction_score,
        updatedAt,
      );

      return getContextMonitor(scope)!;
    },

    getContextMonitor,

    insertCompactionLog(input: NewCompactionLog): CompactionLog {
      const scope = validateNewCompactionLog(input);
      const createdAt = input.created_at ?? nowSeconds();
      const result = db
        .prepare(
          `INSERT INTO compaction_log
            (session_id, tenant_id, system_id, workspace_id, collaboration_id, scope_id, trigger_type,
             turn_id_start, turn_id_end, turns_compacted, tokens_compacted_estimate,
             working_memory_id, active_turn_count_before, active_turn_count_after,
             duration_ms, model_call_made, error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.session_id,
          scope.tenant_id,
          scope.system_id,
          scope.workspace_id,
          scope.collaboration_id,
          scope.scope_id,
          input.trigger_type,
          input.turn_id_start,
          input.turn_id_end,
          input.turns_compacted,
          input.tokens_compacted_estimate,
          input.working_memory_id,
          input.active_turn_count_before,
          input.active_turn_count_after,
          input.duration_ms,
          input.model_call_made ? 1 : 0,
          input.error ?? null,
          createdAt,
        );
      return getCompactionLogById(Number(result.lastInsertRowid))!;
    },

    getCompactionLogById,

    getRecentCompactionLogs(scope, limit = 10): CompactionLog[] {
      const rows = db
        .prepare(
          `SELECT * FROM compaction_log
           WHERE ${SCOPE_WHERE}
           ORDER BY id DESC
           LIMIT ?`,
        )
        .all(...scopeValues(scope), limit) as CompactionLogRow[];
      return rows.map(rowToCompactionLog);
    },

    insertPlaybook(input: NewPlaybook): Playbook {
      const scope = normalizeScope(input);
      const now = nowSeconds();
      return atomic(() => {
      const result = db
        .prepare(
          `INSERT INTO playbooks
            (tenant_id, system_id, workspace_id, collaboration_id, scope_id, title, description, instructions,
             references_json, templates, scripts, assets, tags, rationale, status, visibility_class, source_session_id, source_working_memory_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scope.tenant_id, scope.system_id, scope.workspace_id, scope.collaboration_id, scope.scope_id,
          input.title, input.description, input.instructions,
          serializeStringArray(input.references ?? []), serializeStringArray(input.templates ?? []),
          serializeStringArray(input.scripts ?? []), serializeStringArray(input.assets ?? []),
          serializeStringArray(input.tags ?? []), input.rationale ?? null, input.status ?? 'draft',
          input.visibility_class ?? 'private',
          input.source_session_id ?? null, input.source_working_memory_id ?? null,
          input.created_at ?? now, now,
        );
      const playbook = this.getPlaybookById(Number(result.lastInsertRowid))!;
      insertMemoryEventInternal({
        ...scope,
        session_id: playbook.source_session_id,
        entity_kind: 'playbook',
        entity_id: String(playbook.id),
        event_type: 'playbook.created',
        payload: {
          after: cloneValue(playbook),
        },
        created_at: playbook.created_at,
      });
      return playbook;
      });
    },
    getPlaybookById(id: number): Playbook | null {
      const row = db.prepare('SELECT * FROM playbooks WHERE id = ?').get(id) as PlaybookRow | undefined;
      return row ? rowToPlaybook(row) : null;
    },
    getExistingPlaybookIds(ids: number[]): number[] {
      return getExistingIds('playbooks', ids);
    },
    getActivePlaybooks(scope): Playbook[] {
      const rows = db
        .prepare(`SELECT * FROM playbooks WHERE ${SCOPE_WHERE} AND status IN ('draft', 'active') ORDER BY id DESC`)
        .all(...scopeValues(scope)) as PlaybookRow[];
      return rows.map(rowToPlaybook);
    },
    getActivePlaybooksCrossScope(scope, level): Playbook[] {
      // P6: base visibility gate on the cross-scope playbook read path.
      const visibility = visibilityWhereForScope(scope);
      const rows = db
        .prepare(
          // F6(d): canonical cross-scope ordering created_at ASC, id ASC (was
          // id DESC) so all three adapters agree (memory sorts by byCreatedAtThenId).
          `SELECT * FROM playbooks
           WHERE ${scopeWhereForLevel(scope, level)} AND status IN ('draft', 'active')
             AND ${visibility.clause}
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...scopeParamsForLevel(scope, level), ...visibility.params) as PlaybookRow[];
      return rows.map(rowToPlaybook);
    },
    searchPlaybooks(scope, query, options): SearchResult<Playbook>[] {
      const limit = options?.limit ?? 20;
      const activeOnly = options?.activeOnly ?? true;
      // P1: sanitize to literal FTS5 terms BEFORE the MATCH.
      const safeQuery = toSafeFtsQuery(query);
      if (!safeQuery) return [];
      const statusFilter = activeOnly
        ? `AND p.status NOT IN ('archived', 'deprecated')`
        : '';
      try {
        const rows = db
          .prepare(
            `SELECT p.*, bm25(playbooks_fts) AS raw_rank
             FROM playbooks_fts
             CROSS JOIN playbooks p ON playbooks_fts.rowid = p.id
             WHERE playbooks_fts MATCH ?
               AND ${searchScopeWhere('playbooks', scope)} ${statusFilter}
             ORDER BY bm25(playbooks_fts), p.id ASC
             LIMIT ?`,
          )
          .all(safeQuery, ...scopeValues(scope), limit) as Array<
          PlaybookRow & { raw_rank: number | null }
        >;
        // P2: rank is a real (0,1] bm25-normalized score, higher=better (was the
        // array index, which violated the (0,1] + higher=better contract and made
        // the top hit rank 0). Rows are already bm25 ASC (best first), id ASC.
        return rows.map((row) => ({ item: rowToPlaybook(row), rank: normalizeBm25Rank(row.raw_rank) }));
      } catch {
        return [];
      }
    },
    searchPlaybooksCrossScope(scope, level, query, options): SearchResult<Playbook>[] {
      const limit = options?.limit ?? 20;
      const activeOnly = options?.activeOnly ?? true;
      const safeQuery = toSafeFtsQuery(query);
      if (!safeQuery) return [];
      const statusFilter = activeOnly
        ? `AND p.status NOT IN ('archived', 'deprecated')`
        : '';
      // P6: base visibility gate on the cross-scope playbook search path.
      const visibility = visibilityWhereForScope(scope, 'p');
      try {
        const rows = db
          .prepare(
            `SELECT p.*, bm25(playbooks_fts) AS raw_rank
             FROM playbooks_fts
             CROSS JOIN playbooks p ON playbooks_fts.rowid = p.id
             WHERE playbooks_fts MATCH ?
               AND ${searchScopeWhere('playbooks', scope, level, 'p')} ${statusFilter}
               AND ${visibility.clause}
             ORDER BY bm25(playbooks_fts), p.id ASC
             LIMIT ?`,
          )
          .all(
            safeQuery,
            ...scopeParamsForLevel(scope, level),
            ...visibility.params,
            limit,
          ) as Array<PlaybookRow & { raw_rank: number | null }>;
        return rows.map((row) => ({ item: rowToPlaybook(row), rank: normalizeBm25Rank(row.raw_rank) }));
      } catch {
        return [];
      }
    },
    updatePlaybook(id, patch): Playbook | null {
      const before = this.getPlaybookById(id);
      const sets: string[] = [];
      const values: unknown[] = [];
      if (patch.title != null) { sets.push('title = ?'); values.push(patch.title); }
      if (patch.description != null) { sets.push('description = ?'); values.push(patch.description); }
      if (patch.instructions != null) { sets.push('instructions = ?'); values.push(patch.instructions); }
      if (patch.references != null) { sets.push('references_json = ?'); values.push(serializeStringArray(patch.references)); }
      if (patch.templates != null) { sets.push('templates = ?'); values.push(serializeStringArray(patch.templates)); }
      if (patch.scripts != null) { sets.push('scripts = ?'); values.push(serializeStringArray(patch.scripts)); }
      if (patch.assets != null) { sets.push('assets = ?'); values.push(serializeStringArray(patch.assets)); }
      if (patch.tags != null) { sets.push('tags = ?'); values.push(serializeStringArray(patch.tags)); }
      if (patch.rationale !== undefined) { sets.push('rationale = ?'); values.push(patch.rationale); }
      if (patch.status != null) { sets.push('status = ?'); values.push(patch.status); }
      if (sets.length === 0) return this.getPlaybookById(id);
      sets.push('updated_at = ?');
      values.push(nowSeconds());
      values.push(id);
      return atomic(() => {
      db.prepare(`UPDATE playbooks SET ${sets.join(', ')} WHERE id = ?`).run(...values);
      const after = this.getPlaybookById(id);
      if (before && after) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.source_session_id,
          entity_kind: 'playbook',
          entity_id: String(after.id),
          event_type: 'playbook.updated',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            patch: cloneValue(patch as Record<string, unknown>),
          },
          created_at: after.updated_at,
        });
      }
      return after;
      });
    },
    recordPlaybookUse(id: number): void {
      atomic(() => {
      const before = this.getPlaybookById(id);
      const usedAt = nowSeconds();
      db.prepare('UPDATE playbooks SET use_count = use_count + 1, last_used_at = ? WHERE id = ?').run(usedAt, id);
      const after = this.getPlaybookById(id);
      if (before && after) {
        insertMemoryEventInternal({
          ...normalizeScope(after),
          session_id: after.source_session_id,
          entity_kind: 'playbook',
          entity_id: String(after.id),
          event_type: 'playbook.used',
          payload: {
            before: cloneValue(before),
            after: cloneValue(after),
            refs: {
              use_count: after.use_count,
            },
          },
          created_at: usedAt,
        });
      }
      });
    },
    insertPlaybookRevision(input: NewPlaybookRevision): PlaybookRevision {
      const playbook = this.getPlaybookById(input.playbook_id);
      if (!playbook) {
        throw new Error(`Playbook ${input.playbook_id} not found`);
      }
      const now = nowSeconds();
      return atomic(() => {
      const result = db
        .prepare(
          `INSERT INTO playbook_revisions
            (tenant_id, system_id, workspace_id, collaboration_id, scope_id, playbook_id, instructions, revision_reason, source_session_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          playbook.tenant_id, playbook.system_id, playbook.workspace_id, playbook.collaboration_id, playbook.scope_id,
          input.playbook_id, input.instructions, input.revision_reason,
          input.source_session_id ?? null, input.created_at ?? now,
        );
      const row = db.prepare('SELECT * FROM playbook_revisions WHERE id = ?').get(Number(result.lastInsertRowid)) as PlaybookRevision;
      const revision = rowToPlaybookRevision(row);
      // D1: a revision mutates the parent playbook (revision_count, updated_at).
      // Bump both so the after-snapshot matches the live playbook.
      db.prepare('UPDATE playbooks SET revision_count = revision_count + 1, updated_at = ? WHERE id = ?')
        .run(revision.created_at, input.playbook_id);
      insertMemoryEventInternal({
        ...normalizeScope(revision),
        session_id: revision.source_session_id,
        entity_kind: 'playbook_revision',
        entity_id: String(revision.id),
        event_type: 'playbook.revised',
        payload: {
          after: cloneValue(revision),
          refs: {
            playbook_id: revision.playbook_id,
          },
        },
        created_at: revision.created_at,
      });
      // D1: emit a playbook after-snapshot (playbook.updated) so temporal replay
      // reconstructs the bumped revision_count/updated_at — foldTemporalState only
      // folds the `playbook` entity kind, not `playbook_revision`.
      const updatedPlaybook = this.getPlaybookById(input.playbook_id);
      if (updatedPlaybook) {
        insertMemoryEventInternal({
          ...normalizeScope(updatedPlaybook),
          session_id: updatedPlaybook.source_session_id,
          entity_kind: 'playbook',
          entity_id: String(updatedPlaybook.id),
          event_type: 'playbook.updated',
          payload: {
            after: cloneValue(updatedPlaybook),
            refs: {
              revision_id: revision.id,
              revision_count: updatedPlaybook.revision_count,
            },
          },
          created_at: updatedPlaybook.updated_at,
        });
      }
      return revision;
      });
    },
    getPlaybookRevisions(playbookId: number): PlaybookRevision[] {
      const rows = db
        .prepare('SELECT * FROM playbook_revisions WHERE playbook_id = ? ORDER BY created_at DESC')
        .all(playbookId) as PlaybookRevision[];
      return rows.map(rowToPlaybookRevision);
    },

    insertAssociation(input: NewAssociation): Association {
      const scope = normalizeScope(input);
      const now = nowSeconds();
      return atomic(() => {
      let result: Database.RunResult;
      try {
        result = db
          .prepare(
            `INSERT INTO associations
              (tenant_id, system_id, workspace_id, collaboration_id, scope_id,
               source_kind, source_id, target_kind, target_id, association_type, provenance, confidence, auto_generated, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            scope.tenant_id, scope.system_id, scope.workspace_id, scope.collaboration_id, scope.scope_id,
            input.source_kind, input.source_id, input.target_kind, input.target_id,
            input.association_type, input.provenance ?? 'inferred', input.confidence ?? 0.8,
            input.auto_generated ? 1 : 0, input.created_at ?? now,
          );
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE'
        ) {
          throw new UniqueConstraintError(
            `Association already exists: ${input.source_kind}:${input.source_id} -> ${input.target_kind}:${input.target_id} (${input.association_type})`,
            err,
          );
        }
        throw err;
      }
      const row = db.prepare('SELECT * FROM associations WHERE id = ?').get(Number(result.lastInsertRowid)) as any;
      const association = {
        ...row,
        collaboration_id: row.collaboration_id ?? row.workspace_id,
        visibility_class: row.visibility_class ?? 'private',
        provenance: row.provenance ?? 'inferred',
        auto_generated: row.auto_generated === 1,
      };
      insertMemoryEventInternal({
        ...scope,
        entity_kind: 'association',
        entity_id: String(association.id),
        event_type: 'association.created',
        payload: {
          after: cloneValue(association),
        },
        created_at: association.created_at,
      });
      return association;
      });
    },
    getAssociationById(id: number): Association | null {
      const row = db.prepare('SELECT * FROM associations WHERE id = ?').get(id) as any;
      if (!row) return null;
      return {
        ...row,
        collaboration_id: row.collaboration_id ?? row.workspace_id,
        auto_generated: row.auto_generated === 1,
      };
    },
    getAssociationsFrom(kind: AssociationTargetKind, id: number, scope) {
      const rows = db
        .prepare(`SELECT * FROM associations WHERE source_kind = ? AND source_id = ? AND ${SCOPE_WHERE} ORDER BY id DESC`)
        .all(kind, id, ...scopeValues(scope)) as any[];
      return rows.map((row) => ({
        ...row,
        collaboration_id: row.collaboration_id ?? row.workspace_id,
        auto_generated: row.auto_generated === 1,
      }));
    },
    getAssociationsTo(kind: AssociationTargetKind, id: number, scope) {
      const rows = db
        .prepare(`SELECT * FROM associations WHERE target_kind = ? AND target_id = ? AND ${SCOPE_WHERE} ORDER BY id DESC`)
        .all(kind, id, ...scopeValues(scope)) as any[];
      return rows.map((row) => ({
        ...row,
        collaboration_id: row.collaboration_id ?? row.workspace_id,
        auto_generated: row.auto_generated === 1,
      }));
    },
    listAssociations(scope) {
      const rows = db
        .prepare(`SELECT * FROM associations WHERE ${SCOPE_WHERE} ORDER BY id DESC`)
        .all(...scopeValues(scope)) as any[];
      return rows.map((row) => ({
        ...row,
        collaboration_id: row.collaboration_id ?? row.workspace_id,
        auto_generated: row.auto_generated === 1,
      }));
    },
    deleteAssociation(id: number): void {
      atomic(() => {
      const before = this.getAssociationById(id);
      db.prepare('DELETE FROM associations WHERE id = ?').run(id);
      if (before) {
        insertMemoryEventInternal({
          ...normalizeScope(before),
          entity_kind: 'association',
          entity_id: String(before.id),
          event_type: 'association.deleted',
          payload: {
            before: cloneValue(before),
          },
          created_at: nowSeconds(),
        });
      }
      });
    },

    insertMemoryEvent(input): MemoryEventRecord {
      return insertMemoryEventInternal(input);
    },

    listMemoryEvents(scope, query): TimelineResult {
      return listScopedMemoryEvents(scope, query);
    },

    listMemoryEventsCrossScope(scope, level, query): TimelineResult {
      return listScopedMemoryEventsCrossScope(scope, level, query);
    },

    getMemoryEventsByEntity(scope, entityKind, entityId, query): TimelineResult {
      return listScopedMemoryEvents(scope, {
        ...query,
        entityKind,
        entityId,
      });
    },

    getMemoryEventsBySession(scope, sessionId, query): TimelineResult {
      return listScopedMemoryEvents(scope, {
        ...query,
        sessionId,
      });
    },

    getSessionState: readSessionStateProjection,

    upsertSessionState(input): SessionStateProjection {
      return atomic(() => {
        const projection = writeSessionStateProjection(input);
        insertMemoryEventInternal({
          ...normalizeScope(projection),
          session_id: projection.session_id,
          entity_kind: 'session_state',
          entity_id: projection.session_id,
          event_type: 'session_state.updated',
          payload: {
            after: cloneValue(projection),
          },
          created_at: projection.updatedAt,
        });
        return projection;
      });
    },

    getTemporalWatermark: readTemporalWatermark,

    upsertTemporalWatermark: writeTemporalWatermark,

    insertSourceDocument(input: NewSourceDocument): SourceDocument {
      const n = normalizeScope(input);
      const createdAt = nowSeconds();
      return atomic(() => {
        const row = db
          .prepare(
            `INSERT INTO source_documents
              (tenant_id, system_id, workspace_id, collaboration_id, scope_id, title, content_hash,
               mime_type, url, metadata, status, fact_count, token_estimate, created_at, processed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)
             RETURNING *`,
          )
          .get(
            ...scopeValues(n),
            input.title,
            input.content_hash,
            input.mime_type ?? 'text/plain',
            input.url ?? null,
            JSON.stringify(input.metadata ?? {}),
            input.status ?? 'pending',
            input.token_estimate ?? 0,
            createdAt,
          ) as Record<string, unknown>;
        const doc = mapSourceDocumentRow(row);
        // Phase 2.2: source-document ingestion audit event (mirrors in-memory).
        insertMemoryEventInternal({
          ...n,
          entity_kind: 'source_document',
          entity_id: String(doc.id),
          event_type: 'source_document.created',
          payload: {
            after: cloneValue(doc),
          },
          created_at: doc.created_at,
        });
        return doc;
      });
    },

    getSourceDocumentById(id: number): SourceDocument | null {
      const row = db
        .prepare('SELECT * FROM source_documents WHERE id = ?')
        .get(id) as Record<string, unknown> | undefined;
      return row ? mapSourceDocumentRow(row) : null;
    },

    getSourceDocumentByHash(contentHash: string, scope): SourceDocument | null {
      const row = db
        .prepare(`SELECT * FROM source_documents WHERE content_hash = ? AND ${SCOPE_WHERE} LIMIT 1`)
        .get(contentHash, ...scopeValues(normalizeScope(scope))) as Record<string, unknown> | undefined;
      return row ? mapSourceDocumentRow(row) : null;
    },

    listSourceDocuments(scope, options?: PaginationOptions): PaginatedResult<SourceDocument> {
      const n = normalizeScope(scope);
      const limit = options?.limit ?? 50;
      const cursor = typeof options?.cursor === 'number' ? options.cursor : undefined;
      const params: unknown[] = [...scopeValues(n)];
      let where = SCOPE_WHERE;
      if (cursor != null) {
        where += ' AND id < ?';
        params.push(cursor);
      }
      params.push(limit + 1);
      const rows = db
        .prepare(`SELECT * FROM source_documents WHERE ${where} ORDER BY id DESC LIMIT ?`)
        .all(...params) as Array<Record<string, unknown>>;
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map(mapSourceDocumentRow);
      return { items, hasMore, nextCursor: hasMore && items.length > 0 ? items[items.length - 1].id : null };
    },

    updateSourceDocument(id: number, patch: { status?: SourceDocumentStatus; fact_count?: number; processed_at?: number | null }): SourceDocument | null {
      const setClauses: string[] = [];
      const values: unknown[] = [];
      if (patch.status !== undefined) { setClauses.push('status = ?'); values.push(patch.status); }
      if (patch.fact_count !== undefined) { setClauses.push('fact_count = ?'); values.push(patch.fact_count); }
      if (patch.processed_at !== undefined) { setClauses.push('processed_at = ?'); values.push(patch.processed_at); }
      if (setClauses.length === 0) return this.getSourceDocumentById(id);
      values.push(id);
      return atomic(() => {
        const before = this.getSourceDocumentById(id);
        const row = db
          .prepare(`UPDATE source_documents SET ${setClauses.join(', ')} WHERE id = ? RETURNING *`)
          .get(...values) as Record<string, unknown> | undefined;
        if (!row) return null;
        const doc = mapSourceDocumentRow(row);
        // Phase 2.2: source-document ingestion audit event (mirrors in-memory).
        insertMemoryEventInternal({
          ...normalizeScope(doc),
          entity_kind: 'source_document',
          entity_id: String(doc.id),
          event_type: 'source_document.updated',
          payload: {
            before: before ? cloneValue(before) : undefined,
            after: cloneValue(doc),
            patch: cloneValue(patch as Record<string, unknown>),
          },
          created_at: nowSeconds(),
        });
        return doc;
      });
    },

    getScopeConfig(scope, key): string | null {
      const row = db
        .prepare(
          `SELECT config_value
           FROM scope_config
           WHERE ${SCOPE_WHERE} AND config_key = ?`,
        )
        .get(...scopeValues(scope), key) as { config_value: string } | undefined;
      return row?.config_value ?? null;
    },

    setScopeConfig(scope, key, value): void {
      const sv = scopeValues(scope);
      const now = nowSeconds();
      const updated = db
        .prepare(
          `UPDATE scope_config
           SET config_value = ?,
               updated_at = ?
           WHERE ${SCOPE_WHERE} AND config_key = ?`,
        )
        .run(value, now, ...sv, key);
      if (updated.changes > 0) {
        return;
      }
      db.prepare(
        `INSERT INTO scope_config (
           tenant_id,
           system_id,
           workspace_id,
           collaboration_id,
           scope_id,
           config_key,
           config_value,
           created_at,
           updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(...sv, key, value, now, now);
    },

    // ────── Context governance persistence ──────

    getGovernanceState(scope): PersistedGovernanceState | null {
      const sv = scopeValues(scope);
      const contractRows = db
        .prepare(
          `SELECT name, is_default, is_deleted, contract_json
           FROM context_contracts
           WHERE ${SCOPE_WHERE}`,
        )
        .all(...sv) as Array<{
          name: string | null;
          is_default: number;
          is_deleted: number;
          contract_json: string | null;
        }>;
      const invariantRows = db
        .prepare(
          `SELECT invariant_id, title, instruction, severity, scope_level, is_deleted
           FROM context_invariants
           WHERE ${SCOPE_WHERE}`,
        )
        .all(...sv) as Array<{
          invariant_id: string;
          title: string | null;
          instruction: string | null;
          severity: string | null;
          scope_level: string | null;
          is_deleted: number;
        }>;
      const policyRow = db
        .prepare(`SELECT policy_json FROM context_escalation_policies WHERE ${SCOPE_WHERE}`)
        .get(...sv) as { policy_json: string } | undefined;

      if (contractRows.length === 0 && invariantRows.length === 0 && !policyRow) {
        return null;
      }

      let defaultContract: PersistedGovernanceState['defaultContract'] = null;
      const namedContracts: Record<string, ContextContract> = {};
      const deletedContractNames: string[] = [];
      for (const row of contractRows) {
        if (row.is_default) {
          defaultContract = row.is_deleted
            ? { state: 'cleared' }
            : {
                state: 'set',
                contract: JSON.parse(row.contract_json!) as ContextContract,
              };
        } else if (row.is_deleted) {
          if (row.name) {
            deletedContractNames.push(row.name);
          }
        } else {
          namedContracts[row.name!] = JSON.parse(row.contract_json!) as ContextContract;
        }
      }

      const invariants: ContextInvariant[] = [];
      const deletedInvariantIds: string[] = [];
      for (const row of invariantRows) {
        if (row.is_deleted) {
          deletedInvariantIds.push(row.invariant_id);
          continue;
        }
        invariants.push({
          id: row.invariant_id,
          title: row.title!,
          instruction: row.instruction!,
          severity: row.severity as ContextInvariant['severity'],
          scopeLevel: row.scope_level as ContextInvariant['scopeLevel'],
        });
      }

      return {
        defaultContract,
        namedContracts,
        deletedContractNames,
        invariants,
        deletedInvariantIds,
        escalationPolicy: policyRow ? JSON.parse(policyRow.policy_json) : null,
      };
    },

    upsertDefaultContextContract(scope, contract) {
      // Phase 2.2: governance upsert + audit event are atomic. Governance is a
      // last-writer-wins config store (authoritative state is getGovernanceState);
      // the event is an audit trail, not a temporal-replay source.
      atomic(() => {
      const sv = scopeValues(scope);
      const now = nowSeconds();
      const isDeleted = contract == null ? 1 : 0;
      const contractJson = contract == null ? null : JSON.stringify(contract);
      const updated = db
        .prepare(
          `UPDATE context_contracts
           SET name = NULL,
               is_default = 1,
               is_deleted = ?,
               contract_json = ?,
               updated_at = ?
           WHERE ${SCOPE_WHERE} AND is_default = 1`,
        )
        .run(isDeleted, contractJson, now, ...sv);
      if (updated.changes === 0) {
        db.prepare(
          `INSERT INTO context_contracts (
             tenant_id,
             system_id,
             workspace_id,
             collaboration_id,
             scope_id,
             name,
             is_default,
             is_deleted,
             contract_json,
             created_at,
             updated_at
           )
           VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?, ?, ?)`,
        ).run(...sv, isDeleted, contractJson, now, now);
      }
      insertMemoryEventInternal({
        ...normalizeScope(scope),
        entity_kind: 'context_contract',
        entity_id: '__default__',
        event_type: contract == null ? 'context_contract.deleted' : 'context_contract.set',
        payload: {
          after: contract == null
            ? { state: 'cleared' }
            : { state: 'set', contract: cloneValue(contract) },
          refs: { name: null, isDefault: true },
        },
        created_at: now,
      });
      });
    },

    upsertNamedContextContract(scope, name, contract) {
      atomic(() => {
      const sv = scopeValues(scope);
      const now = nowSeconds();
      const contractJson = JSON.stringify(contract);
      const updated = db
        .prepare(
          `UPDATE context_contracts
           SET is_default = 0,
               is_deleted = 0,
               contract_json = ?,
               updated_at = ?
           WHERE ${SCOPE_WHERE} AND is_default = 0 AND name = ?`,
        )
        .run(contractJson, now, ...sv, name);
      if (updated.changes === 0) {
        db.prepare(
          `INSERT INTO context_contracts (
             tenant_id,
             system_id,
             workspace_id,
             collaboration_id,
             scope_id,
             name,
             is_default,
             is_deleted,
             contract_json,
             created_at,
             updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
        ).run(...sv, name, contractJson, now, now);
      }
      insertMemoryEventInternal({
        ...normalizeScope(scope),
        entity_kind: 'context_contract',
        entity_id: name,
        event_type: 'context_contract.set',
        payload: {
          after: cloneValue(contract),
          refs: { name, isDefault: false },
        },
        created_at: now,
      });
      });
    },

    deleteNamedContextContract(scope, name): boolean {
      return atomic(() => {
      const sv = scopeValues(scope);
      const now = nowSeconds();
      const existing = db
        .prepare(
          `SELECT is_deleted
           FROM context_contracts
           WHERE ${SCOPE_WHERE} AND is_default = 0 AND name = ?`,
        )
        .get(...sv, name) as { is_deleted: number } | undefined;
      let existed: boolean;
      if (existing) {
        db.prepare(
          `UPDATE context_contracts
           SET is_deleted = 1,
               contract_json = NULL,
               updated_at = ?
           WHERE ${SCOPE_WHERE} AND is_default = 0 AND name = ?`,
        ).run(now, ...sv, name);
        existed = existing.is_deleted === 0;
      } else {
        db.prepare(
          `INSERT INTO context_contracts (
             tenant_id,
             system_id,
             workspace_id,
             collaboration_id,
             scope_id,
             name,
             is_default,
             is_deleted,
             contract_json,
             created_at,
             updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, 0, 1, NULL, ?, ?)`,
        ).run(...sv, name, now, now);
        existed = false;
      }
      insertMemoryEventInternal({
        ...normalizeScope(scope),
        entity_kind: 'context_contract',
        entity_id: name,
        event_type: 'context_contract.deleted',
        payload: {
          refs: { name, isDefault: false, existed },
        },
        created_at: now,
      });
      return existed;
      });
    },

    upsertContextInvariant(scope, invariant) {
      atomic(() => {
      const sv = scopeValues(scope);
      const now = nowSeconds();
      const updated = db
        .prepare(
          `UPDATE context_invariants
           SET title = ?,
               instruction = ?,
               severity = ?,
               scope_level = ?,
               is_deleted = 0,
               updated_at = ?
           WHERE ${SCOPE_WHERE} AND invariant_id = ?`,
        )
        .run(
          invariant.title,
          invariant.instruction,
          invariant.severity ?? null,
          invariant.scopeLevel ?? null,
          now,
          ...sv,
          invariant.id,
        );
      if (updated.changes === 0) {
        db.prepare(
          `INSERT INTO context_invariants (
             tenant_id,
             system_id,
             workspace_id,
             collaboration_id,
             scope_id,
             invariant_id,
             title,
             instruction,
             severity,
             scope_level,
             is_deleted,
             created_at,
             updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        ).run(
          ...sv,
          invariant.id,
          invariant.title,
          invariant.instruction,
          invariant.severity ?? null,
          invariant.scopeLevel ?? null,
          now,
          now,
        );
      }
      insertMemoryEventInternal({
        ...normalizeScope(scope),
        entity_kind: 'context_invariant',
        entity_id: invariant.id,
        event_type: 'context_invariant.set',
        payload: {
          after: cloneValue(invariant),
        },
        created_at: now,
      });
      });
    },

    deleteContextInvariant(scope, invariantId): boolean {
      return atomic(() => {
      const sv = scopeValues(scope);
      const now = nowSeconds();
      const existing = db
        .prepare(
          `SELECT is_deleted
           FROM context_invariants
           WHERE ${SCOPE_WHERE} AND invariant_id = ?`,
        )
        .get(...sv, invariantId) as { is_deleted: number } | undefined;
      let existed: boolean;
      if (existing) {
        db.prepare(
          `UPDATE context_invariants
           SET title = NULL,
               instruction = NULL,
               severity = NULL,
               scope_level = NULL,
               is_deleted = 1,
               updated_at = ?
           WHERE ${SCOPE_WHERE} AND invariant_id = ?`,
        ).run(now, ...sv, invariantId);
        existed = existing.is_deleted === 0;
      } else {
        db.prepare(
          `INSERT INTO context_invariants (
             tenant_id,
             system_id,
             workspace_id,
             collaboration_id,
             scope_id,
             invariant_id,
             title,
             instruction,
             severity,
             scope_level,
             is_deleted,
             created_at,
             updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 1, ?, ?)`,
        ).run(...sv, invariantId, now, now);
        existed = false;
      }
      insertMemoryEventInternal({
        ...normalizeScope(scope),
        entity_kind: 'context_invariant',
        entity_id: invariantId,
        event_type: 'context_invariant.deleted',
        payload: {
          refs: { invariantId, existed },
        },
        created_at: now,
      });
      return existed;
      });
    },

    upsertContextEscalationPolicy(scope, policy) {
      atomic(() => {
      const sv = scopeValues(scope);
      const now = nowSeconds();
      db.prepare(
        `INSERT INTO context_escalation_policies (tenant_id, system_id, workspace_id, collaboration_id, scope_id, policy_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, system_id, workspace_id, collaboration_id, scope_id)
         DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
      ).run(...sv, JSON.stringify(policy), now, now);
      insertMemoryEventInternal({
        ...normalizeScope(scope),
        entity_kind: 'context_escalation_policy',
        entity_id: '__policy__',
        event_type: 'context_escalation_policy.set',
        payload: {
          after: cloneValue(policy),
        },
        created_at: now,
      });
      });
    },

    transaction<T>(fn: () => T): T {
      return db.transaction(fn)();
    },

    close(): void {
      db.close();
    },
  };
}
