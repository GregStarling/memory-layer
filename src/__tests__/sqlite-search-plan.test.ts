import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';

import { createSQLiteAdapterWithEmbeddings } from '../adapters/sqlite/index.js';
import type { ScopeLevel } from '../contracts/identity.js';
import { createMemoryManager } from '../core/manager.js';
import { createLocalEmbeddingGenerator } from '../embeddings/local.js';
import { createExtractiveSummarizer } from '../summarizers/extractive.js';

/**
 * What a question or a fact costs must not grow with what is stored. So no query behind it may go
 * through a table, or through all that a scope has in one, nor sort that. This checks the plan of every statement that the
 * adapter really prepares, not wall-clock time.
 */

/** What may be sorted or read whole all the same, because of how few rows it is. */
const FEW = [
  /FROM context_(contracts|invariants)/, // settings that somebody wrote by hand
  /FROM belief_ruling/, // rulings on the claims that were asked about
  /FROM belief_node WHERE tenant_id = \? AND (claim_key|slot_key|\(ref_kind, ref_id\)) IN/, // records of the claims that were asked about
  /SELECT MAX\(id\) FROM knowledge_memory/, // the last entry of the index
  /FROM word_count/, // the words of the question
  /FROM knowledge_memory INDEXED BY idx_km_without_reason/, // what matched, of the facts an older version retired
  /FROM (work_items|work_claims_current|handoff_records)/, // open work, all of which is shown
  /MAX\(event_id\) AS last/, // asked once, before the first write of a tenant
  /SELECT 1 FROM [^]* LIMIT/, // counts no further than its limit
  /knowledge_embeddings AS ke/, // the side that has fewer rows than the limit before it
  /COUNT\(\*\) AS facts/, // counted in the index alone
  /AS found JOIN knowledge_memory/, // no more facts than the limit, from each of three indexes
  /FROM belief_support WHERE tenant_id = \? AND (out_node|support_id) IN/, // what holds the claims that were asked about
  /FROM knowledge_evidence\s+WHERE knowledge_memory_id = \?/, // where one fact was heard
  /^\s*SELECT DISTINCT knowledge_memory_id AS fact, [^]* FROM knowledge_evidence/, // where the facts of one batch were heard
];
const SLOW = [
  /^SCAN (?!json_each|CONSTANT|\(subquery|\w+ VIRTUAL TABLE INDEX)/,
  /TEMP B-TREE/,
  // By scope or tenant alone, unless the index has only what is wanted or gives the newest first.
  /^SEARCH (knowledge_memory|km|turns|associations|memory_event_log) .*INDEX (?!idx_km_rank|idx_turns_active)\w+ \((tenant_id=\?( AND (system|workspace|collaboration|scope)_id=\?)*)\)$/,
];

const prepare = Database.prototype.prepare;
afterEach(() => {
  Database.prototype.prepare = prepare;
});

function planOf(db: Database.Database, sql: string): string[] {
  const values = Array(sql.split('?').length - 1).fill('1');
  const steps = (
    prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`) as Database.Statement<unknown[]>
  ).all(...values) as Array<{ detail: string }>;
  return steps.map(({ detail }) => detail);
}

/** Keeps what is prepared from here on. The answer lists those that go through a store, and how. */
function watch() {
  const prepared = new Map<string, Database.Database>();
  Database.prototype.prepare = function (this: Database.Database, sql: string) {
    if (/^\s*(SELECT|WITH|UPDATE|DELETE)/i.test(sql)) prepared.set(sql, this);
    return prepare.call(this, sql);
  } as typeof prepare;
  const slow = () =>
    [...prepared].flatMap(([sql, db]) => {
      if (FEW.some((known) => known.test(sql))) return [];
      const steps = planOf(db, sql).filter((step) => SLOW.some((slow) => slow.test(step)));
      return steps.length > 0 ? [`${steps.join('; ')}: ${sql.replace(/\s+/g, ' ')}`] : [];
    });
  return { prepared, slow };
}

it.each<ScopeLevel>(['scope', 'workspace', 'system', 'tenant'])(
  'learning, asking and searching at the level %s go through no table and sort no store',
  async (crossScopeLevel) => {
    const adapter = createSQLiteAdapterWithEmbeddings(':memory:');
    const memory = createMemoryManager({
      adapter,
      embeddingAdapter: adapter.embeddings,
      embeddingGenerator: createLocalEmbeddingGenerator(),
      scope: { tenant_id: 't', system_id: 's', scope_id: 'x' },
      sessionId: 'one',
      summarizer: createExtractiveSummarizer(),
      crossScopeLevel,
    });
    const { prepared, slow } = watch();

    const scope = { tenant_id: 't', system_id: 's', scope_id: 'x' };
    const taught = await memory.learnFact('The database of atlas is Postgres.', 'decision');
    const { id: turn } = await memory.processTurn('user', 'Which database does atlas use?');
    // What a host inserts by itself is filed with the next lesson.
    adapter.insertKnowledgeMemory({
      ...{ ...scope, fact: 'The cache of atlas is Redis.', fact_type: 'decision' },
      ...{ source: 'manual', confidence: 'high', source_turn_ids: [turn] },
    });
    await memory.processTurn('user', 'The owner of atlas is Lee.');
    await memory.forceCompact();
    await memory.belief.correct({ kind: 'fact', id: taught.id }, { kind: 'wrong', reason: 'x' });
    await memory.getContext('Which database does atlas use?');
    await memory.search('Which database does atlas use?');
    adapter.searchTurns(scope, 'database', { activeOnly: false });

    expect(prepared.size).toBeGreaterThan(40);
    expect(slow()).toEqual([]);
    await memory.close();
  },
);

it('maintenance goes through no table and sorts no store', async () => {
  const adapter = createSQLiteAdapterWithEmbeddings(':memory:');
  const scope = { tenant_id: 't', system_id: 's', scope_id: 'x' };
  const memory = createMemoryManager({
    adapter,
    scope,
    sessionId: 'one',
    summarizer: createExtractiveSummarizer(),
    maintenancePolicy: { maxActiveKnowledgeItems: 3 },
  });
  const states = ['trusted', 'provisional', 'candidate', 'disputed'] as const;
  adapter.insertKnowledgeMemories(
    Array.from({ length: 40 }, (_, i) => ({
      ...{ ...scope, fact: `The port of service ${i} is ${i}`, fact_type: 'reference' as const },
      ...{ source: 'manual' as const, confidence: 'high' as const, created_at: 1_700_000_000 },
      knowledge_state: states[i % 4],
      knowledge_class: i % 3 === 0 ? ('identity' as const) : ('project_fact' as const),
    })),
  );
  const { prepared, slow } = watch();
  const report = await memory.runMaintenance();
  expect(report.retiredKnowledgeIds.length).toBeGreaterThan(0);
  expect(report.reverifiedKnowledgeIds.length).toBeGreaterThan(0);
  expect(prepared.size).toBeGreaterThan(20);
  expect(slow()).toEqual([]);
  await memory.close();
});
