import { KINDS } from '../../adapters/shared/carriers.js';
import { REACHES } from '../../contracts/belief.js';
import type {
  BeliefNode,
  BeliefRuling,
  Copy,
  CorrectionReport,
  Principal,
  Reach,
  Ref,
  Ruling,
} from '../../contracts/belief.js';
import { ConflictError, ProposalOnlyError, ValidationError } from '../../contracts/errors.js';
import { matchesScopeLevel, normalizeScope, type MemoryScope, type NormalizedMemoryScope } from '../../contracts/identity.js';
import type {
  FactType,
  KnowledgeMemory,
  NewKnowledgeMemory,
  PaginatedResult,
} from '../../contracts/types.js';
import { normalizeExtractedFact, normalizeFactText } from '../extractor.js';
import { adopt } from './adopt.js';
import { addClaim, heldFor, say } from './admit.js';
import {
  aboutNode,
  addNode,
  addRuling,
  commit,
  link,
  madeAt,
  NO_KEYS,
  notFound,
  open,
  placeAt,
  reaches,
  refKey,
  settle,
  stretchesOf,
  type Draft,
} from './commit.js';
import { copiesOf, placesToRule, ruleOver } from '../claims/copies.js';
import { divide, divideRestored } from '../claims/divide.js';
import { believed, nodeId, type Graph } from './graph.js';
import { ask, type Program } from './program.js';
import { isSeen, isWords, keyOf, mayRead, refOf, report, type Caller } from './report.js';
import { approve, decide, protectedCopy, noRuling, rulingBy, undo, type RulingInput } from './rule.js';
import { inForce, names, overlaps, PERSON, rank, reportedBy, reportsOf, type About } from './stand.js';
import type { Sentence } from '../claims/statements.js';


export interface Correction {
  ref: Ref;
  /** The scope that it is in. The correction is made there. */
  home: NormalizedMemoryScope;
  kind: 'wrong' | 'changed';
  to?: string;
  since?: number;
  reason: string;
  reach: Reach;
  /** The session in which it is made. */
  occasion: string;
  /** Facts whose text is like that of the claim. */
  alike: number[];
}

export interface Corrected {
  report: CorrectionReport;
  /** The facts that were added or changed, and those of them that are new. */
  facts: KnowledgeMemory[];
  made: KnowledgeMemory[];
}

/** The step that made a claim of what was only proposed. */
export const PROPOSED = 'proposed';

const mayRule = (
  { scope, ceiling, mayOnlyPropose }: Caller,
  home: MemoryScope,
  reach: Reach = 'scope',
): boolean =>
  !mayOnlyPropose &&
  REACHES.indexOf(reach) <= REACHES.indexOf(ceiling) &&
  matchesScopeLevel(home, scope, ceiling);

/**
 * Says that something is wrong or has changed, and what is so instead. The caller of the
 * program answers for it that the principal may read what is corrected.
 */
export function* correct(caller: Caller, input: Correction): Program<Corrected> {
  const { principal: by } = caller;
  const { ref, home, kind, to, reason, reach, occasion } = input;
  const ofWords = isWords(ref.kind);
  yield* catchUp(home, ref.kind === 'fact' ? [ref.id, ...input.alike] : input.alike, caller.now);
  const draft = yield* open(home, caller.now);
  const { graph } = draft;
  let left: Copy[] = [];
  const claim = ofWords ? undefined : yield* madeAt(graph, ref);
  if (!claim && !ofWords) throw notFound(ref);
  if (to !== undefined && claim?.claim_key === normalizeFactText(to)) {
    throw new ValidationError('Belief: a correction has to say something else than the claim');
  }
  const act = ofWords ? 'withdraw' : kind === 'wrong' ? 'reject' : 'close';
  let ruling = yield* madeBefore(by, { act, target: ref, reach }, claim, to);
  if (!ruling) {
    const instead = to === undefined ? undefined : yield* replacementFor(draft, input, to);
    const binding = instead ? (yield* heldFor(draft, instead)).binding : [];
    const proposed =
      !mayRule(caller, home, reach) ||
      binding.some(outranks(by)) ||
      (claim !== undefined &&
        (yield* isOthers(graph, by, { ...aboutNode(claim, home), reach })));
    ruling = yield* decide(draft, by, { act, target: ref, reason, reach, proposed });
    if (instead) {
      const put = ruling.act === 'propose' ? suggest : sayAs;
      ruling.replacement = yield* put(draft, by, instead, occasion);
      // A wider ruling can first appear on the new claim. Discard this draft.
      // A proposal uses suggest, which always returns a node, so this runs at most once.
      if (ruling.replacement === null && !caller.mayOnlyPropose)
        return yield* correct({ ...caller, mayOnlyPropose: true }, input);
    }
    left = yield* followUp(draft, caller, ruling);
  }
  return yield* finish(draft, caller, ruling, left, input.alike);
}

/** Settles what earlier rulings left to be settled, and gives rows that no program wrote their nodes. */
export function* catchUp(home: MemoryScope, facts: number[], now?: number): Program<void> {
  yield* settle(home, now);
  if (facts.length === 0) return;
  const known = yield* ask({ op: 'find', by: 'ref', keys: facts.map((id) => `fact:${id}`) });
  const claims = new Set(known.filter((node) => node.kind === 'claim').map((node) => node.ref_id));
  const missing = [...new Set(facts)].filter((id) => !claims.has(id));
  if (missing.length === 0) return;
  const rows = yield* ask({ op: 'facts', ids: missing });
  yield* adopt(
    home,
    rows.map((row) => ({ row, saidAt: row.created_at })),
    now,
  );
}

/** The same ruling or proposal, if it was made before and nothing has changed since. */
function* madeBefore(
  by: Principal,
  { act, target: ref, reach }: Required<Pick<RulingInput, 'act' | 'target' | 'reach'>>,
  claim: BeliefNode | undefined,
  to: string | undefined,
): Program<BeliefRuling | undefined> {
  const rulings = yield* ask({ op: 'rulings', keys: [refKey(ref)] });
  const inPlace = isWords(ref.kind) || !believed(claim!.standing);
  const isMade = (row: BeliefRuling) =>
    row.act === act && inPlace && rank(row.by_voice) >= rank(by.voice);
  const isProposed = (row: BeliefRuling) =>
    row.proposes === act && row.by_principal === by.id && isOpen(row, rulings);
  const same = rulings.filter(
    (row) =>
      (isMade(row) || isProposed(row)) &&
      (!isWords(ref.kind) ||
        (row.start_offset === (ref.start ?? null) &&
          row.end_offset === (ref.end ?? null))) &&
      REACHES.indexOf(row.reach) >= REACHES.indexOf(reach) &&
      inForce(row, rulings),
  );
  const instead = yield* replacements(same);
  return same.find((row) => {
    if (to === undefined) return row.replacement === null;
    const node = instead.get(row.replacement ?? 0);
    return (
      node?.claim_key === normalizeFactText(to) &&
      (row.act === 'propose' || believed(node.standing))
    );
  });
}

function* replacements(rows: BeliefRuling[]) {
  const ids = rows.flatMap(({ replacement }) => replacement ?? []);
  const nodes = yield* ask({ op: 'nodes', ids });
  return new Map(nodes.map((node) => [node.node_id, node]));
}

const isOpen = (ruling: BeliefRuling, all: BeliefRuling[]): boolean =>
  ruling.act === 'propose' &&
  !all.some(({ act, refers_to }) => act !== 'propose' && refers_to === ruling.ruling_id);

/** The claims and lines that a ruling is about. */
export function* namedBy(graph: Graph, about: About): Program<BeliefNode[]> {
  const { node_id: id, claim_key: claim, slot_key: slot, value_key: value } = about;
  if (id === null) return [];
  const near = about.reach === 'scope' ? normalizeScope(about.home_scope) : undefined;
  const found = [
    ...(claim === null ? [] : yield* graph.find('claim', [claim], near)),
    ...(claim === null ? [] : yield* graph.find('slot', [reportsOf(claim)], near)),
    ...(slot === null || value === null ? [] : yield* graph.find('slot', [slot], near, [value])),
  ];
  yield* graph.loadNodes([id]);
  return [...new Set([graph.node(id), ...found])].filter((node) => names(about, node));
}

/** Whether a model or a tool would rule over what others hold, by the same claim said elsewhere. */
function* isOthers(graph: Graph, by: Principal, about: About): Program<boolean> {
  if (rank(by.voice) >= PERSON) return false;
  const ids = (yield* namedBy(graph, about)).map(nodeId);
  yield* graph.prepare(ids);
  return ids.some((id) => graph.weight(id) > rank(by.voice));
}

/** The fact that is to take the place of what is corrected. */
function* replacementFor(draft: Draft, input: Correction, to: string): Program<NewKnowledgeMemory> {
  const { ref, home, since } = input;
  let like = ref.kind === 'fact' ? ref.id : undefined;
  if (isWords(ref.kind)) {
    const words = (yield* draft.graph.find('ref', [refKey(ref)])).filter(
      (node) => node.kind === 'source' && overlaps(node, ref.start ?? null, ref.end ?? null),
    );
    const readers = yield* draft.graph.readersOf(words.map(nodeId));
    like = readers.map(draft.graph.node).find((node) => node.kind === 'claim')?.ref_id;
  }
  const [row] = like === undefined ? [] : yield* ask({ op: 'facts', ids: [like] });
  const claim = factLike(home, to, row, since);
  // A claim that is held already stays in its own slot, with its own value.
  const [held] = yield* draft.graph.find('claim', [normalizeFactText(to)], home);
  if (!held || reportedBy(held) !== null) return claim;
  return { ...claim, slot_key: held.slot_key, fact_value: held.value_key };
}

export const assertion = (by: Principal, occasion: string | null) => ({
  ref: null,
  origin: by.id,
  voice: by.voice,
  occasion,
  stance: 'asserted' as const,
  saidAt: null,
});

const outranks = (by: Principal) => (rule: BeliefRuling) => rank(rule.by_voice) > rank(by.voice);

/** Gives the asserted node, or null if a higher voice blocks it and the draft must be discarded. */
function* sayAs(
  draft: Draft,
  by: Principal,
  claim: NewKnowledgeMemory,
  occasion: string | null,
): Program<number | null> {
  const statement = assertion(by, occasion);
  const said = yield* say(draft, { principal: by, statement, claim, role: 'for' });
  const rows = said!.links.map((link) => link.claim);
  // Do this before committing either side. Undoing a ruling may itself reject
  // the old replacement, so this check belongs only to a new assertion.
  const binding = yield* draft.graph.review(rows);
  if (binding.every((rules) => rules.some(outranks(by)))) return null;
  return (rows.filter((node) => reaches(node, claim)).at(-1) ?? rows.at(-1)!).node_id;
}

/**
 * Notes a claim that is only proposed, and gives its node. It is made from a guess and is nobody's
 * statement, so it holds no slot and displaces nothing. A claim that is held already stays as it is.
 */
function* suggest(
  draft: Draft,
  by: Principal,
  claim: NewKnowledgeMemory,
  occasion: string | null,
): Program<number> {
  const all = yield* draft.graph.find('claim', [normalizeFactText(claim.fact)], draft.scope);
  const held = all.filter((node) => reaches(node, claim)).at(-1);
  if (held) return held.node_id;
  const made = addClaim(draft, claim);
  const guess = addNode(draft, {
    ...NO_KEYS,
    kind: 'source',
    ...placeAt({ kind: 'fact', id: made.ref_id }),
    visibility_class: made.visibility_class,
    origin: by.id,
    voice: 'model',
    occasion,
    stance: 'hedged',
    said_at: draft.now,
    carried_state: null,
  });
  yield* link(draft, made, 'for', [guess.node_id], PROPOSED);
  return made.node_id;
}

// A new assertion can infer its slot. Rewriting an existing fact must keep its slot, even null.
export function wording(fact: string, factType: FactType, slot?: string | null) {
  const read = normalizeExtractedFact({ fact, factType, confidence: 'high' });
  const slot_key = slot === undefined ? read.slotKey : slot;
  return {
    fact,
    slot_key,
    fact_value: slot_key ? read.value : null,
    normalized_fact: read.normalizedFact,
    is_negated: read.isNegated,
  };
}

/** A new fact in the place of another: of the same kind, in the same slot, for the same readers. */
export function factLike(
  home: MemoryScope,
  fact: string,
  like?: KnowledgeMemory | 'infer',
  since?: number | null,
): NewKnowledgeMemory {
  const row = like === 'infer' ? undefined : like;
  const factType = row?.fact_type ?? 'reference';
  return {
    ...home,
    ...wording(fact, factType, like === 'infer' ? undefined : row?.slot_key ?? null),
    visibility_class: row?.visibility_class ?? 'private',
    fact_type: factType,
    knowledge_class: row?.knowledge_class ?? 'project_fact',
    fact_subject: row?.fact_subject ?? null,
    fact_attribute: row?.fact_attribute ?? null,
    source: 'manual',
    confidence: 'high',
    valid_from: since ?? null,
  };
}

/** What a ruling that is no proposal brings with it. Gives what says the same and is left as it is. */
function* followUp(draft: Draft, caller: Caller, ruling: BeliefRuling): Program<Copy[]> {
  if (ruling.act === 'restore') yield* undoWithIt(draft, caller.principal, ruling);
  if (ruling.act === 'close') yield* takeCopies(draft, caller, ruling, []);
  if (ruling.act !== 'reject') return [];
  const said = yield* saidIn(draft.graph, caller, ruling);
  const left = yield* takeCopies(draft, caller, ruling, said);
  withdrawWords(draft, caller, ruling, said);
  return left;
}

/**
 * Rules over all that says a rejected fact in reach. Of another fact that says it beside something
 * else, the rest goes on. One that says it alone in its own words stands. What has only changed was
 * so when it was said, so no other thing than a fact is wrong about it.
 */
function* takeCopies(
  draft: Draft,
  caller: Caller,
  ruling: BeliefRuling,
  said: BeliefNode[],
): Program<Copy[]> {
  if (ruling.ref_kind !== 'fact') return [];
  const { principal, copies } = caller;
  if (copies) {
    const facts = copies.flatMap(({ copy }) => (copy.kind === 'fact' ? copy.id : []));
    yield* divide(draft, principal, ruling, facts);
    for (const found of copies.filter(({ copy }) => copy.kind !== 'fact'))
      yield* ruleOver(draft, principal, ruling, found);
    return [];
  }
  const [{ fact }] = yield* ask({ op: 'facts', ids: [ruling.ref_id!] });
  const left: Copy[] = [];
  const facts = new Map<number, Copy>();
  const inReach: { copy: Copy; places: Sentence[] }[] = [];
  for (const found of yield* copiesOf(fact, ruling.act === 'close' ? ['fact'] : KINDS)) {
    const { copy } = found;
    const isInReach =
      matchesScopeLevel(copy, ruling.home_scope, ruling.reach) && mayRule(caller, copy);
    if (!isInReach || protectedCopy(copy, principal)) left.push(copy);
    else if (copy.kind === 'fact') facts.set(copy.id, copy);
    else if (copy.kind !== 'association') inReach.push(found);
  }
  const whole = yield* divide(draft, principal, ruling, [...facts.keys()]);
  left.push(...whole.map((id) => facts.get(id)!));
  const { graph } = draft;
  // Read at once what is asked for one by one below.
  const known = yield* graph.find(
    'ref',
    inReach.map(({ copy }) => refKey(copy)),
  );
  const idsOf = (kind: BeliefNode['kind']) =>
    known.filter((node) => node.kind === kind).map(nodeId);
  yield* graph.loadSupports(idsOf('part'));
  yield* graph.readersOf(idsOf('source'));
  const saidBy = new Map<string, BeliefNode[]>();
  for (const node of said) saidBy.set(keyOf(node), [...(saidBy.get(keyOf(node)) ?? []), node]);
  for (const { copy, places } of inReach) {
    const own = saidBy.get(refKey(copy));
    const toRule = yield* placesToRule(draft, copy, ruling.claim_key, places, own);
    yield* ruleOver(draft, principal, ruling, { copy, places: toRule });
  }
  return left;
}

function* sourcesOf(graph: Graph, claims: BeliefNode[]): Program<BeliefNode[]> {
  const ids = claims.map(nodeId);
  yield* graph.loadSupports(ids);
  const said = ids
    .flatMap((id) => graph.supportsOf(id))
    .filter(({ role, recipe }) => role === 'for' && (recipe === null || recipe === PROPOSED));
  return graph.sourcesOf(said);
}

/** Withdraws the words that taught the claim, but for a sentence of which the place that says it is gone. */
function withdrawWords(
  draft: Draft,
  { principal }: Caller,
  { reason, reach, home_scope }: BeliefRuling,
  said: BeliefNode[],
): void {
  const places = draft.graph.change.rulings.filter(({ act }) => act === 'withdraw');
  const isPlaced = (node: BeliefNode): boolean =>
    places.some(
      (it) => keyOf(it) === keyOf(node) && overlaps(node, it.start_offset, it.end_offset),
    );
  for (const stretch of stretchesOf(said.filter((node) => !isPlaced(node)))) {
    addRuling(draft, principal, { ...stretch, act: 'withdraw', reason, reach, home_scope });
  }
}

/** The words with which the claim was said, as far as the caller may rule over them. */
function* saidIn(graph: Graph, caller: Caller, ruling: BeliefRuling): Program<BeliefNode[]> {
  return (yield* sourcesOf(graph, yield* namedBy(graph, ruling))).filter(
    (node) =>
      // A taught fact has no words but the claim's own.
      node.ref_kind !== 'fact' &&
      node.standing !== 'rejected' &&
      rank(node.voice) <= rank(caller.principal.voice) &&
      mayRule(caller, node),
  );
}

/** Undoes what was ruled in the same commit as the undone ruling, and takes back what was said instead. */
function* undoWithIt(
  draft: Draft,
  by: Principal,
  { refers_to: id, reason }: BeliefRuling,
): Program<void> {
  const { graph } = draft;
  const undone = yield* rulingBy(id!);
  const claims = yield* namedBy(graph, undone);
  const instead = undone.replacement === null ? [] : [undone.replacement];
  yield* graph.loadNodes(instead);
  const sources = yield* sourcesOf(graph, [...claims, ...instead.map((it) => graph.node(it))]);
  const keys = [
    ...new Set([...sources.map(keyOf), ...(undone.claim_key ? [undone.claim_key] : [])]),
  ];
  const along = (yield* ask({ op: 'rulings', keys })).filter(
    (ruling) =>
      ruling.ruling_id !== id &&
      ['withdraw', 'reject', 'close', 'restore'].includes(ruling.act) &&
      (ruling.event_id === undone.event_id ||
        (ruling.act !== 'restore' && ruling.refers_to === id)),
  );
  for (const ruling of along) yield* undo(draft, by, ruling.ruling_id, reason);
  for (const { replacement, event_id: event } of [undone, ...along]) {
    if (replacement === null) continue;
    yield* graph.loadNodes([replacement]);
    const said = yield* graph.find('ref', [keyOf(graph.node(replacement))]);
    for (const { kind, event_id, node_id, ref_kind, ref_id } of said) {
      if (kind !== 'source' || event_id !== event) continue;
      const place = { node_id, ref_kind, ref_id, start_offset: -1, end_offset: -1 };
      addRuling(draft, by, { ...place, act: 'withdraw', reason, home_scope: draft.scope });
    }
  }
  const back = [undone, ...along].filter(({ act }) => act === 'reject' || act === 'close');
  const facts = [...back, ...claims].filter(({ ref_kind: kind }) => kind === 'fact');
  yield* divideRestored(draft, facts.map(({ ref_id: fact }) => fact!));
}

/** Commits and tells what came of it. */
function* finish(
  draft: Draft,
  caller: Caller,
  ruling: BeliefRuling,
  left: Copy[] = [],
  alike: number[] = [],
): Program<Corrected> {
  const before = yield* putBefore(ruling);
  const done = yield* commit(draft);
  const named = yield* namedBy(draft.graph, ruling);
  const facts = left.flatMap(({ kind, id }) => (kind === 'fact' ? id : []));
  const elsewhere = left.filter(({ kind }) => kind !== 'fact');
  const about = { caller, ruling, named, alike: [...alike, ...facts], elsewhere, before };
  return { report: yield* report(draft, done, about), facts: done.facts, made: done.made };
}

/** What the rulings on the same thing that are still in force had put in its place. */
function* putBefore(ruling: BeliefRuling): Program<number[]> {
  const rulings = yield* ask({ op: 'rulings', keys: [keyOf(ruling)] });
  const place = ['node_id', 'start_offset', 'end_offset'] as const;
  const isSame = (other: BeliefRuling) => place.every((key) => other[key] === ruling[key]);
  return rulings
    .filter((other) => other.act !== 'propose' && isSame(other) && inForce(other, rulings))
    .flatMap(({ replacement }) => replacement ?? []);
}

/** Opens a draft in the home of an earlier ruling, if the caller may read what that is about. */
function* openAt(
  caller: Caller,
  id: number,
): Program<{ draft: Draft; ruling: BeliefRuling; all: BeliefRuling[] }> {
  yield* catchUp(caller.scope, [], caller.now);
  const draft = yield* open(caller.scope, caller.now);
  const ruling = yield* rulingBy(id);
  const nodes = yield* draft.graph.find('ref', [keyOf(ruling)]);
  if (!mayRead(caller, ruling, nodes)) throw noRuling(id);
  draft.scope = ruling.home_scope;
  const all = yield* ask({ op: 'rulings', keys: [keyOf(ruling)] });
  return { draft, ruling, all };
}

/** The ruling that a proposal became when it was confirmed. */
function madeOf(proposal: BeliefRuling, all: BeliefRuling[]): BeliefRuling | undefined {
  const confirmed = all.find(
    ({ act, refers_to: id }) => act === 'confirm' && id === proposal.ruling_id,
  );
  return all.find(
    ({ act, event_id: event }) => act === proposal.proposes && event === confirmed?.event_id,
  );
}

/**
 * Undoes a ruling and what was ruled along with it, or declines a proposal. What was believed
 * before stands again, unless something said or ruled since then speaks against it.
 */
export function* restore(caller: Caller, id: number, reason: string): Program<Corrected> {
  const { principal } = caller;
  const { draft, ruling: named, all } = yield* openAt(caller, id);
  if (named.act === 'confirm')
    throw new ValidationError(`Belief: ruling ${id} only confirms ruling ${named.refers_to}`);
  const ruling = madeOf(named, all) ?? named;
  const undone = all.find(
    (other) =>
      other.act === 'restore' && other.refers_to === ruling.ruling_id && inForce(other, all),
  );
  if (undone) return yield* finish(draft, caller, undone);
  const propose = !mayRule(caller, ruling.home_scope, ruling.reach);
  const made = yield* undo(draft, principal, ruling.ruling_id, reason, propose);
  yield* followUp(draft, caller, made);
  return yield* finish(draft, caller, made);
}

/** Makes the ruling that was proposed, as the person or operator who confirms it. */
export function* confirm(caller: Caller, id: number, reason: string): Program<Corrected> {
  const { principal } = caller;
  const { draft, ruling: proposal, all } = yield* openAt(caller, id);
  if (proposal.act === 'propose' && !isOpen(proposal, all)) {
    throw new ConflictError(`Belief: proposal ${id} has been decided`);
  }
  if (!mayRule(caller, proposal.home_scope, proposal.reach)) {
    throw new ProposalOnlyError(`Belief: proposal ${id} goes further than this caller may rule`);
  }
  const ruling = yield* approve(draft, principal, id, reason);
  if (proposal.replacement !== null && ruling.act !== 'restore') {
    const [node] = yield* ask({ op: 'nodes', ids: [proposal.replacement] });
    const [row] = yield* ask({ op: 'facts', ids: [node.ref_id] });
    // The proposed row may have been rejected since. Then the claim has a new one.
    const claim = factLike(draft.scope, row.fact, row, row.valid_from);
    ruling.replacement = yield* sayAs(draft, principal, claim, null);
    if (ruling.replacement === null)
      throw new ConflictError('Belief: the replacement was ruled out by a higher voice');
  }
  const left = yield* followUp(draft, caller, ruling);
  return yield* finish(draft, caller, ruling, left);
}

/** The proposals that nobody has decided, the latest first. The cursor is the id of the last one given. */
export function* proposals(
  caller: Caller,
  limit: number,
  cursor?: number,
): Program<PaginatedResult<Ruling>> {
  const { last_ruling_id: last } = yield* ask({ op: 'head' });
  const items: Ruling[] = [];
  let before = Math.min(cursor ?? Infinity, last + 1);
  for (let more = true; more && items.length <= limit; ) {
    const waiting = yield* ask({ op: 'proposals', before, limit: limit + 1 });
    const nodes = yield* ask({ op: 'find', by: 'ref', keys: [...new Set(waiting.map(keyOf))] });
    const instead = yield* replacements(waiting);
    for (const ruling of waiting) {
      const node = instead.get(ruling.replacement ?? 0);
      if (mayRead(caller, ruling, nodes))
        items.push(toRuling(ruling, node && isSeen(node, caller.scope) ? node : undefined));
    }
    more = waiting.length > limit;
    before = waiting.at(-1)?.ruling_id ?? 0;
  }
  const page = items.slice(0, limit);
  const hasMore = items.length > limit;
  return { items: page, hasMore, nextCursor: hasMore ? page.at(-1)!.id : null };
}

export function toRuling(row: BeliefRuling, replacement?: BeliefNode): Ruling {
  return {
    id: row.ruling_id,
    act: row.act,
    by: { id: row.by_principal, voice: row.by_voice },
    reason: row.reason,
    at: { event: row.event_id, time: row.ruled_at },
    ...(row.refers_to !== null && { refersTo: row.refers_to }),
    ...(row.proposes !== null && { proposes: row.proposes }),
    ref: refOf(row),
    ...(replacement && { replacement: refOf(replacement) }),
  };
}
