import type Database from 'better-sqlite3';

import type { BeliefProgram, LegacyRow } from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { adopt, isDerived, sourcesOf } from '../../core/belief/adopt.js';
import { nowSeconds } from '../../core/validation.js';
import { fromColumns } from '../shared/domain/sql.js';
import { FACTS } from '../shared/records/facts.js';
import type { MemoryHead } from './belief.js';
import { lacksLateChanges, makeLateChanges } from './schema.js';

/** What one write does of the upgrade besides its own work: some tens of milliseconds. */
const FACTS_PER_WRITE = 200;
/** What a write that has to wait for all of it does in one transaction. */
const ROWS_AT_ONCE = 1_000;

/** Whoever waits for the lock looks for it at most every 100 ms, and would find it taken again each time. */
const letOthersWrite = (): unknown =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);

const SAME_SCOPE = ['tenant_id', 'system_id', 'workspace_id', 'collaboration_id', 'scope_id']
  .map((column) => `event.${column} = fact.${column}`)
  .join(' AND ');

interface UpgradeHost {
  atomic<T>(fn: () => T): T;
  openHead(tenantId: string): MemoryHead;
  readHead(tenantId: string): MemoryHead;
  runProgram<T>(program: BeliefProgram<T>, scope: MemoryScope): T;
  words: { isBehind(): boolean; catchUp(limit: number): boolean };
}

/**
 * What opening an older file leaves to the writes after it: the changes to large tables, the word
 * index, and a node for each old fact. The first two are done before the first write. For the
 * nodes, `upgrade_cursor` keeps the place of a tenant. At `facts 7` the facts up to 7 have nodes,
 * no program has run yet, and every write adopts a few more. At `done 7` all of them had. In a file
 * that comes back from an older version it is `again 7`: writes adopt, under the rulings there are.
 * Facts that are later inserted without a program are above that place, and get their nodes before
 * the next one runs. Null is `facts 0` in a tenant that this version began: its writes adopt nothing.
 */
export function createUpgrade(
  db: Database.Database,
  { atomic, openHead, readHead, runProgram, words }: UpgradeHost,
) {
  /** Adoption and retirement write to the log themselves, and must not start a batch in their midst. */
  let busy = false;

  function alone<T>(body: () => T): T {
    const before = busy;
    busy = true;
    try {
      return body();
    } finally {
      busy = before;
    }
  }

  const newestFact = (tenant: string): number =>
    (db
      .prepare('SELECT MAX(id) FROM knowledge_memory WHERE tenant_id = ?')
      .pluck()
      .get(tenant) as number | null) ?? 0;

  const unadopted = (tenant: string, where: string, ...values: unknown[]): KnowledgeMemory[] =>
    (
      db
        .prepare(
          `SELECT * FROM knowledge_memory
           WHERE tenant_id = ? AND NOT EXISTS (
             SELECT 1 FROM belief_node
             WHERE belief_node.tenant_id = knowledge_memory.tenant_id
               AND ref_kind = 'fact' AND ref_id = knowledge_memory.id AND kind = 'claim'
           ) AND ${where}`,
        )
        .all(tenant, ...values) as object[]
    ).map((row) => fromColumns(FACTS, row));

  /** Those of the facts that have no node yet, with all that they were derived from. */
  function withSources(tenant: string, ids: number[]): KnowledgeMemory[] {
    const found = new Map<number, KnowledgeMemory>();
    for (let wanted = ids; wanted.length > 0; ) {
      const facts = unadopted(
        tenant,
        'id IN (SELECT value FROM json_each(?))',
        JSON.stringify(wanted),
      );
      for (const fact of facts) found.set(fact.id, fact);
      wanted = facts.flatMap(sourcesOf).filter((id) => !found.has(id));
    }
    return [...found.values()].sort((a, b) => a.id - b.id);
  }

  function evidenceFor(facts: KnowledgeMemory[]): Map<number, LegacyRow['evidence']> {
    const rows = db
      .prepare(
        `SELECT DISTINCT knowledge_memory_id AS fact, CASE WHEN turn_id IS NULL THEN 'summary' ELSE 'turn' END AS kind,
                COALESCE(turn_id, working_memory_id) AS id, start_offset AS start, end_offset AS "end",
                COALESCE(turns.created_at, working_memory.created_at) AS saidAt
         FROM knowledge_evidence
         LEFT JOIN turns ON turns.id = turn_id
         LEFT JOIN working_memory ON working_memory.id = working_memory_id
         WHERE knowledge_memory_id IN (SELECT value FROM json_each(?)) AND saidAt IS NOT NULL
         ORDER BY knowledge_evidence.id`,
      )
      .all(JSON.stringify(facts.map((fact) => fact.id))) as {
      fact: number;
      kind: 'turn' | 'summary';
      id: number;
      start: number | null;
      end: number | null;
      saidAt: number;
    }[];
    const evidence = new Map<number, NonNullable<LegacyRow['evidence']>>();
    for (const { fact, kind, id, start, end, saidAt } of rows) {
      const ref = { kind, id, ...(start !== null && end !== null && { start, end }) };
      const prior = evidence.get(fact);
      if (prior) prior.push({ ref, saidAt });
      else evidence.set(fact, [{ ref, saidAt }]);
    }
    return evidence;
  }

  /**
   * When the words of each fact were said that this version inserted. Those of an extracted one
   * were said in its turns, or else by the last turn of its summary, so reading old words again
   * says nothing new. An older version wrote no time of recording after the upgrade. The plus
   * keeps SQLite from going through all turns of the tenant for each fact.
   */
  function sayingsOf(
    tenant: string,
    cutover: number,
    facts: KnowledgeMemory[],
  ): Map<number, number> {
    const rows = db
      .prepare(
        `SELECT fact.id, MIN(event.recorded_at, COALESCE(
           (SELECT MAX(created_at) FROM turns
            WHERE +turns.tenant_id = fact.tenant_id AND turns.id IN (SELECT value FROM json_each(fact.source_turn_ids))),
           (SELECT COALESCE(turns.created_at, summary.created_at)
            FROM working_memory AS summary LEFT JOIN turns ON turns.id = summary.turn_id_end
            WHERE summary.tenant_id = fact.tenant_id AND summary.id = fact.source_working_memory_id),
           fact.created_at)) AS said_at
         FROM knowledge_memory AS fact JOIN memory_event_log AS event
           ON ${SAME_SCOPE} AND event.entity_kind = 'knowledge_memory' AND event.entity_id = CAST(fact.id AS TEXT)
         WHERE fact.tenant_id = ? AND fact.id IN (SELECT value FROM json_each(?))
           AND event.event_type = 'knowledge.created' AND event.recorded_at IS NOT NULL AND event.event_id > ?`,
      )
      .all(tenant, JSON.stringify(facts.map((fact) => fact.id)), cutover) as {
      id: number;
      said_at: number;
    }[];
    return new Map(rows.map((row) => [row.id, row.said_at]));
  }

  /** The facts with what is known of where they came from. */
  function legacyOf(
    tenant: string,
    facts: KnowledgeMemory[],
    cutover: number | null,
  ): LegacyRow[] {
    const held = new Set(
      db
        .prepare(
          'SELECT id FROM knowledge_memory WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))',
        )
        .pluck()
        .all(tenant, JSON.stringify(facts.flatMap(sourcesOf))) as number[],
    );
    const evidence = evidenceFor(facts);
    const sayings = sayingsOf(tenant, cutover ?? 0, facts);
    return facts.map((row) => ({
      row,
      premises: sourcesOf(row).filter((id) => held.has(id)),
      evidence: evidence.get(row.id),
      // What a conclusion names as its sources are no turns.
      saidAt: sayings.has(row.id) && isDerived(row) ? row.created_at : sayings.get(row.id),
    }));
  }

  function adoptFacts(
    scope: MemoryScope,
    facts: KnowledgeMemory[],
    cutover: number | null,
    first: boolean,
  ): void {
    if (facts.length === 0) return;
    const rows = legacyOf(scope.tenant_id, facts, cutover);
    alone(() => runProgram(() => adopt(scope, rows, undefined, first), scope));
  }

  function placeOf(cursor: string | null): [phase: string, place: number] {
    const [phase, place] = (cursor ?? 'facts 0').split(' ');
    return [phase, Number(place)];
  }

  /** Adopts the next facts of the tenant. Tells whether there was anything to do. */
  function adoptNext(scope: MemoryScope, limit: number): boolean {
    const { tenant_id: tenant } = scope;
    const { upgrade_cursor: cursor, cutover_event_id: cutover } = readHead(tenant);
    const [phase, place] = placeOf(cursor);
    const newest = newestFact(tenant);
    if (newest <= place && (phase === 'done' || cursor === null)) return false;
    openHead(tenant);
    const facts = unadopted(tenant, 'id > ? ORDER BY id LIMIT ?', place, limit);
    adoptFacts(scope, facts, cutover, phase === 'facts');
    const isLast = facts.length < limit;
    db.prepare('UPDATE memory_head SET upgrade_cursor = ? WHERE tenant_id = ?').run(
      isLast ? `done ${newest}` : `${phase} ${facts.at(-1)!.id}`,
      tenant,
    );
    return true;
  }

  /**
   * Runs the body when no fact of the tenant is without a node: a correction has to know all
   * that rests on it. Each batch before it has a transaction of its own, if none is open.
   */
  function beforeProgram<T>(scope: MemoryScope, body: () => T): T {
    for (;;) {
      const done = atomic(() => (adoptNext(scope, ROWS_AT_ONCE) ? null : { result: body() }));
      if (done) return done.result;
      if (!db.inTransaction) letOthersWrite();
    }
  }

  return {
    /**
     * What has to be there before a write begins its transaction: the changes to large tables, and
     * the word index of all rows that this version did not write. Each batch commits by itself, so
     * a process that is stopped goes on where it was.
     */
    prepare(): void {
      if (busy) return;
      alone(() => {
        // Looked at again inside, because another process may have made them while this one waited.
        if (lacksLateChanges(db)) atomic(() => lacksLateChanges(db) && makeLateChanges(db));
        while (words.isBehind() && atomic(() => words.catchUp(ROWS_AT_ONCE))) letOthersWrite();
      });
    },

    /** What a write adds to the upgrade of its tenant, once its own rows are in the word index. */
    step(scope: MemoryScope, cursor: string | null): void {
      while (words.catchUp(ROWS_AT_ONCE));
      if (busy) return;
      if (cursor && !cursor.startsWith('done')) adoptNext(scope, FACTS_PER_WRITE);
    },

    beforeProgram,

    /** What the next program would first adopt. */
    raw({ tenant_id: tenant }: MemoryScope): LegacyRow[] {
      const { upgrade_cursor: cursor, cutover_event_id: cutover } = readHead(tenant);
      const [, place] = placeOf(cursor);
      if (newestFact(tenant) <= place) return [];
      return legacyOf(tenant, unadopted(tenant, 'id > ? ORDER BY id', place), cutover);
    },

    /**
     * Runs the body when the fact has its node. Until the first program, a retirement needs no
     * more: it waits to be settled, and the first program settles it once all facts are adopted.
     * Only what was said in this very second is adopted too, because there the order decides
     * whether the retirement covers it.
     */
    beforeRetiring(fact: KnowledgeMemory, body: () => void): void {
      const isDone = atomic(() => {
        const { tenant_id: tenant } = fact;
        const {
          upgrade_cursor: cursor,
          cutover_event_id: cutover,
          last_recorded_at: latest,
        } = openHead(tenant);
        if (cursor && !cursor.startsWith('facts')) return false;
        const justSaid = db
          .prepare(
            `SELECT CAST(entity_id AS INTEGER) FROM memory_event_log
             WHERE tenant_id = ? AND recorded_at >= ? AND event_type = 'knowledge.created'`,
          )
          .pluck()
          .all(tenant, Math.max(nowSeconds(), latest)) as number[];
        adoptFacts(fact, withSources(tenant, [fact.id, ...justSaid]), cutover, true);
        alone(body);
        return true;
      });
      if (!isDone) beforeProgram(fact, body);
    },
  };
}
