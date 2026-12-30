import { AsyncLocalStorage } from 'node:async_hooks';

import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createPostgresAdapter,
  createPostgresEmbeddingAdapter,
} from '../adapters/postgres/index.js';
import { cellKey, migratePostgres } from '../adapters/postgres/migrations.js';
import { NEVER_JUDGED } from '../adapters/shared/input.js';
import { answersFrom } from '../adapters/shared/ranks.js';
import type { ScopeLevel } from '../contracts/identity.js';
import type { RankCell } from '../contracts/ranking.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { createMemoryManager } from '../core/manager.js';
import { createExtractiveSummarizer } from '../summarizers/extractive.js';
import {
  POSTGRES_TEST_URL,
  setupPgConcurrency,
  type PgConcurrencyEnv,
} from './concurrency/concurrency-harness.js';
import { makeScope } from './test-helpers.js';

const HERE = makeScope();
const PLACE = 'tenant_id, system_id, workspace_id, collaboration_id, scope_id';
const place = ({ tenant_id, system_id, scope_id }: typeof HERE): string =>
  `'${tenant_id}', '${system_id}', 'default', '', '${scope_id}'`;

interface Step {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Step[];
}
const stepsOf = (step: Step): Step[] => [step, ...(step.Plans ?? []).flatMap(stepsOf)];

describe.skipIf(!POSTGRES_TEST_URL)('the indexes of Postgres', { timeout: 300_000 }, () => {
  let env: PgConcurrencyEnv;
  let pool: pg.Pool;
  beforeEach(async () => {
    env = await setupPgConcurrency();
    pool = env.controlPool as pg.Pool;
  }, 60_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await env.teardown();
  }, 60_000);

  const learn = (fact: string, more: object = {}) =>
    env.control.insertKnowledgeMemory({
      ...{ ...HERE, fact, fact_type: 'reference', source: 'manual', confidence: 'high' },
      ...more,
    });

  /** Facts and turns that no adapter wrote, about 200 subjects. */
  async function fill(count: number, scope = HERE): Promise<void> {
    await pool.query(
      `INSERT INTO knowledge_memory (${PLACE}, fact, fact_type, knowledge_class, source, confidence, trust_score, created_at, last_accessed_at)
       SELECT ${place(scope)}, 'Subject' || i % 200 || ' keeps note ' || i, 'reference', 'project_fact', 'manual', 'high', 0.8, i, i
       FROM generate_series(1, ${count}) AS i`,
    );
    await pool.query(
      `INSERT INTO turns (${PLACE}, session_id, actor, role, content, token_estimate, created_at)
       SELECT ${place(scope)}, 's' || i / 50, 'ann', 'user', 'Tell me of subject' || i % 200 || ' and note ' || i, 9, i
       FROM generate_series(1, ${count}) AS i`,
    );
    await pool.query(
      `INSERT INTO memory_event_log (${PLACE}, entity_kind, entity_id, event_type, payload, created_at, recorded_at)
       SELECT ${place(scope)}, 'turn', i, 'turn.created', '{}', i, i FROM generate_series(1, ${count}) AS i`,
    );
    await migratePostgres(pool);
    await pool.query('VACUUM ANALYZE');
  }

  /** The steps that read more than 1,000 rows of a table while somebody asks at the level. */
  async function longReads(crossScopeLevel: ScopeLevel, active = 'subject7'): Promise<string[]> {
    const long: string[] = [];
    let watched = 0;
    const explained = async (text: string, values?: unknown[]): Promise<void> => {
      if (!/^\s*(SELECT|WITH)/.test(text) || /\b(INSERT|UPDATE|DELETE)\b/.test(text)) return;
      watched += 1;
      const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values);
      for (const step of stepsOf(rows[0]['QUERY PLAN'][0].Plan)) {
        const table = step['Relation Name'];
        if (!table || !/^(knowledge_memory|turns|memory_event_log|word_entry)$/.test(table))
          continue;
        const rowsOf = step['Actual Rows'] + (step['Rows Removed by Filter'] ?? 0);
        if (rowsOf * step['Actual Loops'] > 1_000)
          long.push(`${step['Node Type']} of ${rowsOf} ${table}: ${text.replace(/\s+/g, ' ')}`);
      }
    };
    const watch = (client: pg.Pool | pg.PoolClient) => async (text: string, values?: unknown[]) => {
      await explained(text, values);
      return client.query(text, values);
    };
    const adapter = createPostgresAdapter({
      query: watch(pool),
      connect: async () => {
        const client = await pool.connect();
        return { query: watch(client), release: () => client.release() };
      },
      end: async () => undefined,
    });
    const memory = createMemoryManager({
      asyncAdapter: adapter,
      scope: HERE,
      sessionId: 'one',
      summarizer: createExtractiveSummarizer(),
      crossScopeLevel,
    });
    await memory.getContext('What does subject7 keep?');
    await memory.search('subject7');
    await adapter.searchTurns(HERE, 'subject7', { activeOnly: false });
    await adapter.searchTurns(HERE, active);
    await adapter.listMemoryEvents(HERE, { limit: 5 });
    expect(watched).toBeGreaterThan(20);
    return long;
  }

  it.each<ScopeLevel>(['scope', 'workspace', 'system', 'tenant'])(
    'asking at the level %s reads few rows of a table, however many it has',
    async (level) => {
      await fill(6_000);
      expect(await longReads(level)).toEqual([]);
    },
  );

  it('reads the entries of a word that every text has once, and finds the same as by the texts', async () => {
    await fill(6_000);
    // Every turn has "tell" and "note" and the same length, so all score alike.
    const questions = [
      'note',
      'tell note',
      'the note of subject7',
      'notes',
      'subject7 notes',
      'telling subjects',
    ];
    const read: Record<string, number> = {};
    let asked = '';
    const client = async () => {
      const held = await pool.connect();
      const query = async (text: string, values?: unknown[]) => {
        if (/^\s*(SELECT|WITH)/.test(text)) {
          const { rows } = await held.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values);
          for (const step of stepsOf(rows[0]['QUERY PLAN'][0].Plan)) {
            if (step['Relation Name'] === 'word_entry')
              read[asked] = (read[asked] ?? 0) + step['Actual Rows'] * step['Actual Loops'];
          }
        }
        return held.query(text, values);
      };
      return { query, release: () => held.release() };
    };
    const adapter = createPostgresAdapter({
      ...{ query: pool.query.bind(pool), connect: client, end: async () => undefined },
    } as never);
    const answers = async () => {
      const found = [];
      for (const question of questions) {
        asked = question;
        const turns = await adapter.searchTurns(HERE, question, { limit: 10 });
        const facts = await adapter.searchKnowledge(HERE, question, { limit: 10, everyWord: true });
        found.push([turns, facts].map((hits) => hits.map(({ item, rank }) => [item.id, rank])));
      }
      return found;
    };
    const byIndex = await answers();
    const held = { ...read };
    expect(byIndex.map(([turns]) => turns.length)).toEqual([10, 10, 10, 10, 10, 10]);
    // Each entry once in the turns and, as "tell" is a stop word, of "note" once in the facts.
    expect(held.note).toBeLessThan(6_000 + 6_000 + 500);
    expect(held['tell note']).toBeLessThan(3 * 6_000 + 500);
    expect(held['the note of subject7']).toBeLessThan(6_000 + 1_500);
    // Another form of the word is read from its end, however many texts have it.
    expect(held.notes).toBeLessThan(6_000 + 500);

    // As they are read while one of the tenant waits.
    await pool.query(
      `INSERT INTO word_backlog SELECT '${HERE.tenant_id}', kind, 0 FROM unnest(ARRAY['fact', 'turn']) AS kind`,
    );
    expect(await answers()).toEqual(byIndex);
  });

  it('finds the few turns that are not archived without passing the others or those of a neighbour', async () => {
    await fill(6_000);
    await fill(6_000, makeScope({ tenant_id: 'neighbour' }));
    const adapter = env.control;
    const search = async () => {
      const found = [];
      for (const question of ['note', 'notes', 'the subject7', 'tell me of subject9 and notes']) {
        const hits = await adapter.searchTurns(HERE, question, { limit: 5 });
        found.push(hits.map(({ item, rank }) => [item.id, rank]));
      }
      return found;
    };
    await pool.query(
      `UPDATE turns SET status = 'archived' WHERE id % 1000 <> 7 AND tenant_id <> 'neighbour'`,
    );
    await pool.query('VACUUM ANALYZE turns');
    const few = await search();
    expect(few.map(({ length }) => length)).toEqual([5, 5, 5, 5]);
    expect(await longReads('scope', 'tell me of a note')).toEqual([]);
    // The same as when all texts are read.
    await pool.query(`INSERT INTO word_backlog VALUES ('${HERE.tenant_id}', 'turn', 0)`);
    expect(await search()).toEqual(few);
  });

  it('notices when they are not used', async () => {
    await fill(6_000);
    await pool.query('DROP INDEX idx_km_rank');
    expect((await longReads('scope')).join()).toMatch(/knowledge_memory.*turns/);
  });

  describe('the cells of the rank index', () => {
    const cellsOf = async (): Promise<string[]> => {
      const { rows } = await pool.query(
        `SELECT ${cellKey()} AS key FROM knowledge_memory ORDER BY id`,
      );
      return rows.map(({ key }) => JSON.stringify(key));
    };
    /** What the adapters share, of the facts as they are read. */
    const wanted = async (): Promise<string[]> => {
      const facts = (await env.control.getActiveKnowledgeMemory(HERE)).sort((a, b) => a.id - b.id);
      return facts.map(
        (fact: KnowledgeMemory) => (answersFrom([fact])({ op: 'cells' }) as RankCell[])[0].key,
      );
    };

    it('are those of cellKeyOf, for every number that trust can be', async () => {
      const seed = Date.now() % 1_000_003;
      const random = Array.from({ length: 1_000 }, (_, i) => ((seed + i * 7919) % 99_991) / 99_991);
      const near = Array.from({ length: 11 }, (_, i) => i / 10).flatMap((tenth) =>
        [-1e-6, -6e-8, -3e-8, 0, 3e-8, 6e-8, 1e-6].map((by) =>
          Math.min(1, Math.max(0, tenth + by)),
        ),
      );
      await env.control.insertKnowledgeMemories(
        [...near, ...random].map((trust, i) => ({
          ...{ ...HERE, fact: `${i}`, fact_type: 'reference', source: 'manual' as const },
          ...{ confidence: 'high' as const, fact_type: 'reference' as const, trust_score: trust },
          ...{ evidence_count: i % 6, contradiction_score: random[i % random.length] },
        })),
      );
      await pool.query(
        `UPDATE knowledge_memory SET access_count = id % 14, knowledge_state = 'provisional',
           verification_notes = (ARRAY['kept_on_purpose', 'looked at', $1, NULL])[1 + id % 4]`,
        [NEVER_JUDGED],
      );
      const keys = await wanted();
      expect(await cellsOf(), `seed ${seed}`).toEqual(keys);
      // One that forgets what lies between two tenths is noticed.
      const { rows } = await pool.query(
        `SELECT (round(trust_score * 10) * 2)::int AS grade FROM knowledge_memory ORDER BY id`,
      );
      expect(rows.map(({ grade }) => grade)).not.toEqual(keys.map((key) => JSON.parse(key)[4]));
    });
  });

  it('finds words with capitals and accents, whatever the locale of the database', async () => {
    const { id } = await learn('ÉCOLE Żółw ΣΊΣΥΦΟΣ Ярослав');
    for (const word of ['école', 'ŻÓŁW', 'σίσυφος', 'ЯРОСЛАВ']) {
      expect((await env.control.searchKnowledge(HERE, word)).map(({ item }) => item.id)).toEqual([
        id,
      ]);
    }
  });

  it('gives facts that were used in the same second in one order, whatever row was written last', async () => {
    const ids = [];
    for (const fact of ['a', 'b', 'c']) ids.push((await learn(fact)).id);
    await pool.query('UPDATE knowledge_memory SET last_accessed_at = 5');
    await env.control.updateKnowledgeMemory(ids[0], { knowledge_state: 'disputed' });
    const listed = await env.control.getActiveKnowledgeMemory(HERE);
    expect(listed.map(({ id }) => id)).toEqual(ids.reverse());
  });

  it('keeps one AsyncLocalStorage, in which the transactions of two adapters do not mix', async () => {
    const run = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    const [first, second] = await env.spawnRacers(2);
    const there = makeScope({ tenant_id: 'there' });
    const fact = {
      fact: 'kept',
      fact_type: 'reference',
      source: 'manual',
      confidence: 'high',
    } as const;
    await expect(
      first.transaction(async () => {
        await first.insertKnowledgeMemory({ ...HERE, ...fact });
        await second.transaction(() => second.insertKnowledgeMemory({ ...there, ...fact }));
        throw new Error('undone');
      }),
    ).rejects.toThrow('undone');
    expect(await env.control.getActiveKnowledgeMemory(HERE)).toEqual([]);
    expect(await env.control.getActiveKnowledgeMemory(there)).toHaveLength(1);
    expect(new Set(run.mock.contexts).size).toBe(1);
  });

  it('answers the same when Postgres keeps the plans', async () => {
    const keeping = createPostgresAdapter(pool, { keepPlans: true });
    await fill(300);
    for (let i = 0; i < 7; i += 1) {
      const question = `subject${i} note`;
      expect(await keeping.searchKnowledge(HERE, question)).toEqual(
        await env.control.searchKnowledge(HERE, question),
      );
      await keeping.transaction(() => keeping.getActiveKnowledgeMemory(HERE));
    }
    const { rows } = await pool.query('SELECT count(*)::int AS plans FROM pg_prepared_statements');
    expect(rows[0].plans).toBeGreaterThan(0);
  });

  describe('vectors', () => {
    const near = (
      vectors: ReturnType<typeof createPostgresEmbeddingAdapter>,
      query: number[],
      more = {},
    ) => vectors.findSimilar(HERE, Float32Array.from(query), { limit: 5, ...more });

    it('of other dimensions are passed over, with a filter or without', async () => {
      const vectors = createPostgresEmbeddingAdapter(pool);
      const ids: number[] = [];
      for (const vector of [
        [1, 0],
        [1, 0, 0],
        [0, 1, 0],
      ]) {
        const { id } = await learn(`${vector}`);
        ids.push(id);
        await vectors.storeEmbedding(id, Float32Array.from(vector));
      }
      const found = (await near(vectors, [1, 0, 0])).map(({ knowledgeMemoryId: id }) => id);
      expect(found).toEqual([ids[1], ids[2]]);
      expect(await near(vectors, [1, 0, 0], { filter: { dimensions: 3 } })).toHaveLength(2);
      for (const dimensions of [2, 2.5, 0]) {
        expect(await near(vectors, [1, 0, 0], { filter: { dimensions } })).toEqual([]);
      }
      expect(await near(vectors, [])).toEqual([]);
      const coverage = await vectors.getEmbeddingCoverage!(HERE, { dimensions: 2.5 });
      expect(coverage).toEqual({ total: 3, matching: 0, mismatched: 3 });
    });

    it('of a small tenant are all found beside those of a large one', async () => {
      const seed = Date.now() % 100_003;
      const wave = (i: number, d: number): string =>
        `sin(${i} * ${d + 1} * 1.7 + ${seed}) + 0.2 * sin(i * ${d + 3} * 0.37)`;
      const place16 = Array.from({ length: 16 }, (_, d) =>
        wave(0, d).replace('sin(0', 'sin((i % 300)'),
      ).join(', ');
      for (const [tenant, count] of [
        ['large', 20_000],
        ['small', 10],
      ] as const) {
        const scope = makeScope({ tenant_id: tenant });
        await pool.query(
          `WITH facts AS (
             INSERT INTO knowledge_memory (${PLACE}, fact, fact_type, source, confidence, created_at, last_accessed_at)
             SELECT ${place(scope)}, 'fact ' || i, 'reference', 'manual', 'high', 1, 1 FROM generate_series(1, ${count}) AS i
             RETURNING id
           )
           INSERT INTO knowledge_embeddings (knowledge_memory_id, ${PLACE}, embedding, model, dimensions, created_at)
           SELECT id, ${place(scope)}, ARRAY[${place16}]::real[]::vector, 'm', 16, 1
           FROM (SELECT id, row_number() OVER (ORDER BY id) AS i FROM facts) AS numbered`,
        );
      }
      const vectors = createPostgresEmbeddingAdapter(pool);
      // The first vector of a dimension makes its index.
      await vectors.storeEmbedding((await learn('here')).id, new Float32Array(16).fill(1));
      await pool.query('ANALYZE');
      const { rows } = await pool.query(
        `SELECT embedding::text AS vector FROM knowledge_embeddings WHERE tenant_id = 'large' ORDER BY id LIMIT 300`,
      );
      const options = { limit: 10, minSimilarity: -1 };
      const queries = rows.map(({ vector }) =>
        JSON.parse(vector).map((x: number, d: number) => x + 0.05 * Math.sin(d + seed)),
      );
      let right = 0;
      for (const query of queries) {
        const small = makeScope({ tenant_id: 'small' });
        expect(await vectors.findSimilar(small, Float32Array.from(query), options)).toHaveLength(
          10,
        );
        const large = await vectors.findSimilar(
          makeScope({ tenant_id: 'large' }),
          Float32Array.from(query),
          { limit: 8 },
        );
        const exact = await pool.query(
          `SELECT knowledge_memory_id::int AS id FROM knowledge_embeddings WHERE tenant_id = 'large'
           ORDER BY (embedding <=> $1::vector) + 0 LIMIT 8`,
          [JSON.stringify(query)],
        );
        const ids = new Set(exact.rows.map(({ id }) => id));
        right += large.filter(({ knowledgeMemoryId: id }) => ids.has(id)).length;
      }
      const recall = right / (8 * queries.length);
      console.log(`recall at 8 among 20,000 vectors: ${recall} (seed ${seed})`);
      expect(recall).toBeGreaterThanOrEqual(0.95);
    });
  });
});
