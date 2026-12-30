import {
  normalizeScope,
  type MemoryScope,
  type ScopeLevel,
} from '../../../contracts/identity.js';
import type { StorageAdapter } from '../../../contracts/storage.js';
import type {
  NewPlaybook,
  NewPlaybookRevision,
  Playbook,
  PlaybookRevision,
  SearchOptions,
  SearchResult,
} from '../../../contracts/types.js';
import { nowSeconds } from '../../../core/validation.js';
import { scoreTexts } from '../bm25.js';
import { boundedLimit, dateOf } from '../input.js';
import { normalizeBm25Rank } from '../search.js';
import { tokenizeSearch } from '../words.js';
import { find, select } from '../domain/port.js';
import type { Operation, Table, Test, Where } from '../domain/port.js';
import { add, change, existing, isEmpty, SCOPE_COLUMNS } from '../domain/rows.js';

export const PLAYBOOKS: Table<Playbook> = {
  name: 'playbooks',
  order: 'created_at',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    visibility_class: 'text',
    title: 'text',
    description: 'text',
    instructions: 'text',
    references: 'list',
    templates: 'list',
    scripts: 'list',
    assets: 'list',
    tags: 'list',
    rationale: 'text',
    status: 'text',
    source_session_id: 'text',
    source_working_memory_id: 'number',
    revision_count: 'number',
    last_used_at: 'number',
    use_count: 'number',
    created_at: 'number',
    updated_at: 'number',
    schema_version: 'number',
  },
  names: { references: 'references_json' },
};

const REVISIONS: Table<PlaybookRevision> = {
  name: 'playbook_revisions',
  order: 'created_at',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    playbook_id: 'number',
    instructions: 'text',
    revision_reason: 'text',
    source_session_id: 'text',
    created_at: 'number',
  },
};

const isInUse: Test[] = [
  ['status', '<>', 'archived'],
  ['status', '<>', 'deprecated'],
];

/**
 * The playbooks that have every word of the question, best first, and behind them those that are
 * `alike` in another way.
 */
export function rankPlaybooks(
  items: Playbook[],
  question: string,
  { limit = 20, activeOnly = true }: SearchOptions = {},
  alike: ReadonlySet<number> = new Set(),
): SearchResult<Playbook>[] {
  boundedLimit(limit);
  const asked = [...new Set(tokenizeSearch(question))];
  if (asked.length === 0) return [];
  const texts = items.map((item) => `${item.title} ${item.description} ${item.instructions}`);
  const scores = scoreTexts(question, texts);
  const hits = items
    .map((item, i) => ({ item, rank: normalizeBm25Rank(-scores[i]), text: texts[i] }))
    .filter(({ item }) => !activeOnly || !['archived', 'deprecated'].includes(item.status))
    .sort((a, b) => b.rank - a.rank || a.item.id - b.item.id);
  const hasAll = ({ text }: { text: string }): boolean => {
    const held = new Set(tokenizeSearch(text));
    return asked.every((word) => held.has(word));
  };
  const exact = hits.filter(hasAll);
  const below = (exact.at(-1)?.rank ?? 1) / 2;
  // Exact words outrank partial matches. The original memory adapter also
  // finds "deployment" for "deploy", even without stemming.
  const partial = ({ item, text }: (typeof hits)[number]): boolean =>
    alike.has(item.id) || asked.every((word) => text.toLowerCase().includes(word));
  const others = hits
    .filter((hit) => !exact.includes(hit) && partial(hit))
    .map((hit) => ({ ...hit, rank: below * (1 + hit.rank) }));
  return [...exact, ...others].slice(0, limit).map(({ item, rank }) => ({ item, rank }));
}

/** There are few playbooks, and they change, so each search reads all of the scope. */
function* searchIn(
  where: Where,
  question: string,
  options?: SearchOptions,
): Operation<SearchResult<Playbook>[]> {
  return rankPlaybooks(yield* select(PLAYBOOKS, where, { by: null }), question, options);
}

type Patch = Parameters<StorageAdapter['updatePlaybook']>[1];

export const playbookReads = {
  getPlaybookById: (id: number) => find(PLAYBOOKS, { id }),
  getExistingPlaybookIds: (ids: number[]) => existing(PLAYBOOKS, ids),

  getActivePlaybooks: (scope: MemoryScope) =>
    select(PLAYBOOKS, { scope, tests: isInUse }, { by: 'id', newest: true }),

  getActivePlaybooksCrossScope: (scope: MemoryScope, level: ScopeLevel) =>
    select(PLAYBOOKS, { scope, level, tests: isInUse }),

  searchPlaybooks: (scope: MemoryScope, question: string, options?: SearchOptions) =>
    searchIn({ scope }, question, options),

  searchPlaybooksCrossScope: (
    scope: MemoryScope,
    level: ScopeLevel,
    question: string,
    options?: SearchOptions,
  ) => searchIn({ scope, level }, question, options),

  getPlaybookRevisions: (playbookId: number) =>
    select(REVISIONS, { tests: [['playbook_id', '=', playbookId]] }, { newest: true }),
};

export const playbookWrites = {
  *insertPlaybook(input: NewPlaybook): Operation<Playbook> {
    const at = dateOf(input.created_at);
    const playbook = yield* add(
      PLAYBOOKS,
      {
        ...normalizeScope(input),
        visibility_class: input.visibility_class ?? 'private',
        title: input.title,
        description: input.description,
        instructions: input.instructions,
        references: input.references ?? [],
        templates: input.templates ?? [],
        scripts: input.scripts ?? [],
        assets: input.assets ?? [],
        tags: input.tags ?? [],
        rationale: input.rationale ?? null,
        status: input.status ?? 'draft',
        source_session_id: input.source_session_id ?? null,
        source_working_memory_id: input.source_working_memory_id ?? null,
        revision_count: 0,
        last_used_at: null,
        use_count: 0,
        created_at: at,
        updated_at: at,
        schema_version: 1,
      },
      { type: 'playbook.created', at },
    );
    return playbook!;
  },

  *updatePlaybook(id: number, input: Patch): Operation<Playbook | null> {
    const { title, description, instructions, references, templates } = input;
    const { scripts, assets, tags, status, rationale } = input;
    const texts = { title, description, instructions, status };
    const lists = { references, templates, scripts, assets, tags };
    // Only the rationale can be taken away.
    const said = Object.entries({ ...texts, ...lists }).filter(([, value]) => value != null);
    const patch: Patch = {
      ...Object.fromEntries(said),
      ...(rationale !== undefined && { rationale }),
    };
    const playbook = yield* find(PLAYBOOKS, { id }, { lock: true });
    if (!playbook || isEmpty(patch)) return playbook;
    const at = nowSeconds();
    const event = { type: 'playbook.updated', patch, at } as const;
    return yield* change(PLAYBOOKS, playbook, { ...patch, updated_at: at }, event);
  },

  *insertPlaybookRevision(input: NewPlaybookRevision): Operation<PlaybookRevision> {
    const { playbook_id: playbookId, instructions, revision_reason } = input;
    const at = dateOf(input.created_at);
    const playbook = yield* find(PLAYBOOKS, { id: playbookId }, { lock: true });
    if (!playbook) throw new Error(`Playbook ${playbookId} not found`);
    const revision = (yield* add(
      REVISIONS,
      {
        ...normalizeScope(playbook),
        playbook_id: playbookId,
        instructions,
        revision_reason,
        source_session_id: input.source_session_id ?? null,
        created_at: at,
      },
      { type: 'playbook.revised', refs: { playbook_id: playbookId }, at },
    ))!;
    // Only the playbook itself is replayed, so it takes a second event.
    const revision_count = playbook.revision_count + 1;
    const refs = { revision_id: revision.id, revision_count };
    const patch = { revision_count, updated_at: revision.created_at };
    yield* change(PLAYBOOKS, playbook, patch, { type: 'playbook.updated', refs, at });
    return revision;
  },

  *recordPlaybookUse(id: number): Operation<void> {
    const playbook = yield* find(PLAYBOOKS, { id }, { lock: true });
    if (!playbook) return;
    const at = nowSeconds();
    const use_count = playbook.use_count + 1;
    const patch = { use_count, last_used_at: at };
    yield* change(PLAYBOOKS, playbook, patch, {
      type: 'playbook.used',
      refs: { use_count },
      at,
    });
  },
};
