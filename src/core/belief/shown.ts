import { createHash } from 'node:crypto';

import type { ContextReceipt, Ref } from '../../contracts/belief.js';
import type { ContextPolicy } from '../../contracts/policy.js';
import type { TemporalId } from '../../contracts/temporal.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import type { MemoryContext } from '../context.js';
import { refKey } from './commit.js';

export const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

interface Thing {
  ref: Ref;
  text: string;
}

/** Every fact that a context shows, some more than once. */
export const factsIn = (context: MemoryContext): KnowledgeMemory[] =>
  [
    context.relevantKnowledge,
    context.trustedCoreMemory,
    context.provisionalKnowledge,
    context.disputedKnowledge,
    context.associatedKnowledge,
  ].flat();

function thingsIn(context: MemoryContext): Thing[] {
  const as = <T extends { id: number }>(
    kind: Ref['kind'],
    rows: T[],
    textOf: (row: T) => string,
  ): Thing[] => rows.map((row) => ({ ref: { kind, id: row.id }, text: textOf(row) }));
  const { workingMemory, recentSummaries, relevantPlaybooks = [] } = context;
  return [
    ...as('turn', context.activeTurns, (turn) => turn.content),
    ...as(
      'summary',
      workingMemory ? [workingMemory, ...recentSummaries] : recentSummaries,
      (row) => row.summary,
    ),
    ...as('fact', factsIn(context), (row) => row.fact),
    ...as('work_item', context.activeObjectives, (item) => item.title),
    ...as('playbook', relevantPlaybooks, (playbook) => playbook.instructions),
    ...(context.recall?.statements ?? []).map(({ turnId: id, text }) => ({
      ref: { kind: 'turn' as const, id },
      text,
    })),
  ];
}

/** What a context shows, each thing once. */
export const shownIn = (context: MemoryContext): Ref[] => [
  ...new Map(thingsIn(context).map(({ ref }) => [refKey(ref), ref])).values(),
];

/** Whether one of the texts that a context shows has these words in it, in any case. */
export const isShown = (context: MemoryContext, words: string): boolean =>
  thingsIn(context).some(({ text }) => text.toLowerCase().includes(words.toLowerCase()));

/** The same for two contexts that show the same texts, in whatever order. */
export function digestOf(context: MemoryContext): string {
  const lines = thingsIn(context).map(({ ref, text }) => JSON.stringify([ref.kind, ref.id, text]));
  return hashOf([...new Set(lines)].sort().join('\n'));
}

/** What a context was built from. Without a question the last turns are what it is about. */
export function receiptOf(
  context: MemoryContext,
  { cut, askedAt, question = '' }: { cut: TemporalId; askedAt: number; question?: string },
  policy: ContextPolicy = {},
): ContextReceipt {
  return {
    id: null,
    cut,
    question,
    askedAt,
    policyHash: hashOf(JSON.stringify(policy)),
    shown: shownIn(context),
    digest: digestOf(context),
  };
}
