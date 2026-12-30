import { OPERATOR } from '../../contracts/belief.js';
import type {
  BeliefNode,
  BeliefRuling,
  BeliefSupport,
  Principal,
  Standing,
} from '../../contracts/belief.js';
import { matchesScopeLevel } from '../../contracts/identity.js';
import { VOICES, type Voice } from '../../contracts/statement.js';
import type { KnowledgeState } from '../../contracts/types.js';

/** 0 for no voice, then `model` as 1 up to `operator` as 5. */
export const rank = (voice: Voice | null): number =>
  voice === null ? 0 : VOICES.length - VOICES.indexOf(voice);

export const MODEL = rank('model');
const TOOL = rank('tool');
export const PERSON = rank('person');

/** Speaks for everything from before the upgrade: its rows, and the retirements it gave no reason for. */
export const LEGACY: Principal = { id: 'legacy:5.1.0', voice: 'person' };
/**
 * A host that teaches, retires or promotes a fact and names nobody. It speaks as people do, so a
 * person who says the opposite later ends it.
 */
export const CALLER: Principal = { ...OPERATOR, voice: 'person' };
/** Speaks for a row that its host inserted without a belief program, so without saying who said it. */
export const UNLABELLED_HOST: Principal = { id: 'unlabelled:host', voice: 'person' };
/** Whether it is known whose words they are. */
export const isNamed = ({ origin }: Pick<BeliefNode, 'origin'>): boolean =>
  origin !== null && origin !== LEGACY.id && origin !== UNLABELLED_HOST.id;

/**
 * When something was said or ruled: the second, then what was read somewhere before what is taught
 * or ruled, then the thing or event, then the place inside it. A ruling comes before what its own
 * commit says.
 * The ids of a commit move away from zero, before they are stored and after.
 */
type Position = readonly [second: number, taught: 0 | 1, order: number, within: number];

const saidAt = (source: BeliefNode): Position =>
  source.ref_kind !== 'fact'
    ? [source.said_at ?? 0, 0, source.ref_id, source.start_offset]
    : [source.said_at ?? 0, 1, Number(source.event_id), 1 + Math.abs(source.node_id)];

const ruledAt = (ruling: BeliefRuling): Position => [
  ruling.ruled_at,
  1,
  Number(ruling.event_id),
  0,
];

export function compare(left: readonly number[], right: readonly number[]): number {
  const differs = left.findIndex((value, index) => value !== right[index]);
  return differs < 0 ? 0 : left[differs] - right[differs];
}

/** What one speaker said about a claim. */
export interface Speech {
  origin: string;
  /** The origin as heard in one voice. */
  speaker: string;
  rank: number;
  explicit: boolean;
  at: Position;
  carried: KnowledgeState | null;
}

export interface Word extends Speech {
  support: BeliefSupport;
}

/**
 * Null when the support is a conclusion: only a speaker's own words can give trust, deny a
 * claim or set the value of a slot. A row from before the upgrade keeps its word although the
 * facts it was derived from stand beside it.
 */
export function speech(inputs: BeliefNode[]): Speech | null {
  const sources = inputs.filter((input) => input.kind === 'source');
  const first = sources[0];
  if (!first?.origin || sources.some((s) => s.origin !== first.origin || s.voice !== first.voice))
    return null;
  if (sources.length < inputs.length && first.carried_state === null) return null;
  return {
    origin: first.origin,
    speaker: `${first.voice}:${first.origin}`,
    rank: rank(first.voice),
    explicit: first.carried_state
      ? first.carried_state === 'trusted'
      : sources.every((source) => source.stance === 'asserted'),
    at: sources.map(saidAt).reduce((a, b) => (compare(a, b) < 0 ? b : a)),
    carried: first.carried_state,
  };
}

// Index restores once when judging a batch of rulings.
function activeAmong(all: BeliefRuling[]) {
  const undoing = new Map<number, BeliefRuling[]>();
  for (const ruling of all) {
    const { act, refers_to: id } = ruling;
    if (act === 'restore' && id !== null) undoing.set(id, [...(undoing.get(id) ?? []), ruling]);
  }
  const holds = (ruling: BeliefRuling): boolean =>
    !(undoing.get(ruling.ruling_id) ?? []).some(
      (other) => rank(other.by_voice) >= rank(ruling.by_voice) && holds(other),
    );
  return holds;
}

export const inForce = (ruling: BeliefRuling, all: BeliefRuling[]): boolean =>
  activeAmong(all)(ruling);

export const allInForce = (all: BeliefRuling[]): BeliefRuling[] =>
  all.filter(activeAmong(all));

export function overlaps(node: BeliefNode, start: number | null, end: number | null): boolean {
  const whole = node.start_offset < 0 || start === null || end === null || start < 0;
  return whole || (node.start_offset < end && start < node.end_offset);
}

/** The ruling that withdraws the words. A turn never changes, so the time does not matter there. */
export const withdrawal = (source: BeliefNode, rulings: BeliefRuling[]): BeliefRuling | undefined =>
  rulings.find(
    (ruling) =>
      ruling.act === 'withdraw' &&
      // One that names a node takes back that statement, not all that was said in the same place.
      (ruling.node_id === null || ruling.node_id === source.node_id) &&
      ruling.ref_kind === source.ref_kind &&
      ruling.ref_id === source.ref_id &&
      overlaps(source, ruling.start_offset, ruling.end_offset) &&
      rank(ruling.by_voice) >= rank(source.voice) &&
      (source.ref_kind === 'turn' || compare(saidAt(source), ruledAt(ruling)) < 0) &&
      inForce(ruling, rulings),
  );

/** What a ruling names, and how far from home. */
export type About = Pick<
  BeliefRuling,
  'node_id' | 'claim_key' | 'slot_key' | 'value_key' | 'home_scope' | 'reach'
>;

const sameValue = (ruling: About, node: BeliefNode): boolean =>
  ruling.slot_key !== null &&
  ruling.value_key !== null &&
  ruling.slot_key === node.slot_key &&
  ruling.value_key === node.value_key;

/** The slot of all that only pass a claim on. They give it one value, so none displaces another. */
export const reportsOf = (claim: string): string => `reports:${claim}`;
export const reportedBy = ({ slot_key: slot }: Pick<BeliefNode, 'slot_key'>): string | null =>
  slot?.startsWith('reports:') ? slot.slice('reports:'.length) : null;

/** Whether the ruling is about the node: by its id, or as what says the same within reach. */
export function names(ruling: About, node: BeliefNode): boolean {
  if (ruling.node_id === node.node_id) return true;
  const claim = ruling.claim_key;
  const alike = claim !== null && (claim === node.claim_key || claim === reportedBy(node));
  return (
    (alike || sameValue(ruling, node)) && matchesScopeLevel(node, ruling.home_scope, ruling.reach)
  );
}

const covers = (ruling: BeliefRuling, node: BeliefNode): boolean =>
  (ruling.act === 'reject' || ruling.act === 'refuse' || ruling.act === 'close') &&
  names(ruling, node);

const precedes = (word: Speech, ruling: BeliefRuling): boolean =>
  compare(word.at, ruledAt(ruling)) < 0;

/** Nobody rules over what a higher voice had said, even if that was not known at the time. */
const isVoid = (ruling: BeliefRuling, words: Word[]): boolean =>
  words.some(
    (word) =>
      word.support.role === 'for' &&
      word.rank > rank(ruling.by_voice) &&
      (word.carried !== null || precedes(word, ruling)),
  );

/**
 * Whether the statement ends the ruling: explicit, later, and by no lower voice. What 5.1.0
 * retired was not denied, so there any voice will do. A row that an older version wrote does not
 * say when its words were said.
 */
export const ends = (word: Speech, ruling: BeliefRuling): boolean =>
  (word.rank >= rank(ruling.by_voice) || ruling.by_principal === LEGACY.id) &&
  word.explicit &&
  word.origin !== LEGACY.id &&
  !precedes(word, ruling);

/** What the words and rulings say about a node, before asking whether its premises stand. */
export interface Verdict {
  /** Rulings that no statement has ended. */
  binding: BeliefRuling[];
  ruled: 'rejected' | 'superseded' | 'disputed' | null;
  /** The latest word of each speaker, if it is for the claim and no ruling strikes it. */
  words: Word[];
  /** The latest word of each speaker, if it is against it. */
  denials: Word[];
  /** The supports that may hold the node up. */
  counted: BeliefSupport[];
}

export function judge(
  node: BeliefNode,
  supports: BeliefSupport[],
  inputsOf: (support: BeliefSupport) => BeliefNode[],
  rulings: BeliefRuling[],
): Verdict {
  const adopted = rulings.some((r) => r.by_principal === LEGACY.id) &&
    supports.some((support) => inputsOf(support).some((input) => input.carried_state));
  const named = allInForce(rulings).filter(
    (ruling) =>
      covers(ruling, node) &&
      // A row that 5.1.0 retired says nothing about another that it kept.
      (ruling.node_id === node.node_id || ruling.by_principal !== LEGACY.id || !adopted),
  );
  const latest = new Map<string, Word>();
  const derived: BeliefSupport[] = [];
  for (const support of supports) {
    if (support.role !== 'for' && support.role !== 'against') continue;
    const inputs = node.kind === 'claim' && support.recipe === null ? inputsOf(support) : [];
    const said = inputs.length ? speech(inputs) : null;
    if (!said) {
      if (support.role === 'for') derived.push(support);
    } else if (inputs.every((input) => input.kind !== 'source' || input.standing !== 'rejected')) {
      const held = latest.get(said.speaker);
      const order = held ? compare(said.at, held.at) : 1;
      if (order > 0 || (order === 0 && support.role === 'against')) {
        latest.set(said.speaker, { ...said, support });
      }
    }
  }
  const heard = [...latest.values()];
  const covering = named.filter((ruling) => !isVoid(ruling, heard));
  const binding = covering.filter(
    (ruling) => !heard.some((word) => word.support.role === 'for' && ends(word, ruling)),
  );
  const isClosed = binding.length > 0 && binding.every(({ act }) => act === 'close');
  // What was said of a closed claim held for its time. Said again, it needs new words.
  const striking = isClosed ? covering.filter(({ act }) => act !== 'close') : covering;
  const spoken = heard.filter((word) => !striking.some((ruling) => precedes(word, ruling)));
  const words = spoken.filter((word) => word.support.role === 'for');
  const made = derived.filter(
    (s) => !striking.some((ruling) => Number(s.event_id) < Number(ruling.event_id)),
  );
  const counted = [...words.map((word) => word.support), ...made];
  const denials = spoken.filter((word) => word.support.role === 'against');
  return { binding, ruled: ruledBy(binding, spoken), words, denials, counted };
}

function ruledBy(binding: BeliefRuling[], spoken: Word[]): Verdict['ruled'] {
  if (binding.length > 0)
    return binding.every((ruling) => ruling.act === 'close') ? 'superseded' : 'rejected';
  const last = spoken.reduce<Word | null>(
    (top, word) => (top && weigh(word, top) < 0 ? top : word),
    null,
  );
  if (last?.support.role === 'against') {
    // A model alone cannot deny what others' words led to.
    return last.rank > MODEL || spoken.some((word) => word.support.role === 'for')
      ? 'disputed'
      : null;
  }
  return last?.carried === 'disputed' || last?.carried === 'superseded' ? last.carried : null;
}

/** By voice, then by time. A denial wins a tie. */
const weigh = (left: Word, right: Word): number =>
  left.rank - right.rank ||
  compare(left.at, right.at) ||
  Number(left.support.role === 'against') - Number(right.support.role === 'against');

/** A model weighs least, then what was not said outright, then explicit words by their voice. */
const strength = (word: Word): number => (word.rank === MODEL ? 0 : word.explicit ? word.rank : 1);

/** Of two that were said in the same place with the same strength, the higher voice counts. */
const strongest = (words: Word[]): Word | null =>
  words.reduce<Word | null>((top, word) => {
    const order = top
      ? strength(word) - strength(top) || compare(word.at, top.at) || word.rank - top.rank
      : 1;
    return order > 0 ? word : top;
  }, null);

/** The claim that holds a slot: the one said last by the strongest voice. */
export interface Holder {
  node: BeliefNode;
  word: Word;
}

export function holderOf(rivals: Iterable<[BeliefNode, Verdict]>): Holder | null {
  let holder: Holder | null = null;
  for (const [node, verdict] of rivals) {
    const word = verdict.ruled ? null : strongest(verdict.words);
    if (word && (!holder || strongest([holder.word, word]) === word)) holder = { node, word };
  }
  return holder;
}

const valueOf = (node: BeliefNode): string | null => node.value_key ?? node.claim_key;

/**
 * Rows from before the upgrade do not displace each other: 5.1.0 has already decided there. Nor
 * does a lower voice displace what a higher one is behind, whose rank is `best`, unless that one
 * spoke of the claim itself and with less weight.
 */
export const displaced = (
  node: BeliefNode,
  verdict: Verdict,
  holder: Holder | null,
  best: number,
): boolean =>
  holder !== null &&
  valueOf(holder.node) !== valueOf(node) &&
  !(holder.word.carried && strongest(verdict.words)?.carried) &&
  (holder.word.rank >= best ||
    verdict.words.some((word) => word.rank >= best && strength(word) <= strength(holder.word)));

/** `best` is the rank of the best voice behind the node, 0 when nothing holds it up. */
export function standing(
  verdict: Verdict,
  words: Word[],
  isDisplaced: boolean,
  best: number,
): { standing: Standing; voices: number; authority: 0 | 1 } {
  // The words of one origin may have been heard by callers of different voices.
  const voices = new Set(words.filter((word) => word.rank > MODEL).map((word) => word.origin)).size;
  const authority = words.some((word) => word.explicit && word.rank >= PERSON) ? 1 : 0;
  const tools = words.filter((word) => word.explicit && word.rank === TOOL).length;
  const result = (standing: Standing) => ({ standing, voices, authority }) as const;
  if (verdict.ruled === 'rejected') return result('rejected');
  const isHeard = best > 0 || verdict.ruled === 'disputed';
  if (isHeard && (isDisplaced || verdict.ruled === 'superseded')) return result('superseded');
  if (verdict.ruled === 'disputed') return result('disputed');
  if (best === 0) return result('rejected');
  if (authority === 1 || tools >= 2) return result('trusted');
  return result(best > MODEL ? 'provisional' : 'candidate');
}
