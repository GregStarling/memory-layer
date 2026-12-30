import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { createMemory } from '../composition/quick.js';
import { OPERATOR } from '../contracts/belief.js';
import type { Decide } from '../contracts/belief.js';
import { derive } from '../core/belief/admit.js';
import { replay } from '../core/belief/replay.js';
import { digestOf, shownIn } from '../core/belief/shown.js';
import type { MemoryContext } from '../core/context.js';
import { branchContext, receiptNow } from './belief-past.js';

const scope = { tenant_id: 't', system_id: 'a', workspace_id: 'w', scope_id: 's' };
const open: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 }));
afterEach(() => {
  open.splice(0).forEach((close) => close());
  vi.useRealTimers();
});
/** What is done next happens ten seconds later. */
const later = () => void vi.advanceTimersByTime(10_000);

describe.each([
  ['memory', () => createInMemoryAdapter()],
  ['sqlite', () => createSQLiteAdapter(':memory:')],
])('branch and replay of memory.belief on %s', (store, create) => {
  async function start() {
    const adapter = create();
    open.push(() => adapter.close());
    const memory = createMemory({ adapter, scope, sessionId: 'x' });
    const wrong = await memory.learnFact('The database is MySQL', 'reference');
    const other = await memory.learnFact('The office is in Paris', 'reference');
    // The first question about a fact may note where it came from.
    for (const { id } of [wrong!, other!]) await memory.belief.why({ kind: 'fact', id });
    const written = () => adapter.listMemoryEvents(scope, { limit: 1_000 }).events.length;
    return { adapter, memory, wrong: { kind: 'fact' as const, id: wrong!.id }, other: { kind: 'fact' as const, id: other!.id }, written };
  }

  it('corrects on a branch, answers from it, and leaves the store alone', async () => {
    const { memory, wrong, other, written } = await start();
    const before = written();
    const branch = await memory.belief.branch();
    const report = await branch.correct(wrong, { kind: 'wrong', to: 'The database is PostgreSQL', reason: 'a slip' });
    const factsOf = async (view: { getContext(): Promise<{ relevantKnowledge: { fact: string }[] }> }) =>
      (await view.getContext()).relevantKnowledge.map(({ fact }) => fact).sort();
    expect(await factsOf(branch)).toEqual(['The database is PostgreSQL', 'The office is in Paris']);
    expect(await factsOf(memory)).toEqual(['The database is MySQL', 'The office is in Paris']);
    expect((await branch.why(report.replacement!)).sets).toMatchObject([[{ text: 'The database is PostgreSQL' }]]);
    expect(await branch.why(wrong)).toMatchObject({ standing: 'rejected', rulings: [{ reason: 'a slip' }] });
    expect(await branch.diff()).toEqual([
      { ref: wrong, before: 'trusted', after: 'rejected' },
      { ref: report.replacement, before: null, after: 'trusted' },
    ]);
    expect(await branch.standing(other)).toBe('trusted');
    expect(await memory.belief.why(wrong)).toMatchObject({ standing: 'trusted' });
    expect(written()).toBe(before);
  });

  it('starts a branch in the past and replays history without a source', async () => {
    const { memory, wrong, written } = await start();
    const { from } = (await memory.belief.when(wrong))[0];
    const fixed = await memory.belief.correct(wrong, { kind: 'wrong', to: 'The database is PostgreSQL', reason: 'a slip' });
    const before = written();
    const past = await memory.belief.branch({ at: { event: from.event } });
    expect(await past.standing(wrong)).toBe('trusted');
    expect(await past.standing(fixed.replacement!)).toBe(null);
    expect(await memory.belief.replay()).toMatchObject({ control: 'reproduced', standings: [] });
    const replayed = await memory.belief.replay({ without: [wrong] });
    expect(replayed).toMatchObject({ control: 'reproduced', decisions: [] });
    expect(replayed.limits.length).toBeGreaterThanOrEqual(5);
    expect(written()).toBe(before);
  });

  /** Two things said in a conversation, and the facts formed of them. */
  async function told() {
    const adapter = create();
    open.push(() => adapter.close());
    const monitor = { softTurnThreshold: 1, hardTurnThreshold: 1, softRetainTurns: 0, hardRetainTurns: 0, floorTurns: 0, floorTokens: 0 };
    const options = { summarizer: 'extractive', extractor: 'regex', autoCompact: false } as const;
    const memory = createMemory({ adapter, scope, sessionId: 'x', ...options, policies: { monitor } });
    await memory.processTurn('user', 'The code for the garden gate is 4471.');
    await memory.processTurn('user', 'The gardener is called Ilse.');
    await memory.forceCompact();
    const { id } = adapter.getActiveKnowledgeMemory(scope).find(({ fact }) => fact.includes('4471'))!;
    return { adapter, memory, code: { kind: 'fact' as const, id } };
  }
  const saidOf = async (view: { getContext(question: string): Promise<{ recall?: { statements: { text: string }[] } }> }) =>
    ((await view.getContext('What is the code for the garden gate?')).recall?.statements ?? []).map(({ text }) => text);

  it('recalls on a branch what was said, but not what was taken back there', async () => {
    const { memory, code } = await told();
    const branch = await memory.belief.branch();
    expect(await saidOf(branch)).toEqual(['The code for the garden gate is 4471.']);
    await branch.correct(code, { kind: 'wrong', to: 'The code for the garden gate is 9902.', reason: 'misread' });
    expect(await saidOf(branch)).toEqual([]);
    expect(await saidOf(memory)).toEqual(['The code for the garden gate is 4471.']);
  });

  it('goes through a retirement again that took back the words of a turn', async () => {
    const { adapter, memory, code } = await told();
    // A fact without a node gets no ruling, so it is asked about first.
    await memory.belief.why(code);
    adapter.retireKnowledgeMemory(code.id, undefined, { reason: 'caller' });
    const gardener = adapter.getActiveKnowledgeMemory(scope)[0];
    const replayed = await memory.belief.replay({ without: [{ kind: 'fact', id: gardener.id }] });
    expect(replayed.control).toBe('reproduced');
    expect(replayed.standings.filter(({ ref }) => ref.id === code.id)).toEqual([]);
  });

  const lastEvent = async (adapter: ReturnType<typeof create>) => adapter.getTemporalWatermark('temporal', scope)!.last_event_id;

  it('says the first time what it says the second time, of a fact that got its record after the cut', async () => {
    const { adapter, memory, code } = await told();
    const event = await lastEvent(adapter);
    later();
    await memory.belief.correct(code, { kind: 'wrong', to: 'The code for the garden gate is 9902.', reason: 'misread' });
    const past = await memory.belief.branch({ at: { event } });
    const first = await past.why(code);
    expect(first).toMatchObject({ standing: 'trusted', sets: [[{ text: 'The code for the garden gate is 4471.' }]] });
    expect(await past.why(code)).toEqual(first);
  });

  it('names no turn on a branch of the past that had not been said by then', async () => {
    const { adapter, memory, code } = await told();
    const event = await lastEvent(adapter);
    later();
    const again = await memory.processTurn('user', 'The code for the garden gate is 4471.');
    await memory.forceCompact();
    const namedBy = async (view: { why: typeof memory.belief.why }) => (await view.why(code)).path.map(({ from }) => from.id);
    expect(await namedBy(memory.belief)).toContain(again.id);
    expect(await namedBy(await memory.belief.branch({ at: { event } }))).toEqual([1]);
  });

  it('replays without a fact that nobody has asked about yet', async () => {
    const { adapter, memory, code } = await told();
    const event = await lastEvent(adapter);
    expect(await memory.belief.replay({ without: [code] })).toMatchObject({
      control: 'reproduced',
      grade: 'demonstrated',
      standings: [{ ref: code, before: 'trusted', after: null }],
      unknown: [],
    });
    expect(await lastEvent(adapter)).toBe(event);
  });

  // In memory a fact has no record until somebody asks about it, so nothing can be drawn from it before.
  it.runIf(store === 'sqlite')('shows the same after a dry run on a branch as before', async () => {
    const { adapter, memory } = await start();
    const [wrong, other] = adapter.getActiveKnowledgeMemory(scope);
    const claim = {
      ...{ ...scope, fact: 'Backups need mysqldump', fact_type: 'reference' as const, source: 'manual' as const },
      ...{ confidence: 'high' as const, normalized_fact: 'backups need mysqldump' },
    };
    const from = [{ kind: 'fact' as const, id: wrong.id }];
    adapter.runBeliefProgram!(() => derive({ scope, principal: OPERATOR, recipe: 'r', out: { claim }, from }), scope);
    later();
    // What was drawn from it falls with the next commit.
    adapter.retireKnowledgeMemory(wrong.id);
    const branch = await memory.belief.branch();
    const before = (await branch.facts()).items;
    await branch.correct({ kind: 'fact', id: other.id }, { kind: 'wrong', reason: 'a try', dryRun: true });
    expect((await branch.facts()).items).toEqual(before);
    expect(await branch.diff()).toEqual([]);
  });

  /** What recall brings back, taken as the decision. */
  const recalled: Decide<MemoryContext> = (context) => (context.recall?.statements ?? []).map(({ text }) => text);

  it('does not take the rulings of a replay for those of the store', async () => {
    const { adapter, memory } = await told();
    later();
    const mistake = await memory.belief.forget({ kind: 'turn', id: 1 }, { reason: 'by mistake' });
    await memory.belief.restore(mistake.rulingId, { reason: 'it was right' });
    const [secret, rest] = ['The code for the wine cellar is 8820.', 'The dentist is in Lyon.'];
    const { id } = await memory.processTurn('user', `${secret} ${rest}`);
    await memory.forceCompact();
    later();
    await memory.belief.forget({ kind: 'turn', id, start: 0, end: secret.length }, { reason: 'secret' });
    const ctx = branchContext(wrapSyncAdapter(adapter), { scope, sessionId: 'x' });
    const receipt = await receiptNow(ctx, 'What is the code?');
    const without = [{ kind: 'turn' as const, id, start: secret.length + 1, end: secret.length + 1 + rest.length }];
    const { decisions } = await replay({ ...ctx, receipts: async () => [receipt] }, { without, decide: recalled, samples: 1 });
    expect(decisions).toMatchObject([{ control: 'reproduced' }]);
    expect(JSON.stringify(decisions[0].before)).toContain('4471');
    expect(JSON.stringify(decisions)).not.toContain('8820');
  });

  it('counts what was recalled as shown', async () => {
    const { adapter } = await told();
    const { openPast } = branchContext(wrapSyncAdapter(adapter), { scope, sessionId: 'x' });
    const past = await openPast({ eventId: await lastEvent(adapter) }, 1_700_000_000);
    const { recall, ...bare } = await past.contextOf(past.state, 'What is the code for the garden gate?');
    expect(recall!.statements).toMatchObject([{ turnId: 1 }]);
    expect(shownIn({ ...bare, recall })).toContainEqual({ kind: 'turn', id: 1 });
    expect(digestOf({ ...bare, recall })).not.toBe(digestOf(bare));
  });
});
