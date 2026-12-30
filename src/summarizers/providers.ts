import { ProviderUnavailableError } from '../contracts/errors.js';
import type { StructuredGenerationClient } from '../contracts/generation-client.js';

export interface ProviderOptions {
  apiKey?: string;
  model?: string;
  maxTokens?: number;
  prompt?: string;
  client?: StructuredGenerationClient;
}

/** The provider's SDK is an optional peer dependency, so it is loaded when first asked for. */
async function loadSdk(
  moduleName: string,
  caller: string,
): Promise<any> {
  try {
    return await import(moduleName);
  } catch (error) {
    throw new ProviderUnavailableError(
      `memory-layer: install '${moduleName}' to use ${caller}()`,
      {
        cause: error,
      },
    );
  }
}

export function claudeClient(
  apiKey: string | undefined,
  caller: string,
): StructuredGenerationClient {
  return {
    async generate(request) {
      const sdk = await loadSdk('@anthropic-ai/sdk', caller);
      const Anthropic = sdk.default ?? sdk.Anthropic ?? sdk;
      const client = new Anthropic({
        apiKey: apiKey ?? process.env.ANTHROPIC_API_KEY,
      });
      const response = await client.messages.create({
        model: request.model ?? 'claude-sonnet-4-20250514',
        max_tokens: request.maxTokens ?? 1024,
        system: request.systemPrompt,
        messages: [{ role: 'user', content: request.userPrompt }],
      });
      return Array.isArray(response.content)
        ? response.content
            .map((part: any) => part.text ?? '')
            .join('\n')
        : String(response.content ?? '');
    },
  };
}

/** `empty` stands for an answer without content. */
export function openAIClient(
  apiKey: string | undefined,
  caller: string,
  empty: string,
): StructuredGenerationClient {
  return {
    async generate(request) {
      const sdk = await loadSdk('openai', caller);
      const OpenAI = sdk.default ?? sdk.OpenAI ?? sdk;
      const client = new OpenAI({
        apiKey: apiKey ?? process.env.OPENAI_API_KEY,
      });
      const response = await client.chat.completions.create({
        model: request.model ?? 'gpt-4.1-mini',
        max_tokens: request.maxTokens ?? 1024,
        messages: [
          { role: 'system', content: request.systemPrompt },
          { role: 'user', content: request.userPrompt },
        ],
        response_format: { type: 'json_object' },
      });
      return response.choices?.[0]?.message?.content ?? empty;
    },
  };
}
