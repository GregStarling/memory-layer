/**
 * Reads off the graph why something is believed, since when, and what rests on it. The graph at an
 * event is the rows up to it, so the past is judged by the same rules as the present, from rows
 * alone. None of these programs commits: any store that answers their requests can be asked, a
 * branch included.
 */
import type {
  BeliefInterval,
  BeliefNode,
  BeliefRuling,
  BeliefSupport,
  Blame,
  Cut,
  Dependents,
  Explanation,
  Link,
  Moment,
  Ref,
  Standing,
  Witness,
} from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import { compareTemporalIds } from '../../contracts/temporal.js';
import type { TemporalId } from '../../contracts/temporal-id.js';
import { madeAt, nodesAt, notFound, refKey } from './commit.js';
import { PROPOSED, toRuling } from './correct.js';
import { believed, Graph, nodeId, stands, unique, type Rows, type Way } from './graph.js';
import { ask, type Program } from './program.js';
import { isAt, isSeen, isWords, keyOf, mayRead, refOf } from './report.js';
import { rulingsUpTo } from './rule.js';
import { compare, isNamed, LEGACY, MODEL, names, overlaps, rank } from './stand.js';

export const MAX_SETS = 64;
const SAMPLED = 20;
const PAGE = 1_000;

const { judged } = Graph;
const isUpTo = (event: TemporalId, cut: TemporalId): boolean => Number(event) <= Number(cut);

function upTo({ nodes, supports, rulings }: Rows, cut: TemporalId): Rows {
  const isThen = (row: { event_id: TemporalId }): boolean => isUpTo(row.event_id, cut);
  return {
    nodes: nodes.filter(isThen),
    supports: supports.filter(isThen),
    rulings: rulings.filter(isThen),
  };
}

/** A claim or line, with the rows that decide how it stands at the cut. */
interface Basis {
  node: BeliefNode;
  rows: Rows;
  cut: TemporalId;
}

const eventsOf = ({ nodes, supports, rulings }: Rows): TemporalId[] =>
  unique([...nodes, ...supports, ...rulings].map((row) => row.event_id)).sort(compareTemporalIds);

/** Without what a model proposed and somebody else has said since: that stands on their word. */
function withoutProposals(rows: Rows, known?: Graph): Rows {
  const isProposal = ({ recipe }: BeliefSupport) => recipe === PROPOSED;
  if (!rows.supports.some(isProposal)) return rows;
  const graph = known ?? judged(rows);
  const isWord = (support: BeliefSupport) =>
    support.recipe === null && rank(graph.node(support.inputs[0]).voice) > MODEL;
  const isSaid = (id: number) =>
    graph.supportsOf(id).some((support) => isWord(support) && graph.holds(support));
  const isLeft = (support: BeliefSupport) => !isProposal(support) || !isSaid(support.out_node);
  return { ...rows, supports: rows.supports.filter(isLeft) };
}

/** The rulings that put a proposed claim in the place of another. No index leads to them. */
function* proposalOf({ node, rows, cut }: Basis): Program<Pick<Rows, 'nodes' | 'rulings'>> {
  const isProposed = ({ recipe, out_node: out }: BeliefSupport) =>
    recipe === PROPOSED && out === node.node_id;
  if (!rows.supports.some(isProposed)) return { nodes: [], rulings: [] };
  const { last_ruling_id: last } = yield* ask({ op: 'head' });
  const rulings = (yield* rulingsUpTo(last)).filter(
    (ruling) => ruling.replacement === node.node_id && isUpTo(ruling.event_id, cut),
  );
  const keys = unique(rulings.map(keyOf));
  return { nodes: yield* ask({ op: 'find', by: 'ref', keys }), rulings };
}

/** Null when nothing was recorded for it by then. */
function* basisOf(ref: Ref, at?: Cut): Program<Basis | null> {
  // Takes the lock of the tenant, where there is one, before anything is read.
  yield* ask({ op: 'head' });
  const graph = new Graph();
  const node = yield* madeAt(graph, ref);
  if (!node) return null;
  const rows = yield* graph.ancestry([node.node_id]);
  // A branch may have given a fact its node only now, because it was asked for.
  const { last_event_id: last } = yield* ask({ op: 'head' });
  let cut = last;
  if (at) {
    const moments = yield* ask({ op: 'moments', events: eventsOf(rows) });
    const isBegun = ({ event, time }: Moment) =>
      'time' in at ? time <= at.time : isUpTo(event, at.event);
    const latest = moments.filter((moment) => isBegun(moment.at)).at(-1)?.of ?? '0';
    if ('time' in at || !isUpTo(latest, at.event)) cut = latest;
    else if (isUpTo(at.event, last)) cut = at.event;
  }
  return isUpTo(node.event_id, cut) ? { node, cut, rows: upTo(rows, cut) } : null;
}

/** Whether it stands for a row that no program wrote, and so for words that nobody recorded. */
const isStandIn = (source: BeliefNode): boolean => source.carried_state !== null;
/** Whether it is known at least which host stored them. */
const isKnown = (source: BeliefNode): boolean => source.origin !== LEGACY.id;

/** Sources that hold something up together, and the supports through which they do. */
interface Reason {
  sources: number[];
  links: BeliefSupport[];
  /** The rank of the voice that they lend to what rests on them. */
  voice: number;
}

/** The event that brought the last of it. */
const completed = ({ links }: Reason): number =>
  Math.max(0, ...links.map((link) => Number(link.event_id)));

interface Reasons {
  sets: Reason[];
  complete: boolean;
}

/** What a node was made of, as far back as it goes, itself included. */
function behind(
  graph: Graph,
  target: number,
  by = ({ role }: BeliefSupport) => role === 'for',
): Set<number> {
  const found = new Set([target]);
  // Grows while it is read.
  for (const id of found) {
    for (const { inputs } of graph.supportsOf(id).filter(by)) {
      for (const input of inputs) found.add(input);
    }
  }
  return found;
}

/**
 * The least sets of sources that hold a node up, the first complete one first. If it is believed
 * now, they are enough for that too.
 */
function reasonsFor(rows: Rows, graph: Graph, target: number, most: number): Reasons {
  const { standing: now, voice } = graph.standing(target);
  if (voice === null) return { sets: [], complete: true };
  const isAsGood = (held: Standing): boolean =>
    believed(held) || (!believed(now) && held !== 'rejected');
  const line = behind(graph, target, (support) => graph.holds(support));
  let complete = ![...line].some((id) => isStandIn(graph.node(id)));

  /**
   * Those that contain no other that lends as good a voice: small ones first, then what was
   * complete first, then what was there.
   */
  function least(reasons: Reason[]): Reason[] {
    const kept: Reason[] = [];
    const order = (a: Reason, b: Reason) =>
      a.sources.length - b.sources.length || completed(a) - completed(b);
    for (const reason of [...reasons].sort(order)) {
      const held = new Set(reason.sources);
      const isIn = ({ sources, voice }: Reason) =>
        voice >= reason.voice && sources.every((id) => held.has(id));
      if (kept.some(isIn)) continue;
      if (kept.length === most) {
        complete = false;
        break;
      }
      kept.push(reason);
    }
    return kept;
  }

  /** A node, and what whoever rests on it needs of it. */
  interface Need {
    id: number;
    key: string;
    ways: Way[];
  }
  const keyFor = (id: number, reader: BeliefNode['kind'] | null): string => `${id} ${reader ?? ''}`;
  const needs = new Map<string, Need>();
  const enter = (id: number, reader: BeliefNode['kind'] | null): void => {
    const key = keyFor(id, reader);
    if (needs.has(key)) return;
    const isEnough = (held: Standing) => (reader ? stands(held, reader) : isAsGood(held));
    const { ways, isSure } = graph.ways(id, isEnough, line);
    if (!isSure) complete = false;
    needs.set(key, { id, key, ways });
  };
  enter(target, null);
  // Grows while it is read.
  for (const { id, ways } of needs.values()) {
    const taken = ways.flatMap(({ links }) => links);
    for (const input of taken.flatMap((support) => support.inputs)) {
      if (graph.node(input).kind !== 'source') enter(input, graph.node(id).kind);
    }
  }

  const found = new Map<string, Reason[]>();
  const join = (sets: Reason[], more: Reason[], voiceOf: typeof Math.min): Reason[] =>
    least(
      sets.flatMap((set) =>
        more.map((other) => ({
          sources: unique([...set.sources, ...other.sources]),
          links: unique([...set.links, ...other.links]),
          voice: voiceOf(set.voice, other.voice),
        })),
      ),
    );
  /** What would give all inputs of a support. The chain is as strong as its weakest input. */
  function under(support: BeliefSupport): Reason[] {
    const reader = graph.node(support.out_node).kind;
    let sets: Reason[] = [{ sources: [], links: [support], voice: Infinity }];
    for (const input of support.inputs) {
      const { kind, voice } = graph.node(input);
      const itself = { sources: [input], links: [], voice: rank(voice) };
      const made = kind === 'source' ? [itself] : (found.get(keyFor(input, reader)) ?? []);
      sets = join(sets, made, Math.min);
    }
    return sets;
  }
  const through = ({ links, counted, voices }: Way): Reason[] =>
    links
      .map((support) => {
        const sets = under(support);
        return counted.includes(support) ? sets : sets.map((set) => ({ ...set, voice: 0 }));
      })
      .reduce((sets, more) => join(sets, more, Math.max))
      .filter(({ voice }) => voices.includes(voice));
  // What rests on something comes before it, so this ends after two rounds unless there is a loop.
  const upwards = [...needs.values()].reverse();
  for (let isDone = false; !isDone; ) {
    isDone = true;
    for (const { key, ways } of upwards) {
      const before = found.get(key) ?? [];
      const after = least([...before, ...ways.flatMap(through)]);
      const isSame = after.length === before.length && after.every((it, i) => it === before[i]);
      if (isSame) continue;
      found.set(key, after);
      isDone = false;
    }
  }

  /** Judges it all again without the other words. */
  const isEnough = (sources: number[]): boolean => {
    const said = new Set(sources);
    const isGiven = (id: number) => graph.node(id).kind !== 'source' || said.has(id);
    const isLeft = (support: BeliefSupport) =>
      support.role !== 'for' ||
      !line.has(support.out_node) ||
      (graph.holds(support) && support.inputs.every(isGiven));
    const held = judged({ ...rows, supports: rows.supports.filter(isLeft) }).standing(target);
    return held.voice !== null && isAsGood(held.standing);
  };
  const reasons = found.get(keyFor(target, null)) ?? [];
  let enough = reasons.filter(({ sources }) => isEnough(sources));
  if (enough.length < reasons.length) {
    // What stands may depend on what is said against it as well, so each word is tried.
    complete = false;
    const needed = (sources: number[]) =>
      sources.reduce((left, id) => {
        const without = left.filter((other) => other !== id);
        return isEnough(without) ? without : left;
      }, sources);
    enough = enough.map((reason) => ({ ...reason, sources: needed(reason.sources) }));
  }
  const sets = least(enough.map((reason) => ({ ...reason, voice: 0 })));
  // Something holds it up, even where nothing was found that would be enough by itself.
  if (sets.length === 0) complete = false;
  return { sets: sets.sort((a, b) => completed(a) - completed(b)), complete };
}

/** The words as a witness. Those of a turn or document are left out: they are not in the graph. */
function* witnesses(sources: BeliefNode[]): Program<Map<number, Witness>> {
  const taught = unique(
    sources.filter((node) => node.ref_kind === 'fact').map((node) => node.ref_id),
  );
  const facts = taught.length > 0 ? yield* ask({ op: 'facts', ids: taught }) : [];
  const textOf = new Map(facts.map((row) => [`fact:${row.id}`, row.fact]));
  return new Map(
    sources.map((node) => [
      node.node_id,
      {
        origin: node.origin!,
        voice: node.voice!,
        ref: refOf(node),
        saidAt: node.said_at!,
        occasion: node.occasion,
        text: textOf.get(keyOf(node)) ?? '',
      },
    ]),
  );
}

const isAbout = (ruling: BeliefRuling, node: BeliefNode): boolean =>
  node.kind === 'source'
    ? isAt(ruling, node)
    : ruling.node_id === node.node_id || (ruling.by_principal !== LEGACY.id && names(ruling, node));

interface Step {
  link: Link;
  ends: BeliefNode[];
}

/**
 * The links of a support that lead from one thing to another. Words that are kept nowhere else are
 * the row itself.
 */
function linksOf(graph: Graph, support: BeliefSupport): Step[] {
  const { inputs, role, recipe } = support;
  const to = graph.node(support.out_node);
  return inputs
    .map(graph.node)
    .filter((from) => keyOf(from) !== keyOf(to))
    .map((from) => {
      const isNoted = role === 'noted';
      const step = recipe ?? (isNoted ? 'noted' : from.kind === 'source' ? 'said' : 'drawn');
      const grade = isNoted ? 'attributed' : 'recorded';
      return {
        link: { from: refOf(from), to: refOf(to), grade, step },
        ends: [from, to],
      };
    });
}

/** Why it is believed, or null when nothing has been recorded for it by then. */
export function* why(
  reader: MemoryScope,
  ref: Ref,
  { at, maxSets = MAX_SETS }: { at?: Cut; maxSets?: number } = {},
): Program<Explanation | null> {
  const basis = yield* basisOf(ref, at);
  if (!basis) return null;
  const { rows, cut } = basis;
  const target = basis.node.node_id;
  const graph = judged(rows);
  const node = graph.node(target);
  const stated = withoutProposals(rows, graph);
  const reasons = stated === rows ? graph : judged(stated);
  const { sets, complete } = reasonsFor(stated, reasons, target, maxSets);
  const isShown = (some: BeliefNode): boolean => isSeen(some, reader);

  const { words, denials } = graph.verdict(target);
  const { standing, voices } = graph.standing(target);
  const holder = standing === 'superseded' ? graph.holder(node) : null;
  const against = graph.sourcesOf([
    ...denials.map((word) => word.support),
    ...(holder && holder.node !== node ? [holder.word.support] : []),
  ]).filter(isKnown);

  const own = graph.supportsOf(target);
  const latest = new Set(words.map((word) => word.support));
  const origins = new Set<string | null>(words.map((word) => word.origin));
  const isRepeat = (support: BeliefSupport): boolean =>
    support.recipe === null &&
    graph.holds(support) &&
    !latest.has(support) &&
    support.inputs.every((id) => origins.has(graph.node(id).origin));
  const echoes = graph.sourcesOf(own.filter((support) => support.role === 'echo' || isRepeat(support)));

  const named = sets.map(({ sources }) => sources.map(graph.node));
  const told = named.filter((set) => set.every((source) => isNamed(source) && isShown(source)));
  const noted = own.filter(({ role }) => role === 'noted');
  const made = own.filter(({ role }) => role === 'for');
  const leading = sets.length > 0 ? sets.flatMap(({ links }) => links) : made.slice(0, maxSets);
  const links = unique([...leading, ...noted.slice(0, maxSets)]).flatMap((support) =>
    linksOf(graph, support),
  );

  const line = [...behind(graph, target)].map(graph.node);
  const proposal = yield* proposalOf(basis);
  const onLine = rows.rulings.filter((ruling) => line.some((some) => isAbout(ruling, some)));
  const byId = new Map([...onLine, ...proposal.rulings].map((some) => [some.ruling_id, some]));
  const rulings = [...byId.values()].sort((a, b) => a.ruling_id - b.ruling_id);
  const known = [...rows.nodes, ...proposal.nodes];
  const readable = rulings.filter((ruling) => {
    const about = known.filter((some) => keyOf(some) === keyOf(ruling));
    return mayRead({ scope: reader }, ruling, about);
  });
  const insteadOf = ({ replacement }: BeliefRuling) =>
    rows.nodes.find((some) => some.node_id === replacement && isShown(some));

  const heard = [...named.flat(), ...graph.sourcesOf(noted), ...echoes, ...against];
  const hidden = heard.filter((some) => !isShown(some));
  const said = yield* witnesses([...told.flat(), ...against.filter(isShown)]);
  return {
    ref,
    at: { event: cut },
    standing,
    sets: told.map((set) => set.map((source) => said.get(source.node_id)!)),
    complete: complete && told.length === sets.length,
    voices,
    echoes: echoes.filter(isShown).map(refOf),
    against: against.filter(isShown).map((source) => said.get(source.node_id)!),
    rulings: readable.map((ruling) => toRuling(ruling, insteadOf(ruling))),
    path: links.filter(({ ends }) => ends.every(isShown)).map(({ link }) => link),
    unseen: new Set(hidden).size + rulings.length - readable.length,
  };
}

/** How something stood from a moment on. */
export interface Turn {
  at: Moment;
  /** The last commit of the change with which it began, if a program made it. */
  cut?: TemporalId;
  standing: Standing;
  because: Ref | null;
  exact: boolean;
}

/** The times in which it was believed. */
export function intervals(turns: Turn[]): BeliefInterval[] {
  const kept = turns.filter(({ standing }, i) => standing !== turns[i - 1]?.standing);
  return kept
    .map(({ at: from, cut: _, ...turn }, i) => ({
      ...turn,
      from,
      to: kept[i + 1]?.at ?? null,
    }))
    .filter(({ standing }) => believed(standing));
}

/**
 * What the change that began with the event brought that bears on the node: the last thing it was
 * made of, or else what was ruled on. The rows are those up to the end of the change.
 */
function broughtBy(
  event: TemporalId,
  reader: MemoryScope,
  rows: Rows,
  graph: Graph,
  target: number,
): Ref | null {
  const support = [...behind(graph, target)]
    .flatMap((id) => graph.supportsOf(id))
    .filter((some) => some.role === 'for' && isUpTo(event, some.event_id))
    .at(-1);
  if (support) {
    const input = graph.node(support.inputs.at(-1)!);
    return isSeen(input, reader) ? refOf(input) : null;
  }
  const ruling = rows.rulings.find((some) => isUpTo(event, some.event_id));
  if (!ruling) return null;
  const about = rows.nodes.filter((node) => keyOf(node) === keyOf(ruling));
  return mayRead({ scope: reader }, ruling, about) ? refOf(ruling) : null;
}

/**
 * How the node stood after each change that turned it. A row that no program wrote was there
 * before the first of them, and `recorded` tells how it stood by the log of the row.
 */
function* turnsOf(reader: MemoryScope, { node, rows }: Basis, recorded: Turn[]): Program<Turn[]> {
  const id = node.node_id;
  const events = eventsOf(rows).filter((event) => isUpTo(node.event_id, event));
  const moments = yield* ask({ op: 'moments', events });
  const found = judged(upTo(rows, node.event_id));
  const from = found.supportsOf(id).flatMap(({ inputs }) => inputs);
  const isAdopted = from.some((input) => isStandIn(found.node(input)));
  const turns: Turn[] = isAdopted
    ? recorded.filter(({ at }) => !isUpTo(moments[0].at.event, at.event))
    : [];
  const before = turns.length;
  for (const [i, { of: cut, at }] of moments.entries()) {
    // Nobody has seen how it stood in the midst of a change.
    if (moments[i + 1]?.at.event === at.event) continue;
    const then = upTo(rows, cut);
    const graph = judged(then);
    const { standing } = graph.standing(id);
    const isFirst = turns.length === before;
    if (!isFirst && standing === turns.at(-1)!.standing) continue;
    const isFound = isAdopted && isFirst && standing === found.standing(id).standing;
    const because = isFound ? null : broughtBy(at.event, reader, then, graph, id);
    turns.push({ at, cut, standing, because, exact: !isFound });
  }
  return turns;
}

/** Every time in which it was believed, or null when nothing has been recorded for it. */
export function* when(
  reader: MemoryScope,
  ref: Ref,
  recorded: Turn[] = [],
): Program<BeliefInterval[] | null> {
  const basis = yield* basisOf(ref);
  return basis && intervals(yield* turnsOf(reader, basis, recorded));
}

/** With the places where the host had seen a fact whose words nobody recorded, the earliest first. */
export interface Blamed extends Blame {
  noted: Witness[];
}

/** Whose words made it believed, or null when nothing has been recorded for it by then. */
export function* blame(
  reader: MemoryScope,
  ref: Ref,
  { at, recorded = [] }: { at?: Cut; recorded?: Turn[] } = {},
): Program<Blamed | null> {
  const basis = yield* basisOf(ref, at);
  if (!basis) return null;
  const { node } = basis;
  const rows = withoutProposals(basis.rows);
  const nobody: Blamed = {
    ref,
    cause: null,
    completedAt: null,
    grade: 'recorded',
    unseen: 0,
    noted: [],
  };
  /** Where there is nobody to name, whether that is known. */
  function unnamed(graph: Graph): Blamed {
    const line = [...behind(graph, node.node_id)].map(graph.node);
    const isTold = line.every((some) => some.kind !== 'source' || isKnown(some));
    return isTold ? nobody : { ...nobody, grade: 'not_recorded' };
  }
  const turns = yield* turnsOf(reader, { ...basis, rows }, recorded);
  const isUp = (turn?: Turn): boolean => turn !== undefined && believed(turn.standing);
  const began = turns.filter((turn, i) => isUp(turn) && !isUp(turns[i - 1])).at(-1);
  if (!began) return unnamed(judged(rows));

  // Before a row was adopted the graph knew nothing of it.
  const then = upTo(rows, began.cut ?? node.event_id);
  const graph = judged(then);
  const [first] = reasonsFor(then, graph, node.node_id, MAX_SETS).sets;
  if (!first) return unnamed(graph);
  const order = (source: BeliefNode) => [
    Number(source.event_id),
    source.said_at!,
    source.ref_id,
    source.start_offset,
  ];
  const said = first.sources.map(graph.node);
  const cause = said.reduce((a, b) => (compare(order(b), order(a)) > 0 ? b : a));
  if (!isKnown(cause)) return { ...nobody, grade: 'not_recorded' };
  const [{ at: completedAt }] = yield* ask({
    op: 'moments',
    events: [String(completed(first))],
  });
  if (!isStandIn(cause) && !isSeen(cause, reader)) return { ...nobody, unseen: 1 };
  const witness = (yield* witnesses([cause])).get(cause.node_id)!;
  if (!isStandIn(cause)) return { ...nobody, cause: witness, completedAt };
  // The host has not said whose words these are. A note of where it found them is a better answer.
  const places = graph
    .supportsOf(node.node_id)
    .filter(({ role }) => role === 'noted')
    .flatMap(({ inputs }) => inputs.map(graph.node))
    .filter((place) => place.ref_kind === 'turn')
    .sort((a, b) => a.said_at! - b.said_at! || a.ref_id - b.ref_id);
  if (places.length === 0) return { ...nobody, grade: 'not_recorded' };
  const noted = places
    .filter((place) => isSeen(place, reader))
    .map((place) => ({
      ...witness,
      ref: refOf(place),
      saidAt: place.said_at!,
      text: '',
    }));
  if (noted.length === 0) return { ...nobody, grade: 'attributed', unseen: 1 };
  return {
    ...nobody,
    cause: noted[0],
    completedAt: began.at,
    grade: 'attributed',
    noted,
  };
}

/**
 * The words in the last commit that bears on a fact, if it was made at that time and had any. Those
 * of a correction are what it puts in the place of the fact.
 */
export function* broughtAt(reader: MemoryScope, fact: Ref, time: number): Program<Witness | null> {
  const basis = yield* basisOf(fact);
  if (!basis) return null;
  const { nodes, supports, rulings } = basis.rows;
  const last = eventsOf(basis.rows).at(-1)!;
  const [moment] = yield* ask({ op: 'moments', events: [last] });
  if (moment.at.time !== time) return null;
  const put = rulings.find((some) => some.event_id === last && some.replacement !== null);
  const [instead] = yield* ask({ op: 'nodes', ids: [put?.replacement ?? 0] });
  if (instead && instead.node_id !== basis.node.node_id) {
    return yield* broughtAt(reader, refOf(instead), time);
  }
  const inputs = supports.filter((some) => some.event_id === last).flatMap((some) => some.inputs);
  const said = nodes.filter(
    (node) => node.kind === 'source' && !isStandIn(node) && inputs.includes(node.node_id),
  );
  const seen = said.filter((node) => isSeen(node, reader)).slice(-1);
  return (yield* witnesses(seen)).get(seen[0]?.node_id) ?? null;
}

/** All words that can have an effect on how something stands. */
export interface Bearing {
  /** Those that the reader may see. */
  words: Ref[];
  /** Whether there are no others, and nobody could say of any where it came from. */
  isAll: boolean;
  /**
   * Whether all of them speak for it, and were there when something was concluded from them. Then
   * the sets that hold it up now are all that held it up at any time.
   */
  isPlain: boolean;
}

export function* bearing(reader: MemoryScope, ref: Ref): Program<Bearing> {
  const { node } = (yield* basisOf(ref))!;
  const graph = new Graph();
  yield* nodesAt(graph, ref);
  const { last_ruling_id: last } = yield* ask({ op: 'head' });
  const put = (yield* rulingsUpTo(last)).filter((ruling) => ruling.replacement !== null);
  const puts = yield* ask({ op: 'nodes', ids: unique(put.map((ruling) => ruling.replacement!)) });
  // A claim that was ruled out before has more than one row, and says where the next one goes.
  const alike = yield* ask({
    op: 'find',
    by: 'claim',
    keys: unique(puts.flatMap(({ claim_key: claim }) => claim ?? [])),
  });
  const swaps = put.map(({ node_id: gone, replacement, event_id: at }) => {
    const claim = puts.find((some) => some.node_id === replacement)!.claim_key;
    const same = alike.filter((some) => some.claim_key === claim).map((some) => some.node_id);
    return { all: unique([...(gone === null ? [] : [gone]), replacement!, ...same]), same, at };
  });
  // What was put in the place of a claim would not be there, or elsewhere, had one of the two not
  // been said. So the words of each bear on what the other bears on.
  let rows = yield* graph.ancestry([node.node_id]);
  for (let more = [0]; more.length > 0; ) {
    const held = new Set(rows.nodes.map((some) => some.node_id));
    const near = swaps.filter(({ all }) => all.some((id) => held.has(id)));
    more = unique(near.flatMap(({ all }) => all)).filter((id) => !held.has(id));
    yield* graph.loadNodes(more);
    rows = yield* graph.ancestry(more);
  }
  const known = judged(rows);
  const line = behind(known, node.node_id);
  const said = rows.nodes.filter((some) => some.kind === 'source' && some.stance !== null);
  const seen = said.filter((some) => isKnown(some) && isSeen(some, reader));
  const isFor = ({ role, out_node: out }: BeliefSupport) => role === 'for' && line.has(out);
  const isLater = ({ recipe, inputs, event_id: drawn }: BeliefSupport) => {
    if (recipe === null) return false;
    const under = new Set(inputs.flatMap((id) => [...behind(known, id)]));
    return rows.supports.some((some) => under.has(some.out_node) && !isUpTo(some.event_id, drawn));
  };
  // One that others say too might have come up in a place that nothing here tells of.
  const heard = yield* ask({ op: 'supports', out: unique(swaps.flatMap(({ same }) => same)) });
  const isShared = swaps.some(({ same, at }) =>
    heard.some((some) => same.includes(some.out_node) && some.event_id !== at),
  );
  return {
    words: seen.map(refOf),
    isAll: seen.length === said.length && !isShared,
    isPlain:
      rows.rulings.length === 0 && rows.supports.every(isFor) && !rows.supports.some(isLater),
  };
}

/**
 * Counts what rests on some things, or on all that one origin has said. Without a stretch, all of
 * a thing is meant.
 */
export function* dependents(
  reader: MemoryScope,
  target: Ref | Ref[] | { origin: string },
): Program<Dependents> {
  yield* ask({ op: 'head' });
  const graph = new Graph();
  yield* graph.recompute(yield* ask({ op: 'unsettled' }));
  const things = 'origin' in target ? [] : [target].flat();
  const isPartOf = (node: BeliefNode, ref: Ref): boolean => {
    const { kind, start = -1, end = -1 } = ref;
    if (keyOf(node) !== refKey(ref)) return false;
    if (isWords(kind)) return node.kind === 'source' && overlaps(node, start, end);
    const isThere = node.start_offset === start && node.end_offset === end;
    return node.kind !== 'source' && (start < 0 || isThere);
  };
  const found = yield* 'origin' in target
    ? ask({ op: 'find', by: 'origin', keys: [target.origin] })
    : ask({ op: 'find', by: 'ref', keys: unique(things.map(refKey)) });
  const isMeant = (node: BeliefNode) => things.some((ref) => isPartOf(node, ref));
  const roots = found
    .filter((node) => 'origin' in target || isMeant(node))
    .map(nodeId);
  const isMade = 'kind' in target && !isWords(target.kind) && target.kind !== 'fact';
  if (roots.length === 0 && isMade) throw notFound(target);
  yield* graph.loadNodes(roots);
  const reached = new Set(roots);
  const isReached = (id: number): boolean => reached.has(id);
  const kinds = new Map<string, BeliefNode>();
  const sample: Link[] = [];
  for (let wave = roots; wave.length > 0; ) {
    const readers = (yield* graph.readersOf(wave)).filter(
      (id) => !reached.has(id) && graph.standing(id).standing !== 'rejected',
    );
    yield* graph.loadSupports(readers);
    const next = readers.flatMap((id) => {
      const through = graph
        .supportsOf(id)
        .find((support) => graph.holds(support) && support.inputs.some(isReached));
      return through ? [{ id, through }] : [];
    });
    for (const { id, through } of next) {
      const node = graph.node(id);
      if (!kinds.has(keyOf(node))) kinds.set(keyOf(node), node);
      const [step] = linksOf(graph, { ...through, inputs: through.inputs.filter(isReached) });
      const isShown = step?.ends.every((end) => isSeen(end, reader));
      if (isShown && sample.length < SAMPLED) sample.push(step.link);
    }
    wave = next.map(({ id }) => id);
    for (const id of wave) reached.add(id);
  }
  const byKind: Dependents['byKind'] = {};
  for (const { ref_kind: kind } of kinds.values()) byKind[kind] = (byKind[kind] ?? 0) + 1;
  const unseen = [...kinds.values()].filter((node) => !isSeen(node, reader)).length;
  return { total: kinds.size, byKind, sample, unseen };
}

/** Computes every standing of the tenant anew. What still waits for the next commit is not wrong. */
export function* verify(
  reader: MemoryScope,
): Program<{ checked: number; wrong: Ref[]; unseen: number }> {
  yield* ask({ op: 'head' });
  const due = yield* new Graph().recompute(yield* ask({ op: 'unsettled' }));
  const graph = new Graph();
  const wrong = (yield* graph.rebuild(PAGE, due)).map(({ node }) => node);
  const seen = wrong.filter((node) => isSeen(node, reader));
  return {
    checked: graph.size,
    wrong: seen.map(refOf),
    unseen: wrong.length - seen.length,
  };
}
