/** What the storage adapters must agree on about facts that no longer stand. Titles start with the id of the attack, if it has one. */
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createPostgresEmbeddingAdapter } from '../../adapters/postgres/index.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { POSTGRES_TEST_URL, setupPgConcurrency } from '../concurrency/concurrency-harness.js';
import { harnessCases, isSkipped } from '../helpers/verification-harness.js';
import type { HarnessAdapter } from '../helpers/verification-harness.js';
import { makeScope } from '../test-helpers.js';

const HERE = makeScope();
const learnIn = (store: AsyncStorageAdapter, fact: string): Promise<KnowledgeMemory> =>
  store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'reference', source: 'manual', confidence: 'high', created_at: 1_000 });

describe.each(harnessCases())('facts that no longer stand [%s]', (name, open) => {
  let harness: HarnessAdapter;
  let store: AsyncStorageAdapter;
  beforeEach(async () => {
    if (isSkipped(name)) return;
    harness = await open();
    store = harness.adapter;
  }, 60_000);
  afterEach(async () => {
    if (!isSkipped(name)) await harness.close();
  });

  /** Three facts, the first of them the best answer to both searches, and the last the worst. */
  async function threeFacts(): Promise<number[]> {
    const ids: number[] = [];
    for (const [i, fact] of ['postgres postgres', 'postgres is the database', 'they moved the main database to postgres'].entries()) {
      const { id } = await learnIn(store, fact);
      await harness.embeddings.storeEmbedding(id, new Float32Array([1, i, 0]), { model: 'm', dimensions: 3 });
      ids.push(id);
    }
    return ids;
  }
  const best = async (): Promise<number[]> => {
    const [word] = await store.searchKnowledge(HERE, 'postgres', { limit: 1 });
    const [near] = await harness.embeddings.findSimilar(HERE, new Float32Array([1, 0, 0]), { limit: 1, filter: { dimensions: 3, model: 'm' } });
    const [wide] = await harness.embeddings.findSimilarCrossScope(HERE, 'tenant', new Float32Array([1, 0, 0]), { limit: 1 });
    return [word.item.id, near.knowledgeMemoryId, wide.knowledgeMemoryId];
  };

  it.skipIf(isSkipped(name))('RES-C18 leave their place in word and vector search to the next best, even with limit 1', async () => {
    const [first, second, third] = await threeFacts();
    expect(await best()).toEqual([first, first, first]);
    await store.retireKnowledgeMemory(first);
    expect(await best()).toEqual([second, second, second]);
    await store.supersedeKnowledgeMemory(second, third);
    expect(await best()).toEqual([third, third, third]);
  });

  it.skipIf(isSkipped(name))('are superseded in one way, and a range of time tells their standing', async () => {
    const [first, second, third] = await threeFacts();
    await store.supersedeKnowledgeMemory(first, third);
    // Before anything else is written, which would convert a row as 5.1.0 left it.
    expect(await store.getKnowledgeMemoryById(first)).toMatchObject({ knowledge_state: 'superseded', superseded_by_id: third, retired_at: null });
    await store.retireKnowledgeMemory(second, 5_000);
    const rows = await store.getKnowledgeByTimeRange(HERE, { start_at: 1_000, end_at: 1_000 });
    const standing = rows.map((row) => [row.id, row.knowledge_state, row.superseded_by_id, row.superseded_at !== null, row.retired_at, row.retired_reason]);
    expect(standing).toEqual([
      [first, 'superseded', third, true, null, null],
      [second, 'trusted', null, false, 5_000, 'caller'],
      [third, 'trusted', null, false, null, null],
    ]);
  });

  it.skipIf(isSkipped(name))('keep the model of their vectors', async () => {
    const [first] = await threeFacts();
    await store.retireKnowledgeMemory(first);
    expect(await harness.embeddings.getEmbeddingMetadata!(first)).toEqual({ model: 'm', dimensions: 3 });
    expect(await harness.embeddings.getEmbeddingMetadata!(987_654)).toBeNull();
  });

  it.skipIf(isSkipped(name))('are not the only ones found: a word is, whatever symbol stands beside it', async () => {
    for (const symbol of ['🚀', '—', '…', '’', '“', '€', '→', '✅', '、', '\u00a0', '\u00ad', '\u200b', '\u2060', '\ufeff', '\u26a0\ufe0f']) {
      const word = `zeppelin${symbol.codePointAt(0)}`;
      const { id } = await learnIn(store, `ships${symbol}${word}${symbol}today`);
      await store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: `ships${symbol}${word}${symbol}today` });
      expect((await store.searchKnowledge(HERE, word)).map(({ item }) => item.id), JSON.stringify(symbol)).toEqual([id]);
      expect(await store.searchTurns(HERE, word), JSON.stringify(symbol)).toHaveLength(1);
    }
  });
});

it.skipIf(!POSTGRES_TEST_URL)('RES-C18 a vector index full of withdrawn neighbours still leads to the facts that stand', async () => {
  const env = await setupPgConcurrency();
  const pool = new pg.Pool((env.controlPool as pg.Pool).options);
  // The planner takes the index only for many vectors, unless it must not sort. Before pgvector 0.8 a scan gave up at 40.
  pool.on('connect', (client) => void client.query('SET enable_sort = off; SET enable_seqscan = off; SET hnsw.iterative_scan = off'));
  try {
    const vectors = createPostgresEmbeddingAdapter(pool);
    const ids: number[] = [];
    for (let i = 0; i < 120; i += 1) {
      const { id } = await learnIn(env.control, `fact ${i}`);
      await vectors.storeEmbedding(id, new Float32Array([100, i]), { model: 'm', dimensions: 2 });
      ids.push(id);
    }
    for (const id of ids.slice(0, 100)) await env.control.retireKnowledgeMemory(id);
    const found = await vectors.findSimilar(HERE, new Float32Array([1, 0]), { limit: 3, filter: { dimensions: 2 } });
    expect(found.map(({ knowledgeMemoryId }) => knowledgeMemoryId)).toEqual(ids.slice(100, 103));
  } finally {
    await pool.end();
    await env.teardown();
  }
}, 120_000);
