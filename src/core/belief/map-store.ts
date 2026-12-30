import type {
  Batch,
  BeliefHead,
  BeliefNode,
  BeliefNotice,
  BeliefReceipt,
  BeliefRuling,
  BeliefSupport,
  Copy,
  StoreReplies,
  StoreReply,
  StoreRequest,
} from '../../contracts/belief.js';
import { ConflictError } from '../../contracts/errors.js';
import { matchesScope, scopeValues } from '../../contracts/identity.js';
import { compareTemporalIds } from '../../contracts/temporal.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../../contracts/types.js';

/** The requests for what others than programs write. */
export type WrittenRequest = Extract<StoreRequest, { op: 'holding' | 'copies' | 'links' }>;

/** What the store of one tenant needs from its host: the fact rows, and an event for each commit. */
export interface BeliefHost {
  /** Logs the commit and gives its event and second. `ids` has the stored id of each new belief row. */
  record(batch: Batch, ids: ReadonlyMap<number, number>): { event: string; time: number };
  insertFact(
    row: NewKnowledgeMemory & Partial<Pick<KnowledgeMemory, 'retired_reason'>>,
  ): KnowledgeMemory;
  /** An empty patch only reads. */
  patchFact(id: number, patch: Partial<KnowledgeMemory>): KnowledgeMemory;
  /** For a host that can roll back: how to take back a change. */
  note?(takeBack: () => void): void;
  /** The id that a fact has now, for a host that cannot show a hidden row again and makes another. */
  current?(fact: number): number;
  /** What else is stored, for a host that can look through it. */
  written?(request: WrittenRequest): number[] | Copy[];
  /** The copy of a row that is held and handed out. */
  keep?<T extends object>(row: T): T;
  /** New rows get ids above this one, for a host that files rows of another store too. */
  above?: number;
}

type Rows<T> = Map<number, T>;

/** Rows as a store answers with them. */
export interface Filed {
  nodes?: BeliefNode[];
  supports?: BeliefSupport[];
  rulings?: BeliefRuling[];
}

/** What only one node of a tenant may have, as the unique indexes of the SQL stores say it too. */
const identityOf = (node: BeliefNode): string => {
  const { kind, ref_kind, ref_id, start_offset, end_offset, origin, stance, said_at } = node;
  const isSource = kind === 'source';
  return JSON.stringify([
    ...[kind, ref_kind, ref_id, start_offset, end_offset, origin, stance, said_at],
    isSource && node.voice,
    isSource && ref_kind === 'fact' && node.event_id,
    kind === 'part' && node.value_key,
  ]);
};

/** Whether nothing in the batch changes anything. */
export const onlyReads = ({ patches = [], ...rows }: Batch): boolean =>
  patches.every(({ patch }) => Object.keys(patch).length === 0) &&
  Object.values(rows).every((added) => added.length === 0);

/** The belief rows of one tenant in process memory. */
export class BeliefMap {
  head: BeliefHead = {
    last_event_id: '0',
    last_recorded_at: 0,
    last_ruling_id: 0,
    cutover_event_id: null,
    upgrade_cursor: null,
  };
  readonly nodes: Rows<BeliefNode> = new Map();
  readonly supports: Rows<BeliefSupport> = new Map();
  readonly rulings: Rows<BeliefRuling> = new Map();
  readonly receipts: Rows<BeliefReceipt> = new Map();
  readonly notices: Rows<BeliefNotice> = new Map();
  /** When each commit was made, by its event. */
  private readonly times = new Map<string, number>();
  /** Ids by what they are looked up by, as in `slot db` or `uses 12`. */
  private readonly index = new Map<string, number[]>();

  constructor(private readonly host: BeliefHost) {}

  private put<T extends object>(rows: Rows<T>, id: number, row: T): void {
    const before = rows.get(id);
    this.host.note?.(() => (before === undefined ? rows.delete(id) : rows.set(id, before)));
    rows.set(id, this.host.keep?.(row) ?? row);
  }

  private moveHead(head: BeliefHead): void {
    const before = this.head;
    this.host.note?.(() => (this.head = before));
    this.head = this.host.keep?.(head) ?? head;
  }

  answer = (request: StoreRequest): StoreReply => {
    switch (request.op) {
      case 'head':
        return this.head;
      case 'nodes':
        return request.ids.flatMap((id) => this.nodes.get(id) ?? []);
      case 'find': {
        const { by, keys, scope, values } = request;
        const found = this.lookUp(this.nodes, by, keys, scope && scopeValues(scope).join('\n'));
        return values
          ? found.filter(({ value_key: value }) => value !== null && values.includes(value))
          : found;
      }
      case 'facts':
        return request.ids.map((id) => this.host.patchFact(id, {}));
      case 'supports':
        return this.lookUp(this.supports, 'supports', request.out);
      case 'uses':
        return this.lookUp(this.supports, 'uses', request.in);
      case 'rulings':
        return this.lookUp(this.rulings, 'rulings', request.keys);
      case 'proposals':
        return this.openProposals(request.before).slice(0, request.limit);
      case 'unsettled':
        return [...this.rulings.values()].filter((ruling) => !ruling.settled);
      case 'moments':
        return request.events.flatMap((event) => {
          const time = this.times.get(event);
          return time === undefined ? [] : { of: event, at: { event, time } };
        });
      case 'page':
        return [...this.nodes.values()]
          .filter((node) => node.node_id > request.after)
          .sort((a, b) => a.node_id - b.node_id)
          .slice(0, request.limit);
      case 'keptReceipts':
        return this.touchedReceipts(request);
      case 'kept':
        return [...this.receipts.values()].filter(
          ({ label, closed_at: closed, home_scope: home }) =>
            label !== null && closed === null && matchesScope(home, request.scope),
        );
      case 'look':
        for (const id of request.ids)
          this.put(this.receipts, id, { ...this.receipts.get(id)!, ...request.now });
        return null;
      case 'receipts':
        return [...this.receipts.values()].filter(
          ({ event_id: event, home_scope: home, digest, label, context }) =>
            (label === null || !('said' in context)) &&
            digest === (request.digest ?? digest) &&
            matchesScope(home, request.scope) &&
            compareTemporalIds(event, request.after) > 0 &&
            compareTemporalIds(event, request.to) <= 0,
        );
      case 'holding':
      case 'copies':
      case 'links':
        return this.host.written?.(request) ?? [];
      case 'commit':
        return this.commit(request.batch);
    }
  };

  private lookUp<T>(rows: Rows<T>, by: string, keys: (string | number)[], scope = ''): T[] {
    const ids = new Set(keys.flatMap((key) => this.index.get(`${by}${scope} ${key}`) ?? []));
    return [...ids].sort((a, b) => a - b).map((id) => rows.get(id)!);
  }

  private enter(id: number, by: string, ...keys: (string | number | null)[]): void {
    for (const key of new Set(keys)) {
      if (key === null) continue;
      const place = `${by} ${key}`;
      const ids = this.index.get(place);
      if (ids) ids.push(id);
      else this.index.set(place, [id]);
      this.host.note?.(() => (ids ? ids.pop() : this.index.delete(place)));
    }
  }

  private openProposals(before: number): BeliefRuling[] {
    const all = [...this.rulings.values()];
    const decided = new Set(
      all.filter(({ act }) => act !== 'propose').map(({ refers_to: id }) => id),
    );
    return all
      .filter(({ act, ruling_id: id }) => act === 'propose' && id < before && !decided.has(id))
      .reverse();
  }

  /** Files what is held on a fact under its new id. */
  moveFact(from: number, to: number): void {
    for (const node of this.lookUp(this.nodes, 'ref', [`fact:${from}`])) {
      this.put(this.nodes, node.node_id, { ...node, ref_id: to });
      for (const scope of ['', scopeValues(node).join('\n')])
        this.enter(node.node_id, `ref${scope}`, `fact:${to}`);
    }
    for (const ruling of this.lookUp(this.rulings, 'rulings', [`fact:${from}`])) {
      this.put(this.rulings, ruling.ruling_id, { ...ruling, ref_id: to });
      this.enter(ruling.ruling_id, 'rulings', `fact:${to}`);
    }
  }

  /** Files rows as another store holds them. */
  file({ nodes = [], supports = [], rulings = [] }: Filed): void {
    for (const node of nodes) this.fileNode(node);
    for (const support of supports) this.fileSupport(support);
    for (const ruling of rulings) this.fileRuling(ruling);
  }

  private fileNode(node: BeliefNode): void {
    this.put(this.nodes, node.node_id, node);
    for (const scope of ['', scopeValues(node).join('\n')]) {
      this.enter(node.node_id, `ref${scope}`, `${node.ref_kind}:${node.ref_id}`);
      this.enter(node.node_id, `claim${scope}`, node.claim_key);
      this.enter(node.node_id, `slot${scope}`, node.slot_key);
      this.enter(node.node_id, `origin${scope}`, node.origin);
    }
  }

  private fileSupport(support: BeliefSupport): void {
    this.put(this.supports, support.support_id, support);
    this.enter(support.support_id, 'supports', support.out_node);
    this.enter(support.support_id, 'uses', ...support.inputs);
  }

  private fileRuling(ruling: BeliefRuling): void {
    const { ruling_id: id, ref_kind: kind, ref_id: ref } = ruling;
    this.put(this.rulings, id, ruling);
    this.enter(id, 'rulings', `ruling:${id}`, `${kind}:${ref}`, ruling.claim_key, ruling.slot_key);
  }

  private touchedReceipts({
    claims,
    slots,
    words,
  }: Extract<StoreRequest, { op: 'keptReceipts' }>): BeliefReceipt[] {
    const slotted = this.lookUp(this.nodes, 'slot', slots);
    const ids = claims.concat(slotted.map((node) => node.node_id));
    const shown = this.lookUp(this.supports, 'uses', ids).filter(({ role }) => role === 'shown');
    const turns = new Set(shown.map(({ out_node }) => this.nodes.get(out_node)!.ref_id));
    return [...this.receipts.values()].filter((receipt) => {
      const asked = receipt.question.toLowerCase().split(/[^\p{L}\p{N}]+/u);
      const kept = receipt.label !== null && receipt.closed_at === null;
      const touched = receipt.turn_id !== null && turns.has(receipt.turn_id);
      return kept && (touched || words.some((word) => asked.includes(word)));
    });
  }

  private commit(batch: Batch): StoreReplies['commit'] {
    const ids = new Map<number, number>();
    const stored = <Id extends number | null>(id: Id): Id =>
      id !== null && ids.has(id) ? (ids.get(id) as Id) : id;
    const refIn = <Row extends { ref_kind: string | null; ref_id: number | null }>(
      row: Row,
    ): Row['ref_id'] => {
      const id = stored(row.ref_id);
      return row.ref_kind === 'fact' && id !== null ? (this.host.current?.(id) ?? id) : id;
    };
    const allot = <T>(rows: Rows<unknown>, added: T[] = [], idOf: (row: T) => number) =>
      added.forEach((row, i) => ids.set(idOf(row), (this.host.above ?? 0) + rows.size + i + 1));
    allot(this.nodes, batch.nodes, (row) => row.node_id);
    allot(this.supports, batch.supports, (row) => row.support_id);
    allot(this.rulings, batch.rulings, (row) => row.ruling_id);
    allot(this.receipts, batch.receipts, (row) => row.receipt_id);
    allot(this.notices, batch.notices, (row) => row.notice_id);
    const { event, time } = onlyReads(batch)
      ? { event: this.head.last_event_id, time: this.head.last_recorded_at }
      : this.host.record(batch, ids);

    const facts = new Map<number, KnowledgeMemory>();
    const later: NonNullable<Batch['patches']> = [];
    for (const { id, row } of batch.facts ?? []) {
      const fact = this.host.insertFact({ ...row, superseded_by_id: null } as typeof row);
      ids.set(id, fact.id);
      facts.set(fact.id, fact);
      if (row.superseded_by_id)
        later.push({ id, patch: { superseded_by_id: row.superseded_by_id } });
    }
    for (const { id, patch } of [...later, ...(batch.patches ?? [])]) {
      const by = patch.superseded_by_id;
      const fact = this.host.patchFact(
        stored(id),
        by ? { ...patch, superseded_by_id: stored(by) } : patch,
      );
      facts.set(fact.id, fact);
    }

    for (const row of batch.nodes ?? []) {
      const [node_id, ref_id, witness] = [stored(row.node_id), refIn(row)!, stored(row.witness)];
      const node = { ...row, node_id, ref_id, witness, event_id: event };
      const place = identityOf(node);
      const beside = this.lookUp(this.nodes, 'ref', [`${node.ref_kind}:${ref_id}`]);
      if (beside.some((held) => identityOf(held) === place))
        throw new ConflictError(`Belief: ${place} has a node already`);
      this.fileNode(node);
    }
    for (const row of batch.supports ?? []) {
      const [support_id, out_node] = [stored(row.support_id), stored(row.out_node)];
      this.fileSupport({
        ...row,
        support_id,
        out_node,
        inputs: row.inputs.map(stored),
        event_id: event,
      });
    }
    for (const row of batch.rulings ?? []) {
      const [ruling_id, node_id, ref_id] = [stored(row.ruling_id), stored(row.node_id), refIn(row)];
      this.fileRuling({
        ...row,
        ruling_id,
        node_id,
        ref_id,
        replacement: stored(row.replacement),
        event_id: event,
      });
    }
    for (const row of batch.receipts ?? []) {
      const receipt_id = stored(row.receipt_id);
      this.put(this.receipts, receipt_id, { ...row, receipt_id, event_id: event });
    }
    for (const row of batch.notices ?? []) {
      const notice_id = stored(row.notice_id);
      this.put(this.notices, notice_id, { ...row, notice_id, cause_event_id: event });
    }
    for (const held of batch.standings ?? []) {
      const node = this.nodes.get(held.node_id)!;
      this.put(this.nodes, held.node_id, { ...node, ...held, witness: stored(held.witness) });
    }
    for (const id of batch.settled ?? [])
      this.put(this.rulings, id, { ...this.rulings.get(id)!, settled: true });
    if (!this.times.has(event)) this.host.note?.(() => this.times.delete(event));
    this.times.set(event, time);
    this.moveHead({
      ...this.head,
      last_event_id: event,
      last_recorded_at: time,
      last_ruling_id: this.rulings.size,
    });
    return { event, ids, facts: [...facts.values()] };
  }
}
