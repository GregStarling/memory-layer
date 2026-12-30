/** What an answer was built from is kept with it, and shows later what the agent was shown then. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { ContextReceipt } from '../contracts/belief.js';
import { ConflictError, ValidationError } from '../contracts/errors.js';
import { normalizeScope } from '../contracts/identity.js';
import { getNativeSyncAdapter } from '../contracts/native-sync.js';
import { receiptsBetween } from '../core/belief/receipts.js';
import {
  createInMemoryAdapter,
  createInMemoryAdapterWithEmbeddings,
  createMemory,
  createMemoryManager,
  createSQLiteAdapter,
  createSQLiteAdapterWithEmbeddings,
  formatContextForPrompt,
  wrapSyncAdapter,
  type MemoryManager,
} from '../index.js';
import { closeStores, STORES } from './belief-past.js';
import { check, dropStretches, violated, type Property, type Rng } from './property/kit.js';

const HERE = normalizeScope({ tenant_id: 't', system_id: 'a', workspace_id: 'w', scope_id: 's' });
const NEIGHBOUR = { ...HERE, system_id: 'b' };
const summarizer = async () => ({ summary: 'said', key_entities: [], topic_tags: [] });

const manage = (asyncAdapter: AsyncStorageAdapter, more: Partial<Parameters<typeof createMemoryManager>[0]> = {}): MemoryManager =>
  createMemoryManager({ asyncAdapter, scope: HERE, sessionId: 's1', summarizer, autoCompact: false, closeAdapter: false, ...more });

const storedIn = async (adapter: AsyncStorageAdapter, scope = HERE): Promise<ContextReceipt[]> =>
  receiptsBetween(adapter, scope, '0', (await adapter.getTemporalWatermark('temporal', scope))!.last_event_id);

const refTo = (id: number) => ({ kind: 'fact', id }) as const;

describe.each(STORES)('receipts on $name', { timeout: 60_000 }, ({ enabled, open }) => {
  const maybe = it.skipIf(!enabled);
  let adapter: AsyncStorageAdapter;
  let memory: MemoryManager;
  let close: () => Promise<void> | void = () => undefined;
  beforeEach(async () => {
    if (!enabled) return;
    const store = await open();
    ({ adapter } = store);
    close = () => store.close();
    memory = manage(adapter);
  }, 60_000);
  afterEach(() => close());
  afterAll(closeStores);

  maybe('a receipt is stored with the next assistant turn, and only then', async () => {
    const fact = await memory.learnFact('The database is MySQL', 'reference');
    const { receipt } = await memory.getContext('Which database?');
    expect(receipt).toMatchObject({ id: null, question: 'Which database?', shown: [refTo(fact.id)] });
    await memory.processTurn('user', 'Which database?');
    expect(await storedIn(adapter)).toEqual([]);
    const { access_count: before } = (await adapter.getKnowledgeMemoryById(fact.id))!;

    const answer = await memory.processTurn('assistant', 'MySQL.');
    const [kept, ...rest] = await storedIn(adapter);
    expect(rest).toEqual([]);
    expect(kept).toMatchObject({ question: 'Which database?', digest: receipt!.digest, cut: receipt!.cut, shown: receipt!.shown });
    expect((await adapter.getKnowledgeMemoryById(fact.id))!.access_count).toBe(before + 1);

    // It belongs to one answer.
    await memory.processTurn('assistant', 'As I said.');
    expect(await storedIn(adapter)).toHaveLength(1);
  });

  maybe('a correction names the answers that were given the wrong fact', async () => {
    const first = await memory.learnFact('The database is Oracle', 'reference');
    const { replacement: wrong } = await memory.belief.correct(refTo(first.id), { kind: 'wrong', to: 'The database is MySQL', reason: 'misheard' });
    await memory.getContext('Which database?');
    const answer = await memory.processTurn('assistant', 'MySQL.');
    await memory.processTurn('assistant', 'It listens on port 3306.');
    const report = await memory.belief.correct(wrong!, { kind: 'wrong', reason: 'misheard again' });
    expect(report.leftTheStore).toEqual([`turn ${answer.id} was answered with it`]);
  });

  maybe('an exchange keeps the receipt with its answer, of the last context before it', async () => {
    await memory.learnFact('The database is MySQL', 'reference');
    // Asked again, it is still one context.
    await memory.getContext('Which database?');
    await memory.getContext('Which database?');
    await memory.processExchange('Which database?', 'MySQL.');
    expect((await storedIn(adapter)).map(({ question }) => question)).toEqual(['Which database?']);
  });

  maybe('of several contexts an answer takes the one it names, and none if it names none', async () => {
    const fact = await memory.learnFact('The database is MySQL', 'reference');
    const uses = async () => (await adapter.getKnowledgeMemoryById(fact.id))!.access_count - fact.access_count;
    const { receipt: mine } = await memory.getContext('Which database?');
    const { receipt: other } = await memory.getContext('Which port?');
    await memory.processTurn('assistant', 'MySQL.', undefined, mine);
    await memory.processExchange('And the port?', '3306.', undefined, other);
    expect((await storedIn(adapter)).map(({ question }) => question)).toEqual(['Which database?', 'Which port?']);
    expect(await uses()).toBe(2);
    await memory.processTurn('assistant', 'Whose answer is this?');
    expect(await storedIn(adapter)).toHaveLength(2);
    // With that answer the slate is clean.
    await memory.getContext('Which version?');
    await memory.processTurn('assistant', 'The eighth.');
    expect((await storedIn(adapter)).at(-1)!.question).toBe('Which version?');
  });

  maybe('an exchange takes the context of its own question, however many were given out', async () => {
    await memory.learnFact('The database is MySQL', 'reference');
    const questions = async () => (await storedIn(adapter)).map(({ question }) => question);
    // One at the start, and two clients who ask at once.
    for (const question of [undefined, 'Which database?', 'Which port?']) await memory.getContext(question);
    await memory.processExchange('Which port?', '3306.');
    expect(await questions()).toEqual(['Which port?']);
    await memory.processExchange('Which database?', 'MySQL.');
    expect(await questions()).toEqual(['Which port?', 'Which database?']);
    // Each was answered once.
    await memory.processExchange('Which port?', 'As I said.');
    expect(await questions()).toHaveLength(2);
    // An answer that names nothing ends what was asked before it.
    for (const question of ['Which host?', 'Which user?']) await memory.getContext(question);
    await memory.processTurn('assistant', 'Whose answer is this?');
    await memory.processExchange('Which host?', 'db1.');
    expect(await questions()).toHaveLength(2);
    // The same question about a memory that has changed: whose answer it is is not guessed.
    await memory.getContext('Which version?');
    await memory.learnFact('The version is 8', 'reference');
    await memory.getContext('Which version?');
    await memory.processExchange('Which version?', 'The eighth.');
    expect(await questions()).toHaveLength(2);
  });

  maybe('a look at the context leaves the receipt of the agent alone', async () => {
    await memory.learnFact('The database is MySQL', 'reference');
    await memory.getContext('Which database?');
    expect((await memory.getContext(undefined, { inspectOnly: true })).receipt).toBeUndefined();
    await memory.getSessionBootstrap();
    await memory.processTurn('assistant', 'MySQL.');
    expect((await storedIn(adapter)).map(({ question }) => question)).toEqual(['Which database?']);
  });

  const viewer = { actor_kind: 'human', actor_id: 'ann', system_id: null, display_name: null, metadata: null } as const;
  const itself: Record<string, unknown> = {};
  itself.self = itself;
  const askedWith: [string, string, object?][] = [
    ['half a character in the question', 'Which database is it today? \u{1f680}'.slice(0, 29)],
    ['NUL in the question', 'Which\0 database?'],
    ['a backslash before what looks like an escape', 'Which database is in C:\\u0000\\ud83d?'],
    ['NUL in the viewer', 'Which database?', { ...viewer, actor_id: 'an\0n' }],
    ['half a character in the name of the viewer', 'Which database?', { ...viewer, display_name: 'x\ud800' }],
    ['a viewer that contains itself', 'Which database?', { ...viewer, metadata: itself }],
    ['a BigInt about the viewer', 'Which database?', { ...viewer, metadata: { n: 1n } }],
  ];
  maybe.each(askedWith)('%s costs neither the answer nor its receipt', async (_what, question, viewer) => {
    await memory.learnFact('The database is MySQL', 'reference');
    const context = await memory.getContext(question, viewer && { viewer: viewer as never });
    expect(context.relevantKnowledge).toHaveLength(1);
    for (const text of ['MySQL.', 'As I said.']) await memory.processTurn('assistant', text);
    expect(await adapter.getActiveTurns(HERE, 's1')).toHaveLength(2);
    expect(await storedIn(adapter)).toMatchObject([{ digest: context.receipt!.digest, question: context.receipt!.question }]);
    expect(await memory.belief.replay({ samples: 1 })).toMatchObject({ control: 'reproduced', decisions: [{}] });
  });

  maybe('a receipt that the store refuses is given up, and not the answer', async () => {
    const warn = vi.fn();
    const told = manage(adapter, { logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } });
    const fact = await told.learnFact('The database is MySQL', 'reference');
    const { receipt } = await told.getContext('Which database?');
    await told.processTurn('assistant', 'MySQL.', undefined, { ...receipt!, options: itself });
    expect(warn).toHaveBeenCalledWith('memory.receipt.lost', { error: expect.stringMatching(/itself|circular/) });
    expect(await adapter.getActiveTurns(HERE, 's1')).toHaveLength(1);
    expect(await storedIn(adapter)).toEqual([]);
    expect((await adapter.getKnowledgeMemoryById(fact.id))!.access_count).toBe(fact.access_count + 1);
  });

  maybe('without the end of the log there is a context, and no receipt', async () => {
    const lost = manage({ ...adapter, getTemporalWatermark: async () => Promise.reject(new Error('not supported')) });
    await lost.learnFact('The database is MySQL', 'reference');
    const context = await lost.getContext('Which database?');
    expect(context.relevantKnowledge).toHaveLength(1);
    expect(context.receipt).toBeUndefined();
    await lost.processTurn('assistant', 'MySQL.');
    expect(await storedIn(adapter)).toEqual([]);
  });

  maybe('what blocks a session is seen when its turns find no room', async () => {
    // Room for the headings, the state and one short turn, and not for the log.
    const small = manage(adapter, { contextPolicy: { tokenBudget: 500 } });
    await small.processTurn('user', 'We are blocked by the vendor contract.');
    await small.processTurn('user', 'We need to decide who signs the lease.');
    await small.processTurn('user', `Here is the log: ${'GET /health 200 in 3 ms. '.repeat(200)}`);
    await small.processTurn('assistant', 'Thanks, I read the log.');
    const open = { blockers: ['We are blocked by the vendor contract.'], pendingDecisions: ['We need to decide who signs the lease.'] };
    const context = await small.getContext('What is open?');
    expect(context.activeTurns).toHaveLength(1);
    expect(context.sessionState).toMatchObject(open);
    expect(formatContextForPrompt(context)).toContain('vendor contract');
    expect((await small.getSessionBootstrap()).sessionState).toMatchObject(open);
    // And in a context of the past.
    expect((await (await small.belief.branch()).getContext('What is open?')).sessionState).toMatchObject(open);
  });

  const ways: [string, (string | undefined)[], () => Promise<unknown>][] = [
    ['a turn', ['Which database?'], () => memory.processTurn('assistant', 'MySQL.')],
    ['an exchange', [undefined, 'Which database?'], () => memory.processExchange('Which database?', 'MySQL.')],
  ];
  maybe.each(ways)('neither %s nor its receipt is stored without the other', async (_what, asked, answer) => {
    const fact = await memory.learnFact('The database is MySQL', 'reference');
    for (const question of asked) await memory.getContext(question);
    // The first program makes the store ready, the second one keeps the receipt.
    const store = (getNativeSyncAdapter(adapter) ?? adapter) as AsyncStorageAdapter;
    const { runBeliefProgram } = store;
    const full = () => {
      throw new Error('the disk is full');
    };
    const failing = vi.fn(runBeliefProgram!).mockImplementationOnce(runBeliefProgram!).mockImplementationOnce((program, scope) => {
      const kept = runBeliefProgram!(program, scope);
      return kept instanceof Promise ? kept.then(full) : full();
    });
    store.runBeliefProgram = failing as typeof runBeliefProgram;
    await expect(answer()).rejects.toThrow('the disk is full');
    store.runBeliefProgram = runBeliefProgram;
    expect(await adapter.getActiveTurns(HERE, 's1')).toEqual([]);
    expect(await storedIn(adapter)).toEqual([]);
    expect((await adapter.getKnowledgeMemoryById(fact.id))!.access_count).toBe(fact.access_count);
    // The next answer was given the same.
    await answer();
    expect((await storedIn(adapter)).map(({ question }) => question)).toEqual(['Which database?']);
  });

  maybe('a decision that is no turn is kept with how it turned out', async () => {
    const fact = await memory.learnFact('The database is MySQL', 'reference');
    const uses = async () => (await adapter.getKnowledgeMemoryById(fact.id))!.successful_use_count;
    const { receipt } = await memory.getContext('Which database?');
    const kept = await memory.recordDecision({ receipt: receipt!, outcome: 'good' });
    expect(kept).toEqual({ ...receipt, id: expect.any(Number) });
    expect(await uses()).toBe(1);
    await expect(memory.recordDecision({ receipt: receipt!, outcome: 'good' })).rejects.toBeInstanceOf(ConflictError);
    await expect(memory.recordDecision({ receipt: receipt!, outcome: 'fine' as never })).rejects.toBeInstanceOf(ValidationError);
    const other = (await memory.getContext('Which port?')).receipt!;
    await memory.recordDecision({ receipt: other, outcome: 'bad' });
    expect(await uses()).toBe(1);
    // Both are taken: the next turn answers neither.
    await memory.processTurn('assistant', 'Done.');
    expect(await storedIn(adapter)).toHaveLength(2);
  });

  maybe('an answer counts only the facts of its own scope', async () => {
    const neighbour = manage(adapter, { scope: NEIGHBOUR });
    const shared = await neighbour.learnFact('The database is MySQL', 'reference', 'high', null, { visibilityClass: 'workspace' });
    const held = await adapter.getKnowledgeMemoryById(shared.id);
    const reader = manage(adapter, { crossScopeLevel: 'workspace' });
    const { receipt } = await reader.getContext('Which database?');
    expect(receipt!.shown).toContainEqual(refTo(shared.id));
    await reader.processTurn('assistant', 'MySQL.');
    await reader.recordDecision({ receipt: (await reader.getContext('And the version?')).receipt!, outcome: 'good' });
    expect(await adapter.getKnowledgeMemoryById(shared.id)).toEqual(held);
    expect(await storedIn(adapter, NEIGHBOUR)).toEqual([]);
  });

  maybe('a question is stored as the host redacts its turns', async () => {
    const hiding = manage(adapter, { redactText: ({ text }) => text.replaceAll(/\d{4}/g, '****') });
    await hiding.learnFact('The database is MySQL', 'reference');
    await hiding.getContext('Is 4711 the port of the database?');
    await hiding.processTurn('assistant', 'Yes.');
    expect((await storedIn(adapter)).map(({ question }) => question)).toEqual(['Is **** the port of the database?']);
  });

  maybe('replay tells what an answer rested on without a list of receipts', async () => {
    const wrong = await memory.learnFact('The database is MySQL', 'reference');
    await memory.getContext('Which database?');
    await memory.processTurn('assistant', 'MySQL.');
    const report = await memory.belief.replay({ without: [refTo(wrong.id)], samples: 1 });
    expect(report).toMatchObject({ control: 'reproduced', decisions: [{ receipt: { question: 'Which database?' } }] });
  });

  maybe('the smallest change of a live answer is found beside the work of other sessions', async () => {
    await manage(adapter, { sessionId: 's2' }).trackWorkItem('Move the archive');
    const fact = await memory.learnFact('The database is MySQL', 'reference');
    const { receipt } = await memory.getContext('Which database?');
    await memory.processTurn('assistant', 'MySQL.');
    const decide = ({ relevantKnowledge }: { relevantKnowledge: { fact: string }[] }) => relevantKnowledge.some(({ fact: text }) => text.includes('MySQL'));
    const change = await memory.belief.smallestChange({ receipt: receipt!, decide });
    expect(change).toMatchObject({ sets: [[refTo(fact.id)]], claim: 'smallest' });
  });
});

it.each([
  ['a Proxy', (inner: AsyncStorageAdapter, own: object) => new Proxy(inner, { get: (target, key) => Reflect.get(key in own ? own : target, key) })],
  ['an object made of it', (inner: AsyncStorageAdapter, own: object) => Object.assign(Object.create(inner), own)],
  ['a copy', (inner: AsyncStorageAdapter, own: object) => ({ ...inner, ...own })],
])('a store decorated by %s sees every turn', async (_how, decorate) => {
  const inner = wrapSyncAdapter(createSQLiteAdapter(':memory:'));
  const insertTurn: AsyncStorageAdapter['insertTurn'] = (turn) => inner.insertTurn({ ...turn, content: turn.content.replaceAll('secret', '***') });
  const memory = manage(decorate(inner, { insertTurn }));
  await memory.processTurn('user', 'my secret');
  await memory.getContext('What do I keep?');
  await memory.processTurn('assistant', 'your secret');
  await memory.processExchange('another secret', 'the same secret');
  expect((await inner.getActiveTurns(HERE, 's1')).map(({ content }) => content)).toEqual(['my ***', 'your ***', 'another ***', 'the same ***']);
  expect(await storedIn(inner)).toHaveLength(1);
  await inner.close();
});

it('an answer does not wait for the facts of an older version, which maintenance takes over', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'receipts-'));
  const path = join(folder, 'memory.db');
  const old = createSQLiteAdapter(path);
  for (let i = 0; i < 900; i += 1) {
    old.insertKnowledgeMemory({ ...HERE, fact: `Server ${i} runs Linux`, fact_type: 'reference', source: 'manual', confidence: 'high', knowledge_state: 'trusted' });
  }
  old.close();
  // As the upgrade leaves a tenant that has facts.
  const file = new Database(path);
  file.exec("UPDATE memory_head SET upgrade_cursor = 'facts 0'");
  file.close();

  const adapter = wrapSyncAdapter(createSQLiteAdapter(path));
  const memory = manage(adapter);
  const nodes = async () => (await adapter.readBeliefs!({ op: 'page', after: 0, limit: 10_000 }, HERE)) as unknown[];
  await memory.getContext('Server 5');
  await memory.processTurn('assistant', 'Linux.');
  expect(await storedIn(adapter)).toEqual([]);
  // Its own write did a part.
  expect((await nodes()).length).toBeLessThan(900);

  await memory.runMaintenance();
  expect((await nodes()).length).toBeGreaterThanOrEqual(1800);
  await memory.getContext('Server 5');
  await memory.processTurn('assistant', 'Linux.');
  expect(await storedIn(adapter)).toHaveLength(1);
  await adapter.close();
  rmSync(folder, { recursive: true });
});

it('in memory a correction names the answers that were given a plainly learned fact', async () => {
  const memory = manage(wrapSyncAdapter(createInMemoryAdapter()));
  const fact = await memory.learnFact('The database is MySQL', 'reference');
  await memory.getContext('Which database?');
  await memory.processTurn('assistant', 'MySQL.');
  const report = await memory.belief.correct(refTo(fact.id), { kind: 'wrong', reason: 'misheard' });
  expect(report.leftTheStore).toHaveLength(1);
});

it('a store without belief programs keeps turns and counts, and no receipt', async () => {
  const adapter = wrapSyncAdapter(Object.assign(createInMemoryAdapter(), { runBeliefProgram: undefined }));
  const memory = manage(adapter);
  const fact = await memory.learnFact('The database is MySQL', 'reference');
  await memory.getContext('Which database?');
  await memory.processTurn('assistant', 'MySQL.');
  expect((await adapter.getKnowledgeMemoryById(fact.id))!.access_count).toBe(fact.access_count + 1);
  expect(await adapter.getActiveTurns(HERE, 's1')).toHaveLength(1);
});

// ── Any context can be put together again ───────────────────────────────────

const NOUNS = ['database', 'rollback', 'billing', 'cache', 'release train', 'budget', 'postgres', 'redis'];
const VERBS = ['uses', 'needs', 'must never use', 'depends on', 'is blocked by', 'will move to'];
const VIEWS = [undefined, undefined, { view: 'local_only' }, { view: 'workspace_shared' }] as const;
const POLICIES = [{}, { maxKnowledgeItems: 3 }, { tokenBudget: 120 }, { maxRecentSummaries: 1 }];

type Step = { wait: number; by: number } & (
  | { op: 'say' | 'track' | 'playbook'; text: string }
  | { op: 'learn'; text: string; shared: boolean }
  | { op: 'correct'; of: number; to?: string }
  | { op: 'compact' | 'maintain' }
  | { op: 'answer'; question?: string; view: number; text: string }
);
interface Life {
  policy: number;
  isWide: boolean;
  steps: Step[];
}

const genText = (rng: Rng): string => `The ${rng.pick(NOUNS)} ${rng.pick(VERBS)} the ${rng.pick(NOUNS)}.`;

function genStep(rng: Rng): Step {
  const when = { wait: rng.pick([0, 1, 60, 3600, 260_000]), by: rng.int(3) };
  const text = genText(rng);
  const at = rng.next();
  if (at < 0.2) return { ...when, op: 'say', text };
  if (at < 0.4) return { ...when, op: 'learn', text, shared: rng.chance(0.5) };
  if (at < 0.5) return { ...when, op: 'correct', of: rng.int(20), to: rng.chance(0.5) ? genText(rng).replace('The', 'Our') : undefined };
  if (at < 0.6) return { ...when, op: rng.pick(['track', 'playbook']), text };
  if (at < 0.66) return { ...when, op: rng.pick(['compact', 'maintain']) };
  const question = rng.chance(0.25) ? undefined : rng.pick([genText(rng), rng.pick(NOUNS), `What ${rng.pick(VERBS)} the ${rng.pick(NOUNS)}?`]);
  return { ...when, op: 'answer', question, view: rng.int(VIEWS.length), text };
}

const genLife = (rng: Rng): Life => ({
  policy: rng.int(POLICIES.length),
  isWide: rng.chance(0.4),
  steps: Array.from({ length: 45 }, () => genStep(rng)),
});

interface Opened {
  members: MemoryManager[];
  wait(seconds: number): void;
  close(): Promise<void>;
}

async function live({ members, wait }: Opened, steps: Step[]): Promise<number> {
  const learned: number[][] = members.map(() => []);
  let answers = 0;
  for (const step of steps) {
    wait(step.wait);
    const memory = members[step.by];
    if (step.op === 'say') await memory.processTurn('user', step.text);
    if (step.op === 'track') await memory.trackWorkItem(step.text);
    if (step.op === 'playbook') await memory.createPlaybook({ title: step.text, description: step.text, instructions: step.text });
    if (step.op === 'compact') await memory.forceCompact();
    if (step.op === 'maintain') await memory.runMaintenance();
    if (step.op === 'learn') {
      const { id } = await memory.learnFact(step.text, 'reference', 'high', null, { visibilityClass: step.shared ? 'workspace' : 'private' });
      learned[step.by].push(id);
    }
    if (step.op === 'correct' && learned[step.by].length > 0) {
      const id = learned[step.by][step.of % learned[step.by].length];
      await memory.belief.correct(refTo(id), { kind: 'wrong', to: step.to, reason: 'no' });
    }
    if (step.op === 'answer') {
      await memory.getContext(step.question, VIEWS[step.view]);
      await memory.processTurn('assistant', step.text);
      answers += 1;
    }
  }
  return answers;
}

/** A store that also searches by meaning, except Postgres. */
async function openStore(name: string) {
  if (name === 'postgres') {
    const { adapter, close } = await STORES.find((store) => store.name === name)!.open();
    return { options: { asyncAdapter: adapter, embeddingGenerator: false as const }, close };
  }
  const adapter = name === 'memory' ? createInMemoryAdapterWithEmbeddings() : createSQLiteAdapterWithEmbeddings(':memory:');
  return { options: { adapter, embeddingAdapter: adapter.embeddings }, close: () => adapter.close() };
}

/** Two sessions of one scope and one of another. */
async function openLife(name: string, { policy, isWide }: Life): Promise<Opened> {
  const { options, close } = await openStore(name);
  const open = (scope: typeof HERE, sessionId: string) =>
    createMemory({
      ...options, scope, sessionId, closeAdapter: false,
      crossScopeLevel: isWide ? 'workspace' : undefined,
      policies: { context: POLICIES[policy], monitor: { floorTurns: 1, floorTokens: 1, softTurnThreshold: 6, hardTurnThreshold: 12, softRetainTurns: 2, hardRetainTurns: 2 } },
    });
  return {
    members: [open(HERE, 's1'), open(HERE, 's2'), open(NEIGHBOUR, 's3')],
    // Postgres dates events by its own clock.
    wait: (seconds) => void (name !== 'postgres' && vi.setSystemTime(Date.now() + seconds * 1000)),
    close: async () => close(),
  };
}

describe.each(STORES)('a receipt on $name', ({ name, enabled }) => {
  const maybe = it.skipIf(!enabled);
  beforeEach(() => void (name !== 'postgres' && vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 })));
  afterEach(() => void vi.useRealTimers());
  afterAll(closeStores);

  maybe('gives the context again that it is of, whatever was written since', { timeout: 1_800_000 }, async () => {
    let rebuilt = 0;
    const lives: Property<Life> = {
      name: `a context is put together again from its receipt on ${name}`,
      runs: 40,
      generate: genLife,
      *shrink(life) {
        for (const steps of dropStretches(life.steps)) yield { ...life, steps };
      },
      async test(life) {
        const opened = await openLife(name, life);
        try {
          const answers = await live(opened, life.steps);
          let found = 0;
          // Both sessions of the first scope have the same receipts.
          for (const memory of opened.members.slice(1)) {
            const { decisions, limits } = await memory.belief.replay({ samples: 1 });
            const other = limits.find((limit) => limit.includes('could not be put together'));
            if (other) violated('another context', other);
            for (const { before, receipt } of decisions) {
              const names = (refs: unknown) => (refs as { kind: string; id: number }[]).map(({ kind, id }) => `${kind}:${id}`).sort();
              if (names(before).join() !== names(receipt.shown).join()) violated('other things shown', receipt.question);
            }
            found += decisions.length;
          }
          if (found !== answers) violated('receipts lost', `${found} of ${answers}`);
          rebuilt += found;
        } finally {
          await opened.close();
        }
      },
    };
    await check(lives);
    expect(rebuilt).toBeGreaterThanOrEqual(500);
  });

  maybe('would be noticed if a later row came into it', async () => {
    const opened = await openLife(name, { policy: 0, isWide: false, steps: [] });
    const [memory] = opened.members;
    await live(opened, [
      { op: 'learn', text: 'The database uses the cache.', shared: false, wait: 0, by: 0 },
      { op: 'answer', question: 'database', view: 0, text: 'The cache.', wait: 5, by: 0 },
      { op: 'learn', text: 'The database needs the budget.', shared: false, wait: 5, by: 0 },
    ]);
    const stale = (await memory.getContext('database')).receipt!;
    const { decisions } = await memory.belief.replay({ samples: 1 });
    expect(decisions).toHaveLength(1);
    expect(stale.digest).not.toBe(decisions[0].receipt.digest);
    await opened.close();
  });
});
