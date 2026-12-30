import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

import type Database from 'better-sqlite3';

import type { BeliefProgram } from '../../contracts/belief.js';
import type { EmbeddingAdapter } from '../../contracts/embedding.js';
import {
  normalizeScope,
  scopeValues,
  type MemoryScope,
  type ScopeLevel,
} from '../../contracts/identity.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type {
  MemoryEventRecord,
  MemoryEventType,
  NewMemoryEventRecord,
  ResolvedCut,
  TemporalId,
  TemporalProjectionWatermark,
} from '../../contracts/temporal.js';
import type {
  KnowledgeMemory,
  PaginatedResult,
  SearchOptions,
  SearchResult,
  Turn,
} from '../../contracts/types.js';
import { run } from '../../core/belief/program.js';
import { retirement } from '../../core/belief/retire.js';
import { emitMemoryEvent, type TelemetryOptions } from '../../core/telemetry.js';
import { nowSeconds } from '../../core/validation.js';
import type { TextHit } from '../shared/best-texts.js';
import { SCOPE_WHERE } from '../shared/conditions.js';
import {
  ASSOCIATIONS,
  eventRow,
  EVENTS,
  FACTS,
  factsBy,
  find,
  insertFacts,
  methodsOf,
  patchFacts,
  PLAYBOOKS,
  READS,
  readWatermark,
  retireFact,
  shownTo,
  SUMMARIES,
  TURNS,
  UNLOGGED_WRITES,
  WORK_ITEMS,
  WRITES,
  type Operation,
  type Table,
} from '../shared/domain/index.js';
import { fromColumns } from '../shared/domain/sql.js';
import { boundedLimit } from '../shared/input.js';
import { answersFrom } from '../shared/ranks.js';
import { lastUpTo, madeAfter, record, wholeChange } from '../shared/recorder.js';
import type { Change, PlacedEvent } from '../shared/recorder.js';
import { resolveSearchOptions } from '../shared/search.js';
import type { WordKind } from '../shared/shelves.js';
import { signWith } from '../shared/sign.js';
import { wordsBehind } from '../shared/withdrawn.js';
import { createBeliefStore, type MemoryHead } from './belief.js';
import { createSQLiteEmbeddingAdapter } from './embeddings.js';
import { createRankReader } from './ranks.js';
import { createSQLiteSchema, lacksLateChanges, SCOPE, secretOf } from './schema.js';
import { createTableStore, imageLeftBy } from './tables.js';
import { createUpgrade } from './upgrade.js';
import { createUpkeepReader } from './upkeep.js';
import { createWordIndex, type Wanted } from './words.js';

const require = createRequire(import.meta.url);

/** Up to this many turns, a scope lists its rows before a newest-first word lookup. */
const SMALL_SCOPE_ROWS = 20_000;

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

/** At least one word of every group. */
const everyGroup = (groups: string[][]): string =>
  groups
    .map((group) => `(${group.map((word) => `"${word.replaceAll('"', '')}"`).join(' OR ')})`)
    .join(' AND ');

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
  // Each statement is prepared once, so what one caller sets on it, as with pluck(), holds for all.
  const prepared = new Map<string, Database.Statement>();
  db.prepare = ((sql: string) => {
    const known = prepared.get(sql) ?? BetterSqlite3.prototype.prepare.call(db, sql);
    prepared.set(sql, known);
    return known;
  }) as typeof db.prepare;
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
  //
  // IMMEDIATE takes the write lock before the first read. A transaction that reads
  // first cannot wait for another process once it writes; it fails with "database is
  // locked".
  function atomic<T>(fn: () => T): T {
    if (!db.inTransaction) {
      upgrade.prepare();
      marks.clear();
    }
    return db.transaction(fn).immediate();
  }
  /** By tenant, what marks the events of the transaction that is running. */
  const marks = new Map<string, string>();

  const storedWatermark = (name = 'temporal') => read(() => readWatermark(name));

  const storedHead = (tenantId: string): MemoryHead | undefined =>
    db.prepare('SELECT * FROM memory_head WHERE tenant_id = ?').get(tenantId) as
      | MemoryHead
      | undefined;

  /** Where the tenant is in the log. After an upgrade there is no row until its first write. */
  function readHead(tenantId: string): MemoryHead {
    const head = storedHead(tenantId);
    if (head) return head;
    const { last } = db
      .prepare('SELECT MAX(event_id) AS last FROM memory_event_log WHERE tenant_id = ?')
      .get(tenantId) as { last: number | null };
    return {
      last_event_id: last ?? 0,
      last_recorded_at: 0,
      last_ruling_id: 0,
      cutover_event_id: last,
      cutover_at: null,
      upgrade_cursor: last === null ? null : 'facts 0',
    };
  }

  /** The same for a write, which needs the row. */
  function openHead(tenantId: string): MemoryHead {
    const stored = storedHead(tenantId);
    if (stored) return stored;
    const head = readHead(tenantId);
    db.prepare(
      `INSERT INTO memory_head (tenant_id, last_event_id, cutover_event_id, upgrade_cursor)
       VALUES (?, ?, ?, ?)`,
    ).run(tenantId, head.last_event_id, head.cutover_event_id, head.upgrade_cursor);
    return head;
  }

  function list<Row, Item>(
    toItem: (row: Row) => Item,
    sql: string,
    ...params: unknown[]
  ): Item[] {
    return (db.prepare(sql).all(...params) as Row[]).map(toItem);
  }

  /** Adds events to the log and gives their ids. `before` holds the ids that stand for a `payload.before`. */
  function append(inputs: NewMemoryEventRecord[], before: Array<number | null> = []): number[] {
    return atomic(() => {
      const now = nowSeconds();
      const heads = new Map<string, MemoryHead>();
      let recordedAt = now;
      const ids = inputs.map((input, i) => {
        const scope = normalizeScope(input);
        const head = heads.get(scope.tenant_id) ?? openHead(scope.tenant_id);
        const mark = marks.get(scope.tenant_id) ?? madeAfter(head.last_event_id);
        marks.set(scope.tenant_id, mark);
        recordedAt = Math.max(head.last_recorded_at, now);
        const row = { ...eventRow(input, mark), recorded_at: recordedAt };
        const { lastInsertRowid } = insertRow(EVENTS, row, {
          before_event_id: before[i] ?? null,
        });
        const id = Number(lastInsertRowid);
        heads.set(scope.tenant_id, {
          ...head,
          last_event_id: id,
          last_recorded_at: recordedAt,
        });
        return id;
      });
      for (const [tenantId, head] of heads) {
        db.prepare(
          'UPDATE memory_head SET last_event_id = ?, last_recorded_at = ? WHERE tenant_id = ?',
        ).run(head.last_event_id, head.last_recorded_at, tenantId);
      }
      const last = inputs.at(-1);
      if (last) {
        // A snapshot is cut at this time, so a backdated event must not move it back, nor may
        // the belief rows that follow a change which its caller dated ahead.
        const updatedAt = Math.max(last.created_at ?? now, recordedAt);
        db.prepare(
          `INSERT INTO projection_watermarks
             (projection_name, last_event_id, updated_at, cutover_at)
           VALUES ('temporal', ?, ?, ?)
           ON CONFLICT(projection_name) DO UPDATE SET
             last_event_id = excluded.last_event_id,
             updated_at = MAX(excluded.updated_at, IIF(?, updated_at, 0)),
             cutover_at = COALESCE(cutover_at, excluded.cutover_at)`,
        ).run(ids.at(-1), updatedAt, updatedAt, last.entity_kind === 'belief' ? 1 : 0);
        upgrade.step(last, heads.get(last.tenant_id)!.upgrade_cursor);
      }
      return ids;
    });
  }

  const LAST_IMAGES = `SELECT thing.key AS place, event_id, payload -> '$.after' AS after
    FROM json_each(?) AS thing
    CROSS JOIN memory_event_log ON event_id = (
      SELECT event_id FROM memory_event_log
      WHERE ${[...SCOPE.split(', '), 'entity_kind', 'entity_id']
        .map((column, i) => `${column} = thing.value ->> ${i}`)
        .join(' AND ')}
      ORDER BY event_id DESC LIMIT 1
    )`;

  /** Logs changes. If the last event of a thing shows what it was before, its id stands for that. */
  function log(changes: Change[]): number[] {
    const events = changes.map(record);
    const changed = events.filter(({ payload }) => payload.before && payload.after);
    const things = changed.map((event) => [
      ...scopeValues(event),
      event.entity_kind,
      event.entity_id,
    ]);
    const images = (
      things.length > 0 ? db.prepare(LAST_IMAGES).all(JSON.stringify(things)) : []
    ) as Array<{
      place: number;
      event_id: number;
      after: string;
    }>;
    const last = new Map(images.map((image) => [changed[image.place], image]));
    const before = events.map((event) => {
      const { payload } = event;
      const known = last.get(event);
      if (!known) return null;
      const { event_id: id, after } = known;
      const image =
        'source_event_id' in (payload.before as object)
          ? JSON.stringify(imageLeftBy(id, after))
          : after;
      if (image !== JSON.stringify(payload.before)) return null;
      delete payload.before;
      return id;
    });
    return append(events, before);
  }

  const { answer, conditionFor, insertRow, using } = createTableStore(db, log);
  const read = <T>(operation: () => Operation<T>): T => run(operation(), answer);
  const write = <T>(operation: () => Operation<T>): T => atomic(() => read(operation));
  /** The cut after the change that an event of the tenant is part of: this one, or the last up to it. */
  function cutAfter(
    event: TemporalId | number,
    tenantId: string,
    own = lastUpTo('@tenantId', 'CAST(@event AS INTEGER)'),
  ): ResolvedCut {
    const placed =
      'SELECT event_id, entity_kind, causation_id, recorded_at FROM memory_event_log WHERE';
    const last = db.prepare(`${placed} event_id = ${own}`).get({ tenantId, event }) as
      | (PlacedEvent & { recorded_at: number | null })
      | undefined;
    // What has no time was written before changes were marked.
    if (!last || last.recorded_at === null) return wholeChange(last ? [last] : []);
    const onwards = db.prepare(
      `${placed} tenant_id = ? AND (recorded_at, event_id) >= (?, ?)
       ORDER BY recorded_at, event_id`,
    );
    const events = onwards.iterate(tenantId, last.recorded_at, last.event_id);
    return wholeChange(events as Iterable<PlacedEvent>);
  }

  function resolveCut(
    scope: Parameters<typeof normalizeScope>[0],
    at: number | { event: TemporalId },
  ): ResolvedCut {
    const { tenant_id: tenantId } = normalizeScope(scope);
    if (typeof at !== 'number') return cutAfter(at.event, tenantId);
    const head = readHead(tenantId);
    const isOver = at < Math.max(nowSeconds(), head.last_recorded_at);
    // Asked before the log is read, or a commit in between would be missed.
    const closed = isOver && (at < head.last_recorded_at || !isBeingWritten());

    // Events from before the upgrade have no time of recording.
    const cutover = head.cutover_event_id ?? 0;
    const firstOf = (query: string, ...params: unknown[]): number | undefined =>
      db
        .prepare(
          `SELECT event_id FROM memory_event_log
           WHERE tenant_id = ? AND event_id > ? AND ${query} LIMIT 1`,
        )
        .pluck()
        .get(tenantId, ...params) as number | undefined;
    const last =
      firstOf('recorded_at <= ? ORDER BY recorded_at DESC, event_id DESC', cutover, at) ?? 0;
    const next = firstOf('recorded_at > ? ORDER BY recorded_at ASC, event_id ASC', cutover, at);
    // What lies in between was written by an older version, before the upgrade or beside this one.
    const undated =
      firstOf(
        'recorded_at IS NULL AND event_id < ? ORDER BY event_id DESC',
        Math.max(last, cutover),
        next ?? Number.MAX_SAFE_INTEGER,
      ) ?? (last < cutover ? cutover : undefined);

    const whole = cutAfter(last, tenantId, '@event');
    const cut = {
      ...whole,
      closed,
      exact: closed && undated === undefined && whole.exact,
    };
    let reason: string | undefined;
    if (!isOver) reason = 'this second is not over yet';
    else if (undated !== undefined)
      reason = 'a version that kept no time of recording wrote here';
    else if (!closed) reason = 'another process has not finished writing yet';
    return {
      ...cut,
      ...(undated !== undefined && { undatedThrough: String(undated) }),
      ...(reason && { reason }),
    };
  }

  /** Whether another connection holds a transaction, whose events would have the time of their writing. */
  function isBeingWritten(): boolean {
    if (db.inTransaction) return false;
    const patience = db.pragma('busy_timeout', { simple: true });
    db.pragma('busy_timeout = 0');
    try {
      db.transaction(() => undefined).immediate();
      return false;
    } catch (error) {
      return (error as { code?: string }).code?.startsWith('SQLITE_BUSY') ?? false;
    } finally {
      db.pragma(`busy_timeout = ${patience}`);
    }
  }

  function searched(
    kind: WordKind,
    scope: MemoryScope,
    query: string,
    limit: number,
    wanted: Wanted,
    level?: ScopeLevel,
    options?: SearchOptions,
  ): TextHit[] {
    const startedAt = Date.now();
    const { hits, wordsLeftOut } = words.search(
      kind,
      query,
      limit,
      wanted,
      scope,
      level,
      options,
    );
    emitMemoryEvent('search', scope, telemetry, Date.now() - startedAt, {
      entity: kind === 'fact' ? 'knowledge' : 'turns',
      query,
      resultCount: hits.length,
      ...(wordsLeftOut > 0 && { wordsLeftOut }),
      ...(level && { scopeLevel: level }),
    });
    return hits;
  }

  function searchFacts(
    scope: MemoryScope,
    query: string,
    options: SearchOptions | undefined,
    level?: ScopeLevel,
  ): SearchResult<KnowledgeMemory>[] {
    const resolved = resolveSearchOptions(options);
    const wanted = conditionFor(FACTS, { tests: shownTo(resolved) });
    const hits = searched('fact', scope, query, resolved.limit, wanted, level, resolved);
    if (!hits.length) return [];
    const rows = read(() => factsBy(hits.map(({ id }) => id)));
    const facts = new Map(rows.map((fact) => [fact.id, fact]));
    return hits.map(({ id, rank }) => ({ item: facts.get(id)!, rank }));
  }

  let share = { scope: '', mine: 0, all: 0 };
  /** How many of all turns are in a scope. One question looks up many words, so the last count is kept. */
  function shareOf(scope: MemoryScope): typeof share {
    const { all } = db.prepare('SELECT coalesce(max(id), 0) AS "all" FROM turns').get() as {
      all: number;
    };
    const key = JSON.stringify(scopeValues(scope));
    if (key === share.scope && all === share.all) return share;
    const { mine } = db
      .prepare(
        `SELECT count(*) AS mine
         FROM (SELECT 1 FROM turns WHERE ${SCOPE_WHERE} LIMIT ${SMALL_SCOPE_ROWS + 1})`,
      )
      .get(...scopeValues(scope)) as { mine: number };
    share = { scope: key, mine, all };
    return share;
  }

  /** Gives a file from before the event log an event for each thing that it holds. */
  function bootstrapTemporalCutover(): void {
    if (storedWatermark()?.cutover_at != null) {
      return;
    }

    const cutoverAt = nowSeconds();
    const correlationId = 'temporal-cutover-v1';
    atomic(() => {
      const existing = storedWatermark();
      if (existing?.cutover_at != null) return; // by another process, meanwhile
      const { begin } = db
        .prepare('SELECT MIN(created_at) AS begin FROM memory_event_log')
        .get() as {
        begin: number | null;
      };
      const cutover = {
        projection_name: 'temporal',
        last_event_id: existing?.last_event_id ?? 0,
        updated_at: cutoverAt,
        cutover_at: begin ?? cutoverAt,
      };
      read(() => UNLOGGED_WRITES.upsertTemporalWatermark(cutover));

      /** Writes an event for each row that the log does not know yet. */
      const seed = <T extends object>(table: Table<T>, type: MemoryEventType): void => {
        const rows = list(
          (row: object) => fromColumns(table, row),
          `SELECT * FROM ${table.name} WHERE CAST(id AS TEXT) NOT IN (
             SELECT entity_id FROM memory_event_log WHERE event_type IN (?, ?)
           ) ORDER BY created_at ASC, id ASC`,
          type,
          type.replace('seeded', 'created'),
        );
        const events = rows.map((after) => record({ type, after, at: cutoverAt }));
        append(events.map((event) => ({ ...event, correlation_id: correlationId })));
      };
      seed(TURNS, 'turn.seeded');
      seed(SUMMARIES, 'working_memory.seeded');
      seed(FACTS, 'knowledge.seeded');
      seed(WORK_ITEMS, 'work_item.seeded');
      seed(ASSOCIATIONS, 'association.seeded');
      seed(PLAYBOOKS, 'playbook.seeded');

      // A tenant whose log was complete keeps its past; for the others it begins now.
      db.prepare(
        `UPDATE memory_head SET cutover_event_id = last_event_id, upgrade_cursor = 'facts 0',
         cutover_at = CASE WHEN EXISTS (
           SELECT 1 FROM memory_event_log e
           WHERE e.tenant_id = memory_head.tenant_id AND correlation_id = ? AND created_at = ?
         ) THEN ? END`,
      ).run(correlationId, cutoverAt, cutoverAt);
    });
  }

  const beliefs = createBeliefStore(db, {
    openHead,
    readHead,
    append,
    insertFact: (row) => read(() => insertFacts([row]))[0],
    readFacts: (ids) => read(() => factsBy(ids)),
    patchFacts: (facts, patchOf) => read(() => patchFacts(facts, patchOf)),
    holding: (...asked) => words.everywhere(...asked),
  });
  const words = createWordIndex(db);
  const ranks = createRankReader(db, words);
  const upgrade = createUpgrade(db, {
    atomic,
    openHead,
    readHead,
    runProgram: beliefs.run,
    words,
  });

  bootstrapTemporalCutover();

  return {
    ...methodsOf({ ...READS, ...UNLOGGED_WRITES }, read),
    ...methodsOf(WRITES, write),
    ...createUpkeepReader(list, using),

    searchTurns(scope, query, options): SearchResult<Turn>[] {
      const { limit, activeOnly } = resolveSearchOptions(options);
      const wanted = activeOnly
        ? { clause: 'archived_at IS NULL', params: [], index: using('idx_turns_active') }
        : { clause: '1', params: [] };
      return searched('turn', scope, query, limit, wanted).map(({ id, rank }) => ({
        item: this.getTurnById(id)!,
        rank,
      }));
    },

    findTurnsByWords(scope, { groups, limit, endAt, role }): Turn[] {
      boundedLimit(limit);
      if (groups.length === 0 || groups.some((group) => group.length === 0)) return [];
      // Reading matches from the newest on ends after `limit` rows, unless other scopes own
      // most of them. Only a small scope in a much larger database lists its own rows first.
      const { mine, all } = shareOf(scope);
      if (mine === 0) return [];
      const inScope =
        mine <= SMALL_SCOPE_ROWS && mine * 10 < all
          ? `+turns_fts.rowid IN (SELECT id FROM turns WHERE ${SCOPE_WHERE})`
          : SCOPE_WHERE.replace(/(\w+) = \?/g, 'turns.$1 = ?');
      return list(
        (row: object) => fromColumns(TURNS, row),
        `SELECT turns.*
           FROM turns_fts
           CROSS JOIN turns ON turns_fts.rowid = turns.id
           WHERE turns_fts MATCH ? AND ${inScope}
             AND turns.created_at <= ? AND (? IS NULL OR turns.role = ?)
           ORDER BY turns_fts.rowid DESC
           LIMIT ?`,
        everyGroup(groups),
        ...scopeValues(scope),
        endAt ?? Number.MAX_SAFE_INTEGER,
        role ?? null,
        role ?? null,
        limit,
      );
    },

    findRulings: (scope, keys) => beliefs.rulings(scope, keys),

    searchKnowledge: (scope, query, options) => searchFacts(scope, query, options),

    searchKnowledgeCrossScope: (scope, level, query, options) =>
      searchFacts(scope, query, options, level),

    retireKnowledgeMemory(id, retiredAt = nowSeconds(), { reason = 'caller' } = {}): void {
      const retire = (): void => {
        const fact = read(() => retireFact(id, retiredAt, reason));
        if (!fact || reason !== 'caller') return;
        const heard = wordsBehind(fact, this.listKnowledgeEvidenceForKnowledge(id));
        beliefs.run(() => retirement(fact, heard), fact);
      };
      const fact = this.getKnowledgeMemoryById(id);
      if (fact && reason === 'caller') upgrade.beforeRetiring(fact, retire);
      else atomic(retire);
    },

    insertMemoryEvent(input): MemoryEventRecord {
      return atomic(() => {
        const [id] = append([input]);
        const tests = [['event_id', '=', id]] as const;
        return read(() => find(EVENTS, { tests }))!;
      });
    },

    getTemporalWatermark(projectionName, scope): TemporalProjectionWatermark | null {
      const watermark = storedWatermark(projectionName);
      if (!scope || !watermark) return watermark;
      const head = readHead(normalizeScope(scope).tenant_id);
      if (head.last_event_id === 0) return null;
      return {
        ...watermark,
        last_event_id: String(head.last_event_id),
        updated_at: head.last_recorded_at || watermark.updated_at,
        cutover_at: head.cutover_at ?? watermark.cutover_at,
      };
    },

    resolveCut,

    listEntitiesAt(scope, kind, cut, page): PaginatedResult<Record<string, unknown>> {
      const limit = boundedLimit(page?.limit ?? 100);
      const start = page?.cursor
        ? db
            .prepare('SELECT entity_id FROM memory_event_log WHERE event_id = ?')
            .pluck()
            .get(page.cursor)
        : '';
      const rows = db
        .prepare(
          // Two steps through the index for each entity, however many events it has.
          `WITH RECURSIVE entity (id) AS (
             SELECT (SELECT MIN(entity_id) FROM memory_event_log
               WHERE ${SCOPE_WHERE} AND entity_kind = ? AND entity_id > ?)
             UNION ALL
             SELECT (SELECT MIN(entity_id) FROM memory_event_log
               WHERE ${SCOPE_WHERE} AND entity_kind = ? AND entity_id > entity.id)
             FROM entity WHERE entity.id IS NOT NULL
           )
           SELECT event_id, payload -> '$.after' AS image
           FROM entity CROSS JOIN memory_event_log ON event_id = (
             SELECT MAX(event_id) FROM memory_event_log
             WHERE ${SCOPE_WHERE} AND entity_kind = ? AND entity_id = entity.id AND event_id <= ?
           )
           WHERE json_type(payload, '$.after') = 'object'
           LIMIT ?`,
        )
        .all(
          ...[...scopeValues(scope), kind, start],
          ...[...scopeValues(scope), kind],
          ...[...scopeValues(scope), kind, cut],
          limit + 1,
        ) as Array<{ event_id: number; image: string }>;
      const items = rows.slice(0, limit);
      const hasMore = rows.length > limit;
      return {
        items: items.map(({ image }) => JSON.parse(image)),
        hasMore,
        nextCursor: hasMore ? items[limit - 1].event_id : null,
      };
    },

    runBeliefProgram<T>(program: BeliefProgram<T>, scope: MemoryScope): T {
      return upgrade.beforeProgram(scope, () => beliefs.run(program, scope));
    },

    readBeliefs(request, scope) {
      if (request.op === 'raw') return upgrade.raw(scope);
      return beliefs.read(request, scope);
    },

    sign(scope, texts) {
      const secret = secretOf(db);
      return secret && signWith(secret, scope, texts);
    },

    runRankProgram(scope, level, program) {
      // One transaction, so that no other process writes between two steps of it.
      return db.transaction(() => {
        if (!lacksLateChanges(db)) return run(program(), ranks(normalizeScope(scope), level));
        const facts =
          level === 'scope'
            ? this.getActiveKnowledgeMemory(scope)
            : this.getActiveKnowledgeCrossScope(scope, level);
        return run(program(), answersFrom(facts));
      })();
    },

    transaction: atomic,

    close(): void {
      db.close();
    },
  };
}
