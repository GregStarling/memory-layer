import type Database from 'better-sqlite3';

import type {
  Batch,
  BeliefEvent,
  BeliefHead,
  BeliefNode,
  BeliefProgram,
  BeliefRead,
  BeliefReads,
  BeliefReceipt,
  BeliefRuling,
  BeliefSupport,
  Copy,
  Moment,
  StoreReplies,
  StoreReply,
  StoreRequest,
} from '../../contracts/belief.js';
import { ResourceNotFoundError } from '../../contracts/errors.js';
import { normalizeScope, scopeValues } from '../../contracts/identity.js';
import type { MemoryScope, NormalizedMemoryScope } from '../../contracts/identity.js';
import type { NewMemoryEventRecord } from '../../contracts/temporal.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { onlyReads } from '../../core/belief/map-store.js';
import { run } from '../../core/belief/program.js';
import { nowSeconds } from '../../core/validation.js';
import { CARRIERS, copyOf, linkOf, wordsOf, type CarrierRow } from '../shared/carriers.js';
import { beliefRecord, withIds } from '../shared/recorder.js';
import type { WordKind } from '../shared/shelves.js';
import { plain } from '../shared/words.js';
import { IN_LIST, toColumn } from './tables.js';

/** The end of the log of one tenant, as its row in `memory_head` says. */
export interface MemoryHead {
  last_event_id: number;
  last_recorded_at: number;
  last_ruling_id: number;
  cutover_event_id: number | null;
  /** Since when the log of the tenant holds everything, if later than that of the store. */
  cutover_at: number | null;
  /** How far the upgrade has come. See `createUpgrade`. */
  upgrade_cursor: string | null;
}

/** What the belief rows need from the adapter. All of it runs inside one transaction. */
export interface BeliefHost {
  openHead(tenantId: string): MemoryHead;
  /** The same without writing it. */
  readHead(tenantId: string): MemoryHead;
  append(events: NewMemoryEventRecord[]): number[];
  insertFact(row: NonNullable<Batch['facts']>[number]['row']): KnowledgeMemory;
  readFacts(ids: number[]): KnowledgeMemory[];
  /** An empty patch changes nothing. */
  patchFacts(
    facts: KnowledgeMemory[],
    patchOf: (fact: KnowledgeMemory) => object,
  ): KnowledgeMemory[];
  /** The facts or turns of a tenant with a word of every group. */
  holding(kind: WordKind, groups: string[][], tenantId: string): number[];
}

type Stored<T> = Omit<T, 'event_id'> & { event_id: number };
type SupportRow = Omit<Stored<BeliefSupport>, 'inputs'> & { inputs: string };
type RulingRow = Omit<Stored<BeliefRuling>, 'home_scope' | 'settled'> & {
  home_scope: string;
  settled: number;
};
type ReceiptRow = Omit<Stored<BeliefReceipt>, 'home_scope' | 'context'> & {
  home_scope: string;
  context: string;
};

/** `changeAfter` of an `event`. */
const CHANGE_AFTER = `CASE WHEN event.causation_id GLOB 'after:[0-9]*'
    AND event.causation_id NOT GLOB 'after:*[^0-9]*'
  THEN CAST(substr(event.causation_id, 7) AS INTEGER) END`;
const IS_REF = '(ref_kind, ref_id) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?))';
const COLUMN = { claim: 'claim_key', slot: 'slot_key', origin: 'origin' } as const;
/** Supports that have one of the nodes among their inputs. */
const USES = `support_id IN (SELECT support_id FROM belief_input WHERE tenant_id = ? AND in_node ${IN_LIST})`;

/** `turn:12` as a pair, for `IS_REF`. What is not written like that is left out. */
const refsIn = (keys: string[]): string =>
  JSON.stringify(
    keys.flatMap((key) => {
      const [, kind, id] = /^(\w+):(\d+)$/.exec(key) ?? [];
      return kind ? [[kind, Number(id)]] : [];
    }),
  );

/**
 * The belief tables, as a program asks for them. A plus before a column keeps SQLite from walking
 * all of a tenant in the order of its ids, which it takes for cheaper than an index and a sort.
 */
export function createBeliefStore(db: Database.Database, host: BeliefHost) {
  /** Adds rows that have the same columns, in whatever order. */
  function insert(table: string, rows: Record<string, unknown>[] = []): void {
    if (rows.length === 0) return;
    const columns = Object.keys(rows[0]);
    const add = db.prepare(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    );
    for (const row of rows) add.run(...columns.map((column) => toColumn(row[column])));
  }

  /** Answers one program, which sees the rows of its tenant only. */
  function storeOf(scope: NormalizedMemoryScope) {
    const tenant = scope.tenant_id;

    function factsOf(ids: number[]): KnowledgeMemory[] {
      const facts = new Map(host.readFacts(ids).map((fact) => [fact.id, fact]));
      return ids.map((id) => {
        const fact = facts.get(id);
        if (fact?.tenant_id !== tenant)
          throw new ResourceNotFoundError(`Fact ${id} does not exist`);
        return fact;
      });
    }

    const nodes = (where: string, ...values: unknown[]): BeliefNode[] =>
      (
        db
          .prepare(`SELECT * FROM belief_node WHERE tenant_id = ? AND ${where}`)
          .all(tenant, ...values) as Stored<BeliefNode>[]
      ).map((row) => ({ ...row, event_id: String(row.event_id) }));

    const supports = (where: string, ...values: unknown[]): BeliefSupport[] =>
      (
        db
          .prepare(
            `SELECT support_id, out_node, event_id, role, recipe,
                    (SELECT json_group_array(in_node ORDER BY belief_input.rowid) FROM belief_input
                     WHERE belief_input.support_id = belief_support.support_id) AS inputs
             FROM belief_support WHERE tenant_id = ? AND ${where} ORDER BY +support_id`,
          )
          .all(tenant, ...values) as SupportRow[]
      ).map((row) => ({
        ...row,
        event_id: String(row.event_id),
        inputs: JSON.parse(row.inputs),
      }));

    const rulings = (where: string, ...values: unknown[]): BeliefRuling[] =>
      (
        db
          .prepare(`SELECT * FROM belief_ruling WHERE +tenant_id = ? AND ${where}`)
          .all(tenant, ...values) as (RulingRow & { tenant_id: string })[]
      ).map(({ tenant_id: _, ...row }) => ({
        ...row,
        event_id: String(row.event_id),
        home_scope: JSON.parse(row.home_scope),
        settled: row.settled === 1,
      }));

    function rulingsFor(keys: string[], bulk = false): BeliefRuling[] {
      const names = JSON.stringify(keys);
      const ids = keys.flatMap((key) => (key.startsWith('ruling:') ? Number(key.slice(7)) : []));
      // Walk the input, probing the matching tenant index once per key. The outer IN
      // already removes duplicates, including a ruling named in more than one way.
      const by = (where: string) =>
        `SELECT ruling_id FROM json_each(?) AS k CROSS JOIN belief_ruling
         WHERE tenant_id = ? AND ${where}`;
      // Recall can have many keys. Skip those lookups for a tenant with no rulings.
      const limit = bulk
        ? 'LIMIT CASE WHEN EXISTS (SELECT 1 FROM belief_ruling WHERE tenant_id = ?) THEN -1 ELSE 0 END'
        : '';
      return rulings(
        `ruling_id IN (
          ${by('claim_key = k.value')} UNION ALL ${by('slot_key = k.value')}
          UNION ALL ${by('ref_kind = (k.value ->> 0) AND ref_id = (k.value ->> 1)')}
          UNION ALL SELECT value FROM json_each(?))
          ORDER BY ruling_id ${limit}`,
        ...[names, tenant, names, tenant, refsIn(keys), tenant, JSON.stringify(ids)],
        ...(bulk ? [tenant] : []),
      );
    }

    function find(request: Extract<StoreRequest, { op: 'find' }>): BeliefNode[] {
      const { by, keys, scope: within, derivedOnly, values } = request;
      const isKey = by !== 'ref';
      const match = isKey ? `${COLUMN[by]} ${IN_LIST}` : IS_REF;
      const wanted = isKey ? JSON.stringify(keys) : refsIn(keys);
      const place = within
        ? ' AND system_id = ? AND workspace_id = ? AND collaboration_id = ? AND scope_id = ?'
        : '';
      const derived = derivedOnly
        ? ` AND kind = 'claim' AND EXISTS (
        SELECT 1 FROM belief_support WHERE tenant_id = belief_node.tenant_id
          AND out_node = node_id AND recipe IS NOT NULL)`
        : '';
      const slot = values ? ` AND value_key ${IN_LIST}` : '';
      return nodes(
        `${match}${place}${slot}${derived} ORDER BY +node_id`,
        wanted,
        ...(within ? scopeValues(within).slice(1) : []),
        ...(values ? [JSON.stringify(values)] : []),
      );
    }

    const receipts = (where: string, ...values: unknown[]): BeliefReceipt[] =>
      (
        db
          .prepare(`SELECT * FROM belief_receipt WHERE tenant_id = ? AND ${where}`)
          .all(tenant, ...values) as (ReceiptRow & { tenant_id: string })[]
      ).map(({ tenant_id: _, ...row }) => ({
        ...row,
        event_id: String(row.event_id),
        home_scope: JSON.parse(row.home_scope),
        context: JSON.parse(row.context),
      }));

    /** The receipts still open whose answer showed one of the claims or slots, or asked with one of the words. */
    function keptReceipts({
      claims,
      slots,
      words,
    }: Extract<StoreRequest, { op: 'keptReceipts' }>): BeliefReceipt[] {
      const open = receipts('label IS NOT NULL AND closed_at IS NULL ORDER BY receipt_id');
      if (open.length === 0) return [];
      const shown = [
        ...claims,
        ...find({ op: 'find', by: 'slot', keys: slots }).map((node) => node.node_id),
      ];
      const showing = supports(`role = 'shown' AND ${USES}`, tenant, JSON.stringify(shown)).map(
        (support) => support.out_node,
      );
      const turns = new Set(
        nodes(`node_id ${IN_LIST}`, JSON.stringify(showing)).map((node) => node.ref_id),
      );
      return open.filter(({ turn_id, question }) => {
        const asked = question.toLowerCase().split(/[^\p{L}\p{N}]+/u);
        return (
          (turn_id !== null && turns.has(turn_id)) || words.some((word) => asked.includes(word))
        );
      });
    }

    function holding({ kind, groups }: Extract<StoreRequest, { op: 'holding' }>): number[] {
      const { table, columns } = CARRIERS[kind];
      const idsOf = (where: string, ...values: unknown[]) => {
        const found = db.prepare(`SELECT id FROM ${table} WHERE ${where}`).pluck();
        return (found.all(tenant, ...values) as number[]).sort((a, b) => a - b);
      };
      if (kind === 'fact' || kind === 'turn') {
        const stands =
          kind === 'fact' ? ' AND superseded_by_id IS NULL AND retired_at IS NULL' : '';
        const ids = JSON.stringify(host.holding(kind, groups, tenant));
        return idsOf(`+tenant_id = ? AND id ${IN_LIST}${stands}`, ids);
      }
      const words = JSON.stringify(plain(groups));
      const text = columns.map((column) => `COALESCE(${column}, '')`).join(` || ' ' || `);
      const has = `EXISTS (SELECT 1 FROM json_each(words.value) WHERE instr(lower(${text}), value) > 0)`;
      const where = `tenant_id = ? AND NOT EXISTS (SELECT 1 FROM json_each(?) AS words WHERE NOT ${has})`;
      if (kind !== 'handoff') return idsOf(where, words);
      // Handoffs have no index by tenant, but one by the work that they hand over.
      const ofTenant = 'work_item_id IN (SELECT id FROM work_items WHERE tenant_id = ?)';
      return idsOf(`${where} AND ${ofTenant}`, words, tenant);
    }

    const rowsOf = (table: string, where: string, ids: number[], times = 1) => {
      const found = db.prepare(`SELECT * FROM ${table} WHERE +tenant_id = ? AND (${where})`);
      const rows = found.all(tenant, ...Array<string>(times).fill(JSON.stringify(ids)));
      return (rows as { id: number }[]).sort((a, b) => a.id - b.id);
    };
    const copies = ({ kind, ids }: Extract<StoreRequest, { op: 'copies' }>): Copy[] =>
      (rowsOf(CARRIERS[kind].table, `id ${IN_LIST}`, ids) as CarrierRow[]).map((row) =>
        copyOf(kind, row, wordsOf(kind, row)),
      );
    const links = ({ facts }: Extract<StoreRequest, { op: 'links' }>): Copy[] => {
      const ends = ['source', 'target'].map(
        (end) => `(${end}_kind = 'knowledge' AND ${end}_id ${IN_LIST})`,
      );
      const rows = rowsOf('associations', ends.join(' OR '), facts, 2);
      return (rows as Parameters<typeof linkOf>[0][]).map(linkOf);
    };

    const moments = (events: string[]): StoreReplies['moments'] => {
      const rows = db
        .prepare(
          `SELECT CAST(event.event_id AS TEXT) AS of, CAST(first.event_id AS TEXT) AS event,
             COALESCE(first.recorded_at, first.created_at) AS time
           FROM memory_event_log event
           LEFT JOIN memory_event_log last
             ON last.event_id = ${CHANGE_AFTER} AND +last.tenant_id = event.tenant_id
           JOIN memory_event_log first ON first.event_id = IIF(${CHANGE_AFTER} IS NULL, event.event_id, (
             SELECT event_id FROM memory_event_log
             WHERE tenant_id = event.tenant_id AND event_id > ${CHANGE_AFTER}
               AND (recorded_at, event_id) >
                 (COALESCE(last.recorded_at, 0), COALESCE(last.event_id, 0))
             ORDER BY recorded_at, event_id LIMIT 1
           ))
           WHERE +event.tenant_id = ? AND event.event_id ${IN_LIST} ORDER BY event.event_id`,
        )
        .all(tenant, JSON.stringify(events.map(Number))) as (Moment & { of: string })[];
      return rows.map(({ of, ...at }) => ({ of, at }));
    };

    function head(row: MemoryHead): BeliefHead {
      return {
        last_event_id: String(row.last_event_id),
        last_recorded_at: row.last_recorded_at,
        last_ruling_id: row.last_ruling_id,
        cutover_event_id: row.cutover_event_id === null ? null : String(row.cutover_event_id),
        upgrade_cursor: row.upgrade_cursor,
      };
    }

    function commit(batch: Batch): StoreReplies['commit'] {
      const ids = new Map<number, number>();
      const stored = <Id extends number | null>(id: Id): Id =>
        id !== null && ids.has(id) ? (ids.get(id) as Id) : id;
      /** Rows are never deleted, so the next id is one above the last. */
      const allot = <Key extends string>(
        table: string,
        key: Key,
        rows: { [K in Key]: number }[] = [],
      ): void => {
        if (rows.length === 0) return;
        const last = db
          .prepare(`SELECT COALESCE(MAX(${key}), 0) FROM ${table}`)
          .pluck()
          .get() as number;
        rows.forEach((row, i) => ids.set(row[key], last + i + 1));
      };
      allot('belief_node', 'node_id', batch.nodes);
      allot('belief_support', 'support_id', batch.supports);
      allot('belief_ruling', 'ruling_id', batch.rulings);
      allot('belief_receipt', 'receipt_id', batch.receipts);
      allot('belief_notice', 'notice_id', batch.notices);

      const event = onlyReads(batch)
        ? host.openHead(tenant).last_event_id
        : host.append([beliefRecord(scope, batch, ids, nowSeconds())])[0];

      const facts = new Map<number, KnowledgeMemory>();
      for (const { id, row } of batch.facts ?? []) {
        const fact = host.insertFact({ ...row, superseded_by_id: null });
        ids.set(id, fact.id);
        facts.set(fact.id, fact);
      }
      const patches = new Map<number, object>();
      const change = (
        id: number,
        { superseded_by_id: by, ...patch }: Partial<KnowledgeMemory>,
      ) =>
        patches.set(stored(id), {
          ...{ ...patches.get(stored(id)), ...patch },
          ...(by !== undefined && { superseded_by_id: by && stored(by) }),
        });
      for (const { id, row } of batch.facts ?? []) {
        if (row.superseded_by_id) change(id, { superseded_by_id: row.superseded_by_id });
      }
      for (const { id, patch } of batch.patches ?? []) change(id, patch);
      const patched = factsOf([...patches.keys()]);
      for (const fact of host.patchFacts(patched, ({ id }) => patches.get(id)!)) {
        facts.set(fact.id, fact);
      }

      const own = { tenant_id: tenant, event_id: event };
      const node = withIds(ids, ['node_id', 'ref_id', 'witness'], own);
      insert('belief_node', batch.nodes?.map(node));
      insert(
        'belief_support',
        batch.supports?.map(({ inputs: _, ...row }) => ({
          ...row,
          ...own,
          support_id: stored(row.support_id),
          out_node: stored(row.out_node),
        })),
      );
      insert(
        'belief_input',
        batch.supports?.flatMap(({ support_id: id, inputs }) =>
          inputs.map((input) => ({
            tenant_id: tenant,
            support_id: stored(id),
            in_node: stored(input),
          })),
        ),
      );
      const rulings = withIds(ids, ['ruling_id', 'node_id', 'ref_id', 'replacement'], own);
      insert('belief_ruling', batch.rulings?.map(rulings));
      const receipt = withIds(ids, ['receipt_id'], own);
      insert(
        'belief_receipt',
        batch.receipts?.map((row) => receipt({ seen_digest: null, ...row })),
      );
      const cause = { tenant_id: tenant, cause_event_id: event };
      const notice = withIds(ids, ['notice_id', 'receipt_id'], cause);
      insert('belief_notice', batch.notices?.map(notice));
      const hold = db.prepare(
        `UPDATE belief_node SET standing = ?, voices = ?, authority = ?, voice = ?, level = ?, witness = ?
         WHERE tenant_id = ? AND node_id = ?`,
      );
      for (const held of batch.standings ?? []) {
        const { standing, voices, authority, voice, level, witness } = held;
        const values = [standing, voices, authority, voice, level, stored(witness)];
        hold.run(...values, tenant, held.node_id);
      }
      if (batch.settled?.length) {
        db.prepare(
          `UPDATE belief_ruling SET settled = 1 WHERE tenant_id = ? AND ruling_id ${IN_LIST}`,
        ).run(tenant, JSON.stringify(batch.settled));
      }
      if (batch.rulings?.length) {
        const last = stored(batch.rulings.at(-1)!.ruling_id);
        db.prepare('UPDATE memory_head SET last_ruling_id = ? WHERE tenant_id = ?').run(
          last,
          tenant,
        );
      }
      if (batch.facts?.length) {
        // They have their nodes, so the next program need not look at them.
        db.prepare(
          `UPDATE memory_head SET upgrade_cursor = 'done ' || CAST(? AS INTEGER)
           WHERE tenant_id = ? AND COALESCE(upgrade_cursor, 'done') LIKE 'done%'`,
        ).run(stored(batch.facts.at(-1)!.id), tenant);
      }
      return { event: String(event), ids, facts: [...facts.values()] };
    }

    const answer = (request: StoreRequest): StoreReply => {
      switch (request.op) {
        case 'head':
          return head(host.readHead(tenant));
        case 'nodes':
          return nodes(`node_id ${IN_LIST} ORDER BY node_id`, JSON.stringify(request.ids));
        case 'find':
          return find(request);
        case 'facts':
          return factsOf(request.ids);
        case 'supports':
          return supports(`out_node ${IN_LIST}`, JSON.stringify(request.out));
        case 'uses':
          return supports(USES, tenant, JSON.stringify(request.in));
        case 'rulings':
          return rulingsFor(request.keys);
        case 'proposals':
          return rulings(
            `tenant_id = ? AND act = 'propose' AND ruling_id < ? AND ruling_id NOT IN (
               SELECT refers_to FROM belief_ruling WHERE tenant_id = ? AND act <> 'propose' AND refers_to IS NOT NULL)
             ORDER BY ruling_id DESC LIMIT ?`,
            ...[tenant, request.before, tenant, request.limit],
          );
        case 'unsettled':
          return rulings('tenant_id = ? AND settled = 0 ORDER BY ruling_id', tenant);
        case 'moments':
          return moments(request.events);
        case 'page':
          return nodes('node_id > ? ORDER BY node_id LIMIT ?', request.after, request.limit);
        case 'keptReceipts':
          return keptReceipts(request);
        case 'kept':
          return receipts(
            'label IS NOT NULL AND closed_at IS NULL AND +home_scope = ? ORDER BY receipt_id',
            JSON.stringify(request.scope),
          );
        case 'look': {
          const fields = ['seen_digest', 'due_at', 'closed_at'] as const;
          const columns = fields.filter((key) => request.now[key] !== undefined);
          if (!columns.length || !request.ids.length) return null;
          db.prepare(
            `UPDATE belief_receipt SET ${columns.map((key) => `${key} = ?`).join(', ')}
               WHERE tenant_id = ? AND receipt_id ${IN_LIST}`,
          ).run(...columns.map((key) => request.now[key]), tenant, JSON.stringify(request.ids));
          return null;
        }
        case 'receipts':
          return receipts(
            `(label IS NULL OR json_type(context, '$.said') IS NULL)
               AND home_scope = ? AND event_id > ? AND event_id <= ?
               AND digest = COALESCE(?, digest) ORDER BY receipt_id`,
            JSON.stringify(request.scope),
            Number(request.after),
            Number(request.to),
            request.digest ?? null,
          );
        case 'holding':
          return holding(request);
        case 'copies':
          return copies(request);
        case 'links':
          return links(request);
        case 'commit':
          return commit(request.batch);
      }
    };

    function read(request: Exclude<BeliefRead, { op: 'raw' }>): BeliefReads[BeliefRead['op']] {
      if (request.op === 'head') return head(host.readHead(tenant));
      if (request.op !== 'commits') return answer(request) as BeliefReads[BeliefRead['op']];
      // Seek by the append-only event id. A tenant index would sort its whole history.
      const commits = db
        .prepare(
          `SELECT event_id, payload FROM memory_event_log
           WHERE +tenant_id = ? AND entity_kind = 'belief' AND event_id > ? ORDER BY event_id LIMIT ?`,
        )
        .all(tenant, request.after, request.limit) as {
        event_id: number;
        payload: string;
      }[];
      return commits.map(({ event_id: id, payload }) => ({
        event_id: String(id),
        ...(JSON.parse(payload) as BeliefEvent['payload']),
      }));
    }

    return { answer, read, rulingsFor };
  }

  return {
    /** The caller has opened the transaction. */
    run: <T>(program: BeliefProgram<T>, scope: MemoryScope): T =>
      run(program(), storeOf(normalizeScope(scope)).answer),
    read: (request: Exclude<BeliefRead, { op: 'raw' }>, scope: MemoryScope) =>
      storeOf(normalizeScope(scope)).read(request),
    rulings: (scope: MemoryScope, keys: string[]): BeliefRuling[] =>
      storeOf(normalizeScope(scope)).rulingsFor(keys, true),
  };
}
