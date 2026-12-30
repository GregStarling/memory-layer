import type { EmbeddingGenerator } from '../contracts/embedding.js';
import {
  batchedGenerate,
  createCachedEmbeddingGenerator,
  withRetry,
} from './resilience.js';

export interface ProviderEmbeddingOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  batchSize?: number;
  cacheSize?: number;
}

/** A provider's generator behind a cache, asked in batches, and asked again when it fails. */
export function resilient(
  generate: EmbeddingGenerator,
  options: ProviderEmbeddingOptions = {},
): EmbeddingGenerator {
  const cached = createCachedEmbeddingGenerator(
    generate,
    options.cacheSize ?? 256,
  );
  return async (texts) =>
    withRetry(
      () => batchedGenerate(cached, texts, options.batchSize ?? 32),
      options.maxRetries ?? 2,
      options.retryDelayMs ?? 250,
    );
}
