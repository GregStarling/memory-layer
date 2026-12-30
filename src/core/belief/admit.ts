import type {
  BeliefNode,
  BeliefRuling,
  BeliefSupport,
  Principal,
  Ref,
  SourceInput,
} from '../../contracts/belief.js';
import { ValidationError } from '../../contracts/errors.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { Statement } from '../../contracts/statement.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../../contracts/types.js';
import type { MemoryVisibilityClass } from '../../contracts/visibility-class.js';
import { normalizeFactText, normalizeFactValue } from '../extractor.js';
import { reportedIn } from '../claims/statements.js';
import {
  addNode,
  commit,
  link,
  NEW,
  NO_KEYS,
  NO_SOURCE,
  nodesAt,
  notFound,
  open,
  placeAt,
  reaches,
} from './commit.js';
import type { Committed, Draft, Link, NodeFields } from './commit.js';
import { believed, nodeId, type Graph } from './graph.js';
import type { Program } from './program.js';
import { ends, PERSON, rank, reportsOf, speech, withdrawal, type Speech } from './stand.js';

/** The words as a source would hold them. Nobody is heard in a higher voice than the caller's. */
function sourceFields(
  draft: Draft,
  { statement: said, principal, role }: Pick<Admission, 'statement' | 'principal' | 'role'>,
  visibility: MemoryVisibilityClass,
) {
  const ref: Ref | null =
    'turnId' in said
      ? { kind: 'turn', id: said.turnId, start: said.claimStart, end: said.claimEnd }
      : said.ref;
  const origin = 'turnId' in said ? said.speaker : said.origin;
  const voice = rank(said.voice) < rank(principal.voice) ? said.voice : principal.voice;
  // What a tool or model reports of others is not their own statement, so it cannot add up to trust.
  const reported = voice !== said.voice && rank(voice) < PERSON && said.stance === 'asserted';
  return {
    ...NO_KEYS,
    kind: 'source',
    ...placeAt(ref ?? { kind: 'fact', id: 0 }),
    visibility_class: visibility,
    origin: role === 'echo' ? null : origin,
    voice,
    occasion: said.occasion,
    stance: reported ? 'attributed' : said.stance,
    // Words dated ahead of the clock would outlast every ruling until then.
    said_at: Math.min(said.saidAt ?? draft.now, draft.now),
    carried_state: 'turnId' in said ? null : (said.carriedState ?? null),
  } satisfies NodeFields;
}

/** The source for these words, if they were heard before. `taught` lists the rows of a taught fact. */
export function* addSource(
  draft: Draft,
  fields: NodeFields,
  { saidAt }: Pick<Statement | SourceInput, 'saidAt'>,
  taught: BeliefNode[] = [],
): Program<BeliefNode> {
  const same = ['kind', 'start_offset', 'end_offset', 'origin', 'voice', 'stance'] as const;
  const places = [fields, ...taught].map((node) => `${node.ref_kind}:${node.ref_id}`);
  const known = yield* draft.graph.find('ref', places);
  // A turn or document is the same words whenever it is read. A fact is taught anew each time.
  const again = (node: BeliefNode) =>
    node.said_at === fields.said_at && (saidAt !== null || node.event_id === draft.event);
  const twin = known.find(
    (node) =>
      same.every((key) => node[key] === fields[key]) && (fields.ref_kind !== 'fact' || again(node)),
  );
  return twin ?? addNode(draft, fields);
}

type Row = NewKnowledgeMemory | KnowledgeMemory;

export const claimKey = (row: Row): string => row.normalized_fact ?? normalizeFactText(row.fact);

/** A denial has a place of its own: it says what does not hold the slot, not what does. */
export const deniedIn = (slot: string, value: string | null | undefined): string =>
  `${slot}:not ${value}`;

const slotIn = ({
  slot_key: slot,
  is_negated: isNegated,
  fact_value: value,
}: Row): string | null => (slot && isNegated ? deniedIn(slot, value) : (slot ?? null));

/** The claim that a text only passes on, as a key. */
export function reportedKey(text: string): string | null {
  const claim = reportedIn(text);
  return claim && normalizeFactText(claim);
}

export function claimFields(row: Row, id: number, said?: Statement): NodeFields {
  const slot = said?.slotKey ?? slotIn(row);
  const claim = slot === null ? reportedKey(row.fact) : null;
  return {
    ...NO_SOURCE,
    kind: 'claim',
    ...placeAt({ kind: 'fact', id }),
    visibility_class: row.visibility_class ?? 'private',
    claim_key: claimKey(row),
    slot_key: claim ? reportsOf(claim) : slot,
    value_key:
      claim ?? said?.valueKey ?? (row.fact_value ? normalizeFactValue(row.fact_value) : null),
  };
}

export function addClaim(draft: Draft, row: NewKnowledgeMemory, said?: Statement): BeliefNode {
  const id = draft.nextId--;
  draft.facts.set(id, row);
  return addNode(draft, claimFields(row, id, said));
}

/** The rows of this scope that say the same. Older versions, visibility and rulings leave several. */
interface Held {
  all: BeliefNode[];
  /** Those that new support goes to: all that are current or disputed, else the latest. */
  takes: BeliefNode[];
  /** What keeps every one of them out. */
  binding: BeliefRuling[];
}

export function* heldFor({ graph, scope }: Draft, row: Row): Program<Held> {
  const all = yield* graph.find('claim', [claimKey(row)], scope);
  const binding = yield* graph.review(all);
  const free = all.filter((_, i) => binding[i].length === 0);
  const live = free.filter(({ standing }) => believed(standing) || standing === 'disputed');
  const takes = [live, free.slice(-1), all.slice(-1)].find((nodes) => nodes.length > 0) ?? [];
  return { all, takes, binding: free.length > 0 ? [] : binding.flat() };
}

/** Links rows to what holds or denies them. */
export function* attach(
  draft: Draft,
  claims: BeliefNode[],
  given: NewKnowledgeMemory,
  role: BeliefSupport['role'],
  inputs: number[],
  recipe: string | null = null,
): Program<Link[]> {
  const links: Link[] = [];
  for (const claim of claims)
    links.push({ claim, support: yield* link(draft, claim, role, inputs, recipe) });
  if (role === 'for') draft.told.push({ links, given });
  return links;
}

/** Of several rows for one claim the one to answer with: believed, not put away, read by all it is for. */
export function answer(
  graph: Graph,
  { refId, facts }: Committed,
  links: Link[],
  given: NewKnowledgeMemory,
): Link & { row: KnowledgeMemory | null } {
  const found = links.map((link) => {
    const row = facts.find(({ id }) => id === refId(link.claim)) ?? null;
    const wanted = [
      believed(graph.standing(link.claim.node_id).standing),
      row?.retired_at === null,
      reaches(link.claim, given),
    ];
    return { ...link, row, order: wanted.reduce((order, met) => order * 2 + Number(met), 0) };
  });
  return found.reduce((best, next) => (next.order >= best.order ? next : best));
}

/**
 * Gives a new row what has been said of the claim. A ruling strikes what is older than itself.
 * One that is archived takes only the denials, since statements would bring it back.
 */
export function* carryOver(
  draft: Draft,
  from: BeliefNode[],
  to: BeliefNode,
  archived = false,
): Program<void> {
  const { graph } = draft;
  yield* graph.loadSupports(from.map(nodeId));
  for (const { role, recipe, inputs } of from.flatMap((node) => graph.supportsOf(node.node_id))) {
    const word = speech(inputs.map(graph.node));
    if (recipe !== null || !word || word.carried || (archived && role !== 'against')) continue;
    yield* link(draft, to, role, inputs);
  }
}

/** Where something new about a claim goes. */
interface Place {
  rows: BeliefNode[];
  /** Made for it, because no row was held that may take it and that its readers see. */
  made?: BeliefNode;
  /** The ruling that ends with it. */
  ended?: BeliefRuling;
}

/** Every row denies what is denied. Null for an echo of a claim that nobody holds. */
export function* placeFor(
  draft: Draft,
  row: NewKnowledgeMemory,
  role: Admission['role'],
  word: Speech | null = null,
  said?: Statement,
): Program<Place | null> {
  const { all, takes, binding } = yield* heldFor(draft, row);
  if (role === 'echo') return all.length > 0 ? { rows: takes } : null;
  if (role === 'against' && all.length > 0) return { rows: all };
  const restated = binding.length > 0 && binding.every((ruling) => word && ends(word, ruling));
  if (!restated && (binding.length > 0 || takes.some((node) => reaches(node, row))))
    return { rows: takes };
  const made = addClaim(draft, row, said);
  yield* carryOver(draft, all, made);
  return restated
    ? { rows: [made], made, ended: binding.at(-1) }
    : { rows: [...takes, made], made };
}

export interface Admission {
  scope: MemoryScope;
  /** Who is calling. Nothing is heard in a higher voice than this one. */
  principal: Principal;
  statement: Statement | SourceInput;
  claim: NewKnowledgeMemory;
  role: 'for' | 'against' | 'echo';
  now?: number;
}

export interface Admitted {
  /** Null only for an echo of a claim that nobody holds. */
  row: KnowledgeMemory | null;
  /** `withheld`: recorded, but a ruling, or its being an echo, keeps it from counting. */
  outcome: 'created' | 'supported' | 'opposed' | 'withheld';
  /** Facts that gave another value for the same slot and were believed until now. */
  conflicts: number[];
  /** The ruling that withholds the claim, or that this statement ended. */
  ruling?: number;
}

/** What one statement added to a draft. */
type Said = Omit<Place, 'rows'> & { links: Link[] };

/** Adds one statement about one claim. Null for an echo of a claim that nobody holds. */
export function* say(draft: Draft, input: Omit<Admission, 'scope' | 'now'>): Program<Said | null> {
  const { statement, claim: row, role } = input;
  const fields = sourceFields(draft, input, row.visibility_class ?? 'private');
  const word = speech([{ ...draft.scope, ...NEW, ...fields, node_id: 0, event_id: draft.event }]);
  const said = 'turnId' in statement ? statement : undefined;
  const place = yield* placeFor(draft, row, role, word, said);
  if (!place) return null;
  const { rows, made, ended } = place;
  if (fields.ref_id === 0) {
    // Whoever may not read the fact that keeps the words may not read them there either.
    const kept = rows.filter((node) => reaches(node, row)).at(-1) ?? rows.at(-1)!;
    fields.ref_id = kept.ref_id;
    if (!reaches(kept, row)) fields.visibility_class = kept.visibility_class;
  }
  const source = yield* addSource(draft, fields, statement, rows);
  return { links: yield* attach(draft, rows, row, role, [source.node_id]), made, ended };
}

/** Records one statement about one claim, and what follows from it. */
export function* admit(input: Admission): Program<Admitted> {
  const draft = yield* open(input.scope, input.now);
  const said = yield* say(draft, input);
  if (!said) return { row: null, outcome: 'withheld', conflicts: [] };
  const { graph } = draft;
  const slotted = said.links.find(({ claim }) => claim.slot_key !== null)?.claim;
  const rivals = slotted ? yield* graph.find('slot', [slotted.slot_key!], draft.scope) : [];
  const conflicts = rivals.filter(
    (node) => node.node_id > 0 && believed(node.standing) && node.value_key !== slotted!.value_key,
  );
  const told = said.links.map(({ claim }) => claim.ref_id);
  const done = yield* commit(draft, told);
  const { row, claim, support } = answer(graph, done, said.links, input.claim);

  yield* graph.prepare([claim.node_id]);
  const { binding, counted: counting } = graph.verdict(claim.node_id);
  const source = graph.node(support.inputs[0]);
  const ruling = binding[0] ?? withdrawal(source, graph.rulingsOn(source)) ?? said.ended;
  const counts = binding.length === 0 && counting.includes(support);
  const counted = claim === said.made ? 'created' : 'supported';
  return {
    row,
    outcome: input.role === 'against' ? 'opposed' : counts ? counted : 'withheld',
    conflicts: conflicts.map((node) => node.ref_id),
    ...(ruling && { ruling: ruling.ruling_id }),
  };
}

/** What a claim or a line of text was made from: words, or things memory already holds. */
export type Basis = Statement | SourceInput | Ref;

export interface Derivation {
  scope: MemoryScope;
  principal: Principal;
  /** A conclusion, or a stretch of a summary, playbook or other derived text. */
  out:
    | { claim: NewKnowledgeMemory }
    | { part: Ref; words?: string | null; visibility_class?: MemoryVisibilityClass };
  /** All of it is needed. Name every input of the step if it is not known which ones were used. */
  from: Basis[];
  recipe: string;
  now?: number;
}

/**
 * Records that something was made from something else. It stands while all of that stands. The
 * caller answers for it that the principal may read every input.
 */
export function* derive(input: Derivation): Program<{ row: KnowledgeMemory | null; node: number }> {
  const { scope, principal, out, from, recipe, now } = input;
  if (from.length === 0) throw new ValidationError('Belief: a conclusion needs at least one input');
  const draft = yield* open(scope, now);
  const { graph } = draft;
  const rows =
    'claim' in out
      ? (yield* placeFor(draft, out.claim, 'for'))!.rows
      : [yield* lineAt(draft, out.part, out.words ?? null, out.visibility_class)];
  const taught = 'claim' in out ? rows : [];
  const inputs = yield* basesOf(draft, from, principal, rows[0].visibility_class, taught);
  if ('part' in out) {
    yield* link(draft, rows[0], 'for', inputs, recipe);
    const { ids } = yield* commit(draft);
    return { row: null, node: ids.get(rows[0].node_id) ?? rows[0].node_id };
  }
  const links = yield* attach(draft, rows, out.claim, 'for', inputs, recipe);
  const done = yield* commit(
    draft,
    rows.map((node) => node.ref_id),
  );
  const { row, claim } = answer(graph, done, links, out.claim);
  return { row, node: done.ids.get(claim.node_id) ?? claim.node_id };
}

/** The nodes of what something was made from. Words that are stored nowhere else are kept with the fact. */
export function* basesOf(
  draft: Draft,
  from: Basis[],
  principal: Principal,
  visibility: MemoryVisibilityClass,
  taught: BeliefNode[] = [],
): Program<number[]> {
  const inputs: number[] = [];
  for (const basis of from) {
    if ('kind' in basis) {
      const node = (yield* nodesAt(draft.graph, basis)).find(
        ({ kind }) => kind !== 'source' || basis.kind === 'turn',
      );
      if (!node) throw notFound(basis);
      inputs.push(node.node_id);
    } else {
      const said = { statement: basis, principal, role: 'for' } as const;
      const fields = sourceFields(draft, said, visibility);
      fields.ref_id ||= taught[0]?.ref_id ?? 0;
      if (fields.ref_id === 0)
        throw new ValidationError('Belief: an input must name where its words are stored');
      inputs.push((yield* addSource(draft, fields, basis, taught)).node_id);
    }
  }
  return inputs;
}

/**
 * The node of a line. With its words as `value_key` it is only that line, whatever text comes to
 * stand in the same place when the playbook is revised.
 */
export function* lineAt(
  draft: Draft,
  part: Ref,
  words: string | null,
  visibility: MemoryVisibilityClass = 'private',
  home: MemoryScope = draft.scope,
): Program<BeliefNode> {
  const known = (yield* nodesAt(draft.graph, part)).find(
    (node) => node.kind === 'part' && node.value_key === words,
  );
  const fields = {
    ...NO_KEYS,
    ...NO_SOURCE,
    kind: 'part',
    ...placeAt(part),
    value_key: words,
    visibility_class: visibility,
  } as const;
  return known ?? addNode(draft, fields, home);
}
