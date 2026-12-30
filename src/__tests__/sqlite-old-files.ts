import Database from 'better-sqlite3';

const SCOPE = `
  tenant_id TEXT NOT NULL, system_id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT 'default', scope_id TEXT NOT NULL`;
const HERE = "'acme', 'assistant', 'thread-1'";

const searchIndexOf = (table: string, index: string, prefix: string, column: string) => `
  CREATE VIRTUAL TABLE ${index} USING fts5(${column}, content=${table}, content_rowid=id);
  CREATE TRIGGER ${prefix}_ai AFTER INSERT ON ${table} BEGIN
    INSERT INTO ${index}(rowid, ${column}) VALUES (new.id, new.${column});
  END;
  CREATE TRIGGER ${prefix}_au AFTER UPDATE ON ${table} BEGIN
    INSERT INTO ${index}(${index}, rowid, ${column}) VALUES ('delete', old.id, old.${column});
    INSERT INTO ${index}(rowid, ${column}) VALUES (new.id, new.${column});
  END;`;

/** A file as 2.0.0 left it, before events, collaborations and knowledge states: one turn, two summaries, one fact, one monitor. */
export function createFileOf200(path: string): void {
  const db = new Database(path);
  db.pragma('foreign_keys = OFF');
  db.exec(`
    CREATE TABLE schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, ${SCOPE}, actor TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')), content TEXT NOT NULL, priority REAL NOT NULL DEFAULT 1.0,
      token_estimate INTEGER NOT NULL, created_at INTEGER NOT NULL, archived_at INTEGER,
      compaction_log_id INTEGER REFERENCES compaction_log(id), schema_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX idx_turns_scope ON turns(tenant_id, system_id, workspace_id, scope_id);
    CREATE TABLE working_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, ${SCOPE}, summary TEXT NOT NULL,
      key_entities TEXT NOT NULL DEFAULT '[]', topic_tags TEXT NOT NULL DEFAULT '[]', turn_id_start INTEGER NOT NULL, turn_id_end INTEGER NOT NULL,
      turn_count INTEGER NOT NULL, compaction_trigger TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER,
      promoted_to_knowledge_id INTEGER REFERENCES knowledge_memory(id), schema_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE knowledge_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ${SCOPE}, fact TEXT NOT NULL, fact_type TEXT NOT NULL, fact_subject TEXT, fact_attribute TEXT,
      fact_value TEXT, normalized_fact TEXT, slot_key TEXT, is_negated INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL,
      confidence TEXT NOT NULL DEFAULT 'high', confidence_score REAL NOT NULL DEFAULT 0.5, verification_status TEXT NOT NULL DEFAULT 'unverified',
      verification_notes TEXT, source_working_memory_id INTEGER REFERENCES working_memory(id), source_turn_ids TEXT NOT NULL DEFAULT '[]',
      superseded_by_id INTEGER REFERENCES knowledge_memory(id), retired_at INTEGER, created_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL,
      access_count INTEGER NOT NULL DEFAULT 1, schema_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE context_monitor (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ${SCOPE}, compaction_state TEXT NOT NULL DEFAULT 'idle', last_compaction_at INTEGER,
      active_turn_count INTEGER NOT NULL DEFAULT 0, active_token_estimate INTEGER NOT NULL DEFAULT 0, compaction_score INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL, UNIQUE(tenant_id, system_id, workspace_id, scope_id)
    );
    ${searchIndexOf('turns', 'turns_fts', 'turns', 'content')}
    ${searchIndexOf('knowledge_memory', 'knowledge_memory_fts', 'km', 'fact')}
    INSERT INTO schema_meta VALUES (1, 4, 0);
    INSERT INTO turns (session_id, tenant_id, system_id, scope_id, actor, role, content, token_estimate, created_at)
      VALUES ('s1', ${HERE}, 'ann', 'user', 'The office is in Paris.', 5, 1000);
    INSERT INTO working_memory (session_id, tenant_id, system_id, scope_id, summary, turn_id_start, turn_id_end, turn_count, compaction_trigger, created_at)
      VALUES ('s1', ${HERE}, 'gave a fact', 1, 1, 1, 'manual', 1100), ('s1', ${HERE}, 'gave nothing', 1, 1, 1, 'manual', 1200);
    INSERT INTO knowledge_memory (tenant_id, system_id, scope_id, fact, fact_type, source, source_working_memory_id, created_at, last_accessed_at)
      VALUES (${HERE}, 'the office is in Paris', 'entity', 'working_memory', 1, 1100, 1100);
    INSERT INTO context_monitor (tenant_id, system_id, scope_id, active_turn_count, updated_at) VALUES (${HERE}, 7, 1200);
  `);
  db.close();
}

const SCOPE_COLUMNS = 'tenant_id, system_id, workspace_id, collaboration_id, scope_id';
const TURNS_AU = `
    CREATE TRIGGER turns_au AFTER UPDATE ON turns BEGIN
      INSERT INTO turns_fts(turns_fts, rowid, content) VALUES ('delete', old.id, old.content);
      INSERT INTO turns_fts(rowid, content) VALUES (new.id, new.content);
    END;`;
/** What word search used before schema 25, on two tables that are still there. */
const OLD_WORDS = `
    CREATE TRIGGER km_ai AFTER INSERT ON knowledge_memory BEGIN
      INSERT INTO knowledge_memory_fts(rowid, fact) VALUES (new.id, new.fact);
    END;

    CREATE TRIGGER km_au AFTER UPDATE ON knowledge_memory BEGIN
      INSERT INTO knowledge_memory_fts(knowledge_memory_fts, rowid, fact) VALUES ('delete', old.id, old.fact);
      INSERT INTO knowledge_memory_fts(rowid, fact) VALUES (new.id, new.fact);
    END;

    CREATE TRIGGER km_ad AFTER DELETE ON knowledge_memory BEGIN
      INSERT INTO knowledge_memory_fts(knowledge_memory_fts, rowid, fact) VALUES ('delete', old.id, old.fact);
    END;

    CREATE TRIGGER pb_ai AFTER INSERT ON playbooks BEGIN
      INSERT INTO playbooks_fts(rowid, title, description, instructions) VALUES (new.id, new.title, new.description, new.instructions);
    END;

    CREATE TRIGGER pb_au AFTER UPDATE ON playbooks BEGIN
      INSERT INTO playbooks_fts(playbooks_fts, rowid, title, description, instructions) VALUES ('delete', old.id, old.title, old.description, old.instructions);
      INSERT INTO playbooks_fts(rowid, title, description, instructions) VALUES (new.id, new.title, new.description, new.instructions);
    END;

    CREATE TRIGGER pb_ad AFTER DELETE ON playbooks BEGIN
      INSERT INTO playbooks_fts(playbooks_fts, rowid, title, description, instructions) VALUES ('delete', old.id, old.title, old.description, old.instructions);
    END;

    INSERT INTO knowledge_memory_fts(knowledge_memory_fts) VALUES ('rebuild');
    INSERT INTO playbooks_fts(playbooks_fts) VALUES ('rebuild');`;

/** Takes from an up-to-date file what schema 24 did not have, and gives it back what 25 took away. */
export function turnInto24(path: string): void {
  const db = new Database(path);
  db.exec(`
    DROP TRIGGER schema_meta_went_back;
    ALTER TABLE belief_receipt DROP COLUMN seen_digest;
    DROP TRIGGER knowledge_memory_reworded; DROP TRIGGER knowledge_memory_removed;
    DROP TRIGGER turns_reworded; DROP TRIGGER turns_removed; DROP TRIGGER turns_au;
    DROP TABLE fact_words; DROP TABLE turn_words;
    DROP TABLE word_index; DROP TABLE word_shelf; DROP TABLE word_count;
    DROP TABLE store_secret;
    DROP INDEX idx_km_rank; DROP INDEX idx_turns_active; DROP INDEX idx_wm_newest;
    DROP INDEX idx_km_due; DROP INDEX idx_km_dated; DROP INDEX idx_km_idle;
    CREATE INDEX idx_km_reverify ON knowledge_memory
      (knowledge_state, next_reverification_at, knowledge_class, trust_score DESC);
    DROP INDEX idx_km_without_reason;
    CREATE INDEX idx_km_without_reason ON knowledge_memory (${SCOPE_COLUMNS})
      WHERE retired_at IS NOT NULL AND retired_reason IS NULL AND superseded_by_id IS NULL;
    CREATE INDEX idx_wm_scope ON working_memory (${SCOPE_COLUMNS});
    CREATE INDEX idx_km_access ON knowledge_memory(access_count);
    CREATE INDEX idx_km_last_accessed ON knowledge_memory(last_accessed_at);
    ${TURNS_AU}
    ${OLD_WORDS}
    UPDATE schema_meta SET schema_version = 24;
  `);
  db.close();
}

/** The same for schema 23. */
export function turnInto23(path: string): void {
  turnInto24(path);
  const db = new Database(path);
  db.pragma('foreign_keys = OFF');
  const added = db
    .prepare(
      "SELECT type, name FROM sqlite_master WHERE name LIKE 'memory_event_log_%' OR type = 'table' AND name LIKE 'belief_%' ORDER BY type DESC",
    )
    .all() as Array<{ type: string; name: string }>;
  for (const { type, name } of added) db.exec(`DROP ${type} ${name}`);
  db.exec(`
    DROP INDEX memory_event_by_entity;
    DROP INDEX memory_event_by_time;
    DROP INDEX idx_km_tenant;
    ALTER TABLE memory_event_log DROP COLUMN before_event_id;
    CREATE INDEX idx_memory_event_entity_created ON memory_event_log(entity_kind, entity_id, created_at, event_id);
    UPDATE memory_head SET upgrade_cursor = NULL;
    UPDATE schema_meta SET schema_version = 23;
  `);
  db.close();
}

/** Takes from an up-to-date file what 5.1.0 did not have. */
export function turnInto510(path: string): void {
  turnInto23(path);
  const db = new Database(path);
  db.exec(`
    DROP TABLE memory_head;
    ALTER TABLE memory_event_log DROP COLUMN recorded_at;
    ALTER TABLE working_memory DROP COLUMN extracted_at;
    DROP INDEX idx_km_without_reason;
    ALTER TABLE knowledge_memory DROP COLUMN retired_reason;
    UPDATE schema_meta SET schema_version = 22;
  `);
  db.close();
}
