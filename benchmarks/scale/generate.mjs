// Builds one synthetic agent life through the public storage-adapter API of a dist folder.
// Every row and event is written by the library itself, under a fake clock that walks ten years.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { clock, fileFacts, rng, SCOPE, HISTORY_START, HISTORY_END, RARE_MARKERS, loadDist, goOffline } from './lib.mjs';

export const GENERATOR_VERSION = 6;

/** Unfinished work a real agent carries at once; older items are moved on and closed. */
const OPEN_WORK_LIMIT = 30;
const normalize = (text) => text.trim().replace(/[.?!;:,]+$/g, '').toLowerCase().replace(/\s+/g, ' ');

const PROJECTS = ['atlas', 'billing', 'search', 'ingest', 'mobile', 'gateway', 'reporting', 'auth', 'catalog', 'ledger'];
const SUFFIXES = ['', ' service', ' dashboard', ' worker', ' api', ' pipeline', ' prototype', ' v2', ' importer', ' admin'];
const SLOTS = [
  ['database', ['PostgreSQL', 'MySQL', 'SQLite', 'DynamoDB', 'CockroachDB']],
  ['language', ['TypeScript', 'Go', 'Rust', 'Python', 'Kotlin']],
  ['deploy schedule', ['every Friday', 'on Tuesdays', 'continuously', 'twice a month', 'after each release tag']],
  ['timeout setting', ['5 seconds', '30 seconds', '2 minutes', '250 milliseconds', '10 minutes']],
  ['preferred editor', ['Vim', 'VS Code', 'Zed', 'Emacs', 'IntelliJ']],
  ['code review rule', ['two approvals', 'one approval', 'pair review', 'owner sign-off', 'no self merges']],
  ['migration decision', ['move to the new schema', 'postpone the rewrite', 'keep the monolith', 'split the service', 'drop the legacy table']],
  ['on-call owner', ['Priya', 'Marcus', 'Chen', 'Amara', 'Diego']],
];
const FILLER = ('the team agreed after reviewing logs that this approach keeps latency predictable during peak traffic ' +
  'and avoids another incident like the one from spring while the new contract is still being negotiated with the vendor ' +
  'note that staging differs from production because feature flags are evaluated on the client and cached for an hour ' +
  'please double check the runbook before changing anything since rollback requires a manual step and fresh credentials').split(' ');
const TYPES = [['decision', 'project_fact'], ['preference', 'preference'], ['constraint', 'constraint'],
  ['reference', 'project_fact'], ['entity', 'identity'], ['decision', 'procedure'], ['decision', 'strategy'],
  ['constraint', 'anti_pattern'], ['reference', 'episodic_fact']];
const STATES = [['trusted', 0.72], ['provisional', 0.14], ['candidate', 0.08], ['disputed', 0.06]];

export async function generate({ dist, dbPath, size, seed = 1, onProgress }) {
  goOffline();
  const api = await loadDist(dist);
  const random = rng(seed * 1000003 + 17);
  const int = (n) => Math.floor(random() * n);
  const pick = (list) => list[int(list.length)];
  // Zipf-like skew: a few projects get most of the talk.
  const zipf = (n) => Math.min(n - 1, Math.floor(Math.exp(random() * Math.log(n + 1))) - 1);
  const topics = [];
  for (const suffix of SUFFIXES) for (const project of PROJECTS) topics.push(project + suffix);
  const words = (min, max) => {
    const length = min + int(max - min);
    const start = int(FILLER.length);
    return Array.from({ length }, (_, i) => FILLER[(start + i) % FILLER.length]).join(' ');
  };

  const step = (HISTORY_END - HISTORY_START - 3600) / size;
  let now = HISTORY_START;
  clock.set(now);
  const restore = speedUp(dist);
  const db = api.createSQLiteAdapter(dbPath);

  const current = new Map(); // subject|slot -> { id, value }
  const recentIds = [];
  const markerAt = new Map(RARE_MARKERS.map((text, i) => [Math.floor(size * (0.1 + 0.3 * i)), text]));
  const counts = { facts: 0, turns: 0, summaries: 0, associations: 0, superseded: 0, retired: 0, workItems: 0, workStatusChanges: 0, playbooks: 0, staleLeftActive: 0, duplicatesTouched: 0 };
  // Extraction never stores a second active copy of a text, so neither does this.
  const activeTexts = new Map(); // normalized text -> id
  const textOf = new Map(); // id -> normalized text
  const deactivate = (id) => { activeTexts.delete(textOf.get(id)); textOf.delete(id); };
  let pending = []; // turns waiting for compaction to extract their fact
  const openWork = [];
  const meta = { timeAtEvents3000: null, sessionId: 'session-1' };

  let sessionNo = 1;
  let sessionLeft = 20 + int(70);
  let active = [];
  let lastSummaryId = null;

  /** Stores the fact of one turn: at compaction (source = that summary) or by hand (source = null). */
  const emit = ({ i, turn, role, content, topic, slot, value, marker }, source) => {
    const extracted = source !== null;
    const long = () => `Project ${topic} ${slot} is ${value}; ${words(6, 30)} (ref ${i}).`;
    let fact = marker ?? (random() < 0.45 ? `Project ${topic} ${slot} is ${value}.` : long());
    if (activeTexts.has(normalize(fact))) {
      db.touchKnowledgeMemory(activeTexts.get(normalize(fact)));
      counts.duplicatesTouched += 1;
      fact = long();
    }
    let roll = random();
    const drawn = STATES.find(([, share]) => (roll -= share) < 0)?.[0] ?? 'trusted';
    const state = marker ? 'trusted' : drawn;
    const [factType, knowledgeClass] = TYPES[zipf(TYPES.length)];
    const trust = state === 'trusted' ? 0.72 + random() * 0.27 : state === 'provisional' ? 0.45 + random() * 0.2 : 0.15 + random() * 0.25;
    const validFrom = random() < 0.08 ? Math.floor(now) : null;
    const knowledge = db.insertKnowledgeMemory({
      ...SCOPE, fact, fact_type: factType, knowledge_class: knowledgeClass, knowledge_state: state,
      fact_subject: marker ? 'planted' : topic, fact_attribute: marker ?? slot, fact_value: marker ?? value, normalized_fact: fact.toLowerCase(),
      slot_key: marker ? `planted:${i}` : `${topic}:${slot}`, source: extracted ? 'promoted_from_working' : 'manual',
      confidence: trust > 0.7 ? 'high' : trust > 0.4 ? 'medium' : 'low', confidence_score: trust,
      trust_score: trust, evidence_count: 1 + zipf(5),
      verification_status: random() < 0.2 ? 'corroborated' : 'unverified',
      source_turn_ids: extracted ? [turn.id] : [],
      source_working_memory_id: source,
      valid_from: validFrom, valid_until: validFrom != null && random() < 0.5 ? validFrom + 86400 * (30 + int(700)) : null,
      tags: random() < 0.3 ? [slot.split(' ')[0]] : [],
    });
    counts.facts += 1;
    activeTexts.set(normalize(fact), knowledge.id);
    textOf.set(knowledge.id, normalize(fact));
    if (extracted) {
      db.insertKnowledgeEvidence({
        ...SCOPE, knowledge_memory_id: knowledge.id, turn_id: turn.id,
        source_type: role === 'user' ? 'user_turn' : 'assistant_turn', support_polarity: 'supports',
        speaker_role: role, actor: role, excerpt: content.slice(0, 200), is_explicit: true, explicitness_score: 0.8,
      });
    }

    // The planted rare facts stay active: they are never superseded or retired.
    const key = marker ? marker : `${topic}|${slot}`;
    const previous = current.get(key);
    if (previous && previous.value !== value) {
      if (random() < 0.7) {
        db.supersedeKnowledgeMemory(previous.id, knowledge.id);
        deactivate(previous.id);
        db.insertAssociation({ ...SCOPE, source_kind: 'knowledge', source_id: knowledge.id, target_kind: 'knowledge', target_id: previous.id, association_type: 'supersedes', confidence: 0.9 });
        counts.superseded += 1;
        counts.associations += 1;
      } else {
        counts.staleLeftActive += 1;
      }
    }
    current.set(key, { id: knowledge.id, value });

    if (recentIds.length > 10 && random() < 0.1) {
      db.insertAssociation({ ...SCOPE, source_kind: 'knowledge', source_id: knowledge.id, target_kind: 'knowledge', target_id: recentIds[int(recentIds.length)], association_type: random() < 0.7 ? 'related_to' : 'supports', confidence: 0.6, auto_generated: true });
      counts.associations += 1;
    }
    if (!marker) recentIds.push(knowledge.id);
    if (recentIds.length > 200) recentIds.shift();
    if (random() < 0.03 && !marker) {
      const target = recentIds[int(recentIds.length - 1)];
      db.retireKnowledgeMemory(target);
      deactivate(target);
      counts.retired += 1;
    }
  };

  /** Summarises all but the last `keep` turns of the session and extracts their facts. */
  const compact = (keep, trigger) => {
    const old = active.splice(0, active.length - keep);
    const summary = db.insertWorkingMemory({
      ...SCOPE, session_id: meta.sessionId,
      summary: old.slice(0, 6).map((t) => t.content.slice(0, 180)).join(' '),
      key_entities: [pick(topics), pick(topics)], topic_tags: [pick(SLOTS)[0]],
      turn_id_start: old[0].id, turn_id_end: old[old.length - 1].id, turn_count: old.length,
      compaction_trigger: trigger,
    });
    const log = db.insertCompactionLog({
      ...SCOPE, session_id: meta.sessionId, trigger_type: trigger,
      turn_id_start: old[0].id, turn_id_end: old[old.length - 1].id, turns_compacted: old.length,
      tokens_compacted_estimate: old.reduce((sum, t) => sum + t.token_estimate, 0),
      working_memory_id: summary.id, active_turn_count_before: old.length + keep,
      active_turn_count_after: keep, duration_ms: 3,
    });
    for (const turn of old) db.archiveTurn(turn.id, Math.floor(now), log.id);
    lastSummaryId = summary.id;
    counts.summaries += 1;
    const last = old[old.length - 1].id;
    for (const draft of pending.filter((d) => d.turn.id <= last)) emit(draft, summary.id);
    db.markWorkingMemoryExtracted?.(summary.id, Math.floor(now));
    pending = pending.filter((d) => d.turn.id > last);
  };

  const advance = (index) => {
    const item = openWork[index];
    item.status = item.status === 'open' ? 'in_progress'
      : item.status === 'blocked' ? 'in_progress'
        : random() < 0.2 ? 'blocked' : 'done';
    db.updateWorkItemStatus(item.id, item.status);
    counts.workStatusChanges += 1;
    if (item.status === 'done') openWork.splice(index, 1);
  };

  const one = (i) => {
    now = HISTORY_START + i * step + random() * step * 0.5;
    clock.set(Math.floor(now));
    if (sessionLeft-- <= 0) {
      if (active.length) compact(0, 'manual');
      sessionNo += 1;
      sessionLeft = 20 + int(70);
      meta.sessionId = `session-${sessionNo}`;
      active = [];
      lastSummaryId = null;
    }
    if (i === 940) meta.timeAtEvents3000 = Math.floor(now);

    const topic = topics[zipf(topics.length)];
    const [slot, values] = SLOTS[zipf(SLOTS.length)];
    const value = pick(values);
    const marker = markerAt.get(i);
    const role = i % 2 === 0 ? 'user' : 'assistant';
    const content = `${role === 'user' ? 'For' : 'Noted, for'} project ${topic}: the ${slot} is ${value}. ${words(10, random() < 0.1 ? 140 : 45)}`;
    const turn = db.insertTurn({ ...SCOPE, session_id: meta.sessionId, actor: role, role, content });
    counts.turns += 1;
    active.push(turn);

    const draft = { i, turn, role, content, topic, slot, value, marker };
    if (!marker && random() < 0.85) pending.push(draft);
    else emit(draft, null);

    if (random() < 0.01) {
      const item = db.insertWorkItem({ ...SCOPE, session_id: meta.sessionId, kind: pick(['objective', 'unresolved_work', 'constraint']), title: `Follow up on ${topic} ${slot}`, detail: words(8, 30), status: 'open' });
      openWork.push({ id: item.id, status: 'open' });
      counts.workItems += 1;
    }
    if (openWork.length && random() < 0.02) advance(int(openWork.length));
    while (openWork.length > OPEN_WORK_LIMIT) advance(int(5));
    if (counts.playbooks < 40 && i % Math.max(1, Math.floor(size / 40)) === 5) {
      db.insertPlaybook({ ...SCOPE, title: `How to change the ${slot} of ${topic}`, description: words(10, 25), instructions: words(60, 200), tags: [slot], status: 'active', source_session_id: meta.sessionId, source_working_memory_id: lastSummaryId });
      counts.playbooks += 1;
    }
    if (active.length >= 30) compact(8, 'hard');
  };

  // A transaction each: what one transaction writes counts as one moment of the past.
  for (let i = 0; i < size; i += 1) {
    db.transaction(() => one(i));
    if ((i + 1) % 2000 === 0 || i + 1 === size) onProgress?.(i + 1);
  }
  // The last session is still open: its facts were written by hand, as learnFact would.
  db.transaction(() => { for (const draft of pending) emit(draft, null); });
  await fileFacts(dist, db, [SCOPE]);
  meta.timeAtEvents3000 ??= Math.floor(now);
  meta.counts = counts;
  db.close();
  restore();
  meta.dataDigest = digest(dist, dbPath);
  return meta;
}

/** What the data says, so two results can tell whether they measured the same store. */
function digest(dist, dbPath) {
  const Database = createRequire(path.resolve(dist, 'index.js'))('better-sqlite3');
  const db = new Database(dbPath, { readonly: true });
  const hash = createHash('sha256');
  for (const sql of [
    'SELECT id, fact, knowledge_state, created_at, retired_at, superseded_by_id, trust_score, source_working_memory_id FROM knowledge_memory',
    'SELECT id, content, token_estimate, created_at FROM turns',
    'SELECT id, summary FROM working_memory',
    'SELECT id, title, status FROM work_items',
  ]) for (const row of db.prepare(`${sql} ORDER BY id`).raw().iterate()) hash.update(JSON.stringify(row));
  db.close();
  return hash.digest('hex').slice(0, 16);
}

/**
 * Speed only, no change to what is written: the adapter prepares each statement again on every
 * call, so reuse them while generating, and do not fsync a database that can be rebuilt.
 */
function speedUp(dist) {
  const Database = createRequire(path.resolve(dist, 'index.js'))('better-sqlite3');
  const prepare = Database.prototype.prepare;
  const caches = new WeakMap();
  Database.prototype.prepare = function cached(sql) {
    let cache = caches.get(this);
    if (!cache) {
      caches.set(this, (cache = new Map()));
      this.exec('PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -512000;');
    }
    let statement = cache.get(sql);
    if (!statement) cache.set(sql, (statement = prepare.call(this, sql)));
    return statement;
  };
  return () => { Database.prototype.prepare = prepare; };
}
