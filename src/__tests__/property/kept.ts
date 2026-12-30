/** Lives in which answers are kept, and what has to be said of them: whatever asking everything again finds. */
import { vi } from 'vitest';

import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { BeliefHead, BeliefProgram, BeliefRead, StoreReply, StoreRequest } from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { MemoryContext } from '../../core/context.js';
import { createMemoryManager, type MemoryManager } from '../../index.js';
import { dropStretches, violated, type Rng } from './kit.js';

export const HERE: MemoryScope = {
  tenant_id: 't',
  system_id: 'a',
  workspace_id: 'w',
  scope_id: 's',
};
const ELSEWHERE: MemoryScope[] = [
  { ...HERE, scope_id: 'other' },
  { ...HERE, tenant_id: 'u' },
];
const NAMES = ['Birch', 'Alder'];
const VALUES = {
  owner: ['Ann', 'Bob', 'Cleo'],
  room: ['Oslo', 'Lima', 'Cairo'],
};
type Attribute = keyof typeof VALUES;
export interface Matter {
  name: string;
  attribute: Attribute;
}
const DAY = 86_400;
const START = Date.UTC(2026, 0, 5, 9) / 1000;

export type KeptDeed =
  | { op: 'say' | 'learn' | 'elsewhere' | 'hint' | 'task'; matter: Matter; value: string }
  | { op: 'dated'; matter: Matter; value: string; from: number; days: number }
  | { op: 'forget' | 'restore' | 'done'; which: number }
  | { op: 'chat'; text: string }
  | { op: 'keep' | 'close'; matter: Matter }
  | { op: 'wait'; days: number }
  | { op: 'ask' }
  | { op: 'look' }
  | { op: 'restart' };

const questionOf = ({ name, attribute }: Matter): string => `What is the ${attribute} of ${name}?`;
const sentence = ({ name, attribute }: Matter, value: string): string => `The ${attribute} of ${name} is ${value}`;
/** The same in words of which the question has none. */
const TREES: Record<string, string> = { Birch: 'white', Alder: 'wet' };
const hintOf = ({ name, attribute }: Matter, value: string): string =>
  attribute === 'owner' ? `Ask ${value} when it comes to our ${TREES[name]} tree` : `They meet on our ${TREES[name]} tree in ${value}`;
const labelOf = ({ name, attribute }: Matter): string => `${name} ${attribute}`;

/** The latest word on the question, of facts, statements and work items. It reads the rows, so that only the store decides what is there. */
export function latestWord(context: MemoryContext, question: string): string | null {
  const [, attribute, name] = /the (\w+) of (\w+)\?/.exec(question) ?? [];
  const now = Date.now() / 1000;
  const facts = [...context.relevantKnowledge, ...context.provisionalKnowledge]
    .filter((fact) => (fact.valid_from ?? 0) <= now && (fact.valid_until ?? Infinity) > now)
    .map(({ fact, created_at: at, id }) => ({ text: fact, at, id }));
  const said = (context.recall?.statements ?? []).map(({ text, saidAt: at, turnId: id }) => ({ text, at, id }));
  const tasks = context.activeObjectives.map(({ title: text, created_at: at, id }) => ({ text, at, id }));
  const forms = [sentence, hintOf].map((form) => form({ name, attribute: attribute as Attribute }, '(\\w+)'));
  const found = [...facts, ...said, ...tasks]
    .sort((a, b) => a.at - b.at || a.id - b.id)
    .flatMap(({ text }) => [...text.matchAll(new RegExp(forms.join('|'), 'g'))].map((match) => match[1] ?? match[2]));
  return found.at(-1) ?? null;
}

export function genKept(rng: Rng): KeptDeed[] {
  const matter = (): Matter => ({
    name: rng.pick(NAMES),
    attribute: rng.pick(['owner', 'room'] as const),
  });
  const about = (op: 'say' | 'learn' | 'elsewhere' | 'hint' | 'task'): KeptDeed => {
    const on = matter();
    return { op, matter: on, value: rng.pick(VALUES[on.attribute]) };
  };
  const makers: Array<() => KeptDeed> = [
    () => about('say'),
    () => about('say'),
    () => about('learn'),
    () => about('elsewhere'),
    () => about('hint'),
    () => about('task'),
    () => ({ op: 'done', which: rng.int(3) }),
    () => ({
      ...(about('learn') as { matter: Matter; value: string }),
      op: 'dated',
      from: rng.int(3),
      days: 1 + rng.int(3),
    }),
    () => ({ op: 'forget', which: rng.int(4) }),
    () => ({ op: 'restore', which: rng.int(2) }),
    () => ({
      op: 'chat',
      text: rng.pick(['The train was late.', 'Is lunch at noon?', 'Birch is a nice name.']),
    }),
    () => ({ op: 'wait', days: 1 + rng.int(3) }),
    () => ({ op: 'keep', matter: matter() }),
    () => ({ op: 'keep', matter: matter() }),
    () => ({ op: 'close', matter: matter() }),
    () => ({ op: 'ask' }),
    () => ({ op: 'look' }),
    () => ({ op: 'restart' }),
  ];
  const deeds = Array.from({ length: 4 + rng.int(8) }, () => rng.pick(makers)());
  return [about(rng.pick(['say', 'learn'])), ...deeds, { op: 'look' }];
}

export const shrinkKept = (life: KeptDeed[]): Iterable<KeptDeed[]> => dropStretches(life);
export const showKept = (life: KeptDeed[]): string => JSON.stringify(life);

/** Alters what a store answers a request with, or what it is asked to write. */
export type Fault = (adapter: AsyncStorageAdapter) => AsyncStorageAdapter;

const rewriting =
  (change: (request: StoreRequest) => StoreRequest): Fault =>
  (adapter) => ({
    ...adapter,
    runBeliefProgram: <T>(program: BeliefProgram<T>, scope: MemoryScope) =>
      adapter.runBeliefProgram!(function* (): Generator<StoreRequest, T, StoreReply> {
        const steps = program();
        let step = steps.next();
        while (!step.done) step = steps.next(yield change(step.value));
        return step.value;
      }, scope),
  });

const BIRCH: Matter = { name: 'Birch', attribute: 'owner' };
/** A life for each of the faults, in which it shows. */
export const TELLING: KeptDeed[][] = [
  [{ op: 'say', matter: BIRCH, value: 'Ann' }, { op: 'keep', matter: BIRCH }, { op: 'say', matter: BIRCH, value: 'Bob' }, { op: 'look' }],
  [{ op: 'say', matter: BIRCH, value: 'Ann' }, { op: 'keep', matter: BIRCH }, { op: 'forget', which: 0 }, { op: 'look' }],
  [{ op: 'learn', matter: BIRCH, value: 'Ann' }, { op: 'keep', matter: BIRCH }, { op: 'hint', matter: BIRCH, value: 'Bob' }, { op: 'look' }],
  // Said again on the same day it has the same line in the prompt, and is the latest word.
  [
    { op: 'say', matter: BIRCH, value: 'Ann' },
    { op: 'learn', matter: BIRCH, value: 'Cleo' },
    { op: 'keep', matter: BIRCH },
    { op: 'say', matter: BIRCH, value: 'Ann' },
    { op: 'look' },
  ],
  [{ op: 'task', matter: BIRCH, value: 'Ann' }, { op: 'keep', matter: BIRCH }, { op: 'done', which: 0 }, { op: 'look' }, { op: 'restart' }, { op: 'look' }],
  [{ op: 'dated', matter: BIRCH, value: 'Ann', from: 0, days: 1 }, { op: 'keep', matter: BIRCH }, { op: 'wait', days: 2 }, { op: 'look' }],
  [
    ...[
      { op: 'say' as const, matter: BIRCH, value: 'Ann' },
      { op: 'keep' as const, matter: BIRCH },
      { op: 'say' as const, matter: BIRCH, value: 'Bob' },
    ],
    ...[{ op: 'close' as const, matter: BIRCH }, { op: 'look' as const }],
  ],
];

export const FAULTS: Record<string, Fault> = {
  'nothing new is noticed': (adapter) => {
    let first: BeliefHead | undefined;
    return {
      ...adapter,
      readBeliefs: (async (request: BeliefRead, scope: MemoryScope) =>
        request.op === 'head' ? (first ??= (await adapter.readBeliefs!(request, scope)) as BeliefHead) : adapter.readBeliefs!(request, scope)) as AsyncStorageAdapter['readBeliefs'],
    };
  },
  'the next process does not hear that something is different': rewriting((request) =>
    request.op === 'look' && request.now.due_at === 0 ? { ...request, now: { ...request.now, due_at: null } } : request,
  ),
  'the date on which something ends is lost': rewriting((request) => {
    if (request.op !== 'commit' || !request.batch.receipts) return request;
    const receipts = request.batch.receipts.map((row) => ({
      ...row,
      due_at: null,
    }));
    return { op: 'commit', batch: { ...request.batch, receipts } };
  }),
  'a closed answer is still open': rewriting((request) => (request.op === 'look' && 'closed_at' in request.now ? { ...request, ids: [] } : request)),
};

/**
 * After every look, the answers that are named are those that asking everything again finds
 * changed, with the words of then and of now.
 */
export async function namesWhatChanged(adapter: AsyncStorageAdapter, life: KeptDeed[]): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'], now: START * 1000 });
  const later = (seconds: number): void => void vi.setSystemTime(Date.now() + seconds * 1000);
  const open = (scope = HERE): MemoryManager =>
    createMemoryManager({
      asyncAdapter: adapter,
      scope,
      sessionId: 's1',
      autoCompact: false,
      closeAdapter: false,
      summarizer: async () => ({
        summary: 'said',
        key_entities: [],
        topic_tags: [],
      }),
      answerFrom: latestWord,
      experimentalAutoRecheck: true,
    });
  try {
    let memory = open();
    const kept = new Map<string, { question: string; said: string | null }>();
    const told: Array<{ kind: 'fact' | 'turn'; id: number }> = [];
    const rulings: number[] = [];
    const tasks: number[] = [];
    const answerNow = async (question: string) => latestWord(await memory.getContext(question, { inspectOnly: true }), question);
    for (const deed of life) {
      later(60);
      if (deed.op === 'say') {
        const { userTurn } = await memory.processExchange(`${sentence(deed.matter, deed.value)}.`, 'Noted.');
        told.push({ kind: 'turn', id: userTurn.id });
      } else if (deed.op === 'learn') {
        const { id } = await memory.learnFact(sentence(deed.matter, deed.value), 'reference');
        told.push({ kind: 'fact', id });
      } else if (deed.op === 'hint') {
        const { id } = await memory.learnFact(hintOf(deed.matter, deed.value), 'reference');
        told.push({ kind: 'fact', id });
      } else if (deed.op === 'task') {
        tasks.push((await memory.trackWorkItem(hintOf(deed.matter, deed.value), 'objective', 'open')).id);
      } else if (deed.op === 'done') {
        if (tasks.length > 0) await memory.updateWorkItem(tasks[deed.which % tasks.length], { status: 'done' });
      } else if (deed.op === 'dated') {
        const from = Math.floor(Date.now() / 1000) + deed.from * DAY;
        const dates = { valid_from: from, valid_until: from + deed.days * DAY };
        const { id } = await adapter.insertKnowledgeMemory({
          ...{ ...HERE, ...dates, fact: sentence(deed.matter, deed.value) },
          ...{ fact_type: 'reference', source: 'manual', confidence: 'high' },
        });
        told.push({ kind: 'fact', id });
      } else if (deed.op === 'elsewhere') {
        for (const scope of ELSEWHERE) await open(scope).processExchange(`${sentence(deed.matter, deed.value)}.`, 'Noted.');
      } else if (deed.op === 'forget') {
        const ref = told[deed.which % Math.max(told.length, 1)];
        if (!ref) continue;
        const { rulingId } = await memory.belief.forget(ref, {
          reason: 'misheard',
        });
        rulings.push(rulingId);
      } else if (deed.op === 'restore') {
        if (rulings.length > 0)
          await memory.belief.restore(rulings[deed.which % rulings.length], {
            reason: 'after all',
          });
      } else if (deed.op === 'chat') {
        await memory.processExchange(deed.text, 'I see.');
      } else if (deed.op === 'wait') {
        later(deed.days * DAY);
      } else if (deed.op === 'keep') {
        const question = questionOf(deed.matter);
        const said = await answerNow(question);
        await memory.getContext(question, { keep: labelOf(deed.matter) });
        kept.set(labelOf(deed.matter), { question, said });
      } else if (deed.op === 'close') {
        await memory.callbacks.close(labelOf(deed.matter));
        kept.delete(labelOf(deed.matter));
      } else if (deed.op === 'ask') {
        await memory.getContext('What is new?');
      } else if (deed.op === 'restart') {
        memory = open();
      } else {
        const due: string[] = [];
        for (const [label, { question, said }] of kept) {
          const now = await answerNow(question);
          if (now !== said) due.push(JSON.stringify([label, question, said, now]));
        }
        const named = (await memory.callbacks.pending()).map(({ label, question, said, now }) => JSON.stringify([label, question, said, now]));
        const lines = (list: string[]): string => list.sort().join(' ');
        if (lines(named) !== lines(due)) violated('the answers that are named are not those that changed', `named ${lines(named)}, changed ${lines(due)}`);
      }
    }
  } finally {
    vi.useRealTimers();
  }
}
