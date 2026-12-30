/** What upkeep reads goes by what there is to do, not by how much is remembered. */
import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';

import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { MonitorPolicy } from '../contracts/policy.js';
import type { Association, NewKnowledgeMemory } from '../contracts/types.js';
import { discover } from '../core/discover.js';
import { lintKnowledge } from '../core/knowledge-lint.js';
import { runMaintenance } from '../core/maintenance.js';
import { createMemoryManager } from '../core/manager.js';
import { extractKnowledge, READS_FOR_LINKS } from '../core/orchestrator.js';
import { createUpkeep } from '../core/upkeep.js';
import { makeScope } from './test-helpers.js';

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const scope = makeScope();
const NAMES = (
  'amber birch cedar delta ember flint grove heron ivory jade kelp lotus maple ' +
  'north ocean pearl quartz raven slate thorn umber viola willow xenon yarrow zephyr'
).split(' ');
/** Many facts have a few of its words and none has most, so a search for it goes on for long. */
const SAID = NAMES.slice(0, 10).join(' ');
/** Fewer of 1,000 facts have one of these than a search for links may read, and more of 10,000. */
const SELDOM = NAMES.slice(10, 12).join(' ');

// Every row that SQLite hands over counts.
const { prototype } = new Database(':memory:').prepare('SELECT 1').constructor;
const plain = { all: prototype.all, get: prototype.get, iterate: prototype.iterate };
let rows = 0;
prototype.all = function (this: Database.Statement, ...params: unknown[]) {
  const found = plain.all.apply(this, params);
  rows += found.length;
  return found;
};
prototype.get = function (this: Database.Statement, ...params: unknown[]) {
  const found = plain.get.apply(this, params);
  rows += found === undefined ? 0 : 1;
  return found;
};
prototype.iterate = function* (this: Database.Statement, ...params: unknown[]) {
  for (const row of plain.iterate.apply(this, params)) {
    rows += 1;
    yield row;
  }
};

/** Three names, by chance but the same each time. */
const namesOf = (i: number): string =>
  Array.from(createHash('sha1').update(`${i}`).digest().subarray(0, 3), (n) => NAMES[n % 26]).join(
    ' ',
  );
const fact = (i: number, over: Partial<NewKnowledgeMemory> = {}): NewKnowledgeMemory => ({
  ...scope,
  fact: `${namesOf(i)} ${i}`,
  fact_type: 'reference',
  source: 'user_stated',
  confidence: 'high',
  knowledge_state: 'trusted',
  knowledge_class: 'identity',
  evidence_count: 2,
  created_at: NOW - 5 * DAY,
  ...over,
});

const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((close) => close()));

function lifeOf(facts: number) {
  const adapter = createSQLiteAdapter(':memory:');
  open.push(() => adapter.close());
  const known = adapter.insertKnowledgeMemories(Array.from({ length: facts }, (_, i) => fact(i)));
  adapter.transaction(() => {
    for (let i = 3; i < facts; i += 3) {
      adapter.insertAssociation({
        ...scope,
        source_kind: 'knowledge',
        source_id: known[i].id,
        target_kind: 'knowledge',
        target_id: known[i - 3].id,
        association_type: 'related_to',
      });
    }
  });
  const managerFor = (said: string, monitorPolicy: MonitorPolicy = {}) =>
    createMemoryManager({
      adapter,
      scope,
      sessionId: said,
      closeAdapter: false,
      monitorPolicy: {
        ...{ floorTurns: 1, floorTokens: 1, softRetainTurns: 1, hardRetainTurns: 1 },
        ...monitorPolicy,
      },
      maintenancePolicy: { maxActiveKnowledgeItems: 1_000_000 },
      summarizer: async () => ({ summary: 'Names', key_entities: [], topic_tags: [] }),
      extractor: async () => [
        { fact: said, factType: 'reference', confidence: 'high', sourceText: said },
      ],
    });
  const memory = managerFor(SAID);
  return { adapter, memory, managerFor };
}

async function readsOf(facts: number): Promise<Record<string, number>> {
  vi.setSystemTime((NOW - 5 * DAY) * 1000);
  const { adapter, memory, managerFor } = lifeOf(facts);
  await memory.runMaintenance();
  vi.setSystemTime(NOW * 1000);
  const reads: Record<string, number> = {};
  async function measure(name: string, work: () => unknown): Promise<void> {
    rows = 0;
    await work();
    reads[name] = rows;
  }
  await memory.processTurn('user', 'Hello');
  await measure('maintenance with nothing due', () => memory.runMaintenance());
  await measure('a turn', () => memory.processTurn('user', SAID));
  await memory.processTurn('assistant', 'Noted');
  await measure('a compaction', () => memory.forceCompact());
  const eager = managerFor(SELDOM, { softScoreThreshold: 1, hardScoreThreshold: 1 });
  await measure('a turn that extracts', () => eager.processTurn('user', SELDOM));
  const { nextCursor: cursor } = await memory.listKnowledgeChanges();
  for (let i = 0; i < 20; i += 1) {
    adapter.insertKnowledgeMemory(
      fact(1_000_000 + i, { created_at: NOW, next_reverification_at: NOW - 1 }),
    );
  }
  await measure('changes behind a cursor', () => memory.listKnowledgeChanges({ cursor }));
  await measure('a change poll', () => memory.pollForChanges(new Date((NOW - DAY) * 1000)));
  await measure('lint', () => lintKnowledge(wrapSyncAdapter(adapter), scope));
  await measure('facts due', () => memory.getDueReverification());
  const known = adapter.getActiveKnowledgeMemory(scope).length;
  const linked = adapter.listAssociations(scope).length;
  await measure('discover, for each row', () => memory.discover());
  await measure('a graph report, for each row', () => memory.getGraphReport());
  for (const name of ['discover, for each row', 'a graph report, for each row']) {
    reads[name] /= known + linked;
  }
  return reads;
}

describe('the cost of upkeep', () => {
  let small: Record<string, number>;
  let large: Record<string, number>;
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    small = await readsOf(1_000);
    large = await readsOf(10_000);
  }, 240_000);
  afterAll(() => void vi.useRealTimers());

  it.each([
    'a turn',
    'a compaction',
    'maintenance with nothing due',
    'changes behind a cursor',
    'a change poll',
    'lint',
    'facts due',
  ])('reads for %s no more of ten times as many facts', (name) => {
    expect(small[name]).toBeGreaterThan(0);
    expect(large[name]).toBeLessThanOrEqual(small[name] * 1.2);
  });

  it('reads more for a turn that extracts, up to what the search for links may read', () => {
    expect(small['a turn that extracts']).toBeGreaterThan(100);
    expect(large['a turn that extracts']).toBeLessThanOrEqual(
      small['a turn that extracts'] * 1.2 + READS_FOR_LINKS,
    );
  });

  it('reads each fact and association once for a report on all of them', () => {
    for (const reads of [small, large]) {
      expect(reads['discover, for each row']).toBeLessThan(1.05);
      expect(reads['a graph report, for each row']).toBeLessThan(1.05);
    }
  });
});

describe('maintenance', () => {
  const stale = (count: number, over: Partial<NewKnowledgeMemory>) =>
    Array.from({ length: count }, (_, i) =>
      fact(i, { created_at: NOW - 400 * DAY, knowledge_class: 'project_fact', ...over }),
    );

  it('writes nothing the second time', async () => {
    const { adapter, memory } = lifeOf(300);
    adapter.insertKnowledgeMemories(stale(300, { knowledge_state: 'provisional' }));
    adapter.insertKnowledgeMemories(stale(300, { knowledge_class: 'preference' }));
    const first = await memory.runMaintenance();
    expect(first.retiredKnowledgeIds).toHaveLength(300);
    expect(first.reverifiedKnowledgeIds.length).toBeGreaterThanOrEqual(300);
    const { events } = adapter.listMemoryEvents(scope, { limit: 5_000 });
    const second = await memory.runMaintenance();
    expect(Object.values(second).flat()).toEqual([]);
    expect(adapter.listMemoryEvents(scope, { limit: 5_000 }).events).toEqual(events);
  });

  it('gives a date to a fact that comes back because its rival is denied', async () => {
    const { adapter, memory } = lifeOf(0);
    for (const [i, zone] of ['CET', 'PST'].entries()) {
      const said = `The user's timezone is ${zone}.`;
      const { id } = adapter.insertTurn({
        ...{ ...scope, session_id: 's', actor: 'ann', role: 'user' },
        ...{ content: said, created_at: NOW - DAY + i },
      });
      const heard = adapter.insertWorkingMemory({
        ...{ ...scope, session_id: 's', summary: said, key_entities: [], topic_tags: [] },
        ...{ turn_id_start: id, turn_id_end: id, turn_count: 1, compaction_trigger: 'manual' },
      });
      await extractKnowledge(wrapSyncAdapter(adapter), heard.id, scope, async () => [
        { fact: said, factType: 'preference', confidence: 'high' },
      ]);
    }
    const [now] = adapter.getActiveKnowledgeMemory(scope);
    adapter.updateKnowledgeMemory(now.id, { next_reverification_at: NOW - 1 });
    adapter.insertKnowledgeEvidence({
      ...{ ...scope, knowledge_memory_id: now.id, source_type: 'human_feedback', excerpt: 'No' },
      ...{ support_polarity: 'contradicts', is_explicit: true, created_at: NOW },
    });
    await memory.runMaintenance();
    const [back] = adapter.getActiveKnowledgeMemory(scope);
    expect(back.fact).toContain('CET');
    expect(back.next_reverification_at).toBeGreaterThan(NOW);
  });

  describe('goes by what is stored when it writes', () => {
    /** Does something in the first turn that others get once maintenance has begun its deed. */
    async function meanwhile(
      memory: ReturnType<typeof lifeOf>['memory'],
      hasBegun: () => boolean,
      act: () => unknown,
    ) {
      let isDone = false;
      const upkeep = memory.runMaintenance().finally(() => (isDone = true));
      let acted = false;
      while (!isDone) {
        if (!acted && hasBegun()) {
          acted = true;
          await act();
        }
        await nextTurn();
      }
      expect(acted).toBe(true);
      return upkeep;
    }
    /** A clock by which every piece of work takes long enough to let others in after it. */
    const slowly = () => {
      let at = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => (at += 50));
    };
    /** The same store without what only SQLite can be asked for, as Postgres is. */
    function plainly({ adapter }: ReturnType<typeof lifeOf>) {
      const { listIdleKnowledge, listMisdatedKnowledge, ...rest } = adapter;
      const { retireKnowledgeMemories, updateKnowledgeMemories, ...plainStore } = rest;
      expect([listIdleKnowledge, listMisdatedKnowledge]).not.toContain(undefined);
      expect([retireKnowledgeMemories, updateKnowledgeMemories]).not.toContain(undefined);
      return plainStore as typeof adapter;
    }
    afterEach(() => void vi.restoreAllMocks());

    it.each(['by index', 'from a list'])(
      'keeps a fact over the cap that a person confirms or somebody reads, found %s',
      async (how) => {
        const life = lifeOf(0);
        const adapter = how === 'by index' ? life.adapter : plainly(life);
        const memory = createMemoryManager({
          ...{ adapter, scope, sessionId: 's', closeAdapter: false },
          summarizer: async () => ({ summary: 'Names', key_entities: [], topic_tags: [] }),
        });
        const facts = adapter.insertKnowledgeMemories(
          Array.from({ length: 1_500 }, (_, i) =>
            fact(i, { fact: `The gate ${i} opens at ${i} hours.`, knowledge_state: 'provisional' }),
          ),
        );
        slowly();
        const standing = () => adapter.getActiveKnowledgeMemory(scope).length;
        const [confirmed, read] = [facts[990], facts[991]];
        const report = await meanwhile(
          memory,
          () => standing() < 1_500,
          async () => {
            await memory.learnFact(confirmed.fact, 'reference');
            adapter.touchKnowledgeMemory(read.id);
          },
        );
        expect(adapter.getKnowledgeMemoryById(confirmed.id)).toMatchObject({
          ...{ knowledge_state: 'trusted', retired_at: null },
        });
        expect(adapter.getKnowledgeMemoryById(read.id)?.retired_at).toBeNull();
        expect(report.retiredKnowledgeIds).toHaveLength(998);
        expect(report.retiredKnowledgeIds).not.toContain(confirmed.id);
        expect(standing()).toBe(502);
      },
    );

    it('keeps a finished work item that is taken up again', async () => {
      const { adapter, memory } = lifeOf(0);
      vi.useFakeTimers({ toFake: ['Date'], now: (NOW - 40 * DAY) * 1000 });
      const items = Array.from({ length: 50 }, (_, i) =>
        adapter.insertWorkItem({ ...scope, title: `Job ${i}`, kind: 'objective', status: 'done' }),
      );
      vi.useRealTimers();
      slowly();
      const last = items.at(-1)!.id;
      const report = await meanwhile(
        memory,
        () => adapter.getWorkItemById(items[0].id) === null,
        () => adapter.updateWorkItemStatus(last, 'in_progress'),
      );
      expect(adapter.getWorkItemById(last)?.status).toBe('in_progress');
      expect(report.deletedWorkItemIds).toEqual(items.slice(0, -1).map(({ id }) => id));
    });
  });

  it('gives each fact its date once, whatever fractions its times have', async () => {
    const { adapter } = lifeOf(0);
    adapter.insertKnowledgeMemories(
      Array.from({ length: 600 }, (_, i) => fact(i, { created_at: NOW + 0.123 - i * 1.237 })),
    );
    const never = { reverificationCadenceDays: 36_500, trustedCoreRetentionDays: 36_500 };
    const store = wrapSyncAdapter(adapter);
    const events = () =>
      adapter
        .listMemoryEvents(scope, { limit: 5_000 })
        .events.filter(({ event_type: type }) => type === 'knowledge.updated').length;
    const update = vi.spyOn(store, 'updateKnowledgeMemories');
    // Without this a store that never has enough would keep the test from ending.
    update.mockImplementation(async (patches) => {
      expect(update.mock.calls.length).toBeLessThan(20);
      adapter.updateKnowledgeMemories!(patches);
    });
    await runMaintenance(store, scope, never);
    expect(events()).toBe(600);
    await runMaintenance(store, scope, never);
    expect(events()).toBe(600);
  });

  it('ends though a store finds the same facts again and again', async () => {
    const { adapter } = lifeOf(0);
    const facts = adapter.insertKnowledgeMemories(Array.from({ length: 250 }, (_, i) => fact(i)));
    const store = wrapSyncAdapter(adapter);
    store.listMisdatedKnowledge = vi.fn(async () => facts);
    await runMaintenance(store, scope);
    expect(store.listMisdatedKnowledge).toHaveBeenCalledTimes(2);
  });

  it('judges each fact of a store without an index the same few times', async () => {
    async function looksPerFact(count: number): Promise<number> {
      const adapter = createInMemoryAdapter();
      adapter.insertKnowledgeMemories(Array.from({ length: count }, (_, i) => fact(i)));
      const upkeep = createUpkeep(wrapSyncAdapter(adapter), scope);
      let looks = 0;
      const cadence = {
        get core() {
          looks += 1;
          return 30 * DAY;
        },
        other: DAY,
      };
      await upkeep.date(cadence, NOW);
      const dates = adapter
        .getActiveKnowledgeMemory(scope)
        .map((item) => item.next_reverification_at);
      expect(new Set(dates)).toEqual(new Set([NOW + 25 * DAY]));
      return looks / count;
    }
    const few = await looksPerFact(500);
    expect(few).toBeGreaterThan(0);
    expect(await looksPerFact(5_000)).toBeLessThanOrEqual(few * 1.2);
  });

  it('TENANT-T8 lets another tenant have its turn while it works', async () => {
    const { adapter, memory } = lifeOf(0);
    adapter.insertKnowledgeMemories(stale(1_500, { knowledge_state: 'provisional' }));
    adapter.insertKnowledgeMemories(stale(1_500, { knowledge_class: 'preference' }));
    const neighbour = wrapSyncAdapter(adapter);
    let isDone = false;
    const upkeep = memory.runMaintenance().finally(() => (isDone = true));
    let turns = 0;
    while (!isDone) {
      await neighbour.getActiveTurns(makeScope({ tenant_id: 'neighbour' }));
      turns += 1;
      await nextTurn();
    }
    expect((await upkeep).retiredKnowledgeIds).toHaveLength(1_500);
    expect(turns).toBeGreaterThan(5);
  });
});

describe('limits', () => {
  it('gives all changes since a time, and pages of so many behind a cursor', async () => {
    const { adapter, memory } = lifeOf(130);
    const since = new Date((NOW - DAY) * 1000);
    const all = await memory.listKnowledgeChanges({ since });
    expect(all.changes).toHaveLength(130);
    expect(await memory.listKnowledgeChanges({ since, limit: 5 })).toEqual(all);
    const page = await memory.listKnowledgeChanges({ cursor: '0', limit: 5 });
    expect(page.changes).toEqual(all.changes.slice(0, 5));
    expect(adapter.getActiveKnowledgeMemory(scope)).toHaveLength(130);
  });

  it.each([() => createSQLiteAdapter(':memory:'), () => createInMemoryAdapter()])(
    'refuses to look at a number of due facts that is none, whatever the store',
    async (create) => {
      const adapter = create();
      open.push(() => adapter.close());
      adapter.insertKnowledgeMemories([fact(1, { next_reverification_at: 1 })]);
      const memory = createMemoryManager({
        ...{ adapter, scope, sessionId: 's', closeAdapter: false },
        summarizer: async () => ({ summary: 'Names', key_entities: [], topic_tags: [] }),
      });
      for (const limit of [0, -1, 1.5, Number.NaN]) {
        await expect(memory.getDueReverification({ limit })).rejects.toThrow('positive whole');
        await expect(memory.runReverification({ limit })).rejects.toThrow('positive whole');
      }
      expect(await memory.getDueReverification({ limit: 1 })).toHaveLength(1);
      expect((await memory.runReverification()).reverifiedKnowledgeIds).toHaveLength(1);
    },
  );
});

describe('discover', () => {
  const star = (nodes: number) =>
    Array.from({ length: nodes - 1 }, (_, i) => ({
      ...{ id: i, source_kind: 'knowledge', source_id: 1, target_kind: 'knowledge' },
      ...{ target_id: i + 2, association_type: 'related_to', confidence: 1 },
    })) as Association[];
  const look = (associations: Association[]) => {
    const { adapter } = lifeOf(0);
    return discover(adapter, scope, { maxResults: 1 }, { knowledge: [], associations });
  };

  it('says so when it has followed the paths from a sample only', async () => {
    const all = await look(star(5_000));
    expect(all.sampledNodes).toBeUndefined();
    expect(all.surprises[0].explanation).not.toContain('sample');

    const some = await look(star(8_000));
    expect(some.sampledNodes).toBe(3_125);
    expect(some.surprises[0].explanation).toContain('by a sample of its paths');
    expect(some.surprises[0].score).toBeCloseTo(all.surprises[0].score, 3);
    expect((await look(star(8_000))).surprises).toEqual(some.surprises);
  });
});
