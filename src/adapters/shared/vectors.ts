import type {
  EmbeddingAdapter,
  EmbeddingVector,
  SimilarEmbeddingResult,
} from '../../contracts/embedding.js';
import { boundedLimit } from './input.js';

/** The cosine of the angle between two vectors. Nothing is like one of another length, or of none. */
function cosineSimilarity(a: EmbeddingVector, b: EmbeddingVector): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA === 0 || normB === 0 ? 0 : dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** The facts whose vectors are the most like this one, and of equals the oldest first. */
export function nearestTo(
  asked: EmbeddingVector,
  vectors: Array<{ id: number; vector: EmbeddingVector }>,
  { limit = 10, minSimilarity = 0 }: Parameters<EmbeddingAdapter['findSimilar']>[2] = {},
): SimilarEmbeddingResult[] {
  return vectors
    .map(({ id, vector }) => ({
      knowledgeMemoryId: id,
      similarity: cosineSimilarity(asked, vector),
    }))
    .filter(({ similarity }) => similarity >= minSimilarity)
    .sort((a, b) => b.similarity - a.similarity || a.knowledgeMemoryId - b.knowledgeMemoryId)
    .slice(0, boundedLimit(limit));
}
