import type { EmbeddingGenerator, EmbeddingVector } from '../contracts/embedding.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 2,
  delayMs = 250,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === maxRetries) {
        throw error;
      }
      await sleep(delayMs * 2 ** attempt);
    }
  }
  throw lastError;
}

export async function batchedGenerate(
  generator: EmbeddingGenerator,
  inputs: string[],
  batchSize = 32,
): Promise<EmbeddingVector[]> {
  if (inputs.length === 0) return [];
  if (batchSize <= 0) return generator(inputs);

  const output: EmbeddingVector[] = [];
  for (let index = 0; index < inputs.length; index += batchSize) {
    const batch = inputs.slice(index, index + batchSize);
    output.push(...(await generator(batch)));
  }
  return output;
}

export function createCachedEmbeddingGenerator(
  generator: EmbeddingGenerator,
  maxEntries = 256,
): EmbeddingGenerator {
  const cache = new Map<string, EmbeddingVector>();

  return async (texts: string[]): Promise<EmbeddingVector[]> => {
    // Keep this request's hits even if other calls evict them while generation is in flight.
    const batch = new Map<string, EmbeddingVector>();
    const missing: string[] = [];
    for (const text of new Set(texts)) {
      const hit = cache.get(text);
      if (hit) batch.set(text, hit);
      else missing.push(text);
    }
    if (missing.length) {
      const vectors = await generator(missing);
      missing.forEach((text, index) => {
        if (!vectors[index])
          throw new Error('Embedding generator returned an incomplete batch');
        batch.set(text, vectors[index]);
      });
    }
    return texts.map((text) => {
      const vector = batch.get(text)!;
      if (maxEntries > 0) {
        cache.delete(text);
        cache.set(text, vector);
        if (cache.size > maxEntries) cache.delete(cache.keys().next().value!);
      }
      return vector;
    });
  };
}
