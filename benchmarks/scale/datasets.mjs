// Stores that one agent's ten years do not produce. generate.mjs stays as it is, so results on its
// data remain comparable. Everything is written through the public storage adapter of a dist folder.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { clock, fileFacts, goOffline, loadDist, rng, SCOPE, HISTORY_START, HISTORY_END } from './lib.mjs';

const PROJECTS = ['atlas', 'billing', 'search', 'ingest', 'mobile', 'gateway', 'reporting', 'auth', 'catalog', 'ledger'];
const SLOTS = ['database', 'deploy schedule', 'preferred editor', 'timeout setting', 'code review rule', 'migration decision'];
const EQUAL_FACTS = 100_000;
const TENANTS = 10;
const DEPENDENTS = 3000;

function fact(i, scope, extra) {
  const project = PROJECTS[i % PROJECTS.length];
  const slot = SLOTS[Math.floor(i / PROJECTS.length) % SLOTS.length];
  return {
    ...scope, fact: `Project ${project} ${slot} is option ${i % 7} (ref ${i}).`, fact_type: 'decision', knowledge_class: 'project_fact',
    knowledge_state: 'trusted', fact_subject: project, fact_attribute: slot, slot_key: `${project}:${slot}`,
    source: 'manual', confidence: 'high', confidence_score: 0.8, trust_score: 0.8, evidence_count: 1, ...extra,
  };
}

const BUILD = {
  /** Nothing to tell the facts apart by rank: one second, one trust, one class. */
  equal({ db, size, insert }) {
    const count = Math.min(size, EQUAL_FACTS);
    clock.freeze(HISTORY_END - 1);
    insert(count, (i) => db.insertKnowledgeMemory(fact(i, SCOPE)));
    return { sessionId: 'session-1', counts: { facts: count } };
  },
  /** The same facts shared between tenants of one file, written in turns; the first one is measured. */
  tenants({ db, size, insert, seed }) {
    const random = rng(seed);
    const scopes = Array.from({ length: TENANTS }, (_, t) => ({ ...SCOPE, tenant_id: `${SCOPE.tenant_id}-${t}` }));
    insert(size, (i) => {
      clock.freeze(Math.floor(HISTORY_START + (i / size) * (HISTORY_END - HISTORY_START)));
      const trust = 0.5 + random() / 2;
      db.insertKnowledgeMemory(fact(Math.floor(i / TENANTS), scopes[i % TENANTS], { trust_score: trust, confidence_score: trust }));
    });
    return { sessionId: 'session-1', scope: scopes[0], scopes, counts: { facts: Math.ceil(size / TENANTS) } };
  },
  /** A copy of the agent life plus one fact that 3,000 derived facts name as their source. */
  dependents({ db, insert, base }) {
    clock.freeze(HISTORY_END);
    const root = db.insertKnowledgeMemory(fact(0, SCOPE, { fact: 'Every service of project atlas stores its data in PostgreSQL.' }));
    insert(DEPENDENTS, (i) => db.insertKnowledgeMemory(fact(i, SCOPE, {
      fact: `Service ${i} of project atlas needs a PostgreSQL migration plan.`, knowledge_state: 'candidate', trust_score: 0,
      slot_key: null, fact_subject: 'derived:project_summary', tags: ['derived:project_summary'], source_turn_ids: [root.id],
    })));
    return { ...base, rootId: root.id, counts: { ...base.counts, facts: base.counts.facts + 1 + DEPENDENTS } };
  },
};

export async function build({ kind, dist, dbPath, size, seed, base, onProgress }) {
  goOffline();
  const api = await loadDist(dist);
  const db = api.createSQLiteAdapter(dbPath);
  const insert = (count, one) => {
    for (let from = 0; from < count; from += 2000) {
      db.transaction(() => {
        for (let i = from; i < Math.min(count, from + 2000); i += 1) one(i);
      });
      onProgress?.(Math.min(count, from + 2000));
    }
  };
  const { scopes = [SCOPE], ...meta } = BUILD[kind]({ db, size, seed, base, insert });
  await fileFacts(dist, db, scopes);
  db.close();
  return { ...meta, dataDigest: digest(dist, dbPath) };
}

function digest(dist, dbPath) {
  const Database = createRequire(path.resolve(dist, 'index.js'))('better-sqlite3');
  const db = new Database(dbPath, { readonly: true });
  const hash = createHash('sha256');
  const rows = 'SELECT id, tenant_id, fact, knowledge_state, created_at, trust_score, source_turn_ids FROM knowledge_memory ORDER BY id';
  for (const row of db.prepare(rows).raw().iterate()) hash.update(JSON.stringify(row));
  db.close();
  return hash.digest('hex').slice(0, 16);
}
