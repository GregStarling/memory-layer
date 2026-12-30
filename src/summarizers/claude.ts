import type { Summarizer } from '../core/orchestrator.js';
import { createClientSummarizer } from './client.js';
import { claudeClient, type ProviderOptions } from './providers.js';

export interface ClaudeSummarizerOptions extends ProviderOptions {}

export function createClaudeSummarizer(
  options: ClaudeSummarizerOptions = {},
): Summarizer {
  const client =
    options.client ||
    claudeClient(options.apiKey, 'createClaudeSummarizer');
  return createClientSummarizer(client, options);
}
