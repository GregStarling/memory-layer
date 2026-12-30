import type { Summarizer } from '../core/orchestrator.js';
import { createClientSummarizer } from './client.js';
import { openAIClient, type ProviderOptions } from './providers.js';

export interface OpenAISummarizerOptions extends ProviderOptions {}

export function createOpenAISummarizer(
  options: OpenAISummarizerOptions = {},
): Summarizer {
  const client =
    options.client ||
    openAIClient(options.apiKey, 'createOpenAISummarizer', '');
  return createClientSummarizer(client, options);
}
