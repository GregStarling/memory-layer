import type {
  Batch,
  BeliefNode,
  BeliefRuling,
  BeliefSupport,
  NodeStanding,
  Overlay,
  Principal,
  Ref,
  Standing,
  StoreReplies,
} from '../../contracts/belief.js';
import { KEPT } from '../../adapters/shared/input.js';
import { ResourceNotFoundError } from '../../contracts/errors.js';
import { normalizeScope } from '../../contracts/identity.js';
import type { MemoryScope, NormalizedMemoryScope } from '../../contracts/identity.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../../contracts/types.js';
import { MEMORY_VISIBILITY_CLASSES } from '../../contracts/visibility-class.js';
import { believed, COMPUTED, Graph, nodeId, pick } from './graph.js';
import { ask, type Program } from './program.js';
import { reportedBy } from './stand.js';

/** A row and what was linked to it. */
export interface Link {
  claim: BeliefNode;
  support: BeliefSupport;
}

/** A change in the making. Several steps may add to one draft, and one commit writes it. */
export interface Draft {
  graph: Graph;
  scope: NormalizedMemoryScope;
  now: number;
  /** The event of the commit, as far as the program can know it. */
  event: string;
  facts: Map<number, NewKnowledgeMemory>;
  /** Each new statement or conclusion: the rows it went to, and the row as it was given. */
  told: { links: Link[]; given: NewKnowledgeMemory }[];
  /** The next free id for a new row, below zero. */
  nextId: number;
}

/** The first request of every program locks the tenant, so all that follows is read in order. */
export function* open(
  scope: MemoryScope,
  now = Math.floor(Date.now() / 1000),
  graph = new Graph(),
): Program<Draft> {
  const head = yield* ask({ op: 'head' });
  return {
    graph,
    scope: normalizeScope(scope),
    now: Math.max(now, head.last_recorded_at),
    event: String(BigInt(head.last_event_id) + 1n),
    facts: new Map(),
    told: [],
    nextId: -1,
  };
}

export const NEW = {
  standing: 'rejected',
  voices: 0,
  authority: 0,
  level: 0,
  witness: null,
} as const;
export const NO_SOURCE = {
  origin: null,
  voice: null,
  occasion: null,
  stance: null,
  said_at: null,
  carried_state: null,
} as const;
export const NO_KEYS = { claim_key: null, slot_key: null, value_key: null } as const;
export const refKey = (ref: Ref): string => `${ref.kind}:${ref.id}`;

type Given = keyof typeof NEW | 'node_id' | 'event_id' | keyof NormalizedMemoryScope;
export type NodeFields = Omit<BeliefNode, Given>;

export function addNode(
  draft: Draft,
  fields: NodeFields,
  scope: MemoryScope = draft.scope,
): BeliefNode {
  const node = {
    ...normalizeScope(scope),
    ...NEW,
    ...fields,
    node_id: draft.nextId--,
    event_id: draft.event,
  };
  draft.graph.addNode(node);
  return node;
}

export function* link(
  draft: Draft,
  out: BeliefNode,
  role: BeliefSupport['role'],
  inputs: number[],
  recipe: string | null = null,
): Program<BeliefSupport> {
  const wanted = new Set(inputs);
  yield* draft.graph.loadSupports([out.node_id]);
  const known = draft.graph
    .supportsOf(out.node_id)
    .find(
      (support) =>
        support.role === role &&
        support.recipe === recipe &&
        support.inputs.length === wanted.size &&
        support.inputs.every((id) => wanted.has(id)),
    );
  if (known) return known;
  const support: BeliefSupport = {
    support_id: draft.nextId--,
    out_node: out.node_id,
    event_id: draft.event,
    role,
    recipe,
    inputs: [...wanted],
  };
  draft.graph.addSupport(support);
  return support;
}

export const notFound = (ref: Ref) =>
  new ResourceNotFoundError(`Belief: nothing is recorded for ${refKey(ref)}`);

/** Every node for exactly this stretch. */
export function* nodesAt(graph: Graph, ref: Ref): Program<BeliefNode[]> {
  const { start = -1, end = -1 } = ref;
  const nodes = yield* graph.find('ref', [refKey(ref)]);
  return nodes.filter((node) => node.start_offset === start && node.end_offset === end);
}

/** The claim there, or of the lines that a text has had there the one that was noted last. */
export function* madeAt(graph: Graph, ref: Ref): Program<BeliefNode | undefined> {
  return (yield* nodesAt(graph, ref)).filter((node) => node.kind !== 'source').at(-1);
}

type RulingFields = Pick<BeliefRuling, 'act' | 'reason' | 'home_scope'> & Partial<BeliefRuling>;

export function addRuling(draft: Draft, by: Principal, fields: RulingFields): BeliefRuling {
  const ruling: BeliefRuling = {
    ...NO_KEYS,
    node_id: null,
    ref_kind: null,
    ref_id: null,
    start_offset: null,
    end_offset: null,
    reach: 'scope',
    refers_to: null,
    proposes: null,
    replacement: null,
    ruled_at: draft.now,
    ...fields,
    ruling_id: draft.nextId--,
    event_id: draft.event,
    by_principal: by.id,
    by_voice: by.voice,
    settled: true,
  };
  draft.graph.addRuling(ruling);
  return ruling;
}

const STRETCH = ['ref_kind', 'ref_id', 'start_offset', 'end_offset'] as const;

/** The storage columns identifying a reference, with -1 for a whole row. */
export const placeAt = ({ kind, id, start, end }: Ref) => ({
  ref_kind: kind,
  ref_id: id,
  start_offset: start ?? -1,
  end_offset: end ?? -1,
});

export function stretchesOf(rows: ReturnType<typeof placeAt>[]) {
  const places = rows.map((row) => pick(row, STRETCH));
  return new Map(places.map((place) => [Object.values(place).join(), place])).values();
}

export const aboutNode = (node: BeliefNode, scope: MemoryScope) => ({
  ...pick(node, ['node_id', ...STRETCH, 'claim_key', 'value_key']),
  // That one report is wrong says nothing about the others.
  slot_key: reportedBy(node) === null ? node.slot_key : null,
  home_scope: normalizeScope(scope),
});

export interface Committed {
  event: string;
  /** The stored id for each one below zero. */
  ids: ReadonlyMap<number, number>;
  /** The stored id of what a node or ruling refers to. */
  refId(place: Pick<BeliefRuling, 'ref_kind' | 'ref_id'>): number;
  facts: KnowledgeMemory[];
  /** Those of them that are new. */
  made: KnowledgeMemory[];
  overlay: Overlay;
}

/**
 * Writes the draft with all that follows from it, and when `settling` from the rulings that wait
 * for that. `read` names facts to return even if unchanged.
 */
export function* commit(draft: Draft, read: number[] = [], settling = true): Program<Committed> {
  const { graph, facts, event } = draft;
  const unsettled = settling ? yield* ask({ op: 'unsettled' }) : [];
  const computed = yield* graph.recompute(unsettled);
  const overlay = settling ? computed : withoutWaiting(graph, computed);
  const { nodes, supports, rulings } = graph.change;
  const patches = new Map<number, Patch>(read.filter((id) => id > 0).map((id) => [id, {}]));
  const moved: BeliefNode[] = [];
  for (const held of overlay.values()) {
    const node = graph.node(held.node_id);
    if (node.kind !== 'claim') continue;
    if (held.standing !== node.standing || node.node_id < 0) moved.push(node);
    if (facts.has(node.ref_id)) continue;
    if (held.standing !== node.standing) {
      const patch = rowState(draft, node, held);
      // Restore the support for dependents, but keep the earlier row archived
      // when the same claim has already been restated for the same readers.
      if (held.standing === 'trusted' && rulings.some((r) => r.act === 'restore')) {
        const same = yield* graph.find('claim', [node.claim_key!], normalizeScope(node));
        const newer = same.filter((n) => n.ref_id > node.ref_id &&
          n.visibility_class === node.visibility_class && n.slot_key === node.slot_key);
        const ids = newer.map((n) => n.ref_id);
        const rows = ids.length ? yield* ask({ op: 'facts', ids }) : [];
        if (rows.some((r) => r.retired_at === null && r.knowledge_state === 'trusted'))
          Object.assign(patch, { retired_at: draft.now, retired_reason: 'maintenance' });
      }
      patches.set(node.ref_id, patch);
    } else if (held.voices !== node.voices && node.node_id > 0)
      patches.set(node.ref_id, rowVoices(held));
  }
  for (const { links, given } of draft.told) {
    const back = yield* putAway(
      graph,
      links.filter(({ claim }) => reaches(claim, given)),
    );
    if (back)
      patches.set(back.ref_id, {
        ...patches.get(back.ref_id),
        retired_at: null,
        retired_reason: null,
      });
  }
  yield* keepWhatWas(patches);
  const standings = [...overlay.values()].filter((held) => held.node_id > 0);
  const batch: Batch = {
    facts: nodes.flatMap((node) => {
      const row = node.kind === 'claim' && facts.get(node.ref_id);
      if (!row) return [];
      return [
        {
          id: node.ref_id,
          row: { ...row, ...asKept(row, rowState(draft, node, graph.standing(node.node_id))) },
        },
      ];
    }),
    patches: [...patches].map(([id, patch]) => ({ id, patch })),
    nodes: nodes.map(({ event_id: _, ...node }) => ({ ...node, ...graph.standing(node.node_id) })),
    supports: supports.map(({ event_id: _, ...support }) => support),
    rulings: rulings.map(({ event_id: _, ...ruling }) => ruling),
    notices: yield* noticesFor(draft, moved),
    standings,
    before: standings.map((held) => standingOf(graph.node(held.node_id))),
    settled: unsettled.map((ruling) => ruling.ruling_id),
  };
  const isEmpty = Object.values(batch).every((rows) => rows.length === 0);
  const done = isEmpty
    ? { event, ids: new Map<number, number>(), facts: [] }
    : yield* ask({ op: 'commit', batch });
  const news = new Set([...facts.keys()].map((id) => done.ids.get(id)));
  const made = done.facts.filter(({ id }) => news.has(id));
  return { ...done, made, overlay, refId: refIds(done) };
}

export const standingOf = (node: BeliefNode): NodeStanding =>
  pick(node, ['node_id', ...COMPUTED]);

/** Settles what earlier rulings left to be settled. It locks the tenant for whoever runs it. */
export function* settle(scope: MemoryScope, now?: number): Program<void> {
  yield* commit(yield* open(scope, now));
}

const refIds =
  ({ ids, moved }: Pick<StoreReplies['commit'], 'ids' | 'moved'>): Committed['refId'] =>
  ({ ref_kind: kind, ref_id: id }) =>
    ids.get(id!) ?? (kind === 'fact' ? moved?.get(id!) : undefined) ?? id!;

/** Leaves out the stored claims and parts that a ruling keeps out which is still to be settled. */
function withoutWaiting(graph: Graph, overlay: Overlay): Overlay {
  const waits = (id: number) =>
    id > 0 &&
    graph.node(id).kind !== 'source' &&
    graph.verdict(id).binding.some((ruling) => !ruling.settled);
  return new Map([...overlay].filter(([id]) => !waits(id)));
}

const breadth = ({
  visibility_class: seen,
}: Pick<NewKnowledgeMemory, 'visibility_class'>): number =>
  MEMORY_VISIBILITY_CLASSES.indexOf(seen ?? 'private');

/** Whether the row that is held can be read by all who are to read the new one. */
export const reaches = (held: BeliefNode, given: NewKnowledgeMemory): boolean =>
  breadth(held) >= breadth(given);

/** The row to bring back when new words count for a claim and maintenance has put away all that hold it. */
function* putAway(graph: Graph, links: Link[]): Program<BeliefNode | undefined> {
  const held = links.filter(({ claim }) => believed(graph.standing(claim.node_id).standing));
  const counts = ({ claim, support }: Link) =>
    graph.verdict(claim.node_id).counted.includes(support);
  const heard = held.filter((link) => link.support.support_id < 0 && counts(link));
  const ids = held.map(({ claim }) => claim.ref_id);
  if (heard.length === 0 || ids.some((id) => id < 0)) return undefined;
  const rows = yield* ask({ op: 'facts', ids });
  return rows.every((row) => row.retired_at !== null) ? heard.at(-1)!.claim : undefined;
}

type Patch = NonNullable<Batch['patches']>[number]['patch'];

/** What a host keeps on purpose of a model is more than a guess, though nobody has stated it. */
const asKept = (row: Pick<NewKnowledgeMemory, 'verification_notes'>, patch: Patch): Patch =>
  patch.knowledge_state === 'candidate' && row.verification_notes === KEPT
    ? { ...patch, knowledge_state: 'provisional', trust_score: trustIn('provisional', 0) }
    : patch;

/** A row that was retired before keeps that date, by which the past is read, and what was kept stays so. */
function* keepWhatWas(patches: Map<number, Patch>): Program<void> {
  const ids = [...patches].flatMap(([id, { retired_at: away, knowledge_state: state }]) =>
    away || state === 'candidate' ? id : [],
  );
  if (ids.length === 0) return;
  for (const row of yield* ask({ op: 'facts', ids })) {
    const patch = asKept(row, patches.get(row.id)!);
    const isGone = patch.retired_at && row.retired_at !== null;
    patches.set(row.id, isGone ? { ...patch, retired_at: row.retired_at } : patch);
  }
}

const rowVoices = ({ standing, voices }: Pick<NodeStanding, 'standing' | 'voices'>): Patch => ({
  evidence_count: voices,
  confirmation_count: voices,
  trust_score: trustIn(standing, voices),
  verification_status: voices > 1 ? 'corroborated' : 'unverified',
});

/** The standing as a number, for hosts and rankings that want one. Nothing is computed from it. */
export function trustIn(standing: Standing, voices: number): number {
  if (standing === 'trusted') return voices > 1 ? 0.95 : 0.9;
  if (standing === 'provisional') return 0.55;
  return standing === 'candidate' ? 0.3 : 0.15;
}

/** The public row says `disputed` and gives a reason where the engine says `rejected`. */
function rowState({ graph, now }: Draft, node: BeliefNode, held: NodeStanding): Patch {
  const out = held.standing === 'rejected';
  const doubted = out || held.standing === 'disputed';
  const { binding } = graph.verdict(node.node_id);
  const reason = binding[0]?.reason ?? (out ? 'nothing it rests on stands' : 'denied');
  const gone = held.standing === 'superseded';
  const successor = gone ? successorOf(graph, node, binding) : undefined;
  // Closed, and nothing has taken its place.
  const away = out || (gone && !successor && binding.length > 0);
  return {
    ...rowVoices(held),
    knowledge_state: held.standing === 'rejected' ? 'disputed' : held.standing,
    disputed_at: doubted ? now : null,
    dispute_reason: doubted ? reason : null,
    contradiction_score: held.standing === 'disputed' ? 1 : 0,
    retired_at: away ? now : null,
    retired_reason: away ? reason : null,
    superseded_at: gone ? now : null,
    superseded_by_id: successor?.ref_id ?? null,
  };
}

/** What holds the slot of a claim now, or else what a ruling put in its place. */
function successorOf(
  graph: Graph,
  node: BeliefNode,
  binding: BeliefRuling[],
): BeliefNode | undefined {
  const holder = graph.holder(node)?.node;
  if (holder && holder.node_id !== node.node_id) return holder;
  const replacement = binding.find((ruling) => ruling.replacement !== null)?.replacement;
  return replacement ? graph.node(replacement) : undefined;
}

function* noticesFor(draft: Draft, claims: BeliefNode[]): Program<NonNullable<Batch['notices']>> {
  if (claims.length === 0) return [];
  const slots = claims.flatMap((node) => node.slot_key ?? []);
  const receipts = yield* ask({
    op: 'keptReceipts',
    claims: claims.map(nodeId).filter((id) => id > 0),
    slots: [...new Set(slots)],
    words: [...new Set(claims.flatMap((node) => node.claim_key!.split(' ')))],
  });
  return receipts.map(({ receipt_id }) => ({
    notice_id: draft.nextId--,
    receipt_id,
    state: 'pending',
  }));
}
