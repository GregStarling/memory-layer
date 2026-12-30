import type { Extractor } from '../core/extractor.js';
import { createClientExtractor } from './client.js';
import {
  claudeClient,
  openAIClient,
  type ProviderOptions,
} from './providers.js';

export interface ProviderExtractorOptions extends ProviderOptions {}

export function createClaudeExtractor(
  options: ProviderExtractorOptions = {},
): Extractor {
  const client =
    options.client ||
    claudeClient(options.apiKey, 'createClaudeExtractor');
  return createClientExtractor(client, options);
}

export function createOpenAIExtractor(
  options: ProviderExtractorOptions = {},
): Extractor {
  const client =
    options.client ||
    openAIClient(options.apiKey, 'createOpenAIExtractor', '[]');
  return createClientExtractor(client, options);
}
