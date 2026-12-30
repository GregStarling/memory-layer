import type Database from 'better-sqlite3';

import { NEVER_JUDGED, ON_PURPOSE } from '../shared/input.js';
import { newSecret } from '../shared/sign.js';

export const CURRENT_SCHEMA_VERSION = 25;

const LOCK_WAIT_MS = 5_000;

const COLLABORATION_ID = "collaboration_id TEXT NOT NULL DEFAULT ''";
const VISIBILITY_CLASS = "visibility_class TEXT NOT NULL DEFAULT 'private'";

/** Columns that a table gained after it was first released. An older file gets those it lacks. */
const ADDED_COLUMNS: Record<string, readonly string[]> = {
  // Of a file from between two releases, in which nobody kept a receipt.
  belief_receipt: ["context TEXT NOT NULL DEFAULT ''", 'seen_digest TEXT'],
  turns: [COLLABORATION_ID, 'priority REAL NOT NULL DEFAULT 1.0'],
  working_memory: [COLLABORATION_ID, 'episode_recap TEXT', 'extracted_at INTEGER'],
  knowledge_memory: [
    COLLABORATION_ID,
    // Nobody judged the facts of a file this old, so they do not start as trusted.
    "knowledge_state TEXT NOT NULL DEFAULT 'provisional'",
    "knowledge_class TEXT NOT NULL DEFAULT 'project_fact'",
    'fact_subject TEXT',
    'fact_attribute TEXT',
    'fact_value TEXT',
    'normalized_fact TEXT',
    'slot_key TEXT',
    'is_negated INTEGER NOT NULL DEFAULT 0',
    'confidence_score REAL NOT NULL DEFAULT 0.5',
    "grounding_strength TEXT NOT NULL DEFAULT 'moderate'",
    'evidence_count INTEGER NOT NULL DEFAULT 0',
    'trust_score REAL NOT NULL DEFAULT 0.7',
    "verification_status TEXT NOT NULL DEFAULT 'unverified'",
    'verification_notes TEXT',
    'last_verified_at INTEGER',
    'next_reverification_at INTEGER',
    'last_confirmed_at INTEGER',
    'confirmation_count INTEGER NOT NULL DEFAULT 0',
    'source_system_id TEXT',
    'source_scope_id TEXT',
    'source_collaboration_id TEXT',
    "source_turn_ids TEXT NOT NULL DEFAULT '[]'",
    'successful_use_count INTEGER NOT NULL DEFAULT 0',
    'failed_use_count INTEGER NOT NULL DEFAULT 0',
    'disputed_at INTEGER',
    'dispute_reason TEXT',
    'contradiction_score REAL NOT NULL DEFAULT 0',
    'superseded_at INTEGER',
    'retired_at INTEGER',
    'retired_reason TEXT',
    VISIBILITY_CLASS,
    'valid_from INTEGER',
    'valid_until INTEGER',
    'rationale TEXT',
    "tags TEXT NOT NULL DEFAULT '[]'",
  ],
  knowledge_memory_audit: [COLLABORATION_ID],
  knowledge_candidate: [COLLABORATION_ID],
  knowledge_evidence: [COLLABORATION_ID],
  compaction_log: [COLLABORATION_ID],
  work_items: [COLLABORATION_ID, VISIBILITY_CLASS, 'version INTEGER NOT NULL DEFAULT 1'],
  playbooks: [VISIBILITY_CLASS, 'rationale TEXT'],
  associations: [VISIBILITY_CLASS, "provenance TEXT NOT NULL DEFAULT 'inferred'"],
  memory_event_log: [
    'actor_kind TEXT',
    'actor_system_id TEXT',
    'actor_display_name TEXT',
    'actor_metadata TEXT',
    'recorded_at INTEGER',
    'before_event_id INTEGER',
  ],
  knowledge_embeddings: ["model TEXT NOT NULL DEFAULT 'unknown'"],
};

export const SCOPE = 'tenant_id, system_id, workspace_id, collaboration_id, scope_id';

/** Neither replaced nor retired. */
export const STANDING = 'superseded_by_id IS NULL AND retired_at IS NULL';
/** `cellKeyOf` in SQL. A query has to use the very words of the index, or SQLite does not take it. */
export const CELL_KEY = `json_array(visibility_class, knowledge_state, knowledge_class, fact_type,
  CAST(trust_score * 10 AS INTEGER) * 2 + (trust_score * 10 > CAST(trust_score * 10 AS INTEGER)),
  MIN(evidence_count, 3), MIN(access_count, 10), CAST(contradiction_score * 4 AS INTEGER),
  CASE WHEN verification_notes IN ('${ON_PURPOSE.join("', '")}') THEN verification_notes END)`;

/**
 * The facts that stand, for the indexes of maintenance. Every id is above zero: a query that does
 * not say so gets none of these indexes, which would give it its rows in another order.
 */
export const UPKEPT = `${STANDING} AND id > 0`;
/** What the lifecycle of a fact goes by, as `core/knowledge-lifecycle` has it. */
export const IS_CORE =
  "(knowledge_state = 'trusted' AND knowledge_class IN ('identity', 'preference', 'constraint'))";
export const CHECKED_AT =
  'MAX(created_at, COALESCE(last_verified_at, 0), COALESCE(last_confirmed_at, 0))';
export const USED_AT =
  'MAX(created_at, last_accessed_at, COALESCE(last_verified_at, 0), COALESCE(last_confirmed_at, 0))';

/** The summaries that a fact, evidence or an audit names, so that they were read. */
const READ_SUMMARIES = `
    SELECT source_working_memory_id FROM knowledge_memory WHERE source_working_memory_id IS NOT NULL
    UNION SELECT working_memory_id FROM knowledge_evidence WHERE working_memory_id IS NOT NULL
    UNION SELECT working_memory_id FROM knowledge_memory_audit WHERE working_memory_id IS NOT NULL`;

/** Which facts an older version retired. The index on them stays empty in a file that this version began. */
export const WITHOUT_REASON =
  'retired_at IS NOT NULL AND retired_reason IS NULL AND superseded_by_id IS NULL';

const TURNS_REWORDED = `
    CREATE TRIGGER IF NOT EXISTS turns_au AFTER UPDATE OF content ON turns BEGIN
      INSERT INTO turns_fts(turns_fts, rowid, content) VALUES ('delete', old.id, old.content);
      INSERT INTO turns_fts(rowid, content) VALUES (new.id, new.content);
    END;`;

const indexWordsOf = (kind: string, table: string, columns: string): string => `
    CREATE VIRTUAL TABLE IF NOT EXISTS ${kind}_words
      USING fts5(words, content='', detail=none, columnsize=0, tokenize="ascii tokenchars '_'");
    CREATE TRIGGER IF NOT EXISTS ${table}_reworded AFTER UPDATE OF ${columns}, ${SCOPE} ON ${table} BEGIN
      UPDATE word_index SET through = -1 WHERE kind = '${kind}';
    END;
    CREATE TRIGGER IF NOT EXISTS ${table}_removed AFTER DELETE ON ${table} BEGIN
      UPDATE word_index SET through = -1 WHERE kind = '${kind}';
    END;`;

/** What takes long in a large file of an older version. Its first write does it. */
const LATE_CHANGES = `
  CREATE INDEX IF NOT EXISTS memory_event_by_entity ON memory_event_log
    (${SCOPE}, entity_kind, entity_id, event_id);
  CREATE INDEX IF NOT EXISTS memory_event_by_time ON memory_event_log (tenant_id, recorded_at, event_id);
  CREATE INDEX IF NOT EXISTS idx_km_tenant ON knowledge_memory (tenant_id);
  DROP INDEX IF EXISTS idx_km_without_reason;
  CREATE INDEX idx_km_without_reason ON knowledge_memory (${SCOPE}, source_turn_ids) WHERE ${WITHOUT_REASON};
  -- With all that ranking reads, so that it never has to look up a row.
  CREATE INDEX IF NOT EXISTS idx_km_rank ON knowledge_memory
    (${SCOPE}, ${CELL_KEY}, last_accessed_at DESC, id DESC, slot_key, trust_score, evidence_count,
     access_count, contradiction_score, created_at, fact, superseded_by_id, retired_at) WHERE ${STANDING};
  CREATE INDEX IF NOT EXISTS idx_km_due ON knowledge_memory
    (${SCOPE}, next_reverification_at, created_at, id) WHERE ${UPKEPT};
  CREATE INDEX IF NOT EXISTS idx_km_dated ON knowledge_memory
    (${SCOPE}, ${IS_CORE}, next_reverification_at - ${CHECKED_AT}, ${CHECKED_AT}, created_at, id)
    WHERE ${UPKEPT};
  CREATE INDEX IF NOT EXISTS idx_km_idle ON knowledge_memory
    (${SCOPE}, knowledge_state, knowledge_class, ${USED_AT}, id, trust_score, evidence_count,
     superseded_by_id, retired_at) WHERE ${UPKEPT};
  DROP INDEX IF EXISTS idx_km_reverify;
  CREATE INDEX IF NOT EXISTS idx_turns_active ON turns (${SCOPE}) WHERE archived_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_wm_newest ON working_memory (${SCOPE}, id, expires_at, session_id);
  DROP INDEX IF EXISTS idx_wm_scope;
  -- Nothing asked for these, and every read of a fact wrote to them.
  DROP INDEX IF EXISTS idx_km_access;
  DROP INDEX IF EXISTS idx_km_last_accessed;
  -- What kept the word search of 5.1.0, and a trigger that indexed a turn again when it was archived.
  ${['km_ai', 'km_au', 'km_ad', 'pb_ai', 'pb_au', 'pb_ad', 'turns_au']
    .map((trigger) => `DROP TRIGGER IF EXISTS ${trigger};`)
    .join(' ')}
  ${TURNS_REWORDED}
  INSERT INTO knowledge_memory_fts(knowledge_memory_fts) VALUES ('delete-all');
  INSERT INTO playbooks_fts(playbooks_fts) VALUES ('delete-all');
  DROP INDEX IF EXISTS idx_memory_event_entity_created;
`;

/** The columns of each belief table that may change once a row is written. The rest is history. */
const CHANGEABLE_COLUMNS: Record<string, readonly string[]> = {
  belief_node: ['standing', 'voices', 'authority', 'voice', 'level', 'witness'],
  belief_support: [],
  belief_input: [],
  belief_ruling: ['settled'],
  belief_receipt: ['label', 'seen_digest', 'due_at', 'outcome', 'closed_at'],
  belief_notice: ['state'],
  memory_event_log: [],
};

/** Tables whose rows may still say 'default' for "no collaboration" in a file from before v16. */
const TABLES_WITH_DEFAULT_COLLABORATION = [
  'turns',
  'working_memory',
  'knowledge_memory',
  'knowledge_memory_audit',
  'knowledge_candidate',
  'knowledge_evidence',
  'context_monitor',
  'compaction_log',
  'work_items',
  'playbooks',
  'playbook_revisions',
  'associations',
  'memory_event_log',
  'session_state_current',
  'work_claims_current',
  'handoff_records',
];

/** Creates or upgrades the schema. A file that is up to date is not written to. */
export function createSQLiteSchema(database: Database.Database): void {
  useWriteAheadLog(database);
  database.pragma('foreign_keys = ON');
  if (readSchemaVersion(database) === CURRENT_SCHEMA_VERSION) return;

  // All in one transaction, stamped last: a crash leaves the file as it was. Another
  // process may have done the work while this one waited for the lock.
  database
    .transaction(() => {
      const version = readSchemaVersion(database);
      if (version !== CURRENT_SCHEMA_VERSION) migrate(database, version);
    })
    .immediate();
}

/** The version stamped in the file, 0 for a new one. Refuses a file of a newer library. */
function readSchemaVersion(database: Database.Database): number {
  if (!tableExists(database, 'schema_meta')) return 0;
  const stamp = database.prepare('SELECT schema_version FROM schema_meta WHERE id = 1');
  const version = Number(stamp.pluck().get() ?? 0);
  if (version > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `SQLite database was created by a newer version of ai-memory-layer ` +
        `(schema version ${version}); this build supports up to ${CURRENT_SCHEMA_VERSION}. ` +
        `Upgrade the library to open this database.`,
    );
  }
  // Early builds of 25 recorded receipts before they could keep the last answer seen.
  if (version === 25) {
    const receipt = columnNames(database, 'belief_receipt');
    if (!receipt.has('seen_digest') || !columnNames(database, 'belief_notice').has('notice_id')) return 24;
  }
  return version;
}

const hasIndex = (database: Database.Database, name: string): boolean =>
  (database.pragma(`index_info(${name})`) as unknown[]).length > 0;

/** Until its late changes, a file has an index that they drop: the first one only up to schema 23. */
const isBefore24 = (database: Database.Database): boolean =>
  hasIndex(database, 'idx_memory_event_entity_created');
/** No version takes the changes back, so once a connection has seen them it does not look again. */
const changed = new WeakSet<Database.Database>();
export function lacksLateChanges(database: Database.Database): boolean {
  if (changed.has(database)) return false;
  const lacks = isBefore24(database) || hasIndex(database, 'idx_km_reverify');
  if (!lacks) changed.add(database);
  return lacks;
}

/** Finds the summaries that were never read, before the first write has marked the others as after it. */
export function pendingSummaries(database: Database.Database): string {
  return `extracted_at IS NULL${isBefore24(database) ? ` AND id NOT IN (${READ_SUMMARIES})` : ''}`;
}

export function makeLateChanges(database: Database.Database, isOld = isBefore24(database)): void {
  if (isOld) {
    database.exec(
      `UPDATE working_memory SET extracted_at = created_at WHERE extracted_at IS NULL AND id IN (${READ_SUMMARIES})`,
    );
  }
  database.exec(LATE_CHANGES);
}

function forbidChanges(database: Database.Database): void {
  for (const [table, changeable] of Object.entries(CHANGEABLE_COLUMNS)) {
    const fixed = [...columnNames(database, table)].filter(
      (column) => !changeable.includes(column),
    );
    const refuse = `BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END`;
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE OF ${fixed.join(', ')} ON ${table} ${refuse};
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} ${refuse};
    `);
  }
}

function useWriteAheadLog(database: Database.Database): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (database.pragma('journal_mode', { simple: true }) !== 'wal') {
    try {
      database.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      const { code } = error as { code?: string };
      if (code === 'SQLITE_READONLY') return;
      if (code !== 'SQLITE_BUSY' || Date.now() > deadline) throw error;
      // SQLite does not wait for the lock that this switch needs.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function addMissingColumns(database: Database.Database): void {
  for (const [table, definitions] of Object.entries(ADDED_COLUMNS)) {
    const present = columnNames(database, table);
    if (present.size === 0) continue;
    for (const definition of definitions) {
      if (present.has(definition.split(' ', 1)[0]!)) continue;
      if (definition === COLLABORATION_ID) dropIndexes(database, table);
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    }
  }
}

function columnNames(database: Database.Database, table: string): Set<string> {
  const columns = database.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(columns.map(({ name }) => name));
}

/** The schema creates them again, with the columns they have now. */
function dropIndexes(database: Database.Database, table: string): void {
  const indexes = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
    )
    .all(table) as Array<{ name: string }>;
  for (const { name } of indexes) database.exec(`DROP INDEX ${name}`);
}

function migrate(database: Database.Database, existingVersion: number): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      schema_version INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  // ── Recovery: complete an interrupted v17→v18 copy ──────────────────────
  // If a prior run crashed after RENAME-to-_v17 but before the copy+drop
  // completed, `context_contracts_v17` still exists. Finish the copy so we
  // never leave stranded data. This runs first, before the version gate,
  // because the schema_version was not yet stamped when the interruption
  // happened (so `existingVersion` may still read as pre-18).
  rebuildContractsFromV17IfPresent(database);

  const facts = columnNames(database, 'knowledge_memory');
  addMissingColumns(database);
  if (facts.size > 0 && !facts.has('knowledge_state')) {
    database.prepare('UPDATE knowledge_memory SET verification_notes = ?').run(NEVER_JUDGED);
  }

  // Its UNIQUE constraint names the scope, and a constraint cannot be altered.
  const monitorLacksCollaboration =
    tableExists(database, 'context_monitor') &&
    !columnNames(database, 'context_monitor').has('collaboration_id');
  if (monitorLacksCollaboration) {
    database.exec('ALTER TABLE context_monitor RENAME TO context_monitor_v4');
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS turns (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id        TEXT    NOT NULL,
      tenant_id         TEXT    NOT NULL,
      system_id         TEXT    NOT NULL,
      workspace_id      TEXT    NOT NULL DEFAULT 'default',
      collaboration_id  TEXT    NOT NULL DEFAULT '',
      scope_id          TEXT    NOT NULL,
      actor             TEXT    NOT NULL,
      role              TEXT    NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
      content           TEXT    NOT NULL,
      priority          REAL    NOT NULL DEFAULT 1.0,
      token_estimate    INTEGER NOT NULL,
      created_at        INTEGER NOT NULL,
      archived_at       INTEGER,
      compaction_log_id INTEGER REFERENCES compaction_log(id),
      schema_version    INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);
    CREATE INDEX IF NOT EXISTS idx_turns_scope ON turns(${SCOPE});
    CREATE INDEX IF NOT EXISTS idx_turns_archived ON turns(archived_at);
    CREATE INDEX IF NOT EXISTS idx_turns_created ON turns(created_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
      content, content=turns, content_rowid=id
    );

    CREATE TRIGGER IF NOT EXISTS turns_ai AFTER INSERT ON turns BEGIN
      INSERT INTO turns_fts(rowid, content) VALUES (new.id, new.content);
    END;

    ${TURNS_REWORDED}

    CREATE TRIGGER IF NOT EXISTS turns_ad AFTER DELETE ON turns BEGIN
      INSERT INTO turns_fts(turns_fts, rowid, content) VALUES ('delete', old.id, old.content);
    END;

    CREATE TABLE IF NOT EXISTS working_memory (
      id                       INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id               TEXT    NOT NULL,
      tenant_id                TEXT    NOT NULL,
      system_id                TEXT    NOT NULL,
      workspace_id             TEXT    NOT NULL DEFAULT 'default',
      collaboration_id         TEXT    NOT NULL DEFAULT '',
      scope_id                 TEXT    NOT NULL,
      summary                  TEXT    NOT NULL,
      key_entities             TEXT    NOT NULL DEFAULT '[]',
      topic_tags               TEXT    NOT NULL DEFAULT '[]',
      turn_id_start            INTEGER NOT NULL,
      turn_id_end              INTEGER NOT NULL,
      turn_count               INTEGER NOT NULL,
      compaction_trigger       TEXT    NOT NULL,
      created_at               INTEGER NOT NULL,
      expires_at               INTEGER,
      promoted_to_knowledge_id INTEGER REFERENCES knowledge_memory(id),
      episode_recap            TEXT,
      extracted_at             INTEGER,
      schema_version           INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_wm_session ON working_memory(session_id);

    CREATE TABLE IF NOT EXISTS knowledge_memory (
      id                       INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id                TEXT    NOT NULL,
      system_id                TEXT    NOT NULL,
      workspace_id             TEXT    NOT NULL DEFAULT 'default',
      collaboration_id         TEXT    NOT NULL DEFAULT '',
      scope_id                 TEXT    NOT NULL,
      fact                     TEXT    NOT NULL,
      fact_type                TEXT    NOT NULL,
      knowledge_state          TEXT    NOT NULL DEFAULT 'trusted',
      knowledge_class          TEXT    NOT NULL DEFAULT 'project_fact',
      fact_subject             TEXT,
      fact_attribute           TEXT,
      fact_value               TEXT,
      normalized_fact          TEXT,
      slot_key                 TEXT,
      is_negated               INTEGER NOT NULL DEFAULT 0,
      source                   TEXT    NOT NULL,
      confidence               TEXT    NOT NULL DEFAULT 'high',
      confidence_score         REAL    NOT NULL DEFAULT 0.5,
      grounding_strength       TEXT    NOT NULL DEFAULT 'moderate',
      evidence_count           INTEGER NOT NULL DEFAULT 0,
      trust_score              REAL    NOT NULL DEFAULT 0.7,
      verification_status      TEXT    NOT NULL DEFAULT 'unverified',
      verification_notes       TEXT,
      last_verified_at         INTEGER,
      next_reverification_at   INTEGER,
      last_confirmed_at        INTEGER,
      confirmation_count       INTEGER NOT NULL DEFAULT 0,
      source_system_id         TEXT,
      source_scope_id          TEXT,
      source_collaboration_id  TEXT,
      source_working_memory_id INTEGER REFERENCES working_memory(id),
      source_turn_ids          TEXT    NOT NULL DEFAULT '[]',
      successful_use_count     INTEGER NOT NULL DEFAULT 0,
      failed_use_count         INTEGER NOT NULL DEFAULT 0,
      disputed_at             INTEGER,
      dispute_reason          TEXT,
      contradiction_score     REAL    NOT NULL DEFAULT 0,
      superseded_at           INTEGER,
      superseded_by_id         INTEGER REFERENCES knowledge_memory(id),
      retired_at               INTEGER,
      retired_reason           TEXT,
      visibility_class         TEXT    NOT NULL DEFAULT 'private',
      valid_from               INTEGER,
      valid_until              INTEGER,
      rationale                TEXT,
      tags                     TEXT    NOT NULL DEFAULT '[]',
      created_at               INTEGER NOT NULL,
      last_accessed_at         INTEGER NOT NULL,
      access_count             INTEGER NOT NULL DEFAULT 1,
      schema_version           INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_km_scope ON knowledge_memory(${SCOPE});
    CREATE INDEX IF NOT EXISTS idx_km_superseded ON knowledge_memory(superseded_by_id);
    CREATE INDEX IF NOT EXISTS idx_km_slot ON knowledge_memory(${SCOPE}, slot_key);
    CREATE INDEX IF NOT EXISTS idx_km_state_trust_class ON knowledge_memory(tenant_id, collaboration_id, knowledge_state, trust_score DESC, knowledge_class);
    CREATE INDEX IF NOT EXISTS idx_km_visibility ON knowledge_memory(${SCOPE}, visibility_class);

    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_memory_fts USING fts5(
      fact, content=knowledge_memory, content_rowid=id
    );

    CREATE TABLE IF NOT EXISTS knowledge_memory_audit (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id            TEXT    NOT NULL,
      system_id            TEXT    NOT NULL,
      workspace_id         TEXT    NOT NULL DEFAULT 'default',
      collaboration_id     TEXT    NOT NULL DEFAULT '',
      scope_id             TEXT    NOT NULL,
      working_memory_id    INTEGER REFERENCES working_memory(id),
      fact                 TEXT    NOT NULL,
      fact_type            TEXT    NOT NULL,
      fact_subject         TEXT,
      fact_attribute       TEXT,
      fact_value           TEXT,
      normalized_fact      TEXT,
      slot_key             TEXT,
      is_negated           INTEGER NOT NULL DEFAULT 0,
      confidence           TEXT    NOT NULL DEFAULT 'medium',
      confidence_score     REAL    NOT NULL DEFAULT 0.5,
      verification_status  TEXT    NOT NULL DEFAULT 'unverified',
      source_text          TEXT,
      decision             TEXT    NOT NULL,
      created_knowledge_id INTEGER REFERENCES knowledge_memory(id),
      related_knowledge_id INTEGER REFERENCES knowledge_memory(id),
      detail               TEXT,
      created_at           INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kma_scope ON knowledge_memory_audit(${SCOPE}, id DESC);

    CREATE TABLE IF NOT EXISTS knowledge_candidate (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id            TEXT    NOT NULL,
      system_id            TEXT    NOT NULL,
      workspace_id         TEXT    NOT NULL DEFAULT 'default',
      collaboration_id     TEXT    NOT NULL DEFAULT '',
      scope_id             TEXT    NOT NULL,
      working_memory_id    INTEGER NOT NULL REFERENCES working_memory(id) ON DELETE CASCADE,
      fact                 TEXT    NOT NULL,
      fact_type            TEXT    NOT NULL,
      knowledge_class      TEXT    NOT NULL,
      normalized_fact      TEXT    NOT NULL,
      slot_key             TEXT,
      confidence           TEXT    NOT NULL,
      source_summary       INTEGER NOT NULL DEFAULT 0,
      source_turns         INTEGER NOT NULL DEFAULT 1,
      grounding_strength   TEXT    NOT NULL DEFAULT 'weak',
      evidence_count       INTEGER NOT NULL DEFAULT 0,
      trust_score          REAL    NOT NULL DEFAULT 0,
      state                TEXT    NOT NULL DEFAULT 'candidate',
      promoted_knowledge_id INTEGER REFERENCES knowledge_memory(id) ON DELETE SET NULL,
      created_at           INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS idx_kc_scope_state_created
      ON knowledge_candidate(${SCOPE}, state, created_at DESC);

    CREATE TABLE IF NOT EXISTS knowledge_evidence (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id            TEXT    NOT NULL,
      system_id            TEXT    NOT NULL,
      workspace_id         TEXT    NOT NULL DEFAULT 'default',
      collaboration_id     TEXT    NOT NULL DEFAULT '',
      scope_id             TEXT    NOT NULL,
      knowledge_memory_id  INTEGER REFERENCES knowledge_memory(id) ON DELETE CASCADE,
      knowledge_candidate_id INTEGER REFERENCES knowledge_candidate(id) ON DELETE CASCADE,
      working_memory_id    INTEGER REFERENCES working_memory(id) ON DELETE CASCADE,
      turn_id              INTEGER REFERENCES turns(id) ON DELETE CASCADE,
      source_type          TEXT    NOT NULL,
      support_polarity     TEXT    NOT NULL,
      speaker_role         TEXT,
      actor                TEXT,
      excerpt              TEXT    NOT NULL,
      start_offset         INTEGER,
      end_offset           INTEGER,
      is_explicit          INTEGER NOT NULL DEFAULT 0,
      explicitness_score   REAL    NOT NULL DEFAULT 0,
      outcome              TEXT,
      created_at           INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS idx_ke_knowledge_memory
      ON knowledge_evidence(knowledge_memory_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_ke_candidate
      ON knowledge_evidence(knowledge_candidate_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS context_monitor (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id             TEXT    NOT NULL,
      system_id             TEXT    NOT NULL,
      workspace_id          TEXT    NOT NULL DEFAULT 'default',
      collaboration_id      TEXT    NOT NULL DEFAULT '',
      scope_id              TEXT    NOT NULL,
      compaction_state      TEXT    NOT NULL DEFAULT 'idle',
      last_compaction_at    INTEGER,
      active_turn_count     INTEGER NOT NULL DEFAULT 0,
      active_token_estimate INTEGER NOT NULL DEFAULT 0,
      compaction_score      INTEGER NOT NULL DEFAULT 0,
      updated_at            INTEGER NOT NULL,
      UNIQUE(${SCOPE})
    );

    CREATE TABLE IF NOT EXISTS compaction_log (
      id                        INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id                TEXT    NOT NULL,
      tenant_id                 TEXT    NOT NULL,
      system_id                 TEXT    NOT NULL,
      workspace_id              TEXT    NOT NULL DEFAULT 'default',
      collaboration_id          TEXT    NOT NULL DEFAULT '',
      scope_id                  TEXT    NOT NULL,
      trigger_type              TEXT    NOT NULL,
      turn_id_start             INTEGER NOT NULL,
      turn_id_end               INTEGER NOT NULL,
      turns_compacted           INTEGER NOT NULL,
      tokens_compacted_estimate INTEGER NOT NULL,
      working_memory_id         INTEGER NOT NULL REFERENCES working_memory(id),
      active_turn_count_before  INTEGER NOT NULL,
      active_turn_count_after   INTEGER NOT NULL,
      duration_ms               INTEGER NOT NULL,
      model_call_made           INTEGER NOT NULL DEFAULT 0,
      error                     TEXT,
      created_at                INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_context_monitor_scope_unique
      ON context_monitor(${SCOPE});

    CREATE INDEX IF NOT EXISTS idx_cl_scope ON compaction_log(${SCOPE});

    CREATE TABLE IF NOT EXISTS work_items (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id             TEXT,
      tenant_id              TEXT    NOT NULL,
      system_id              TEXT    NOT NULL,
      workspace_id           TEXT    NOT NULL DEFAULT 'default',
      collaboration_id       TEXT    NOT NULL DEFAULT '',
      scope_id               TEXT    NOT NULL,
      kind                   TEXT    NOT NULL,
      title                  TEXT    NOT NULL,
      detail                 TEXT,
      status                 TEXT    NOT NULL DEFAULT 'open',
      visibility_class       TEXT    NOT NULL DEFAULT 'private',
      source_working_memory_id INTEGER REFERENCES working_memory(id),
      version                INTEGER NOT NULL DEFAULT 1,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_work_items_scope ON work_items(${SCOPE}, status);
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS playbooks (
      id                       INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id                TEXT    NOT NULL,
      system_id                TEXT    NOT NULL,
      workspace_id             TEXT    NOT NULL DEFAULT 'default',
      collaboration_id         TEXT    NOT NULL DEFAULT '',
      scope_id                 TEXT    NOT NULL,
      title                    TEXT    NOT NULL,
      description              TEXT    NOT NULL,
      instructions             TEXT    NOT NULL,
      references_json          TEXT    NOT NULL DEFAULT '[]',
      templates                TEXT    NOT NULL DEFAULT '[]',
      scripts                  TEXT    NOT NULL DEFAULT '[]',
      assets                   TEXT    NOT NULL DEFAULT '[]',
      tags                     TEXT    NOT NULL DEFAULT '[]',
      rationale                TEXT,
      status                   TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'deprecated', 'archived')),
      visibility_class         TEXT    NOT NULL DEFAULT 'private',
      source_session_id        TEXT,
      source_working_memory_id INTEGER REFERENCES working_memory(id),
      revision_count           INTEGER NOT NULL DEFAULT 0,
      last_used_at             INTEGER,
      use_count                INTEGER NOT NULL DEFAULT 0,
      created_at               INTEGER NOT NULL,
      updated_at               INTEGER NOT NULL,
      schema_version           INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_pb_scope ON playbooks(${SCOPE});

    CREATE VIRTUAL TABLE IF NOT EXISTS playbooks_fts USING fts5(
      title, description, instructions, content=playbooks, content_rowid=id
    );
    -- 5.1.0 searches these two, and changes no row that they lack. Here they are empty. Whoever goes
    -- back stamps the file with the older number, and that fills them.
    CREATE TRIGGER IF NOT EXISTS schema_meta_went_back AFTER UPDATE OF schema_version ON schema_meta
      WHEN new.schema_version < old.schema_version BEGIN
      INSERT INTO knowledge_memory_fts(knowledge_memory_fts) VALUES ('rebuild');
      INSERT INTO playbooks_fts(playbooks_fts) VALUES ('rebuild');
    END;

    CREATE TABLE IF NOT EXISTS playbook_revisions (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id         TEXT    NOT NULL,
      system_id         TEXT    NOT NULL,
      workspace_id      TEXT    NOT NULL DEFAULT 'default',
      collaboration_id  TEXT    NOT NULL DEFAULT '',
      scope_id          TEXT    NOT NULL,
      playbook_id       INTEGER NOT NULL REFERENCES playbooks(id) ON DELETE CASCADE,
      instructions      TEXT    NOT NULL,
      revision_reason   TEXT    NOT NULL,
      source_session_id TEXT,
      created_at        INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pbr_playbook ON playbook_revisions(playbook_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS associations (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id         TEXT    NOT NULL,
      system_id         TEXT    NOT NULL,
      workspace_id      TEXT    NOT NULL DEFAULT 'default',
      collaboration_id  TEXT    NOT NULL DEFAULT '',
      scope_id          TEXT    NOT NULL,
      source_kind       TEXT    NOT NULL,
      source_id         INTEGER NOT NULL,
      target_kind       TEXT    NOT NULL,
      target_id         INTEGER NOT NULL,
      association_type   TEXT    NOT NULL,
      provenance        TEXT    NOT NULL DEFAULT 'inferred',
      confidence        REAL    NOT NULL DEFAULT 0.8,
      auto_generated    INTEGER NOT NULL DEFAULT 0,
      visibility_class  TEXT    NOT NULL DEFAULT 'private',
      created_at        INTEGER NOT NULL,
      UNIQUE(source_kind, source_id, target_kind, target_id, association_type)
    );

    CREATE INDEX IF NOT EXISTS idx_assoc_source ON associations(source_kind, source_id);
    CREATE INDEX IF NOT EXISTS idx_assoc_target ON associations(target_kind, target_id);
    CREATE INDEX IF NOT EXISTS idx_assoc_scope ON associations(${SCOPE});

    CREATE TABLE IF NOT EXISTS memory_event_log (
      event_id           INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id          TEXT    NOT NULL,
      system_id          TEXT    NOT NULL,
      workspace_id       TEXT    NOT NULL DEFAULT 'default',
      collaboration_id   TEXT    NOT NULL DEFAULT '',
      scope_id           TEXT    NOT NULL,
      session_id         TEXT,
      actor_id           TEXT,
      actor_kind         TEXT,
      actor_system_id    TEXT,
      actor_display_name TEXT,
      actor_metadata     TEXT,
      entity_kind        TEXT    NOT NULL,
      entity_id          TEXT    NOT NULL,
      event_type         TEXT    NOT NULL,
      payload            TEXT    NOT NULL DEFAULT '{}',
      causation_id       TEXT,
      correlation_id     TEXT,
      created_at         INTEGER NOT NULL,
      recorded_at        INTEGER, -- null where a version before v23 wrote
      before_event_id    INTEGER -- the event that left the thing as it was before, in place of a payload.before
    );

    CREATE INDEX IF NOT EXISTS idx_memory_event_scope_created
      ON memory_event_log(${SCOPE}, created_at, event_id);
    CREATE INDEX IF NOT EXISTS idx_memory_event_session_created
      ON memory_event_log(session_id, created_at, event_id);
    CREATE INDEX IF NOT EXISTS idx_memory_event_correlation
      ON memory_event_log(correlation_id);

    CREATE TABLE IF NOT EXISTS memory_head (
      tenant_id         TEXT    PRIMARY KEY,
      last_event_id     INTEGER NOT NULL DEFAULT 0,
      last_recorded_at  INTEGER NOT NULL DEFAULT 0,
      last_ruling_id    INTEGER NOT NULL DEFAULT 0,
      cutover_event_id  INTEGER,
      cutover_at        INTEGER, -- since when its log holds everything, if later than that of the store
      upgrade_cursor    TEXT
    );

    CREATE TABLE IF NOT EXISTS session_state_current (
      tenant_id          TEXT    NOT NULL,
      system_id          TEXT    NOT NULL,
      workspace_id       TEXT    NOT NULL DEFAULT 'default',
      collaboration_id   TEXT    NOT NULL DEFAULT '',
      scope_id           TEXT    NOT NULL,
      session_id         TEXT    NOT NULL,
      current_objective  TEXT,
      blockers           TEXT    NOT NULL DEFAULT '[]',
      assumptions        TEXT    NOT NULL DEFAULT '[]',
      pending_decisions  TEXT    NOT NULL DEFAULT '[]',
      active_tools       TEXT    NOT NULL DEFAULT '[]',
      recent_outputs     TEXT    NOT NULL DEFAULT '[]',
      updated_at         INTEGER NOT NULL,
      source_event_id    INTEGER,
      PRIMARY KEY (${SCOPE}, session_id)
    );

    CREATE TABLE IF NOT EXISTS projection_watermarks (
      projection_name    TEXT PRIMARY KEY,
      last_event_id      INTEGER NOT NULL DEFAULT 0,
      updated_at         INTEGER NOT NULL,
      cutover_at         INTEGER,
      metadata           TEXT
    );

    -- Current-state projection only; historical claim transitions are moved to
    -- work_claims_history when a work item is reclaimed (see 0.1). This table
    -- holds at most one row per work_item_id (enforced by UNIQUE below).
    CREATE TABLE IF NOT EXISTS work_claims_current (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id          TEXT    NOT NULL,
      system_id          TEXT    NOT NULL,
      workspace_id       TEXT    NOT NULL DEFAULT 'default',
      collaboration_id   TEXT    NOT NULL DEFAULT '',
      scope_id           TEXT    NOT NULL,
      work_item_id       INTEGER NOT NULL UNIQUE REFERENCES work_items(id) ON DELETE CASCADE,
      session_id         TEXT,
      actor_kind         TEXT    NOT NULL,
      actor_id           TEXT    NOT NULL,
      actor_system_id    TEXT,
      actor_display_name TEXT,
      actor_metadata     TEXT,
      claim_token        TEXT    NOT NULL,
      status             TEXT    NOT NULL DEFAULT 'active',
      claimed_at         INTEGER NOT NULL,
      expires_at         INTEGER NOT NULL,
      released_at        INTEGER,
      release_reason     TEXT,
      source_event_id    INTEGER,
      visibility_class   TEXT    NOT NULL DEFAULT 'private',
      version            INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_work_claims_actor_status
      ON work_claims_current(actor_kind, actor_id, status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_work_claims_scope_visibility
      ON work_claims_current(${SCOPE}, visibility_class);

    -- v20: history of displaced (expired/released) claims. Preserves each
    -- claim's original id so getWorkClaimById and claim listings continue to
    -- surface historical claims. No UNIQUE(work_item_id): many historical
    -- claims may exist per work item.
    CREATE TABLE IF NOT EXISTS work_claims_history (
      id                 INTEGER PRIMARY KEY,
      tenant_id          TEXT    NOT NULL,
      system_id          TEXT    NOT NULL,
      workspace_id       TEXT    NOT NULL DEFAULT 'default',
      collaboration_id   TEXT    NOT NULL DEFAULT '',
      scope_id           TEXT    NOT NULL,
      work_item_id       INTEGER NOT NULL,
      session_id         TEXT,
      actor_kind         TEXT    NOT NULL,
      actor_id           TEXT    NOT NULL,
      actor_system_id    TEXT,
      actor_display_name TEXT,
      actor_metadata     TEXT,
      claim_token        TEXT    NOT NULL,
      status             TEXT    NOT NULL,
      claimed_at         INTEGER NOT NULL,
      expires_at         INTEGER NOT NULL,
      released_at        INTEGER,
      release_reason     TEXT,
      source_event_id    INTEGER,
      visibility_class   TEXT    NOT NULL DEFAULT 'private',
      version            INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_work_claims_history_work_item
      ON work_claims_history(work_item_id, claimed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_work_claims_history_scope
      ON work_claims_history(${SCOPE}, claimed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_work_claims_history_actor_status
      ON work_claims_history(actor_kind, actor_id, status);

    CREATE TABLE IF NOT EXISTS handoff_records (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id          TEXT    NOT NULL,
      system_id          TEXT    NOT NULL,
      workspace_id       TEXT    NOT NULL DEFAULT 'default',
      collaboration_id   TEXT    NOT NULL DEFAULT '',
      scope_id           TEXT    NOT NULL,
      work_item_id       INTEGER NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
      session_id         TEXT,
      from_actor_kind    TEXT    NOT NULL,
      from_actor_id      TEXT    NOT NULL,
      from_actor_system_id TEXT,
      from_actor_display_name TEXT,
      from_actor_metadata TEXT,
      to_actor_kind      TEXT    NOT NULL,
      to_actor_id        TEXT    NOT NULL,
      to_actor_system_id TEXT,
      to_actor_display_name TEXT,
      to_actor_metadata  TEXT,
      summary            TEXT    NOT NULL,
      context_bundle_ref TEXT,
      status             TEXT    NOT NULL DEFAULT 'pending',
      created_at         INTEGER NOT NULL,
      accepted_at        INTEGER,
      rejected_at        INTEGER,
      canceled_at        INTEGER,
      expires_at         INTEGER,
      decision_reason    TEXT,
      source_event_id    INTEGER,
      visibility_class   TEXT    NOT NULL DEFAULT 'private',
      version            INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_handoffs_to_actor_status
      ON handoff_records(to_actor_kind, to_actor_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_handoffs_from_actor_status
      ON handoff_records(from_actor_kind, from_actor_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_handoffs_work_item_status
      ON handoff_records(work_item_id, status);

    CREATE TABLE IF NOT EXISTS source_documents (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      -- 3.9: tenant_id is NOT NULL without a '' default so a document can never be
      -- silently ingested into the empty/global tenant. Callers always supply it
      -- via normalizeScope (which rejects an empty tenant); the other scope
      -- columns retain '' defaults as legitimate "unscoped-within-tenant" values.
      tenant_id          TEXT    NOT NULL,
      system_id          TEXT    NOT NULL DEFAULT '',
      workspace_id       TEXT    NOT NULL DEFAULT '',
      collaboration_id   TEXT    NOT NULL DEFAULT '',
      scope_id           TEXT    NOT NULL DEFAULT '',
      title              TEXT    NOT NULL,
      content_hash       TEXT    NOT NULL,
      mime_type          TEXT    NOT NULL DEFAULT 'text/plain',
      url                TEXT,
      metadata           TEXT    NOT NULL DEFAULT '{}',
      status             TEXT    NOT NULL DEFAULT 'pending',
      fact_count         INTEGER NOT NULL DEFAULT 0,
      token_estimate     INTEGER NOT NULL DEFAULT 0,
      created_at         INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      processed_at       INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_source_documents_scope
      ON source_documents(tenant_id, system_id, scope_id);
    CREATE INDEX IF NOT EXISTS idx_source_documents_hash
      ON source_documents(content_hash, tenant_id, system_id, scope_id);

    CREATE TABLE IF NOT EXISTS scope_config (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id         TEXT    NOT NULL,
      system_id         TEXT    NOT NULL,
      workspace_id      TEXT    NOT NULL DEFAULT 'default',
      collaboration_id  TEXT    NOT NULL DEFAULT '',
      scope_id          TEXT    NOT NULL,
      config_key        TEXT    NOT NULL,
      config_value      TEXT    NOT NULL,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_scope_config_key
      ON scope_config(${SCOPE}, config_key);

    CREATE TABLE IF NOT EXISTS knowledge_embeddings (
      knowledge_memory_id INTEGER PRIMARY KEY REFERENCES knowledge_memory(id) ON DELETE CASCADE,
      vector              BLOB    NOT NULL,
      dimensions          INTEGER,
      model               TEXT    NOT NULL DEFAULT 'unknown',
      created_at          INTEGER NOT NULL
    );
  `);

  // ──────────────────────────── exports (v25) ────────────────────────────
  database.exec(`
    CREATE TABLE IF NOT EXISTS store_secret (
      id                 INTEGER PRIMARY KEY CHECK (id = 1),
      secret             BLOB    NOT NULL
    );
  `);
  database.prepare('INSERT OR IGNORE INTO store_secret VALUES (1, ?)').run(newSecret());

  // ──────────────────────────── word search (v25) ────────────────────────────
  // See createWordIndex. An entry holds no text, so a row that is changed or deleted by hand
  // cannot be taken out: the index of its kind is then built anew.
  database.exec(`
    CREATE TABLE IF NOT EXISTS word_index (
      kind               TEXT    PRIMARY KEY,
      through            INTEGER NOT NULL
    );
    -- Without 'link' the facts were indexed before their links were, so that is done again.
    UPDATE word_index SET through = -1
      WHERE kind = 'fact' AND NOT EXISTS (SELECT 1 FROM word_index WHERE kind = 'link');
    INSERT OR IGNORE INTO word_index (kind, through) VALUES ('fact', 0), ('link', 0), ('turn', 0);
    CREATE TABLE IF NOT EXISTS word_shelf (
      shelf              INTEGER PRIMARY KEY,
      kind               TEXT    NOT NULL,
      name               TEXT    NOT NULL,
      texts              INTEGER NOT NULL DEFAULT 0,
      words              INTEGER NOT NULL DEFAULT 0,
      UNIQUE (kind, name)
    );
    CREATE TABLE IF NOT EXISTS word_count (
      shelf              INTEGER NOT NULL,
      word               TEXT    NOT NULL,
      holders            INTEGER NOT NULL,
      most               INTEGER NOT NULL,
      shortest           INTEGER NOT NULL,
      PRIMARY KEY (shelf, word)
    ) WITHOUT ROWID;
    ${indexWordsOf('fact', 'knowledge_memory', 'fact, visibility_class')}
    ${indexWordsOf('turn', 'turns', 'content')}
  `);

  // ──────────────────────────── beliefs (v24) ────────────────────────────
  // Every reference carries the tenant, so no row can rest on one of another tenant.
  database.exec(`
    CREATE TABLE IF NOT EXISTS belief_node (
      node_id            INTEGER PRIMARY KEY,
      tenant_id          TEXT    NOT NULL,
      system_id          TEXT    NOT NULL,
      workspace_id       TEXT    NOT NULL,
      collaboration_id   TEXT    NOT NULL,
      scope_id           TEXT    NOT NULL,
      visibility_class   TEXT    NOT NULL,
      kind               TEXT    NOT NULL CHECK (kind IN ('source', 'claim', 'part')),
      ref_kind           TEXT    NOT NULL,
      ref_id             INTEGER NOT NULL,
      start_offset       INTEGER NOT NULL DEFAULT -1,
      end_offset         INTEGER NOT NULL DEFAULT -1,
      origin             TEXT,
      voice              TEXT,
      occasion           TEXT,
      stance             TEXT,
      said_at            INTEGER,
      carried_state      TEXT,
      claim_key          TEXT,
      slot_key           TEXT,
      value_key          TEXT,
      event_id           INTEGER NOT NULL,
      standing           TEXT    NOT NULL,
      voices             INTEGER NOT NULL DEFAULT 0,
      authority          INTEGER NOT NULL DEFAULT 0,
      level              INTEGER NOT NULL DEFAULT 0,
      witness            INTEGER,
      UNIQUE (tenant_id, node_id),
      CHECK (standing <> 'trusted' OR voices >= 2 OR authority = 1)
    );

    -- The voice of a claim is a part of its cache. A fact can be taught twice in one second.
    DROP INDEX IF EXISTS belief_node_by_ref;
    CREATE UNIQUE INDEX belief_node_by_ref ON belief_node (
      tenant_id, ref_kind, ref_id, kind, start_offset, end_offset,
      COALESCE(origin, ''),
      CASE kind WHEN 'source' THEN COALESCE(voice, '') ELSE '' END,
      COALESCE(stance, ''),
      COALESCE(said_at, -1),
      CASE WHEN kind = 'source' AND ref_kind = 'fact' THEN event_id ELSE 0 END,
      -- A revised text has other lines in the same places.
      CASE kind WHEN 'part' THEN COALESCE('=' || value_key, '') ELSE '' END
    );
    CREATE INDEX IF NOT EXISTS belief_node_by_claim ON belief_node
      (tenant_id, claim_key, system_id, workspace_id, collaboration_id, scope_id) WHERE claim_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS belief_node_by_slot ON belief_node
      (tenant_id, slot_key, system_id, workspace_id, collaboration_id, scope_id) WHERE slot_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS belief_support (
      support_id         INTEGER PRIMARY KEY,
      tenant_id          TEXT    NOT NULL,
      out_node           INTEGER NOT NULL,
      event_id           INTEGER NOT NULL,
      role               TEXT    NOT NULL CHECK (role IN ('for', 'against', 'echo', 'shown', 'noted')),
      recipe             TEXT,
      UNIQUE (tenant_id, support_id),
      FOREIGN KEY (tenant_id, out_node) REFERENCES belief_node (tenant_id, node_id)
    );
    CREATE INDEX IF NOT EXISTS belief_support_by_node ON belief_support (tenant_id, out_node);

    CREATE TABLE IF NOT EXISTS belief_input (
      tenant_id          TEXT    NOT NULL,
      support_id         INTEGER NOT NULL,
      in_node            INTEGER NOT NULL,
      PRIMARY KEY (support_id, in_node),
      FOREIGN KEY (tenant_id, support_id) REFERENCES belief_support (tenant_id, support_id),
      FOREIGN KEY (tenant_id, in_node) REFERENCES belief_node (tenant_id, node_id)
    );
    CREATE INDEX IF NOT EXISTS belief_input_uses ON belief_input (tenant_id, in_node);

    CREATE TABLE IF NOT EXISTS belief_ruling (
      ruling_id          INTEGER PRIMARY KEY,
      tenant_id          TEXT    NOT NULL,
      event_id           INTEGER NOT NULL,
      act                TEXT    NOT NULL
        CHECK (act IN ('withdraw', 'reject', 'refuse', 'close', 'propose', 'confirm', 'restore')),
      node_id            INTEGER,
      ref_kind           TEXT,
      ref_id             INTEGER,
      start_offset       INTEGER,
      end_offset         INTEGER,
      reach              TEXT    NOT NULL,
      home_scope         TEXT    NOT NULL,
      claim_key          TEXT,
      slot_key           TEXT,
      value_key          TEXT,
      ruled_at           INTEGER NOT NULL,
      by_principal       TEXT    NOT NULL,
      by_voice           TEXT    NOT NULL,
      reason             TEXT    NOT NULL,
      refers_to          INTEGER,
      proposes           TEXT,
      replacement        INTEGER,
      settled            INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (tenant_id, node_id) REFERENCES belief_node (tenant_id, node_id)
    );
    CREATE INDEX IF NOT EXISTS belief_ruling_by_ref ON belief_ruling (tenant_id, ref_kind, ref_id);
    CREATE INDEX IF NOT EXISTS belief_ruling_by_claim ON belief_ruling (tenant_id, claim_key);
    CREATE INDEX IF NOT EXISTS belief_ruling_by_slot ON belief_ruling (tenant_id, slot_key);
    CREATE INDEX IF NOT EXISTS belief_ruling_unsettled ON belief_ruling (tenant_id) WHERE settled = 0;

    CREATE TABLE IF NOT EXISTS belief_receipt (
      receipt_id         INTEGER PRIMARY KEY,
      tenant_id          TEXT    NOT NULL,
      home_scope         TEXT    NOT NULL,
      event_id           INTEGER NOT NULL,
      turn_id            INTEGER,
      label              TEXT,
      question           TEXT    NOT NULL,
      asked_at           INTEGER NOT NULL,
      policy_hash        TEXT    NOT NULL,
      digest             TEXT    NOT NULL,
      context            TEXT    NOT NULL,
      seen_digest        TEXT,
      due_at             INTEGER,
      outcome            TEXT,
      closed_at          INTEGER
    );
    CREATE INDEX IF NOT EXISTS belief_receipt_by_event ON belief_receipt (tenant_id, home_scope, event_id);
    CREATE INDEX IF NOT EXISTS belief_receipt_kept ON belief_receipt (tenant_id)
      WHERE label IS NOT NULL AND closed_at IS NULL;

    CREATE TABLE IF NOT EXISTS belief_notice (
      notice_id          INTEGER PRIMARY KEY,
      tenant_id          TEXT    NOT NULL,
      receipt_id         INTEGER NOT NULL,
      cause_event_id     INTEGER NOT NULL,
      state              TEXT    NOT NULL CHECK (state IN ('pending', 'changed', 'unchanged')),
      UNIQUE (receipt_id, cause_event_id)
    );
  `);

  // ──────────────────────────── context governance (v18) ────────────────────────────
  database.exec(`
    CREATE TABLE IF NOT EXISTS context_contracts (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id         TEXT    NOT NULL,
      system_id         TEXT    NOT NULL,
      workspace_id      TEXT    NOT NULL DEFAULT 'default',
      collaboration_id  TEXT    NOT NULL DEFAULT '',
      scope_id          TEXT    NOT NULL,
      name              TEXT,
      is_default        INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      is_deleted        INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
      contract_json     TEXT,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      CHECK (
        (is_default = 1 AND name IS NULL) OR
        (is_default = 0 AND name IS NOT NULL)
      ),
      CHECK (
        (is_deleted = 0 AND contract_json IS NOT NULL) OR
        (is_deleted = 1 AND contract_json IS NULL)
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ctx_contract_scope_default
      ON context_contracts(${SCOPE})
      WHERE is_default = 1;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ctx_contract_scope_name
      ON context_contracts(${SCOPE}, name)
      WHERE is_default = 0;

    CREATE TABLE IF NOT EXISTS context_invariants (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id         TEXT    NOT NULL,
      system_id         TEXT    NOT NULL,
      workspace_id      TEXT    NOT NULL DEFAULT 'default',
      collaboration_id  TEXT    NOT NULL DEFAULT '',
      scope_id          TEXT    NOT NULL,
      invariant_id      TEXT    NOT NULL,
      title             TEXT,
      instruction       TEXT,
      severity          TEXT,
      scope_level       TEXT,
      is_deleted        INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      CHECK (
        (is_deleted = 0 AND title IS NOT NULL AND instruction IS NOT NULL) OR
        (is_deleted = 1 AND title IS NULL AND instruction IS NULL AND severity IS NULL AND scope_level IS NULL)
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ctx_invariant_scope_id
      ON context_invariants(${SCOPE}, invariant_id);

    CREATE TABLE IF NOT EXISTS context_escalation_policies (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id         TEXT    NOT NULL,
      system_id         TEXT    NOT NULL,
      workspace_id      TEXT    NOT NULL DEFAULT 'default',
      collaboration_id  TEXT    NOT NULL DEFAULT '',
      scope_id          TEXT    NOT NULL,
      policy_json       TEXT    NOT NULL,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ctx_escalation_scope
      ON context_escalation_policies(${SCOPE});
  `);

  if (existingVersion >= 17 && existingVersion < 18) {
    // Normal upgrade path: the live governance tables still hold v17-shaped
    // data. Rename them aside so the copy-with-transform below can rebuild
    // them. If a prior run already renamed (crash recovery), the rename is a
    // no-op because the _v17 tables already exist.
    renameContractsToV17(database);
    rebuildContractsFromV17IfPresent(database);
  }

  if (monitorLacksCollaboration) {
    database.exec(`
      INSERT INTO context_monitor
        (id, tenant_id, system_id, workspace_id, scope_id, compaction_state, last_compaction_at,
         active_turn_count, active_token_estimate, compaction_score, updated_at)
      SELECT id, tenant_id, system_id, workspace_id, scope_id, compaction_state, last_compaction_at,
             active_turn_count, active_token_estimate, compaction_score, updated_at
      FROM context_monitor_v4;
      DROP TABLE context_monitor_v4;
    `);
  }

  if (existingVersion < 15) {
    database.exec('UPDATE associations SET confidence = 0.8 WHERE confidence = 0.5');
  }

  if (existingVersion < 16) {
    for (const table of TABLES_WITH_DEFAULT_COLLABORATION) {
      database.exec(`UPDATE ${table} SET collaboration_id = '' WHERE collaboration_id = 'default'`);
    }
    database.exec(
      "UPDATE knowledge_memory SET source_collaboration_id = '' WHERE source_collaboration_id = 'default'",
    );
  }

  if (existingVersion < 21) {
    // A vector is packed as Float32, 4 bytes per dimension.
    database.exec(
      'UPDATE knowledge_embeddings SET dimensions = length(vector) / 4 WHERE dimensions IS NULL',
    );
  }

  if (existingVersion < 24 && tableHasRows(database, 'memory_head')) {
    // A file that went back to v22 for a while has events that no head knows of.
    database.exec(`
      INSERT INTO memory_head (tenant_id, last_event_id, cutover_event_id)
      SELECT tenant_id, MAX(event_id), MAX(event_id) FROM memory_event_log
      WHERE event_id > (SELECT MAX(last_event_id) FROM memory_head)
      GROUP BY tenant_id
      ON CONFLICT(tenant_id) DO UPDATE SET last_event_id = excluded.last_event_id;
      -- Rows of a version without beliefs have no node yet. In a file that went back, what was ruled
      -- before holds for them too.
      UPDATE memory_head SET upgrade_cursor =
        CASE WHEN last_ruling_id > 0 OR upgrade_cursor LIKE 'done %' THEN 'again 0' ELSE 'facts 0' END;
    `);
  }
  if (!tableHasRows(database, 'memory_event_log')) makeLateChanges(database, existingVersion < 24);
  forbidChanges(database);

  database
    .prepare(
      `INSERT INTO schema_meta (id, schema_version, updated_at)
       VALUES (1, ?, strftime('%s','now'))
       ON CONFLICT(id) DO UPDATE SET
         schema_version = excluded.schema_version,
         updated_at = excluded.updated_at`,
    )
    .run(CURRENT_SCHEMA_VERSION);
}

/** What the store signs with. A file that an unreleased build stamped with this version has none. */
export function secretOf(database: Database.Database): Buffer | null {
  if (!tableExists(database, 'store_secret')) return null;
  const secret = database.prepare('SELECT secret FROM store_secret').pluck().get();
  return (secret as Buffer | undefined) ?? null;
}

/** Returns true when a table with the given name exists. */
function tableExists(database: Database.Database, name: string): boolean {
  return !!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Returns true when the named table exists and holds at least one row. */
function tableHasRows(database: Database.Database, name: string): boolean {
  return tableExists(database, name) && !!database.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get();
}

/**
 * Rename the live v17 governance tables aside to `_v17` so the rebuild can copy
 * from them with the v17→v18 data transform. Safe to call when the `_v17`
 * tables already exist (crash recovery): the rename of an already-renamed table
 * is skipped. Only renames the live tables when their `_v17` counterparts do not
 * yet exist.
 */
function renameContractsToV17(database: Database.Database): void {
  if (
    tableExists(database, 'context_contracts') &&
    !tableExists(database, 'context_contracts_v17')
  ) {
    database.exec(`
      DROP INDEX IF EXISTS idx_ctx_contract_scope_default;
      DROP INDEX IF EXISTS idx_ctx_contract_scope_name;
      ALTER TABLE context_contracts RENAME TO context_contracts_v17;
    `);
  }
  if (
    tableExists(database, 'context_invariants') &&
    !tableExists(database, 'context_invariants_v17')
  ) {
    database.exec(`
      DROP INDEX IF EXISTS idx_ctx_invariant_scope_id;
      ALTER TABLE context_invariants RENAME TO context_invariants_v17;
    `);
  }
}

/**
 * Complete (or perform) the v17→v18 rebuild for whichever `_v17` governance
 * tables are present. This is the single code path for both the normal upgrade
 * (after {@link renameContractsToV17}) and crash recovery (where a prior run
 * left `_v17` tables stranded).
 *
 * DATA-SAFETY GUARD (plan 0.3c): the copy runs ONLY when the corresponding live
 * table is empty. This is the invariant that distinguishes the two safe states
 * from the dangerous one:
 *
 *  - Normal upgrade / new-code crash recovery: the RENAME moved the live rows
 *    into `_v17`, so the live table is absent or freshly (empty-)created. The
 *    copy completes the interrupted migration.
 *  - OLD-code stranded state: the old migration stamped the schema version
 *    BEFORE the rebuild, so a user could reopen with new code, write rows into
 *    the live table, and leave `_v17` stranded alongside a NON-empty live table.
 *    Blindly dropping+recopying would destroy those user-written rows. Instead
 *    we leave the live table untouched and rename the stale `_v17` aside to
 *    `*_v17_orphaned` so it stops re-triggering recovery, warning the operator
 *    that it holds pre-migration governance rows that were not auto-restored.
 *
 * Idempotent and a no-op when no `_v17` tables exist. Runs within the caller's
 * transaction so the whole operation is atomic.
 */
function rebuildContractsFromV17IfPresent(database: Database.Database): void {
  if (tableExists(database, 'context_contracts_v17')) {
    if (tableHasRows(database, 'context_contracts')) {
      // Live table already holds rows a user wrote after an interrupted OLD-code
      // migration. Do NOT overwrite them. Rename the stale copy aside so it stops
      // triggering recovery on every open, and tell the operator it was preserved
      // but not auto-restored.
      database.exec(`
        DROP TABLE IF EXISTS context_contracts_v17_orphaned;
        ALTER TABLE context_contracts_v17 RENAME TO context_contracts_v17_orphaned;
      `);
      console.warn(
        '[ai-memory-layer] Found stranded pre-migration governance data in ' +
          '"context_contracts_v17" alongside a non-empty live "context_contracts" ' +
          'table. To avoid destroying rows written after an interrupted migration, ' +
          'the live table was left untouched and the stale copy was renamed to ' +
          '"context_contracts_v17_orphaned". It was NOT auto-restored; inspect it ' +
          'manually if you need those rows and drop it once reconciled.',
      );
    } else {
      database.exec(`
      DROP INDEX IF EXISTS idx_ctx_contract_scope_default;
      DROP INDEX IF EXISTS idx_ctx_contract_scope_name;
      DROP TABLE IF EXISTS context_contracts;

      CREATE TABLE context_contracts (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id         TEXT    NOT NULL,
        system_id         TEXT    NOT NULL,
        workspace_id      TEXT    NOT NULL DEFAULT 'default',
        collaboration_id  TEXT    NOT NULL DEFAULT '',
        scope_id          TEXT    NOT NULL,
        name              TEXT,
        is_default        INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        is_deleted        INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
        contract_json     TEXT,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL,
        CHECK (
          (is_default = 1 AND name IS NULL) OR
          (is_default = 0 AND name IS NOT NULL)
        ),
        CHECK (
          (is_deleted = 0 AND contract_json IS NOT NULL) OR
          (is_deleted = 1 AND contract_json IS NULL)
        )
      );
      CREATE UNIQUE INDEX idx_ctx_contract_scope_default
        ON context_contracts(${SCOPE})
        WHERE is_default = 1;
      CREATE UNIQUE INDEX idx_ctx_contract_scope_name
        ON context_contracts(${SCOPE}, name)
        WHERE is_default = 0;

      INSERT INTO context_contracts (
        ${SCOPE},
        name, is_default, is_deleted, contract_json, created_at, updated_at
      )
      SELECT
        ${SCOPE},
        CASE WHEN is_default = 1 AND name = '__default__' THEN NULL ELSE name END,
        CASE WHEN is_default = 1 AND name = '__default__' THEN 1 ELSE 0 END,
        0,
        contract_json, created_at, updated_at
      FROM context_contracts_v17;

      DROP TABLE context_contracts_v17;
    `);
    }
  }

  if (tableExists(database, 'context_invariants_v17')) {
    if (tableHasRows(database, 'context_invariants')) {
      // See the contracts branch above: preserve the user-written live rows and
      // rename the stranded pre-migration copy aside instead of overwriting.
      database.exec(`
        DROP TABLE IF EXISTS context_invariants_v17_orphaned;
        ALTER TABLE context_invariants_v17 RENAME TO context_invariants_v17_orphaned;
      `);
      console.warn(
        '[ai-memory-layer] Found stranded pre-migration governance data in ' +
          '"context_invariants_v17" alongside a non-empty live "context_invariants" ' +
          'table. To avoid destroying rows written after an interrupted migration, ' +
          'the live table was left untouched and the stale copy was renamed to ' +
          '"context_invariants_v17_orphaned". It was NOT auto-restored; inspect it ' +
          'manually if you need those rows and drop it once reconciled.',
      );
    } else {
      database.exec(`
      DROP INDEX IF EXISTS idx_ctx_invariant_scope_id;
      DROP TABLE IF EXISTS context_invariants;

      CREATE TABLE context_invariants (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id         TEXT    NOT NULL,
        system_id         TEXT    NOT NULL,
        workspace_id      TEXT    NOT NULL DEFAULT 'default',
        collaboration_id  TEXT    NOT NULL DEFAULT '',
        scope_id          TEXT    NOT NULL,
        invariant_id      TEXT    NOT NULL,
        title             TEXT,
        instruction       TEXT,
        severity          TEXT,
        scope_level       TEXT,
        is_deleted        INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL,
        CHECK (
          (is_deleted = 0 AND title IS NOT NULL AND instruction IS NOT NULL) OR
          (is_deleted = 1 AND title IS NULL AND instruction IS NULL AND severity IS NULL AND scope_level IS NULL)
        )
      );
      CREATE UNIQUE INDEX idx_ctx_invariant_scope_id
        ON context_invariants(${SCOPE}, invariant_id);

      INSERT INTO context_invariants (
        ${SCOPE},
        invariant_id, title, instruction, severity, scope_level, is_deleted,
        created_at, updated_at
      )
      SELECT
        ${SCOPE},
        invariant_id, title, instruction, severity, scope_level, 0,
        created_at, updated_at
      FROM context_invariants_v17;

      DROP TABLE context_invariants_v17;
    `);
    }
  }
}
