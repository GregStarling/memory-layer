/** What managers of one scope do at the same time, and what they leave. */
import { vi } from 'vitest';

import { createMemoryManager, extractKnowledge } from '../../index.js';
import type { MemoryManager } from '../../index.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { Ref } from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { KnowledgeMemory, Turn } from '../../contracts/types.js';
import type { ExtractedFact, Extractor } from '../../core/extractor.js';
import { T0 } from '../property/kit.js';
import { OPEN } from './gate.js';

const SESSION = 'session';
const DAY = 86_400;

// Two answers to one question, as core/statements.ts reads them.
const MYSQL = 'Our database is MySQL';
const POSTGRES = 'Our database is PostgreSQL';
const TALK = [MYSQL, 'The build is slow', 'Lunch is at noon', 'The door is open', 'Rain is likely'];

const POLICY = {
  ...{ softTurnThreshold: 5, hardTurnThreshold: 5, softRetainTurns: 1, hardRetainTurns: 1 },
  ...{ softScoreThreshold: 1, hardScoreThreshold: 1, floorTurns: 1, floorTokens: 1 },
};

/** A manager and all that it uses, behind a gate. */
export interface Process {
  memory: MemoryManager;
  adapter: AsyncStorageAdapter;
  scope: MemoryScope;
  extractor: Extractor;
}

const claimsIn = (text: string): ExtractedFact[] =>
  [MYSQL, POSTGRES]
    .filter((claim) => text.includes(claim))
    .map((fact) => ({ fact, factType: 'reference', confidence: 'high', sourceText: fact }));

export function processOn(adapter: AsyncStorageAdapter, tenant_id: string, gate = OPEN): Process {
  const scope = { tenant_id, system_id: 's', workspace_id: 'w', scope_id: 'x' };
  const answered = async <T>(answer: T): Promise<T> => {
    await gate.pass('goes on after the model');
    return answer;
  };
  const extractor = (summary: string) => answered(claimsIn(summary));
  const memory = createMemoryManager({
    ...{ asyncAdapter: adapter, scope, sessionId: SESSION, closeAdapter: false },
    ...{ monitorPolicy: POLICY, autoExtract: true, extractor },
    summarizer: (turns) => answered({ summary: saidIn(turns), key_entities: [], topic_tags: [] }),
  });
  return { memory, adapter, scope, extractor };
}

/** What there is before anybody begins. */
export interface Known {
  summaries: number[];
  fact: Ref & { kind: 'fact' };
  /** An event before the last things were said. */
  event: string;
}

type Seed = (process: Process) => Promise<Partial<Known>>;
type SeedName = 'nothing' | 'talk' | 'known' | 'mysqlTwice' | 'both' | 'knownAndSummarized' | 'old';

const saidIn = (turns: Turn[]): string => turns.map(({ content }) => content).join('. ');
const said = ({ adapter, scope }: Process, lines: string[]): Promise<Turn[]> =>
  adapter.insertTurns(
    lines.map((content) => ({
      ...{ ...scope, session_id: SESSION, actor: 'ann', role: 'user' as const, content },
      ...{ token_estimate: 5, created_at: T0 - DAY },
    })),
  );

const lastEvent = async ({ adapter, scope }: Process): Promise<string> =>
  (await adapter.listMemoryEvents(scope, { limit: 1000 })).events.at(-1)!.event_id;

const SEEDS: Record<SeedName, Seed> = {
  nothing: async () => ({}),
  talk: async (process) => {
    await said(process, TALK);
    return {};
  },
  known: async (process) => {
    const { id } = await process.memory.learnFact(MYSQL, 'reference');
    const event = await lastEvent(process);
    return { fact: { kind: 'fact', id }, event };
  },
  /** Summaries that nobody has read for facts, one for each of these. */
  mysqlTwice: (process) => summarized(process, [MYSQL, MYSQL]),
  both: (process) => summarized(process, [MYSQL, POSTGRES]),
  knownAndSummarized: async (process) => {
    const known = await SEEDS.known(process);
    return { ...known, ...(await summarized(process, [MYSQL])) };
  },
  /** Nobody has said it again for more than a year. */
  old: async (process) => {
    vi.setSystemTime((T0 - 400 * DAY) * 1000);
    const known = await SEEDS.known(process);
    vi.setSystemTime(T0 * 1000);
    return known;
  },
};

async function summarized(process: Process, lines: string[]): Promise<Partial<Known>> {
  const summaries: number[] = [];
  const { adapter, scope } = process;
  for (const line of lines) {
    const turns = await said(process, [line, 'And so it goes']);
    const range = { turn_id_start: turns[0].id, turn_id_end: turns.at(-1)!.id };
    const { id } = await adapter.insertWorkingMemory({
      ...{ ...scope, session_id: SESSION, summary: saidIn(turns) },
      ...{ key_entities: [], topic_tags: [], ...range, turn_count: turns.length },
      compaction_trigger: 'manual',
    });
    const log = await adapter.insertCompactionLog({
      ...{ ...scope, session_id: SESSION, trigger_type: 'manual', ...range },
      ...{ turns_compacted: 2, tokens_compacted_estimate: 10, working_memory_id: id },
      ...{ active_turn_count_before: 2, active_turn_count_after: 0, duration_ms: 0 },
      model_call_made: true,
    });
    for (const turn of turns) await adapter.archiveTurn(turn.id, T0, log.id);
    summaries.push(id);
  }
  return { summaries };
}

export type Doing = (process: Process, known: Known) => Promise<unknown>;

const textsOf = (facts: KnowledgeMemory[]): string[] => facts.map(({ fact }) => fact).sort();
const extracts =
  (which: number): Doing =>
  ({ adapter, scope, extractor }, { summaries }) =>
    extractKnowledge(adapter, summaries[which], scope, extractor);

export const DOES = {
  compacts: ({ memory }) => memory.forceCompact(),
  says: ({ memory }) => memory.processTurn('user', POSTGRES, 'ann'),
  exchanges: ({ memory }) => memory.processExchange('Which database is it?', 'I will look'),
  learns: ({ memory }) => memory.learnFact(MYSQL, 'reference'),
  learnsOther: ({ memory }) => memory.learnFact(POSTGRES, 'reference'),
  extracts: extracts(0),
  extractsNext: extracts(1),
  corrects: ({ memory }, { fact }) =>
    memory.belief.correct(fact, { kind: 'wrong', to: POSTGRES, reason: 'misheard' }),
  forgets: ({ memory }, { fact }) => memory.belief.forget(fact, { reason: 'private' }),
  retires: ({ adapter }, { fact }) => adapter.retireKnowledgeMemory(fact.id, T0),
  reverifies: ({ memory }, { fact }) => memory.reverifyKnowledge(fact.id),
  maintains: ({ memory }) => memory.runMaintenance(),
  ingests: ({ memory }) => memory.ingestDocument(MYSQL, { title: 'notes' }),
  tracks: ({ memory }) => memory.trackWorkItem('Move the data', 'objective', 'blocked'),
  /** What it was told is part of how it ends. */
  asks: async ({ memory }) => {
    const { relevantKnowledge } = await memory.getContext('database');
    return { shown: textsOf(relevantKnowledge) };
  },
  looksBack: async ({ memory }, { event }) => {
    const branch = await memory.belief.branch({ at: { event } });
    const before = textsOf((await branch.getContext('database')).relevantKnowledge);
    const after = textsOf((await branch.getContext('database')).relevantKnowledge);
    return { shown: before, again: after };
  },
} satisfies Record<string, Doing>;

export interface Case {
  seed: SeedName;
  /** Two processes, each with one thing to do. */
  do: readonly [keyof typeof DOES, keyof typeof DOES];
}

export const CASES: Case[] = [
  { seed: 'talk', do: ['compacts', 'compacts'] },
  { seed: 'talk', do: ['says', 'says'] },
  { seed: 'talk', do: ['says', 'compacts'] },
  { seed: 'talk', do: ['exchanges', 'compacts'] },
  { seed: 'talk', do: ['tracks', 'says'] },
  { seed: 'talk', do: ['learnsOther', 'compacts'] },
  { seed: 'nothing', do: ['exchanges', 'exchanges'] },
  { seed: 'nothing', do: ['learns', 'learns'] },
  { seed: 'nothing', do: ['learns', 'learnsOther'] },
  { seed: 'nothing', do: ['ingests', 'ingests'] },
  { seed: 'nothing', do: ['ingests', 'learnsOther'] },
  { seed: 'mysqlTwice', do: ['extracts', 'extracts'] },
  { seed: 'mysqlTwice', do: ['extracts', 'extractsNext'] },
  { seed: 'both', do: ['extracts', 'extractsNext'] },
  { seed: 'both', do: ['extracts', 'learnsOther'] },
  { seed: 'knownAndSummarized', do: ['extracts', 'corrects'] },
  { seed: 'knownAndSummarized', do: ['extracts', 'forgets'] },
  { seed: 'knownAndSummarized', do: ['extracts', 'retires'] },
  { seed: 'knownAndSummarized', do: ['extracts', 'reverifies'] },
  { seed: 'known', do: ['corrects', 'corrects'] },
  { seed: 'known', do: ['corrects', 'forgets'] },
  { seed: 'known', do: ['corrects', 'learns'] },
  { seed: 'known', do: ['reverifies', 'corrects'] },
  { seed: 'known', do: ['reverifies', 'reverifies'] },
  { seed: 'known', do: ['asks', 'corrects'] },
  { seed: 'known', do: ['asks', 'learnsOther'] },
  { seed: 'known', do: ['looksBack', 'corrects'] },
  { seed: 'known', do: ['looksBack', 'forgets'] },
  { seed: 'old', do: ['maintains', 'maintains'] },
  { seed: 'old', do: ['maintains', 'corrects'] },
  { seed: 'old', do: ['maintains', 'retires'] },
  { seed: 'old', do: ['maintains', 'reverifies'] },
];

export async function begin(process: Process, { seed }: Case): Promise<Known> {
  const known = await SEEDS[seed](process);
  return { summaries: [], fact: { kind: 'fact', id: 0 }, event: '0', ...known };
}

/** What a caller was told, where it only reads or fails. */
export async function done(
  does: keyof typeof DOES,
  process: Process,
  known: Known,
): Promise<string> {
  try {
    const answer = await DOES[does](process, known);
    const isRead = answer !== null && typeof answer === 'object' && 'shown' in answer;
    return isRead ? JSON.stringify(answer) : 'done';
  } catch (error) {
    return (error as Error).name;
  }
}

/**
 * All that is left, as text without ids, or what must never be. Which turns are under which summary
 * may depend on who came first, so of that it only says what is wrong.
 */
export async function leftIn({ adapter, memory, scope }: Process): Promise<string> {
  const ever = { start_at: 0, end_at: T0 + DAY };
  const turns = await adapter.getTurnsByTimeRange(scope, ever);
  const summaries = await adapter.getWorkingMemoryByTimeRange(scope, ever);
  const facts = await adapter.getKnowledgeByTimeRange(scope, ever);
  const logs = await adapter.getRecentCompactionLogs(scope, 100);
  const items = await adapter.getActiveWorkItems(scope);
  const { wrong } = await memory.belief.verify();
  const sorted = (rows: unknown[]): string[] => rows.map((row) => JSON.stringify(row)).sort();

  const faults: string[] = [];
  if (wrong.length > 0) faults.push('a standing is not what its sources give');
  const isUnder = (turn: Turn, summary: number): boolean =>
    logs.some(({ id, working_memory_id: of }) => id === turn.compaction_log_id && of === summary);
  for (const { id, summary, turn_count: count } of summaries) {
    const own = turns.filter((turn) => isUnder(turn, id));
    if (own.length !== count) faults.push('a summary has other turns than it says');
    if (summary !== saidIn(own)) faults.push('a summary does not say what its turns do');
  }
  const archived = turns.filter((turn) => turn.archived_at !== null);
  if (!archived.every((turn) => summaries.some(({ id }) => isUnder(turn, id)))) {
    faults.push('a turn is archived under no summary');
  }
  const trusted = facts.filter(
    (fact) => fact.knowledge_state === 'trusted' && !fact.retired_at && !fact.superseded_at,
  );
  if (new Set(textsOf(trusted)).size > 1) faults.push('two facts that contradict are trusted');
  if (faults.length > 0) return `wrong: ${faults.join(', ')}`;

  const textOf = (id: number | null) => facts.find((fact) => fact.id === id)?.fact ?? null;
  return JSON.stringify({
    turns: sorted(turns.map(({ content }) => content)),
    unread: sorted(summaries.filter((one) => one.extracted_at == null).map((one) => one.summary)),
    facts: sorted(
      facts.map((fact) => [
        ...[fact.fact, fact.knowledge_state, fact.retired_at !== null, fact.retired_reason],
        ...[textOf(fact.superseded_by_id), fact.confirmation_count, fact.verification_status],
      ]),
    ),
    items: sorted(items.map(({ title, status }) => [title, status])),
  });
}
