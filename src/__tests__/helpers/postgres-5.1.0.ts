import type { Pool } from 'pg';

import { scopeValues } from '../../contracts/identity.js';
import type { MemoryScope } from '../../contracts/identity.js';

/** Takes a database back to how 5.1.0 left it, with every row kept. */
export async function backTo510(pool: Pool): Promise<void> {
  await pool.query(`
    DROP TABLE belief_notice, belief_receipt, belief_ruling, belief_input, belief_support, belief_node, store_secret;
    DROP TRIGGER trg_memory_event_log_append_only ON memory_event_log;
    DROP FUNCTION memory_append_only();
    DROP FUNCTION memory_words_waiting() CASCADE;
    DROP TABLE word_shelf, word_entry, word_count, word_backlog;
    DROP INDEX idx_event_log_entity, idx_event_log_scope, idx_event_log_recorded, idx_event_log_new_facts, idx_turns_in_session, idx_turns_active, idx_km_rank;
    DROP TRIGGER trg_memory_event_order ON memory_event_log;
    DROP FUNCTION memory_event_order();
    DROP TABLE memory_head, work_claims_history;
    DROP INDEX idx_turns_scope_newest;
    ALTER TABLE memory_event_log DROP COLUMN recorded_at, DROP COLUMN before_event_id;
    ALTER TABLE working_memory DROP COLUMN extracted_at;
    ALTER TABLE knowledge_memory DROP COLUMN retired_reason, DROP COLUMN said_at;
    DELETE FROM projection_watermarks;
    DELETE FROM schema_version WHERE version >= 23;
  `);
}

/** Adds a fact as a process of 5.1.0 does that is still running after the upgrade. */
export async function insertAs510(pool: Pool, scope: MemoryScope, fact: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO knowledge_memory (tenant_id, system_id, workspace_id, collaboration_id, scope_id, fact, fact_type, source)
       VALUES ($1, $2, $3, $4, $5, $6, 'reference', 'manual') RETURNING *`,
      [...scopeValues(scope), fact],
    );
    await client.query(
      `INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, entity_kind, entity_id, event_type, payload, created_at)
       VALUES ($1, $2, $3, $4, $5, 'knowledge_memory', $6, 'knowledge.created', $7, $8)`,
      [...scopeValues(scope), String(rows[0].id), JSON.stringify({ after: rows[0] }), rows[0].created_at],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}
