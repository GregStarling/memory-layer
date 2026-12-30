import { factRow } from '../../adapters/shared/records/facts.js';
import { applyEvent, type Images } from '../../adapters/shared/recorder.js';
import { OPERATOR, REACHES } from '../../contracts/belief.js';
import type {
  BeliefNode,
  BeliefRuling,
  BeliefSupport,
  CorrectionReport,
  LegacyRow,
  Reach,
  Ref,
  SourceInput,
} from '../../contracts/belief.js';
import { isMemoryDomainError } from '../../contracts/errors.js';
import {
  matchesScope,
  matchesScopeLevel,
  normalizeScope,
  scopeValues,
} from '../../contracts/identity.js';
import type { MemoryScope } from '../../contracts/identity.js';
import { compareTemporalIds, type TemporalId } from '../../contracts/temporal.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../../contracts/types.js';
import { normalizeKnowledgeMemory } from '../extractor.js';
import { admit, deniedIn, derive } from './admit.js';
import { learn } from './extract.js';
import type { Basis } from './admit.js';
import { adopt, saidAtOf } from './adopt.js';
import { divideAgain } from '../claims/divide.js';
import { ABOVE, type BranchStore, type PastStore } from './branch-store.js';
import { addNode, commit, NEW, notFound, open, refKey, settle } from './commit.js';
import type { FoundCopy, Place } from '../claims/copies.js';
import { confirm, correct, namedBy, PROPOSED, restore, wording } from './correct.js';
import { believed, Graph, nodeId, type Rows } from './graph.js';
import { Journal, put } from './journal.js';
import { BeliefMap } from './map-store.js';
import { ask, run, type Program } from './program.js';
import { isAnswer, isAt, isWords, keyOf, refOf, type Caller } from './report.js';
import { retirement } from './retire.js';
import { noRuling, rulingsUpTo } from './rule.js';
import { LEGACY, overlaps, reportedBy, reportsOf } from './stand.js';

/** The rows that one commit wrote. */
interface Step extends Rows {
  event: TemporalId;
  /** Instead, a fact that maintenance put away, as it was then. */
  archived?: { claim: BeliefNode; row: KnowledgeMemory };
  /** Where it did what earlier rulings had left to be done. */
  settles?: boolean;
}

const stepAt = (event: TemporalId): Step => ({ event, nodes: [], supports: [], rulings: [] });

/** All that was recorded of what is left out, of what follows from it, and of what decides over that. */
export interface History {
  scope: MemoryScope;
  steps: Step[];
  nodes: ReadonlyMap<number, BeliefNode>;
  facts: ReadonlyMap<number, KnowledgeMemory>;
  /** The rows that no program wrote, as they were when one adopted them. */
  adopted: ReadonlyMap<number, KnowledgeMemory>;
  /** The words and claims that are left out. */
  left: ReadonlySet<number>;
  /** The nodes that this can have an effect on. */
  affected: ReadonlySet<number>;
}

/** Where it is. A line is told from others that its text has had in the same place by its words. */
export const placeOf = (node: BeliefNode): string => {
  const { kind, start_offset: start, end_offset: end, value_key: words } = node;
  return `${keyOf(node)}:${start}:${end}${kind === 'part' && words !== null ? `:${words}` : ''}`;
};
/** The rulings that adoption makes carry an older date. */
const ruledAt = ({ by_principal: by, ruled_at: at }: BeliefRuling): number =>
  by === LEGACY.id ? 0 : at;
const spokenAt = ({ said_at: at, carried_state: carried }: BeliefNode): number =>
  carried === null ? (at ?? 0) : 0;
const isDerived = ({ recipe }: BeliefSupport): boolean => recipe !== null && recipe !== PROPOSED;

/**
 * Every ruling of the tenant, and those of each commit and of each claim that they put in the
 * place of another. No index leads from there to them.
 */
async function everyRuling(store: PastStore, beliefs: Pick<BranchStore, 'run'>) {
  const all = new Map<number, BeliefRuling>();
  const beside = new Map<number | TemporalId, BeliefRuling[]>();
  const { last_ruling_id: last } = await store.read({ op: 'head' });
  for (const ruling of await beliefs.run(() => rulingsUpTo(last))) {
    all.set(ruling.ruling_id, ruling);
    for (const key of [ruling.event_id, ruling.replacement]) {
      if (key !== null) beside.set(key, [...(beside.get(key) ?? []), ruling]);
    }
  }
  return { all, beside };
}

/** Reads the history of some words and claims, and nothing that they have no part in. */
export async function readHistory(
  store: PastStore,
  beliefs: Pick<BranchStore, 'run'>,
  without: Ref[],
  onlyWords = false,
): Promise<History> {
  const graph = new Graph();
  const { all, beside } = await everyRuling(store, beliefs);
  const rulings = new Map<number, BeliefRuling>();

  /** The rulings on the nodes and those that put them in place, with all that were made or meant along with them. */
  function rulingsOf(nodes: BeliefNode[]): BeliefRuling[] {
    const found: BeliefRuling[] = [];
    let wave = nodes.flatMap((node) => [
      ...graph.rulingsOn(node),
      ...(beside.get(node.node_id) ?? []),
    ]);
    while (wave.length > 0) {
      const news = wave.filter(({ ruling_id: id }) => !rulings.has(id));
      for (const ruling of news) rulings.set(ruling.ruling_id, ruling);
      found.push(...news);
      wave = news.flatMap(({ event_id: event, refers_to: id }) => {
        const meant = id === null ? [] : [all.get(id)!];
        return [...(beside.get(event) ?? []), ...meant];
      });
    }
    return found;
  }

  /** What says the same or competes for the same slot. */
  function* near(nodes: BeliefNode[]): Program<BeliefNode[]> {
    const placed = (key: string | null, node: BeliefNode) => [key, ...scopeValues(node)].join('\n');
    const claimsOf = (node: BeliefNode) => [node.claim_key, reportedBy(node)];
    // An omitted rival may expose an earlier claim to a denial in a separate slot.
    const slotsOf = ({ claim_key: claim, slot_key: slot, value_key }: BeliefNode) => [
      slot,
      slot && (slot.includes(':not ') ? slot.split(':not ')[0] : deniedIn(slot, value_key)),
      claim && reportsOf(claim),
    ];
    const keys = new Set(
      nodes.flatMap((node) =>
        [...claimsOf(node), ...slotsOf(node)].map((key) => placed(key, node)),
      ),
    );
    const isKey = (key: string | null) => key !== null;
    const same = yield* graph.find('claim', nodes.flatMap(claimsOf).filter(isKey));
    const rivals = yield* graph.find('slot', nodes.flatMap(slotsOf).filter(isKey));
    return [
      ...same.filter((node) => keys.has(placed(node.claim_key, node))),
      ...rivals.filter((node) => keys.has(placed(node.slot_key, node))),
    ];
  }

  /** All that was heard in the places where the claims were said. */
  function* wordsOf(claims: BeliefNode[]): Program<BeliefNode[]> {
    const ids = claims.map(nodeId);
    yield* graph.loadSupports(ids);
    const inputs = ids.flatMap((id) => graph.supportsOf(id)).flatMap((support) => support.inputs);
    const words = inputs
      .map(graph.node)
      .filter((node) => node.kind === 'source' && isWords(node.ref_kind));
    return yield* graph.find('ref', words.map(keyOf));
  }

  /** What the rulings are about, and what they put in its place. */
  function* ruledOn(found: BeliefRuling[]): Program<BeliefNode[]> {
    const about: BeliefNode[] = [];
    for (const ruling of found) {
      const named = yield* namedBy(graph, ruling);
      about.push(...named);
      // Without what outvoiced it a proposal is a ruling, and that withdraws the words too.
      if (ruling.act === 'propose') about.push(...(yield* wordsOf(named)));
      if (isWords(ruling.ref_kind)) about.push(...(yield* graph.find('ref', [keyOf(ruling)])));
      if (ruling.replacement === null) continue;
      yield* graph.loadNodes([ruling.replacement]);
      about.push(graph.node(ruling.replacement));
    }
    return about;
  }

  const cone = new Set<number>();
  async function grow(
    from: Iterable<number>,
    further: (ids: number[]) => Program<number[]>,
  ): Promise<void> {
    for (let wave = [...from]; wave.length > 0; ) {
      const ids = wave;
      for (const id of ids) cone.add(id);
      await beliefs.run(() => graph.prepare(ids));
      const nodes = ids.map(graph.node);
      const found = rulingsOf(nodes);
      const next = await beliefs.run(function* () {
        const beside = [...(yield* near(nodes)), ...(yield* ruledOn(found))].map(nodeId);
        const all = [...new Set([...beside, ...(yield* further(ids))])];
        yield* graph.loadNodes(all);
        return all;
      });
      wave = next.filter((id) => !cone.has(id) && !isAnswer(graph.node(id)));
    }
  }

  const left = new Set<number>();
  for (const ref of without) {
    const { start = null, end = null } = ref;
    for (const node of await beliefs.run(() => graph.find('ref', [refKey(ref)]))) {
      const isOf = node.kind === 'source' || !(onlyWords || isWords(ref.kind));
      if (isOf && overlaps(node, start, end)) left.add(node.node_id);
    }
  }
  await grow(left, (ids) => graph.readersOf(ids));
  const affected = new Set(cone);
  await grow(affected, function* inputs(ids) {
    return ids.flatMap((id) => graph.supportsOf(id).flatMap((support) => support.inputs));
  });

  const nodes = [...cone].sort((a, b) => a - b).map(graph.node);
  const supports = nodes
    .flatMap((node) => graph.supportsOf(node.node_id))
    .filter(({ role }) => role !== 'shown');
  const steps = new Map<TemporalId, Step>();
  const at = (event: TemporalId): Step => {
    const step = steps.get(event) ?? stepAt(event);
    steps.set(event, step);
    return step;
  };
  for (const node of nodes) at(node.event_id).nodes.push(node);
  for (const support of supports.sort((a, b) => a.support_id - b.support_id))
    at(support.event_id).supports.push(support);
  for (const [, ruling] of [...rulings].sort(([a], [b]) => a - b))
    at(ruling.event_id).rulings.push(ruling);
  for (const [ruling] of [...steps.values()].map((step) => step.rulings).filter(isRetirement)) {
    const event = await settledIn(store, ruling);
    if (event) at(event).settles = true;
  }
  const ids = nodes.filter((node) => node.kind === 'claim').map((node) => node.ref_id);
  const rows = await beliefs.run(() => ask({ op: 'facts', ids }));
  return withRows(store, {
    scope: store.scope,
    steps: [...steps.values()],
    nodes: new Map(nodes.map((node) => [node.node_id, node])),
    facts: new Map(rows.map((row) => [row.id, row])),
    adopted: new Map(),
    left,
    affected,
  });
}

/** An input as it is here. */
export interface Held {
  node: BeliefNode;
  /** What it says here. Null for what it was recorded with. */
  text: string | null;
}

/**
 * Writes a derived text again, from what is left of its inputs. Null when it comes out as it was
 * recorded, and empty when nothing is drawn.
 */
export type Rewrite = (out: BeliefNode, inputs: Held[]) => Promise<string | null>;

/** A host that retires a fact rules without a reason of its own. */
const isRetirement = ([first]: BeliefRuling[]): boolean =>
  first?.act === 'reject' && first.reason === 'caller' && first.by_principal === OPERATOR.id;

/** The commit that recomputed what a ruling had left waiting. */
async function settledIn(
  store: PastStore,
  { ruling_id: id, event_id: since }: BeliefRuling,
): Promise<TemporalId | null> {
  for (let after = since; ; ) {
    const commits = await store.read({ op: 'commits', after, limit: 100 });
    const found = commits.find((commit) => commit.settled.includes(id));
    if (found || commits.length < 100) return found?.event_id ?? null;
    after = commits.at(-1)!.event_id;
  }
}

/**
 * Adds what only the events of the facts tell: how a row was that a program adopted, and when
 * maintenance put one away. Words that are said later bring that back.
 */
async function withRows({ eventsOf }: PastStore, history: History): Promise<History> {
  const steps = [...history.steps];
  const adopted = new Map<number, KnowledgeMemory>();
  const carried = new Set(
    [...history.nodes.values()].flatMap((node) => (node.carried_state === null ? [] : node.ref_id)),
  );
  for (const claim of history.nodes.values()) {
    const { kind, node_id, ref_id: id, event_id: since } = claim;
    if (kind !== 'claim' || !(history.affected.has(node_id) || carried.has(id))) continue;
    const images: Images = new Map();
    for await (const event of eventsOf('knowledge_memory', history.facts.get(id)!)) {
      const before = images.get(String(id)) as KnowledgeMemory | undefined;
      applyEvent(images, event);
      const row = images.get(String(id)) as KnowledgeMemory | undefined;
      if (row && compareTemporalIds(event.event_id, since) < 0) adopted.set(id, row);
      if (row?.retired_reason !== 'maintenance' || before?.retired_at !== null) continue;
      steps.push({ ...stepAt(event.event_id), archived: { claim, row } });
    }
  }
  return { ...history, adopted, steps: steps.sort((a, b) => compareTemporalIds(a.event, b.event)) };
}

export interface TellingOptions {
  /** The history told in full with nothing left out. */
  control?: Telling;
  isWithout?: boolean;
  /** Without it a derivation from other inputs than were recorded is unknown. */
  rewrite?: Rewrite;
  /** Whether a node may be shown to whoever writes again. A step with one that may not is unknown. */
  mayShow?: (node: BeliefNode) => boolean;
  /** The derivations to write again even from the same inputs. */
  again?: ReadonlySet<number>;
}

/** Ends the program of a proposal that voices alone would not have made one. */
class NotOutvoiced extends Error {}

type Retold = (mayOnlyPropose: boolean) => Program<number | void>;

/**
 * A history told again, commit by commit, each by the program that made it. What the program was
 * given is read off its rows. What is about something that is not there does not happen.
 */
export class Telling {
  /** The facts as they are here. */
  readonly changed = new Map<number, KnowledgeMemory>();
  /** What was derived from other inputs than here: what it would say is not known. */
  readonly unknown = new Map<string, BeliefNode>();
  readonly differing = new Set<number>();
  /** The lines that were written again. */
  readonly lines = new Map<string, string>();
  /** The claim here for each recorded one that was worded anew. */
  private readonly worded = new Map<number, number>();
  readonly steps = { recomputed: 0, reused: 0, skipped: 0 };
  /** How the inputs of each derivation stood, by its support. */
  private readonly inputs = new Map<number, string>();
  /** The proposals of callers who might not rule so far. */
  private readonly outOfReach = new Set<TemporalId>();
  /** The ruling here for each recorded one. */
  private readonly rulings = new Map<number, number>();
  private readonly journal = new Journal();
  private taken = 0;
  private event: TemporalId = '0';
  private now = 0;
  private readonly map: BeliefMap = new BeliefMap({
    // Its rulings are read beside those of the store, which refer to each other by number.
    above: ABOVE,
    record: () => ({ event: this.event, time: this.now }),
    insertFact: (row) => {
      const claim = this.recordedFor(row);
      // Made by a correction it has the slot of what it corrected. That of these words is not known.
      if (claim && claim.event_id !== this.event && this.ruledIn.has(claim.event_id)) {
        this.unknown.set(placeOf(claim), claim);
      }
      const at = claim ? this.history.facts.get(claim.ref_id)!.created_at : this.now;
      return this.keep(factRow(row, claim?.ref_id ?? ABOVE + 1 + this.changed.size, at));
    },
    patchFact: (id, patch) => {
      const row = this.changed.get(id);
      if (!row) throw notFound({ kind: 'fact', id });
      return Object.keys(patch).length === 0 ? row : this.keep({ ...row, ...patch });
    },
    note: this.journal.note,
  });

  /** What {@link isAbout} is asked of. */
  private readonly reached: ReadonlySet<string>;
  /** The commits of rulings. */
  private readonly ruledIn: ReadonlySet<TemporalId>;

  constructor(
    private readonly history: History,
    private readonly options: TellingOptions = {},
  ) {
    this.reached = new Set([...history.affected].map((id) => keyOf(history.nodes.get(id)!)));
    this.ruledIn = new Set(
      history.steps.filter((step) => step.rulings.length > 0).map((step) => step.event),
    );
  }

  /** Tells what was recorded up to an event, or all. */
  async advance(to?: TemporalId): Promise<void> {
    const { steps } = this.history;
    for (; this.taken < steps.length; this.taken += 1) {
      if (to !== undefined && compareTemporalIds(steps[this.taken].event, to) > 0) return;
      await this.take(steps[this.taken]);
    }
    if (to === undefined) await this.settle();
  }

  private write<T>(program: Program<T>): Promise<T> {
    return this.journal.keep(() => run(program, this.map.answer));
  }

  private settle(): Promise<void> {
    return this.write(settle(this.history.scope, this.now));
  }

  /** Lets a program look at what there is now. Nothing that it does is kept. */
  async run<T>(program: () => Program<T>): Promise<T> {
    try {
      return run(program(), this.map.answer);
    } finally {
      this.journal.takeBack();
    }
  }

  /** The claims and lines there are, by what they are. */
  nodes(): Map<string, BeliefNode> {
    const made = [...this.map.nodes.values()].filter((node) => node.kind !== 'source');
    return new Map(made.map((node) => [placeOf(node), node]));
  }

  /** Whether what is left out can have an effect on it, or it is only here. */
  isAbout({ kind, id }: Ref): boolean {
    return (kind === 'fact' && id > ABOVE) || this.reached.has(`${kind}:${id}`);
  }

  private isLeft(node: BeliefNode): boolean {
    return this.options.isWithout === true && this.history.left.has(node.node_id);
  }

  private async take(step: Step): Promise<void> {
    if (step.archived) {
      const {
        claim,
        row: { retired_at, retired_reason },
      } = step.archived;
      const node = await this.run(() => this.here(claim));
      const row = node && this.changed.get(node.ref_id);
      if (row?.retired_at === null)
        this.changed.set(row.id, { ...row, retired_at, retired_reason });
      return;
    }
    const words = step.supports.flatMap(({ inputs }) =>
      inputs.map((id) => this.history.nodes.get(id)!),
    );
    this.event = step.event;
    this.now = Math.max(this.now, ...step.rulings.map(ruledAt), ...words.map(spokenAt));
    this.rewind(step);
    await this.write(this.hear(step));
    // The lines of a text are drawn in one commit, each from inputs of its own.
    const lines = step.rulings.length === 0 ? step.supports.filter(isDerived) : [];
    const parts =
      lines.length > 1 ? lines.map((support) => ({ ...step, supports: [support] })) : [step];
    for (const part of parts) {
      this.rewind(step);
      const program = await this.programOf(part);
      if (program) await this.tell(part, program);
    }
    if (step.settles) await this.settle();
  }

  private rewind({ event }: Step): void {
    this.map.head = { ...this.map.head, last_event_id: String(BigInt(event) - 1n) };
  }

  /** Hears words for something first that is not told here. They belong to its scope. */
  private *hear({ nodes, supports }: Step): Program<void> {
    const isTold = ({ node_id: id }: BeliefNode) =>
      supports.some(({ inputs }) => inputs.includes(id));
    for (const node of nodes) {
      if (node.kind !== 'source' || isTold(node) || this.isLeft(node)) continue;
      const draft = yield* open(node, this.now);
      addNode(draft, { ...node, ...NEW });
      yield* commit(draft, [], false);
    }
  }

  private async tell(step: Step, program: Retold): Promise<void> {
    const known = this.map.rulings.size;
    const tell = (proposes: boolean) => this.write(program(proposes));
    const { control } = this.options;
    try {
      const made = await tell(control?.outOfReach.has(step.event) === true).catch(
        (error: unknown) => {
          if (!(error instanceof NotOutvoiced)) throw error;
          if (control) this.doubt(step.rulings[0]);
          else this.outOfReach.add(step.event);
          return tell(true);
        },
      );
      this.pair(step.rulings, [...this.map.rulings.values()].slice(known), made ?? undefined);
    } catch (error) {
      if (!isMemoryDomainError(error)) throw error;
    }
  }

  /** Notes which ruling is which, for what refers to them later. The first is what the others came with. */
  private pair(recorded: BeliefRuling[], made: BeliefRuling[], first = made[0]?.ruling_id): void {
    for (const [i, ruling] of recorded.entries()) {
      const { act, start_offset: start } = ruling;
      const same = made.find(
        (other) =>
          other.act === act && keyOf(other) === keyOf(ruling) && other.start_offset === start,
      );
      const id = i === 0 ? first : same?.ruling_id;
      if (id !== undefined) this.rulings.set(ruling.ruling_id, id);
    }
  }

  private async programOf(step: Step): Promise<Retold | null> {
    const derived = step.supports.find(isDerived);
    const { affected } = this.history;
    const touched = [
      ...step.nodes.map(nodeId),
      ...step.supports.map((support) => support.out_node),
    ];
    const isApart = step.rulings.length === 0 && !touched.some((id) => affected.has(id));
    if (isApart) this.steps.skipped += 1;
    else if (step.rulings.length > 0 || !derived) this.steps.recomputed += 1;
    if (step.nodes.some((node) => node.carried_state !== null)) return () => this.adopted(step);
    if (step.rulings.length > 0) return (proposes) => this.ruled(step, proposes);
    if (derived) return this.derived(derived, isApart);
    return step.supports.length ? () => this.said(step) : null;
  }

  /** The recorded fact that a new row is: that of the same commit, or else the first one not yet there. */
  private recordedFor(row: NewKnowledgeMemory): BeliefNode | undefined {
    const same = [...this.history.nodes.values()].filter(
      (node) =>
        node.kind === 'claim' &&
        node.claim_key === row.normalized_fact &&
        matchesScope(node, row) &&
        compareTemporalIds(node.event_id, this.event) <= 0 &&
        !this.changed.has(node.ref_id) &&
        !this.isLeft(node),
    );
    return same.find((node) => node.event_id === this.event) ?? same[0];
  }

  private keep(row: KnowledgeMemory): KnowledgeMemory {
    put(this.changed, row.id, row, this.journal.note);
    return row;
  }

  /**
   * What a recorded claim or line is here: the same row, or else the latest that says the same. If
   * it fell here and not then, what was said next made another row, and that has taken its place.
   * If it was never drawn here, it is what was drawn instead.
   */
  private *here(node: BeliefNode): Program<BeliefNode | undefined> {
    if (this.isLeft(node)) return undefined;
    const found = yield* ask({ op: 'find', by: 'ref', keys: [keyOf(node)] });
    const same = found.find(
      (other) => other.kind === node.kind && placeOf(other) === placeOf(node),
    );
    if (node.claim_key === null || (same && believed(same.standing))) return same;
    const alike = yield* ask({
      op: 'find',
      by: 'claim',
      keys: [node.claim_key],
      scope: normalizeScope(node),
    });
    const [worded] = yield* ask({ op: 'nodes', ids: [this.worded.get(node.node_id) ?? 0] });
    return alike.filter(({ ref_id: id }) => id > ABOVE).at(-1) ?? worded ?? same ?? alike.at(-1);
  }

  /** Whether what stands here for a recorded claim or line says something else. */
  private isWorded(node: BeliefNode, here: BeliefNode): boolean {
    return node.claim_key !== here.claim_key || this.lines.has(placeOf(here));
  }

  private wordsOf(source: BeliefNode): SourceInput {
    const { origin, voice, occasion, stance, said_at: at } = source;
    const isTaught = source.ref_kind === 'fact';
    // Taught in this commit, it is a new saying even if the same was taught in the same second.
    const isNew = isTaught && source.event_id === this.event && at === this.now;
    return {
      ref: isTaught ? null : refOf(source),
      origin: origin ?? OPERATOR.id,
      voice: voice!,
      occasion,
      stance: stance!,
      saidAt: isNew ? null : at,
    };
  }

  private rowOf(claim: BeliefNode): NewKnowledgeMemory {
    const { visibility_class, claim_key: normalized_fact, slot_key, value_key: fact_value } = claim;
    const row = { ...this.history.facts.get(claim.ref_id)!, visibility_class, normalized_fact };
    return reportedBy(claim) === null ? { ...row, slot_key, fact_value } : row;
  }

  private *said({ supports }: Step): Program<void> {
    const { nodes, facts } = this.history;
    // A lesson can end with links to rivals and from them back to the claim being learned.
    const asserted = supports.filter(({ role }) => role === 'for');
    const last = asserted.at(-1) ?? supports.at(-1)!;
    const { role, inputs, out_node } = last;
    if (role === 'noted' || role === 'shown') return;
    const source = nodes.get(inputs[0])!;
    const claim = nodes.get(out_node)!;
    const row = facts.get(claim.ref_id)!;
    if (role === 'for' && (row.is_negated || supports.length > 1)) {
      // Replay all the new voices. An earlier rival may no longer stand, or a denial
      // may now address a fact that didn't stand at the time.
      const heard = asserted.filter((s) => s === last || nodes.get(s.inputs[0])!.event_id === this.event);
      const said = heard.flatMap(({ inputs }) => {
        const word = nodes.get(inputs[0])!;
        return this.isLeft(word) ? [] : [{ statement: this.wordsOf(word), role }];
      });
      if (this.isLeft(claim) || !said.length) return;
      const alike = supports
        .filter((s) => s.role === 'against')
        .flatMap((s) => this.changed.get(nodes.get(s.out_node)!.ref_id) ?? []);
      const read = normalizeKnowledgeMemory(row);
      yield* learn({ scope: claim, claim: row, read, alike, said }, this.now);
      return;
    }
    if (this.isLeft(source) || this.isLeft(claim)) return;
    const by = { scope: claim, principal: OPERATOR, now: this.now };
    yield* admit({ ...by, statement: this.wordsOf(source), claim: this.rowOf(claim), role });
  }

  private async derived(support: BeliefSupport, isApart: boolean): Promise<Retold | null> {
    const { control, rewrite, again, mayShow = () => true } = this.options;
    const { nodes } = this.history;
    const out = nodes.get(support.out_node)!;
    if (this.isLeft(out)) return null;
    const from: Basis[] = [];
    const held: Held[] = [];
    const stood: string[] = [];
    const recorded = support.inputs.map((id) => nodes.get(id)!);
    for (const input of recorded) {
      const isSource = input.kind === 'source';
      const node = isSource && !this.isLeft(input) ? input : await this.run(() => this.here(input));
      if (!node) stood.push('gone');
      else if (isSource) stood.push('said');
      else
        stood.push(
          `${believed(node.standing)}${this.isWorded(input, node) ? ', worded anew' : ''}`,
        );
      if (!node) continue;
      from.push(isSource ? this.wordsOf(input) : refOf(node));
      const line = this.lines.get(placeOf(node)) ?? null;
      held.push({ node, text: node.kind === 'claim' ? this.changed.get(node.ref_id)!.fact : line });
    }
    const { support_id: id } = support;
    this.inputs.set(id, stood.join());
    const differs = control !== undefined && control.inputs.get(id) !== stood.join();
    if (differs) this.differing.add(id);
    // From nothing nothing is drawn, by whatever model.
    const isNothing = from.length === 0;
    const isToWrite = !isNothing && (differs || again?.has(id) === true);
    const isRewritten = isToWrite && rewrite !== undefined && [out, ...recorded].every(mayShow);
    if (isNothing || isRewritten) this.steps.recomputed += 1;
    else if (differs) this.unknown.set(placeOf(out), out);
    else if (!isApart) this.steps.reused += 1;
    if (isNothing) return null;
    if (from.length < support.inputs.length && !isRewritten) return null;
    const text = isRewritten ? await rewrite(out, held) : null;
    if (text === '') return null;
    const { lines, worded } = this;
    const place = placeOf(out);
    if (out.kind === 'part' && text !== null && !lines.has(place)) {
      // It is there as it was recorded, by another way.
      const line = await this.run(() => this.here(out));
      if (line && believed(line.standing)) return null;
    }
    const claim = () => {
      const row = this.rowOf(out);
      return text === null ? row : { ...row, ...wording(text, row.fact_type, row.slot_key ?? null) };
    };
    const { value_key: words, visibility_class } = out;
    const part = { part: refOf(out), words: text === null ? words : null, visibility_class };
    const made = out.kind === 'claim' ? { claim: claim() } : part;
    const by = { scope: out, principal: OPERATOR, recipe: support.recipe!, now: this.now };
    return function* () {
      const { node } = yield* derive({ ...by, out: made, from });
      if (text === null) lines.delete(place);
      else if (out.kind === 'part') lines.set(place, text);
      else worded.set(out.node_id, node);
    };
  }

  private *ruled(step: Step, mayOnlyPropose: boolean): Program<number | void> {
    const { nodes, facts } = this.history;
    const [first] = step.rulings;
    const { by_principal: id, by_voice: voice, home_scope: home, reason, reach } = first;
    const [principal, ceiling] = [{ id, voice }, this.ceilingOf(step)];
    const caller: Caller = {
      ...{ scope: home, principal, ceiling, now: this.now, mayOnlyPropose },
      copies: yield* this.copiesIn(step),
    };
    const act = first.proposes ?? first.act;
    const confirmed = step.rulings.find((ruling) => ruling.act === 'confirm');
    if (confirmed)
      return (yield* confirm(caller, this.rulingFor(confirmed), reason)).report.rulingId;
    if (act === 'restore')
      return this.checked(first, (yield* restore(caller, this.rulingFor(first), reason)).report);

    let ref = refOf(first);
    if (first.node_id !== null) {
      const recorded = nodes.get(first.node_id)!;
      const target = yield* this.here(recorded);
      if (!target) return;
      // Nobody knows what they would have said of other words.
      if (this.isWorded(recorded, target)) return this.doubt(first);
      ref = refOf(target);
    } else if (this.areLeft(first)) return;
    if (first.refers_to !== null) {
      yield* divideAgain(this.changed.get(ref.id)!);
      return;
    }
    if (isRetirement(step.rulings)) {
      const row = this.changed.get(ref.id)!;
      // As a store does it: this word replaces that of maintenance, or none.
      if (row.retired_at !== null && (row.retired_reason ?? 'maintenance') !== 'maintenance')
        return;
      this.keep({ ...row, retired_at: row.retired_at ?? this.now, retired_reason: reason });
      const heard = step.rulings.filter(({ act: did }) => did === 'withdraw');
      yield* retirement(row, heard.filter((ruling) => !this.areLeft(ruling)).map(refOf), this.now);
      return;
    }
    const put = nodes.get(first.replacement ?? 0);
    const words = step.nodes.find((node) => node.kind === 'source');
    const isSaid = [put, words].every((node) => !node || !this.isLeft(node));
    const instead = put && isSaid ? facts.get(put.ref_id) : undefined;
    // What was put in its place is said again in the same session.
    const occasion = words?.occasion ?? '';
    const { report } = yield* correct(caller, {
      ...{ ref, home, reason, reach, alike: [], kind: act === 'close' ? 'changed' : 'wrong' },
      to: instead?.fact,
      since: instead?.valid_from ?? undefined,
      occasion,
    });
    return this.checked(first, report);
  }

  /** Where else a corrected claim was said, as the rulings that came with the correction tell. */
  private *copiesIn({ rulings }: Step): Program<FoundCopy[]> {
    const [{ claim_key: claim }, ...along] = rulings;
    const copies: FoundCopy[] = [];
    for (const ruling of along) {
      const { act, claim_key: key, node_id: id, home_scope: home } = ruling;
      const { ref_kind: kind, ref_id, start_offset: start, end_offset: end } = ruling;
      const line = id === null ? undefined : this.history.nodes.get(id);
      const isCopy = claim !== null && key === claim && kind !== null;
      if (!isCopy || act === 'restore' || act === 'propose' || this.areLeft(ruling)) continue;
      const here = kind === 'fact' && line ? (yield* this.here(line))?.ref_id : ref_id;
      const visibility = line?.visibility_class ?? 'private';
      const text = line?.value_key ?? '';
      const copy = { ...home, kind, visibility_class: visibility, created_at: this.now };
      const place = { text, start: start!, end: end!, act: act as Place['act'] };
      if (here) copies.push({ copy: { ...copy, id: here }, places: [place] });
    }
    return copies;
  }

  /** The least that lets a ruling reach as far as it did, and withdraw the words that it withdrew. */
  private ceilingOf({ rulings }: Step): Reach {
    const [{ reach, home_scope: home, by_principal: by }] = rulings;
    if (by === OPERATOR.id) return 'tenant';
    const all = [...this.history.nodes.values()];
    const withdrawn = rulings
      .filter((ruling) => ruling.act === 'withdraw')
      .map((ruling) => all.filter((node) => isAt(ruling, node)));
    const covers = (level: Reach) =>
      withdrawn.every((words) => words.some((node) => matchesScopeLevel(node, home, level)));
    return REACHES.slice(REACHES.indexOf(reach)).find(covers) ?? 'tenant';
  }

  /**
   * How far a caller might rule is not recorded. Whoever is not the operator is taken to have had
   * no more than the scope, which is what they have unless said.
   */
  private checked(recorded: BeliefRuling, { rulingId, status }: CorrectionReport): number {
    const { act, reach, by_principal: by } = recorded;
    const isFar = reach !== 'scope' && by !== OPERATOR.id;
    if (act === 'propose' && status === 'applied' && (isFar || !this.options.control))
      throw new NotOutvoiced();
    return rulingId;
  }

  /** What a ruling would have done to its target here is not known. */
  private doubt({ node_id: id }: BeliefRuling): void {
    const target = id === null ? undefined : this.history.nodes.get(id);
    if (target) this.unknown.set(placeOf(target), target);
  }

  private rulingFor({ refers_to: id }: BeliefRuling): number {
    const here = this.rulings.get(id!);
    if (here === undefined) throw noRuling(id!);
    return here;
  }

  /** Whether all the words that a ruling withdraws are left out. */
  private areLeft(ruling: BeliefRuling): boolean {
    const words = [...this.history.nodes.values()].filter((node) => isAt(ruling, node));
    return words.length > 0 && words.every((node) => this.isLeft(node));
  }

  /**
   * Rows that no program wrote. One stands without what it was drawn from, but nobody knows what
   * it would say.
   */
  private *adopted(step: Step): Program<void> {
    const { nodes, facts, adopted } = this.history;
    const standsFor = (id: number) => nodes.get(id)!.carried_state !== null;
    const unsaid = step.supports
      .filter(({ inputs }) => inputs.some((id) => standsFor(id) && this.isLeft(nodes.get(id)!)))
      .map((support) => support.out_node);
    const claims = step.nodes.filter(
      (node) => node.kind === 'claim' && !this.isLeft(node) && !unsaid.includes(node.node_id),
    );
    const rows: LegacyRow[] = [];
    for (const claim of claims) {
      const held = step.supports.filter((support) => support.out_node === claim.node_id);
      const used = held.flatMap(({ inputs }) => inputs.map((id) => nodes.get(id)!));
      const source = used.find((node) => node.carried_state !== null)!;
      const premises: number[] = [];
      const drawnFrom = used.filter((node) => node.kind === 'claim');
      for (const premise of drawnFrom) {
        const here = claims.includes(premise) ? premise : yield* this.here(premise);
        if (here) premises.push(here.ref_id);
        if (!here || this.isWorded(premise, here)) this.unknown.set(placeOf(claim), claim);
      }
      const noted = used.filter((node) => node.kind === 'source' && node.stance === null);
      if (noted.some((node) => this.isLeft(node))) this.unknown.set(placeOf(claim), claim);
      const row = adopted.get(claim.ref_id) ?? facts.get(claim.ref_id)!;
      const evidence = noted
        .filter((node) => !this.isLeft(node))
        .map((node) => ({ ref: refOf(node), saidAt: node.said_at! }));
      const saidAt = saidAtOf(source, held, drawnFrom);
      rows.push({ row: this.keep(row), premises, evidence, saidAt });
    }
    yield* adopt(step.nodes[0], rows, this.now);
  }
}
