import { factRow } from '../../adapters/shared/records/facts.js';
import { applyEvent } from '../../adapters/shared/recorder.js';
import type { Images } from '../../adapters/shared/recorder.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type {
  BeliefNode,
  BeliefRead,
  BeliefReads,
  BeliefRuling,
  BeliefSupport,
  LegacyRow,
  NodeStanding,
  Standing,
  StoreReplies,
  StoreReply,
  StoreRequest,
} from '../../contracts/belief.js';
import { ResourceNotFoundError, ValidationError } from '../../contracts/errors.js';
import type { MemoryScope, ScopeLevel } from '../../contracts/identity.js';
import { compareTemporalIds } from '../../contracts/temporal.js';
import type {
  MemoryEventEntityKind,
  MemoryEventRecord,
  TemporalId,
} from '../../contracts/temporal.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { eachEvent, eventsUpTo } from '../temporal.js';
import type { LogCut } from '../temporal.js';
import { nowSeconds } from '../validation.js';
import { adopt, saidAtOf } from './adopt.js';
import { settle } from './commit.js';
import { Journal, put } from './journal.js';
import { BeliefMap } from './map-store.js';
import { runAsync } from './program.js';
import type { Program } from './program.js';
import { refOf } from './report.js';

/** Above every id of a store, so that what is only here is never taken for a stored row. */
export const ABOVE = 2 ** 40;
const COMMITS_AT_ONCE = 1_000;

type Row = MemoryScope & { id: number };
type Read = <Op extends BeliefRead['op']>(
  request: Extract<BeliefRead, { op: Op }>,
) => Promise<BeliefReads[Op]>;

/** Reads what a store held at a cut. Writes nothing. */
export function openStore(adapter: AsyncStorageAdapter, scope: MemoryScope, cut: LogCut) {
  if (!adapter.readBeliefs) {
    throw new ValidationError(
      'Belief: this storage adapter has no readBeliefs, so its past cannot be branched',
    );
  }
  const read = (async (request: BeliefRead) => adapter.readBeliefs!(request, scope)) as Read;

  const eventsOf = (kind: MemoryEventEntityKind, row: Row): AsyncGenerator<MemoryEventRecord> =>
    eventsUpTo((query) => adapter.listMemoryEvents(row, query), cut, {
      entityKind: kind,
      entityId: String(row.id),
    });

  /** The row as it was then, or null when it was not there. */
  async function rowAt<T extends Row>(kind: MemoryEventEntityKind, row: T): Promise<T | null> {
    const images: Images = new Map();
    for await (const event of eventsOf(kind, row)) applyEvent(images, event);
    return (images.get(String(row.id)) as T | undefined) ?? null;
  }

  /** Those of the facts that were there, as they were. */
  async function factsAt(ids: number[]): Promise<KnowledgeMemory[]> {
    const rows = await read({ op: 'facts', ids });
    const { last_event_id: last } = await read({ op: 'head' });
    if (last === cut.eventId) return rows;
    const then = await Promise.all(rows.map((row) => rowAt('knowledge_memory', row)));
    return then.filter((row) => row !== null);
  }

  /** The facts in view from a level that something has happened to since. */
  async function touchedLater(level: ScopeLevel): Promise<Set<number>> {
    const ids = new Set<number>();
    const later = { cursor: cut.eventId, entityKind: 'knowledge_memory' } as const;
    for await (const { entity_id: id } of eachEvent(
      (query) => adapter.listMemoryEventsCrossScope(scope, level, query),
      later,
    )) {
      ids.add(Number(id));
    }
    return ids;
  }

  return { scope, cut, read, eventsOf, rowAt, factsAt, touchedLater };
}
export type PastStore = ReturnType<typeof openStore>;

/**
 * The beliefs of a tenant at a cut, and over them what programs have written here. It reads a row
 * when a program asks for it and keeps every change to itself.
 */
export class BranchStore {
  /** The facts that were made or changed here. */
  readonly changed = new Map<number, KnowledgeMemory>();
  private readonly facts = new Map<number, KnowledgeMemory>();
  private made = 0;
  /** The standing of each node before anything was changed here. */
  private readonly found = new Map<number, Standing>();
  /** Whether facts were judged here that no program had judged by the cut. */
  isAhead = false;
  private isCaughtUp = false;
  /** While what the store would have to do before anything else is done: that is no change made here. */
  private isCatchingUp = false;
  /** What later commits of the store have changed, as it was at the cut. */
  private readonly before = new Map<number, NodeStanding>();
  private readonly settledLater = new Set<number>();
  private seen: TemporalId;
  /** Facts that got their nodes after the cut. */
  private readonly late = new Set<number>();
  private readonly journal = new Journal();
  private last: Promise<unknown> = Promise.resolve();

  private readonly map: BeliefMap = new BeliefMap({
    above: ABOVE,
    record: (batch, ids) => {
      const { nodes = [], standings = [] } = batch;
      // Only adoption writes nodes that carry a state. A program may adopt what it asks about.
      if (this.isCatchingUp || nodes.some((node) => node.carried_state !== null)) {
        for (const { node_id: id, standing } of [...nodes, ...standings]) {
          put(this.found, ids.get(id) ?? id, standing, this.journal.note);
        }
      }
      const { last_event_id: last, last_recorded_at: time } = this.map.head;
      return { event: String(BigInt(last) + 1n), time: Math.max(nowSeconds(), time) };
    },
    insertFact: (row) =>
      this.keep(factRow(row, ABOVE + (this.made += 1), row.created_at ?? this.at)),
    patchFact: (id, patch) => {
      const row = this.facts.get(id)!;
      return Object.keys(patch).length === 0 ? row : this.keep({ ...row, ...patch });
    },
    note: this.journal.note,
  });

  constructor(
    private readonly store: PastStore,
    private readonly at: number,
  ) {
    this.seen = store.cut.eventId;
    this.map.head = { ...this.map.head, last_event_id: this.seen, last_recorded_at: at };
  }

  /** Runs a program here, one at a time. One that throws leaves nothing behind. */
  run<T>(program: () => Program<T>): Promise<T> {
    const result = this.last.then(async () => {
      if (!this.isCaughtUp) await this.journal.keep(() => this.catchingUp(() => this.catchUp()));
      this.isCaughtUp = true;
      return this.journal.keep(() => runAsync(program(), this.answer));
    });
    this.last = result.catch(() => undefined);
    return result;
  }

  /** The nodes that stand differently now, or were made here. */
  turned(): { node: BeliefNode; before: Standing | null }[] {
    return [...this.map.nodes.values()]
      .sort((a, b) => a.node_id - b.node_id)
      .map((node) => ({ node, before: this.found.get(node.node_id) ?? null }))
      .filter(({ node, before }) => node.standing !== before);
  }

  /** Takes all that the work writes for the state that was found. */
  private async catchingUp(work: () => Promise<void>): Promise<void> {
    this.isCatchingUp = true;
    try {
      await work();
    } finally {
      this.isCatchingUp = false;
    }
  }

  private keep(row: KnowledgeMemory): KnowledgeMemory {
    for (const rows of [this.facts, this.changed]) put(rows, row.id, row, this.journal.note);
    return row;
  }

  /** Gives nodes to facts, with those of their sources that had been said by then. */
  private async adopt(rows: LegacyRow[]): Promise<void> {
    this.isAhead ||= rows.length > 0;
    const then = rows.map(({ evidence, ...legacy }) => ({
      ...legacy,
      evidence: evidence?.filter(({ saidAt }) => saidAt <= this.at),
    }));
    await runAsync(adopt(this.store.scope, then), this.answer);
  }

  /** Gives nodes to the facts that have none, and settles what waits for that. */
  private async catchUp(): Promise<void> {
    const raw = new Map(
      (await this.store.read({ op: 'raw' })).map((legacy) => [legacy.row.id, legacy]),
    );
    if (raw.size > 0) {
      const then = await this.store.factsAt([...raw.keys()]);
      await this.adopt(then.map((row) => ({ ...raw.get(row.id), row })));
    }
    await runAsync(settle(this.store.scope), this.answer);
  }

  /** What the store holds of the answer. What it has changed since the cut is looked up after the rows are read. */
  private async ask<Op extends 'nodes' | 'supports' | 'rulings' | 'unsettled'>(
    request: BeliefRead,
  ): Promise<BeliefReads[Op]> {
    const rows = await this.store.read(request as Extract<BeliefRead, { op: Op }>);
    for (let more = true; more; ) {
      const commits = await this.store.read({
        op: 'commits',
        after: this.seen,
        limit: COMMITS_AT_ONCE,
      });
      for (const { event_id: event, before = [], settled } of commits) {
        for (const held of before)
          if (!this.before.has(held.node_id)) this.before.set(held.node_id, held);
        for (const id of settled) this.settledLater.add(id);
        this.seen = event;
      }
      more = commits.length === COMMITS_AT_ONCE;
    }
    return rows;
  }

  /** The nodes that were there, as they stood: what a reader could see then, so nothing is adopted. */
  async nodesThen(request: Extract<BeliefRead, { op: 'find' }>): Promise<BeliefNode[]> {
    return this.asThen(await this.ask<'nodes'>(request));
  }

  /** Those of the nodes that were there, as they stood. */
  private asThen(rows: BeliefNode[]): BeliefNode[] {
    return rows
      .filter(this.wasThere)
      .map((node) => ({ ...node, ...this.before.get(node.node_id) }));
  }

  private wasThere = ({ event_id: event }: { event_id: TemporalId }): boolean =>
    compareTemporalIds(event, this.store.cut.eventId) <= 0;

  private async fileNodes(rows: BeliefNode[]): Promise<void> {
    const nodes = this.asThen(rows).filter((node) => !this.map.nodes.has(node.node_id));
    for (const node of nodes) this.found.set(node.node_id, node.standing);
    this.map.file({ nodes });
    for (const node of rows) {
      if (node.kind === 'claim' && !this.wasThere(node) && !this.late.has(node.ref_id))
        await this.adoptEarly(node);
    }
  }

  private fileSupports(rows: BeliefSupport[]): void {
    this.map.file({
      supports: rows.filter((row) => this.wasThere(row) && !this.map.supports.has(row.support_id)),
    });
  }

  private fileRulings(rows: BeliefRuling[]): void {
    const rulings = rows
      .filter((row) => this.wasThere(row) && !this.map.rulings.has(row.ruling_id))
      .map((row) => ({ ...row, settled: row.settled && !this.settledLater.has(row.ruling_id) }));
    this.map.file({ rulings });
  }

  private async loadFacts(ids: number[]): Promise<void> {
    const missing = ids.filter((id) => id > 0 && !this.facts.has(id));
    if (missing.length === 0) return;
    for (const row of await this.store.factsAt(missing)) this.facts.set(row.id, row);
    const unknown = missing.find((id) => !this.facts.has(id));
    if (unknown !== undefined) throw new ResourceNotFoundError(`Fact ${unknown} does not exist`);
  }

  /** Adopts here a fact that the store adopted after the cut, if it was there by then. */
  private async adoptEarly(claim: BeliefNode): Promise<void> {
    this.late.add(claim.ref_id);
    this.journal.note(() => this.late.delete(claim.ref_id));
    const [row] = await this.store.factsAt([claim.ref_id]);
    if (!row) return;
    const supports = (await this.store.read({ op: 'supports', out: [claim.node_id] })).filter(
      ({ event_id: event }) => event === claim.event_id,
    );
    const inputs = await this.store.read({
      op: 'nodes',
      ids: supports.flatMap((support) => support.inputs),
    });
    const source = inputs.find((node) => node.carried_state !== null && node.ref_id === row.id);
    const evidence = inputs.flatMap(({ kind, stance, said_at: saidAt, ...node }) =>
      kind === 'source' && stance === null ? [{ ref: refOf(node), saidAt: saidAt! }] : [],
    );
    const drawnFrom = inputs.filter(({ kind }) => kind === 'claim');
    const premises = drawnFrom.map(({ ref_id: id }) => id);
    const saidAt = source && saidAtOf(source, supports, drawnFrom);
    await this.catchingUp(() => this.adopt([{ row, premises, evidence, saidAt }]));
  }

  private answer = async (request: StoreRequest): Promise<StoreReply> => {
    switch (request.op) {
      case 'head':
        break;
      case 'facts':
        await this.loadFacts(request.ids);
        break;
      case 'commit':
        await this.loadFacts((request.batch.patches ?? []).map(({ id }) => id));
        break;
      case 'nodes':
      case 'find':
      case 'page':
        await this.fileNodes(await this.ask<'nodes'>(request));
        break;
      case 'supports':
      case 'uses':
        this.fileSupports(await this.ask<'supports'>(request));
        break;
      case 'unsettled': {
        this.fileRulings(await this.ask<'unsettled'>(request));
        // Those that a later commit settled are not among them today.
        const settled = [...this.settledLater].map((id) => `ruling:${id}`);
        this.fileRulings(await this.ask<'rulings'>({ op: 'rulings', keys: settled }));
        break;
      }
      case 'rulings':
      case 'proposals':
        this.fileRulings(await this.ask<'rulings'>(request));
        break;
      case 'moments': {
        const events = request.events.filter((event) => this.wasThere({ event_id: event }));
        const then = await this.store.read({ op: 'moments', events });
        return [...then, ...(this.map.answer(request) as StoreReplies['moments'])];
      }
      case 'holding':
        return this.store.read(request);
      case 'copies':
      case 'links': {
        const copies = await this.store.read(request);
        return copies.filter((copy) => copy.created_at <= this.at);
      }
      case 'keptReceipts':
      case 'kept':
        // Who was given an answer in the past is not told what a branch makes of it.
        return [];
    }
    return this.map.answer(request);
  };
}
