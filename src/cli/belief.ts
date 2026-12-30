import { OPERATOR } from '../contracts/belief.js';
import type { MemoryContext } from '../core/context.js';
import { BELIEF_OPERATIONS } from '../server/operations/beliefs.js';
import { fieldsOf, readParams } from '../server/operations/types.js';
import type { Call } from '../server/operations/types.js';
import { resolveDiffEventCaps } from '../server/serialization.js';
import { createInspectionManager, type InspectCliOptions } from './inspect.js';

const COMMANDS = {
  why: 'beliefWhy',
  when: 'beliefWhen',
  correct: 'beliefCorrect',
  proposals: 'beliefProposals',
  branch: 'beliefBranch',
  bisect: 'beliefBisect',
};

export const BELIEF_COMMANDS = Object.keys(COMMANDS);

/** `12` is fact 12; other kinds are named, as in `turn:4`. */
function refNamed(name = ''): { kind: string; id: number } {
  const [id, kind = 'fact'] = name.split(':').reverse();
  return { kind, id: Number(id) };
}

const isRef = (value: object): value is { kind: string; id: number } =>
  'kind' in value && 'id' in value;

/** Indented lines, leaving out what is empty. */
function readable(value: unknown, indent = ''): string[] {
  return Object.entries(value as object).flatMap(([key, held]) => {
    const isEmpty = typeof held === 'object' && held !== null && Object.keys(held).length === 0;
    if (held === null || held === undefined || isEmpty) return [];
    const name = Array.isArray(value) ? '-' : `${key}:`;
    if (typeof held !== 'object') {
      const isTime = (key === 'time' || key === 'saidAt') && typeof held === 'number';
      return [`${indent}${name} ${isTime ? new Date(held * 1000).toISOString() : held}`];
    }
    if (isRef(held)) return [`${indent}${name} ${held.kind} ${held.id}`];
    return [`${indent}${name}`, ...readable(held, `${indent}  `)];
  });
}

/** Of the contexts of a branch, the facts are what a reader wants to compare. */
function brief(result: unknown): unknown {
  const { before, after, ...rest } = result as Record<'before' | 'after', MemoryContext>;
  if (typeof before !== 'object') return result;
  const facts = ({ relevantKnowledge }: MemoryContext) => relevantKnowledge.map(({ fact }) => fact);
  return { ...rest, factsBefore: facts(before), factsAfter: facts(after) };
}

/** Runs a row of the operation table for the person at the command line, who is the operator. */
export async function runBeliefCommand(
  command: string,
  target: string | undefined,
  flags: Record<string, unknown>,
  options: InspectCliOptions & { json?: boolean },
): Promise<string> {
  const name = COMMANDS[command as keyof typeof COMMANDS];
  const op = BELIEF_OPERATIONS.find((row) => row.name === name)!;
  const ref = refNamed(target);
  const change = { ref, ...flags, kind: flags.kind ?? 'wrong' };
  const given: Record<string, unknown> =
    command === 'correct'
      ? change
      : command === 'branch'
        ? { at: flags.at, question: flags.question, changes: [change] }
        : { ...ref, ...flags };
  const params = readParams(
    fieldsOf(op, 'mcp'),
    (field) => given[field.name],
    resolveDiffEventCaps(),
  );
  const memory = await createInspectionManager(options);
  try {
    // A belief row needs no more of a call than this, and the operator needs no admin rights.
    const call = { speaker: OPERATOR, reach: 'tenant', requireAdmin: () => undefined };
    const result = await op.run!(memory, params, call as unknown as Call);
    return options.json ? JSON.stringify(result, null, 2) : readable(brief(result)).join('\n');
  } finally {
    await memory.close();
  }
}
