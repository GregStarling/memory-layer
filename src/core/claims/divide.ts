/**
 * What becomes of a fact that says several things when one of them is rejected: each of the others
 * goes on as a fact of its own, on its own words, and stands as far as the whole did.
 */
import type { BeliefNode, BeliefRuling, Principal } from '../../contracts/belief.js';
import { normalizeScope } from '../../contracts/identity.js';
import type { KnowledgeMemory, NewKnowledgeMemory } from '../../contracts/types.js';
import {
  admitAsWritten,
  extractTemporalWindow,
  normalizeExtractedFact,
} from '../extractor.js';
import type { NormalizedExtractedFact } from '../extractor.js';
import { claimKeys, denies, holdingFor } from '../rulings.js';
import {
  asSentence,
  claimsOf,
  isApart,
  isFirm,
  isFramed,
  LOOKS_BACK,
  readStatement,
  splitStatements,
} from './statements.js';
import type { StatementReading } from './statements.js';
import { addSource, attach, claimKey, placeFor } from '../belief/admit.js';
import {
  aboutNode,
  addRuling,
  commit,
  NEW,
  NO_KEYS,
  NO_SOURCE,
  open,
  refKey,
} from '../belief/commit.js';
import type { Draft } from '../belief/commit.js';
import { claimsMadeIn, sayingsOf } from './copies.js';
import type { Clause } from './copies.js';
import { isOpen, slotFor } from '../belief/extract.js';
import { ask } from '../belief/program.js';
import type { Program } from '../belief/program.js';
import { keyOf } from '../belief/report.js';
import { ends, rank } from '../belief/stand.js';

interface Claim {
  text: string;
  read: NormalizedExtractedFact;
}
/** What a prompt or an export puts before a sentence: "[2025-06-15] ", "Active objectives: ", "user: ". */
const LABELS =
  /^(?:\[[^\]]*\] |\([^)]*\) |- |(?!\S+ (?:says|said|reports|wrote): )[\p{L}<][^:.,;]*: )+/u;
const REPORTED = /^\S+ (?:says|said|reports|wrote): /;

/** What joins two clauses, or two sentences, and nothing more. */
const JOINT = /^(?:\s*[,;.!?…]+\s+(?:(?:and|but)\s+)?|\s+(?:and|but)\s+|\s+(?=so\s))/i;
const JOINT_AFTER = /(?:[,;]\s+(?:(?:and|but|so)\s+)?|\s(?:and|but|so)\s+)$/i;

/**
 * What a text says beside a denied claim. Of what cannot be read without the claim nothing is
 * left. Null if the claim is not in it, or if nobody can tell the two apart.
 */
function besides(
  text: string,
  isDenied: (clause: Clause) => boolean,
): StatementReading[] | null {
  if (isFramed(text)) return null;
  const left: string[] = [];
  let isAfter = false;
  for (const { text: said, stance } of splitStatements(text)) {
    const denied = claimsMadeIn(said).filter(isDenied);
    const places = denied.filter(
      ({ start, end, text: { length } }) =>
        !denied.some(
          (it) => start <= it.start && it.end <= end && it.text.length < length,
        ),
    );
    if (places.length === 0) {
      if (isAfter && LOOKS_BACK.test(said)) return null;
      left.push(said);
      continue;
    }
    isAfter = true;
    if (!isFirm(stance) && stance !== 'attributed') return null;
    let from = 0;
    for (const { start, end } of [...places, { start: said.length, end: said.length }]) {
      const between = said.slice(from, start);
      const words = from > 0 ? between : between.replace(LABELS, '');
      const [joint = ''] = from > 0 ? (JOINT.exec(words) ?? []) : [];
      const part = words
        .slice(joint.length)
        .replace(start < said.length ? JOINT_AFTER : /$/, '');
      from = end;
      if (!/[\p{L}\p{N}]/u.test(part)) continue;
      // It is joined to the claim by something else, or shares more with it than the joint.
      const isJoined = part.length < words.length && !/["“”()[\]]/.test(part);
      if (!isJoined || !isFirm(stance) || (joint && isFramed(said))) return null;
      const isKept = !joint || isApart(part, /[,;.!?…]/.test(joint));
      if (isKept === undefined || (!isKept && claimsMadeIn(part).length > 1)) return null;
      if (isKept) left.push(part);
    }
  }
  return isAfter ? left.flatMap((part) => claimsOf(readStatement(part))) : null;
}

/** The claims of a fact that a ruling leaves, or null if it leaves the fact as it is. */
function leftOf(
  { fact, confidence }: KnowledgeMemory,
  ruling: BeliefRuling,
): Claim[] | null {
  const words = fact.replace(LABELS, '');
  const [who = ''] = REPORTED.exec(words) ?? [];
  const text = who ? words.slice(who.length) : fact;
  const says = sayingsOf(ruling.claim_key!);
  // Of a text that has all the words of the claim and others besides, only a part is known to say it.
  const isDenied = ({ text: clause, claim }: Clause) =>
    denies(ruling, claim) || (clause.length < words.length - 1 && says(clause).length > 0);
  const left = besides(text, isDenied);
  return (
    left &&
    left.map(({ text: said, factType }) => ({
      text: said,
      read: normalizeExtractedFact({
        fact: who + asSentence(said),
        factType,
        confidence,
      }),
    }))
  );
}

/** The row of the whole with the words of the one claim. A date in the text is that of its own claim. */
function rowOf(
  whole: KnowledgeMemory,
  { read }: Claim,
  slot: string | null,
): NewKnowledgeMemory {
  const dates = extractTemporalWindow(whole.fact);
  const { tags, ...said } = admitAsWritten(read);
  const { valid_from: from, valid_until: until } = whole;
  return {
    ...whole,
    ...said,
    fact: read.fact,
    slot_key: slot,
    tags: [...tags, ...whole.tags.filter((tag) => !tag.startsWith('stance:'))],
    valid_from: from === dates.valid_from ? read.valid_from : from,
    valid_until: until === dates.valid_until ? read.valid_until : until,
  };
}

/** What is left of a fact: a claim, its row and the nodes that hold it. */
type Left = Claim & { row: NewKnowledgeMemory; nodes: BeliefNode[] };
interface Division {
  whole: KnowledgeMemory;
  node: BeliefNode;
  left: Left[];
}
const heldBy = ({ nodes }: Left): BeliefNode => nodes.at(-1)!;

/** The texts of the turns and summaries that the facts were heard in. */
function* textsBehind({ graph }: Draft, facts: number[]): Program<Map<string, string>> {
  const inputs = facts
    .flatMap((id) => graph.supportsOf(id))
    .flatMap((support) => support.inputs);
  const heard = [...new Set(inputs)].map((id) => graph.node(id));
  const texts = new Map<string, string>();
  for (const kind of ['turn', 'summary'] as const) {
    const ids = [
      ...new Set(heard.flatMap((it) => (it.ref_kind === kind ? it.ref_id : []))),
    ];
    const copies = ids.length > 0 ? yield* ask({ op: 'copies', kind, ids }) : [];
    for (const copy of copies) texts.set(refKey(copy), copy.text);
  }
  return texts;
}

/**
 * Rests what is left on what the whole rested on: of a sentence on the stretch with the claim, of
 * another divided fact on what is left of that. The words are noted at the new fact as well. When
 * the ruling is undone these are taken back, and what others said of the claim stays.
 */
function* restOn(
  draft: Draft,
  { whole, node }: Division,
  part: Left,
  divisions: Map<number, Division>,
  texts: Map<string, string>,
): Program<void> {
  const { graph } = draft;
  const { text: words, row, nodes } = part;
  const isSame = (other: Left) => claimKey(other.row) === claimKey(row);
  for (const { role, recipe, inputs } of graph.supportsOf(node.node_id)) {
    if (role === 'noted') yield* attach(draft, nodes, row, role, inputs, recipe);
    if (role !== 'for') continue;
    const from = inputs.map((id) => graph.node(id));
    // A derived fact needs a marker for undo, with no person speaking for it.
    const voice = graph.standing(node.node_id).voice ?? 'model';
    const marker = { ...node, ...NO_SOURCE, voice, said_at: draft.now };
    const said = from.find(({ kind }) => kind === 'source') ?? marker;
    const own = {
      ...said,
      ...NEW,
      ...NO_KEYS,
      kind: 'source',
      ref_kind: 'fact',
    } as const;
    const { visibility_class } = node;
    const place = { ref_id: heldBy(part).ref_id, start_offset: -1, end_offset: -1 };
    const noted = { ...own, ...place, visibility_class };
    const basis = [yield* addSource(draft, noted, { saidAt: null })];
    for (const input of from) {
      const other = divisions.get(input.node_id)?.left.find(isSame);
      const text = input.kind === 'source' ? texts.get(keyOf(input)) : undefined;
      if (other) basis.push(heldBy(other));
      else if (text !== undefined) {
        const { start_offset: since, end_offset: to, said_at: saidAt } = input;
        const at = text
          .slice(0, to < 0 ? undefined : to)
          .indexOf(words, Math.max(since, 0));
        const stretch = {
          ...input,
          ...NEW,
          start_offset: at,
          end_offset: at + words.length,
        };
        // In other words it was said somewhere there. Who said it is known by the words above.
        if (at >= 0) basis.push(yield* addSource(draft, stretch, { saidAt }));
      } else if (keyOf(input) !== refKey({ kind: 'fact', id: whole.id }))
        basis.push(input);
    }
    const ids = basis.map(({ node_id: id }) => id);
    yield* attach(draft, nodes, row, role, ids, recipe);
  }
}

/** Puts in the place of each fact what the ruling leaves of it. Gives the facts that it leaves whole. */
export function* divide(
  draft: Draft,
  by: Principal,
  ruling: BeliefRuling,
  facts: number[],
  isUp = isOpen,
): Program<number[]> {
  const { claim_key: key, act, reason, ruling_id: id } = ruling;
  if (facts.length === 0 || key === null) return facts;
  const { graph, scope } = draft;
  const refs = facts.map((fact) => `fact:${fact}`);
  const found = (yield* graph.find('ref', refs)).filter(
    (node) => node.kind === 'claim' && isUp(node) && node.claim_key !== key,
  );
  yield* graph.prepare(found.map((node) => node.node_id));
  const held = new Map(found.map((node) => [node.ref_id, node]));
  const divisions = new Map<number, Division>();
  for (const whole of yield* ask({ op: 'facts', ids: [...held.keys()] })) {
    const node = held.get(whole.id)!;
    const others = leftOf(whole, ruling);
    if (!others || graph.weight(node.node_id) > rank(by.voice)) continue;
    draft.scope = normalizeScope(whole);
    const heard = graph.supportsOf(node.node_id).flatMap(({ inputs }) => inputs);
    const speakers = new Set(heard.map((input) => graph.node(input).origin));
    const left: Left[] = [];
    for (const claim of others) {
      const row = rowOf(whole, claim, yield* slotFor(draft, claim.read, speakers));
      left.push({ ...claim, row, nodes: [] });
    }
    divisions.set(node.node_id, { whole, node, left });
  }
  // Only now, for a store has no answer about what is made here.
  for (const { whole, left } of divisions.values()) {
    draft.scope = normalizeScope(whole);
    for (const part of left) part.nodes = (yield* placeFor(draft, part.row, 'for'))!.rows;
  }
  const texts = yield* textsBehind(draft, [...divisions.keys()]);
  for (const division of divisions.values()) {
    const { node, whole, left } = division;
    draft.scope = normalizeScope(whole);
    for (const part of left) yield* restOn(draft, division, part, divisions, texts);
    // By the key of the claim it is found again when the ruling on that is undone.
    const about = { ...aboutNode(node, whole), ...NO_KEYS, claim_key: key };
    const refers_to = id > 0 ? id : null;
    for (const part of left.length > 0 ? left : [null]) {
      const replacement = part && heldBy(part).node_id;
      addRuling(draft, by, { ...about, act, reason, refers_to, replacement });
    }
  }
  draft.scope = scope;
  return facts.filter((fact) => !divisions.has(held.get(fact)?.node_id ?? 0));
}

/** Claims that may be subject to a correction independently of the whole. */
export function partsOf(text: string): NormalizedExtractedFact[] {
  const parts = claimsMadeIn(text);
  return parts.length > 1 ? parts.map(({ claim }) => claim) : [];
}

/** Divides a fact by a ruling that was made before, unless whoever said it may end that. */
function* divideByEarlier(
  draft: Draft,
  whole: KnowledgeMemory,
  parts: NormalizedExtractedFact[],
  isUp = isOpen,
): Program<boolean> {
  const { graph } = draft;
  if (parts.length < 2) return false;
  const keys = [...new Set(parts.flatMap(claimKeys))];
  const known = [...(yield* ask({ op: 'rulings', keys })), ...graph.change.rulings];
  const ruling = holdingFor(whole, known).find((it) =>
    parts.some((part) => denies(it, part)),
  );
  if (!ruling) return false;
  const nodes = yield* graph.find('ref', [`fact:${whole.id}`]);
  const ids = nodes.filter(({ kind }) => kind === 'claim').map((node) => node.node_id);
  yield* graph.prepare(ids);
  if (ids.some((id) => graph.verdict(id).words.some((word) => ends(word, ruling))))
    return false;
  const by = { id: ruling.by_principal, voice: ruling.by_voice };
  return (yield* divide(draft, by, ruling, [whole.id], isUp)).length === 0;
}

/**
 * Divides a fact that has just come in with a claim that was ruled out before. Gives the fact as it
 * is then, and what is new.
 */
export function* divideAgain(
  whole: KnowledgeMemory,
  parts = partsOf(whole.fact),
): Program<{ row: KnowledgeMemory; left: KnowledgeMemory[] } | null> {
  if (!parts.length) return null;
  const draft = yield* open(whole);
  if (!(yield* divideByEarlier(draft, whole, parts))) return null;
  const { facts, made } = yield* commit(draft);
  return { row: facts.find(({ id }) => id === whole.id)!, left: made };
}

/** Divides the facts that a restore gives back by what is still ruled out of them. */
export function* divideRestored(draft: Draft, facts: number[]): Program<void> {
  const { graph } = draft;
  const isUp = (node: BeliefNode) => graph.verdict(node.node_id).binding.length === 0;
  for (const whole of yield* ask({ op: 'facts', ids: [...new Set(facts)] }))
    yield* divideByEarlier(draft, whole, partsOf(whole.fact), isUp);
}
