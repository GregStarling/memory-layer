import type {
  EmbeddingAdapter,
  EmbeddingMetadata,
  EmbeddingQueryFilter,
  EmbeddingVector,
} from '../../contracts/embedding.js';
import { matchesScope } from '../../contracts/identity.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import { nearestTo } from '../shared/vectors.js';

interface StoredVector extends EmbeddingMetadata {
  id: number;
  vector: EmbeddingVector;
}

/**
 * Whether a vector may be compared at all, as the SQL adapters say `dimensions = ? AND (model = ? OR
 * model = 'unknown')`. A model that is unknown, on either side, rules nothing out.
 */
const comparableBy =
  ({ dimensions, model = 'unknown' }: EmbeddingQueryFilter = {}) =>
  (stored: StoredVector): boolean =>
    (dimensions == null || stored.dimensions === dimensions) &&
    (model === 'unknown' || stored.model === 'unknown' || stored.model === model);

export function createInMemoryEmbeddingAdapter(adapter: StorageAdapter): EmbeddingAdapter {
  const vectors = new Map<number, StoredVector>();

  const vectorsOf = (facts: Array<{ id: number }>): StoredVector[] =>
    facts.map(({ id }) => vectors.get(id)).filter((stored) => stored !== undefined);

  return {
    storeEmbedding(id, vector, metadata): void {
      const { model = 'unknown', dimensions = vector.length } = metadata ?? {};
      vectors.set(id, { id, vector: new Float32Array(vector), model, dimensions });
    },

    getEmbedding(id): EmbeddingVector | null {
      const stored = vectors.get(id);
      return stored ? new Float32Array(stored.vector) : null;
    },

    getEmbeddingMetadata(id): EmbeddingMetadata | null {
      const stored = vectors.get(id);
      return stored ? { model: stored.model, dimensions: stored.dimensions } : null;
    },

    findSimilar(scope, asked, options) {
      const stored = vectorsOf(adapter.getActiveKnowledgeMemory(scope));
      return nearestTo(asked, stored.filter(comparableBy(options?.filter)), options);
    },

    findSimilarCrossScope(scope, level, asked, options) {
      const stored = vectorsOf(adapter.getActiveKnowledgeCrossScope(scope, level));
      return nearestTo(asked, stored.filter(comparableBy(options?.filter)), options);
    },

    deleteEmbedding(id, scope): void {
      const fact = scope && adapter.getKnowledgeMemoryById(id);
      if (!scope || (fact && matchesScope(fact, scope))) vectors.delete(id);
    },

    getEmbeddingCoverage(scope, filter) {
      const stored = vectorsOf(adapter.getActiveKnowledgeMemory(scope));
      const matching = stored.filter(comparableBy(filter)).length;
      return { total: stored.length, matching, mismatched: stored.length - matching };
    },
  };
}
