import { ProviderUnavailableError } from '../contracts/errors.js';
import type { Turn } from '../contracts/types.js';
import { isObject, jsonIn } from '../core/answers.js';
import type { ExtractedFact } from '../core/extractor.js';
import type { SummarizerOutput } from '../core/orchestrator.js';

export const SUMMARIZATION_PROMPT_VERSION = 'v4';
export const EXTRACTION_PROMPT_VERSION = 'v3';

export const SUMMARIZATION_SYSTEM_PROMPT = `Prompt version: ${SUMMARIZATION_PROMPT_VERSION}
You summarize AI conversation history into compact working memory.
Return strict JSON with this shape:
{
  "summary": "short factual summary",
  "key_entities": ["important people, systems, files, projects, concepts"],
  "topic_tags": ["up to five short topic tags"],
  "parts": [{"text": "one sentence of the summary, word for word", "turnIds": [1]}]
}
Rules:
- Preserve important constraints, decisions, preferences, and unresolved work.
- Keep doubts, conditions and denials with what they qualify, and say who said what somebody else reported.
- Leave out what was taken back, and keep what replaced it.
- Keep the summary concise and factual.
- key_entities must be short strings.
- topic_tags must contain at most 5 strings.
- parts lists every sentence of the summary with the numbers of the turns that it rests on.
- [withdrawn] stands for words that do not hold. Do not guess at them or mention them.
- Return JSON only.`;

export const EXTRACTION_SYSTEM_PROMPT = `Prompt version: ${EXTRACTION_PROMPT_VERSION}
You extract durable facts that should become long-term memory.
Return strict JSON array with items shaped like:
{
  "fact": "durable fact text",
  "factType": "preference | entity | decision | constraint | reference",
  "confidence": "high | medium",
  "sourceText": "the whole sentence that supports this fact, copied word for word, or null",
  "rationale": "why this fact holds (only when text clearly explains reasoning), or null"
}
Rules:
- Only return facts that are likely to stay useful beyond the immediate turn.
- Prefer explicit user preferences, durable project facts, important decisions, and constraints.
- Keep "not", "maybe", "if" and "somebody says" in the fact. A question states no fact.
- confidence is "high" only if a person said it outright. Leave out what you are less than "medium" sure of.
- Only populate rationale when the source text clearly explains reasoning (e.g. 'because...', 'in order to...').
- Return JSON only.`;

export const EPISODIC_RECAP_PROMPT_VERSION = 'v1';
export const REFLECT_SYNTHESIS_PROMPT_VERSION = 'v1';

export const EPISODIC_RECAP_SYSTEM_PROMPT = `Prompt version: ${EPISODIC_RECAP_PROMPT_VERSION}
You produce structured episodic recaps from conversation history.
Return strict JSON matching this shape:
{
  "objective": "what the user or agent was trying to accomplish",
  "actions": ["key actions taken during the episode"],
  "outcomes": ["results and conclusions reached"],
  "artifacts": ["files, commands, URLs, tools, or artifacts referenced"],
  "unresolvedItems": ["open questions, unfinished work, or blockers"],
  "sourceType": "episodic | declarative | mixed",
  "sources": [{"type": "turn | working_memory | knowledge", "id": 0, "excerpt": "relevant excerpt or null"}]
}
Rules:
- Focus on factual, query-relevant information from the provided turns.
- objective should be a single concise sentence.
- actions and outcomes should be ordered chronologically.
- artifacts should include specific file paths, commands, URLs, or named artifacts.
- unresolvedItems should only include genuinely open items, not completed work.
- sourceType must be "episodic" if sources are only turns, "declarative" if only knowledge, or "mixed" if both.
- sources must reference actual source IDs from the provided context.
- Return JSON only.`;

export const REFLECT_SYNTHESIS_SYSTEM_PROMPT = `Prompt version: ${REFLECT_SYNTHESIS_PROMPT_VERSION}
You synthesize information across multiple memory sources to answer a query.
Return strict JSON matching this shape:
{
  "synthesis": "a coherent answer synthesizing all relevant memory",
  "sourceType": "episodic | declarative | mixed",
  "sources": [{"type": "turn | working_memory | knowledge", "id": 0, "excerpt": "relevant excerpt or null"}],
  "episodes": [],
  "detailLevel": "abstract | overview | full"
}
Rules:
- synthesis should directly address the query by combining evidence from episodic, declarative, and procedural memory.
- Clearly attribute claims to their sources within the synthesis text.
- sourceType must reflect which memory types contributed: "episodic" for turns/episodes only, "declarative" for knowledge facts only, "mixed" when both are used.
- sources must reference actual source IDs from the provided context.
- episodes should contain any relevant episode summaries used in the synthesis; leave empty if none.
- detailLevel must match the requested detail level from the query context.
- When sources conflict, note the conflict and indicate which source has higher trust.
- Return JSON only.`;

export const formatTurnsForSummarization = (turns: Turn[]): string =>
  turns.map((turn) => `[${turn.role}] ${turn.actor}: ${turn.content}`).join('\n');

function parseJson<T>(text: string, isWanted?: (value: unknown) => boolean): T {
  try {
    return jsonIn(text, 'Memory summarizer', isWanted) as T;
  } catch (error) {
    throw new ProviderUnavailableError(
      `Memory summarizer: failed to parse JSON response (${String(error)})`,
      { cause: error },
    );
  }
}

type Part = NonNullable<SummarizerOutput['parts']>[number];

export function parseSummarizerResponse(text: string): SummarizerOutput {
  const payload = parseJson<Partial<SummarizerOutput>>(text);
  if (typeof payload.summary !== 'string') {
    throw new ProviderUnavailableError('Memory summarizer: missing summary');
  }
  if (
    !Array.isArray(payload.key_entities) ||
    !payload.key_entities.every((item) => typeof item === 'string')
  ) {
    throw new ProviderUnavailableError('Memory summarizer: invalid key_entities');
  }
  if (
    !Array.isArray(payload.topic_tags) ||
    !payload.topic_tags.every((item) => typeof item === 'string')
  ) {
    throw new ProviderUnavailableError('Memory summarizer: invalid topic_tags');
  }
  const { summary, key_entities, topic_tags, parts } = payload;
  // Without them the whole summary rests on all turns, so a wrong one is no reason to refuse it.
  const isPart = (part: Partial<Part> | null): part is Part =>
    typeof part?.text === 'string' && Array.isArray(part.turnIds);
  const cited = Array.isArray(parts) ? parts.filter(isPart) : [];
  return { summary, key_entities, topic_tags, ...(cited.length > 0 && { parts: cited }) };
}

/** The numbers of turns in brackets are no list of facts. */
const isFactList = (value: unknown): boolean =>
  isObject(value) ||
  (Array.isArray(value) && value.every((item) => item === null || isObject(item)));

export function parseExtractionResponse(text: string): ExtractedFact[] {
  const parsed = parseJson<
    | Array<Partial<ExtractedFact>>
    | { items?: Array<Partial<ExtractedFact>>; facts?: Array<Partial<ExtractedFact>> }
  >(text, isFactList);
  const payload = Array.isArray(parsed) ? parsed : (parsed.items ?? parsed.facts ?? []);
  if (!Array.isArray(payload)) {
    throw new ProviderUnavailableError('Memory extractor: response must be a JSON array');
  }
  return payload
    .filter((item): item is Partial<ExtractedFact> => Boolean(item))
    .flatMap((item) => {
      if (typeof item.fact !== 'string' || typeof item.factType !== 'string') {
        throw new ProviderUnavailableError('Memory extractor: invalid extracted fact');
      }
      if (
        !['preference', 'entity', 'decision', 'constraint', 'reference'].includes(item.factType)
      ) {
        throw new ProviderUnavailableError(`Memory extractor: invalid factType '${item.factType}'`);
      }
      // An answer that is not sure of one fact must not cost the others.
      if (item.confidence && !['high', 'medium'].includes(item.confidence)) return [];
      return {
        fact: item.fact,
        factType: item.factType as ExtractedFact['factType'],
        confidence: (item.confidence ?? 'medium') as ExtractedFact['confidence'],
        sourceText: typeof item.sourceText === 'string' ? item.sourceText : null,
        rationale: typeof item.rationale === 'string' ? item.rationale : null,
      };
    });
}
