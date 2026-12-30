import { matchesScope, type MemoryScope } from '../contracts/identity.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import {
  call,
  getNativeSyncAdapter,
  inTransaction,
  later,
  now,
} from '../contracts/native-sync.js';
import type { StorageAdapter } from '../contracts/storage.js';
import {
  ConflictError,
  ResourceNotFoundError,
  ScopeMismatchError,
} from '../contracts/errors.js';
import type {
  Playbook,
  PlaybookRevision,
  SearchOptions,
  SearchResult,
} from '../contracts/types.js';
import type { StructuredGenerationClient } from '../contracts/generation-client.js';
import type { VoiceOf } from './claims/statements.js';
import { formatTurnsForSummarization } from '../summarizers/prompts.js';
import { jsonIn } from './answers.js';
import { settle } from './belief/commit.js';
import { noteLines } from './belief/lines.js';
import { summarySection } from './episodic.js';
import { sessionHistory } from './manager-support.js';
import { lastRulingId, readable } from './readable.js';

export interface PlaybookDeps {
  /** The store itself, which gives every text whole. */
  adapter: AsyncStorageAdapter;
  scope: MemoryScope;
  client: StructuredGenerationClient;
  voiceOf?: VoiceOf;
  redact?: Redact;
}

export interface CreatePlaybookFromTaskInput {
  title: string;
  description: string;
  sessionId: string;
  tags?: string[];
  rationale?: string | null;
  sourceWorkingMemoryId?: number | null;
}

const PLAYBOOK_SYSTEM_PROMPT = `You extract reusable procedural instructions from a completed task.
Return strict JSON matching this shape:
{
  "instructions": "step-by-step instructions for repeating this task",
  "references": ["files, commands, URLs, or tools referenced"],
  "templates": ["reusable templates or patterns identified"],
  "scripts": ["commands or scripts used"],
  "rationale": "why this procedure works (only when reasoning is clearly present), or null"
}
Rules:
- instructions should be a clear, numbered step-by-step procedure.
- Focus on what made the task succeed and what to watch out for.
- References should be specific (file paths, URLs, command names).
- Templates should be reusable patterns, not one-off details.
- Scripts should be exact commands that could be re-run.
- Only populate rationale when the task context clearly explains reasoning.
- Return JSON only.`;

type Redact = (text: string) => string;
const prose = ['title', 'description', 'instructions', 'rationale', 'detail'];
const lists = ['references', 'templates', 'scripts', 'assets', 'tags'];

/** Keep identifiers and status unchanged. Redact before storage and event creation. */
export function redactContent<T extends object>(input: T, redact?: Redact): T {
  if (!redact) return input;
  const copy = { ...input };
  const fields = copy as Record<string, unknown>;
  for (const key of prose) {
    const text = fields[key];
    if (typeof text === 'string') fields[key] = redact(text);
  }
  for (const key of lists) {
    const items = fields[key];
    if (Array.isArray(items)) fields[key] = items.map(redact);
  }
  return copy;
}

const textsIn = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((text): text is string => typeof text === 'string' && !!text.trim())
    : [];

function parseDraft(text: string) {
  const raw = jsonIn(text, 'Playbook');
  const instructions = String(raw.instructions ?? '').trim();
  if (!instructions) {
    throw new Error('Playbook: LLM response did not contain instructions');
  }
  return {
    instructions,
    references: textsIn(raw.references),
    templates: textsIn(raw.templates),
    scripts: textsIn(raw.scripts),
    rationale: typeof raw.rationale === 'string' ? raw.rationale.trim() || null : null,
  };
}

/**
 * Creates a playbook from a completed task by gathering session context
 * and summarizing it into structured, reusable instructions.
 */
export async function createPlaybookFromTask(
  deps: PlaybookDeps,
  input: CreatePlaybookFromTaskInput,
): Promise<Playbook> {
  const { adapter, scope, client, redact, voiceOf } = deps;
  input = redactContent(input, redact);
  // A retirement made through the adapter can leave summary lines waiting to fall.
  if (adapter.runBeliefProgram && (await lastRulingId(adapter, scope)))
    await adapter.runBeliefProgram(() => settle(scope), scope);
  const { turns, workingMemories: summaries } = await sessionHistory(
    readable(adapter, { voiceOf }),
    scope,
    input.sessionId,
  );

  const userPrompt = [
    `Task: ${input.title}`,
    `Description: ${input.description}`,
    '',
    ...(turns.length > 0
      ? ['Conversation turns:', formatTurnsForSummarization(turns)]
      : []),
    ...summarySection(summaries),
  ].join('\n');

  const response = await client.generate({
    systemPrompt: PLAYBOOK_SYSTEM_PROMPT,
    userPrompt,
    maxTokens: 2048,
    expectedFormat: 'object',
  });

  const draft = redactContent(parseDraft(response), redact);

  const playbook = await adapter.insertPlaybook({
    ...scope,
    title: input.title,
    description: input.description,
    ...draft,
    tags: input.tags,
    rationale: input.rationale ?? draft.rationale,
    // Nobody is known to have done it this way.
    status: turns.length > 0 ? 'active' : 'draft',
    source_session_id: input.sessionId,
    source_working_memory_id: input.sourceWorkingMemoryId ?? null,
  });

  await noteLines(adapter, {
    scope,
    out: { kind: 'playbook', id: playbook.id },
    text: playbook.instructions,
    turns,
    voiceOf,
  });
  return playbook;
}

export function requireOwn(playbook: Playbook | null, scope: MemoryScope, id: number) {
  if (!playbook) throw new ResourceNotFoundError(`Playbook ${id} not found`);
  if (!matchesScope(playbook, scope)) {
    throw new ScopeMismatchError(`Playbook ${id} does not belong to the requested scope`);
  }
  return playbook;
}

/**
 * Revises a playbook by storing the old instructions as a revision
 * and updating the playbook with new instructions. The text it has already is no revision.
 */
export async function revisePlaybook(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  id: number,
  instructions: string,
  reason: string,
  sourceSessionId?: string | null,
  redact: Redact = (text) => text,
): Promise<{ playbook: Playbook; revision: PlaybookRevision | null }> {
  instructions = redact(instructions);
  function* revising(store: StorageAdapter | AsyncStorageAdapter) {
    const read = () => call(store.getPlaybookById(id));
    const existing = requireOwn(yield* read(), scope, id);
    if (existing.instructions === instructions)
      return { playbook: existing, revision: null };
    const stored = {
      ...scope,
      playbook_id: id,
      instructions: redact(existing.instructions),
      revision_reason: redact(reason),
      source_session_id: sourceSessionId ?? null,
    };
    const revision = yield* call(store.insertPlaybookRevision(stored));
    // Without a native transaction, this write waited for any other revision, which may have
    // replaced the text just stored.
    if (store === adapter) {
      const current = yield* read();
      if (
        current?.revision_count !== existing.revision_count + 1 ||
        current.instructions !== existing.instructions
      ) {
        throw new ConflictError(`Playbook ${id} was revised at the same time`);
      }
    }
    const playbook = yield* call(store.updatePlaybook(id, { instructions }));
    if (!playbook)
      throw new ConflictError(`Failed to update playbook ${id}`);
    return { playbook, revision };
  }

  // Use native sync adapter transaction for true rollback when available (SQLite)
  const native = getNativeSyncAdapter(adapter);
  if (native) return native.transaction(() => now(revising(native)));
  for (let retries = 3; ; retries -= 1) {
    try {
      return await inTransaction(adapter, () => later(revising(adapter)));
    } catch (error) {
      if (!(error instanceof ConflictError) || retries === 0) throw error;
    }
  }
}

/**
 * Finds playbooks relevant to a query using full-text search
 * with relevance ranking.
 */
export async function findRelevantPlaybooks(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  query: string,
  options?: SearchOptions,
): Promise<SearchResult<Playbook>[]> {
  return adapter.searchPlaybooks(scope, query, options);
}
