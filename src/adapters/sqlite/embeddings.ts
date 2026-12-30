import type Database from 'better-sqlite3';

import { scopeValues, type MemoryScope } from '../../contracts/identity.js';
import type {
  EmbeddingAdapter,
  EmbeddingCoverage,
  EmbeddingMetadata,
  EmbeddingQueryFilter,
  EmbeddingVector,
  SimilarEmbeddingResult,
} from '../../contracts/embedding.js';
import type { Logger } from '../../contracts/observability.js';
import { nowSeconds } from '../../core/validation.js';
import { SCOPE_WHERE, visibleAt, within, type Condition } from '../shared/conditions.js';
import { nearestTo } from '../shared/vectors.js';
import { STANDING } from './schema.js';

/**
 * The vectors that may be compared at all. One whose length nobody noted is left out if a length is
 * asked for; one whose model is unknown stays.
 */
function comparableBy({ dimensions, model }: EmbeddingQueryFilter = {}): Condition {
  const isKnown = model != null && model !== 'unknown';
  return {
    clause:
      (dimensions == null ? '1' : 'ke.dimensions = ?') +
      (isKnown ? " AND ke.model IN ('unknown', ?)" : ''),
    params: [...(dimensions == null ? [] : [dimensions]), ...(isKnown ? [model] : [])],
  };
}

function vectorToBuffer(vector: EmbeddingVector): Buffer {
  return Buffer.from(
    vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength),
  );
}

function bufferToVector(buffer: Buffer): EmbeddingVector {
  const arrayBuffer = buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  );
  return new Float32Array(arrayBuffer);
}

export function createSQLiteEmbeddingAdapter(
  db: Database.Database,
  logger?: Logger,
): EmbeddingAdapter {
  const FACTS = 'knowledge_memory AS km';
  const VECTORS = 'knowledge_embeddings AS ke';

  /** Joins the vectors with the standing facts, from the side that has fewer rows to go through. */
  function vectorsOf({ clause, params }: Condition): Condition {
    const among = `${clause} AND ${STANDING}`;
    const has = (limit: number, rows: string, ...values: unknown[]): boolean =>
      db
        .prepare(`SELECT COUNT(*) FROM (SELECT 1 FROM ${rows} LIMIT ?)`)
        .pluck()
        .get(...values, limit) === limit;
    let first = FACTS;
    for (let limit = 1_000; has(limit, `${FACTS} WHERE ${among}`, ...params); limit *= 4) {
      if (has(limit, VECTORS)) continue;
      first = VECTORS;
      break;
    }
    const second = first === FACTS ? VECTORS : FACTS;
    return {
      clause: `${first} CROSS JOIN ${second} ON ke.knowledge_memory_id = km.id WHERE ${among}`,
      params,
    };
  }

  function similarAmong(
    among: Condition,
    queryVector: EmbeddingVector,
    options: Parameters<EmbeddingAdapter['findSimilar']>[2],
    details: object = {},
  ): SimilarEmbeddingResult[] {
    // A vector of another model or length is left out here, before it is ever compared.
    const filter = comparableBy(options?.filter);
    const vectors = vectorsOf(among);
    const rows = db
      .prepare(
        `SELECT ke.knowledge_memory_id, ke.vector FROM ${vectors.clause} AND ${filter.clause}`,
      )
      .all(...vectors.params, ...filter.params) as Array<{
      knowledge_memory_id: number;
      vector: Buffer;
    }>;
    if (rows.length > 10_000) {
      logger?.warn('semantic search scanning large embedding set', {
        candidateCount: rows.length,
      });
    }

    const stored = rows.map((row) => ({
      id: row.knowledge_memory_id,
      vector: bufferToVector(row.vector),
    }));
    const queryDimensions = queryVector.length;
    const lengths = new Map(stored.map(({ id, vector }) => [vector.length, id]));
    for (const [storedDimensions, knowledgeMemoryId] of lengths) {
      if (storedDimensions === queryDimensions) continue;
      const mismatch = {
        knowledgeMemoryId,
        queryDimensions,
        storedDimensions,
        ...details,
      };
      logger?.warn('memory.embeddings.dimension_mismatch', mismatch);
    }
    return nearestTo(queryVector, stored, options);
  }

  return {
    storeEmbedding(knowledgeMemoryId, vector, metadata?: EmbeddingMetadata): void {
      db.prepare(
        `INSERT INTO knowledge_embeddings
           (knowledge_memory_id, vector, dimensions, model, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(knowledge_memory_id) DO UPDATE SET
           vector = excluded.vector,
           dimensions = excluded.dimensions,
           model = excluded.model,
           created_at = excluded.created_at`,
      ).run(
        knowledgeMemoryId,
        vectorToBuffer(vector),
        metadata?.dimensions ?? vector.length,
        metadata?.model ?? 'unknown',
        nowSeconds(),
      );
    },

    getEmbedding(knowledgeMemoryId): EmbeddingVector | null {
      const row = db
        .prepare('SELECT vector FROM knowledge_embeddings WHERE knowledge_memory_id = ?')
        .get(knowledgeMemoryId) as { vector: Buffer } | undefined;
      return row ? bufferToVector(row.vector) : null;
    },

    getEmbeddingMetadata(knowledgeMemoryId): EmbeddingMetadata | null {
      const row = db
        .prepare(
          'SELECT model, dimensions FROM knowledge_embeddings WHERE knowledge_memory_id = ?',
        )
        .get(knowledgeMemoryId) as EmbeddingMetadata | undefined;
      return row ?? null;
    },

    findSimilar(scope, queryVector, options): SimilarEmbeddingResult[] {
      return similarAmong(within(scope), queryVector, options);
    },

    findSimilarCrossScope(scope, level, queryVector, options): SimilarEmbeddingResult[] {
      return similarAmong(visibleAt(scope, level), queryVector, options, {
        scopeLevel: level,
      });
    },

    deleteEmbedding(knowledgeMemoryId, scope): void {
      if (scope) {
        db.prepare(
          `DELETE FROM knowledge_embeddings
           WHERE knowledge_memory_id = ?
             AND knowledge_memory_id IN (
               SELECT id
               FROM knowledge_memory
               WHERE id = ? AND ${SCOPE_WHERE}
             )`,
        ).run(knowledgeMemoryId, knowledgeMemoryId, ...scopeValues(scope));
        return;
      }
      db.prepare('DELETE FROM knowledge_embeddings WHERE knowledge_memory_id = ?').run(
        knowledgeMemoryId,
      );
    },

    getEmbeddingCoverage(scope: MemoryScope, filter: EmbeddingQueryFilter): EmbeddingCoverage {
      const matches = comparableBy(filter);
      const vectors = vectorsOf(within(scope));
      const { total, matching } = db
        .prepare(
          `SELECT COUNT(*) AS total, COUNT(CASE WHEN ${matches.clause} THEN 1 END) AS matching
           FROM ${vectors.clause}`,
        )
        .get(...matches.params, ...vectors.params) as { total: number; matching: number };
      return { total, matching, mismatched: total - matching };
    },
  };
}
