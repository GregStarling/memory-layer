import { isBaseVisible } from '../../adapters/shared/visibility.js';
import type {
  BeliefNode,
  BeliefRuling,
  BeliefSupport,
  Copy,
  CorrectionReport,
  Principal,
  Reach,
  Ref,
} from '../../contracts/belief.js';
import { matchesScope, matchesScopeLevel } from '../../contracts/identity.js';
import type { MemoryScope, NormalizedMemoryScope, ScopeLevel } from '../../contracts/identity.js';
import type { MemoryVisibilityClass } from '../../contracts/visibility-class.js';
import type { Committed, Draft } from './commit.js';
import type { FoundCopy } from '../claims/copies.js';
import { believed, nodeId, stands, unique } from './graph.js';
import { ask, type Program } from './program.js';
import { LEGACY, overlaps } from './stand.js';

/** Written by people themselves: shown with a word on it when its basis falls, never hidden. */
const OWN_WORDS: Ref['kind'][] = ['work_item', 'handoff'];

type Place = Pick<BeliefRuling, 'ref_kind' | 'ref_id' | 'start_offset' | 'end_offset'>;

/** Turns and documents hold words. Everything else holds what was made of them. */
export const isWords = (kind: Ref['kind'] | null): boolean =>
  kind === 'turn' || kind === 'document';

/** Who reads: where they are, and the widest level that their key may ask for. */
export type Reader = MemoryScope & { keyLevel?: ScopeLevel };

/** Whether the reader may be shown it: its visibility lets them, and their key reaches that far. */
export function isOpenTo(
  visibility: MemoryVisibilityClass,
  home: MemoryScope,
  reader: Reader,
): boolean {
  const { keyLevel = 'tenant' } = reader;
  // A key for a system may ask for its workspace too, which is not a part of the system.
  const isReached =
    matchesScopeLevel(home, reader, keyLevel) ||
    (keyLevel === 'system' && matchesScopeLevel(home, reader, 'workspace'));
  return isReached && isBaseVisible(visibility, home, reader);
}

/** Words are read in their own scope only, however widely a claim made of them is shown. */
export const isSeen = (node: BeliefNode, reader: Reader): boolean =>
  isOpenTo(isWords(node.ref_kind) ? 'private' : node.visibility_class, node, reader);

/** Whether the ruling is about this very node, or withdraws words of it. */
export const isAt = (ruling: BeliefRuling, node: BeliefNode): boolean =>
  ruling.node_id === null
    ? node.kind === 'source' &&
      keyOf(node) === keyOf(ruling) &&
      overlaps(node, ruling.start_offset, ruling.end_offset)
    : node.node_id === ruling.node_id;

export function refOf({
  ref_kind: kind,
  ref_id: id,
  start_offset: start,
  end_offset: end,
}: Place): Ref {
  return {
    kind: kind!,
    id: id!,
    ...(start !== null && end !== null && start >= 0 && { start, end }),
  };
}

export const keyOf = (node: Place): string => `${node.ref_kind}:${node.ref_id}`;

/** A turn as an answer to what it was shown. A line of a turn has a place in it. */
export const isAnswer = ({ kind, ref_kind, start_offset: start }: BeliefNode): boolean =>
  kind === 'part' && ref_kind === 'turn' && start < 0;

/** Who asks, from where, and how far a ruling of theirs may go. */
export interface Caller {
  scope: NormalizedMemoryScope;
  principal: Principal;
  ceiling: Reach;
  /** When it is told again: the time it was, and whether it could only be proposed. */
  now?: number;
  mayOnlyPropose?: boolean;
  /** When it is told again: where else the claim was said. */
  copies?: FoundCopy[];
}

/** Whether the caller may read what a ruling is about, given the nodes there. Words without one are private. */
export function mayRead(
  { scope }: { scope: MemoryScope },
  ruling: BeliefRuling,
  nodes: BeliefNode[],
): boolean {
  const about = nodes.filter((node) => isAt(ruling, node));
  return about.length > 0
    ? about.every((node) => isSeen(node, scope))
    : isBaseVisible('private', ruling.home_scope, scope);
}

interface About {
  /** Who gets the report. What they may not read is counted and not named. */
  caller: Caller;
  ruling: BeliefRuling;
  /** The claims and lines that the ruling is about. */
  named: BeliefNode[];
  /** Facts whose text is like that of the claim. */
  alike: number[];
  /** What else says the same and is out of reach. */
  elsewhere: Copy[];
  /** What earlier corrections of the same thing had put in its place. */
  before: number[];
}

/** What came of a ruling, read off the draft that was committed. */
export function* report(
  { graph }: Draft,
  { ids, refId, overlay, facts }: Committed,
  { caller, ruling, named, alike, elsewhere, before }: About,
): Program<CorrectionReport> {
  const reader: Reader = caller.scope;
  const ref = (node: Place): Ref => refOf({ ...node, ref_id: refId(node) });
  const seen = (node: BeliefNode): boolean => isSeen(node, reader);
  const refs = (nodes: BeliefNode[]): Ref[] => nodes.filter(seen).map(ref);
  const unseen = (nodes: BeliefNode[]): number => nodes.filter((node) => !seen(node)).length;
  const now = (node: BeliefNode) => graph.standing(node.node_id).standing;
  const isUp = (node: BeliefNode): boolean => believed(now(node));
  // A line that is noted only now, to rule over it, had been shown until then.
  const noted = graph.change.nodes
    .filter(({ kind }) => kind === 'part')
    .map(nodeId);
  const turned = unique([...overlay.keys(), ...noted])
    .map(graph.node)
    .filter((node) => now(node) !== node.standing || noted.includes(node.node_id));
  const changed = turned.filter((node) => node.kind !== 'source');
  const fallen = changed.filter((node) => !isUp(node));
  const words = turned.filter((node) => node.kind === 'source' && now(node) === 'rejected');
  const instead = ruling.act === 'restore' ? null : ruling.replacement;
  yield* graph.loadNodes([...before, ...(instead === null ? [] : [instead])]);

  /** What is linked to one of the nodes in this role. */
  function* linkedTo(nodes: BeliefNode[], role: BeliefSupport['role']): Program<BeliefNode[]> {
    const from = new Set(nodes.map(nodeId));
    const readers = yield* graph.readersOf([...from]);
    yield* graph.loadSupports(readers);
    const isLinked = (id: number) =>
      graph
        .supportsOf(id)
        .some(
          (support) => support.role === role && support.inputs.some((input) => from.has(input)),
        );
    return readers.filter(isLinked).map(graph.node);
  }

  const resting = yield* linkedTo([...fallen, ...words], 'for');
  const kept = ruling.act === 'propose' ? resting : [...new Set([...resting, ...named])];
  const survived = kept.filter((node) => believed(node.standing) && isUp(node));
  yield* graph.prepare(survived.map(nodeId));

  /** Each thing that still holds a node up, in words. */
  function because(node: BeliefNode): string[] {
    const reasons = graph
      .verdict(node.node_id)
      .counted.map(({ inputs, recipe }) => ({ recipe, from: inputs.map(graph.node) }))
      .filter(({ from }) => from.every((input) => stands(now(input), node.kind)))
      .map(({ recipe, from }) => {
        if (!from.every(seen)) return 'something that this caller may not see';
        const [{ kind, origin, voice }] = from;
        if (recipe === null && kind === 'source') return `said by ${origin} (${voice})`;
        return `${recipe ?? 'drawn'} from ${from.map((input) => `${input.ref_kind} ${refId(input)}`).join(', ')}`;
      });
    return [...new Set(reasons)];
  }

  const mentioned = new Set([...changed, ...named, ...survived]);
  const others = (nodes: BeliefNode[]) => unique(nodes).filter((node) => !mentioned.has(node));

  // Words that were corrected themselves have no claim of their own, so it is that of what fell with them.
  const claims = named.length > 0 ? named : fallen.filter((node) => node.kind === 'claim');
  const keys = claims.flatMap((node) => node.claim_key ?? []);
  const sameKey = yield* graph.find('claim', keys);
  const slots = claims.flatMap((node) => node.slot_key ?? []);
  const values = claims.flatMap((node) => node.value_key ?? []);
  const sameSlot = (yield* graph.find('slot', slots, undefined, values)).filter((node) =>
    claims.some((claim) => claim.slot_key === node.slot_key && claim.value_key === node.value_key),
  );
  const similar = yield* graph.find('ref', alike.map((id) => `fact:${id}`));
  const sameWords = similar.filter((node) => node.kind === 'claim');
  const earlier = before.map(graph.node);
  const like = others([...sameKey, ...sameSlot, ...earlier, ...sameWords]).filter(
    (node) => isUp(node) && node.node_id !== instead,
  );
  const match = (node: BeliefNode): CorrectionReport['lookalikes'][number]['match'] => {
    if (sameKey.includes(node)) return 'key';
    if (sameSlot.includes(node)) return 'slot_and_value';
    return earlier.includes(node) ? 'earlier_correction' : 'text';
  };

  const places = words.filter((node) => node.ref_kind !== 'fact').map(keyOf);
  const beside = yield* linkedTo(yield* graph.find('ref', places), 'for');
  const taken = graph.change.rulings.filter(({ act }) => act === 'withdraw');
  const spoken = yield* graph.find('ref', taken.map(keyOf));
  // What the ruling itself names, the caller has named or may read.
  const withdrawn = taken.filter((other) => other === ruling || mayRead(caller, other, spoken));
  const seenIn = yield* linkedTo([...words, ...named], 'noted');
  const review = refs(others(seenIn));
  // A legacy fact names its summary but cannot identify which lines relied on it.
  const nearby = facts.filter((row) => matchesScope(row, reader));
  const summaries = unique(nearby.flatMap((row) => row.source_working_memory_id ?? []));
  const parts = yield* graph.find('ref', summaries.map((id) => `summary:${id}`));
  const traced = new Set(parts.map((part) => part.ref_id));
  const idsToCheck = summaries.filter((id) => !traced.has(id));
  if (idsToCheck.length) {
    const copies = yield* ask({ op: 'copies', kind: 'summary', ids: idsToCheck });
    for (const copy of copies) {
      if (matchesScope(copy, reader)) review.push({ kind: 'summary', id: copy.id });
    }
  }
  const given = yield* linkedTo(fallen, 'shown');
  const hidden = changed.filter(
    (node) => now(node) === 'rejected' && !OWN_WORDS.includes(node.ref_kind),
  );
  const labelled = fallen.filter((node) => OWN_WORDS.includes(node.ref_kind));
  // The host has to find what it is to look after, in whatever scope.
  const isHost =
    caller.principal.voice === 'operator' && (reader.keyLevel ?? 'tenant') === 'tenant';
  const isNear = ({ visibility_class, ...home }: Copy): boolean =>
    isOpenTo(visibility_class, home, reader);
  const drawn = yield* linkedTo(words, 'for');
  const isOld = (node: BeliefNode): boolean =>
    graph
      .supportsOf(node.node_id)
      .some(({ inputs }) => inputs.some((id) => graph.node(id).origin === LEGACY.id));

  return {
    status: ruling.act === 'propose' ? 'proposed' : 'applied',
    rulingId: ids.get(ruling.ruling_id) ?? ruling.ruling_id,
    reach: ruling.reach,
    replacement: instead !== null && seen(graph.node(instead)) ? ref(graph.node(instead)) : null,
    changed: refs(changed),
    withdrawn: withdrawn.map(ref),
    hidden: refs(hidden),
    labelled: [
      ...labelled.filter((node) => seen(node) || isHost).map(ref),
      ...(ruling.act === 'propose' ? [ref(ruling)] : []),
    ],
    survived: survived.filter(seen).map((node) => ({ ref: ref(node), because: because(node) })),
    restored: refs(
      changed.filter((node) => node.node_id > 0 && !believed(node.standing) && isUp(node)),
    ),
    alsoSaid: drawn
      .filter(
        (node) =>
          hidden.includes(node) && !named.includes(node) && node.kind === 'claim' && seen(node),
      )
      .map((node) => ({ ref: ref(node), text: facts.find(({ id }) => id === refId(node))!.fact })),
    review,
    lookalikes: [
      ...like.filter(seen).map((node) => ({ ref: ref(node), match: match(node) })),
      ...elsewhere
        .filter(isNear)
        .map(({ kind, id }) => ({ ref: { kind, id }, match: 'text' as const })),
    ],
    sameOrigin: refs(
      others(beside).filter((node) => node.kind === 'claim' && isUp(node) && !like.includes(node)),
    ),
    leftTheStore: refs(given).map(({ kind, id }) => `${kind} ${id} was answered with it`),
    notReproducible: [
      ...refs(hidden.filter(({ kind }) => kind === 'part')).map((ref) => ({
        ref,
        why: 'what would have been written without these words is not known',
      })),
      ...refs(named.filter(isOld)).map((ref) => ({
        ref,
        why: 'what it was drawn from was not recorded before the upgrade',
      })),
    ],
    unseen: {
      changed: unseen(changed),
      withdrawn: taken.length - withdrawn.length,
      survived: unseen(survived),
      lookalikes: unseen(like) + elsewhere.filter((copy) => !isNear(copy)).length,
    },
  };
}
