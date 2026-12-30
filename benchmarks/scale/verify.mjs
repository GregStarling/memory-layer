// Checks that a generated database is one the real API could have produced.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clock, HISTORY_END, RARE_MARKERS, loadDist, openManager, SCOPE } from './lib.mjs';

export async function verify({ dist, dbPath, meta, size }) {
  const problems = [];
  const api = await loadDist(dist);
  const Database = createRequire(path.resolve(dist, 'index.js'))('better-sqlite3');
  const raw = new Database(dbPath);
  const one = (sql) => Object.values(raw.prepare(sql).get())[0];

  if (one('PRAGMA integrity_check') !== 'ok') problems.push('integrity_check failed');
  if (raw.prepare('PRAGMA foreign_key_check').all().length) problems.push('foreign key violations');
  // Only those that a trigger or the adapter keeps: what 5.1.0 searched stays empty for a way back.
  const isKept = (name) => !/^(knowledge_memory|playbooks)_fts$/.test(name) || one("SELECT count(*) FROM sqlite_master WHERE name IN ('km_ai', 'pb_ai')") > 0;
  const indexes = raw.prepare("SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%fts5%'").pluck().all().filter(isKept);
  for (const table of indexes) {
    try { raw.exec(`INSERT INTO ${table}(${table}, rank) VALUES('integrity-check', 1)`); }
    catch (error) { problems.push(`${table}: ${error.message}`); }
  }
  if (one('SELECT count(*) FROM knowledge_memory') !== size) problems.push('fact count differs from size');

  // Extraction skips a text that already has an active row, and links what it promotes to the
  // summary covering the turns it came from.
  const { normalizeFactText } = await import(pathToFileURL(path.resolve(dist, 'core/extractor.js')).href);
  const active = new Set();
  let repeated = 0;
  for (const { fact } of raw.prepare('SELECT fact FROM knowledge_memory WHERE retired_at IS NULL AND superseded_by_id IS NULL').iterate()) {
    const text = normalizeFactText(fact);
    if (active.has(text)) repeated += 1;
    active.add(text);
  }
  if (repeated) problems.push(`${repeated} active facts repeat the text of another active fact`);
  const unlinked = one(`
    SELECT count(*) FROM knowledge_memory k LEFT JOIN working_memory w ON w.id = k.source_working_memory_id
    WHERE k.source = 'promoted_from_working' AND (w.id IS NULL OR json_array_length(k.source_turn_ids) = 0 OR EXISTS (
      SELECT 1 FROM json_each(k.source_turn_ids) s LEFT JOIN turns t ON t.id = s.value
      WHERE t.id IS NULL OR s.value NOT BETWEEN w.turn_id_start AND w.turn_id_end OR t.session_id IS NOT w.session_id OR t.archived_at IS NULL))`);
  if (unlinked) problems.push(`${unlinked} promoted facts lack a summary covering their source turns`);
  const silent = one(`SELECT count(*) FROM work_items i WHERE i.status != 'open' AND NOT EXISTS (
    SELECT 1 FROM memory_event_log e WHERE e.entity_kind='work_item' AND e.entity_id=CAST(i.id AS TEXT) AND e.event_type != 'work_item.created')`);
  if (silent) problems.push(`${silent} work items left 'open' without an event saying so`);

  // Every row has a creation event, and the last logged image of each fact matches the row.
  for (const [table, kind] of [['turns', 'turn'], ['knowledge_memory', 'knowledge_memory'], ['working_memory', 'working_memory'], ['associations', 'association']]) {
    const missing = one(`SELECT count(*) FROM ${table} t WHERE NOT EXISTS (SELECT 1 FROM memory_event_log e WHERE e.entity_kind='${kind}' AND e.entity_id=CAST(t.id AS TEXT) AND e.event_type LIKE '%.created')`);
    if (missing) problems.push(`${missing} ${table} rows without a created event`);
  }
  for (const text of RARE_MARKERS) {
    const found = raw.prepare('SELECT count(*) AS n FROM knowledge_memory WHERE fact = ? AND retired_at IS NULL AND superseded_by_id IS NULL').get(text).n;
    if (found !== 1) problems.push(`planted rare fact not active: ${text.slice(0, 40)}`);
  }
  const drift = one(`
    WITH last AS (SELECT entity_id, payload, max(event_id) FROM memory_event_log WHERE entity_kind='knowledge_memory' GROUP BY entity_id)
    SELECT count(*) FROM knowledge_memory k JOIN last ON last.entity_id = CAST(k.id AS TEXT)
    WHERE json_extract(last.payload,'$.after.fact') IS NOT k.fact
       OR json_extract(last.payload,'$.after.retired_at') IS NOT k.retired_at
       OR json_extract(last.payload,'$.after.superseded_by_id') IS NOT k.superseded_by_id
       OR json_extract(last.payload,'$.after.knowledge_state') IS NOT k.knowledge_state`);
  if (drift) problems.push(`${drift} facts differ from their last event`);
  const disorder = one('SELECT count(*) FROM (SELECT created_at - lag(created_at) OVER (ORDER BY event_id) AS d FROM memory_event_log) WHERE d < 0');
  if (disorder) problems.push(`${disorder} events go back in time`);

  // Columns the public write path (learnFact, processTurn) fills must be filled in generated rows too.
  const nonNull = (table, where) => {
    const rows = raw.prepare(`SELECT * FROM ${table} ${where}`).all();
    return new Set(Object.keys(rows[0] ?? {}).filter((key) => rows.every((row) => row[key] !== null)));
  };
  const generated = { knowledge_memory: nonNull('knowledge_memory', 'ORDER BY id LIMIT 500'), turns: nonNull('turns', 'ORDER BY id LIMIT 500') };
  raw.close();
  clock.shift(HISTORY_END + 60);
  const manager = openManager(api, dbPath, meta.sessionId);
  // Read each row straight after its write: later compaction is allowed to change it.
  const stored = (table, id) => {
    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    db.close();
    return row;
  };
  const fact = await manager.learnFact('Verification fact written through the manager.', 'decision');
  const factRow = stored('knowledge_memory', fact.id);
  const turn = await manager.processTurn('user', 'Verification turn written through the manager.');
  const turnRow = stored('turns', turn.id);
  const found = await manager.search('quokkaledger');
  if (!found.knowledge.length) problems.push('planted rare fact not found');
  const context = await manager.getContext('project atlas database');
  if (!api.formatContextForPrompt(context).length) problems.push('empty context');
  await manager.close();
  for (const [table, row] of [['knowledge_memory', factRow], ['turns', turnRow]]) {
    const unfilled = Object.keys(row).filter((key) => row[key] !== null && !generated[table].has(key) && !['archived_at', 'compaction_log_id'].includes(key));
    problems.push(...unfilled.map((key) => `${table}.${key} set by the manager but not by the generator`));
    for (const scopeKey of Object.keys(SCOPE)) if (row[scopeKey] !== SCOPE[scopeKey]) problems.push(`${table}.${scopeKey} scope mismatch`);
  }
  return { ok: problems.length === 0, problems };
}
