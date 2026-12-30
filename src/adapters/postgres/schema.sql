-- PostgreSQL 14 or later; pgvector is optional.
-- Written in migrations.ts, which a test compares with this file. migratePostgres(pool) does the same,
-- but lets others write while it builds the last indexes, and indexes the words of what is there.

CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS turns (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'user',
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  archived_at BIGINT,
  compaction_log_id BIGINT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);

CREATE TABLE IF NOT EXISTS working_memory (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  key_entities JSONB NOT NULL DEFAULT '[]',
  topic_tags JSONB NOT NULL DEFAULT '[]',
  turn_id_start BIGINT NOT NULL,
  turn_id_end BIGINT NOT NULL,
  turn_count INTEGER NOT NULL DEFAULT 0,
  compaction_trigger TEXT NOT NULL DEFAULT 'soft',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired')),
  expires_at BIGINT,
  promoted_to_knowledge_id BIGINT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);

CREATE TABLE IF NOT EXISTS knowledge_memory (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  fact TEXT NOT NULL,
  fact_type TEXT NOT NULL CHECK (fact_type IN ('preference', 'entity', 'decision', 'constraint', 'reference')),
  fact_subject TEXT,
  fact_attribute TEXT,
  fact_value TEXT,
  normalized_fact TEXT,
  slot_key TEXT,
  is_negated BOOLEAN NOT NULL DEFAULT FALSE,
  source TEXT NOT NULL CHECK (source IN ('user_stated', 'promoted_from_working', 'manual')),
  confidence TEXT NOT NULL DEFAULT 'medium',
  source_working_memory_id BIGINT,
  superseded_by_id BIGINT,
  retired_at BIGINT,
  access_count INTEGER NOT NULL DEFAULT 1,
  last_accessed_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);

CREATE TABLE IF NOT EXISTS knowledge_memory_audit (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  working_memory_id BIGINT,
  fact TEXT NOT NULL,
  fact_type TEXT NOT NULL,
  fact_subject TEXT,
  fact_attribute TEXT,
  fact_value TEXT,
  normalized_fact TEXT,
  slot_key TEXT,
  is_negated BOOLEAN NOT NULL DEFAULT FALSE,
  confidence TEXT NOT NULL DEFAULT 'medium',
  source_text TEXT,
  decision TEXT NOT NULL,
  detail TEXT,
  related_knowledge_id BIGINT,
  created_knowledge_id BIGINT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);

CREATE TABLE IF NOT EXISTS work_items (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  session_id TEXT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'objective' CHECK (kind IN ('objective', 'unresolved_work', 'constraint')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'blocked', 'done')),
  detail TEXT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);

CREATE TABLE IF NOT EXISTS context_monitor (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  compaction_state TEXT NOT NULL DEFAULT 'idle',
  active_turn_count INTEGER NOT NULL DEFAULT 0,
  active_token_estimate INTEGER NOT NULL DEFAULT 0,
  compaction_score REAL NOT NULL DEFAULT 0,
  last_compaction_at BIGINT,
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);

CREATE TABLE IF NOT EXISTS compaction_log (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  turn_id_start BIGINT NOT NULL,
  turn_id_end BIGINT NOT NULL,
  turns_compacted INTEGER NOT NULL DEFAULT 0,
  tokens_compacted_estimate INTEGER NOT NULL DEFAULT 0,
  working_memory_id BIGINT NOT NULL,
  active_turn_count_before INTEGER NOT NULL DEFAULT 0,
  active_turn_count_after INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  model_call_made BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);

-- What a 2.0.0 database lacks. New columns are listed only here.
ALTER TABLE turns
  ADD COLUMN IF NOT EXISTS collaboration_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS priority REAL NOT NULL DEFAULT 1.0,
  ADD COLUMN IF NOT EXISTS schema_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE working_memory
  ADD COLUMN IF NOT EXISTS collaboration_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS episode_recap JSONB,
  ADD COLUMN IF NOT EXISTS schema_version INTEGER NOT NULL DEFAULT 1;
-- Nobody judged facts older than knowledge_state, so those are not trusted.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attrelid = 'knowledge_memory'::regclass AND attname = 'knowledge_state'
  ) THEN
    ALTER TABLE knowledge_memory
      ADD COLUMN knowledge_state TEXT NOT NULL DEFAULT 'provisional',
      ADD COLUMN IF NOT EXISTS verification_notes TEXT;
    UPDATE knowledge_memory SET verification_notes = 'from_before_knowledge_states';
  END IF;
END $$;
ALTER TABLE knowledge_memory
  ALTER COLUMN knowledge_state SET DEFAULT 'trusted',
  ADD COLUMN IF NOT EXISTS collaboration_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS visibility_class TEXT NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS knowledge_class TEXT NOT NULL DEFAULT 'project_fact',
  ADD COLUMN IF NOT EXISTS confidence_score REAL NOT NULL DEFAULT 0.5,
  ADD COLUMN IF NOT EXISTS grounding_strength TEXT NOT NULL DEFAULT 'moderate',
  ADD COLUMN IF NOT EXISTS evidence_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS trust_score REAL NOT NULL DEFAULT 0.7,
  ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS verification_notes TEXT,
  ADD COLUMN IF NOT EXISTS last_verified_at BIGINT,
  ADD COLUMN IF NOT EXISTS next_reverification_at BIGINT,
  ADD COLUMN IF NOT EXISTS last_confirmed_at BIGINT,
  ADD COLUMN IF NOT EXISTS confirmation_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS source_system_id TEXT,
  ADD COLUMN IF NOT EXISTS source_scope_id TEXT,
  ADD COLUMN IF NOT EXISTS source_collaboration_id TEXT,
  ADD COLUMN IF NOT EXISTS source_turn_ids JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS successful_use_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS failed_use_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS disputed_at BIGINT,
  ADD COLUMN IF NOT EXISTS dispute_reason TEXT,
  ADD COLUMN IF NOT EXISTS contradiction_score REAL NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS superseded_at BIGINT,
  ADD COLUMN IF NOT EXISTS valid_from BIGINT,
  ADD COLUMN IF NOT EXISTS valid_until BIGINT,
  ADD COLUMN IF NOT EXISTS rationale TEXT,
  ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS schema_version INTEGER NOT NULL DEFAULT 1,
  DROP CONSTRAINT IF EXISTS knowledge_memory_confidence_check,
  ADD CONSTRAINT knowledge_memory_confidence_check CHECK (confidence IN ('high', 'medium', 'low'));
ALTER TABLE knowledge_memory_audit
  ADD COLUMN IF NOT EXISTS collaboration_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS confidence_score REAL NOT NULL DEFAULT 0.5,
  ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'unverified',
  ALTER COLUMN working_memory_id DROP NOT NULL,
  ALTER COLUMN source_text DROP NOT NULL;
ALTER TABLE work_items
  ADD COLUMN IF NOT EXISTS collaboration_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS visibility_class TEXT NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS source_working_memory_id BIGINT,
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
  ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE context_monitor
  ADD COLUMN IF NOT EXISTS collaboration_id TEXT NOT NULL DEFAULT '',
  DROP CONSTRAINT IF EXISTS context_monitor_tenant_id_system_id_workspace_id_scope_id_key;
ALTER TABLE compaction_log
  ADD COLUMN IF NOT EXISTS collaboration_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS error TEXT;

CREATE INDEX IF NOT EXISTS idx_turns_scope ON turns (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns (session_id);
CREATE INDEX IF NOT EXISTS idx_turns_status ON turns (status);
CREATE INDEX IF NOT EXISTS idx_turns_created ON turns (created_at);
CREATE INDEX IF NOT EXISTS idx_wm_scope ON working_memory (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
CREATE INDEX IF NOT EXISTS idx_wm_session ON working_memory (session_id);
CREATE INDEX IF NOT EXISTS idx_wm_status ON working_memory (status);
CREATE INDEX IF NOT EXISTS idx_km_scope ON knowledge_memory (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
CREATE INDEX IF NOT EXISTS idx_km_active ON knowledge_memory (superseded_by_id, retired_at);
CREATE INDEX IF NOT EXISTS idx_km_fact_type ON knowledge_memory (fact_type);
CREATE INDEX IF NOT EXISTS idx_km_slot_key ON knowledge_memory (slot_key);
CREATE INDEX IF NOT EXISTS idx_km_reverify
  ON knowledge_memory (knowledge_state, next_reverification_at, knowledge_class, trust_score DESC);
CREATE INDEX IF NOT EXISTS idx_kma_scope ON knowledge_memory_audit (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
CREATE INDEX IF NOT EXISTS idx_wi_scope ON work_items (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
CREATE INDEX IF NOT EXISTS idx_cl_scope ON compaction_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
-- The name that UNIQUE (...) gave this index before 6.0.
CREATE UNIQUE INDEX IF NOT EXISTS context_monitor_tenant_id_system_id_workspace_id_collaborat_key
  ON context_monitor (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
CREATE TABLE IF NOT EXISTS knowledge_candidate (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  working_memory_id BIGINT NOT NULL REFERENCES working_memory(id) ON DELETE CASCADE,
  fact TEXT NOT NULL,
  fact_type TEXT NOT NULL,
  knowledge_class TEXT NOT NULL,
  normalized_fact TEXT NOT NULL,
  slot_key TEXT,
  confidence TEXT NOT NULL,
  source_summary BOOLEAN NOT NULL DEFAULT FALSE,
  source_turns BOOLEAN NOT NULL DEFAULT TRUE,
  grounding_strength TEXT NOT NULL DEFAULT 'weak',
  evidence_count INTEGER NOT NULL DEFAULT 0,
  trust_score REAL NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'candidate',
  promoted_knowledge_id BIGINT REFERENCES knowledge_memory(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);
CREATE INDEX IF NOT EXISTS idx_kc_scope_state_created
  ON knowledge_candidate (tenant_id, system_id, workspace_id, collaboration_id, scope_id, state, created_at DESC);

CREATE TABLE IF NOT EXISTS source_documents (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'text/plain',
  url TEXT,
  metadata JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  fact_count INTEGER NOT NULL DEFAULT 0,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  processed_at BIGINT
);
ALTER TABLE source_documents ALTER COLUMN tenant_id DROP DEFAULT;
CREATE INDEX IF NOT EXISTS idx_source_documents_scope ON source_documents (tenant_id, system_id, scope_id);
CREATE INDEX IF NOT EXISTS idx_source_documents_hash
  ON source_documents (content_hash, tenant_id, system_id, scope_id);

CREATE TABLE IF NOT EXISTS knowledge_evidence (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  knowledge_memory_id BIGINT REFERENCES knowledge_memory(id) ON DELETE CASCADE,
  knowledge_candidate_id BIGINT REFERENCES knowledge_candidate(id) ON DELETE CASCADE,
  working_memory_id BIGINT REFERENCES working_memory(id) ON DELETE CASCADE,
  turn_id BIGINT REFERENCES turns(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  support_polarity TEXT NOT NULL,
  speaker_role TEXT,
  actor TEXT,
  excerpt TEXT NOT NULL,
  start_offset INTEGER,
  end_offset INTEGER,
  is_explicit BOOLEAN NOT NULL DEFAULT FALSE,
  explicitness_score REAL NOT NULL DEFAULT 0,
  outcome TEXT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);
ALTER TABLE knowledge_evidence
  ADD COLUMN IF NOT EXISTS source_document_id BIGINT REFERENCES source_documents(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_ke_knowledge_memory ON knowledge_evidence (knowledge_memory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ke_candidate ON knowledge_evidence (knowledge_candidate_id, created_at DESC);

CREATE TABLE IF NOT EXISTS playbooks (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  instructions TEXT NOT NULL,
  references_json JSONB NOT NULL DEFAULT '[]',
  templates JSONB NOT NULL DEFAULT '[]',
  scripts JSONB NOT NULL DEFAULT '[]',
  assets JSONB NOT NULL DEFAULT '[]',
  tags JSONB NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'deprecated', 'archived')),
  source_session_id TEXT,
  source_working_memory_id BIGINT REFERENCES working_memory(id),
  revision_count INTEGER NOT NULL DEFAULT 0,
  last_used_at BIGINT,
  use_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  schema_version INTEGER NOT NULL DEFAULT 1
);
ALTER TABLE playbooks
  ADD COLUMN IF NOT EXISTS visibility_class TEXT NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS rationale TEXT;
CREATE INDEX IF NOT EXISTS idx_pb_scope ON playbooks (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
CREATE TABLE IF NOT EXISTS playbook_revisions (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  playbook_id BIGINT NOT NULL REFERENCES playbooks(id) ON DELETE CASCADE,
  instructions TEXT NOT NULL,
  revision_reason TEXT NOT NULL,
  source_session_id TEXT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);
CREATE INDEX IF NOT EXISTS idx_pbr_playbook ON playbook_revisions (playbook_id, created_at DESC);

CREATE TABLE IF NOT EXISTS associations (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_id BIGINT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id BIGINT NOT NULL,
  association_type TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.8,
  auto_generated BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  UNIQUE (source_kind, source_id, target_kind, target_id, association_type)
);
ALTER TABLE associations
  ADD COLUMN IF NOT EXISTS visibility_class TEXT NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS provenance TEXT NOT NULL DEFAULT 'inferred',
  ALTER COLUMN confidence SET DEFAULT 0.8;
-- 0.5 was the default before version 13. Since then somebody chose it.
UPDATE associations SET confidence = 0.8
WHERE confidence = 0.5 AND NOT EXISTS (SELECT 1 FROM schema_version WHERE version >= 13);
CREATE INDEX IF NOT EXISTS idx_assoc_source ON associations (source_kind, source_id);
CREATE INDEX IF NOT EXISTS idx_assoc_target ON associations (target_kind, target_id);
CREATE INDEX IF NOT EXISTS idx_assoc_scope ON associations (tenant_id, system_id, workspace_id, collaboration_id, scope_id);

CREATE TABLE IF NOT EXISTS memory_event_log (
  event_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  session_id TEXT,
  actor_id TEXT,
  entity_kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  causation_id TEXT,
  correlation_id TEXT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
);
ALTER TABLE memory_event_log
  ADD COLUMN IF NOT EXISTS actor_kind TEXT,
  ADD COLUMN IF NOT EXISTS actor_system_id TEXT,
  ADD COLUMN IF NOT EXISTS actor_display_name TEXT,
  ADD COLUMN IF NOT EXISTS actor_metadata JSONB;
CREATE INDEX IF NOT EXISTS idx_event_log_scope_created
  ON memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, created_at, event_id);
CREATE INDEX IF NOT EXISTS idx_event_log_entity_created
  ON memory_event_log (entity_kind, entity_id, created_at, event_id);
CREATE INDEX IF NOT EXISTS idx_event_log_session_created ON memory_event_log (session_id, created_at, event_id);
CREATE INDEX IF NOT EXISTS idx_event_log_correlation ON memory_event_log (correlation_id);

CREATE TABLE IF NOT EXISTS session_state_current (
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  current_objective TEXT,
  blockers JSONB NOT NULL DEFAULT '[]',
  assumptions JSONB NOT NULL DEFAULT '[]',
  pending_decisions JSONB NOT NULL DEFAULT '[]',
  active_tools JSONB NOT NULL DEFAULT '[]',
  recent_outputs JSONB NOT NULL DEFAULT '[]',
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  source_event_id BIGINT,
  PRIMARY KEY (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id)
);

CREATE TABLE IF NOT EXISTS projection_watermarks (
  projection_name TEXT PRIMARY KEY,
  last_event_id BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  cutover_at BIGINT,
  metadata JSONB
);

-- Holds the newest claim of each work item.
CREATE TABLE IF NOT EXISTS work_claims_current (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  work_item_id BIGINT NOT NULL UNIQUE REFERENCES work_items(id) ON DELETE CASCADE,
  session_id TEXT,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_system_id TEXT,
  actor_display_name TEXT,
  actor_metadata JSONB,
  claim_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  claimed_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  released_at BIGINT,
  release_reason TEXT,
  source_event_id BIGINT,
  visibility_class TEXT NOT NULL DEFAULT 'private',
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_work_claims_actor_status
  ON work_claims_current (actor_kind, actor_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_work_claims_scope_visibility
  ON work_claims_current (tenant_id, system_id, workspace_id, collaboration_id, scope_id, visibility_class);

CREATE TABLE IF NOT EXISTS handoff_records (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  work_item_id BIGINT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  session_id TEXT,
  from_actor_kind TEXT NOT NULL,
  from_actor_id TEXT NOT NULL,
  from_actor_system_id TEXT,
  from_actor_display_name TEXT,
  from_actor_metadata JSONB,
  to_actor_kind TEXT NOT NULL,
  to_actor_id TEXT NOT NULL,
  to_actor_system_id TEXT,
  to_actor_display_name TEXT,
  to_actor_metadata JSONB,
  summary TEXT NOT NULL,
  context_bundle_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  accepted_at BIGINT,
  rejected_at BIGINT,
  canceled_at BIGINT,
  expires_at BIGINT,
  decision_reason TEXT,
  source_event_id BIGINT,
  visibility_class TEXT NOT NULL DEFAULT 'private',
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_handoffs_to_actor_status
  ON handoff_records (to_actor_kind, to_actor_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_handoffs_from_actor_status
  ON handoff_records (from_actor_kind, from_actor_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_handoffs_work_item_status ON handoff_records (work_item_id, status);

CREATE TABLE IF NOT EXISTS scope_config (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  config_key TEXT NOT NULL,
  config_value TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scope_config_key ON scope_config (tenant_id, system_id, workspace_id, collaboration_id, scope_id, config_key);

CREATE TABLE IF NOT EXISTS context_contracts (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  name TEXT,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  contract_json TEXT,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  CHECK ((is_default AND name IS NULL) OR (NOT is_default AND name IS NOT NULL)),
  CHECK ((NOT is_deleted AND contract_json IS NOT NULL) OR (is_deleted AND contract_json IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ctx_contract_scope_default
  ON context_contracts (tenant_id, system_id, workspace_id, collaboration_id, scope_id) WHERE is_default;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ctx_contract_scope_name
  ON context_contracts (tenant_id, system_id, workspace_id, collaboration_id, scope_id, name) WHERE NOT is_default;

CREATE TABLE IF NOT EXISTS context_invariants (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  invariant_id TEXT NOT NULL,
  title TEXT,
  instruction TEXT,
  severity TEXT,
  scope_level TEXT,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  CHECK (
    (NOT is_deleted AND title IS NOT NULL AND instruction IS NOT NULL) OR
    (is_deleted AND title IS NULL AND instruction IS NULL AND severity IS NULL AND scope_level IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ctx_invariant_scope_id
  ON context_invariants (tenant_id, system_id, workspace_id, collaboration_id, scope_id, invariant_id);

CREATE TABLE IF NOT EXISTS context_escalation_policies (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT),
  UNIQUE (tenant_id, system_id, workspace_id, collaboration_id, scope_id)
);

ALTER TABLE turns ADD COLUMN IF NOT EXISTS search_vector TSVECTOR;
CREATE INDEX IF NOT EXISTS idx_turns_fts ON turns USING GIN (search_vector);
CREATE OR REPLACE FUNCTION turns_search_trigger() RETURNS TRIGGER AS $$
BEGIN
  NEW.search_vector := to_tsvector('english', concat_ws(' ', NEW.content));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER trg_turns_search BEFORE INSERT OR UPDATE ON turns
  FOR EACH ROW EXECUTE FUNCTION turns_search_trigger();

ALTER TABLE knowledge_memory ADD COLUMN IF NOT EXISTS search_vector TSVECTOR;
CREATE INDEX IF NOT EXISTS idx_km_fts ON knowledge_memory USING GIN (search_vector);
CREATE OR REPLACE FUNCTION knowledge_memory_search_trigger() RETURNS TRIGGER AS $$
BEGIN
  NEW.search_vector := to_tsvector('english', concat_ws(' ', NEW.fact));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER trg_km_search BEFORE INSERT OR UPDATE ON knowledge_memory
  FOR EACH ROW EXECUTE FUNCTION knowledge_memory_search_trigger();

ALTER TABLE playbooks ADD COLUMN IF NOT EXISTS search_vector TSVECTOR;
CREATE INDEX IF NOT EXISTS idx_pb_fts ON playbooks USING GIN (search_vector);
CREATE OR REPLACE FUNCTION playbooks_search_trigger() RETURNS TRIGGER AS $$
BEGIN
  NEW.search_vector := to_tsvector('english', concat_ws(' ', NEW.title, NEW.description, NEW.instructions));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER trg_pb_search BEFORE INSERT OR UPDATE ON playbooks
  FOR EACH ROW EXECUTE FUNCTION playbooks_search_trigger();

INSERT INTO schema_version (version) VALUES
  (1), (9), (10), (11), (12), (13), (14), (15), (16), (20), (21)
ON CONFLICT DO NOTHING;

-- Ids are taken under the lock on the tenant's head, so a reader never sees a later one first.
-- 5.1.0 takes no lock of its own; this keeps its events in order too.
CREATE OR REPLACE FUNCTION memory_event_order() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO memory_head AS head (tenant_id, last_event_id, last_recorded_at)
  VALUES (NEW.tenant_id, NEW.event_id, FLOOR(EXTRACT(EPOCH FROM clock_timestamp())))
  ON CONFLICT (tenant_id) DO UPDATE SET
    last_event_id = nextval('memory_event_log_event_id_seq'),
    last_recorded_at = GREATEST(head.last_recorded_at, FLOOR(EXTRACT(EPOCH FROM clock_timestamp())))
  RETURNING last_event_id, last_recorded_at INTO NEW.event_id, NEW.recorded_at;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  upgraded_at BIGINT;
  last_before BIGINT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('ai-memory-layer'), hashtext(current_schema()));
  IF EXISTS (SELECT 1 FROM schema_version WHERE version >= 23) THEN
    RETURN;
  END IF;
  CREATE TABLE IF NOT EXISTS memory_head (
    tenant_id TEXT PRIMARY KEY,
    last_event_id BIGINT NOT NULL DEFAULT 0,
    last_recorded_at BIGINT NOT NULL DEFAULT 0,
    last_ruling_id BIGINT NOT NULL DEFAULT 0,
    cutover_event_id BIGINT,
    cutover_at BIGINT, -- since when its log holds everything, if later than that of the store
    upgrade_cursor TEXT
  );
  -- All locks first, and in the order in which writers take them, or the two end in deadlocks.
  LOCK TABLE memory_head, knowledge_memory, working_memory, turns, memory_event_log;

  ALTER TABLE memory_event_log ADD COLUMN IF NOT EXISTS recorded_at BIGINT;
  ALTER TABLE working_memory ADD COLUMN IF NOT EXISTS extracted_at BIGINT;
  ALTER TABLE knowledge_memory ADD COLUMN IF NOT EXISTS retired_reason TEXT;

  CREATE TABLE IF NOT EXISTS work_claims_history (LIKE work_claims_current, PRIMARY KEY (id));
  CREATE INDEX IF NOT EXISTS idx_work_claims_history_scope
    ON work_claims_history (tenant_id, system_id, workspace_id, collaboration_id, scope_id, claimed_at DESC);
  CREATE INDEX IF NOT EXISTS idx_turns_scope_newest ON turns (tenant_id, system_id, workspace_id, collaboration_id, scope_id, id);

  upgraded_at := FLOOR(EXTRACT(EPOCH FROM clock_timestamp()));
  SELECT COALESCE(MAX(event_id), 0) INTO last_before FROM memory_event_log;

  -- Of an old summary only this tells whether its facts were taken out.
  UPDATE working_memory w SET extracted_at = w.created_at
  WHERE w.extracted_at IS NULL AND (
    EXISTS (SELECT 1 FROM knowledge_memory WHERE source_working_memory_id = w.id)
    OR EXISTS (SELECT 1 FROM knowledge_evidence WHERE working_memory_id = w.id)
    OR EXISTS (SELECT 1 FROM knowledge_memory_audit WHERE working_memory_id = w.id));

  INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    entity_kind, entity_id, event_type, payload, correlation_id, created_at, recorded_at)
  SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    'turn', id::text, 'turn.seeded', jsonb_build_object('after', to_jsonb(t) - '{status,search_vector}'::text[]), 'temporal-cutover-v1', upgraded_at, upgraded_at
  FROM turns t
  WHERE NOT EXISTS (
    SELECT 1 FROM memory_event_log e
    WHERE e.entity_kind = 'turn' AND e.entity_id = t.id::text AND e.event_type IN ('turn.created', 'turn.seeded')
  )
  ORDER BY id;
  INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    entity_kind, entity_id, event_type, payload, correlation_id, created_at, recorded_at)
  SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    'working_memory', id::text, 'working_memory.seeded', jsonb_build_object('after', to_jsonb(t) - 'status'), 'temporal-cutover-v1', upgraded_at, upgraded_at
  FROM working_memory t
  WHERE NOT EXISTS (
    SELECT 1 FROM memory_event_log e
    WHERE e.entity_kind = 'working_memory' AND e.entity_id = t.id::text AND e.event_type IN ('working_memory.created', 'working_memory.seeded')
  )
  ORDER BY id;
  INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    entity_kind, entity_id, event_type, payload, correlation_id, created_at, recorded_at)
  SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, NULL,
    'knowledge_memory', id::text, 'knowledge.seeded', jsonb_build_object('after', to_jsonb(t) - 'search_vector'), 'temporal-cutover-v1', upgraded_at, upgraded_at
  FROM knowledge_memory t
  WHERE NOT EXISTS (
    SELECT 1 FROM memory_event_log e
    WHERE e.entity_kind = 'knowledge_memory' AND e.entity_id = t.id::text AND e.event_type IN ('knowledge.created', 'knowledge.seeded')
  )
  ORDER BY id;
  INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    entity_kind, entity_id, event_type, payload, correlation_id, created_at, recorded_at)
  SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    'work_item', id::text, 'work_item.seeded', jsonb_build_object('after', to_jsonb(t)), 'temporal-cutover-v1', upgraded_at, upgraded_at
  FROM work_items t
  WHERE NOT EXISTS (
    SELECT 1 FROM memory_event_log e
    WHERE e.entity_kind = 'work_item' AND e.entity_id = t.id::text AND e.event_type IN ('work_item.created', 'work_item.seeded')
  )
  ORDER BY id;
  INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    entity_kind, entity_id, event_type, payload, correlation_id, created_at, recorded_at)
  SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, NULL,
    'association', id::text, 'association.seeded', jsonb_build_object('after', to_jsonb(t)), 'temporal-cutover-v1', upgraded_at, upgraded_at
  FROM associations t
  WHERE NOT EXISTS (
    SELECT 1 FROM memory_event_log e
    WHERE e.entity_kind = 'association' AND e.entity_id = t.id::text AND e.event_type IN ('association.created', 'association.seeded')
  )
  ORDER BY id;
  INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id,
    entity_kind, entity_id, event_type, payload, correlation_id, created_at, recorded_at)
  SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, source_session_id,
    'playbook', id::text, 'playbook.seeded', jsonb_build_object('after', to_jsonb(t) - '{references_json,search_vector}'::text[] || jsonb_build_object('references', references_json)), 'temporal-cutover-v1', upgraded_at, upgraded_at
  FROM playbooks t
  WHERE NOT EXISTS (
    SELECT 1 FROM memory_event_log e
    WHERE e.entity_kind = 'playbook' AND e.entity_id = t.id::text AND e.event_type IN ('playbook.created', 'playbook.seeded')
  )
  ORDER BY id;

  -- There are heads already if an earlier attempt at this step was cut short.
  -- A replay is exact from before the upgrade if the log of the tenant was complete, else from here on.
  INSERT INTO memory_head AS head (tenant_id, last_event_id, last_recorded_at, cutover_event_id, cutover_at)
  SELECT tenant_id, MAX(event_id), upgraded_at, MAX(event_id), CASE WHEN MAX(event_id) > last_before THEN upgraded_at END
  FROM memory_event_log GROUP BY tenant_id
  ON CONFLICT (tenant_id) DO UPDATE SET
    last_event_id = EXCLUDED.last_event_id,
    last_recorded_at = GREATEST(head.last_recorded_at, EXCLUDED.last_recorded_at),
    cutover_event_id = EXCLUDED.cutover_event_id,
    cutover_at = EXCLUDED.cutover_at;
  INSERT INTO projection_watermarks (projection_name, last_event_id, updated_at, cutover_at)
  SELECT 'temporal', COALESCE(MAX(event_id), 0), upgraded_at, COALESCE(MIN(created_at), upgraded_at) FROM memory_event_log
  ON CONFLICT (projection_name) DO UPDATE SET cutover_at = EXCLUDED.cutover_at
  WHERE projection_watermarks.cutover_at IS NULL;

  CREATE OR REPLACE TRIGGER trg_memory_event_order BEFORE INSERT ON memory_event_log
    FOR EACH ROW EXECUTE FUNCTION memory_event_order();
  INSERT INTO schema_version (version, applied_at) VALUES (23, to_timestamp(upgraded_at));
END $$;

-- When its host said the fact. Null where 5.1.0 wrote the row, which knows of no rulings.
ALTER TABLE knowledge_memory ADD COLUMN IF NOT EXISTS said_at BIGINT;
-- What an older version retired. Stays empty in a database that this version began.
CREATE INDEX IF NOT EXISTS idx_km_without_reason ON knowledge_memory (tenant_id, system_id, workspace_id, collaboration_id, scope_id)
  WHERE retired_at IS NOT NULL AND retired_reason IS NULL AND superseded_by_id IS NULL;
-- The event that left the thing as it was before this one, in place of a payload.before.
ALTER TABLE memory_event_log ADD COLUMN IF NOT EXISTS before_event_id BIGINT;
-- The writes of these tenants give their facts the nodes that belief programs need.
UPDATE memory_head SET upgrade_cursor = 'facts 0' WHERE upgrade_cursor IS NULL AND cutover_event_id IS NOT NULL;

CREATE OR REPLACE FUNCTION memory_words_waiting() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    WITH gone AS (DELETE FROM word_shelf WHERE kind = TG_ARGV[0] RETURNING shelf),
      uncounted AS (DELETE FROM word_count USING gone WHERE word_count.shelf = gone.shelf)
    DELETE FROM word_entry USING gone WHERE word_entry.shelf = gone.shelf;
    DELETE FROM word_backlog WHERE kind = TG_ARGV[0];
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    -- A writer who holds the head may just be indexing the text as it was.
    PERFORM 1 FROM memory_head WHERE tenant_id = OLD.tenant_id FOR UPDATE;
    -- Of a word that nobody has any more nothing stays, nor of an empty shelf, whose name is a scope.
    WITH gone AS (
      DELETE FROM word_entry entry USING word_shelf WHERE id = OLD.id AND word_shelf.shelf = entry.shelf AND kind = TG_ARGV[0]
      RETURNING entry.shelf, word, entry.times
    ), fewer AS (
      UPDATE word_count held SET holders = holders - 1, times = held.times - gone.times
      FROM gone WHERE held.shelf = gone.shelf AND held.word = gone.word AND holders > 1
    ), last AS (
      DELETE FROM word_count held USING gone WHERE held.shelf = gone.shelf AND held.word = gone.word AND holders = 1
      RETURNING held.shelf, held.word
    )
    DELETE FROM word_shelf USING last WHERE word_shelf.shelf = last.shelf AND word = '';
    DELETE FROM word_backlog WHERE tenant_id = OLD.tenant_id AND kind = TG_ARGV[0] AND id = OLD.id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO word_backlog VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('ai-memory-layer'), hashtext(current_schema()));
  IF to_regclass('word_backlog') IS NOT NULL THEN
    RETURN;
  END IF;
  -- Of builds before the release.
  DROP INDEX IF EXISTS idx_turns_words;
  LOCK TABLE knowledge_memory, turns IN SHARE ROW EXCLUSIVE MODE;
  CREATE TABLE IF NOT EXISTS word_shelf (
    shelf SERIAL PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    UNIQUE (kind, name)
  );
  CREATE TABLE IF NOT EXISTS word_entry (
    shelf INTEGER NOT NULL,
    word TEXT COLLATE "C" NOT NULL,
    id BIGINT NOT NULL,
    times INTEGER NOT NULL,
    length INTEGER NOT NULL,
    PRIMARY KEY (shelf, word, id) INCLUDE (times, length)
  );
  CREATE INDEX IF NOT EXISTS idx_word_entry_text ON word_entry (id);
  CREATE TABLE IF NOT EXISTS word_count (
    shelf INTEGER NOT NULL,
    word TEXT COLLATE "C" NOT NULL,
    holders BIGINT NOT NULL,
    times BIGINT NOT NULL,
    most INTEGER NOT NULL,
    shortest INTEGER NOT NULL,
    PRIMARY KEY (shelf, word)
  );
  CREATE TABLE IF NOT EXISTS word_backlog (
    tenant_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    id BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, kind, id)
  );
  CREATE TRIGGER trg_knowledge_memory_words AFTER INSERT OR DELETE OR UPDATE OF fact, visibility_class, tenant_id, system_id, workspace_id, collaboration_id, scope_id ON knowledge_memory
    FOR EACH ROW EXECUTE FUNCTION memory_words_waiting('fact');
  CREATE TRIGGER trg_knowledge_memory_emptied AFTER TRUNCATE ON knowledge_memory
    FOR EACH STATEMENT EXECUTE FUNCTION memory_words_waiting('fact');
  INSERT INTO word_backlog SELECT tenant_id, 'fact', id FROM knowledge_memory;
  CREATE TRIGGER trg_turns_words AFTER INSERT OR DELETE OR UPDATE OF content, tenant_id, system_id, workspace_id, collaboration_id, scope_id ON turns
    FOR EACH ROW EXECUTE FUNCTION memory_words_waiting('turn');
  CREATE TRIGGER trg_turns_emptied AFTER TRUNCATE ON turns
    FOR EACH STATEMENT EXECUTE FUNCTION memory_words_waiting('turn');
  INSERT INTO word_backlog SELECT tenant_id, 'turn', id FROM turns;
END $$;

CREATE TABLE IF NOT EXISTS belief_node (
  node_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  visibility_class TEXT NOT NULL DEFAULT 'private',
  kind TEXT NOT NULL CHECK (kind IN ('source', 'claim', 'part')),
  ref_kind TEXT NOT NULL,
  ref_id BIGINT NOT NULL,
  start_offset INTEGER NOT NULL DEFAULT -1,
  end_offset INTEGER NOT NULL DEFAULT -1,
  origin TEXT,
  voice TEXT,
  occasion TEXT,
  stance TEXT,
  said_at BIGINT,
  carried_state TEXT,
  claim_key TEXT,
  slot_key TEXT,
  value_key TEXT,
  event_id BIGINT NOT NULL,
  -- A cache of what the supports and rulings say.
  standing TEXT NOT NULL,
  voices INTEGER NOT NULL DEFAULT 0,
  authority INTEGER NOT NULL DEFAULT 0,
  level INTEGER NOT NULL DEFAULT 0,
  witness BIGINT,
  UNIQUE (tenant_id, node_id),
  CHECK (standing <> 'trusted' OR voices >= 2 OR authority = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_belief_node_one_claim ON belief_node (tenant_id, ref_kind, ref_id)
  WHERE kind = 'claim';
-- The same words are another source for each voice they are heard in, and a fact can be taught twice in
-- one second. Keys may be longer than an index entry, so they are hashed.
DROP INDEX IF EXISTS idx_belief_node_ref;
CREATE UNIQUE INDEX idx_belief_node_ref ON belief_node (
  tenant_id, ref_kind, ref_id, kind, start_offset, end_offset,
  hashtextextended(COALESCE(origin, ''), 0), COALESCE(stance, ''), COALESCE(said_at, -1),
  (CASE WHEN kind = 'source' THEN voice ELSE '' END),
  (CASE WHEN kind = 'source' AND ref_kind = 'fact' THEN event_id ELSE 0 END),
  -- A revised text has other lines in the same places.
  (CASE WHEN kind = 'part' THEN COALESCE(hashtextextended(value_key, 0), 0) ELSE 0 END)
);
-- For one scope and for the whole tenant.
CREATE INDEX IF NOT EXISTS idx_belief_node_claim ON belief_node
  (tenant_id, hashtextextended(claim_key, 0), system_id, workspace_id, collaboration_id, scope_id);
CREATE INDEX IF NOT EXISTS idx_belief_node_slot ON belief_node
  (tenant_id, hashtextextended(slot_key, 0), system_id, workspace_id, collaboration_id, scope_id);

CREATE TABLE IF NOT EXISTS belief_support (
  support_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  out_node BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('for', 'against', 'echo', 'shown', 'noted')),
  recipe TEXT,
  UNIQUE (tenant_id, support_id),
  FOREIGN KEY (tenant_id, out_node) REFERENCES belief_node (tenant_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_belief_support_out ON belief_support (tenant_id, out_node);

CREATE TABLE IF NOT EXISTS belief_input (
  tenant_id TEXT NOT NULL,
  support_id BIGINT NOT NULL,
  in_node BIGINT NOT NULL,
  place INTEGER NOT NULL,
  PRIMARY KEY (support_id, in_node),
  FOREIGN KEY (tenant_id, support_id) REFERENCES belief_support (tenant_id, support_id),
  FOREIGN KEY (tenant_id, in_node) REFERENCES belief_node (tenant_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_belief_input_uses ON belief_input (tenant_id, in_node);

CREATE TABLE IF NOT EXISTS belief_ruling (
  ruling_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  event_id BIGINT NOT NULL,
  act TEXT NOT NULL CHECK (act IN ('withdraw', 'reject', 'refuse', 'close', 'propose', 'confirm', 'restore')),
  node_id BIGINT,
  ref_kind TEXT,
  ref_id BIGINT,
  start_offset INTEGER,
  end_offset INTEGER,
  reach TEXT NOT NULL,
  home_scope JSONB NOT NULL,
  claim_key TEXT,
  slot_key TEXT,
  value_key TEXT,
  ruled_at BIGINT NOT NULL,
  by_principal TEXT NOT NULL,
  by_voice TEXT NOT NULL,
  reason TEXT NOT NULL,
  refers_to BIGINT,
  proposes TEXT,
  replacement BIGINT,
  settled BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (tenant_id, ruling_id),
  FOREIGN KEY (tenant_id, node_id) REFERENCES belief_node (tenant_id, node_id),
  FOREIGN KEY (tenant_id, replacement) REFERENCES belief_node (tenant_id, node_id),
  FOREIGN KEY (tenant_id, refers_to) REFERENCES belief_ruling (tenant_id, ruling_id)
);
CREATE INDEX IF NOT EXISTS idx_belief_ruling_ref ON belief_ruling (tenant_id, ref_kind, ref_id);
CREATE INDEX IF NOT EXISTS idx_belief_ruling_claim ON belief_ruling (tenant_id, hashtextextended(claim_key, 0));
CREATE INDEX IF NOT EXISTS idx_belief_ruling_slot ON belief_ruling (tenant_id, hashtextextended(slot_key, 0));
CREATE INDEX IF NOT EXISTS idx_belief_ruling_unsettled ON belief_ruling (tenant_id) WHERE NOT settled;

CREATE TABLE IF NOT EXISTS belief_receipt (
  receipt_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  home_scope JSONB NOT NULL,
  event_id BIGINT NOT NULL,
  turn_id BIGINT,
  label TEXT,
  question TEXT NOT NULL,
  asked_at BIGINT NOT NULL,
  policy_hash TEXT NOT NULL,
  digest TEXT NOT NULL,
  context JSONB NOT NULL,
  due_at BIGINT,
  outcome TEXT,
  closed_at BIGINT,
  UNIQUE (tenant_id, receipt_id)
);
ALTER TABLE belief_receipt ADD COLUMN IF NOT EXISTS seen_digest TEXT;
CREATE INDEX IF NOT EXISTS idx_belief_receipt_event ON belief_receipt (tenant_id, home_scope, event_id);
CREATE INDEX IF NOT EXISTS idx_belief_receipt_kept
  ON belief_receipt (tenant_id) WHERE label IS NOT NULL AND closed_at IS NULL;

CREATE TABLE IF NOT EXISTS belief_notice (
  notice_id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  receipt_id BIGINT NOT NULL,
  cause_event_id BIGINT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'changed', 'unchanged')),
  UNIQUE (receipt_id, cause_event_id),
  FOREIGN KEY (tenant_id, receipt_id) REFERENCES belief_receipt (tenant_id, receipt_id)
);

-- What the store signs its exports with, from three ids of 122 random bits each.
CREATE TABLE IF NOT EXISTS store_secret (
  one BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (one),
  secret BYTEA NOT NULL
);
INSERT INTO store_secret (secret)
SELECT sha256(string_agg(uuid_send(gen_random_uuid()), ''))
FROM generate_series(1, 3)
ON CONFLICT DO NOTHING;

-- Refuses a change of any column but those named, and the loss of a row.
CREATE OR REPLACE FUNCTION memory_append_only() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND to_jsonb(NEW) - TG_ARGV = to_jsonb(OLD) - TG_ARGV THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% keeps what was recorded: % refused', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_belief_node_append_only BEFORE UPDATE OR DELETE ON belief_node
  FOR EACH ROW EXECUTE FUNCTION memory_append_only('standing', 'voices', 'authority', 'voice', 'level', 'witness');
CREATE OR REPLACE TRIGGER trg_belief_support_append_only BEFORE UPDATE OR DELETE ON belief_support
  FOR EACH ROW EXECUTE FUNCTION memory_append_only();
CREATE OR REPLACE TRIGGER trg_belief_input_append_only BEFORE UPDATE OR DELETE ON belief_input
  FOR EACH ROW EXECUTE FUNCTION memory_append_only();
CREATE OR REPLACE TRIGGER trg_belief_ruling_append_only BEFORE UPDATE OR DELETE ON belief_ruling
  FOR EACH ROW EXECUTE FUNCTION memory_append_only('settled');
CREATE OR REPLACE TRIGGER trg_belief_receipt_append_only BEFORE UPDATE OR DELETE ON belief_receipt
  FOR EACH ROW EXECUTE FUNCTION memory_append_only('seen_digest', 'due_at', 'outcome', 'closed_at');
CREATE OR REPLACE TRIGGER trg_belief_notice_append_only BEFORE UPDATE OR DELETE ON belief_notice
  FOR EACH ROW EXECUTE FUNCTION memory_append_only('state');
CREATE OR REPLACE TRIGGER trg_memory_event_log_append_only BEFORE UPDATE ON memory_event_log
  FOR EACH ROW EXECUTE FUNCTION memory_append_only();

-- What a build of these that was cut short has left behind.
DO $$
DECLARE
  unfinished REGCLASS;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('ai-memory-layer'), hashtext(current_schema()));
  FOR unfinished IN
    SELECT indexrelid FROM pg_index WHERE NOT indisvalid
      AND indexrelid IN (to_regclass('idx_event_log_entity'), to_regclass('idx_event_log_scope'), to_regclass('idx_event_log_recorded'), to_regclass('idx_event_log_new_facts'), to_regclass('idx_turns_in_session'), to_regclass('idx_turns_active'), to_regclass('idx_km_rank'))
  LOOP
    EXECUTE 'DROP INDEX ' || unfinished;
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_event_log_entity
  ON memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, entity_kind, entity_id COLLATE "C", event_id);
CREATE INDEX IF NOT EXISTS idx_event_log_scope
  ON memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, event_id);
CREATE INDEX IF NOT EXISTS idx_event_log_recorded
  ON memory_event_log (tenant_id, recorded_at, event_id);
CREATE INDEX IF NOT EXISTS idx_event_log_new_facts
  ON memory_event_log (tenant_id, event_id) WHERE event_type IN ('knowledge.created', 'knowledge.seeded');
CREATE INDEX IF NOT EXISTS idx_turns_in_session
  ON turns (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id, id);
CREATE INDEX IF NOT EXISTS idx_turns_active
  ON turns (tenant_id, system_id, workspace_id, collaboration_id, scope_id, id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_km_rank
  ON knowledge_memory (tenant_id, system_id, workspace_id, collaboration_id, scope_id, visibility_class, knowledge_state, knowledge_class, fact_type, ((round(trust_score * 10) * 2 + sign(trust_score - (round(trust_score * 10) / 10)::real))::int), (LEAST(evidence_count, 3)), (LEAST(access_count, 10)), (trunc(contradiction_score * 4)::int), (CASE WHEN verification_notes IN ('kept_on_purpose', 'from_before_knowledge_states') THEN verification_notes ELSE '' END),
    last_accessed_at DESC, id DESC) WHERE superseded_by_id IS NULL AND retired_at IS NULL;
INSERT INTO schema_version (version) VALUES (24) ON CONFLICT DO NOTHING;

DO $$
BEGIN
  IF to_regtype('vector') IS NULL THEN
    RAISE NOTICE 'pgvector is not installed; semantic search needs it and this script run again';
    RETURN;
  END IF;
  CREATE TABLE IF NOT EXISTS knowledge_embeddings (
    id BIGSERIAL PRIMARY KEY,
    knowledge_memory_id BIGINT NOT NULL UNIQUE REFERENCES knowledge_memory(id) ON DELETE CASCADE,
    tenant_id TEXT NOT NULL,
  system_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  collaboration_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
    embedding vector,
    created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::BIGINT)
  );
  ALTER TABLE knowledge_embeddings
    ADD COLUMN IF NOT EXISTS collaboration_id TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS model TEXT NOT NULL DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS dimensions INTEGER;
  UPDATE knowledge_embeddings SET dimensions = vector_dims(embedding)
  WHERE dimensions IS NULL AND embedding IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_ke_scope ON knowledge_embeddings (tenant_id, system_id, workspace_id, collaboration_id, scope_id);
  CREATE INDEX IF NOT EXISTS idx_ke_dimensions ON knowledge_embeddings (dimensions);
END $$;
