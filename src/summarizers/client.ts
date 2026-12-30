import type { Turn } from '../contracts/types.js';
import type { Extractor } from '../core/extractor.js';
import type { Summarizer } from '../core/orchestrator.js';
import {
  EXTRACTION_SYSTEM_PROMPT,
  formatTurnsForSummarization,
  parseExtractionResponse,
  parseSummarizerResponse,
  SUMMARIZATION_SYSTEM_PROMPT,
} from './prompts.js';

// The provider-client contracts now live in `contracts/`; re-exported here so
// existing `summarizers/client.js` importers (incl. the root barrel) are
// unaffected.
export type {
  StructuredGenerationRequest,
  StructuredGenerationClient,
} from '../contracts/generation-client.js';
import type { StructuredGenerationClient } from '../contracts/generation-client.js';

/** With the numbers by which a summary names the turns that it rests on. */
const formatNumberedTurns = (turns: Turn[]): string =>
  turns.map((turn) => `#${turn.id} ${formatTurnsForSummarization([turn])}`).join('\n');

export function createClientSummarizer(
  client: StructuredGenerationClient,
  options?: { model?: string; maxTokens?: number; prompt?: string },
): Summarizer {
  return async (turns) =>
    parseSummarizerResponse(
      await client.generate({
        systemPrompt: options?.prompt ?? SUMMARIZATION_SYSTEM_PROMPT,
        userPrompt: (options?.prompt ? formatTurnsForSummarization : formatNumberedTurns)(turns),
        model: options?.model,
        maxTokens: options?.maxTokens,
        expectedFormat: 'object',
      }),
    );
}

export function createClientExtractor(
  client: StructuredGenerationClient,
  options?: { model?: string; maxTokens?: number; prompt?: string },
): Extractor {
  return async (summary, keyEntities, topicTags) =>
    parseExtractionResponse(
      await client.generate({
        systemPrompt: options?.prompt ?? EXTRACTION_SYSTEM_PROMPT,
        userPrompt: [
          `Summary: ${summary}`,
          `Key entities: ${keyEntities.join(', ') || 'none'}`,
          `Topic tags: ${topicTags.join(', ') || 'none'}`,
        ].join('\n'),
        model: options?.model,
        maxTokens: options?.maxTokens,
        expectedFormat: 'array',
      }),
    );
}
