/** Attacks on what 5.1.0 said about the past. Each title starts with the id of the attack. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import { normalizeScope } from '../../contracts/identity.js';
import {
  createMemoryManager,
  type ActorRef,
  type AsyncStorageAdapter,
  type MemoryManager,
  type MemoryManagerConfig,
  type MemoryScope,
  type NewKnowledgeMemory,
  type StorageAdapter,
} from '../../index.js';
import { MEMORY, openPostgres, POSTGRES_ENABLED, SQLITE, type Backend } from '../property/backends.js';
import { makeScope } from '../test-helpers.js';

const HERE = normalizeScope(makeScope());
const THERE = normalizeScope(makeScope({ tenant_id: 'another-tenant' }));
const ANN: ActorRef = { actor_kind: 'agent', actor_id: 'ann', system_id: null, display_name: null, metadata: null };
const DAY = 86_400;

const now = (): number => Math.floor(Date.now() / 1000);
const statement = (fact: string, more: Partial<NewKnowledgeMemory> = {}): NewKnowledgeMemory => ({
  ...HERE,
  fact,
  fact_type: 'reference',
  source: 'user_stated',
  confidence: 'high',
  ...more,
});
const manage = (store: AsyncStorageAdapter, scope: MemoryScope = HERE, more: Partial<MemoryManagerConfig> = {}): MemoryManager =>
  createMemoryManager({
    asyncAdapter: store,
    scope,
    sessionId: 's1',
    autoCompact: false,
    closeAdapter: false,
    summarizer: async () => ({ summary: 'said', key_entities: [], topic_tags: [] }),
    ...more,
  });

describe.each(['memory', 'sqlite', 'postgres'])('the past on %s', { timeout: 60_000 }, (name) => {
  const isStopped = name !== 'postgres'; // Postgres takes the time from its own clock, so there the test has to wait.
  const only = it.skipIf(!isStopped);
  let backend: Backend & { close?(): Promise<void> };
  let store: AsyncStorageAdapter;
  let manager: MemoryManager;

  if (name === 'postgres' && !POSTGRES_ENABLED) return void it.skip('needs POSTGRES_TEST_URL');

  beforeAll(async () => {
    backend = name === 'memory' ? MEMORY : name === 'sqlite' ? SQLITE : await openPostgres();
  }, 60_000);
  afterAll(() => backend.close?.());
  beforeEach(async () => {
    if (isStopped) vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    const opened = await backend.open();
    store = backend.sync ? wrapSyncAdapter(opened as StorageAdapter) : (opened as AsyncStorageAdapter);
    manager = manage(store);
  });
  afterEach(() => void vi.useRealTimers());

  /** Goes on to a later second and gives the one that is over. */
  const pass = async (seconds = 1): Promise<number> => {
    const second = now();
    if (isStopped) vi.setSystemTime(Date.now() + seconds * 1000);
    else await vi.waitUntil(() => Date.now() >= (second + 1) * 1000 + 20, { timeout: 5000, interval: 20 });
    return second;
  };
  const learn = (fact: string, more?: Partial<NewKnowledgeMemory>) => store.insertKnowledgeMemory(statement(fact, more));
  /** Asks the same before and after something happens. */
  const staysTheSame = async <T>(ask: () => Promise<T>, happens: () => Promise<unknown>): Promise<T> => {
    const before = await ask();
    await happens();
    expect(await ask()).toEqual(before);
    return before;
  };

  it('FL-4: what is written later is not in the past, whatever date the caller gives it', async () => {
    const known = await learn('known at the time');
    const task = await store.insertWorkItem({ ...HERE, kind: 'objective', title: 'job' });
    const at = await pass();
    const early = { created_at: at - 5 };
    const state = await staysTheSame(() => manager.getStateAt(at), async () => {
      await learn('learned later', early);
      await store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'said later', ...early });
      const later = await store.insertWorkItem({ ...HERE, kind: 'objective', title: 'planned later', ...early });
      await store.claimWorkItem({ ...HERE, work_item_id: later.id, actor: ANN, visibility_class: 'private', claimed_at: at - 5 });
      await store.createHandoff({ ...HERE, work_item_id: task.id, from_actor: ANN, to_actor: { ...ANN, actor_id: 'bob' }, summary: 'yours', visibility_class: 'private', ...early });
      await store.insertPlaybook({ ...HERE, title: 'written later', description: '', instructions: 'wait', references: [], templates: [], scripts: [], assets: [], tags: [], source_session_id: null, source_working_memory_id: null, ...early });
      await store.insertAssociation({ ...HERE, source_kind: 'knowledge', source_id: known.id, target_kind: 'work_item', target_id: task.id, association_type: 'related_to', confidence: 0.8, auto_generated: false, ...early });
    });
    expect(state).toMatchObject({ exact: true, turns: [], workClaims: [], handoffs: [], playbooks: [], associations: [] });
    expect(state.knowledge.map(({ fact }) => fact)).toEqual(['known at the time']);
  });

  it('FL-5: a retirement that is dated back does not take a fact out of the past, nor what happened to it into it', async () => {
    const { id } = await learn('known at the time');
    const at = await pass();
    const state = await staysTheSame(() => manager.getStateAt(at), async () => {
      await store.updateKnowledgeMemory(id, { knowledge_state: 'disputed' });
      await store.retireKnowledgeMemory(id, at - 1);
    });
    expect(state.knowledge).toMatchObject([{ id, retired_at: null, knowledge_state: 'trusted' }]);
  });

  it('FL-6: the session state of the past does not follow the work that is done later', async () => {
    const task = await manager.trackWorkItem('sign the vendor contract', 'objective', 'blocked');
    await manager.processTurn('user', 'What is the status?');
    const at = await pass();
    const blockers = await staysTheSame(
      async () => (await manager.getStateAt(at)).sessionState?.blockers,
      () => manager.coordination.updateWorkItem(task.id, { status: 'done' }),
    );
    expect(blockers).toEqual(['sign the vendor contract']);
  });

  it('FL-8: the difference between two past times does not grow', async () => {
    await manager.trackWorkItem('sign the vendor contract', 'objective', 'blocked');
    const { id } = await learn('known at the time');
    const at = await pass();
    const diff = await staysTheSame(() => manager.diffState(at - 5, at), async () => {
      await store.retireKnowledgeMemory(id, at);
      await manager.processTurn('user', 'What is the status?');
      await manager.runMaintenance();
    });
    expect(diff.events.filter(({ entity_kind }) => entity_kind === 'knowledge_memory')).toHaveLength(1);
  });

  it('FL-9 TENANT-T4: what another tenant writes, at any date, does not change a snapshot', async () => {
    await learn('known');
    await manager.processTurn('user', 'Hello.');
    const at = await pass();
    const snapshot = await staysTheSame(
      async () => {
        const { context, profile, watermarkEventId } = await manager.captureSnapshot('known');
        const held = ({ created_at: _date, ...fact }: { created_at: number }) => fact;
        const { sections } = profile!;
        return { facts: context.relevantKnowledge.map(held), turns: context.activeTurns, sections, watermarkEventId };
      },
      () => store.insertKnowledgeMemory({ ...statement('imported', { created_at: at - 100 * DAY }), ...THERE }),
    );
    expect(snapshot).toMatchObject({ facts: [{ fact: 'known' }], turns: [{ content: 'Hello.' }] });
  });

  it('FL-11: a rule that is made, changed or deleted later does not govern the past', async () => {
    const isFor = (instruction: string) => ({ id: 'freeze', title: 'Freeze', instruction, severity: 'critical' as const });
    await learn('known at the time');
    await store.insertKnowledgeMemory({ ...statement('of another scope'), scope_id: 'other', visibility_class: 'tenant' });
    await manager.governance.putContextInvariant(isFor('never deploy on Friday'));
    await manager.governance.putContextContract('careful', { minimumTrustScore: 0.99 });
    const at = await pass();
    const ask = async () => {
      const { context, knowledge } = await manager.getStateAt(at);
      const { knowledge: careful } = await manager.getStateAt(at, { contract: 'careful' });
      return [context.invariants!.map(({ instruction }) => instruction), knowledge.map(({ fact }) => fact), careful];
    };
    const asked = await staysTheSame(ask, async () => {
      await manager.governance.setDefaultContextContract({ minimumTrustScore: 0.99, crossScopeLevel: 'tenant' });
      await manager.governance.putContextContract('careful', { minimumTrustScore: 0 });
      await manager.governance.putContextInvariant(isFor('deploy whenever you like'));
      await manager.governance.putContextInvariant({ ...isFor('be brief'), id: 'brief' });
    });
    expect(asked).toEqual([['never deploy on Friday'], ['known at the time'], []]);
    await staysTheSame(ask, () => manager.governance.deleteContextInvariant('freeze'));
    // Another process, which has only the store to go by.
    manager = manage(store);
    expect(await ask()).toEqual(asked);
  });

  only('FL-12: the same question about the same time has the same answer a year later', async () => {
    const old = await learn('deploy uses blue green rollout');
    await store.touchKnowledgeMemory(old.id);
    await store.touchKnowledgeMemory(old.id);
    await pass(30 * DAY);
    await learn('deploy uses canary rollout');
    const at = await pass();
    const [context] = await staysTheSame(
      async () => [
        await manager.getContextAt(at, 'deploy rollout', { contract: { tokenBudget: 200 } }),
        await manager.getSessionBootstrapAt(at, 'deploy rollout'),
      ] as const,
      () => pass(365 * DAY),
    );
    expect(context.knowledgeSelectionReasons[0]?.recencyScore).toBeGreaterThan(0.99);
  });

  it('FL-13: an answer about a second that is not over is not exact, and becomes so', async () => {
    await learn('first');
    const at = now();
    const early = [await manager.getStateAt(at), await manager.getFactsAt(at), await manager.diffState(at, at)];
    // The machine may be in the next second by now.
    if (now() === at) for (const answer of early) expect(answer).toMatchObject({ exact: false, reason: expect.stringMatching(/second is not over yet/) });
    expect(await manager.getStateAt(now() + 5)).toMatchObject({ exact: false });
    await pass();
    for (const answer of [await manager.getStateAt(at), await manager.getFactsAt(at)]) {
      expect(answer).toMatchObject({ exact: true, reason: undefined });
    }
  });

  it('FL-16: an answer about a time before the log says that it is not exact, and why', async () => {
    const at = now() - 500;
    await learn('imported', { created_at: at - 100 });
    const task = await store.insertWorkItem({ ...HERE, kind: 'objective', title: 'job', created_at: at - 100 });
    await store.claimWorkItem({ ...HERE, work_item_id: task.id, actor: ANN, visibility_class: 'private' });
    const reason = 'the log did not hold everything yet';
    expect(await manager.getStateAt(at)).toMatchObject({ exact: false, reason, knowledge: [{ fact: 'imported' }], workClaims: [] });
    expect(await manager.getFactsAt(at)).toMatchObject({ exact: false, reason, facts: [{ fact: 'imported' }] });
    expect(await manager.diffState(at, at + 1)).toMatchObject({ exact: false, reason });
  });

  it('FL-17: asking about any time writes nothing', async () => {
    const at = now();
    await learn('imported', { created_at: at - 600 });
    await manager.processTurn('user', 'What was imported?');
    await pass();
    const written = async () => [await store.listMemoryEvents(HERE, { limit: 500 }), await store.getActiveKnowledgeMemory(HERE)];
    await staysTheSame(written, async () => {
      for (const time of [at - 500, at]) {
        await manager.getContextAt(time, 'imported');
        await manager.getStateAt(time);
        await manager.getSessionBootstrapAt(time);
        await manager.getFactsAt(time);
        await manager.diffState(time - 1, time);
      }
      await manager.captureSnapshot('imported');
    });
  });

  it('FL-23: a poll reports what was written since, whatever date it has', async () => {
    await learn('known');
    const since = new Date((await pass()) * 1000 + 1000);
    await learn('imported', { created_at: now() - 500 });
    expect((await manager.pollForChanges(since)).map(({ fact }) => fact)).toEqual(['imported']);
  });

  it.each([
    ['RES-C8: maintenance', () => manager.runMaintenance()],
    ['RES-C9: maintenance by another tenant', async () => {
      const other = manage(store, THERE);
      await store.insertTurn({ ...THERE, session_id: 's1', actor: 'bob', role: 'user', content: 'Hello.', created_at: now() - 60 });
      await other.runMaintenance();
    }],
    ['RES-C10: an import of older turns', () =>
      store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'Hello.', created_at: now() - 60 })],
  ])('%s does not bring a retired fact back into a snapshot', async (_title, happens) => {
    const { id } = await learn('the port is 5432');
    await learn('the port is 6543');
    await manager.processTurn('user', 'Which port?');
    await pass();
    await store.retireKnowledgeMemory(id);
    await pass();
    await happens();
    const { context } = await manager.captureSnapshot('port');
    expect(context.relevantKnowledge.map(({ fact }) => fact)).toEqual(['the port is 6543']);
  });

  only('Q-C12: a clock that steps back hides nothing from the present, nor from who asks what is new', async () => {
    await learn('service one');
    await pass();
    const since = new Date();
    await learn('service two');
    vi.setSystemTime(Date.now() - 2000);
    await learn('service three');
    expect((await manager.captureSnapshot('service')).context.relevantKnowledge).toHaveLength(3);
    expect((await manager.pollForChanges(since)).map(({ fact }) => fact)).toEqual(['service two', 'service three']);
    vi.setSystemTime(Date.now() + 5000);
    expect((await manager.getStateAt(now() - 1)).knowledge).toHaveLength(3);
  });
});
