import type {
  BeliefNode,
  BeliefSupport,
  LegacyRow,
  Ref,
  Standing,
} from '../../contracts/belief.js';
import { ValidationError } from '../../contracts/errors.js';
import { matchesScope, type MemoryScope } from '../../contracts/identity.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { normalizeKnowledgeMemory } from '../extractor.js';
import { carryOver, claimFields } from './admit.js';
import {
  aboutNode,
  addNode,
  addRuling,
  commit,
  link,
  NO_KEYS,
  NO_SOURCE,
  nodesAt,
  open,
  placeAt,
  refKey,
} from './commit.js';
import type { Draft } from './commit.js';
import { believed, Graph } from './graph.js';
import type { Program } from './program.js';
import { CALLER, LEGACY, names, UNLABELLED_HOST } from './stand.js';

export const isDerived = ({ fact_subject: subject, tags }: KnowledgeMemory): boolean =>
  !!subject?.startsWith('derived:') && tags.includes(subject);

/** The facts that a derived one names as its sources. A source is always the older one. */
export const sourcesOf = (fact: KnowledgeMemory): number[] =>
  isDerived(fact) ? fact.source_turn_ids.filter((id) => id < fact.id) : [];

/** How a fact stands by its row alone. */
export function standingOf(row: KnowledgeMemory): Standing {
  const { knowledge_state: state, retired_at: retiredAt, retired_reason: why } = row;
  // On Postgres 5.1.0 also retired what it superseded.
  const kept = retiredAt === null || state === 'superseded' || why === 'maintenance';
  return state === 'retired' || !kept ? 'rejected' : state;
}

/**
 * What to say of a row that is adopted again, elsewhere or later: when its words were said, if this
 * version inserted it, or if all the facts that it names were found to hold it.
 */
export function saidAtOf(
  source: BeliefNode,
  supports: BeliefSupport[],
  premises: BeliefNode[],
): number | undefined {
  const used = supports.filter(({ role }) => role === 'for').flatMap(({ inputs }) => inputs);
  const isHeld = premises.length > 0 && premises.every(({ node_id: id }) => used.includes(id));
  return isHeld || source.origin !== LEGACY.id ? source.said_at! : undefined;
}

/** The slot that the text of a row claims. Up to 5.1.0 slots had other names, or none. */
function slotted(row: KnowledgeMemory): KnowledgeMemory {
  const { slotKey, value, isNegated } = normalizeKnowledgeMemory(row);
  return slotKey ? { ...row, slot_key: slotKey, fact_value: value, is_negated: isNegated } : row;
}

/**
 * Gives rows that have none their nodes. Each rests on a source that carries the state it had, so
 * nothing changes, except where a ruling covers it. A retired row is archived: only new words or
 * a restore bring it back. What has been said of the same claim since then counts for it too.
 * What this version concluded from a fact that no longer stands does not stand either.
 * Rulings that wait to be settled still do afterwards.
 *
 * Until the first program of a tenant has run, nothing is recorded but such rows and what callers
 * took back, which waits to be settled. Neither bears on another row, so with `first` they are
 * not read: the order of adoption and retirements makes no difference, nor does the number of
 * rows that share a slot.
 */
export function* adopt(
  scope: MemoryScope,
  rows: LegacyRow[],
  now?: number,
  first = false,
): Program<void> {
  const draft = yield* open(scope, now, new Graph(first));
  const { graph } = draft;
  const named = rows.flatMap(({ row, premises = [] }) => [row.id, ...premises]);
  const seen = rows.flatMap(({ evidence = [] }) => evidence.map(({ ref }) => refKey(ref)));
  const held = yield* graph.find('ref', [...named.map((id) => `fact:${id}`), ...seen]);
  const claims = new Map(
    held.filter((node) => node.kind === 'claim').map((node) => [node.ref_id, node]),
  );
  const news = rows.filter(({ row }) => !claims.has(row.id));
  for (const { row } of news) {
    const node = addNode(draft, claimFields(slotted(row), row.id), row);
    node.standing = standingOf(row);
    claims.set(row.id, node);
  }
  // Before the first program only new nodes can be found by claim or slot.
  const incoming = first ? [] : news.map(({ row }) => claims.get(row.id)!);
  const keys = incoming.map((node) => node.claim_key!);
  const alike = (yield* graph.find('claim', keys)).filter((node) => node.node_id > 0);
  const slots = incoming.flatMap((node) =>
    node.standing === 'rejected' && node.slot_key !== null ? node.slot_key : [],
  );
  // What stood before 5.1.0 had the file back, and still does.
  const kept = [...alike, ...(yield* graph.find('slot', slots))].filter(
    ({ node_id: id, standing }) => id > 0 && believed(standing),
  );
  for (const { row, premises = [], evidence = [], saidAt } of news) {
    const claim = claims.get(row.id)!;
    const carried = row.knowledge_state === 'retired' ? 'provisional' : row.knowledge_state;
    const isOurs = saidAt !== undefined;
    const isStatement = isOurs && !isDerived(row) && claim.standing !== 'rejected';
    const speaker = isStatement ? UNLABELLED_HOST : LEGACY;
    const source = addNode(
      draft,
      {
        ...placeAt({ kind: 'fact', id: row.id }),
        visibility_class: claim.visibility_class,
        ...NO_KEYS,
        kind: 'source',
        origin: speaker.id,
        voice: carried === 'candidate' ? 'model' : speaker.voice,
        occasion: null,
        stance: 'asserted',
        said_at: saidAt ?? row.created_at,
        carried_state: carried,
      },
      row,
    );
    const held = premises.map((id) => {
      const premise = claims.get(id);
      if (premise) return premise;
      throw new ValidationError(
        `Belief: fact ${id} must be adopted before fact ${row.id}, which rests on it`,
      );
    });
    // A guess cannot carry a row that 5.1.0 held for more than one. The link is kept for review.
    const weaker = (premise: BeliefNode) =>
      premise.standing === 'candidate' && carried !== 'candidate';
    // 5.1.0 did not say whether a premise fell before or after the conclusion was drawn.
    const isUsed = (premise: BeliefNode) => isOurs || believed(premise.standing);
    const holding = held.filter((premise) => isUsed(premise) && !weaker(premise));
    yield* link(draft, claim, 'for', [source.node_id, ...holding.map((node) => node.node_id)]);
    for (const premise of held.filter(weaker))
      yield* link(draft, claim, 'noted', [premise.node_id]);
    for (const { ref, saidAt } of evidence) {
      const place = yield* notedAt(draft, ref, saidAt, row);
      yield* link(draft, claim, 'noted', [place.node_id]);
    }
    const twins = alike.filter(
      (node) => node.claim_key === claim.claim_key && matchesScope(node, claim),
    );
    yield* carryOver(draft, twins, claim, claim.standing === 'rejected');
    if (claim.standing === 'rejected') {
      const byCaller = row.retired_reason === 'caller';
      const about = aboutNode(claim, row);
      // A row that 5.1.0 retired says nothing about another that it kept.
      const isAlone = byCaller || !kept.some((node) => names({ ...about, reach: 'scope' }, node));
      addRuling(draft, byCaller ? CALLER : LEGACY, {
        ...about,
        ...(!isAlone && NO_KEYS),
        act: 'reject',
        reason: byCaller ? 'caller' : 'retired before the upgrade',
        ruled_at: row.retired_at ?? draft.now,
      });
    }
  }
  yield* commit(draft, [], false);
}

/**
 * The words themselves are not known, so nobody speaks here. They are read in their own scope
 * only, however widely the fact is shown.
 */
export function* notedAt(
  draft: Draft,
  ref: Ref,
  saidAt: number,
  row: KnowledgeMemory,
): Program<BeliefNode> {
  const known = (yield* nodesAt(draft.graph, ref)).find(
    (node) => node.kind === 'source' && node.stance === null,
  );
  if (known) return known;
  const fields = {
    ...NO_KEYS,
    ...NO_SOURCE,
    kind: 'source',
    ...placeAt(ref),
    said_at: saidAt,
    visibility_class: 'private',
  } as const;
  return addNode(draft, fields, row);
}
