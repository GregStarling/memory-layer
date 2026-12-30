import type {
  Batch,
  BeliefEvent,
  BeliefHead,
  BeliefNode,
  BeliefRead,
  BeliefReads,
  BeliefReceipt,
  BeliefRuling,
  BeliefSupport,
  Copy,
  LegacyRow,
  StoreReplies,
  StoreReply,
  StoreRequest,
} from '../../contracts/belief.js';
import { normalizeScope, scopeValues } from '../../contracts/identity.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { NewMemoryEventRecord } from '../../contracts/temporal.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { adopt, isDerived, sourcesOf } from '../../core/belief/adopt.js';
import { onlyReads } from '../../core/belief/map-store.js';
import { runAsync } from '../../core/belief/program.js';
import { nowSeconds } from '../../core/validation.js';
import { CARRIERS, copyOf, linkOf, wordsOf, type CarrierRow } from '../shared/carriers.js';
import { beliefRecord, withIds } from '../shared/recorder.js';
import type { WordKind } from '../shared/shelves.js';
import { plain } from '../shared/words.js';
import { STANDING } from './migrations.js';
import type { PgClient } from './pool.js';

export type Fact = NonNullable<Batch['facts']>[number]['row'];
export type FactPatch = NonNullable<Batch['patches']>[number]['patch'];

/** What the store needs of its adapter. All of it runs in the transaction that holds the tenant's head. */
export interface BeliefHost {
  query: PgClient['query'];
  /** Writes the events and gives their ids. */
  log(events: NewMemoryEventRecord[]): Promise<{ event_id: string }[]>;
  /** The facts of the tenant that have these ids, in their order. */
  readFacts(tenant: string, ids: number[]): Promise<KnowledgeMemory[]>;
  insertFacts(rows: Fact[]): Promise<KnowledgeMemory[]>;
  patchFacts(tenant: string, patches: ReadonlyMap<number, FactPatch>): Promise<KnowledgeMemory[]>;
  /** The facts or turns of a tenant with a word of every group. */
  everywhere(kind: WordKind, groups: string[][], tenant: string): Promise<number[]>;
}

const NODE = `node_id, tenant_id, system_id, workspace_id, collaboration_id, scope_id, visibility_class,
  kind, ref_kind, ref_id, start_offset, end_offset, origin, voice, occasion, stance, said_at, carried_state,
  claim_key, slot_key, value_key, event_id, standing, voices, authority, level, witness`;
const SUPPORT = 'support_id, out_node, event_id, role, recipe';
const RULING = `ruling_id, event_id, act, node_id, ref_kind, ref_id, start_offset, end_offset, reach, home_scope,
  claim_key, slot_key, value_key, ruled_at, by_principal, by_voice, reason, refers_to, proposes, replacement, settled`;
const RECEIPT = `receipt_id, home_scope, event_id, turn_id, label, question, asked_at, policy_hash, digest,
  context, seen_digest, due_at, outcome, closed_at`;

/** The kinds of rows that get their ids here, and the column that holds it. */
const NUMBERED = [
  ['nodes', 'belief_node', 'node_id'],
  ['supports', 'belief_support', 'support_id'],
  ['rulings', 'belief_ruling', 'ruling_id'],
  ['receipts', 'belief_receipt', 'receipt_id'],
  ['notices', 'belief_notice', 'notice_id'],
] as const;

// $1 is the tenant and $2 the keys, wherever these stand. A key may be the text of any fact.
const byRef = `(ref_kind, ref_id) IN (
  SELECT split_part(key, ':', 1), split_part(key, ':', 2)::bigint
  FROM unnest($2::text[]) AS key WHERE key ~ '^[a-z_]+:[0-9]{1,18}$')`;
const byKey = (column: string): string =>
  `hashtextextended(${column}, 0) = ANY (ARRAY(SELECT hashtextextended(key, 0) FROM unnest($2::text[]) AS key))
   AND ${column} = ANY ($2)`;
const BY = {
  ref: byRef,
  claim: byKey('claim_key'),
  slot: byKey('slot_key'),
  origin: 'origin = ANY ($2)',
} as const;

/** A tenant that has not written yet. */
const NO_HEAD: BeliefHead = {
  last_event_id: '0',
  last_recorded_at: 0,
  last_ruling_id: 0,
  cutover_event_id: null,
  upgrade_cursor: null,
};

/** `changeAfter` of an `event`. */
export const CHANGE_AFTER = `substring(event.causation_id FROM '^after:([0-9]+)$')::bigint`;

/** The words of a question, as a kept receipt is found by them. */
const wordsIn = (question: string): string[] => question.toLowerCase().split(/[^\p{L}\p{N}]+/u);

/** Answers the requests of belief programs from the tables of schema 24. */
export function createBeliefStore({
  query,
  log,
  readFacts,
  insertFacts,
  patchFacts,
  everywhere,
}: BeliefHost) {
  /** Read as JSON, so that numbers are numbers. Ids of events are text. */
  async function list<T>(columns: string, from: string, params: unknown[]): Promise<T[]> {
    const { rows } = await query(
      `SELECT to_json(found) AS found FROM (SELECT ${columns.replace(/\b\w*event_id\b/g, '$&::text')} FROM ${from}) AS found`,
      params,
    );
    return rows.map((row) => row.found as T);
  }

  const nodes = (where: string, ...params: unknown[]) =>
    list<BeliefNode>(NODE, `belief_node WHERE tenant_id = $1 AND ${where}`, params);
  const supports = (where: string, ...params: unknown[]) =>
    list<BeliefSupport>(
      `${SUPPORT}, ARRAY(SELECT in_node FROM belief_input i WHERE i.support_id = s.support_id ORDER BY place) AS inputs`,
      `belief_support s WHERE tenant_id = $1 AND ${where} ORDER BY support_id`,
      params,
    );
  const rulings = (where: string, ...params: unknown[]) =>
    list<BeliefRuling>(RULING, `belief_ruling WHERE tenant_id = $1 AND ${where}`, params);

  async function headOf(tenant: string): Promise<BeliefHead> {
    const columns =
      'last_event_id, last_recorded_at, last_ruling_id, cutover_event_id, upgrade_cursor';
    const [head] = await list<BeliefHead>(columns, 'memory_head WHERE tenant_id = $1', [tenant]);
    return head ?? NO_HEAD;
  }

  async function keptReceipts(
    tenant: string,
    { claims, slots, words }: Extract<StoreRequest, { op: 'keptReceipts' }>,
  ): Promise<BeliefReceipt[]> {
    const shown = `SELECT shown_to.ref_id
      FROM belief_input i JOIN belief_support s USING (support_id) JOIN belief_node shown_to ON node_id = out_node
      WHERE i.tenant_id = $1 AND role = 'shown' AND in_node = ANY (
        $3::bigint[] || ARRAY(SELECT node_id FROM belief_node WHERE tenant_id = $1 AND ${byKey('slot_key')}))`;
    const kept = await list<BeliefReceipt & { touched: boolean }>(
      `${RECEIPT}, COALESCE(turn_id IN (${shown}), FALSE) AS touched`,
      'belief_receipt WHERE tenant_id = $1 AND label IS NOT NULL AND closed_at IS NULL ORDER BY receipt_id',
      [tenant, slots, claims],
    );
    const wanted = new Set(words);
    return kept
      .filter(
        ({ touched, question }) => touched || wordsIn(question).some((word) => wanted.has(word)),
      )
      .map(({ touched: _, ...receipt }) => receipt);
  }

  async function moments(tenant: string, events: string[]): Promise<StoreReplies['moments']> {
    const { rows } = await query(
      `SELECT event.event_id AS of, first.event_id, first.time
       FROM memory_event_log event
       LEFT JOIN memory_event_log last ON last.event_id = ${CHANGE_AFTER} AND last.tenant_id = $1
       CROSS JOIN LATERAL (
         SELECT event.event_id, COALESCE(event.recorded_at, event.created_at) AS time
         WHERE ${CHANGE_AFTER} IS NULL
         UNION ALL (
           SELECT event_id, recorded_at FROM memory_event_log
           WHERE tenant_id = $1 AND event_id > ${CHANGE_AFTER}
             AND (recorded_at, event_id) >
               (COALESCE(last.recorded_at, 0), COALESCE(last.event_id, 0))
           ORDER BY recorded_at, event_id LIMIT 1
         )
       ) AS first
       WHERE event.tenant_id = $1 AND event.event_id = ANY ($2::bigint[]) ORDER BY event.event_id`,
      [tenant, events],
    );
    return rows.map(({ of, event_id: event, time }) => ({
      of: String(of),
      at: { event: String(event), time: Number(time) },
    }));
  }

  async function answer(request: StoreRequest, scope: MemoryScope): Promise<StoreReply> {
    const { tenant_id: tenant } = normalizeScope(scope);
    switch (request.op) {
      case 'head':
        return headOf(tenant);
      case 'nodes':
        return nodes('node_id = ANY ($2::bigint[]) ORDER BY node_id', tenant, request.ids);
      case 'find': {
        const { by, keys, scope: only, values } = request;
        const within = only
          ? ' AND (system_id, workspace_id, collaboration_id, scope_id) = ($3, $4, $5, $6)'
          : '';
        const params = [
          tenant,
          keys,
          ...(only ? scopeValues(only).slice(1) : []),
          ...(values ? [values] : []),
        ];
        const valued = values ? ` AND value_key = ANY ($${params.length})` : '';
        return nodes(`${BY[by]}${within}${valued} ORDER BY node_id`, ...params);
      }
      case 'facts':
        return readFacts(tenant, request.ids);
      case 'supports':
        return supports('out_node = ANY ($2::bigint[])', tenant, request.out);
      case 'uses': {
        const using =
          'SELECT support_id FROM belief_input WHERE tenant_id = $1 AND in_node = ANY ($2::bigint[])';
        return supports(`support_id IN (${using})`, tenant, request.in);
      }
      case 'rulings': {
        // Each by its own index, which an OR would keep from being used.
        const byId = `ruling_id IN (
          SELECT split_part(key, ':', 2)::bigint FROM unnest($2::text[]) AS key WHERE key ~ '^ruling:[0-9]{1,18}$')`;
        const found = [byId, byRef, byKey('claim_key'), byKey('slot_key')]
          .map((where) => `SELECT ruling_id FROM belief_ruling WHERE tenant_id = $1 AND ${where}`)
          .join(' UNION ');
        return rulings(`ruling_id IN (${found}) ORDER BY ruling_id`, tenant, request.keys);
      }
      case 'proposals':
        return rulings(
          `act = 'propose' AND ruling_id < $2 AND ruling_id NOT IN (
             SELECT refers_to FROM belief_ruling WHERE tenant_id = $1 AND act <> 'propose' AND refers_to IS NOT NULL)
           ORDER BY ruling_id DESC LIMIT $3`,
          ...[tenant, request.before, request.limit],
        );
      case 'unsettled':
        return rulings('NOT settled ORDER BY ruling_id', tenant);
      case 'moments':
        return moments(tenant, request.events);
      case 'page':
        return nodes(
          'node_id > $2 ORDER BY node_id LIMIT $3',
          tenant,
          request.after,
          request.limit,
        );
      case 'keptReceipts':
        return keptReceipts(tenant, request);
      case 'look':
        if (!request.ids.length) return null;
        await query(
          `UPDATE belief_receipt r SET (seen_digest, due_at, closed_at) = (
             SELECT seen_digest, due_at, closed_at FROM jsonb_populate_record(r, $3::jsonb))
           WHERE tenant_id = $1 AND receipt_id = ANY ($2::bigint[])`,
          [tenant, request.ids, request.now],
        );
        return null;
      case 'kept':
      case 'receipts': {
        const args: unknown[] = [tenant, JSON.stringify(request.scope)];
        const kept = request.op === 'kept';
        if (!kept) args.push(request.after, request.to, request.digest ?? null);
        const where = kept
          ? 'label IS NOT NULL AND closed_at IS NULL'
          : `(label IS NULL OR NOT (context ? 'said')) AND event_id > $3 AND event_id <= $4
             AND digest = COALESCE($5, digest)`;
        return list<BeliefReceipt>(
          RECEIPT,
          `belief_receipt WHERE tenant_id = $1 AND home_scope = $2 AND ${where} ORDER BY receipt_id`,
          args,
        );
      }
      case 'holding':
        return holding(tenant, request);
      case 'copies':
        return copies(tenant, request);
      case 'links':
        return links(tenant, request.facts);
      case 'commit':
        return commit(scope, tenant, request.batch);
    }
  }

  async function holding(
    tenant: string,
    { kind, groups }: Extract<StoreRequest, { op: 'holding' }>,
  ): Promise<number[]> {
    const { table, columns } = CARRIERS[kind];
    const text = `lower(concat_ws(' ', ${columns.join(', ')}))`;
    const isIndexed = kind === 'fact' || kind === 'turn';
    const where = isIndexed
      ? `id = ANY ($2::bigint[])${kind === 'fact' ? ` AND ${STANDING}` : ''}`
      : `NOT EXISTS (SELECT 1 FROM jsonb_array_elements($2::jsonb) AS words (list) WHERE NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(list) AS word WHERE strpos(${text}, word) > 0))`;
    const { rows } = await query(
      `SELECT id FROM ${table} WHERE tenant_id = $1 AND ${where} ORDER BY id`,
      [tenant, isIndexed ? await everywhere(kind, groups, tenant) : JSON.stringify(plain(groups))],
    );
    return rows.map(({ id }) => Number(id));
  }

  async function rowsOf<T>(table: string, where: string, tenant: string, ids: number[]) {
    const { rows } = await query(
      `SELECT * FROM ${table} WHERE tenant_id = $1 AND (${where}) ORDER BY id`,
      [tenant, ids],
    );
    return rows as unknown as T[];
  }

  async function copies(
    tenant: string,
    { kind, ids }: Extract<StoreRequest, { op: 'copies' }>,
  ): Promise<Copy[]> {
    const where = 'id = ANY ($2::bigint[])';
    const rows = await rowsOf<CarrierRow>(CARRIERS[kind].table, where, tenant, ids);
    return rows.map((row) => copyOf(kind, row, wordsOf(kind, row)));
  }

  async function links(tenant: string, facts: number[]): Promise<Copy[]> {
    const ends = ['source', 'target'].map(
      (end) => `(${end}_kind = 'knowledge' AND ${end}_id = ANY ($2::bigint[]))`,
    );
    type LinkRow = Parameters<typeof linkOf>[0];
    return (await rowsOf<LinkRow>('associations', ends.join(' OR '), tenant, facts)).map(linkOf);
  }

  /** The id under which each new belief row will be stored, in the order of the batch. */
  async function allot(batch: Batch): Promise<Map<number, number>> {
    const added = NUMBERED.map(([kind, , id]) =>
      (batch[kind] ?? []).map((row) => (row as Record<string, unknown>)[id] as number),
    );
    if (added.every((given) => given.length === 0)) return new Map();
    const next = NUMBERED.map(
      ([, table, id], i) =>
        `ARRAY(SELECT nextval('${table}_${id}_seq') FROM generate_series(1, $${i + 1}::int))`,
    );
    const { rows } = await query(
      `SELECT to_json(${next.join(' || ')}) AS ids`,
      added.map((given) => given.length),
    );
    const ids = rows[0].ids as number[];
    return new Map(added.flat().map((given, i) => [given, ids[i]]));
  }

  async function insert(table: string, columns: string, rows: object[]): Promise<void> {
    if (rows.length === 0) return;
    await query(
      `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1)`,
      [JSON.stringify(rows)],
    );
  }

  async function commit(
    scope: MemoryScope,
    tenant: string,
    batch: Batch,
  ): Promise<StoreReplies['commit']> {
    const ids = await allot(batch);
    const stored = <Id extends number | null>(id: Id): Id =>
      id !== null && ids.has(id) ? (ids.get(id) as Id) : id;
    const event = onlyReads(batch)
      ? (await headOf(tenant)).last_event_id
      : (await log([beliefRecord(scope, batch, ids, nowSeconds())]))[0].event_id;
    const made = { tenant_id: tenant, event_id: event };

    const given = batch.facts ?? [];
    const added = await insertFacts(given.map(({ row }) => ({ ...row, superseded_by_id: null })));
    added.forEach((fact, i) => ids.set(given[i].id, fact.id));
    const superseded = given.flatMap(({ id, row: { superseded_by_id } }) =>
      superseded_by_id ? [{ id, patch: { superseded_by_id } }] : [],
    );
    const patches = new Map<number, FactPatch>();
    for (const { id, patch } of [...superseded, ...(batch.patches ?? [])]) {
      const by = patch.superseded_by_id;
      patches.set(stored(id), {
        ...patches.get(stored(id)),
        ...patch,
        ...(by && { superseded_by_id: stored(by) }),
      });
    }
    const facts = new Map(added.map((fact) => [fact.id, fact]));
    if (patches.size > 0)
      for (const fact of await patchFacts(tenant, patches)) facts.set(fact.id, fact);

    const node = withIds(ids, ['node_id', 'ref_id', 'witness'], { event_id: event });
    await insert('belief_node', NODE, (batch.nodes ?? []).map(node));
    const links = (batch.supports ?? []).map(withIds(ids, ['support_id', 'out_node'], made));
    await insert('belief_support', `tenant_id, ${SUPPORT}`, links);
    await insert(
      'belief_input',
      'tenant_id, support_id, in_node, place',
      links.flatMap(({ support_id, inputs }) =>
        inputs.map((id, place) => ({ tenant_id: tenant, support_id, in_node: stored(id), place })),
      ),
    );
    const ruling = withIds(ids, ['ruling_id', 'node_id', 'ref_id', 'replacement'], made);
    await insert('belief_ruling', `tenant_id, ${RULING}`, (batch.rulings ?? []).map(ruling));
    await insert(
      'belief_receipt',
      `tenant_id, ${RECEIPT}`,
      (batch.receipts ?? []).map(withIds(ids, ['receipt_id'], made)),
    );
    const cause = { tenant_id: tenant, cause_event_id: event };
    await insert(
      'belief_notice',
      'notice_id, tenant_id, receipt_id, cause_event_id, state',
      (batch.notices ?? []).map(withIds(ids, ['notice_id', 'receipt_id'], cause)),
    );
    if (batch.standings?.length) {
      await query(
        `UPDATE belief_node n SET standing = held.standing, voices = held.voices, authority = held.authority,
           voice = held.voice, level = held.level, witness = held.witness
         FROM jsonb_populate_recordset(NULL::belief_node, $2) held
         WHERE n.tenant_id = $1 AND n.node_id = held.node_id`,
        [tenant, JSON.stringify(batch.standings.map(withIds(ids, ['witness'])))],
      );
    }
    if (batch.settled?.length) {
      await query(
        'UPDATE belief_ruling SET settled = TRUE WHERE tenant_id = $1 AND ruling_id = ANY ($2::bigint[])',
        [tenant, batch.settled],
      );
    }
    await query(
      `UPDATE memory_head SET last_ruling_id = COALESCE($2, last_ruling_id),
         upgrade_cursor = CASE WHEN upgrade_cursor LIKE 'done %' OR (upgrade_cursor IS NULL AND $3)
           THEN 'done ' || last_event_id ELSE upgrade_cursor END
       WHERE tenant_id = $1`,
      [tenant, stored(batch.rulings?.at(-1)?.ruling_id ?? null), given.length > 0],
    );
    return { event, ids, facts: [...facts.values()] };
  }

  /** Those of the facts that have no node yet, with all that they were derived from. */
  async function unadopted(tenant: string, ids: number[]): Promise<KnowledgeMemory[]> {
    const found = new Map<number, KnowledgeMemory>();
    for (let wanted = ids; wanted.length > 0; ) {
      const { rows } = await query(
        `SELECT id FROM unnest($2::bigint[]) AS id
         WHERE NOT EXISTS (
           SELECT 1 FROM belief_node WHERE tenant_id = $1 AND ref_kind = 'fact' AND ref_id = id AND kind = 'claim')`,
        [tenant, wanted],
      );
      const facts = await readFacts(
        tenant,
        rows.map((row) => Number(row.id)),
      );
      for (const fact of facts) found.set(fact.id, fact);
      wanted = facts.flatMap(sourcesOf).filter((id) => !found.has(id));
    }
    return [...found.values()].sort((a, b) => a.id - b.id);
  }

  /** Where 5.1.0 had seen evidence for each of the facts. */
  async function evidenceFor(ids: number[]): Promise<Map<number, LegacyRow['evidence']>> {
    const { rows } = await query(
      `SELECT knowledge_memory_id AS fact, json_agg(json_build_object(
         'ref', json_strip_nulls(json_build_object(
           'kind', CASE WHEN turn.id IS NULL THEN 'summary' ELSE 'turn' END, 'id', COALESCE(turn.id, summary.id),
           'start', CASE WHEN end_offset IS NOT NULL THEN start_offset END,
           'end', CASE WHEN start_offset IS NOT NULL THEN end_offset END)),
         'saidAt', COALESCE(turn.created_at, summary.created_at)) ORDER BY evidence.id) AS seen
       FROM knowledge_evidence evidence
       LEFT JOIN turns turn ON turn.id = turn_id LEFT JOIN working_memory summary ON summary.id = working_memory_id
       WHERE knowledge_memory_id = ANY ($1::bigint[]) AND COALESCE(turn.id, summary.id) IS NOT NULL
       GROUP BY knowledge_memory_id`,
      [ids],
    );
    return new Map(rows.map((row) => [Number(row.fact), row.seen as LegacyRow['evidence']]));
  }

  /**
   * When the words of each fact were said that this version inserted. Those of an extracted one were
   * said in its turns, or else by the last turn of its summary, so reading old words again says nothing new.
   */
  async function sayingsOf(tenant: string, ids: number[]): Promise<Map<number, number>> {
    const { rows } = await query(
      `SELECT id, LEAST(said_at, COALESCE(
         (SELECT MAX(created_at) FROM turns
          WHERE tenant_id = $1 AND turns.id IN (
            SELECT value::bigint FROM jsonb_array_elements_text(source_turn_ids) WHERE value ~ '^[0-9]{1,18}$')),
         (SELECT COALESCE(turns.created_at, summary.created_at)
          FROM working_memory summary LEFT JOIN turns ON turns.id = turn_id_end
          WHERE summary.tenant_id = $1 AND summary.id = source_working_memory_id))) AS said_at
       FROM knowledge_memory WHERE tenant_id = $1 AND id = ANY ($2::bigint[]) AND said_at IS NOT NULL`,
      [tenant, ids],
    );
    return new Map(rows.map((row) => [Number(row.id), Number(row.said_at)]));
  }

  /** Those of the facts that have no node, with what is known of where they came from. */
  async function rawFacts(tenant: string, ids: number[]): Promise<LegacyRow[]> {
    const rows = await unadopted(tenant, ids);
    if (rows.length === 0) return [];
    const held = new Set((await readFacts(tenant, rows.flatMap(sourcesOf))).map((fact) => fact.id));
    const evidence = await evidenceFor(rows.map((row) => row.id));
    const sayings = await sayingsOf(
      tenant,
      rows.map((row) => row.id),
    );
    return rows.map((row) => ({
      row,
      premises: sourcesOf(row).filter((id) => held.has(id)),
      evidence: evidence.get(row.id),
      // What a conclusion names as its sources are no turns.
      saidAt: sayings.has(row.id) && isDerived(row) ? row.created_at : sayings.get(row.id),
    }));
  }

  /** Gives nodes to those of the facts that have none. No program of the tenant has run yet if it is `first`. */
  async function adoptFacts(tenant: string, ids: number[], first = false): Promise<void> {
    const facts = await rawFacts(tenant, ids);
    if (facts.length === 0) return;
    const [{ row: scope }] = facts;
    await runAsync(adopt(scope, facts, undefined, first), (request) => answer(request, scope));
    // Up to 5.1.0 what was superseded was retired too, and in 2.0.0 that alone kept the time.
    const replaced = facts
      .map(({ row }) => row)
      .filter(
        ({
          superseded_by_id: successor,
          superseded_at: at,
          retired_at: retired,
          retired_reason: reason,
        }) =>
          successor !== null && retired !== null && reason === null && retired === (at ?? retired),
      );
    if (replaced.length === 0) return;
    const patches = replaced.map(
      ({ id, retired_at }) => [id, { superseded_at: retired_at, retired_at: null }] as const,
    );
    await patchFacts(tenant, new Map(patches));
  }

  /** The ids of facts that events name. A host may write events about anything. */
  const factsIn = (events: Record<string, unknown>[]): number[] =>
    events
      .map((event) => String(event.entity_id))
      .filter((id) => /^\d{1,15}$/.test(id))
      .map(Number);

  const placeOf = ({ upgrade_cursor: cursor }: BeliefHead) => (cursor ?? 'facts 0').split(' ');

  /** The events after a place that name facts which came without a program. */
  async function namingEvents(
    tenant: string,
    place: string,
    limit?: number,
  ): Promise<Record<string, unknown>[]> {
    const { rows } = await query(
      `SELECT event_id, entity_id FROM memory_event_log
       WHERE tenant_id = $1 AND event_type IN ('knowledge.created', 'knowledge.seeded') AND event_id > $2
       ORDER BY event_id LIMIT $3`,
      [tenant, place, limit ?? null],
    );
    return rows;
  }

  /**
   * Adopts the next facts that came without a program: those from before the upgrade, and what an
   * older version or a plain insert has added since. The log names them in the order of their
   * commits, so none is passed over. True when there may be more, for the next transaction.
   *
   * `upgrade_cursor` keeps the place in the log. At `facts 7` the facts up to event 7 have nodes and
   * no program has run yet; at `done 7` all of them had, and programs may run. Null is `facts 0` in
   * a tenant that this version began.
   */
  async function adoptNext(tenant: string, limit: number): Promise<boolean> {
    const head = await headOf(tenant);
    const [phase, place] = placeOf(head);
    const events = await namingEvents(tenant, place, limit);
    const isUntouched = String(head.last_event_id) === '0';
    if (events.length === 0 && (phase === 'done' || isUntouched)) return false;
    await adoptFacts(tenant, factsIn(events), phase === 'facts');
    // Without statistics the checks of the foreign keys take a wrong index, and most of the time.
    const { rows: unknown } = await query(
      `SELECT 1 FROM pg_class WHERE oid = 'belief_node'::regclass AND reltuples < 0`,
    );
    if (unknown[0]) await query('ANALYZE belief_node, belief_support, belief_input');
    const isLast = events.length < limit;
    const reached = isLast ? `done ${head.last_event_id}` : `${phase} ${events.at(-1)!.event_id}`;
    await query('UPDATE memory_head SET upgrade_cursor = $2 WHERE tenant_id = $1', [
      tenant,
      reached,
    ]);
    return !isLast;
  }

  /**
   * Adopts what the retirement of a fact needs, if no program of the tenant has run yet: the fact
   * itself, as the retirement waits to be settled, and the first program settles it once all facts
   * are adopted. Only what was said in this very second is adopted too, because there the order
   * decides whether the retirement covers it. The clock of the host may be another one than ours.
   */
  async function adoptToRetire(tenant: string, id: number): Promise<boolean> {
    const { upgrade_cursor: cursor } = await headOf(tenant);
    if (cursor?.startsWith('done')) return false;
    const { rows: justSaid } = await query(
      `SELECT entity_id FROM memory_event_log WHERE tenant_id = $1 AND event_type = 'knowledge.created' AND recorded_at >= LEAST(
         FLOOR(EXTRACT(EPOCH FROM clock_timestamp())) - 1, (SELECT last_recorded_at FROM memory_head WHERE tenant_id = $1))`,
      [tenant],
    );
    await adoptFacts(tenant, [id, ...factsIn(justSaid)], true);
    return true;
  }

  async function read(
    request: BeliefRead,
    scope: MemoryScope,
  ): Promise<BeliefReads[BeliefRead['op']]> {
    const { tenant_id: tenant } = normalizeScope(scope);
    if (request.op === 'raw') {
      const [, place] = placeOf(await headOf(tenant));
      return rawFacts(tenant, factsIn(await namingEvents(tenant, place)));
    }
    if (request.op !== 'commits')
      return (await answer(request, scope)) as BeliefReads[BeliefRead['op']];
    const commits = await list<{ event_id: string; payload: BeliefEvent['payload'] }>(
      'event_id, payload',
      `memory_event_log e WHERE tenant_id = $1 AND entity_kind = 'belief' AND event_id > $2 ORDER BY e.event_id LIMIT $3`,
      [tenant, request.after, request.limit],
    );
    return commits.map(({ event_id, payload }) => ({ event_id, ...payload }));
  }

  return { answer, read, adoptFacts, adoptNext, adoptToRetire };
}
