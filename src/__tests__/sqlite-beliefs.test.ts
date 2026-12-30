/**
 * The belief rows of the SQLite store: what the tables refuse, how the facts of an older
 * file get their nodes, and what a retirement by a caller means. That the store answers
 * programs as the map of the engine does is a law in property/belief-store.test.ts.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { OPERATOR } from '../contracts/belief.js';
import type { Principal, SourceInput, StoreRequest } from '../contracts/belief.js';
import { ResourceNotFoundError } from '../contracts/errors.js';
import type { Statement } from '../contracts/statement.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { admit, derive } from '../core/belief/admit.js';
import { aboutNode, addRuling, commit, open } from '../core/belief/commit.js';
import { Graph } from '../core/belief/graph.js';
import { runMaintenance } from '../core/maintenance.js';
import { legacyReceipts } from './helpers/legacy-receipts.js';
import { turnInto23, turnInto24, turnInto510 } from './sqlite-old-files.js';
import { makeScope } from './test-helpers.js';

const HERE = makeScope();
const NOW = 1_798_100_000;
type Row = Record<string, unknown>;

let directory: string;
let path: string;
let store: StorageAdapter;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sqlite-beliefs-'));
  path = join(directory, 'memory.db');
  vi.useFakeTimers({ now: NOW * 1000, toFake: ['Date'] });
  store = createSQLiteAdapter(path);
});
afterEach(() => {
  store.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const wait = (seconds: number): unknown => vi.setSystemTime(Date.now() + seconds * 1000);

function inFile<T>(use: (db: Database.Database) => T): T {
  const db = new Database(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}
const rowsOf = (table: string): Row[] => inFile((db) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Row[]);

/** Opens the file again, after an older version had it. */
function reopen(change: () => void = () => undefined): void {
  store.close();
  change();
  store = createSQLiteAdapter(path);
}

const learn = (fact: string, more: Partial<KnowledgeMemory> = {}): KnowledgeMemory =>
  store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'entity', source: 'manual', confidence: 'high', ...more });
const factOf = (id: number): KnowledgeMemory => store.getKnowledgeMemoryById(id)!;
const texts = (): string[] => store.getActiveKnowledgeMemory(HERE).map(({ fact }) => fact);

/** A program that only settles, as the next commit of any kind would. */
const settle = (scope = HERE): void =>
  store.runBeliefProgram!(function* () {
    yield* commit(yield* open(scope));
  }, scope);
const wrongNodes = (scope = HERE): unknown[] => store.runBeliefProgram!(() => new Graph().rebuild(100), scope);

const ANN: Principal = { id: 'ann', voice: 'person' };
const MODEL: Principal = { id: 'assistant', voice: 'model' };
function hear(fact: string, statement: SourceInput | Statement, principal: Principal) {
  const claim = { ...HERE, fact, fact_type: 'entity', source: 'user_stated', confidence: 'high' } as const;
  return store.runBeliefProgram!(() => admit({ scope: HERE, principal, statement, claim, role: 'for' }), HERE);
}
/** What was said in a turn, whenever it is read. */
const inTurn = (turn: number, by: Principal, saidAt: number): SourceInput => ({
  ref: { kind: 'turn', id: turn, start: 0, end: 20 }, origin: by.id, voice: by.voice, occasion: null, stance: 'asserted', saidAt,
});
const taught = (by: Principal): SourceInput => ({ ref: null, origin: by.id, voice: by.voice, occasion: null, stance: 'asserted', saidAt: null });

it('bulk ruling lookup matches the belief program before and after each tenant first rules', () => {
  const other = { ...HERE, tenant_id: 'other' };
  const scopes = [HERE, other];
  const keys = ['office', 'the office is in paris', 'ruling:1', 'ruling:2', 'fact:1', 'fact:2'];
  const compare = () => {
    const all = rowsOf('belief_ruling');
    for (const scope of scopes) {
      for (let mask = 0; mask < 1 << keys.length; mask++) {
        const subset = keys.filter((_, bit) => mask & (1 << bit));
        const query = { op: 'rulings' as const, keys: [...subset, ...subset, 'missing'] };
        const matching = all.filter(({ tenant_id, ruling_id, ref_kind, ref_id, claim_key, slot_key }) =>
          tenant_id === scope.tenant_id &&
          [`ruling:${ruling_id}`, `${ref_kind}:${ref_id}`, claim_key, slot_key].some(
            (key) => typeof key === 'string' && subset.includes(key),
          ),
        );
        const found = store.findRulings!(scope, query.keys);
        expect(found.map((row) => row.ruling_id)).toEqual(matching.map((row) => row.ruling_id));
        expect(found).toStrictEqual(store.readBeliefs!(query, scope));
      }
    }
  };
  compare();
  for (const scope of scopes) {
    const { id } = learn('the office is in Paris', { ...scope, slot_key: 'office', fact_value: 'Paris' });
    settle(scope);
    store.retireKnowledgeMemory(id, NOW + 1);
    expect(store.findRulings!(scope, [`fact:${id}`])).toHaveLength(1);
    compare();
  }
});

it('adds answer tracking to schema 25 and keeps every receipt and notice', async () => {
  await legacyReceipts(wrapSyncAdapter(store), () => rowsOf('belief_notice'), (first) => {
    reopen(() => {
      if (!first) return;
      expect(rowsOf('schema_meta')[0].schema_version).toBe(25);
      inFile((db) => db.exec('ALTER TABLE belief_receipt DROP COLUMN seen_digest'));
    });
    return wrapSyncAdapter(store);
  });
});

it('judges a claim anew once somebody rules on it in the same change', () => {
  const { row } = hear('the office is in Paris', taught(ANN), ANN);
  const bindings = store.runBeliefProgram!(function* () {
    const draft = yield* open(HERE);
    const [claim] = yield* draft.graph.find('ref', [`fact:${row!.id}`]);
    const before = (yield* draft.graph.review([claim]))[0].length;
    const about = { ...aboutNode(claim, HERE), reason: 'no', home_scope: draft.scope };
    addRuling(draft, ANN, { ...about, act: 'reject' });
    return [before, (yield* draft.graph.review([claim]))[0].length];
  }, HERE);
  expect(bindings).toEqual([0, 1]);
});

describe('the tables', () => {
  beforeEach(() => {
    hear('the office is in Paris', taught(ANN), ANN);
    const other = makeScope({ tenant_id: 'other' });
    store.insertKnowledgeMemory({ ...other, fact: 'ships weekly', fact_type: 'entity', source: 'manual', confidence: 'high' });
    settle(other);
    store.retireKnowledgeMemory(1);
  });

  /** Inserts the first claim again, with some columns changed. */
  const claimWith = (columns: Row): string => {
    const names = Object.keys(rowsOf('belief_node')[0]);
    const values = names.map((name) => (name in columns ? JSON.stringify(columns[name]).replace(/"/g, "'") : name));
    return `INSERT INTO belief_node (${names}) SELECT ${values} FROM belief_node WHERE kind = 'claim' AND tenant_id = 'acme' LIMIT 1`;
  };

  it.each([
    ['the same claim node twice', () => claimWith({ node_id: 99 }), /UNIQUE/],
    ['a trusted node without a voice', () => claimWith({ node_id: 99, ref_id: 99, standing: 'trusted', voices: 0, authority: 0 }), /CHECK/],
    ['a node made trusted without a voice', () => "UPDATE belief_node SET standing = 'trusted', voices = 1, authority = 0", /CHECK/],
    ['an input of another tenant', () => "INSERT INTO belief_input SELECT 'acme', 1, node_id FROM belief_node WHERE tenant_id = 'other' LIMIT 1", /FOREIGN KEY/],
    ['a support of another tenant', () => "INSERT INTO belief_support SELECT 99, 'acme', node_id, 1, 'for', NULL FROM belief_node WHERE tenant_id = 'other' LIMIT 1", /FOREIGN KEY/],
    ['an edited event', () => "UPDATE memory_event_log SET payload = '{}'", /append-only/],
    ['an event that is given another time', () => 'UPDATE memory_event_log SET recorded_at = 1', /append-only/],
    ['a deleted event', () => 'DELETE FROM memory_event_log', /append-only/],
    ['a node about something else', () => 'UPDATE belief_node SET ref_id = 7', /append-only/],
    ['a deleted ruling', () => 'DELETE FROM belief_ruling', /append-only/],
    ['a ruling that says something else', () => "UPDATE belief_ruling SET act = 'restore'", /append-only/],
  ])('refuse %s', (_what, sql, reason) => {
    expect(() => inFile((db) => db.exec(sql()))).toThrow(reason);
  });

  it('take a new node, a new standing and the settling of a ruling', () => {
    inFile((db) => {
      expect(db.prepare(claimWith({ node_id: 99, ref_id: 99, standing: 'trusted', voices: 0, authority: 1 })).run().changes).toBe(1);
      expect(db.prepare("UPDATE belief_node SET standing = 'disputed' WHERE node_id = 99").run().changes).toBe(1);
      expect(db.prepare('UPDATE belief_ruling SET settled = 1').run().changes).toBeGreaterThan(0);
    });
  });
});

describe('the facts of an older file', () => {
  const fixture = gunzipSync(readFileSync(new URL('upgrade/fixtures/5.1.0.db.gz', import.meta.url)));
  const TENANTS = ['acme', 'globex'].map((tenant_id) => ({ ...HERE, tenant_id, system_id: 'support', scope_id: 'billing' }));
  /** Many more facts than one write takes in: a derived fact is among the last. */
  const grown = (): void =>
    inFile((db) => {
      const copy = (table: string, key: string, columns: Row, from: string, times: number): void => {
        const names = (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(({ name }) => name).filter((name) => name !== key);
        const values = names.map((name) => columns[name] ?? name);
        db.exec(`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${times})
          INSERT INTO ${table} (${names}) SELECT ${values} FROM n CROSS JOIN ${table} WHERE ${from}`);
      };
      copy('knowledge_memory', 'id', { fact: "fact || ' ' || (i / 2)" }, 'id = 8', 450);
      copy('knowledge_memory', 'id', { fact: "'All of it holds.'", fact_subject: "'derived:sum'", tags: `'["derived:sum"]'`, source_turn_ids: "'[4, 100, 9999]'" }, 'id = 8', 1);
    });
  const factRows = (): Row[] => rowsOf('knowledge_memory').map(({ retired_reason: _, ...row }) => row);
  const everything = (): Row =>
    Object.fromEntries(
      ['knowledge_memory', 'memory_event_log', 'memory_head', 'belief_node', 'belief_support', 'belief_input', 'belief_ruling'].map((table) => [table, rowsOf(table)]),
    );
  const start = (grow = false): void =>
    reopen(() => {
      for (const file of ['', '-wal', '-shm']) rmSync(path + file, { force: true });
      writeFileSync(path, fixture);
      if (grow) grown();
    });
  const say = (scope = TENANTS[0]): unknown => store.insertTurn({ ...scope, session_id: 's1', actor: 'ann', role: 'user', content: 'hello' });

  it('keep every value they had when they get their nodes, after maintenance too, and a rebuild agrees', async () => {
    start();
    const before = factRows();
    expect(before.filter(({ fact, tenant_id }) => fact === 'Releases are cut on Thursdays.' && tenant_id === 'acme').map((row) => row.knowledge_state)).toEqual(['trusted', 'provisional']);
    TENANTS.forEach(settle);
    expect(factRows()).toEqual(before);
    expect(rowsOf('belief_node').filter(({ kind }) => kind === 'claim')).toHaveLength(before.length);

    for (const scope of TENANTS) await runMaintenance(wrapSyncAdapter(store), scope);
    const kept = factRows();
    const held = ({ id, knowledge_state, trust_score }: Row): Row => ({ id, knowledge_state, trust_score });
    expect(kept.map(held)).toEqual(before.map(held));
    TENANTS.forEach(settle);
    expect(factRows()).toEqual(kept);
    expect(TENANTS.flatMap((scope) => wrongNodes(scope))).toEqual([]);
  });

  it('get them a batch with each write, and the same ones if the process dies in any of these', () => {
    const writes = 4;
    const run = (dies: number | null): Row => {
      start(true);
      for (let i = 0; i < writes; i += 1) {
        if (i === dies) {
          const statement = inFile((db) => Object.getPrototypeOf(db.prepare('SELECT 1')) as Database.Statement);
          const real = statement.run;
          const killed = vi.spyOn(statement, 'run').mockImplementation(function (this: Database.Statement, ...values) {
            if (this.source.includes('upgrade_cursor = ?')) throw new Error('killed');
            return real.apply(this, values);
          });
          expect(() => say()).toThrow('killed');
          killed.mockRestore();
          reopen();
        }
        say();
      }
      return everything();
    };
    const cursors: unknown[] = [];
    start(true);
    for (let i = 0; i < writes; i += 1) {
      say();
      cursors.push((rowsOf('memory_head')[0] ?? {}).upgrade_cursor);
    }
    expect(cursors.map((cursor) => String(cursor).split(' ')[0])).toEqual(['facts', 'facts', 'done', 'done']);
    const expected = run(null);
    const adopted = (expected.belief_node as Row[]).filter(({ kind, tenant_id }) => kind === 'claim' && tenant_id === 'acme');
    expect(adopted).toHaveLength((expected.knowledge_memory as Row[]).filter(({ tenant_id }) => tenant_id === 'acme').length);
    for (const dies of [0, 1, 2]) expect(run(dies), `killed in write ${dies}`).toEqual(expected);
  }, 60_000);

  it('rest on the facts they were derived from, and show the turns that were counted for them', () => {
    start(true);
    settle(TENANTS[0]);
    const nodes = new Map(rowsOf('belief_node').map((node) => [node.node_id, node]));
    const inputsOf = (id: unknown, role: string): string[] => {
      const claim = [...nodes.values()].find((node) => node.kind === 'claim' && node.ref_id === id)!;
      const supports = rowsOf('belief_support').filter((support) => support.out_node === claim.node_id && support.role === role).map((support) => support.support_id);
      return rowsOf('belief_input').filter((input) => supports.includes(input.support_id)).map((input) => nodes.get(input.in_node)!).map((node) => `${node.kind} ${node.ref_kind} ${node.ref_id}`);
    };
    const [derived] = rowsOf('knowledge_memory').filter(({ fact }) => fact === 'All of it holds.');
    expect(inputsOf(derived.id, 'for')).toEqual([`source fact ${derived.id}`, 'claim fact 4', 'claim fact 100']);
    const [seen] = rowsOf('knowledge_evidence').filter((row) => row.turn_id !== null && row.knowledge_memory_id !== null && row.tenant_id === 'acme');
    expect(inputsOf(seen.knowledge_memory_id, 'noted')).toContain(`source turn ${seen.turn_id}`);
    expect(wrongNodes(TENANTS[0])).toEqual([]);

    // So a correction of one of them reaches the conclusion.
    store.retireKnowledgeMemory(4);
    settle(TENANTS[0]);
    expect(factOf(derived.id as number).retired_at).not.toBeNull();
  });

  it('get them apart from the program that needs them, unless it is part of a larger transaction', () => {
    const claims = (): number => rowsOf('belief_node').filter(({ kind }) => kind === 'claim').length;
    const fail = (): void =>
      store.runBeliefProgram!(() => {
        throw new Error('stopped');
      }, TENANTS[0]);
    start(true);
    expect(() => store.transaction(fail)).toThrow('stopped');
    expect(claims()).toBe(0);
    expect(fail).toThrow('stopped');
    expect(claims()).toBe(rowsOf('knowledge_memory').filter(({ tenant_id }) => tenant_id === 'acme').length);
  });

  it('do not keep the retirement of one waiting for the rest', () => {
    start(true);
    const adopted = (): unknown[] => rowsOf('belief_node').filter(({ kind }) => kind === 'claim').map(({ ref_id }) => ref_id);
    const [derived] = rowsOf('knowledge_memory').filter(({ fact }) => fact === 'All of it holds.');
    store.transaction(() => store.retireKnowledgeMemory(derived.id as number));
    expect(factOf(derived.id as number)).toMatchObject({ retired_reason: 'caller' });
    // It, what it was derived from, and what the write adopts besides.
    expect(adopted().length).toBeLessThanOrEqual(203);
    expect(adopted()).toEqual(expect.arrayContaining([4, 100, derived.id]));
    settle(TENANTS[0]);
    expect(factOf(derived.id as number)).toMatchObject({ retired_reason: 'caller' });
    expect(wrongNodes(TENANTS[0])).toEqual([]);
  });

  it.each([['24', turnInto24], ['23', turnInto23], ['22', turnInto510]])('of schema %s are all adopted', (_version, age) => {
    for (let i = 0; i < 5; i += 1) learn(`fact ${i}`);
    reopen(() => age(path));
    settle();
    expect(rowsOf('schema_meta')[0].schema_version).toBe(25);
    expect(rowsOf('belief_node').filter(({ kind }) => kind === 'claim').map(({ ref_id }) => ref_id)).toEqual([1, 2, 3, 4, 5]);
  });

  it('that went back to 5.1.0 for a while are adopted too, under the rulings in force', () => {
    const { id } = learn('the office is in Paris');
    store.retireKnowledgeMemory(id);
    settle();
    reopen(() =>
      inFile((db) => {
        db.exec('UPDATE schema_meta SET schema_version = 22');
        const insert = db.prepare(
          `INSERT INTO knowledge_memory (tenant_id, system_id, workspace_id, collaboration_id, scope_id, fact, normalized_fact, fact_type, source, created_at, last_accessed_at)
           SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, ?, ?, fact_type, source, ?, ? FROM knowledge_memory WHERE id = 1`,
        );
        const log = db.prepare(
          `INSERT INTO memory_event_log (tenant_id, system_id, workspace_id, collaboration_id, scope_id, entity_kind, entity_id, event_type, payload, created_at)
           SELECT tenant_id, system_id, workspace_id, collaboration_id, scope_id, 'knowledge_memory', ?, 'knowledge.created', '{}', ? FROM knowledge_memory WHERE id = 1`,
        );
        for (let i = 0; i < 100; i += 1) {
          const fact = i === 50 ? 'the office is in paris' : `fact ${i}`;
          log.run(String(insert.run(fact, fact, NOW + 10, NOW + 10).lastInsertRowid), NOW + 10);
        }
      }),
    );
    wait(60);
    expect(texts()).toHaveLength(100);
    settle();
    expect(rowsOf('belief_node').filter(({ kind }) => kind === 'claim')).toHaveLength(101);
    expect(texts()).toHaveLength(99);
    expect(texts()).not.toContain('the office is in paris');
    expect(wrongNodes()).toEqual([]);
  });
});

it('a program can neither read nor change a fact of another tenant', () => {
  const theirs = store.insertKnowledgeMemory({ ...makeScope({ tenant_id: 'other' }), fact: 'ships weekly', fact_type: 'entity', source: 'manual', confidence: 'high' });
  const requests: StoreRequest[] = [
    { op: 'facts', ids: [theirs.id] },
    { op: 'commit', batch: { patches: [{ id: theirs.id, patch: {} }] } },
    { op: 'commit', batch: { patches: [{ id: theirs.id, patch: { fact: 'ships daily' } }] } },
  ];
  for (const request of requests) {
    const program = function* () {
      yield request;
    };
    expect(() => store.runBeliefProgram!(program, HERE)).toThrow(ResourceNotFoundError);
  }
  expect(factOf(theirs.id)).toEqual(theirs);
});

describe('a retirement', () => {
  it('RES-C1 by a caller keeps the claim out when what was said before is read again', () => {
    const said = inTurn(1, ANN, NOW);
    const { row } = hear('the office is in Paris', said, ANN);
    expect(row!.knowledge_state).toBe('trusted');
    wait(10);
    store.retireKnowledgeMemory(row!.id);
    reopen();
    wait(10);
    expect(hear('the office is in Paris', said, ANN).outcome).toBe('withheld');
    expect(hear('the office is in Paris', inTurn(2, ANN, NOW + 5), ANN).outcome).toBe('withheld');
    expect(texts()).toEqual([]);
    expect(hear('the office is in Paris', taught(OPERATOR), OPERATOR).outcome).toBe('created');
    expect(texts()).toEqual(['the office is in Paris']);
  });

  it('RES-C2 by a caller stands when the assistant repeats the fact', () => {
    const { row } = hear('the office is in Paris', inTurn(1, ANN, NOW), ANN);
    wait(10);
    store.retireKnowledgeMemory(row!.id);
    wait(10);
    for (const turn of [2, 3]) expect(hear('the office is in Paris', inTurn(turn, MODEL, NOW + 20), MODEL).outcome).toBe('withheld');
    expect(texts()).toEqual([]);
  });

  it('by a caller writes its rulings at once, and what rests on the fact falls with the next commit', () => {
    const { row } = hear('the office is in Paris', inTurn(1, ANN, NOW), ANN);
    const out = { ...HERE, fact: 'the team speaks French', fact_type: 'entity', source: 'user_stated', confidence: 'high' } as const;
    const from = [{ kind: 'fact', id: row!.id } as const];
    const drawn = store.runBeliefProgram!(() => derive({ scope: HERE, principal: OPERATOR, out: { claim: out }, from, recipe: 'rule' }), HERE);
    store.retireKnowledgeMemory(row!.id, NOW + 3);
    expect(rowsOf('belief_ruling').map(({ act, reason, ref_kind, ref_id, settled }) => [act, reason, ref_kind, ref_id, settled])).toEqual([
      ['reject', 'caller', 'fact', row!.id, 0],
      ['withdraw', 'caller', 'turn', 1, 0],
    ]);
    expect(texts()).toEqual(['the team speaks French']);
    wait(60);
    settle();
    expect(texts()).toEqual([]);
    expect(factOf(drawn.row!.id).retired_reason).toBe('nothing it rests on stands');
    expect(factOf(row!.id)).toMatchObject({ retired_at: NOW + 3, retired_reason: 'caller' });
    expect(rowsOf('belief_ruling').every(({ settled }) => settled === 1)).toBe(true);
  });

  it('by a caller lasts until the host itself says the fact again, whatever else is retired then', () => {
    const { id: other } = learn('ships weekly');
    // Facts of one slot are weighed together.
    const slot = { slot_key: 'office', fact_value: 'Paris' };
    const { id: first } = learn('the office is in Paris', slot);
    store.retireKnowledgeMemory(first);
    const retired = factOf(first);
    // In the same second, and with no program in between.
    const { id: again } = learn('the office is in Paris', slot);
    const taught = factOf(again);
    store.retireKnowledgeMemory(other);
    expect(texts()).toEqual(['the office is in Paris']);
    // Nor does a retirement touch any other row.
    expect([factOf(first), factOf(again)]).toEqual([retired, taught]);
    settle();
    expect(texts()).toEqual(['the office is in Paris']);
    expect(wrongNodes()).toEqual([]);

    store.retireKnowledgeMemory(again);
    settle();
    expect(texts()).toEqual([]);
  });

  it('by a caller lasts when a model repeats the fact, or old words are extracted again', () => {
    const turn = (content: string): number => store.insertTurn({ ...HERE, session_id: 's1', actor: 'ann', role: 'user', content }).id;
    const summary = (from: number, to: number): number =>
      store.insertWorkingMemory({ ...HERE, session_id: 's1', summary: 'Paris', key_entities: [], topic_tags: [], turn_id_start: from, turn_id_end: to, turn_count: 1, compaction_trigger: 'manual' }).id;
    const old = turn('The office is in Paris.');
    const { id } = learn('the office is in Paris', { source_turn_ids: [old] });
    wait(10);
    store.retireKnowledgeMemory(id);
    wait(10);
    const about = summary(old, old);
    learn('the office is in Paris', { source_turn_ids: [old] });
    learn('the office is in Paris', { source_working_memory_id: about });
    learn('the office is in Paris', { knowledge_state: 'candidate' });
    settle();
    expect(texts()).toEqual([]);

    learn('the office is in Paris', { source_turn_ids: [old, turn('As I said, it is in Paris.')] });
    settle();
    expect(texts()).toEqual(['the office is in Paris']);
    expect(wrongNodes()).toEqual([]);
  });

  it('by a caller reads as little when a thousand came before it as when ten did', () => {
    const ids = Array.from({ length: 1_001 }, (_, i) => learn(`fact ${i}`).id);
    const statement = inFile((db) => Object.getPrototypeOf(db.prepare('SELECT 1')) as Database.Statement);
    let read = 0;
    const { all, get } = statement;
    vi.spyOn(statement, 'all').mockImplementation(function (this: Database.Statement, ...values) {
      const rows = all.apply(this, values);
      read += rows.length;
      return rows;
    });
    vi.spyOn(statement, 'get').mockImplementation(function (this: Database.Statement, ...values) {
      read += 1;
      return get.apply(this, values);
    });
    const reads = ids.map((id) => {
      read = 0;
      store.retireKnowledgeMemory(id);
      return read;
    });
    expect(reads[10]).toBeGreaterThan(0);
    expect(reads[1_000]).toBe(reads[10]);
  });

  it('by maintenance writes no ruling, and the same words bring the fact back', () => {
    const { row } = hear('the office is in Paris', inTurn(1, ANN, NOW), ANN);
    store.retireKnowledgeMemory(row!.id, NOW, { reason: 'maintenance' });
    expect(rowsOf('belief_ruling')).toEqual([]);
    wait(10);
    hear('the office is in Paris', inTurn(2, ANN, NOW + 10), ANN);
    expect(texts()).toEqual(['the office is in Paris']);
  });

  it('leaves nothing when its rulings cannot be written', () => {
    const { row } = hear('the office is in Paris', inTurn(1, ANN, NOW), ANN);
    const before = rowsOf('memory_event_log');
    inFile((db) => db.exec("CREATE TRIGGER full BEFORE INSERT ON belief_ruling BEGIN SELECT RAISE(ABORT, 'disk full'); END"));
    expect(() => store.retireKnowledgeMemory(row!.id)).toThrow('disk full');
    expect(factOf(row!.id).retired_at).toBeNull();
    expect(rowsOf('memory_event_log')).toEqual(before);
  });
});

describe('the event log', () => {
  it('stores what a change left, and tells what was there before', () => {
    const { id } = learn('the office is in Paris', { trust_score: 0.25 });
    store.updateKnowledgeMemory(id, { trust_score: 0.5 });
    store.touchKnowledgeMemory(id);
    const { events } = store.listMemoryEvents(HERE);
    expect(events.map(({ payload }) => (payload.before as KnowledgeMemory | undefined)?.trust_score)).toEqual([undefined, 0.25, 0.5]);
    expect(events[2].payload.before).toEqual(events[1].payload.after);
    expect(Object.keys(events[0])).toEqual(Object.keys(events[2]));
    expect(rowsOf('memory_event_log').map((row) => [JSON.parse(row.payload as string).before, row.before_event_id])).toEqual([[undefined, null], [undefined, 1], [undefined, 2]]);
  });

  it('does so for a claim too, which names its last event', () => {
    const ann = { actor_kind: 'agent', actor_id: 'ann' } as const;
    const { id: item } = store.insertWorkItem({ ...HERE, kind: 'objective', title: 'move the office' });
    const claimed = store.claimWorkItem({ ...HERE, work_item_id: item, actor: ann, visibility_class: 'private' });
    const renewed = store.renewWorkClaim(claimed.id, ann, 60);
    store.releaseWorkClaim(claimed.id, ann);
    const { events } = store.getMemoryEventsByEntity(HERE, 'work_claim', String(claimed.id));
    expect(events.map(({ payload }) => payload.before)).toEqual([undefined, claimed, renewed]);
    expect(rowsOf('memory_event_log').map((row) => [JSON.parse(row.payload as string).before, row.before_event_id])).toEqual([[undefined, null], [undefined, null], [undefined, 2], [undefined, 3]]);
  });

  it('gives back the event of a host as it was given, and what a change replaced that no event told of', () => {
    const { id } = learn('the office is in Paris');
    const about = { entity_kind: 'knowledge_memory', entity_id: String(id), event_type: 'knowledge.updated' } as const;
    store.insertMemoryEvent({ ...HERE, ...about, payload: { before: null, after: { note: 'mine' } } });
    store.updateKnowledgeMemory(id, { trust_score: 0.75 });
    const payloads = store.listMemoryEvents(HERE).events.map(({ payload }) => payload);
    expect(payloads[1]).toEqual({ before: null, after: { note: 'mine' } });
    expect(payloads[2].before).toMatchObject({ fact: 'the office is in Paris', trust_score: 0.5 });
    // The number of an event, were it ours.
    store.insertMemoryEvent({ ...HERE, ...about, payload: { before: 1 } });
    expect(store.listMemoryEvents(HERE).events.at(-1)!.payload).toEqual({ before: 1 });
  });

  it('finds the state of an entity by its index, whatever else happened to it', () => {
    const { id } = learn('the office is in Paris');
    for (let i = 0; i < 50; i += 1) store.touchKnowledgeMemory(id);
    learn('ships weekly');
    const { prepare } = Database.prototype;
    let sql = '';
    vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, source: string) {
      if (source.includes('RECURSIVE entity')) sql = source;
      return prepare.call(this, source);
    } as typeof prepare);
    expect(store.listEntitiesAt!(HERE, 'knowledge_memory', '52').items.map(({ fact, access_count }) => [fact, access_count])).toEqual([['the office is in Paris', 51], ['ships weekly', 1]]);
    expect(store.listEntitiesAt!(HERE, 'knowledge_memory', '20').items.map(({ access_count }) => access_count)).toEqual([20]);
    const plan = inFile((db) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill(1)) as Array<{ detail: string }>);
    const reads = plan.map(({ detail }) => detail).filter((detail) => detail.includes('memory_event_log'));
    expect(reads).toHaveLength(4);
    for (const read of reads) expect(read).toMatch(/^SEARCH memory_event_log USING (COVERING INDEX memory_event_by_entity|INTEGER PRIMARY KEY)/);
  });
});

it('maintenance prepares as many statements for many facts as for a few', async () => {
  const prepared = async (facts: number): Promise<number> => {
    const scope = makeScope({ scope_id: `of ${facts}` });
    const own = createSQLiteAdapter(join(directory, `${facts}.db`));
    for (let i = 0; i < facts; i += 1) {
      own.insertKnowledgeMemory({ ...scope, fact: `fact ${i}`, fact_type: 'entity', source: 'manual', confidence: 'high', created_at: NOW - 400 * 86_400 });
    }
    const counted = vi.spyOn(Database.prototype, 'prepare');
    await runMaintenance(wrapSyncAdapter(own), scope);
    const count = counted.mock.calls.length;
    counted.mockRestore();
    own.close();
    return count;
  };
  const few = await prepared(5);
  expect(few).toBeLessThan(60);
  expect(await prepared(200)).toBe(few);
});
