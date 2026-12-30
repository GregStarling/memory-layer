/**
 * How a fact that somebody read in the turns becomes a claim: where it was said or denied, by
 * whom and how firmly, and what that means for the claims that are held already.
 */
import { isKept } from '../../adapters/shared/input.js';
import type { SourceInput } from '../../contracts/belief.js';
import { MEMORY_FENCE_CLOSE, MEMORY_FENCE_OPEN, OPERATOR } from '../../contracts/belief.js';
import type { BeliefNode } from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { ConflictStrategy } from '../../contracts/policy.js';
import type { Stance, Voice } from '../../contracts/statement.js';
import type {
  EvidenceSourceType,
  KnowledgeEvidence,
  KnowledgeMemory,
  KnowledgeRelation,
  NewKnowledgeMemory,
  Turn,
} from '../../contracts/types.js';
import {
  classifyFactRelation,
  compareWithClaim,
  normalizeExtractedFact,
  normalizeFactText,
  normalizeFactValue,
  normalizeKnowledgeMemory,
  slotOf,
} from '../extractor.js';
import type { NormalizedExtractedFact } from '../extractor.js';
import { isFirm, isTestimony } from '../claims/statements.js';
import type { StatementReading, TurnStatements, VoiceOf } from '../claims/statements.js';
import { cutText } from '../tokens.js';
import { sayingsOf } from '../claims/copies.js';
import { answer, claimKey, deniedIn, reportedKey, say, type Admission } from './admit.js';
import { commit, link, open, type Draft, type Link } from './commit.js';
import { believed, Graph, nodeId } from './graph.js';
import { ask, type Program } from './program.js';
import { CALLER, MODEL, PERSON, rank, reportedBy, speech } from './stand.js';

// ---------------------------------------------------------------------------
// Where a fact was said

/** A stretch of a turn that says a fact or denies it. */
export interface Finding {
  turn: Turn;
  voice: Voice;
  role: Admission['role'];
  /** `asserted` only if the words say the fact itself, plainly. */
  stance: Stance;
  text: string;
  start: number;
  end: number;
  /** How much of the fact is in the words, from 0 to 1. */
  score: number;
}

const COMMON = new Set(
  (
    'the and for with that this are was were has have had its our you your ' +
    'they them their from into also now not does did will would'
  ).split(' '),
);

export const tellingWords = (text: string): string[] =>
  normalizeFactText(text)
    .split(/[^a-z0-9]+/g)
    .filter((word) => word.length >= 2 && !COMMON.has(word));

/** `use` and `uses`, `postgres` and `postgresql`. */
function sameWord(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const isLonger = short.length >= 3 && long.startsWith(short) && long.length - short.length <= 3;
  return short === long || isLonger;
}

/** How many of the words are in the text, from 0 to 1. */
export function shareOf(words: string[], text: string): number {
  const found = tellingWords(text);
  const isThere = (word: string) => found.some((other) => sameWord(word, other));
  return words.length === 0 ? 1 : words.filter(isThere).length / words.length;
}

interface Sought {
  fact: NormalizedExtractedFact;
  words: string[];
  value: string[];
  /** The fact is in the words of a host's extractor, which may sum up or guess. */
  isReworded: boolean;
}

type Match = Pick<Finding, 'text' | 'start' | 'end' | 'stance' | 'score'> & { isDenial?: boolean };

const SAME_SUBJECT = 0.4;
const SAME_WORDS = 0.6;

/** Whether the words of the fact are in the text. Of a quoting extractor, all of them. */
const hasWords = ({ words, value, isReworded }: Sought, text: string): boolean =>
  shareOf(words, text) >= (isReworded ? SAME_WORDS : 1) && shareOf(value, text) === 1;

/** Whether a sentence gives another value for what the fact is about. */
function isRival({ fact }: Sought, { claim }: StatementReading): boolean {
  if (claim?.subject !== fact.subject || claim?.attribute !== fact.attribute) return false;
  const [one, other] = [claim?.value, fact.value].map((value) => normalizeFactValue(value ?? ''));
  return !one.includes(other) && !other.includes(one);
}

/** Where in a sentence the fact is said. What else the sentence says is not taken back with it. */
function placeOf({ fact, isReworded }: Sought, { text, start, end }: StatementReading) {
  // A host extractor can paraphrase the full statement. When its only
  // source text is the fact itself, keep the original sentence as evidence.
  if (isReworded && fact.sourceText === fact.fact) return { text, start, end };
  const [said, ...others] = sayingsOf(fact.fact)(text);
  const isPart = said && normalizeFactText(said.text) !== normalizeFactText(text);
  if (!isPart || others.length > 0) return { text, start, end };
  return { text: said.text, start: start + said.start, end: start + said.end };
}

const isPlain = ({ stance, whole }: StatementReading): boolean => isFirm(stance) && whole;

/** Enough to keep a fact, never enough to trust it or to change another. */
const loosely = ({ text, start, end, stance }: Omit<Match, 'score'>): Match => ({
  ...{ text, start, end },
  stance: isFirm(stance) ? 'attributed' : stance,
  score: SAME_SUBJECT,
});

/**
 * The sentence of a turn that says the fact or denies it. A question or a doubt supports nothing
 * but itself: the same words asserted are another claim. A reworded fact may rest on a doubt,
 * loosely, and so may any fact on a sentence that was not read whole.
 */
function matchTurn(sought: Sought, { turn, statements }: TurnStatements<Turn>): Match | null {
  const { fact, words, value, isReworded } = sought;
  const source = normalizeFactText(fact.sourceText ?? fact.fact);
  let best: Match | null = null;
  for (const statement of statements) {
    if (statement.stance === 'withdrawn') continue;
    // An agent that says it will do something repeats what it was told.
    const repeats = turn.role === 'assistant' && statement.stance === 'planned';
    const isLoose = isFirm(fact.stance) && !isPlain(statement) && !repeats;
    if (isLoose && !isFirm(statement.stance) && (!isReworded || statement.stance === 'asked')) {
      continue;
    }
    const said = normalizeFactText(statement.text);
    const isQuoted = source.length > 0 && said.includes(source);
    const claimed = isFirm(statement.stance) ? compareWithClaim(fact, statement.claim) : null;
    if (!isQuoted && !claimed && isRival(sought, statement)) continue;
    const share = shareOf(words, statement.text);
    const isAlike = statement.negative === fact.isNegated;
    if (!isQuoted && !claimed && !hasWords(sought, statement.text)) {
      const isParaphrase =
        isReworded && turn.role !== 'assistant' && share >= SAME_SUBJECT && isAlike;
      if (isParaphrase && shareOf(value, statement.text) > 0) best ??= loosely(statement);
      continue;
    }
    if (isLoose) {
      if (isAlike) best ??= loosely({ ...statement, ...placeOf(sought, statement) });
      continue;
    }
    const isDenial = claimed
      ? claimed === 'opposite'
      : isFirm(fact.stance) && said !== source && !isAlike;
    const isExplicit = !isDenial && (isQuoted || claimed === 'same');
    const score = isExplicit ? 1 : Math.min(0.95, 0.45 + share * 0.4);
    if (best && score <= best.score) continue;
    const isMeant = isFirm(statement.stance) && isFirm(fact.stance);
    const unsure = isFirm(statement.stance) ? 'attributed' : statement.stance;
    const stance = isMeant && (isExplicit || isDenial) ? 'asserted' : unsure;
    best = { ...placeOf(sought, statement), stance, score, isDenial };
  }
  return best ?? matchSeveral(sought, { turn, statements }, source);
}

/** A fact may sum up several sentences, or quote across the end of one. */
function matchSeveral(
  sought: Sought,
  { turn, statements }: TurnStatements<Turn>,
  source: string,
): Match | null {
  const { fact, words, isReworded } = sought;
  const told = statements.filter(({ stance }) => stance !== 'asked' && stance !== 'withdrawn');
  const isSure = statements.every(isPlain);
  if (told.length === 0 || (!isSure && !isReworded)) return null;
  const isQuoted = source.length > 0 && normalizeFactText(turn.content).includes(source);
  if (!isQuoted && !hasWords(sought, turn.content)) return null;
  const start = isQuoted ? Math.max(0, turn.content.toLowerCase().indexOf(source)) : 0;
  const text = cutText(turn.content, start, start + Math.max(160, source.length));
  const place = { text, start, end: start + text.length };
  const isOpposite = statements.some(({ negative }) => negative) !== fact.isNegated;
  if (!isSure) return isOpposite ? null : loosely({ ...place, stance: told[0].stance });
  const isDenial = !isQuoted && isOpposite;
  const score = isQuoted ? 1 : Math.min(0.95, 0.45 + shareOf(words, turn.content) * 0.4);
  return { ...place, stance: isQuoted || isDenial ? 'asserted' : 'attributed', score, isDenial };
}

/** An answer says little without its question: "Do you take tea or coffee?" "Coffee." */
function matchAnswer(
  { fact, words, value }: Sought,
  asked: TurnStatements<Turn> | undefined,
  { turn, statements: [reply] }: TurnStatements<Turn>,
): Match | null {
  const question = asked?.statements.at(-1);
  if (!reply || question?.stance !== 'asked' || asked!.turn.role === turn.role) return null;
  const isNoAnswer = ['asked', 'withdrawn'].includes(reply.stance);
  if (isNoAnswer || reply.negative !== fact.isNegated) return null;
  const together = `${question.text} ${reply.text}`;
  const isAbout = shareOf(words, together) >= SAME_SUBJECT && shareOf(value, together) > 0;
  return isAbout ? loosely(reply) : null;
}

const FENCED = new RegExp(
  `${MEMORY_FENCE_OPEN}([^>\\s]+)>[\\s\\S]*?(?:${MEMORY_FENCE_CLOSE}\\1>|$)`,
  'g',
);

/** Whether the stretch is a piece of memory that somebody pasted. */
export const isFenced = (content: string, { start, end }: Pick<Match, 'start' | 'end'>): boolean =>
  [...content.matchAll(FENCED)].some(
    ({ 0: fence, index }) => index <= start && end <= index + fence.length,
  );

/** Says first who or what it is about. */
const NAMES_WHO =
  /^(?:i|we|you|he|she|they|it|the|this|that|a|an|our|my|\S+'s|\S+ (?:has |have )?(?:switched|migrated|replaced|decided|chose|selected|picked|settled))\b/i;

/** Every place in the turns where the fact was said or denied, in their order. */
export function findInTurns(
  fact: NormalizedExtractedFact,
  read: TurnStatements<Turn>[],
  options: { voiceOf: VoiceOf; isReworded: boolean; followsOrders: boolean },
): Finding[] {
  const { voiceOf, isReworded, followsOrders } = options;
  const sought = {
    fact,
    words: [...new Set(tellingWords(fact.sourceText ?? fact.fact))],
    value: fact.subject ? tellingWords(fact.value ?? '') : [],
    isReworded,
  };
  const found = read.flatMap((item, i) => {
    const match =
      matchTurn(sought, item) ?? (isReworded ? matchAnswer(sought, read[i - 1], item) : null);
    if (!match) return [];
    const { isDenial, ...place } = match;
    const role = isFenced(item.turn.content, place) ? 'echo' : isDenial ? 'against' : 'for';
    return [{ ...place, role, turn: item.turn, voice: voiceOf(item.turn) } satisfies Finding];
  });
  // "Use smaller batches" is an order. It becomes the way things are done when the agent agrees.
  const isOrder = fact.factType === 'decision' && !NAMES_WHO.test(fact.fact);
  const isAgreed = found.some(
    ({ turn, stance }) => turn.role === 'assistant' && stance === 'planned',
  );
  if (!isOrder || isAgreed || followsOrders) return found;
  return found.map((place) =>
    place.role === 'for' && place.stance === 'asserted' ? { ...place, stance: 'planned' } : place,
  );
}

/** The stretch as the engine takes it. */
export const sourceAt = ({ turn, voice, stance, start, end }: Finding): SourceInput => ({
  ref: { kind: 'turn', id: turn.id, start, end },
  origin: turn.actor,
  voice,
  occasion: turn.session_id,
  stance,
  saidAt: turn.created_at,
});

// ---------------------------------------------------------------------------
// What it means for what is held

export interface Lesson {
  scope: MemoryScope;
  claim: NewKnowledgeMemory;
  read: NormalizedExtractedFact;
  said: { statement: SourceInput; role: Admission['role'] }[];
  /** Facts found by their words that may say the opposite, or what is gone. */
  alike: KnowledgeMemory[];
  /** What a host wants of a claim that others speak against. */
  onConflict?: ConflictStrategy;
}

export interface Learned {
  /** The fact that holds the claim. Null for an echo or a denial of what nobody holds. */
  row: KnowledgeMemory | null;
  /** `learned`: it was not shown before and is now. `past`: something later has replaced it. */
  outcome: 'learned' | 'supported' | 'past' | 'withheld' | 'skipped';
  /** Facts whose place it has taken, and facts that it speaks against. */
  replaced: number[];
  disputed: number[];
  /** What is left of the fact, if a ruling keeps out only a part of it. */
  left?: KnowledgeMemory[];
}

const NOTHING: Learned = { row: null, outcome: 'withheld', replaced: [], disputed: [] };

interface Relative {
  node: BeliefNode;
  row: KnowledgeMemory;
  relation: KnowledgeRelation;
}

/** "My doctor is Lee" says nothing about the doctor of somebody else. */
const SPEAKS_OF_ONESELF = /\b(?:i|my|mine|me)\b/i;

/** A person who can be told from others. A host that names nobody may speak for any of them. */
const isSomebody = ({ voice, origin }: BeliefNode): boolean =>
  voice === 'person' && origin !== CALLER.id && !/^(?:unlabelled|legacy):/.test(origin!);

/** The slots in which the claim may have a place, as `placeIn` numbers them. */
const nthSlot = (slot: string, n: number): string => (n === 1 ? slot : `${slot}#${n}`);
const withoutNumber = (slot: string | null): string | null => slot?.replace(/#\d+$/, '') ?? null;

/** Whether it is believed or in dispute, so that the opposite still matters to it. */
export const isOpen = ({ standing }: BeliefNode): boolean =>
  believed(standing) || standing === 'disputed';

/** The slot of a claim without what `claimFields` makes of it for a denial or a report. */
const plainSlot = (node?: BeliefNode): string | null =>
  (node && !reportedBy(node) && node.slot_key?.replace(/:not .*$/, '')) || null;

function* relativesOf(
  draft: Draft,
  { read, alike }: Pick<Lesson, 'read' | 'alike'>,
  speakers: ReadonlySet<string | null>,
): Program<Relative[]> {
  const { graph, scope } = draft;
  const named = yield* graph.find(
    'ref',
    alike.map(({ id }) => `fact:${id}`),
  );
  const nodes = new Set(named.filter(({ kind }) => kind === 'claim'));
  for (const node of yield* graph.find('claim', [read.normalizedFact], scope)) nodes.add(node);
  for (let n = 1; read.slotKey; n += 1) {
    const slot = nthSlot(read.slotKey, n);
    const found = yield* graph.find('slot', [slot, deniedIn(slot, read.value)], scope);
    for (const node of found) {
      const isOpposite = (node.slot_key !== slot) !== read.isNegated;
      if (!isOpposite || isOpen(node)) nodes.add(node);
    }
    if (!found.some((node) => node.slot_key === slot)) break;
  }
  const rows = new Map(alike.map((row) => [row.id, row]));
  const missing = [...nodes].map(({ ref_id: id }) => id).filter((id) => !rows.has(id));
  if (missing.length > 0) {
    for (const row of yield* ask({ op: 'facts', ids: missing })) rows.set(row.id, row);
  }
  const ofOneself = SPEAKS_OF_ONESELF.test(read.fact);
  if (ofOneself) yield* graph.loadSupports([...nodes].map((node) => node.node_id));
  const isSomebodyElses = (node: BeliefNode): boolean => {
    const heard = wordsFor(draft, node).filter(isSomebody);
    return heard.length > 0 && !heard.some(({ origin }) => speakers.has(origin));
  };
  return [...nodes].map((node) => {
    const row = rows.get(node.ref_id)!;
    const held = normalizeKnowledgeMemory({ ...row, slot_key: withoutNumber(row.slot_key) });
    const isApart = ofOneself && isSomebodyElses(node);
    return { node, row, relation: isApart ? 'compatible' : classifyFactRelation(held, read) };
  });
}

/** The words that say a claim, as the supports hold them that have been read. */
const wordsFor = ({ graph }: Draft, claim: BeliefNode): BeliefNode[] =>
  graph
    .supportsOf(claim.node_id)
    .filter(({ role, recipe }) => role === 'for' && recipe === null)
    .flatMap(({ inputs }) => inputs.map(graph.node))
    .filter(({ kind, origin }) => kind === 'source' && origin !== null);

/**
 * The slot in which the claim competes: the first whose claims it answers. "My son is seven" and
 * "My son is Leo" have the same name for two slots. A claim that only says which value is gone
 * takes the place of that one.
 */
function placeIn(
  { slotKey, isNegated }: NormalizedExtractedFact,
  others: Relative[],
): string | null {
  if (slotKey === null) {
    return others.find(({ relation }) => relation === 'update')?.node.slot_key ?? null;
  }
  if (isNegated) return slotKey;
  for (let n = 1; ; n += 1) {
    const slot = nthSlot(slotKey, n);
    const inSlot = others.filter(({ node }) => node.slot_key === slot);
    const isFree = inSlot.length === 0;
    if (isFree || inSlot.some(({ relation }) => relation !== 'compatible')) return slot;
  }
}

/** The slot for a claim that somebody of the speakers makes. */
export function* slotFor(
  draft: Draft,
  read: NormalizedExtractedFact,
  speakers: ReadonlySet<string | null>,
): Program<string | null> {
  return placeIn(read, yield* relativesOf(draft, { read, alike: [] }, speakers));
}

/** Somebody who may rule states it, in whatever words, and so ends what was ruled before. */
const isStated = ({ statement, role }: Lesson['said'][number]): boolean =>
  role === 'for' && statement.stance === 'asserted' && rank(statement.voice) >= PERSON;

/** The claims by which what is only guessed or reported here was ruled out, if nobody has said it since. */
function* ruledOut({ graph, scope }: Draft, { read: fact, said }: Lesson): Program<BeliefNode[]> {
  if (isFirm(fact.stance) || said.some(isStated)) return [];
  const told = normalizeExtractedFact({ ...fact, fact: fact.sourceText ?? fact.fact });
  const { subject, attribute, value } = told;
  const keys = [told.normalizedFact, reportedKey(told.fact) ?? told.normalizedFact];
  const named = yield* graph.find('claim', keys, scope);
  if (subject && attribute && value) {
    const slot = slotOf(told);
    const values = [normalizeFactValue(value)];
    named.push(...(yield* graph.find('slot', [slot, `${slot}:${value}`], scope, values)));
  }
  return named.every(({ standing }) => standing === 'rejected') ? named : [];
}

/** Whether the turn is an answer that was given the claim. */
function* wasShown(
  { graph }: Draft,
  { ref, voice }: SourceInput,
  claims: BeliefNode[],
): Program<boolean> {
  if (voice !== 'model' || ref?.kind !== 'turn' || claims.length === 0) return false;
  const nodes = yield* graph.find('ref', [`turn:${ref.id}`]);
  const ids = nodes.map(({ node_id }) => node_id);
  yield* graph.loadSupports(ids);
  return ids
    .flatMap((id) => graph.supportsOf(id))
    .some(
      ({ role, inputs }) =>
        role === 'shown' && claims.some(({ node_id }) => inputs.includes(node_id)),
    );
}

const isShown = (row: KnowledgeMemory): boolean =>
  row.retired_at === null &&
  row.superseded_by_id === null &&
  ['trusted', 'provisional', 'candidate'].includes(row.knowledge_state);

/** Records who said a fact and who denied it, and lets everything stand that follows. */
export function* learn(lesson: Lesson, now?: number): Program<Learned> {
  const { read, onConflict = 'supersede' } = lesson;
  const draft = yield* open(lesson.scope, now);
  const { graph, scope } = draft;
  const [out] = yield* ruledOut(draft, lesson);
  if (out) return { ...NOTHING, row: (yield* ask({ op: 'facts', ids: [out.ref_id] }))[0] };
  const speakers = new Set(lesson.said.map(({ statement }) => statement.origin));
  const others = yield* relativesOf(draft, lesson, speakers);
  const isTold = ({ node }: Relative) => believed(node.standing);
  const same = others.filter(({ relation }) => relation === 'duplicate');
  const twin = same.find(isTold) ?? same[0];
  const slot = plainSlot(twin?.node) ?? placeIn(read, others);
  const opposed = others.filter(
    ({ node, relation }) =>
      relation === 'conflict' || (relation === 'update' && node.slot_key !== slot),
  );
  if (onConflict === 'skip' && opposed.some(isTold)) return { ...NOTHING, outcome: 'skipped' };

  const claim = {
    ...lesson.claim,
    slot_key: slot,
    ...(twin && {
      normalized_fact: claimKey(twin.row),
      fact_value: twin.row.fact_value ?? read.value,
    }),
  };
  const held = yield* graph.find('claim', [claimKey(claim)], scope);
  const ids = held.map(({ ref_id }) => ref_id);
  const before = ids.length > 0 ? yield* ask({ op: 'facts', ids }) : [];
  yield* graph.loadSupports(held.map(({ node_id }) => node_id));
  // A host speaks as people do. What it ruled out itself, as an operator, it may state again.
  const fallen = held.filter(({ standing }) => !believed(standing)).map(({ node_id: id }) => id);
  yield* graph.prepare(fallen);
  const isOwnRuling = fallen.some((id) =>
    graph.verdict(id).binding.some(({ by_principal: by }) => by === OPERATOR.id),
  );
  const said = lesson.said.map(({ statement, role }) => {
    const isHost = statement.ref === null && statement.origin === CALLER.id;
    const voice = isHost && isOwnRuling ? OPERATOR.voice : statement.voice;
    return { statement: { ...statement, voice }, role };
  });
  const plain = new Set(
    [...held.flatMap((node) => wordsFor(draft, node)), ...said.map(({ statement }) => statement)]
      .filter(({ stance }) => stance === 'asserted')
      .map(({ origin }) => origin),
  );
  // Whoever has said it plainly takes nothing back by a vague mention.
  const isVague = ({ stance, origin }: SourceInput) => stance !== 'asserted' && plain.has(origin);
  const links: Link[] = [];
  // Those who deny it come last: before anybody has said it there is nothing to deny.
  const isOnlyDenied = said.every(({ role }) => role === 'against');
  if (isOnlyDenied && held.length === 0) return NOTHING;
  const inOrder = [
    ...said.filter(({ role }) => role !== 'against'),
    ...said.filter(({ role }) => role === 'against'),
  ];
  for (const { statement, role } of inOrder) {
    const isEcho =
      role === 'for' && (isVague(statement) || (yield* wasShown(draft, statement, held)));
    const heard = yield* say(draft, {
      ...{ ...byItsSpeaker(statement), claim },
      role: isEcho ? 'echo' : role,
    });
    if (heard && (role !== 'against' || isOnlyDenied)) links.push(...heard.links);
  }
  if (links.length === 0) return NOTHING;
  if (onConflict !== 'keep_both') yield* oppose(draft, opposed, links);

  const done = yield* commit(draft, [...ids, ...links.map(({ claim: node }) => node.ref_id)]);
  const { row, claim: node } = answer(graph, done, links, claim);
  const turned = [...done.overlay.values()].filter(({ node_id: id, standing }) => {
    const { kind, standing: was } = graph.node(id);
    return id > 0 && kind === 'claim' && believed(was) && !believed(standing);
  });
  const nowAt = (wanted: string) =>
    turned
      .filter(({ standing }) => standing === wanted)
      .map(({ node_id }) => graph.node(node_id).ref_id);
  return {
    row,
    outcome: outcomeOf(graph.standing(node.node_id).standing, row, before),
    replaced: nowAt('superseded'),
    disputed: nowAt('disputed'),
  };
}

const byItsSpeaker = (statement: SourceInput) => ({
  principal: { id: statement.origin, voice: statement.voice },
  statement,
});

function outcomeOf(
  standing: BeliefNode['standing'],
  row: KnowledgeMemory | null,
  before: KnowledgeMemory[],
): Learned['outcome'] {
  if (!row || standing === 'rejected') return 'withheld';
  if (standing === 'superseded') return 'past';
  const wasThere = before.some((earlier) => earlier.id === row.id && isShown(earlier));
  const isNew = isShown(row) && !wasThere;
  return isNew ? 'learned' : 'supported';
}

/** Whoever says a claim plainly speaks against its opposite, and the other way round. */
function* oppose(
  draft: Draft,
  opposed: Relative[],
  links: Link[],
): Program<void> {
  // An objection uses the very words just recorded, including their original fact id.
  const plain = new Set<number>();
  for (const { support } of links) {
    if (support.role !== 'for') continue;
    for (const id of support.inputs) {
      const word = draft.graph.node(id);
      if (word.stance === 'asserted' && word.voice && isTestimony(word.voice)) plain.add(id);
    }
  }
  const claims = new Set(links.map(({ claim }) => claim));
  yield* draft.graph.loadSupports(opposed.map(({ node }) => node.node_id));
  for (const { node, relation } of opposed) {
    for (const id of plain) yield* link(draft, node, 'against', [id]);
    if (relation !== 'conflict') continue;
    for (const { role, recipe, inputs } of draft.graph.supportsOf(node.node_id)) {
      const word = speech(inputs.map(draft.graph.node));
      if (role !== 'for' || recipe !== null) continue;
      if (!word?.explicit || word.carried || word.rank === MODEL) continue;
      for (const claim of claims) yield* link(draft, claim, 'against', inputs);
    }
  }
}

/**
 * Those of the facts that this version has heard in turns and rests on nothing else. A candidate
 * may also be a row that a host stored itself, or one that 5.1.0 no longer trusted for its age.
 */
export function* guessesAmong(facts: number[]): Program<number[]> {
  const graph = new Graph();
  const nodes = yield* graph.find('ref', facts.map((id) => `fact:${id}`));
  const claims = nodes.filter(({ kind }) => kind === 'claim');
  yield* graph.loadSupports(claims.map(nodeId));
  const isCarried = ({ node_id: id }: BeliefNode) =>
    graph.sourcesOf(graph.supportsOf(id)).some((node) => node.carried_state !== null);
  return claims.filter((claim) => !isCarried(claim)).map(({ ref_id: id }) => id);
}

/**
 * Those of the facts that were concluded from what is no guess: from trusted facts, from what was
 * stored on purpose, or from other such conclusions. They fall with these. None of the facts
 * themselves was stored on purpose.
 */
export function* foundedAmong(facts: number[]): Program<number[]> {
  const graph = new Graph();
  const drawnFrom = ({ node_id: id }: BeliefNode) =>
    graph
      .supportsOf(id)
      .filter(({ role, recipe }) => role === 'for' && recipe !== null)
      .map(({ inputs }) => inputs.map(graph.node));
  const live = (node: BeliefNode) => node.kind === 'claim' && believed(node.standing);
  const keys = facts.map((id) => `fact:${id}`);
  const claims = (yield* ask({ op: 'find', by: 'ref', keys, derivedOnly: true })).filter(live);
  if (!claims.length) return [];
  const line = new Map(claims.map((node) => [node.node_id, node]));
  for (let wave = claims; wave.length > 0; ) {
    yield* graph.loadSupports(wave.map(nodeId));
    wave = [...new Set(wave.flatMap(drawnFrom).flat())].filter(
      (node) => live(node) && node.standing !== 'trusted' && !line.has(node.node_id),
    );
    for (const node of wave) line.set(node.node_id, node);
  }
  const premises = [...line.values()].slice(claims.length);
  const rows = yield* ask({ op: 'facts', ids: premises.map(({ ref_id: id }) => id) });
  const kept = new Set(rows.filter(isKept).map(({ id }) => id));
  const isSound = (node: BeliefNode) =>
    node.standing === 'trusted' || (live(node) && kept.has(node.ref_id));
  // What is drawn from another mostly comes after it, so the first round finds nearly all.
  const inOrder = [...line.values()].sort((a, b) => a.node_id - b.node_id);
  for (let before = -1; before !== kept.size; ) {
    before = kept.size;
    for (const node of inOrder)
      if (drawnFrom(node).some((inputs) => inputs.every(isSound))) kept.add(node.ref_id);
  }
  return facts.filter((id) => kept.has(id));
}

/**
 * Hears evidence that a host has recorded for facts by itself, and gives the facts as they stand
 * then. Read again it says nothing new.
 */
export function* hear(
  scope: MemoryScope,
  told: { fact: KnowledgeMemory; evidence: KnowledgeEvidence[] }[],
): Program<KnowledgeMemory[]> {
  const draft = yield* open(scope);
  const { graph } = draft;
  const ids = told.map(({ fact }) => fact.id);
  const byHost = told.flatMap(({ fact, evidence }) =>
    // What compaction found was heard when it was found.
    evidence.filter((item) => item.working_memory_id === null).map((item) => ({ fact, item })),
  );
  const turns = byHost.flatMap(({ item }) => (item.turn_id ? `turn:${item.turn_id}` : []));
  const keys = byHost.map(({ fact }) => claimKey(fact));
  // All at once, so that the store is not asked for each of them.
  yield* graph.find('ref', [...turns, ...ids.map((id) => `fact:${id}`)]);
  const claims = yield* graph.find('claim', keys, draft.scope);
  yield* graph.prepare(claims.map(nodeId));
  for (const { fact, item } of byHost) {
    const { turn_id: turn, start_offset: start, end_offset: end, source_type: type } = item;
    const place = start !== null && end !== null ? { start, end } : {};
    const statement: SourceInput = {
      ref: turn === null ? null : { kind: 'turn', id: turn, ...place },
      origin: item.actor ?? type,
      voice: VOICES[type],
      occasion: null,
      stance: item.is_explicit ? 'asserted' : 'attributed',
      saidAt: item.created_at,
    };
    const role = item.support_polarity === 'contradicts' ? 'against' : 'for';
    yield* say(draft, { ...byItsSpeaker(statement), claim: fact, role });
  }
  const { facts } = yield* commit(draft, ids);
  return ids.map((id) => facts.find((fact) => fact.id === id)!);
}

const VOICES: Record<EvidenceSourceType, Voice> = {
  user_turn: 'person',
  human_feedback: 'person',
  manual: 'person',
  system_turn: 'operator',
  assistant_turn: 'model',
  working_memory_summary: 'model',
  reflection: 'model',
  tool_output: 'tool',
  execution_result: 'tool',
  imported: 'document',
};
