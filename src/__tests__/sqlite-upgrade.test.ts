import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { lacksLateChanges } from '../adapters/sqlite/schema.js';
import { createMemory } from '../composition/quick.js';
import type { StorageAdapter } from '../contracts/storage.js';
import { exportBundle, importBundle } from '../core/bundles.js';
import type { MemoryManager } from '../core/manager.js';
import { derive, registerDerivationHandler, unregisterDerivationHandler } from '../core/derived.js';
import { createFileOf200, turnInto24, turnInto510 } from './sqlite-old-files.js';
import { makeScope } from './test-helpers.js';

const HERE = makeScope();
const T0 = 1_700_000_000;

let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sqlite-upgrade-'));
  path = join(directory, 'memory.db');
  vi.useFakeTimers({ now: T0 * 1000, toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

function withStore<T>(use: (store: StorageAdapter) => T, file = path): T {
  const store = createSQLiteAdapter(file);
  try {
    return use(store);
  } finally {
    store.close();
  }
}

function inFile<T>(file: string, use: (db: Database.Database) => T): T {
  const db = new Database(file);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const at = (second: number): unknown => vi.setSystemTime((T0 + second) * 1000);
const say = (store: StorageAdapter, content: string) =>
  store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content });

/** What 5.1.0 writes for a turn, as far as the log is concerned. */
const writtenBy510 = (createdAt: number): void =>
  inFile(path, (db) => {
    db.prepare(
      `INSERT INTO memory_event_log (tenant_id, system_id, scope_id, entity_kind, entity_id, event_type, created_at)
       VALUES ('acme', 'assistant', 'thread-1', 'turn', '99', 'turn.created', ?)`,
    ).run(createdAt);
  });

/** Every table with its columns, and every index with what it covers. */
const shapeOf = (file: string): unknown =>
  inFile(file, (db) => {
    const things = db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all() as Array<{ type: string; name: string; sql: string }>;
    return things.map(({ type, name, sql }) => [
      name,
      type === 'table'
        ? (db.pragma(`table_info(${name})`) as Array<{ name: string }>).map((column) => column.name).sort()
        : sql.replace(/\s+/g, ' '),
    ]);
  });

const contentOf = (file: string): unknown =>
  inFile(file, (db) => {
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
    return tables.map((table) => [table, db.prepare(`SELECT * FROM ${table.name}`).all()]);
  });

describe('upgrading a SQLite file', () => {
  it.each([
    ['2.0.0', createFileOf200],
    ['5.1.0', (file: string) => { withStore(() => undefined, file); turnInto510(file); }],
    ['schema 24', (file: string) => { withStore(() => undefined, file); turnInto24(file); }],
  ])('of %s gives it the tables, columns and indexes of a new one', (_version, create) => {
    const fresh = join(directory, 'fresh.db');
    withStore(() => undefined, fresh);
    create(path);
    withStore(() => undefined);
    expect(shapeOf(path)).toEqual(shapeOf(fresh));
  });

  it('leaves it as it was when any statement of the upgrade fails', () => {
    createFileOf200(path);
    const before = contentOf(path);
    const { exec } = Database.prototype;
    let left = 0;
    const failing = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
      if (left === 0) throw new Error('killed');
      left -= 1;
      return exec.call(this, sql);
    });
    let statements = 0;
    for (; ; statements += 1) {
      left = statements;
      try {
        withStore(() => undefined);
        break;
      } catch (error) {
        expect((error as Error).message).toBe('killed');
        expect(contentOf(path)).toEqual(before);
      }
    }
    failing.mockRestore();
    expect(statements).toBeGreaterThan(40);
    expect(withStore((store) => store.getActiveTurns(HERE))).toHaveLength(1);
  });

  it('keeps the rows, and lets two collaborations share a scope', () => {
    createFileOf200(path);
    withStore((store) => {
      const monitor = { compaction_state: 'idle', active_turn_count: 1, active_token_estimate: 1, compaction_score: 0 } as const;
      expect(store.getContextMonitor(HERE)).toMatchObject({ id: 1, active_turn_count: 7, collaboration_id: '' });
      store.upsertContextMonitor({ ...makeScope({ collaboration_id: 'red' }), ...monitor });
      expect(store.getContextMonitor(HERE)!.active_turn_count).toBe(7);
      expect(store.getActiveTurns(HERE).map(({ content }) => content)).toEqual(['The office is in Paris.']);
    });
  });

  it('leaves a summary pending unless a fact, evidence or an audit names it', () => {
    createFileOf200(path);
    withStore((store) => {
      expect(store.listUnextractedWorkingMemory!(HERE, 10).map(({ summary }) => summary)).toEqual(['gave nothing']);
    });
  });

  it('does not claim to know the order of what was written before', () => {
    withStore((store) => say(store, 'old'));
    turnInto510(path);
    at(10);
    withStore((store) => {
      expect(store.getTemporalWatermark('temporal', HERE)!.last_event_id).toBe('1');
      expect(store.resolveCut!(HERE, T0 + 5)).toMatchObject({ eventId: null, undatedThrough: '1', closed: true, exact: false });
      say(store, 'new');
      at(20);
      expect(store.resolveCut!(HERE, T0 + 5)).toMatchObject({ eventId: null, undatedThrough: '1', exact: false });
      expect(store.resolveCut!(HERE, T0 + 10)).toEqual({ eventId: '2', closed: true, exact: true });
      expect(store.resolveCut!(HERE, T0 - 1)).toMatchObject({ eventId: null, undatedThrough: '1', exact: false });
      expect(store.resolveCut!(makeScope({ tenant_id: 'later' }), T0 + 5)).toEqual({ eventId: null, closed: true, exact: true });
    });
  });

  it('finds what 5.1.0 wrote after a file went back to it, and is not exact there', () => {
    withStore((store) => say(store, 'before'));
    inFile(path, (db) => db.exec('UPDATE schema_meta SET schema_version = 22'));
    writtenBy510(T0 + 10);
    writtenBy510(T0 + 20);
    at(30);
    withStore((store) => {
      expect(store.getTemporalWatermark('temporal', HERE)!.last_event_id).toBe('3');
      say(store, 'after');
      at(40);
      expect(store.listMemoryEvents(HERE).events.map(({ event_id }) => event_id)).toEqual(['1', '2', '3', '4']);
      const cuts = [-1, 0, 10, 25, 30].map((second) => store.resolveCut!(HERE, T0 + second));
      expect(cuts.map(({ eventId, undatedThrough, exact }) => [eventId, undatedThrough, exact])).toEqual([
        [null, undefined, true], ['1', '3', false], ['1', '3', false], ['1', '3', false], ['4', undefined, true],
      ]);
      expect(cuts[2].reason).toBeTruthy();
    });
  });
});

/** Every row of a file, without what schemas 23 and 24 added or took away. */
const rowsOf = (file: string): Record<string, unknown[]> =>
  inFile(file, (db) => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
    return Object.fromEntries(
      tables
        .filter((name) => !/^(schema_meta|store_secret|memory_head|belief_.*|word_.*|\w+_words.*|(knowledge_memory|playbooks)_fts.*)$/.test(name))
        .map((name) => [
          name,
          (db.prepare(`SELECT * FROM ${name}`).all() as Array<Record<string, unknown>>).map(
            ({ recorded_at: _1, extracted_at: _2, retired_reason: _3, before_event_id: _4, ...row }) => row,
          ),
        ]),
    );
  });

describe('the rows of a 5.1.0 file', () => {
  const learn = (store: StorageAdapter, fact: string, more = {}) =>
    store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'entity', source: 'manual', confidence: 'high', ...more });
  const summarize = (store: StorageAdapter, summary: string) =>
    store.insertWorkingMemory({
      ...HERE, session_id: 's1', summary, key_entities: [], topic_tags: [], turn_id_start: 1, turn_id_end: 1, turn_count: 1, compaction_trigger: 'manual',
    });

  it('are the same after the upgrade, field by field', () => {
    withStore((store) => {
      const inDefault = makeScope({ collaboration_id: 'default' });
      store.insertTurn({ ...inDefault, session_id: 's1', actor: 'ann', role: 'user', content: 'hello' });
      const [one, two] = [learn(store, 'one', inDefault), learn(store, 'two', { knowledge_state: 'trusted' })];
      store.insertAssociation({
        ...HERE, source_kind: 'knowledge', source_id: one.id, target_kind: 'knowledge', target_id: two.id, association_type: 'related_to', confidence: 0.5,
      });
      store.retireKnowledgeMemory(two.id);
      const item = store.insertWorkItem({ ...inDefault, kind: 'objective', title: 'ship' });
      const ann = { actor_kind: 'human', actor_id: 'ann', system_id: null, display_name: null, metadata: null } as const;
      store.claimWorkItem({ ...inDefault, work_item_id: item.id, actor: ann, visibility_class: 'private' });
      summarize(store, 'said hello');
    });
    turnInto510(path);
    const before = rowsOf(path);
    expect(before.associations).toMatchObject([{ confidence: 0.5 }]);
    withStore(() => undefined);
    expect(rowsOf(path)).toEqual(before);
  });

  it('tell which summaries were read: those that a fact, an evidence row or an audit names', () => {
    withStore((store) => {
      const [byFact, byEvidence, byAudit] = ['fact', 'evidence', 'audit', 'nothing'].map((summary) => summarize(store, summary).id);
      const { id } = learn(store, 'one', { source_working_memory_id: byFact });
      store.insertKnowledgeEvidence({
        ...HERE, knowledge_memory_id: id, working_memory_id: byEvidence, source_type: 'working_memory_summary', support_polarity: 'supports', excerpt: 'one',
      });
      store.insertKnowledgeMemoryAudit({
        ...HERE, working_memory_id: byAudit, fact: 'one', fact_type: 'entity', confidence: 'high', decision: 'duplicate',
      });
    });
    turnInto510(path);
    const pending = (store: StorageAdapter) => store.listUnextractedWorkingMemory!(HERE, 10).map(({ summary }) => summary);
    withStore((store) => expect(pending(store)).toEqual(['nothing']));
    // Asking leaves the long work to the first write, after which the answer is the same.
    expect(inFile(path, lacksLateChanges)).toBe(true);
    withStore((store) => {
      learn(store, 'two');
      expect(pending(store)).toEqual(['nothing']);
    });
    expect(inFile(path, lacksLateChanges)).toBe(false);
  });
});

describe('the secret that a store signs its exports with', () => {
  const secretIn = (file: string) => inFile(file, (db) => db.prepare('SELECT secret FROM store_secret').pluck().get() as Buffer);
  const signed = () => withStore((store) => store.sign!(HERE, ['1 words']));

  it('is made by the upgrade, for each file its own, and stays when the file is opened again', () => {
    createFileOf200(path);
    const first = signed();
    expect(first![0]).toMatch(/^[\da-f]{32}$/);
    expect(secretIn(path)).toHaveLength(32);
    expect(signed()).toEqual(first);
    turnInto510(path);
    expect(signed()).not.toEqual(first);
    // Stamped back for 5.1.0, as the guide says, and opened by this version again.
    const kept = signed();
    inFile(path, (db) => db.exec('UPDATE schema_meta SET schema_version = 22'));
    expect(signed()).toEqual(kept);
  });

  it('stays in a copy of the file, where an id may be gone or be that of another fact by now', async () => {
    const within = async <T>(scope_id: string, run: (memory: MemoryManager) => Promise<T>) => {
      const memory = createMemory({ path, scope: { ...HERE, scope_id }, extractor: 'regex', summarizer: 'extractive' });
      const done = await run(memory);
      await memory.close();
      return done;
    };
    const teach = (fact: string) => within('from', (memory) => memory.learnFact(fact, 'reference'));
    await teach('The office is in Paris.');
    const copy = readFileSync(path);
    await teach('The port of Beacon is 80.');
    const { files } = await within('from', (memory) => memory.exportAsMarkdown({ groupBy: 'flat' }));
    const back = async (id: string, fact?: string) => {
      for (const end of ['-wal', '-shm']) rmSync(path + end, { force: true });
      writeFileSync(path, copy);
      if (fact) await teach(fact);
      return within(id, async (memory) => {
        const { knowledge } = await memory.ingestDocument(files.get('all.md')!, { title: 'late' });
        const told = await Promise.all(
          knowledge.map(async (row) => [row.fact, (await memory.belief.why({ kind: 'fact', id: row.id })).unseen]),
        );
        return told.sort();
      });
    };
    const told = [['The office is in Paris.', 1], ['The port of Beacon is 80.', 0]];
    expect(await back('gone')).toEqual(told);
    expect(await back('another', 'The salary of Mira is 91000.')).toEqual(told);
    expect(await back('almost', 'The port of Beacon is 8')).toEqual(told);
  });

  it.each([
    ['is missing in a file that an unreleased build has stamped', 'DROP TABLE store_secret'],
    ['is gone from a file whose tables were all emptied', 'DELETE FROM store_secret'],
  ])('%s, which then signs nothing', async (_, sql) => {
    withStore(() => undefined);
    inFile(path, (db) => db.exec(sql));
    expect(signed()).toBeNull();
    const memory = createMemory({ path, scope: HERE });
    await memory.learnFact('The office is in Paris.', 'reference');
    const { files } = await memory.exportAsMarkdown({ groupBy: 'flat' });
    expect(files.get('all.md')).toContain('- The office is in Paris.\n');
    await memory.close();
  });
});

it('a file of schema 24 answers from the open on, and keeps a summary pending that was half read', () => {
  const learn = (store: StorageAdapter, fact: string, source?: number) =>
    store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'entity', source: 'manual', confidence: 'high', source_working_memory_id: source });
  const seen = (store: StorageAdapter) => ({
    turns: store.getActiveTurns(HERE).map(({ content }) => content),
    facts: store.searchKnowledge(HERE, 'Paris').map(({ item }) => item.fact),
    said: store.searchTurns(HERE, 'Paris').map(({ item }) => item.content),
    pending: store.listUnextractedWorkingMemory!(HERE, 10).map(({ summary }) => summary),
  });
  const before = withStore((store) => {
    say(store, 'We are in Paris.');
    const { id } = store.insertWorkingMemory({
      ...HERE, session_id: 's1', summary: 'half read', key_entities: [], topic_tags: [], turn_id_start: 1, turn_id_end: 1, turn_count: 1, compaction_trigger: 'manual',
    });
    learn(store, 'The office is in Paris.', id);
    return seen(store);
  });
  expect(before).toEqual({ turns: ['We are in Paris.'], facts: ['The office is in Paris.'], said: ['We are in Paris.'], pending: ['half read'] });
  turnInto24(path);
  // Its facts have their nodes, so there is nothing to adopt again.
  const cursors = () => inFile(path, (db) => db.prepare('SELECT upgrade_cursor FROM memory_head').pluck().all());
  const adopted = inFile(path, (db) => db.exec("UPDATE memory_head SET upgrade_cursor = 'done 1'")) && cursors();
  withStore((store) => {
    expect(cursors()).toEqual(adopted);
    expect(seen(store)).toEqual(before);
    expect(inFile(path, lacksLateChanges)).toBe(true);
    learn(store, 'The shop is in Rome.');
    expect(inFile(path, lacksLateChanges)).toBe(false);
    expect(seen(store)).toEqual(before);
  });
});

describe('text with a NUL that 5.1.0 stored', () => {
  /** The '|' of every turn and fact becomes a NUL, as only an older version wrote it. */
  function agedStore(fill: (store: StorageAdapter) => void): StorageAdapter {
    withStore(fill);
    inFile(path, (db) =>
      db.exec(`UPDATE turns SET content = replace(content, '|', char(0)); UPDATE knowledge_memory SET fact = replace(fact, '|', char(0));`),
    );
    turnInto510(path);
    return createSQLiteAdapter(path);
  }
  const open = (adapter: StorageAdapter) =>
    createMemory({ adapter, scope: HERE, sessionId: 's1', autoCompact: false, embeddingGenerator: false });
  const factsOf = (store: StorageAdapter) => store.getActiveKnowledgeMemory(HERE).map(({ fact }) => fact);

  it('does not stop the learning', async () => {
    const filler = ' Unrelated filler sentence about the weather and lunch.'.repeat(12);
    const store = agedStore((fresh) => {
      for (let i = 1; i < 30; i += 1) say(fresh, `We decided to use tool number ${i} for service ${i}.${filler}`);
      say(fresh, `We decided to use Redis| for the cache.${filler}`);
      for (let i = 30; i < 40; i += 1) say(fresh, `We decided to use tool number ${i} for service ${i}.${filler}`);
    });
    const memory = open(store);
    await memory.forceCompact();
    const first = factsOf(store);
    expect(first.join()).toContain('use Redis for the cache');
    expect(first.length).toBeGreaterThan(1);
    for (let i = 0; i < 40; i += 1) await memory.processTurn('user', `We decided to use library ${i} for module ${i}.${filler}`);
    await memory.forceCompact();
    expect(factsOf(store).length).toBeGreaterThan(first.length);
    await memory.close();
  });

  it('is left out of what is made from it: promoted answers, documents, bundles and conclusions', async () => {
    let answer = 0;
    const store = agedStore((fresh) => {
      answer = fresh.insertTurn({ ...HERE, session_id: 's1', actor: 'bot', role: 'assistant', content: 'We decided to use Kafka| for events.' }).id;
      fresh.insertKnowledgeMemory({ ...HERE, fact: 'the office is in| Paris', fact_type: 'entity', source: 'manual', confidence: 'high' });
    });
    expect(factsOf(store)).toEqual(['the office is in\0 Paris']);
    const [original] = store.getActiveKnowledgeMemory(HERE);

    const copy = createSQLiteAdapter(':memory:');
    importBundle(copy, exportBundle(store, 'all', { scope: HERE }).bundle, { targetScope: HERE, conflictResolution: 'skip' });
    expect(factsOf(copy)).toEqual(['the office is in Paris']);
    copy.close();

    registerDerivationHandler('echo', ({ activeKnowledge }) =>
      activeKnowledge.map(({ fact, id }) => ({ type: 'echo', content: fact, confidence: 1, rationale: 'r', sourceKnowledgeIds: [id] }) as never));
    derive({ newFacts: [], patternsFound: [] } as never, store.getActiveKnowledgeMemory(HERE), { outputTypes: ['echo'] }, { adapter: store, scope: HERE });
    unregisterDerivationHandler('echo');

    const memory = open(store);
    await memory.curation.promoteResponse(answer);
    await memory.curation.ingestDocument('We decided to use Redis\0 for the cache.', { title: 'notes' });
    // Newer records sort first on ties. Only the original id may retain the NUL.
    const active = store.getActiveKnowledgeMemory(HERE);
    expect(active.filter(({ id }) => id === original.id)).toMatchObject([
      { fact: 'the office is in\0 Paris' },
    ]);
    const made = active.filter(({ id }) => id !== original.id).map(({ fact }) => fact);
    expect(made).toEqual(expect.arrayContaining(['the office is in Paris', 'We decided to use Kafka for events.', 'We decided to use Redis for the cache.']));
    expect(made.join()).not.toContain('\0');
    await memory.close();
  });
});

describe('the time an event was recorded', () => {
  it('never runs backwards when the clock does, and each tenant has its own', () => {
    withStore((store) => {
      say(store, 'one');
      at(-60);
      say(store, 'two');
      store.insertTurn({ ...makeScope({ tenant_id: 'other' }), session_id: 's1', actor: 'ann', role: 'user', content: 'three' });
      expect(store.listMemoryEvents(HERE).events.map(({ recorded_at }) => recorded_at)).toEqual([T0, T0]);
      expect(store.listMemoryEvents(makeScope({ tenant_id: 'other' })).events[0].recorded_at).toBe(T0 - 60);
    });
  });

  it('dates the watermark, so that a backdated event does not move a snapshot back', () => {
    withStore((store) => {
      store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content: 'imported', created_at: 1_000 });
      expect(store.getTemporalWatermark()!.updated_at).toBe(T0);
    });
  });
});
