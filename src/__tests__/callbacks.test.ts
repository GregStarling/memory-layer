import { readFileSync } from 'node:fs';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { BeliefHead, BeliefRead, BeliefReceipt } from '../contracts/belief.js';
import type { CallbackReader } from '../contracts/callbacks.js';
import { normalizeScope } from '../contracts/identity.js';
import type { MemoryScope } from '../contracts/identity.js';
import { createMemory, formatContextForPrompt } from '../index.js';
import type { MemoryManagerConfig } from '../core/manager-config.js';
import { closeStores, memoryOn, SCOPE, STORES, withStore } from './belief-past.js';
import { backTo510 } from './helpers/postgres-5.1.0.js';
import { openPostgres, POSTGRES_ENABLED } from './property/backends.js';
import { FAULTS, genKept, latestWord, namesWhatChanged, showKept, shrinkKept, TELLING } from './property/kept.js';
import { check } from './property/kit.js';

const RUNS: Record<string, number> = { memory: 300, sqlite: 60, postgres: 15 };
const WHO = 'What is the owner of Birch?';
const START = Date.UTC(2026, 0, 5, 9);

const keptBy = async (adapter: AsyncStorageAdapter, scope: MemoryScope = SCOPE) =>
  (await adapter.readBeliefs!({ op: 'kept', scope: normalizeScope(scope) }, scope)) as BeliefReceipt[];

afterAll(closeStores);

describe.each(STORES)('kept answers on $name', { timeout: 36_000_000 }, ({ name, enabled, open }) => {
  const lives = (fault = (adapter: AsyncStorageAdapter) => adapter) => ({
    name: `kept answers on ${name}`,
    runs: RUNS[name],
    examples: TELLING,
    generate: genKept,
    shrink: shrinkKept,
    show: showKept,
    test: (life: ReturnType<typeof genKept>) => withStore({ name, enabled, open, runs: 0 }, ({ adapter }) => namesWhatChanged(fault(adapter), life)),
  });
  it.skipIf(!enabled)('an answer is named if and only if it changed', () => check(lives()));
  it.skipIf(!enabled).each(Object.keys(FAULTS))('and the law finds that %s', async (fault) => {
    await expect(check(lives(FAULTS[fault]))).rejects.toThrow('the answers that are named');
  });
});

describe.each(STORES)('memory calls back on $name', { timeout: 120_000 }, (driver) => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: START }));
  afterEach(() => void vi.useRealTimers());

  /** A minute passes before each thing that is done. */
  const on = (adapter: AsyncStorageAdapter, given: Partial<MemoryManagerConfig> = {}) => {
    const memory = memoryOn(adapter, { experimentalAutoRecheck: true, answerFrom: latestWord, ...given });
    const later = () => vi.setSystemTime(Date.now() + 60_000);
    return {
      memory,
      say: async (text: string) => {
        later();
        return (await memory.processExchange(text, 'Noted.')).userTurn;
      },
      keep: async (label: string, question = WHO) => {
        later();
        return memory.getContext(question, { keep: label });
      },
      pending: async () => {
        later();
        return memory.callbacks.pending();
      },
    };
  };
  const test = (title: string, body: (adapter: AsyncStorageAdapter) => Promise<void>) =>
    it.skipIf(!driver.enabled)(title, () => withStore(driver, ({ adapter }) => body(adapter)));

  test('says what an answer was, what it is now and why, until it is closed', async (adapter) => {
    const { memory, say, keep, pending } = on(adapter);
    await say('The owner of Birch is Ann.');
    expect((await keep('handover')).lookAgain).toBeUndefined();
    expect(await pending()).toEqual([]);
    const { id } = await say('The owner of Birch is Bob.');
    const told = { label: 'handover', question: WHO, said: 'Ann', now: 'Bob', because: { kind: 'superseded', ref: { kind: 'turn', id } } };
    expect(await memory.callbacks.recheck('handover')).toEqual(told);
    expect(await pending()).toEqual([told]);
    expect(await pending()).toEqual([told]);

    const context = await memory.getContext('Is lunch at noon?');
    expect(context.lookAgain).toEqual([told]);
    expect(formatContextForPrompt(context)).toContain(`- "${WHO}" was answered: Ann. Now it is: Bob.`);

    await memory.callbacks.close('handover');
    expect(await pending()).toEqual([]);
    expect((await memory.getContext('Is lunch at noon?')).lookAgain).toBeUndefined();
    await expect(memory.callbacks.recheck('handover')).rejects.toThrow('no answer is kept as "handover"');
  });

  test('inherited inspection options never store or keep an answer', async (adapter) => {
    const answerFrom = vi.fn(latestWord);
    const memory = memoryOn(adapter, { answerFrom });
    for (const enumerable of [true, false]) {
      for (const inherited of [true, false]) {
        const flag = Object.defineProperty({}, 'inspectOnly', { get: () => true, enumerable });
        const options = inherited ? Object.create(flag) : flag;
        expect((await memory.getContext(WHO, options)).receipt).toBeUndefined();
        Object.assign(options, { keep: 'inspection' });
        await expect(memory.getContext(WHO, options)).rejects.toThrow('inspectOnly');
      }
    }
    expect(answerFrom).not.toHaveBeenCalled();
    expect(await keptBy(adapter)).toEqual([]);
  });

  test('ordinary reads never recheck a saved answer by default', async (adapter) => {
    const answerFrom = vi.fn(latestWord);
    const memory = memoryOn(adapter, { answerFrom });
    await memory.processExchange('The owner of Birch is Ann.', 'Noted.');
    vi.advanceTimersByTime(60_000);
    await memory.getContext(WHO, { keep: 'handover' });
    answerFrom.mockClear();
    vi.advanceTimersByTime(60_000);
    await memory.processExchange('The owner of Birch is Bob.', 'Noted.');
    for (const query of [WHO, 'Is lunch at noon?', undefined]) {
      expect((await memory.getContext(query)).lookAgain).toBeUndefined();
    }
    expect(answerFrom).not.toHaveBeenCalled();
    expect(await memory.callbacks.recheck('handover')).toMatchObject({ said: 'Ann', now: 'Bob' });
    expect(answerFrom).toHaveBeenCalledTimes(1);
  });

  test('keeps one answer under a label, the last one', async (adapter) => {
    const { say, keep, pending } = on(adapter);
    await say('The owner of Birch is Ann.');
    await keep('handover');
    await say('The owner of Birch is Bob.');
    await keep('handover');
    expect(await pending()).toEqual([]);
    expect((await keptBy(adapter)).map(({ context }) => context.said)).toEqual(['Bob']);
  });

  test('tells after a crash what was written before it, and what a reader that failed did not get to', async (adapter) => {
    const { say, keep } = on(adapter);
    await say('The owner of Birch is Ann.');
    await keep('handover');
    await say('The owner of Birch is Bob.');
    // The process ends here, before anybody looked. The next one has a model that is down at first.
    let isDown = true;
    const answerFrom: MemoryManagerConfig['answerFrom'] = (context, question) => {
      if (isDown) throw new Error('the model is down');
      return latestWord(context, question);
    };
    const next = on(adapter, { answerFrom });
    await expect(next.pending()).rejects.toThrow('the model is down');
    expect((await next.memory.getContext('Is lunch at noon?')).lookAgain).toBeUndefined();
    isDown = false;
    expect(await next.pending()).toMatchObject([{ said: 'Ann', now: 'Bob' }]);
    expect(await on(adapter).pending()).toMatchObject([{ said: 'Ann', now: 'Bob' }]);
  });

  test('tells of what shares no word with the question, and of what is neither a fact nor a statement', async (adapter) => {
    const lines = (text: string) => [...text.matchAll(/(Fri|Mon)day/g)].map(([day]) => day).at(-1) ?? null;
    const { memory, pending } = on(adapter, { answerFrom: (context) => lines(formatContextForPrompt(context)) });
    await memory.learnFact('We deploy on Friday', 'reference');
    vi.setSystemTime(Date.now() + 60_000);
    await memory.getContext('When do we deploy?', { keep: 'plan' });
    vi.setSystemTime(Date.now() + 60_000);
    const { id } = await memory.learnFact('The release goes out Monday', 'reference');
    const told = { said: 'Friday', now: 'Monday', because: { kind: 'superseded', ref: { kind: 'fact', id } } };
    expect(await pending()).toMatchObject([told]);
    expect((await memory.getContext('Is lunch at noon?')).lookAgain).toMatchObject([told]);

    const open = on(adapter, { answerFrom: ({ activeObjectives: all }) => all.map(({ title }) => title).join() || null });
    const item = await open.memory.trackWorkItem('Ship it', 'objective', 'open');
    await open.memory.getContext('What is left to do?', { keep: 'plan' });
    expect(await open.pending()).toEqual([]);
    await open.memory.updateWorkItem(item.id, { status: 'done' });
    const done = { label: 'plan', question: 'What is left to do?', said: 'Ship it', now: null, because: null };
    expect(await open.memory.callbacks.recheck('plan')).toEqual(done);
    expect(await open.pending()).toEqual([done]);
  });

  test('tells of what was written while the answer that is kept was read', async (adapter) => {
    let meanwhile: (() => Promise<unknown>) | undefined;
    const answerFrom: MemoryManagerConfig['answerFrom'] = async (context, question) => {
      const answer = latestWord(context, question);
      await meanwhile?.();
      return answer;
    };
    const { say, keep, pending } = on(adapter, { answerFrom });
    await say('The owner of Birch is Ann.');
    meanwhile = () => say('The owner of Birch is Bob.');
    await keep('handover');
    meanwhile = undefined;
    expect(await pending()).toMatchObject([{ said: 'Ann', now: 'Bob' }]);
  });

  test('does not take the end of a conversation for a change of what was answered in it', async (adapter) => {
    const music = (text: string) => /baroque|jazz/.exec(text)?.[0] ?? null;
    const answerFrom: MemoryManagerConfig['answerFrom'] = (context) => music(formatContextForPrompt(context));
    const { memory, say, pending } = on(adapter, { answerFrom });
    const question = 'What should play when I need to concentrate?';
    await say('Put on some baroque.');
    // Only the conversation itself has it. No word of the question leads there.
    expect(music(formatContextForPrompt(await memory.getContext(question, { keep: 'music' })))).toBe('baroque');
    expect(await memory.callbacks.recheck('music')).toBeNull();
    for (let i = 0; i < 3; i += 1) {
      await memory.learnFact(`Desk ${i} is free`, 'reference');
      expect(await pending()).toEqual([]);
    }
    await memory.learnFact('To concentrate I need jazz', 'preference');
    expect(await pending()).toMatchObject([{ said: 'baroque', now: 'jazz' }]);
  });

  test('is not held up by an answer that cannot be asked again', async (adapter) => {
    const warn = vi.fn();
    const answerFrom: MemoryManagerConfig['answerFrom'] = (context, question) => {
      const answer = latestWord(context, question);
      if (question !== WHO && answer === 'Bob') throw new Error('refused');
      return answer;
    };
    const { memory, say, keep, pending } = on(adapter, { answerFrom, logger: { debug() {}, info() {}, warn, error() {} } });
    await say('The owner of Birch is Ann. The owner of Alder is Ann.');
    for (const label of ['a', 'b', 'c', 'd']) await keep(label, 'What is the owner of Alder?');
    await keep('birch');
    await say('The owner of Birch is Bob. The owner of Alder is Bob.');
    // Three are looked at beside a context, and those that failed do not stand in line before the others.
    await memory.getContext('Is lunch at noon?');
    expect((await memory.getContext('Is lunch at noon?')).lookAgain).toMatchObject([{ label: 'birch', now: 'Bob' }]);
    expect(await pending()).toMatchObject([{ label: 'birch', now: 'Bob' }]);
    expect(warn).toHaveBeenCalledWith('memory.callbacks.failed', { label: 'a', error: 'Error: refused' });
    await memory.callbacks.close('birch');
    await expect(pending()).rejects.toThrow(/cannot ask again for (?:"[abcd]"(?:, )?){4}\. Error: refused/);
    await say('The owner of Alder is Cleo.');
    expect((await pending()).map(({ label, now }) => `${label} ${now}`)).toEqual(['a Cleo', 'b Cleo', 'c Cleo', 'd Cleo']);
  });

  test('takes the same answer in other words for the same', async (adapter) => {
    const forms = ['Ann', 'It is Ann.', 'Ann is the owner', 'Ann owns it'];
    const { memory, say, keep, pending } = on(adapter, { answerFrom: (context, question) => latestWord(context, question) && forms.push(forms.shift()!) && forms.at(-1)! });
    await say('The owner of Birch is Ann.');
    await keep('handover');
    for (const news of ['The colour of Birch is green.', 'The room of Birch is Oslo.', 'The owner of Birch is Ann.']) {
      await say(news);
      expect(await pending()).toEqual([]);
    }
    expect(await memory.callbacks.recheck('handover')).toBeNull();
    forms.splice(0, 4, 'Not Ann');
    expect(await memory.callbacks.recheck('handover')).toMatchObject({ now: 'Not Ann' });
    // With a word that something else brought in it says more, and with one less it says less.
    forms.splice(0, 1, 'Ann since May');
    await say('Birch has a new roof since May.');
    expect(await memory.callbacks.recheck('handover')).toMatchObject({ now: 'Ann since May' });
    await keep('handover');
    forms.splice(0, 1, 'Ann');
    expect(await memory.callbacks.recheck('handover')).toMatchObject({ said: 'Ann since May', now: 'Ann' });
  });

  test('asks the reader again only when what it would read is something else', async (adapter) => {
    let asked = 0;
    const { memory, say, keep, pending } = on(adapter, { answerFrom: (context, question) => ((asked += 1), latestWord(context, question)) });
    await say('The owner of Birch is Ann.');
    await keep('handover');
    const asksFor = async (news: string) => {
      // A fact that was formed of it, which the prompt counts and does not name if it is off the question.
      const { id } = await say(news);
      await adapter.insertKnowledgeMemory({
        ...{ ...SCOPE, fact: news, source_turn_ids: [id], knowledge_state: 'trusted' },
        ...{ fact_type: 'reference', source: 'user_stated', confidence: 'high' },
      });
      asked = 0;
      const { length } = await pending();
      await on(adapter).pending();
      await pending();
      return [asked, length];
    };
    expect(await asksFor('The train was late today.')).toEqual([0, 0]);
    expect(await asksFor('The owner of Alder is Cleo.')).toEqual([1, 0]);
    expect(await asksFor('The colour of Birch is green.')).toEqual([1, 0]);
    expect(await asksFor('The owner of Birch is Bob.')).toEqual([1, 1]);
    expect(await asksFor('The train was late again.')).toEqual([0, 1]);
    asked = 0;
    await memory.getContext('Is lunch at noon?');
    expect(asked).toBe(0);
  });

  test('keeps what an answer rests on in view, however much else is said', async (adapter) => {
    const { memory, say, keep, pending } = on(adapter, { policies: { context: { tokenBudget: 500 } } });
    await say('The owner of Birch is Ann.');
    await keep('handover');
    for (let i = 0; i < 80; i += 1) await say(`Desk ${i} was given to the owner of Birch for a week, as every week.`);
    expect(latestWord(await memory.getContext(WHO, { inspectOnly: true }), WHO)).toBeNull();
    expect(await pending()).toEqual([]);
  });

  test('says nothing of a correction that is taken back before anybody looked', async (adapter) => {
    const { memory, say, keep, pending } = on(adapter);
    const said = await say('The owner of Birch is Ann.');
    await keep('handover');
    const { rulingId } = await memory.belief.forget({ kind: 'turn', id: said.id }, { reason: 'misheard' });
    await memory.belief.restore(rulingId, { reason: 'heard right' });
    expect(await pending()).toEqual([]);
    await memory.belief.forget({ kind: 'turn', id: said.id }, { reason: 'misheard after all' });
    expect(await pending()).toMatchObject([{ said: 'Ann', now: null, because: { kind: 'corrected' } }]);
  });

  test('finds what begins and what ends though nobody writes', async (adapter) => {
    const { keep, pending } = on(adapter);
    const day = 86_400;
    const from = START / 1000;
    const lasting = (value: string, valid_from: number, valid_until: number) =>
      adapter.insertKnowledgeMemory({
        ...{ ...SCOPE, fact: `The owner of Birch is ${value}`, valid_from, valid_until },
        ...{ fact_type: 'reference', source: 'manual', confidence: 'high' },
      });
    await lasting('Ann', from, from + 5 * day);
    await lasting('Bob', from + 2 * day, from + 4 * day);
    await keep('handover');
    expect(await pending()).toEqual([]);
    const at = async (days: number) => {
      vi.setSystemTime(START + days * day * 1000);
      return (await on(adapter).pending()).map(({ now, because }) => [now, because.kind]);
    };
    expect(await at(3)).toEqual([['Bob', 'superseded']]);
    expect(await at(4.5)).toEqual([]);
    expect(await at(6)).toEqual([[null, 'expired']]);
  });

  test('keeps nothing without a question, a label or a way to read the answer', async (adapter) => {
    const { memory } = on(adapter);
    await expect(memory.getContext(undefined, { keep: 'x' })).rejects.toThrow('needs a question');
    await expect(memory.getContext(WHO, { keep: 'x', inspectOnly: true })).rejects.toThrow('needs a question');
    await expect(memory.getContext(WHO, { keep: ' ' })).rejects.toThrow('keep');
    await expect(memoryOn(adapter).getContext(WHO, { keep: 'x' })).rejects.toThrow('answerFrom');
    expect(await keptBy(adapter)).toEqual([]);
  });

  test('tells only whoever asked, as they asked', async (adapter) => {
    const { memory, say } = on(adapter);
    const ann = { viewer: { actor_kind: 'human', actor_id: 'ann', system_id: null, display_name: null, metadata: null } } as const;
    await say('The owner of Birch is Ann.');
    await memory.getContext(WHO, { ...ann, keep: 'handover' });
    await say('The owner of Birch is Bob.');
    expect(await memory.callbacks.pending()).toEqual([]);
    expect(await memory.callbacks.pending({ view: 'local_only', ...ann })).toEqual([]);
    expect((await memory.getContext(WHO)).lookAgain).toBeUndefined();
    await memory.callbacks.close('handover');
    expect(await memory.callbacks.pending(ann)).toHaveLength(1);
    expect((await memory.getContext(WHO, ann)).lookAgain).toHaveLength(1);
  });

  const ANN = { ...SCOPE, scope_id: 'ann' };
  const EVE = { ...SCOPE, scope_id: 'eve' };
  /**
   * Eve keeps an answer that she guessed. Ann, whose words she may not read, holds the truth and
   * changes it in every way. Returns all that Eve could tell from it, the guess left out.
   */
  async function guess(adapter: AsyncStorageAdapter, value: string, reader: CallbackReader): Promise<string> {
    vi.setSystemTime(START);
    const ann = on(adapter, { scope: ANN });
    const eve = on(adapter, { scope: EVE }).memory;
    const truth = await ann.memory.learnFact('The owner of Birch is Bob', 'reference');
    await eve.learnFact(`The owner of Birch is ${value}`, 'reference');
    await eve.getContext(WHO, { ...reader, keep: 'guess' });
    const seen = async () => {
      vi.setSystemTime(Date.now() + 60_000);
      const told = [await eve.callbacks.pending(reader), await eve.callbacks.recheck('guess', reader)];
      return JSON.stringify([...told, await keptBy(adapter, EVE)]);
    };
    const before = await seen();
    expect(before).toMatch(/^\[\[\],null,/);
    const { rulingId } = await ann.memory.belief.forget({ kind: 'fact', id: truth.id }, { reason: 'wrong' });
    expect(await seen()).toBe(before);
    await ann.memory.belief.restore(rulingId, { reason: 'right' });
    expect(await seen()).toBe(before);
    await ann.say('The owner of Birch is Cleo.');
    await ann.memory.learnFact('The owner of Birch is Cleo', 'reference');
    expect(await seen()).toBe(before);
    return before.replaceAll(value, 'N').replace(/"(seen_)?digest":"\w+"/g, '');
  }
  test('shows nobody that something changed which they may not see, whether they guessed it or not', async () => {
    for (const view of [undefined, 'workspace_shared', 'operator_supervisor'] as const) {
      const [right, wrong] = [
        await withStore(driver, (store) => guess(store.adapter, 'Bob', { view })),
        await withStore(driver, (store) => guess(store.adapter, 'Ann', { view })),
      ];
      expect(right).toBe(wrong);
    }
  });
  test('says that something was corrected if it was, and only by whom it concerns', async (adapter) => {
    const ann = on(adapter, { scope: ANN }).memory;
    const eve = on(adapter, { scope: EVE }).memory;
    const reader = { view: 'workspace_shared' } as const;
    const share = async (value: string) => {
      vi.setSystemTime(Date.now() + 60_000);
      return adapter.insertKnowledgeMemory({
        ...{ ...ANN, fact: `The owner of Birch is ${value}`, visibility_class: 'workspace' },
        ...{ fact_type: 'reference', source: 'manual', confidence: 'high' },
      });
    };
    const kindAfter = async (act: () => Promise<unknown>) => {
      await eve.getContext(WHO, { ...reader, keep: 'guess' });
      vi.setSystemTime(Date.now() + 60_000);
      await act();
      return (await eve.callbacks.pending(reader)).map(({ now, because }) => [now, because?.kind]);
    };
    const { id } = await share('Bob');
    expect(await kindAfter(() => ann.belief.forget({ kind: 'fact', id }, { reason: 'wrong' }))).toEqual([[null, 'corrected']]);
  });
  test('gives nobody the ruling of somebody else as the reason', async (adapter) => {
    const ann = on(adapter, { scope: ANN }).memory;
    const eve = on(adapter, { scope: EVE, contextPolicy: { tokenBudget: 200 } });
    const { id } = await ann.learnFact('The colour of Alder is red', 'reference');
    await eve.say('The owner of Birch is Bob.');
    await eve.keep('handover');
    vi.setSystemTime(Date.now() + 60_000);
    await ann.belief.forget({ kind: 'fact', id }, { reason: 'wrong' });
    // So long that there is no room left for what was said.
    const shelves = Array.from({ length: 60 }, (_, i) => `shelf ${i}`).join(', ');
    await eve.memory.learnFact(`Never touch ${shelves}`, 'constraint');
    expect(await eve.pending()).toMatchObject([{ said: 'Bob', now: null, because: null }]);
  });
  test('tells of what is shared, at the level that was asked at', async (adapter) => {
    const eve = on(adapter, { scope: EVE }).memory;
    const reader = { view: 'workspace_shared' } as const;
    await eve.getContext(WHO, { ...reader, keep: 'guess' });
    vi.setSystemTime(Date.now() + 60_000);
    await adapter.insertKnowledgeMemory({
      ...{ ...ANN, fact: 'The owner of Birch is Bob', visibility_class: 'workspace' },
      ...{ fact_type: 'reference', source: 'manual', confidence: 'high' },
    });
    expect(await eve.callbacks.pending(reader)).toMatchObject([{ said: null, now: 'Bob' }]);
  });
  test('and that is seen when how far was looked is written down', async (adapter) => {
    const readBeliefs = async (request: BeliefRead, scope: MemoryScope) => {
      const reply = await adapter.readBeliefs!(request, scope);
      if (request.op !== 'kept') return reply;
      const { last_event_id: seen } = (await adapter.readBeliefs!({ op: 'head' }, scope)) as BeliefHead;
      return (reply as BeliefReceipt[]).map((row) => ({ ...row, seen_digest: seen }));
    };
    const leaking = { ...adapter, readBeliefs } as AsyncStorageAdapter;
    await expect(guess(leaking, 'Bob', {})).rejects.toThrow(/receipt_id.* to be /);
  });

  test('a write asks the store for no more when answers are kept', async (adapter) => {
    const calls: string[] = [];
    const counting = new Proxy(adapter, {
      get: (target, key) => {
        const own = Reflect.get(target, key);
        if (typeof own !== 'function') return own;
        return (...args: unknown[]) => {
          calls.push(String(key));
          return Reflect.apply(own, target, args);
        };
      },
    });
    const { memory, say, keep } = on(counting);
    const askAndWrite = async (value: string, ask: (label: string) => Promise<unknown>) => {
      for (let i = 0; i < 20; i += 1) await ask(`${i}`);
      calls.length = 0;
      await say(`The owner of Birch is ${value}.`);
      await memory.learnFact(`The room of Birch is ${value}`, 'reference');
      return [...calls];
    };
    await askAndWrite('Ann', () => memory.getContext(WHO));
    const free = await askAndWrite('Bob', () => memory.getContext(WHO));
    expect(await askAndWrite('Cleo', keep)).toEqual(free);
  });
});

it('asks a bounded number of kept answers again at once, and goes on with the next call', async () => {
  let asked = 0;
  const { adapter } = await STORES[0].open();
  const memory = memoryOn(adapter, { experimentalAutoRecheck: true, answerFrom: (context, question) => ((asked += 1), latestWord(context, question)) });
  await memory.processExchange('The owner of Birch is Ann.', 'Noted.');
  for (let i = 0; i < 120; i += 1) await memory.getContext(WHO, { keep: `${i}` });
  await memory.processExchange('The owner of Birch is Bob.', 'Noted.');
  const count = async (look: () => Promise<unknown[] | undefined>) => {
    asked = 0;
    return [(await look())?.length, asked];
  };
  expect(await count(async () => (await memory.getContext('Is lunch at noon?')).lookAgain)).toEqual([3, 3]);
  expect(await count(() => memory.callbacks.pending())).toEqual([103, 100]);
  expect(await count(() => memory.callbacks.pending())).toEqual([120, 17]);
  expect(await count(() => memory.callbacks.pending())).toEqual([120, 0]);
});

it.skipIf(!POSTGRES_ENABLED)('a Postgres database that is not upgraded refuses to keep an answer, and does the rest', { timeout: 120_000 }, async () => {
  const store = await openPostgres();
  try {
    const adapter = (await store.open()) as AsyncStorageAdapter;
    await backTo510(store.pool);
    const memory = memoryOn(adapter, { experimentalAutoRecheck: true, answerFrom: latestWord, logger: undefined });
    await memory.processExchange('The owner of Birch is Ann.', 'Noted.');
    await expect(memory.getContext(WHO, { keep: 'handover' })).rejects.toMatchObject({ name: 'SchemaUpgradeRequiredError' });
    const context = await memory.getContext(WHO);
    expect([latestWord(context, WHO), context.lookAgain]).toEqual(['Ann', undefined]);
    expect(await memory.callbacks.pending()).toEqual([]);
    await memory.callbacks.close('handover');
  } finally {
    await store.close();
  }
});

it('does what the README shows', async () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const [, code] = /### When an Answer Changes[^]*?```typescript\n([^]*?)```/.exec(readme)!;
  expect(code.trim().split('\n').length).toBeLessThanOrEqual(12);
  const askYourModel = (prompt: string, _question: string) => prompt.match(/(?:Mon|Tues|Wednes|Thurs|Fri)day/g)?.at(-1) ?? null;
  const body = code.replace(/^import .*$/gm, '').concat('\nreturn { memory, changed };');
  const Run = Object.getPrototypeOf(async () => undefined).constructor;
  const { memory, changed } = await new Run('createMemory', 'formatContextForPrompt', 'askYourModel', body)(createMemory, formatContextForPrompt, askYourModel);
  expect(changed).toMatchObject({ label: 'release plan', question: 'When do we deploy?', said: 'Friday', now: 'Monday' });
  expect(await memory.callbacks.pending()).toEqual([]);
});
