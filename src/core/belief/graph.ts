import type {
  BeliefNode,
  BeliefRuling,
  BeliefSupport,
  NodeStanding,
  Overlay,
  Standing,
} from '../../contracts/belief.js';
import { matchesScope, normalizeScope, scopeValues } from '../../contracts/identity.js';
import type { MemoryScope, NormalizedMemoryScope } from '../../contracts/identity.js';
import { VOICES, type Voice } from '../../contracts/statement.js';
import { ask, run, type Program } from './program.js';
import {
  displaced,
  holderOf,
  judge,
  rank,
  reportedBy,
  reportsOf,
  standing,
  withdrawal,
} from './stand.js';
import type { Holder, Verdict } from './stand.js';

export const unique = <T>(items: Iterable<T>): T[] => [...new Set(items)];
export const nodeId = (node: BeliefNode): number => node.node_id;
const isStored = (id: number): boolean => id > 0;

const KEY_OF = {
  ref: (row: BeliefNode | BeliefRuling) =>
    row.ref_kind === null ? null : `${row.ref_kind}:${row.ref_id}`,
  claim: (row: BeliefNode | BeliefRuling) => row.claim_key,
  slot: (row: BeliefNode | BeliefRuling) => row.slot_key,
};
type By = keyof typeof KEY_OF;
const BY = ['ref', 'claim', 'slot'] as const;
/** What a claim is reported by falls with it, so a report is found under that claim as well. */
const keysOf = (row: BeliefNode | BeliefRuling) => [
  ...BY.map((by) => KEY_OF[by](row)),
  reportedBy(row),
];

/** Asks for what is not known yet, and files each row under all of its keys. */
function* load<Key, Row>(
  known: Map<Key, Row[]>,
  keys: Key[],
  fetch: (missing: Key[]) => Program<Row[]>,
  filed: (row: Row) => (Key | null)[],
): Program<void> {
  const missing = new Set<Key>();
  for (const key of keys) if (!known.has(key)) missing.add(key);
  if (missing.size === 0) return;
  // Empty lookups share a read-only miss. Only keys with matches need their own array.
  const empty: Row[] = [];
  for (const key of missing) known.set(key, empty);
  for (const row of yield* fetch([...missing])) {
    for (const key of new Set(filed(row)))
      if (key !== null && missing.has(key)) {
        const rows = known.get(key)!;
        if (rows === empty) known.set(key, [row]);
        else rows.push(row);
      }
  }
}

function file<Key, Row>(rows: Map<Key, Row[]>, keys: (Key | null)[], row: Row): void {
  for (const key of new Set(keys)) {
    if (key === null) continue;
    const held = rows.get(key);
    if (held) held.push(row);
    else rows.set(key, [row]);
  }
}

/** The scope that all of them are in, if it is one. */
const onlyScope = (scopes: MemoryScope[]): NormalizedMemoryScope | undefined =>
  scopes.length > 0 && scopes.every((scope) => matchesScope(scope, scopes[0]))
    ? normalizeScope(scopes[0])
    : undefined;

const slotOf = (node: BeliefNode): string => [node.slot_key, ...scopeValues(node)].join('\n');

export interface Rows {
  nodes: BeliefNode[];
  supports: BeliefSupport[];
  rulings: BeliefRuling[];
}

/** Supports that would hold a node up, if those that count give it one of these voices. */
export interface Way {
  links: BeliefSupport[];
  counted: BeliefSupport[];
  voices: number[];
}

/** So many words are tried beside what is not enough by itself. */
const TRIED = 64;

/**
 * The part of a tenant's graph that a program has read, with a change laid over it. Nothing
 * here writes: commit the overlay and it is a correction, read through it and it is a branch.
 */
export class Graph {
  /** What a change adds to the stored rows, with ids below zero until it is committed. */
  readonly change: Rows = { nodes: [], supports: [], rulings: [] };
  private readonly nodes = new Map<number, BeliefNode>();
  private readonly supports = new Map<number, BeliefSupport[]>();
  private readonly users = new Map<number, BeliefSupport[]>();
  private readonly rulings = new Map<string, BeliefRuling[]>();
  /** The nodes found, by what was asked for and in which scope. */
  private readonly found = new Map<string, Map<string, BeliefNode[]>>();
  /** The rows of the change, under the keys by which stored ones are asked for. */
  private readonly added = {
    nodes: {
      ref: new Map<string, BeliefNode[]>(),
      claim: new Map<string, BeliefNode[]>(),
      slot: new Map<string, BeliefNode[]>(),
    },
    supports: new Map<number, BeliefSupport[]>(),
    users: new Map<number, BeliefSupport[]>(),
    rulings: new Map<string, BeliefRuling[]>(),
  };
  private readonly verdicts = new Map<number, Verdict>();
  /** Verdicts that a change since then does not bear on: it was about something else in the slot. */
  private readonly kept = new Map<number, Verdict>();
  private readonly holders = new Map<string, Holder | null>();
  private readonly now = new Map<number, NodeStanding>();

  /**
   * With `apart` the change is judged by itself: neither the rulings that are stored are read, nor
   * the claims that share a text or a slot with it.
   */
  constructor(private readonly apart = false) {}

  /** Rebuild a historical graph in memory. Index the rows once, including uses by each input. */
  static judged({ nodes, supports, rulings }: Rows): Graph {
    const graph = new Graph();
    const fresh = nodes.map((node): BeliefNode => ({ ...node, standing: 'rejected' }));
    for (const support of supports) {
      file(graph.supports, [support.out_node], support);
      file(graph.users, support.inputs, support);
    }
    for (const ruling of rulings) file(graph.rulings, keysOf(ruling), ruling);
    run(graph.rebuild(Infinity), ({ op }) => {
      // The first page holds every node. load() groups them by slot on find.
      // For the other reads the indexes above are complete, so a miss means no rows.
      if (op === 'page' || op === 'find') return fresh;
      if (op === 'nodes' || op === 'supports' || op === 'uses' || op === 'rulings') return [];
      throw new Error(`Belief: rows alone do not answer '${op}'`);
    });
    return graph;
  }

  addNode(node: BeliefNode): void {
    this.change.nodes.push(node);
    this.nodes.set(node.node_id, node);
    for (const by of BY) file(this.added.nodes[by], [KEY_OF[by](node)], node);
    this.verdicts.clear();
  }

  addSupport(support: BeliefSupport): void {
    this.change.supports.push(support);
    file(this.added.supports, [support.out_node], support);
    file(this.added.users, support.inputs, support);
    this.verdicts.clear();
    this.kept.delete(support.out_node);
  }

  addRuling(ruling: BeliefRuling): void {
    this.change.rulings.push(ruling);
    file(this.added.rulings, keysOf(ruling), ruling);
    this.verdicts.clear();
    this.kept.clear();
  }

  readonly node = (id: number): BeliefNode => this.nodes.get(id)!;

  sourcesOf(supports: BeliefSupport[]): BeliefNode[] {
    return unique(supports.flatMap(({ inputs }) => inputs))
      .map(this.node)
      .filter(({ kind }) => kind === 'source');
  }

  verdict(id: number): Verdict {
    return this.verdicts.get(id)!;
  }

  standing(id: number): NodeStanding {
    return this.now.get(id) ?? this.nodes.get(id)!;
  }

  holder(node: BeliefNode): Holder | null {
    return node.slot_key === null ? null : (this.holders.get(slotOf(node)) ?? null);
  }

  /** The best voice behind a node, whether or not the node stands. */
  weight(id: number): number {
    const start = rank(this.standing(id).voice);
    return this.verdict(id).words.reduce((best, word) => Math.max(best, word.rank), start);
  }

  supportsOf(id: number): BeliefSupport[] {
    return [...(this.supports.get(id) ?? []), ...(this.added.supports.get(id) ?? [])];
  }

  private usersOf(id: number): BeliefSupport[] {
    return [...(this.users.get(id) ?? []), ...(this.added.users.get(id) ?? [])];
  }

  rulingsOn(node: BeliefNode): BeliefRuling[] {
    const keys = keysOf(node).filter((key) => key !== null);
    return unique(
      [this.rulings, this.added.rulings].flatMap((rows) =>
        keys.flatMap((key) => rows.get(key) ?? []),
      ),
    );
  }

  /** Name the scope, or the values of a slot, if only those matter: a tenant may have one for each of its users. */
  *find(
    by: By,
    keys: string[],
    scope?: NormalizedMemoryScope,
    values?: string[],
  ): Program<BeliefNode[]> {
    if (!keys.length) return [];
    const place = JSON.stringify([by, scope && scopeValues(scope), values]);
    const known = this.found.get(place) ?? new Map<string, BeliefNode[]>();
    this.found.set(place, known);
    const fetch = (missing: string[]) =>
      ask({ op: 'find', by, keys: missing, ...(scope && { scope }), ...(values && { values }) });
    if (by === 'ref' || !this.apart) yield* load(known, keys, fetch, (node) => [KEY_OF[by](node)]);
    const found: BeliefNode[] = [];
    const added: BeliefNode[] = [];
    for (const key of new Set(keys)) {
      for (const node of known.get(key) ?? []) {
        if (!this.nodes.has(node.node_id)) this.nodes.set(node.node_id, node);
        found.push(this.node(node.node_id));
      }
      for (const node of this.added.nodes[by].get(key) ?? []) {
        if (scope && !matchesScope(node, scope)) continue;
        if (!values || values.includes(node.value_key ?? '')) added.push(node);
      }
    }
    // As they were added: their ids fall.
    return added.length ? found.concat(added.sort((a, b) => b.node_id - a.node_id)) : found;
  }

  *loadNodes(ids: number[]): Program<void> {
    const missing = unique(ids).filter((id) => !this.nodes.has(id));
    if (missing.length === 0) return;
    for (const node of yield* ask({ op: 'nodes', ids: missing }))
      this.nodes.set(node.node_id, node);
  }

  *loadSupports(ids: number[]): Program<void> {
    const fetch = (out: number[]) => ask({ op: 'supports', out });
    yield* load(this.supports, ids.filter(isStored), fetch, (support) => [support.out_node]);
    yield* this.loadNodes(
      ids.flatMap((id) => this.supportsOf(id).flatMap((support) => support.inputs)),
    );
  }

  private *loadUsers(ids: number[]): Program<void> {
    const fetch = (used: number[]) => ask({ op: 'uses', in: used });
    yield* load(this.users, ids.filter(isStored), fetch, (support) => support.inputs);
    yield* this.loadNodes(ids.flatMap((id) => this.usersOf(id).map((support) => support.out_node)));
  }

  private *loadRulings(nodes: BeliefNode[]): Program<void> {
    if (this.apart) return;
    const keys = nodes.flatMap(keysOf).filter((key) => key !== null);
    yield* load(this.rulings, keys, (missing) => ask({ op: 'rulings', keys: missing }), keysOf);
    yield* this.loadNodes(
      nodes.flatMap((node) => this.rulingsOn(node).flatMap(({ replacement }) => replacement ?? [])),
    );
  }

  /** Judges the nodes each by itself, and gives the rulings that bind them. */
  *review(nodes: BeliefNode[]): Program<BeliefRuling[][]> {
    const open = nodes.filter((node) => !this.kept.has(node.node_id));
    yield* this.loadSupports(open.map(nodeId));
    yield* this.loadRulings(open);
    for (const node of open) this.kept.set(node.node_id, this.verdictOn(node));
    return nodes.map((node) => this.kept.get(node.node_id)!.binding);
  }

  /** Reads all it takes to judge the nodes, those that share a slot with them included. */
  *prepare(ids: number[]): Program<void> {
    const claims = ids.filter((id) => !this.verdicts.has(id)).map(this.node);
    if (claims.length === 0) return;
    const slotted = claims.filter((node) => node.slot_key !== null);
    const rivals = new Map(slotted.map((node) => [slotOf(node), [] as BeliefNode[]]));
    const slots = slotted.map((node) => node.slot_key!);
    const sharing = yield* this.find('slot', slots, onlyScope(slotted));
    for (const node of sharing) rivals.get(slotOf(node))?.push(node);
    const nodes = sharing.length ? unique([...claims, ...[...rivals.values()].flat()]) : claims;
    yield* this.review(nodes);
    for (const { node_id: id } of nodes) this.verdicts.set(id, this.kept.get(id)!);
    for (const [slot, inSlot] of rivals) {
      this.holders.set(slot, holderOf(inSlot.map((node) => [node, this.verdict(node.node_id)])));
    }
  }

  /**
   * Reads all that decides how the nodes stand, however far back, and gives it with whatever else
   * has been read.
   */
  *ancestry(ids: number[]): Program<Rows> {
    const seen = new Set<number>();
    for (let wave = ids; wave.length > 0; ) {
      yield* this.prepare(wave);
      for (const id of wave) seen.add(id);
      const inputs = wave.flatMap((id) => this.supportsOf(id).flatMap((support) => support.inputs));
      wave = unique(inputs).filter((id) => !seen.has(id) && this.node(id).kind !== 'source');
    }
    yield* this.loadRulings([...this.nodes.values()].filter((node) => node.kind === 'source'));
    // One that names a claim and a place was read for each of them.
    const read = [...this.rulings.values()].flat();
    const rulings = [...new Map(read.map((ruling) => [ruling.ruling_id, ruling])).values()];
    // Who may read a ruling is said by what it names, which may be elsewhere.
    yield* this.find(
      'ref',
      rulings.flatMap((ruling) => KEY_OF.ref(ruling) ?? []),
    );
    return {
      nodes: [...this.nodes.values()].sort((a, b) => a.node_id - b.node_id),
      supports: [...this.supports.values()].flat().sort((a, b) => a.support_id - b.support_id),
      rulings: rulings.sort((a, b) => a.ruling_id - b.ruling_id),
    };
  }

  private verdictOn(node: BeliefNode, supports = this.supportsOf(node.node_id)): Verdict {
    const inputsOf = (support: BeliefSupport) =>
      support.inputs.map((id) => {
        const node = this.node(id);
        const { standing } = this.standing(id);
        return node.standing === standing ? node : { ...node, standing };
      });
    return judge(node, supports, inputsOf, this.rulingsOn(node));
  }

  /** Whether everything stands that the support takes. */
  holds(support: BeliefSupport): boolean {
    return support.role === 'for' && this.carries(support) > 0;
  }

  /**
   * What would do to hold a node up, with nothing else for it and all that is against it: a
   * support that is enough by itself, or one that is not beside a word that answers what is
   * against it. Another value of the slot that is in `line` may be left out as well: it is not
   * only against the node. `isSure` tells whether nothing else would do.
   */
  ways(
    id: number,
    isEnough: (held: Standing) => boolean,
    line: ReadonlySet<number>,
  ): { ways: Way[]; isSure: boolean } {
    const node = this.node(id);
    const supports = this.supportsOf(id);
    const denials = supports.filter((support) => support.role === 'against');
    const judged = [...this.verdicts.keys()].map((other) => this.node(other));
    // In the order of their ids, by which a tie is decided.
    const inSlot = judged
      .filter(
        (other) => other === node || (node.slot_key !== null && slotOf(other) === slotOf(node)),
      )
      .sort((a, b) => a.node_id - b.node_id);
    const outside = inSlot.filter((other) => other === node || !line.has(other.node_id));
    const wayOf = (links: BeliefSupport[]): Way => {
      const verdict = this.verdictOn(node, [...links, ...denials]);
      const verdictOf = (other: BeliefNode) =>
        other === node ? verdict : this.verdict(other.node_id);
      const holders = [inSlot, outside].map((rivals) =>
        holderOf(rivals.map((other) => [other, verdictOf(other)])),
      );
      const isUp = (voice: number): boolean =>
        holders.some((holder) => {
          const isDisplaced = displaced(node, verdict, holder, voice);
          return isEnough(standing(verdict, verdict.words, isDisplaced, voice).standing);
        });
      const { counted } = verdict;
      return { links, counted, voices: counted.length > 0 ? VOICES.map(rank).filter(isUp) : [] };
    };
    const held = supports.filter((support) => this.holds(support));
    const alone = held.map((support) => wayOf([support]));
    const isWeak = ({ voices, links }: Way) => !voices.includes(this.carries(links[0]));
    const weak = alone.filter(isWeak).flatMap(({ links }) => links);
    const words = held.filter((support) => support.recipe === null);
    const isFew = weak.length * words.length <= TRIED;
    const isUp = ({ voices }: Way): boolean => voices.length > 0;
    const beside = weak.map((support) => {
      const others = isFew ? words.filter((word) => word !== support) : [];
      const pairs = others.map((word) => wayOf([support, word])).filter(isUp);
      return { pairs, isSure: pairs.length > 0 || !isUp(wayOf([support, ...others])) };
    });
    return {
      ways: [...alone.filter(isUp), ...beside.flatMap(({ pairs }) => pairs)],
      isSure: isFew && beside.every(({ isSure }) => isSure),
    };
  }

  /** The chain is as strong as its weakest input. */
  private carries({ out_node, inputs }: BeliefSupport): number {
    const { kind } = this.node(out_node);
    let best = inputs.length ? VOICES.length : 0;
    for (const id of inputs) {
      const { standing, voice } = this.standing(id);
      if (!stands(standing, kind)) return 0;
      best = Math.min(best, rank(voice));
    }
    return best;
  }

  private levelOver(support: BeliefSupport): number {
    return 1 + support.inputs.reduce((top, id) => Math.max(top, this.standing(id).level), 0);
  }

  private set(id: number, voice: Voice | null, witness: BeliefSupport | null): void {
    const node = this.node(id);
    const verdict = this.verdict(id);
    const words = verdict.words.filter((word) => this.carries(word.support) > 0);
    this.now.set(id, {
      node_id: id,
      ...standing(
        verdict,
        words,
        displaced(node, verdict, this.holder(node), rank(voice)),
        rank(voice),
      ),
      voice,
      level: witness ? this.levelOver(witness) : 0,
      witness: witness?.support_id ?? null,
    });
  }

  private setSource(node: BeliefNode): void {
    const source = blank(node);
    if (!withdrawal(node, this.rulingsOn(node))) source.standing = 'provisional';
    this.now.set(node.node_id, source);
  }

  /** Users of these inputs, optionally just those relying on them for their current standing. */
  *readersOf(ids: number[], witnessOnly = false): Program<number[]> {
    yield* this.loadUsers(ids);
    const readers = new Set<number>();
    for (const id of ids)
      for (const { out_node, support_id } of this.usersOf(id))
        if (!witnessOnly || this.standing(out_node).witness === support_id) readers.add(out_node);
    return [...readers];
  }

  /**
   * Takes out what has lost its witness and finds no other of the same voice below its own
   * level. Levels fall along witnesses, so nothing holds itself up.
   */
  private *fall(ids: number[]): Program<number[]> {
    const fallen: number[] = [];
    for (let wave = ids; wave.length > 0; wave = yield* this.readersOf(wave, true)) {
      yield* this.prepare(wave);
      wave = wave.filter((id) => {
        const { voice, level, standing: before } = this.standing(id);
        const { ruled, counted } = this.verdict(id);
        const holds = (s: BeliefSupport) =>
          this.carries(s) >= rank(voice) && this.levelOver(s) <= level;
        const witness = voice === null || ruled === 'rejected' ? undefined : counted.find(holds);
        this.set(id, witness ? voice : null, witness ?? null);
        const after = this.standing(id).standing;
        return (
          (voice !== null && !witness) ||
          READERS.some((by) => stands(before, by) && !stands(after, by))
        );
      });
      for (const id of wave) fallen.push(id);
    }
    return fallen;
  }

  /** Puts back what is supported, best voice first, so that no node is lifted twice for one reason. */
  private *rise(pool: Set<number>): Program<void> {
    for (const voice of VOICES) {
      for (let wave = [...pool]; wave.length > 0; ) {
        yield* this.prepare(wave);
        const risen = wave.filter((id) => this.lift(id, voice));
        const shaken = yield* this.fall(yield* this.readersOf(risen, true));
        wave = unique([...(yield* this.readersOf(risen)), ...shaken]);
        for (const id of wave) pool.add(id);
      }
    }
  }

  private lift(id: number, voice: Voice): boolean {
    const { ruled, counted } = this.verdict(id);
    if (ruled === 'rejected' || rank(this.standing(id).voice) >= rank(voice)) return false;
    const able = counted.filter((support) => this.carries(support) >= rank(voice));
    if (able.length === 0) return false;
    this.set(
      id,
      voice,
      able.reduce((a, b) => (this.levelOver(b) < this.levelOver(a) ? b : a)),
    );
    return true;
  }

  /** The nodes that the rulings may change. */
  private *under(rulings: BeliefRuling[], found: Set<number>): Program<void> {
    const near = rulings.every((ruling) => ruling.reach === 'scope');
    const home = near ? onlyScope(rulings.map((ruling) => ruling.home_scope)) : undefined;
    for (const by of BY) {
      const reports = ({ claim_key: claim }: BeliefRuling) => claim && reportsOf(claim);
      const keys = [
        ...rulings.map(KEY_OF[by]),
        ...(by === 'slot' ? rulings.map(reports) : []),
      ].filter((key) => key !== null);
      // One ruling can cover more rows than JavaScript allows arguments in a call.
      const rows = yield* this.find(by, keys, by === 'ref' ? undefined : home);
      for (const node of rows) found.add(node.node_id);
    }
  }

  /** Recomputes what the change and the unsettled rulings touch, and nothing else. */
  *recompute(unsettled: BeliefRuling[] = []): Program<Overlay> {
    const { nodes, supports, rulings } = this.change;
    const touched = new Set(nodes.map(nodeId));
    for (const support of supports) touched.add(support.out_node);
    yield* this.loadNodes([...touched]);
    yield* this.under([...unsettled, ...rulings], touched);
    return yield* this.settle([...touched]);
  }

  private *settle(ids: number[]): Program<Overlay> {
    const sources = ids.filter((id) => this.node(id).kind === 'source').map(this.node);
    yield* this.loadRulings(sources);
    for (const source of sources) this.setSource(source);
    const turned = this.turned(sources.map((source) => source.node_id));
    const claims = ids.filter((id) => this.node(id).kind !== 'source');
    for (const id of yield* this.readersOf(turned)) claims.push(id);
    // What is said in a slot decides over every claim in it.
    this.verdicts.clear();
    this.kept.clear();
    yield* this.prepare(turned.length ? unique(claims) : claims);
    const work = [...this.verdicts.keys()];
    const fallen = yield* this.fall(work);
    const pool = new Set(work);
    for (const id of fallen) pool.add(id);
    for (const id of yield* this.readersOf(this.turned(work))) pool.add(id);
    yield* this.rise(pool);
    yield* this.recount();
    // These were judged by how things stood on the way.
    this.kept.clear();
    const overlay = new Map<number, NodeStanding>();
    for (const [id, held] of this.now) if (!same(held, this.node(id))) overlay.set(id, held);
    return overlay;
  }

  /** The nodes that conclusions or summaries could rest on before and cannot now, or the reverse. */
  private turned(ids: number[]): number[] {
    return ids.filter((id) =>
      READERS.some(
        (by) => stands(this.node(id).standing, by) !== stands(this.standing(id).standing, by),
      ),
    );
  }

  /** An old row keeps its word only while its premises stand, even if something else holds it up. */
  private *recount(): Program<void> {
    const uses = this.turned([...this.now.keys()]).flatMap((id) => this.usersOf(id));
    const beside = uses
      .filter((support) => support.inputs.length > 1)
      .map((support) => support.out_node);
    yield* this.prepare(unique(beside));
    for (const [id, { words }] of this.verdicts) {
      if (words.every((word) => word.support.inputs.length === 1)) continue;
      const { voice, witness } = this.standing(id);
      this.set(
        id,
        voice,
        this.supportsOf(id).find((support) => support.support_id === witness) ?? null,
      );
    }
  }

  /** How many nodes have been read. */
  get size(): number {
    return this.nodes.size;
  }

  /**
   * Forgets every cached standing and computes all of them from the sources. Gives those that
   * differ from what is stored, or from what is `due` to be stored.
   */
  *rebuild(
    pageSize: number,
    due: Overlay = new Map(),
  ): Program<{ node: BeliefNode; standing: NodeStanding }[]> {
    for (let after = 0, more = true; more; ) {
      const page = yield* ask({ op: 'page', after, limit: pageSize });
      for (const node of page) this.nodes.set(node.node_id, node);
      after = page.at(-1)?.node_id ?? after;
      more = page.length === pageSize;
    }
    for (const node of this.nodes.values()) this.now.set(node.node_id, blank(node));
    yield* this.settle([...this.nodes.keys()]);
    return [...this.now.values()]
      .map((held) => ({ node: this.node(held.node_id), standing: held }))
      .filter(({ node, standing: held }) => {
        const known = due.get(node.node_id) ?? node;
        return CLAIMED.some((field) => known[field] !== held[field]);
      });
  }
}

/** Before anything is known to hold the node up. A source keeps the voice it was heard in. */
const blank = ({ node_id, kind, voice }: BeliefNode): NodeStanding => ({
  node_id,
  standing: 'rejected',
  voices: 0,
  authority: 0,
  voice: kind === 'source' ? voice : null,
  level: 0,
  witness: null,
});

/** A node may have several witnesses to choose from, so only these must agree after a rebuild. */
const CLAIMED = ['standing', 'voices', 'authority', 'voice'] as const;

/** The columns shared by standing comparisons and the history of each change. */
export const COMPUTED = [...CLAIMED, 'level', 'witness'] as const;

export const pick = <T extends object, K extends keyof T>(row: T, columns: readonly K[]) =>
  Object.fromEntries(columns.map((column) => [column, row[column]])) as Pick<T, K>;

const READERS = ['claim', 'part'] as const;

export const believed = (held: Standing): boolean =>
  held === 'trusted' || held === 'provisional' || held === 'candidate';

/** A line of a summary stays as history, with its date, when the value is no longer current. */
export const stands = (held: Standing, reader: BeliefNode['kind']): boolean =>
  believed(held) || (held === 'superseded' && reader === 'part');

const same = (left: NodeStanding, right: NodeStanding): boolean =>
  COMPUTED.every((field) => left[field] === right[field]);
