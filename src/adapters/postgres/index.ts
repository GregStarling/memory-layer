import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { BeliefRuling, StoreReply, StoreRequest } from '../../contracts/belief.js';
import { SchemaUpgradeRequiredError, ValidationError } from '../../contracts/errors.js';
import type {
  MemoryEventRecord,
  NewMemoryEventRecord,
  ResolvedCut,
  TemporalId,
} from '../../contracts/temporal.js';
import { normalizeTemporalId } from '../../contracts/temporal.js';
import type {
  EmbeddingAdapter,
  EmbeddingCoverage,
  EmbeddingMetadata,
  EmbeddingVector,
  SimilarEmbeddingResult,
} from '../../contracts/embedding.js';
import type { MemoryScope, ScopeLevel } from '../../contracts/identity.js';
import { normalizeScope, scopeValues } from '../../contracts/identity.js';
import type { EventHook, Logger } from '../../contracts/observability.js';
import type { Playbook, SearchOptions, SearchResult } from '../../contracts/types.js';
import { run, runAsync } from '../../core/belief/program.js';
import { retirement } from '../../core/belief/retire.js';
import { nowSeconds } from '../../core/validation.js';
import {
  SCOPE_WHERE,
  visibleAt as visibleFrom,
  within as inScope,
  type Condition,
} from '../shared/conditions.js';
import {
  eventRow,
  EVENTS,
  FACTS,
  factsBy,
  insertFacts,
  knowledgeWrites,
  methodsOf,
  patchFacts,
  PLAYBOOKS,
  rankPlaybooks,
  READS,
  readWatermark,
  retireFact,
  shownTo,
  TURNS,
  UNLOGGED_WRITES,
  WRITES,
  type Operation,
  type Table,
} from '../shared/domain/index.js';
import { fromColumns } from '../shared/domain/sql.js';
import { SCOPE_COLUMNS } from '../shared/domain/rows.js';
import { boundedLimit } from '../shared/input.js';
import { answersFrom } from '../shared/ranks.js';
import { changeAfter, lastUpTo, wholeChange } from '../shared/recorder.js';
import type { PlacedEvent } from '../shared/recorder.js';
import { resolveSearchOptions } from '../shared/search.js';
import type { WordKind } from '../shared/shelves.js';
import { signWith } from '../shared/sign.js';
import { wordsBehind } from '../shared/withdrawn.js';
import { tokenizeSearch } from '../shared/words.js';
import { CHANGE_AFTER, createBeliefStore } from './belief.js';
import type { PgClient, PgPool } from './pool.js';
import { runTransaction } from './pool.js';
import { createRankReader } from './ranks.js';
import { conditionFor, createTableStore, numbered, WITH_BEFORE } from './tables.js';
import { createWordIndex, type Clause } from './words.js';

export { migratePostgres, widenPostgresColumns } from './migrations.js';

export interface PostgresAdapterOptions {
  logger?: Logger;
  onEvent?: EventHook;
  ownsPool?: boolean;
  /**
   * Whether Postgres keeps the plans of the queries on each connection, which saves it planning them
   * anew. Leave it off behind a pooler that shares connections between transactions and does not
   * know prepared statements, such as PgBouncer before 1.21. Restart after `migratePostgres`, or a
   * query whose table has new columns fails once on each connection.
   * @experimental
   */
  keepPlans?: boolean;
}

/** Names a statement by its text, so that a connection plans it once. */
const named = (text: string, values: unknown[] = []) => ({
  name: createHash('sha256').update(text).digest('base64url'),
  text,
  values,
});

function vectorToLiteral(vector: EmbeddingVector): string {
  return `[${Array.from(vector, (value) => (Number.isFinite(value) ? value : 0)).join(',')}]`;
}

/**
 * The cosine distance of the vectors `ke` from the parameter `$at`, and the clauses that leave out
 * those of another length, which cannot be compared, or model, which it pushes onto `params`.
 *
 * The planner uses the partial HNSW index of a dimension only if the expression and the predicate
 * are written as in the index, `(embedding::vector(N)) ... WHERE dimensions = N`, with the number in
 * the text.
 */
function similarityTo(at: number, length: number, model: string | undefined, params: unknown[]) {
  const extraClauses = [`ke.dimensions = ${length}`];
  // A vector whose model nobody noted may be of any, so only a known other one is left out.
  if (model != null && model !== 'unknown') {
    extraClauses.push(`(ke.model = $${params.push(model)} OR ke.model = 'unknown')`);
  }
  return {
    distExpr: `(ke.embedding::vector(${length})) <=> $${at}::vector(${length})`,
    extraClauses,
  };
}

/** A vector as the driver gives it: its text, or a list if the host has taught the driver the type. */
const vectorFrom = (value: string | number[]): EmbeddingVector =>
  Float32Array.from(typeof value === 'string' ? JSON.parse(value) : value);

/** What is written of an event. The database gives it its id and the time of its recording. */
const EVENT_COLUMNS = Object.keys(EVENTS.columns)
  .filter((name) => name !== 'event_id' && name !== 'recorded_at')
  .join(', ');

const SAME_ENTITY = [...Object.keys(SCOPE_COLUMNS), 'entity_kind', 'entity_id COLLATE "C"']
  .map((column) => `earlier.${column} = given.${column}`)
  .join(' AND ');

/** For a `given` event the one that left the thing as `before` says, if that is the last one about it. */
const LEFT_BY = `SELECT event_id FROM (
  SELECT event_id, payload->'after' AS after FROM memory_event_log earlier
  WHERE ${SAME_ENTITY} ORDER BY event_id DESC LIMIT 1
) AS last WHERE given.payload ? 'after' AND after = given.payload->'before'`;

/** The last event of the tenant of a `given` event before the statement began. */
const LAST_BEFORE =
  'SELECT last_event_id FROM memory_head WHERE memory_head.tenant_id = given.tenant_id';

/** Later than any event, by its id or its time. */
const LATEST = '9223372036854775807';

/** The rows of a scope, by the first five parameters. */
const HERE = numbered(SCOPE_WHERE);

/** The entity after which a page starts: that of the last event of the page before. */
const PAGE_START = `COALESCE((SELECT entity_id FROM memory_event_log WHERE event_id = $8), '')`;
const nextEntity = (after: string): string => `SELECT entity_id COLLATE "C" FROM memory_event_log
  WHERE ${HERE} AND entity_kind = $6 AND entity_id COLLATE "C" > ${after}
  ORDER BY entity_id COLLATE "C" LIMIT 1`;

/** The entities of a scope and kind as their last events up to $7 left them: two steps through the index for each. */
const ENTITIES_AT = `WITH RECURSIVE entity (id) AS (
  (${nextEntity(PAGE_START)})
  UNION ALL SELECT (${nextEntity('entity.id')}) FROM entity WHERE id IS NOT NULL
)
SELECT event_id, after FROM entity CROSS JOIN LATERAL (
  SELECT event_id, payload->'after' AS after FROM memory_event_log
  WHERE ${HERE} AND entity_kind = $6 AND entity_id COLLATE "C" = entity.id AND event_id <= $7
  ORDER BY event_id DESC LIMIT 1
) AS last WHERE jsonb_typeof(after) = 'object' LIMIT $9`;

/** The same without that index. */
const ENTITIES_AT_BEFORE_24 = `SELECT event_id, after FROM (
  SELECT DISTINCT ON (entity_id COLLATE "C") entity_id, event_id, payload->'after' AS after
  FROM memory_event_log
  WHERE ${HERE} AND entity_kind = $6 AND entity_id COLLATE "C" > ${PAGE_START} AND event_id <= $7
  ORDER BY entity_id COLLATE "C", event_id DESC
) AS entity WHERE jsonb_typeof(after) = 'object' ORDER BY entity_id COLLATE "C" LIMIT $9`;

/** What a write does of the upgrade after its own work. */
const FACTS_PER_WRITE = 100;
/** What a program that has to wait for all of it does in one transaction. */
const FACTS_AT_ONCE = 1_000;

/** An error of the driver about a value, such as a NUL in a text, as one the package defines. */
function refusal(error: unknown): unknown {
  const { code = '', message = '' } = (error ?? {}) as {
    code?: string;
    message?: string;
  };
  return /^(22...|23514)$/.test(code)
    ? new ValidationError(`Memory validation: ${message}`, { cause: error })
    : error;
}

/** What a write adds to the word index besides its own texts, if others wait there. */
const OTHERS_PER_WRITE = { texts: 200, bytes: 40_000 };

interface Transaction {
  client: PgClient;
  savepointCounter: number;
  /** Tenants whose head this transaction has locked. */
  locked: Set<string>;
  /** By tenant, what marks the events that this transaction writes. */
  marks: Map<string, string>;
}
/**
 * The open transaction of each adapter, by the pool it hands out. One for all of them, because Node
 * pays for every AsyncLocalStorage at every await, long after its adapter is closed.
 */
const transactions = new AsyncLocalStorage<ReadonlyMap<object, Transaction>>();

/**
 * Creates a PostgreSQL-backed AsyncStorageAdapter. Requires the `pg` package as an optional
 * peer dependency.
 *
 * ```typescript
 * import pg from 'pg';
 * import { createPostgresAdapter, migratePostgres } from 'ai-memory-layer/adapters/postgres';
 *
 * const pool = new pg.Pool({ connectionString: 'postgresql://...' });
 * await migratePostgres(pool);
 * const adapter = createPostgresAdapter(pool);
 * ```
 *
 * On a database that still has the schema of 5.1.0 it works as 5.1.0 did. A summary that is stored
 * without `expires_at` stays, as in 5.1.0; the other adapters let it expire after 24 hours.
 */
export function createPostgresAdapter(
  pool: PgPool,
  options?: PostgresAdapterOptions,
): AsyncStorageAdapter {
  const rootPool = pool;
  const opened = (): Transaction | undefined => transactions.getStore()?.get(pool);
  const scopedQuery = ((text: string, values?: unknown[]) => {
    const client = opened()?.client ?? rootPool;
    return options?.keepPlans ? client.query(named(text, values)) : client.query(text, values);
  }) as PgPool['query'];
  pool = new Proxy(rootPool, {
    get(target, prop, receiver) {
      if (prop === 'query') return scopedQuery;
      return Reflect.get(target, prop, receiver);
    },
  }) as PgPool;
  const within =
    <T>(body: () => Promise<T>) =>
    (client: PgClient): Promise<T> => {
      const own = {
        client,
        savepointCounter: 0,
        locked: new Set<string>(),
        marks: new Map(),
      };
      return transactions.run(new Map(transactions.getStore()).set(pool, own), body);
    };

  let version = 0;

  /** Whether the schema is this new. Asked until it is, because another process may migrate it. */
  async function hasVersion(wanted: 23 | 24): Promise<boolean> {
    if (version < wanted) {
      const { rows } = await pool.query('SELECT MAX(version) AS version FROM schema_version');
      version = Number(rows[0]?.version ?? 0);
    }
    return version >= wanted;
  }
  const isMigrated = (): Promise<boolean> => hasVersion(23);

  async function atomic<T>(body: () => Promise<T>, retries?: number): Promise<T> {
    const outer = opened();
    if (!outer) {
      return runTransaction(rootPool, within(body), retries).catch((error) => {
        throw refusal(error);
      });
    }
    const savepoint = `memory_layer_sp_${outer.savepointCounter++}`;
    const locked = new Set(outer.locked);
    await outer.client.query(`SAVEPOINT ${savepoint}`);
    try {
      const result = await body();
      await outer.client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      outer.locked = locked;
      try {
        await outer.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      } finally {
        await outer.client.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => undefined);
      }
      throw refusal(error);
    }
  }

  /** Lets the body read the store as it is at one moment, unless a transaction is open. */
  const atOnce = <T>(body: () => Promise<T>): Promise<T> =>
    opened()
      ? body()
      : runTransaction(rootPool, within(body), 0, 'ISOLATION LEVEL REPEATABLE READ READ ONLY');

  let indexed = false;
  /** Whether the indexes for ranking and words are there. The upgrade makes this one last. */
  async function isIndexed(): Promise<boolean> {
    if (!indexed) {
      const { rows } = await pool.query(
        `SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('idx_km_rank') AND indisvalid`,
      );
      indexed = rows.length > 0;
    }
    return indexed;
  }

  /** Lets one writer of a tenant in at a time, so what a write reads first stays true until it commits. */
  async function lockHeads(tenants: string[]): Promise<void> {
    const { locked } = opened()!;
    for (const tenant of tenants.sort()) {
      if (locked.has(tenant) || !(await isMigrated())) continue;
      // Creates the row or locks it. The update itself never happens.
      await pool.query(
        `INSERT INTO memory_head (tenant_id) VALUES ($1)
         ON CONFLICT (tenant_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id WHERE FALSE`,
        [tenant],
      );
      locked.add(tenant);
    }
  }

  function alone<T>(tenant: string, body: () => Promise<T>): Promise<T> {
    return atomic(async () => {
      await lockHeads([tenant]);
      return body();
    });
  }

  /** Tenants of which this process knows that no fact of an older version waits for its nodes. */
  const upToDate = new Set<string>();

  /**
   * After a write, some more of the tenant's facts get their nodes, so that its first program finds
   * less to do. An older version may also have written since the last program ran, so each process
   * looks once. The write is done by then: if this fails, the program will meet the error itself.
   * What the host does in one transaction is not made longer.
   */
  async function adoptAhead(tenant: string): Promise<void> {
    if (opened() || upToDate.has(tenant)) return;
    try {
      if (!(await hasVersion(24))) return;
      const waits = `FROM memory_head WHERE tenant_id = $1 AND upgrade_cursor IS NOT NULL`;
      const { rows: waiting } = await pool.query(`SELECT 1 ${waits}`, [tenant]);
      if (!waiting[0]) return void upToDate.add(tenant);
      const hasMore = await atomic(async () => {
        // Another writer who holds the tenant will do the next step.
        const { rows } = await pool.query(`SELECT 1 ${waits} FOR UPDATE SKIP LOCKED`, [tenant]);
        return !rows[0] || (await beliefs.adoptNext(tenant, FACTS_PER_WRITE));
      });
      if (!hasMore) upToDate.add(tenant);
    } catch (error) {
      options?.logger?.warn('memory.postgres.adoption_failed', {
        error: String(error),
        tenant,
      });
    }
  }

  async function insertMemoryEvents(
    inputs: NewMemoryEventRecord[],
  ): Promise<MemoryEventRecord[]> {
    if (inputs.length === 0) return [];
    const marks = opened()?.marks;
    // A claim may be made from another tenant than that of its work item.
    if (marks) await lockHeads([...new Set(inputs.map((input) => input.tenant_id))]);
    const events = inputs.map((input) => eventRow(input, marks?.get(input.tenant_id) ?? null));
    for (const event of events) event.created_at = Math.floor(event.created_at);
    const given = `FROM jsonb_populate_recordset(NULL::memory_event_log, $1) AS given`;
    const { rows } = await pool.query(
      (await hasVersion(24))
        ? `INSERT INTO memory_event_log AS event (${EVENT_COLUMNS}, before_event_id)
           SELECT ${EVENT_COLUMNS.replace(
             'payload',
             `CASE WHEN left_by.event_id IS NULL THEN payload ELSE payload - 'before' END`,
           ).replace('causation_id', `COALESCE(causation_id, 'after:' || (${LAST_BEFORE}))`)},
             left_by.event_id
           ${given} LEFT JOIN LATERAL (${LEFT_BY}) AS left_by ON TRUE
           RETURNING *, ${WITH_BEFORE}`
        : `INSERT INTO memory_event_log (${EVENT_COLUMNS})
           SELECT ${EVENT_COLUMNS} ${given} RETURNING *`,
      [JSON.stringify(events)],
    );
    const records = rows.map((row) => fromColumns(EVENTS, row));
    for (const event of records) {
      if (changeAfter(event) !== null) marks?.set(event.tenant_id, event.causation_id!);
    }
    const last = records.at(-1);
    if (last && !(await isMigrated())) {
      // From version 23 on the heads say this, one for each tenant.
      await pool.query(
        `INSERT INTO projection_watermarks AS held
           (projection_name, last_event_id, updated_at, cutover_at)
         VALUES ('temporal', $1, $2, $3)
         ON CONFLICT (projection_name) DO UPDATE SET
           last_event_id = GREATEST(held.last_event_id, EXCLUDED.last_event_id),
           updated_at = EXCLUDED.updated_at,
           cutover_at = COALESCE(held.cutover_at, EXCLUDED.cutover_at)`,
        [last.event_id, Math.max(last.created_at, nowSeconds()), nowSeconds()],
      );
    }
    return records;
  }

  const { answer, prepare } = createTableStore({
    query: (text, values) => pool.query(text, values),
    log: insertMemoryEvents,
    lockHeads,
    hasVersion,
    indexWords,
    logger: options?.logger,
  });
  const read = <T>(operation: () => Operation<T>): Promise<T> => runAsync(operation(), answer);

  async function write<T>(operation: () => Operation<T>): Promise<T> {
    let tenants: string[] = [];
    const result = await atomic(async () => {
      const done = await read(operation);
      tenants = [...opened()!.locked];
      return done;
    });
    for (const tenant of tenants) await adoptAhead(tenant);
    return result;
  }

  /** A write of facts, whose own nodes come with the next program or the next other write. */
  const writeFacts = <T>(operation: () => Operation<T>): Promise<T> =>
    atomic(() => read(operation));

  const words = createWordIndex((text, values) => pool.query(text, values), isIndexed);
  const ranks = createRankReader((text, values) => pool.query(text, values));

  /** Adds the texts just stored to the word index, and some that others stored before. */
  async function indexWords(stored: MemoryScope[]): Promise<void> {
    if (!(await isIndexed())) return;
    for (const tenant of new Set(stored.map(({ tenant_id }) => tenant_id))) {
      await words.catchUp(tenant, stored.length, OTHERS_PER_WRITE);
    }
  }

  /** The rows of a scope or, given a level, all that the scope may see there. */
  function visibleAt(scope: MemoryScope, level?: ScopeLevel): Condition {
    const { clause, params } = level ? visibleFrom(scope, level) : inScope(scope);
    return { clause: numbered(clause), params };
  }

  const searched = <T>(
    kind: WordKind,
    scope: MemoryScope,
    question: string,
    options: { limit: number; everyWord?: boolean; mayBeFew?: boolean },
    wanted: Clause,
    table: Table<T>,
    level?: ScopeLevel,
  ): Promise<SearchResult<T>[]> => {
    const toItem = (row: object): T => fromColumns(table, row);
    return atOnce(() =>
      words.search(
        kind,
        question,
        options,
        wanted,
        visibleAt(scope, level),
        scope,
        level,
        toItem,
      ),
    );
  };

  function searchFacts(
    scope: MemoryScope,
    question: string,
    options?: SearchOptions,
    level?: ScopeLevel,
  ) {
    const resolved = resolveSearchOptions(options);
    const { clause, params } = conditionFor(FACTS, { tests: shownTo(resolved) });
    const wanted: Clause = (before) => {
      const behind = before.length;
      before.push(...params);
      return numbered(clause, behind);
    };
    return searched('fact', scope, question, resolved, wanted, FACTS, level);
  }

  /** Behind those that have every word come the ones that have some in another form, as 5.1.0 found them. */
  async function findPlaybooks(
    { clause, params }: Condition,
    question: string,
    options?: SearchOptions,
  ): Promise<SearchResult<Playbook>[]> {
    const asked = tokenizeSearch(question);
    if (asked.length === 0) return [];
    const { rows } = await pool.query(
      `SELECT *, to_tsvector('english', concat_ws(' ', title, description, instructions))
         @@ to_tsquery('english', $${params.length + 1}) AS alike
       FROM playbooks WHERE ${clause}`,
      [...params, asked.join(' & ')],
    );
    const alike = rows.filter((row) => row.alike).map(({ id }) => Number(id));
    const items = rows.map((row) => fromColumns(PLAYBOOKS, row));
    return rankPlaybooks(items, question, options, new Set(alike));
  }

  /** The cut after the change that an event of the tenant is part of: this one, or the last up to it. */
  async function cutAfter(
    event: TemporalId | number,
    tenant: string,
    own = lastUpTo('$1', '$2::bigint'),
  ): Promise<ResolvedCut> {
    // That event, and those after it to the first that begins another change.
    const { rows } = await pool.query(
      `WITH asked AS MATERIALIZED (
         SELECT event_id, entity_kind, causation_id, recorded_at FROM memory_event_log
         WHERE event_id = ${own}
       ), later AS NOT MATERIALIZED (
         SELECT event.*, ${CHANGE_AFTER} AS made_after FROM memory_event_log AS event, asked
         WHERE tenant_id = $1
           AND (event.recorded_at, event.event_id) > (asked.recorded_at, asked.event_id)
       ), next AS MATERIALIZED (
         SELECT event_id, recorded_at FROM later
         WHERE causation_id IS NULL OR made_after >= (SELECT event_id FROM asked)
         ORDER BY recorded_at, event_id LIMIT 1
       )
       SELECT event_id, entity_kind, causation_id FROM asked
       UNION ALL SELECT event_id, entity_kind, causation_id FROM later
       WHERE recorded_at <= COALESCE((SELECT recorded_at FROM next), ${LATEST})
         AND event_id <= COALESCE((SELECT event_id FROM next), ${LATEST})
       ORDER BY event_id`,
      [tenant, event],
    );
    return wholeChange(rows as unknown as PlacedEvent[]);
  }

  const beliefs = createBeliefStore({
    query: (text, values) => pool.query(text, values),
    log: insertMemoryEvents,
    readFacts: (tenant, ids) => read(() => factsBy(ids, { tenant, lock: false })),
    insertFacts: (rows) => read(() => insertFacts(rows)),
    patchFacts: (tenant, patches) =>
      read(function* () {
        const ids = [...patches.keys()];
        const facts = yield* factsBy(ids, { tenant });
        // Logged in the order that the program gave them.
        facts.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
        return yield* patchFacts(facts, ({ id }) => patches.get(id)!);
      }),
    everywhere: words.everywhere,
  });

  async function needsBeliefs(): Promise<void> {
    if (await hasVersion(24)) return;
    throw new SchemaUpgradeRequiredError(
      'Beliefs need the tables of schema version 24: run migratePostgres(pool)',
    );
  }

  /**
   * Lets the body ask the belief tables under the lock of the tenant, once every fact has its nodes.
   * That may take several transactions, so one that is cut short loses little. The retirement of a
   * fact need not wait for all of it.
   */
  async function withBeliefs<T>(
    scope: MemoryScope,
    body: (ask: (request: StoreRequest) => Promise<StoreReply>) => Promise<T>,
    retiring?: number,
  ): Promise<T> {
    await needsBeliefs();
    const { tenant_id: tenant } = normalizeScope(scope);
    for (;;) {
      const done = await alone(tenant, async () => {
        const isReady =
          retiring !== undefined && (await beliefs.adoptToRetire(tenant, retiring));
        if (!isReady && (await beliefs.adoptNext(tenant, FACTS_AT_ONCE))) return null;
        return { result: await body((request) => beliefs.answer(request, scope)) };
      });
      if (done) return done.result;
    }
  }

  return {
    ...methodsOf({ ...READS, ...UNLOGGED_WRITES }, read),
    ...methodsOf(WRITES, write),
    ...methodsOf(knowledgeWrites, writeFacts),

    async insertKnowledgeMemory(input) {
      const fact = await prepare(input);
      return writeFacts(() => knowledgeWrites.insertKnowledgeMemory(fact));
    },
    async insertKnowledgeMemories(inputs) {
      const facts = await Promise.all(inputs.map(prepare));
      return writeFacts(() => knowledgeWrites.insertKnowledgeMemories(facts));
    },

    // A model that only calls a tool says nothing, and hosts store that turn too.
    insertTurn: (input) => write(() => WRITES.insertTurn(input, true)),
    insertTurns: (inputs) => write(() => WRITES.insertTurns(inputs, true)),
    archiveTurn: (id, at, log) => write(() => WRITES.archiveTurn(id, at, log, true)),

    async searchTurns(scope, queryText, searchOptions) {
      const { limit, activeOnly } = resolveSearchOptions(searchOptions);
      const wanted = activeOnly ? `status = 'active'` : 'TRUE';
      return searched(
        'turn',
        scope,
        queryText,
        { limit, mayBeFew: activeOnly },
        () => wanted,
        TURNS,
      );
    },

    async findTurnsByWords(scope, query) {
      const limit = boundedLimit(query.limit);
      return (
        await atOnce(() => words.findTurns(scope, { ...query, limit }, visibleAt(scope)))
      ).map((row) => fromColumns(TURNS, row));
    },

    async findRulings(scope, keys) {
      if (!(await hasVersion(24))) return [];
      return (await beliefs.answer({ op: 'rulings', keys }, scope)) as BeliefRuling[];
    },

    insertWorkingMemory: (input) =>
      write(() =>
        WRITES.insertWorkingMemory({ ...input, expires_at: input.expires_at ?? null }),
      ),

    async listUnextractedWorkingMemory(scope, limit) {
      if (!(await isMigrated())) return [];
      return read(() => READS.listUnextractedWorkingMemory(scope, limit));
    },

    async markWorkingMemoryExtracted(id, at) {
      if (await isMigrated()) await write(() => WRITES.markWorkingMemoryExtracted(id, at));
    },

    async searchKnowledge(scope, queryText, searchOptions) {
      return searchFacts(scope, queryText, searchOptions);
    },

    async searchKnowledgeCrossScope(scope, level, queryText, searchOptions) {
      return searchFacts(scope, queryText, searchOptions, level);
    },

    async retireKnowledgeMemory(id, retiredAt = nowSeconds(), { reason = 'caller' } = {}) {
      const kept = (await isMigrated()) ? reason : null;
      const retire = () => retireFact(id, retiredAt, kept);
      const isRuling = reason === 'caller' && (await hasVersion(24));
      const fact = isRuling ? await read(() => READS.getKnowledgeMemoryById(id)) : null;
      if (!fact) {
        await writeFacts(retire);
        return;
      }
      const program = async (ask: (request: StoreRequest) => Promise<StoreReply>) => {
        // A row that somebody wrote without an event has no node yet.
        await beliefs.adoptFacts(fact.tenant_id, [id]);
        const evidence = await read(() => READS.listKnowledgeEvidenceForKnowledge(id));
        const heard = wordsBehind(fact, evidence);
        if (await read(retire)) await runAsync(retirement(fact, heard), ask);
      };
      await withBeliefs(fact, program, id);
    },

    async searchPlaybooks(scope, query, options) {
      return findPlaybooks(visibleAt(scope), query, options);
    },
    async searchPlaybooksCrossScope(scope, level, query, options) {
      return findPlaybooks(visibleAt(scope, level), query, options);
    },

    async insertMemoryEvent(input) {
      const { tenant_id: tenant } = normalizeScope(input);
      const [event] = await alone(tenant, () => insertMemoryEvents([input]));
      await adoptAhead(tenant);
      return event;
    },

    async getTemporalWatermark(projectionName = 'temporal', scope) {
      const stored = await read(() => readWatermark(projectionName));
      if (projectionName !== 'temporal' || !(await isMigrated())) return stored;
      const { rows } = await pool.query(
        `SELECT event_id, GREATEST(created_at, recorded_at) AS updated_at, cutover_at
         FROM memory_head JOIN memory_event_log ON event_id = last_event_id
         ${scope ? 'WHERE memory_head.tenant_id = $1' : ''}
         ORDER BY last_event_id DESC LIMIT 1`,
        scope ? [normalizeScope(scope).tenant_id] : [],
      );
      if (!rows[0]) return scope ? null : stored;
      return {
        projection_name: projectionName,
        last_event_id: String(rows[0].event_id),
        updated_at: Number(rows[0].updated_at),
        cutover_at:
          scope && rows[0].cutover_at != null
            ? Number(rows[0].cutover_at)
            : (stored?.cutover_at ?? null),
        metadata: stored?.metadata ?? null,
      };
    },

    async resolveCut(scope, at): Promise<ResolvedCut> {
      const tenant = normalizeScope(scope).tenant_id;
      if (typeof at !== 'number') {
        // Before version 23 there were neither heads nor changes of several events.
        if (!(await isMigrated())) return { eventId: at.event, closed: true, exact: true };
        return cutAfter(at.event, tenant);
      }
      const numbers = async (
        sql: string,
        params: unknown[] = [],
      ): Promise<Array<number | null>> => {
        const { rows } = await pool.query(sql, params);
        return Object.values(rows[0] ?? {}).map((value) =>
          value === null ? null : Number(value),
        );
      };
      const recorded = await isMigrated();
      const [clock] = await numbers('SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()))');
      const closed = at < clock!;
      if (closed && recorded) {
        const [passed] = await numbers(
          'SELECT 1 FROM memory_head WHERE tenant_id = $1 AND last_recorded_at > $2',
          [tenant, at],
        );
        // A writer that has not committed may have recorded an event in that second. Wait for it.
        if (!passed) {
          await atomic(async () => {
            await lockHeads([tenant]);
            await pool.query(
              'DELETE FROM memory_head WHERE tenant_id = $1 AND last_event_id = 0',
              [tenant],
            );
          });
        }
      }
      const answer = (eventId: number | null | undefined): ResolvedCut => ({
        eventId: eventId == null ? null : String(eventId),
        closed,
        exact: closed,
        ...(!closed && { reason: 'this second is not over yet' }),
      });
      let undated: number | null | undefined;
      if (recorded) {
        const [last] = await numbers(
          `SELECT event_id FROM memory_event_log WHERE tenant_id = $1 AND recorded_at <= $2
           ORDER BY event_id DESC LIMIT 1`,
          [tenant, at],
        );
        if (last != null) {
          const whole = await cutAfter(last, tenant, '$2');
          return closed ? whole : { ...answer(null), eventId: whole.eventId };
        }
        const [cutover, upgradedAt] = await numbers(
          `SELECT cutover_event_id,
             (SELECT FLOOR(EXTRACT(EPOCH FROM applied_at)) FROM schema_version WHERE version = 23)
           FROM memory_head WHERE tenant_id = $1`,
          [tenant],
        );
        if (cutover == null || at >= upgradedAt!) return answer(cutover);
        undated = cutover;
      } else {
        [undated] = await numbers(
          'SELECT MAX(event_id) FROM memory_event_log WHERE tenant_id = $1',
          [tenant],
        );
        if (undated == null) return answer(null);
      }
      const reason =
        'the version that wrote these events did not record when; their own dates place them';
      return { reason, ...answer(null), exact: false, undatedThrough: String(undated) };
    },

    async listEntitiesAt(scope, kind, cut, page) {
      const limit = boundedLimit(page?.limit ?? 100);
      const { rows } = await pool.query(
        (await hasVersion(24)) ? ENTITIES_AT : ENTITIES_AT_BEFORE_24,
        [...scopeValues(scope), kind, normalizeTemporalId(cut), page?.cursor ?? null, limit + 1],
      );
      const hasMore = rows.length > limit;
      return {
        items: rows.slice(0, limit).map((row) => row.after as Record<string, unknown>),
        hasMore,
        nextCursor: hasMore ? Number(rows[limit - 1].event_id) : null,
      };
    },

    async runBeliefProgram(program, scope) {
      return withBeliefs(scope, (ask) => runAsync(program(), ask));
    },

    async readBeliefs(request, scope) {
      await needsBeliefs();
      return beliefs.read(request, scope);
    },

    async runRankProgram(scope, level, program) {
      return atOnce(async () => {
        if (await isIndexed()) {
          const seen = visibleAt(scope, level === 'scope' ? undefined : level);
          return runAsync(program(), ranks(normalizeScope(scope), level, seen));
        }
        const facts =
          level === 'scope'
            ? await this.getActiveKnowledgeMemory(scope)
            : await this.getActiveKnowledgeCrossScope(scope, level);
        return run(program(), answersFrom(facts));
      });
    },

    async sign(scope, texts) {
      const ask = async (sql: string) => (await pool.query(sql)).rows[0];
      const found = await ask(`SELECT to_regclass('store_secret') AS name`);
      if (!found.name) return null;
      const row = await ask('SELECT secret FROM store_secret');
      return row ? signWith(row.secret as Buffer, scope, texts) : null;
    },

    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      // Not run again after a deadlock: only the caller knows whether that is safe.
      return atomic(fn, 0);
    },

    async close() {
      if (options?.ownsPool !== false) {
        await rootPool.end();
      }
    },
  };
}

export function createPostgresEmbeddingAdapter(
  pool: PgPool,
  options?: PostgresAdapterOptions,
): EmbeddingAdapter {
  // Phase 2.4: track which per-dimension HNSW indexes we have already ensured
  // this process, so the CREATE INDEX round-trip only runs the first time a
  // given dimension appears. This is a fast-path optimisation; correctness does
  // not depend on it (CREATE INDEX IF NOT EXISTS is idempotent and the DB is the
  // source of truth across processes).
  const ensuredHnswDimensions = new Set<number>();

  // A distinct 64-bit advisory-lock key per dimension so two concurrent
  // storeEmbedding calls that both introduce the same new dimension serialise
  // their CREATE INDEX rather than racing (CONCURRENTLY is not used, so the
  // plain CREATE takes an exclusive lock; the advisory lock avoids one waiter
  // erroring on a duplicate-relation race window). A fixed namespace prefix
  // keeps the key from colliding with unrelated advisory locks.
  const HNSW_ADVISORY_NAMESPACE = 0x656d6248; // 'embH'

  async function ensureHnswIndexForDimension(dimensions: number): Promise<void> {
    if (!Number.isInteger(dimensions) || dimensions <= 0) return;
    if (ensuredHnswDimensions.has(dimensions)) return;
    const indexName = `emb_hnsw_${dimensions}`;
    try {
      // Phase 2.4 fix: pg_advisory_lock is SESSION-level, so the lock and unlock
      // MUST run on the same physical connection. Previously these were three
      // separate pool.query calls that could each land on a DIFFERENT pooled
      // connection, leaking a session lock on the connection that acquired it
      // (the unlock ran on another connection and was a no-op) and hanging later
      // writers. Acquire ONE client for lock+create+unlock and release it in a
      // finally so the whole critical section is pinned to that connection.
      const client = await pool.connect();
      try {
        // Advisory lock scoped to (namespace, dimensions).
        await client.query('SELECT pg_advisory_lock($1, $2)', [
          HNSW_ADVISORY_NAMESPACE,
          dimensions,
        ]);
        try {
          // The index name and vector(N) cast are derived from a validated
          // integer dimension, so there is no injection surface. IF NOT EXISTS
          // makes this idempotent; the advisory lock removes the concurrent-
          // create race.
          // With the default of 64 some groups of near vectors cannot be reached from the rest.
          await client.query(
            `CREATE INDEX IF NOT EXISTS ${indexName}
               ON knowledge_embeddings
               USING hnsw ((embedding::vector(${dimensions})) vector_cosine_ops)
               WITH (ef_construction = 200)
               WHERE dimensions = ${dimensions}`,
          );
          ensuredHnswDimensions.add(dimensions);
        } finally {
          await client.query('SELECT pg_advisory_unlock($1, $2)', [
            HNSW_ADVISORY_NAMESPACE,
            dimensions,
          ]);
        }
      } finally {
        client.release();
      }
    } catch (err) {
      // Never let index maintenance fail a write: the row is already stored and
      // similarity queries fall back to a sequential scan (still correct, just
      // slower) if the index cannot be built (e.g. pgvector missing, or a
      // duplicate-create raced past IF NOT EXISTS). Log and continue.
      options?.logger?.warn?.(
        `memory-layer: could not ensure HNSW index ${indexName} (dimensions=${dimensions}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * How many vectors the HNSW index yields to this statement, instead of forty. Postgres evaluates a
   * condition without columns first.
   */
  const LOOK_FURTHER = `(SELECT set_config('hnsw.ef_search',
    GREATEST(100, current_setting('hnsw.ef_search', true)::int)::text, true)) IS NOT NULL`;

  /** The standing facts that `where` lets through, by the distance of their vectors. */
  async function findNearest(
    { clause, params }: Condition,
    queryVector: EmbeddingVector,
    {
      filter,
      minSimilarity = 0,
      limit: wanted,
    }: NonNullable<Parameters<EmbeddingAdapter['findSimilar']>[2]> = {},
  ): Promise<SimilarEmbeddingResult[]> {
    const limit = boundedLimit(wanted ?? 10);
    const { length } = queryVector;
    if (length === 0 || (filter?.dimensions ?? length) !== length) return [];
    params.push(vectorToLiteral(queryVector));
    const { distExpr, extraClauses } = similarityTo(
      params.length,
      length,
      filter?.model,
      params,
    );
    const clauses = [
      numbered(clause),
      'km.superseded_by_id IS NULL',
      'km.retired_at IS NULL',
      LOOK_FURTHER,
      ...extraClauses,
    ];
    params.push(limit);
    const nearestBy = async (order: string): Promise<SimilarEmbeddingResult[]> => {
      const { rows } = await pool.query(
        `SELECT ke.knowledge_memory_id, 1 - (${distExpr}) AS similarity
         FROM knowledge_embeddings ke
         JOIN knowledge_memory km ON km.id = ke.knowledge_memory_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ${order} ASC
         LIMIT $${params.length}`,
        params,
      );
      return rows.map((row) => ({
        knowledgeMemoryId: Number(row.knowledge_memory_id),
        similarity: Number(row.similarity),
      }));
    };
    const isNear = ({ similarity }: SimilarEmbeddingResult): boolean =>
      similarity >= minSimilarity;
    let nearest = await nearestBy(distExpr);
    // The index yields that many vectors, whoever they belong to and whether their facts still stand.
    // If too few are left of them, all are compared: no index serves this order.
    if (nearest.length < limit && nearest.every(isNear))
      nearest = await nearestBy(`(${distExpr}) + 0`);
    return nearest.filter(isNear);
  }

  return {
    async storeEmbedding(knowledgeMemoryId, vector, metadata): Promise<void> {
      const model = metadata?.model ?? 'unknown';
      // Phase 2.4 (minor) fix: the `dimensions` column is the sole key for the
      // partial HNSW index and the `vector(N)` casts in findSimilar, so it MUST
      // equal the actual stored vector length. Deriving it from a caller-supplied
      // metadata.dimensions let a lying value diverge from the real vector and
      // reintroduce the "different vector dimensions" cast error at query time.
      // We derive dimensions from vector.length and reject a contradicting
      // metadata.dimensions rather than silently trusting it.
      const dimensions = vector.length;
      if (metadata?.dimensions != null && metadata.dimensions !== dimensions) {
        throw new ValidationError(
          `memory-layer: embedding metadata.dimensions (${metadata.dimensions}) does not match vector length (${dimensions})`,
        );
      }
      const { rows } = await pool.query(
        `INSERT INTO knowledge_embeddings (
           knowledge_memory_id,
           tenant_id,
           system_id,
           workspace_id,
           collaboration_id,
           scope_id,
           embedding,
           model,
           dimensions,
           created_at
         )
         SELECT
           km.id,
           km.tenant_id,
           km.system_id,
           km.workspace_id,
           km.collaboration_id,
           km.scope_id,
           $2::vector,
           $3,
           $4,
           $5
         FROM knowledge_memory km
         WHERE km.id = $1
         ON CONFLICT (knowledge_memory_id) DO UPDATE SET
           tenant_id = EXCLUDED.tenant_id,
           system_id = EXCLUDED.system_id,
           workspace_id = EXCLUDED.workspace_id,
           collaboration_id = EXCLUDED.collaboration_id,
           scope_id = EXCLUDED.scope_id,
           embedding = EXCLUDED.embedding,
           model = EXCLUDED.model,
           dimensions = EXCLUDED.dimensions,
           created_at = EXCLUDED.created_at
         RETURNING knowledge_memory_id`,
        [knowledgeMemoryId, vectorToLiteral(vector), model, dimensions, nowSeconds()],
      );
      if (!rows[0]) {
        throw new Error(
          `memory-layer: cannot store embedding for missing knowledge ${knowledgeMemoryId}`,
        );
      }
      // Lazily ensure the partial HNSW index for this dimension exists. Done
      // after the row is committed so a failing index build never loses data.
      await ensureHnswIndexForDimension(dimensions);
    },

    async getEmbedding(knowledgeMemoryId): Promise<EmbeddingVector | null> {
      const { rows } = await pool.query(
        'SELECT embedding FROM knowledge_embeddings WHERE knowledge_memory_id = $1',
        [knowledgeMemoryId],
      );
      const held = rows[0]?.embedding as string | number[] | null | undefined;
      return held ? vectorFrom(held) : null;
    },

    async getEmbeddingMetadata(knowledgeMemoryId): Promise<EmbeddingMetadata | null> {
      const { rows } = await pool.query(
        'SELECT model, dimensions FROM knowledge_embeddings WHERE knowledge_memory_id = $1',
        [knowledgeMemoryId],
      );
      return rows[0]
        ? { model: String(rows[0].model), dimensions: Number(rows[0].dimensions) }
        : null;
    },

    findSimilar(scope, queryVector, options): Promise<SimilarEmbeddingResult[]> {
      return findNearest(inScope(scope, 'scope', 'ke.'), queryVector, options);
    },

    findSimilarCrossScope(
      scope,
      level,
      queryVector,
      options,
    ): Promise<SimilarEmbeddingResult[]> {
      // Visibility is a column of the fact, not of its vector.
      const seen = visibleFrom(scope, level, 'km.visibility_class', 'ke.');
      return findNearest(seen, queryVector, options);
    },

    async getEmbeddingCoverage(scope, filter): Promise<EmbeddingCoverage> {
      // Count active-knowledge embeddings in scope, and how many match the
      // active provider filter (same predicate as findSimilar, minus the
      // distance operator). Mirrors the in-memory reference.
      const { clause, params } = inScope(scope, 'scope', 'ke.');
      const matchClauses: string[] = [];
      if (filter?.dimensions != null) {
        params.push(filter.dimensions);
        matchClauses.push(`ke.dimensions = $${params.length}::float8`);
      }
      if (filter?.model != null && filter.model !== 'unknown') {
        // D2: only when the active model is known (see similarityTo).
        params.push(filter.model);
        matchClauses.push(`(ke.model = $${params.length} OR ke.model = 'unknown')`);
      }
      const matchExpr = matchClauses.length ? matchClauses.join(' AND ') : 'TRUE';
      const { rows } = await pool.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE ${matchExpr})::int AS matching
         FROM knowledge_embeddings ke
         JOIN knowledge_memory km ON km.id = ke.knowledge_memory_id
         WHERE ${numbered(clause)}
           AND km.superseded_by_id IS NULL
           AND km.retired_at IS NULL`,
        params,
      );
      const total = Number(rows[0]?.total ?? 0);
      const matching = Number(rows[0]?.matching ?? 0);
      return { total, matching, mismatched: total - matching };
    },

    async deleteEmbedding(knowledgeMemoryId, scope): Promise<void> {
      if (scope) {
        const { clause, params } = inScope(scope, 'scope', 'km.');
        await pool.query(
          `DELETE FROM knowledge_embeddings ke
           USING knowledge_memory km
           WHERE ke.knowledge_memory_id = $1
             AND km.id = ke.knowledge_memory_id
             AND km.id = $1
             AND ${numbered(clause, 1)}`,
          [knowledgeMemoryId, ...params],
        );
        return;
      }
      await pool.query('DELETE FROM knowledge_embeddings WHERE knowledge_memory_id = $1', [
        knowledgeMemoryId,
      ]);
    },
  };
}
