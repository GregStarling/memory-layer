/** Attacks that succeeded against the SQLite adapter of 5.1.0. Each title starts with the id of the attack. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import type { ActorRef } from '../../contracts/coordination.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { createMemory } from '../../composition/quick.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import { runMaintenance } from '../../core/maintenance.js';
import { createMemoryManager } from '../../core/manager.js';
import { foldTemporalState } from '../helpers/fold.js';
import { createExtractiveSummarizer } from '../../summarizers/extractive.js';
import { createFileOf200 } from '../sqlite-old-files.js';
import { makeScope } from '../test-helpers.js';

const HERE = makeScope();
const ANN: ActorRef = { actor_kind: 'agent', actor_id: 'ann', system_id: 'assistant', display_name: 'Ann', metadata: { team: 'red' } };

let directory: string;
let path: string;
let store: StorageAdapter;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sqlite-counterexamples-'));
  path = join(directory, 'memory.db');
  store = createSQLiteAdapter(path);
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

const learn = (fact: string): KnowledgeMemory =>
  store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'entity', knowledge_state: 'trusted', source: 'manual', confidence: 'high' });
const eventsOf = () => store.listMemoryEvents(HERE, { limit: 500 }).events;

/** A second connection that writes at once or not at all, as another process would. */
function writeFromOutside(sql: string): void {
  const other = new Database(path, { timeout: 0 });
  try {
    other.exec(sql);
  } catch (error) {
    if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error;
  } finally {
    other.close();
  }
}

/** Calls `act` once, right before a statement that matches is prepared. */
function beforeStatement(pattern: RegExp, act: () => void): void {
  const { prepare } = Database.prototype;
  let waiting = true;
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
    if (waiting && pattern.test(sql)) {
      waiting = false;
      act();
    }
    return prepare.call(this, sql);
  } as typeof prepare);
}

const OUTSIDE_WRITE = "UPDATE projection_watermarks SET metadata = '{}'";

describe('two processes, one file', () => {
  it('CONC-15 a question survives a write of another process between its read and its write', async () => {
    learn('the office is in Paris');
    const manager = createMemoryManager({
      adapter: store, scope: HERE, sessionId: 's1', summarizer: createExtractiveSummarizer(), autoCompact: false, closeAdapter: false,
    });
    beforeStatement(/UPDATE knowledge_memory/, () => writeFromOutside(OUTSIDE_WRITE));
    const context = await manager.getContext('office');
    expect(context.relevantKnowledge.map(({ fact }) => fact)).toEqual(['the office is in Paris']);
  });

  it('Q-C3 a transaction that reads first can still write', () => {
    store.transaction(() => {
      store.getActiveKnowledgeMemory(HERE);
      writeFromOutside(OUTSIDE_WRITE);
      learn('written after a read');
    });
    expect(store.getActiveKnowledgeMemory(HERE)).toHaveLength(1);
  });

  it('CONC-16 a new file opens while another process is still creating it', async () => {
    const shared = join(directory, 'new.db');
    const creator = spawn(process.execPath, ['-e', `
      const Database = require(${JSON.stringify(createRequire(import.meta.url).resolve('better-sqlite3'))});
      const db = new Database(${JSON.stringify(shared)});
      db.exec('BEGIN IMMEDIATE; CREATE TABLE theirs (id INTEGER)');
      console.log('locked');
      setTimeout(() => db.exec('COMMIT'), 300);
    `]);
    await once(creator.stdout, 'data');
    const second = createSQLiteAdapter(shared);
    expect(second.getActiveTurns(HERE)).toEqual([]);
    second.close();
  });

  it('CONC-17 an update records what it replaced, also when another process wrote just before', () => {
    const { id } = learn('the office is in Paris');
    const { transaction } = Database.prototype;
    vi.spyOn(Database.prototype, 'transaction').mockImplementationOnce(function (this: Database.Database, body: never) {
      writeFromOutside(`UPDATE knowledge_memory SET trust_score = 0.25 WHERE id = ${id}`);
      return transaction.call(this, body);
    } as never);
    store.updateKnowledgeMemory(id, { trust_score: 0.75 });
    expect(eventsOf().at(-1)!.payload.before).toMatchObject({ trust_score: 0.25 });
  });

  it('CONC-19 an event and the end of the log are written together or not at all', () => {
    beforeStatement(/INSERT INTO projection_watermarks/, () => {
      throw new Error('killed');
    });
    const event = { ...HERE, workspace_id: 'default', collaboration_id: '', entity_kind: 'turn', entity_id: '1', event_type: 'turn.created', payload: {} } as const;
    expect(() => store.insertMemoryEvent(event)).toThrow('killed');
    expect(eventsOf()).toEqual([]);
  });
});

describe('opening a file', () => {
  it('CONC-27 a second opening changes neither a confidence of 0.5 nor the columns', () => {
    const { id } = learn('the office is in Paris');
    const link = store.insertAssociation({
      ...HERE, source_kind: 'knowledge', source_id: id, target_kind: 'knowledge', target_id: id, association_type: 'related_to', confidence: 0.5,
    });
    const columns = (): unknown => {
      const db = new Database(path, { readonly: true });
      try {
        return db.pragma('table_info(associations)');
      } finally {
        db.close();
      }
    };
    const before = columns();
    store.close();
    store = createSQLiteAdapter(path);
    expect(store.getAssociationById(link.id)!.confidence).toBe(0.5);
    expect(columns()).toEqual(before);
  });

  it('Q-C23 a file that is up to date is not written to, and opens when it is read-only', () => {
    learn('the office is in Paris');
    store.close();
    const before = readFileSync(path);
    createSQLiteAdapter(path).close();
    expect(readFileSync(path).equals(before)).toBe(true);
    chmodSync(path, 0o444);
    store = createSQLiteAdapter(path);
    expect(store.getActiveKnowledgeMemory(HERE)).toHaveLength(1);
  });

  it('TRUST-18 a file of 2.0.0 opens, and none of its facts is trusted because nobody said so', () => {
    const old = join(directory, 'old.db');
    createFileOf200(old);
    const opened = createSQLiteAdapter(old);
    const facts = opened.getActiveKnowledgeMemory(HERE);
    opened.close();
    expect(facts.map(({ fact, knowledge_state }) => [fact, knowledge_state])).toEqual([['the office is in Paris', 'provisional']]);
  });

  it('TRUST-18 maintenance does not put the facts of such a file away for their age', async () => {
    const old = join(directory, 'old.db');
    createFileOf200(old);
    const opened = createSQLiteAdapter(old);
    const guess = opened.insertKnowledgeMemory({ ...HERE, fact: 'maybe a new guess', fact_type: 'entity', source: 'manual', confidence: 'low', knowledge_state: 'provisional' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 365 * 86_400_000);
    const { retiredKnowledgeIds } = await runMaintenance(wrapSyncAdapter(opened), HERE);
    expect(retiredKnowledgeIds).toEqual([guess.id]);
    const memory = createMemory({ adapter: opened, scope: HERE, sessionId: 's1', autoCompact: false, embeddingGenerator: false });
    for (let pass = 0; pass < 3; pass += 1) await memory.runMaintenance();
    // Ann had said it, in a chat that maintenance now reads.
    expect(opened.getActiveKnowledgeMemory(HERE).map(({ fact, knowledge_state }) => [fact, knowledge_state])).toEqual([['the office is in Paris', 'trusted']]);
    opened.close();
  });
});

describe('what is stored', () => {
  it('Q-C8 a collaboration that is called default keeps its name', () => {
    const scope = makeScope({ collaboration_id: 'default' });
    const turn = store.insertTurn({ ...scope, session_id: 's1', actor: 'ann', role: 'user', content: 'hello' });
    expect(turn.collaboration_id).toBe('default');
    expect(store.getActiveTurns(turn)).toEqual([turn]);
  });

  it('Q-C15 the claims and handoffs of a deleted work item leave the log, too', () => {
    const item = store.insertWorkItem({ ...HERE, kind: 'objective', title: 'ship' });
    store.claimWorkItem({ ...HERE, work_item_id: item.id, actor: ANN, visibility_class: 'private' });
    store.createHandoff({ ...HERE, work_item_id: item.id, from_actor: ANN, to_actor: ANN, summary: 'yours', visibility_class: 'private' });
    store.deleteWorkItem(item.id);
    expect(store.listWorkClaims(HERE)).toEqual([]);
    expect(foldTemporalState(eventsOf())).toMatchObject({ workItems: [], workClaims: [], handoffs: [] });
  });

  it('Q-C17 every field that 5.1.0 dropped reads back as it was given', () => {
    const { id } = learn('the office is in Paris');
    const link = store.insertAssociation({
      ...HERE, visibility_class: 'workspace', source_kind: 'knowledge', source_id: id, target_kind: 'knowledge', target_id: id, association_type: 'related_to',
    });
    expect(store.getAssociationById(link.id)!.visibility_class).toBe('workspace');

    const state = {
      ...HERE, workspace_id: 'default', collaboration_id: '', session_id: 's1', currentObjective: 'ship', blockers: ['b'], assumptions: ['a'],
      pendingDecisions: ['p'], activeTools: ['t'], recentOutputs: ['r'], updatedAt: 1_700_000_000, source_event_id: '1',
    };
    store.upsertSessionState(state);
    expect(store.getSessionState(HERE, 's1')).toEqual(state);

    const summary = store.insertWorkingMemory({
      ...HERE, session_id: 's1', summary: 'forever', key_entities: [], topic_tags: [], turn_id_start: 1, turn_id_end: 1, turn_count: 1,
      compaction_trigger: 'manual', expires_at: null,
    });
    expect(store.getWorkingMemoryById(summary.id)!.expires_at).toBeNull();

    const monitor = { ...HERE, compaction_state: 'idle', active_turn_count: 1, active_token_estimate: 1, compaction_score: 0 } as const;
    store.upsertContextMonitor({ ...monitor, last_compaction_at: 1_700_000_000 });
    store.upsertContextMonitor(monitor);
    expect(store.getContextMonitor(HERE)!.last_compaction_at).toBe(1_700_000_000);
  });

  it('Q-C20 more facts than SQLite has variables are touched at once', () => {
    const ids = store.transaction(() => Array.from({ length: 2_000 }, (_, i) => learn(`fact ${i}`).id));
    store.touchKnowledgeMemories(ids);
    expect(store.getActiveKnowledgeMemory(HERE).every(({ access_count }) => access_count === 2)).toBe(true);
  });

  it('Q-C24 a second retirement changes nothing, and facts cannot supersede each other', () => {
    const [first, second, third] = [learn('one'), learn('two'), learn('three')];
    store.retireKnowledgeMemory(third.id, 1_700_000_000);
    const events = eventsOf().length;
    store.retireKnowledgeMemory(third.id, 1_700_000_500, { reason: 'maintenance' });
    expect(store.getKnowledgeMemoryById(third.id)).toMatchObject({ retired_at: 1_700_000_000, retired_reason: 'caller' });
    expect(eventsOf()).toHaveLength(events);

    store.supersedeKnowledgeMemory(first.id, second.id);
    expect(() => store.supersedeKnowledgeMemory(second.id, first.id)).toThrow('loop');
    expect(() => store.supersedeKnowledgeMemory(second.id, second.id)).toThrow('loop');
    expect(store.getActiveKnowledgeMemory(HERE).map(({ fact }) => fact)).toEqual(['two']);
  });

  describe('what another tenant stores', () => {
    const THERE = makeScope({ tenant_id: 'neighbour' });
    const theyLearn = (fact: string) =>
      store.insertKnowledgeMemory({ ...THERE, fact, fact_type: 'entity', knowledge_state: 'trusted', source: 'manual', confidence: 'high' });
    const say = (scope: typeof HERE, content: string) =>
      store.insertTurn({ ...scope, session_id: 's1', actor: 'ann', role: 'user', content });
    const ranks = () => store.searchKnowledge(HERE, 'alpha beta').map(({ item, rank }) => [item.fact, rank]);

    it('TENANT-T1 neither reorders nor replaces what a search finds', () => {
      learn('alpha one');
      learn('beta two');
      const alone = ranks();
      for (const fact of ['alpha', 'alpha beta', 'one two']) {
        theyLearn(fact);
        expect(ranks()).toEqual(alone);
      }
      expect(store.searchKnowledge(HERE, 'alpha beta', { limit: 1 })[0].item.fact).toBe('alpha one');
    });

    it('TENANT-T2 does not show in the ranks of turns, so that nobody can ask for its words', () => {
      const guesses = ['zephyr', 'mercury', 'insulin', 'quartz'];
      for (const word of ['zephyr', 'insulin']) say(THERE, `a private matter about ${word}`);
      for (const word of guesses) say(HERE, `${word} q`);
      const found = guesses.map((word) => store.searchTurns(HERE, word)[0].rank);
      expect(new Set(found).size).toBe(1);
    });

    it('TENANT-T14 is not read by a search', () => {
      learn('common note');
      store.transaction(() => Array.from({ length: 200 }, (_, i) => theyLearn(`common filler ${i}`)));
      const matches: string[] = [];
      const statement = Object.getPrototypeOf(new Database(':memory:').prepare('SELECT 1')) as Record<'iterate', (...args: unknown[]) => unknown>;
      const { iterate } = statement;
      vi.spyOn(statement, 'iterate').mockImplementation(
        function (this: unknown, ...args) {
          matches.push(String(args.at(-1)));
          return iterate.apply(this, args);
        },
      );
      expect(store.searchKnowledge(HERE, 'common')).toHaveLength(1);
      vi.restoreAllMocks();
      const mine = new Database(path)
        .prepare("SELECT shelf FROM word_shelf WHERE kind = 'fact' AND json_extract(name, '$[1]') = ?")
        .pluck()
        .all(HERE.tenant_id);
      expect(matches).toEqual([`("${mine[0]}_1_common")`]);
    });
  });
});
