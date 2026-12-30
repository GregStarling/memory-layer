import type { BeliefRuling } from '../contracts/belief.js';
import { matchesScope, type MemoryScope } from '../contracts/identity.js';
import type { KnowledgeMemory, Turn } from '../contracts/types.js';
import {
  contentStems,
  formsOf,
  isStopWord,
  nearMisses,
  stemOf,
  tokenizeSearch,
  turnsBehind,
  wordsOf,
} from '../adapters/shared/index.js';
import type { ContextStore } from './context-store.js';
import { omittedFrom } from './readable.js';
import { rank } from './belief/stand.js';
import { claimsMadeIn } from './claims/copies.js';
import {
  claimKeys,
  denies,
  retiredUnexplained,
  rulingsOn,
  withdrawalOf,
  type Withdrawal,
} from './rulings.js';
import {
  kindOf,
  NUMBER_WORDS,
  oneLine,
  REQUESTS,
  splitSentences,
  splitStatements,
  TAKES_BACK,
  valueGoneIn,
  voiceOfRole,
  type Sentence,
  type StatementReading,
  type VoiceOf,
} from './claims/statements.js';
import type { TokenEstimator } from './tokens.js';

/** Something that was said, brought back word for word because it bears on the question. @experimental */
export interface RecalledStatement {
  turnId: number;
  sessionId: string;
  /** Facts whose words are all in this statement, so that the prompt need not print them again. */
  knowledgeIds: number[];
  speaker: string;
  role: Turn['role'];
  saidAt: number;
  /** The sentences that bear on the question; "..." stands for the ones left out. */
  text: string;
  reason: 'question' | 'later' | 'about_speaker';
}

/** What was said that bears on a question. @experimental */
export interface ContextRecall {
  question: string;
  /** Oldest first, so that the latest word comes last. */
  statements: RecalledStatement[];
  /** Names in the question that neither a turn of this scope nor anything in the context has. */
  neverMentioned: string[];
  /** Words of the question found nowhere, and the words one letter away that were taken for them. */
  readAs: Array<{ word: string; as: string[] }>;
  /**
   * Facts that the prompt leaves out: formed from turns of this scope, where recall looked, and
   * without a word of the question.
   */
  leftOutKnowledgeIds: number[];
  tokenEstimate: number;
}

export interface RecallInput {
  query: string;
  /** The facts that may be shown next to what is recalled. */
  knowledge: KnowledgeMemory[];
  /** Those of them that are shown whatever the question is. */
  pinnedIds: Set<number>;
  /** All other texts that were found or are shown: what they name was mentioned. */
  beside: string[];
  /** Where a contract asks for trusted or certain facts only: the turns such facts came from. */
  onlyTurnIds?: Set<number>;
  maxTokens: number;
  tokenEstimator: TokenEstimator;
  asOf?: number;
  voiceOf?: VoiceOf;
  /** Turns that an earlier answer rests on. They are shown for as long as they stand. */
  toldTurnIds?: number[];
}

const LOOKUP_LIMIT = 200;
const MAX_WORDS = 12;
const MOST_SHOWN = 60;
/** How many requests are shown, after all that was said outright. */
const MOST_REQUESTS = 3;
/** How many words of a question are looked for in other spellings, up to 810 for each. */
const MOST_SLIPS = 3;
/** How many answers are checked for a correction, and how far on in the session. */
const FOLLOWED_UP = 3;
const NEXT_TURNS = 3;
/** By how many of its words is looked for what was said about an answer later. */
const TELLING_WORDS = 3;
/** A word that people said in no more turns than this is specific enough to follow. */
const SELDOM = 10;

/** Says that something is no longer as it was. */
const CHANGES =
  /\b(?:moved?|changed?|switched|swapped|replaced|dropped|cancel+ed|postponed|gone|now|new|off|over|left)\b/i;

/** Wants something done, and not only to be told: "Could you put Yuki down for Growth?" */
const ASKS_TO_DO = /\b(?:can|could|would|will) you\b(?!.*\b(?:whether|if|who|what|when|where)\b)/i;

const FIRST_PERSON = /\b(?:i|me|my|mine|myself)\b/i;
/** The verbs of a statement about oneself: "I prefer tea." */
const HABITS =
  'prefer like love hate use used want avoid stopped started switched moved speak live work';
/** What a sentence looks like in which speakers tell something about themselves. */
const ABOUT_ONESELF = new RegExp(
  oneLine`
    \b(?:my\s+(?:[\p{L}\p{N}'-]+\s+){1,4}(?:is|are|was|were|has|have)|(?:is|are|was|were|as|for|
    of|about)\s+my|(?:for|to|about|call)\s+me|i(?:'m|\s+am|'ll\s+be)|
    i(?:'ve)?\s+(?:[\p{L}']+\s+)?(?:${HABITS.replaceAll(' ', '|')}))\b
  `,
  'iu',
);
/** Its words, to look for: one of each group. Apart, or the common ones leave the others no room. */
const WORDS_ABOUT_ONESELF = [
  ['my', 'is are was were has have'],
  ['me', 'for to about call'],
  ['i', `am m ll ${HABITS}`],
].map((groups) => groups.map((words) => words.split(' ')));

/** One statement of a turn, read once however many questions look at it. */
interface Said extends Sentence, Pick<StatementReading, 'negative'> {
  stems: Set<string>;
  /** The names and numbers in it. */
  names: string[];
  /** Questions and requests tell nothing about the world. */
  tells: boolean;
  /** Told, and neither open nor in jest. */
  settles: boolean;
}

/** A turn that may be shown, for the statements in it that are wanted. */
interface Candidate {
  turn: Turn;
  score: number;
  reason: RecalledStatement['reason'];
  isWanted: (said: Said) => boolean;
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();

const read = new WeakMap<Turn, Said[]>();
function saidIn(turn: Turn): Said[] {
  let said = read.get(turn);
  if (!said) {
    said = splitStatements(turn.content).map((statement) => {
      const text = flat(statement.text);
      const isRequest = splitSentences(text).every((sentence) => REQUESTS.test(sentence.text));
      const tells = statement.stance !== 'asked' && !isRequest;
      const settles = tells && !['hedged', 'conditional', 'joking'].includes(statement.stance);
      const names = [...namesOf(text), ...(text.match(/\d+/g) ?? [])].map(stemOf);
      return { ...statement, text, stems: contentStems(text), names, tells, settles };
    });
    read.set(turn, said);
  }
  return said;
}

const textOf = (said: Said[]): string => said.map(({ text }) => text).join(' ');
const newerFirst = (a: Turn, b: Turn): number => b.created_at - a.created_at || b.id - a.id;
const bestFirst = (a: Candidate, b: Candidate): number =>
  b.score - a.score || newerFirst(a.turn, b.turn);
const isAgent = ({ role }: Turn): boolean => role === 'assistant';
/** A turn as a candidate, if anything in it is wanted. */
const candidate = (
  turn: Turn,
  reason: Candidate['reason'],
  score: number,
  isWanted: Candidate['isWanted'],
): Candidate[] => (saidIn(turn).some(isWanted) ? [{ turn, score, reason, isWanted }] : []);
const wantedIn = ({ turn, isWanted }: Candidate): Said[] => saidIn(turn).filter(isWanted);
export const count = (stems: Iterable<string>, among: Set<string>): number =>
  [...stems].filter((stem) => among.has(stem)).length;

const isWrittenAsName = (word: string, i: number): boolean =>
  i > 0 ? word !== word.toLowerCase() : /^.+\p{Lu}/u.test(word) && /\p{Ll}/u.test(word);
/** What statements write with a capital. Where a sentence starts, only one inside a word counts. */
export const namesOf = (text: string): string[] =>
  splitSentences(text)
    .flatMap((sentence) => sentence.text.match(/[\p{L}\p{N}]+/gu)?.filter(isWrittenAsName) ?? [])
    .map((word) => word.toLowerCase());

/** Whether a text shares a word with the question. One without words of its own is about everything. */
export function bearsOn(question: string): (text: string) => boolean {
  const asked = contentStems(question);
  return (text) => asked.size === 0 || count(contentStems(text), asked) > 0;
}

/** The words of a text with numbers apart: "HX-200", "HX200" and "HX200s" are one name. */
const spelled = (text: string): string =>
  ` ${tokenizeSearch(text)
    .flatMap((word) => word.replace(/(\d)s$/, '$1').match(/\d+|\D+/g)!)
    .map(stemOf)
    .join(' ')} `;

/** The numbers of a text in one notation: "seven" is 7, "6 pm" is 18:00, "90 210" is 90210. */
function numbersIn(text: string): Set<string> {
  const digits = text
    .toLowerCase()
    .replace(/\p{L}+/gu, (word) => {
      const i = NUMBER_WORDS.indexOf(word);
      return i > 0 ? String(i + 1) : word;
    })
    .replace(/(\d)[ ,.](?=\d{3}(?!\d))/g, '$1')
    .replace(
      /\b(\d{1,2})(?::(\d\d))? ?([ap])m\b/g,
      (_, hour, minutes, half) =>
        `${(Number(hour) % 12) + (half === 'p' ? 12 : 0)}:${minutes ?? '00'}`,
    );
  return new Set(digits.match(/\d+(?:[.:]\d+)*/g));
}

/**
 * Whether a statement gives away what was taken back: the numbers of the withdrawn one, and half
 * of its names, or half of its words if it has neither. If that one bears on the question, the
 * words of the question tell nothing. If it does not, an agent's words are withheld on the same
 * terms, and a person's only if they say nearly the same.
 */
function givesAway(withdrawn: Said, asked: Set<string>): (said: Said, isAgent: boolean) => boolean {
  const { stems: all, negative } = withdrawn;
  const isOnQuestion = count(all, asked) > 0;
  const told = [...all].filter((stem) => !asked.has(stem));
  const words = told.length > 0 ? told : [...all];
  const written = new Set(namesOf(withdrawn.text).map(stemOf));
  const names = words.filter((word) => written.has(word) && !/\d/.test(word));
  const numbers = [...numbersIn(withdrawn.text)].filter((number) => !asked.has(number));
  const values = [...names, ...numbers];
  const subject = words.filter((word) => !written.has(word) && !/\d/.test(word));
  // "Tuesday" or "12" alone may be about anything.
  const isCommon =
    values.length === 1 && (kindOf(values[0]) === 'date' || /^\d{1,2}$/.test(values[0]));
  const { text } = withdrawn;
  return (said, isAgent) => {
    if (all.size === 0 || said.negative !== negative) return false;
    // Who says that the value is gone gives the right one.
    const gone = isAgent ? null : valueGoneIn(said.text);
    if (gone && text.toLowerCase().includes(gone)) return false;
    if (numbers.length > 0 && count(numbers, numbersIn(said.text)) < numbers.length) return false;
    const [needed, given] =
      values.length > 0
        ? [values.length, count(names, said.stems) + numbers.length]
        : [words.length, count(words, said.stems)];
    if (given < needed / 2) return false;
    if (isOnQuestion) return true;
    const shared = count(all, said.stems);
    if (isAgent) return !isCommon || shared > 1;
    return shared >= (all.size * 2) / 3 && (subject.length === 0 || count(subject, said.stems) > 0);
  };
}

const claimsIn = ({ text }: Said) => claimsMadeIn(text).map(({ claim }) => claim);

/** The words of a text that say most: names and numbers first, then the longest. */
function tellingWords(text: string, asked: Set<string>): string[] {
  const names = new Set(namesOf(text));
  const weight = (word: string) => (names.has(word) || /\d/.test(word) ? 100 : 0) + word.length;
  const words = wordsOf(text).filter((word) => !isStopWord(word) && !asked.has(stemOf(word)));
  return [...new Set(words)].sort((a, b) => weight(b) - weight(a)).slice(0, TELLING_WORDS);
}

/**
 * What a turn shows of its open statements: the wanted ones, each with the next one, which may
 * complete, limit or end what was said.
 */
function shownOf({ turn, isWanted }: Candidate, open = saidIn(turn)): Said[] {
  const wanted = open.filter(isWanted);
  const next = saidIn(turn).filter((said, i, all) => said.tells && wanted.includes(all[i - 1]));
  return open.filter((said) => wanted.includes(said) || next.includes(said));
}

/** The words by which a candidate is told from another: it opens alike and names something else. */
function gist({ turn, isWanted }: Candidate, shown: Said[]): string {
  const told = shown.filter((said) => isWanted(said) || said.names.length > 0);
  return [turn.actor, ...told.flatMap(({ negative, stems }) => [negative, ...stems])].sort().join();
}

/** The person this memory mostly listens to, as far as these turns show. */
function mainSpeaker(turns: Turn[], voiceOf: VoiceOf): string | undefined {
  const counts = new Map<string, number>();
  for (const turn of turns)
    if (voiceOf(turn) === 'person') counts.set(turn.actor, (counts.get(turn.actor) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** Reads the turns of a scope up to a time, and knows all that it has read, also what may not be shown. */
function turnReader(
  store: ContextStore,
  scope: MemoryScope,
  mayShow: (turn: Turn) => boolean,
  asOf?: number,
) {
  const known = new Map<number, Turn>();
  const keep = (turns: Turn[]): Turn[] =>
    turns
      .filter((turn) => asOf == null || turn.created_at <= asOf)
      .map((turn) => {
        if (!known.has(turn.id)) known.set(turn.id, turn);
        return known.get(turn.id)!;
      });
  return {
    known,
    mayShow,
    find: async (groups: string[][], limit = LOOKUP_LIMIT, role?: Turn['role']): Promise<Turn[]> =>
      keep(await store.findTurnsByWords!(scope, { groups, limit, endAt: asOf, role })).filter(
        mayShow,
      ),
    told: async (ids: number[]): Promise<Turn[]> => {
      const turns = await Promise.all(ids.map((id) => store.getTurnById?.(id)));
      const ours = turns.flatMap((turn) => (turn && matchesScope(turn, scope) ? turn : []));
      return keep(ours).filter(mayShow);
    },
    beside: async (turn: Turn, turns: number): Promise<Turn[]> =>
      keep((await store.getTurnsBeside?.(scope, turn, turns)) ?? []),
  };
}
type TurnReader = ReturnType<typeof turnReader>;

/**
 * What speakers next say to take an answer back, and what people say later of its value. In what
 * the speaker asked about says, the value alone tells what it is about.
 */
async function correctionsOf(
  answers: Candidate[],
  { find, beside, mayShow }: TurnReader,
  asked: Set<string>,
  speaker?: string,
): Promise<Candidate[]> {
  const values = answers.map((one) => tellingWords(textOf(wantedIn(one)), asked));
  const words = [...new Set(values.flat())];
  const [found, following] = await Promise.all([
    Promise.all(words.map((word) => find([formsOf(word)], SELDOM + 1, 'user'))),
    Promise.all(answers.map(({ turn }) => beside(turn, NEXT_TURNS))),
  ]);
  const naming = [...new Set(found.filter(({ length }) => length <= SELDOM).flat())];
  return answers.flatMap(({ turn, score, isWanted }, i) => {
    const value = new Set(values[i].map(stemOf));
    const next = following[i].find((other) => other.actor === turn.actor && mayShow(other));
    const later = naming.filter((other) => newerFirst(other, turn) < 0);
    const corrects = (other: Turn, { tells, text, stems, negative }: Said): boolean =>
      tells &&
      ((other === next && TAKES_BACK.test(text)) ||
        (later.includes(other) &&
          count(stems, value) > 0 &&
          (other.actor === speaker || negative || TAKES_BACK.test(text) || CHANGES.test(text))));
    return [...(next ? [next] : []), ...later]
      .filter((other) => saidIn(other).some((said) => corrects(other, said)))
      .flatMap((other) =>
        candidate(other, 'later', score, (said) => isWanted(said) || corrects(other, said)),
      );
  });
}

/**
 * What must not be shown: the words that a ruling names, a reply to them, and what gives the same
 * answer in other words, unless a person said it after the ruling.
 */
async function takenBack(
  store: ContextStore,
  scope: MemoryScope,
  candidates: Candidate[],
  { known, beside }: TurnReader,
  asked: Set<string>,
  voiceOf: VoiceOf,
): Promise<(turn: Turn, said: Said) => boolean> {
  const repliedTo = new Map<Turn, Turn | undefined>();
  for (const { turn } of candidates.filter(({ turn }) => isAgent(turn)))
    repliedTo.set(
      turn,
      (await beside(turn, -NEXT_TURNS)).find((other) => !isAgent(other)),
    );
  const gone = await omittedFrom(store, [...repliedTo.keys()], voiceOf);
  const claims = candidates.flatMap((one) => shownOf(one)).flatMap(claimsIn).flatMap(claimKeys);
  const ids = [...known.keys()];
  const [rulings, unexplained]: [BeliefRuling[], Withdrawal[]] = await Promise.all([
    rulingsOn(store, scope, [...ids.map((id) => `turn:${id}`), ...claims]),
    retiredUnexplained(store, scope, ids),
  ]);
  const withdrawals = [...rulings, ...unexplained];
  const withdrawn = (withdrawals.length > 0 ? [...known.values()] : []).flatMap((turn) =>
    saidIn(turn).flatMap((said) => {
      const ruling = withdrawalOf({ turnId: turn.id, ...said }, withdrawals);
      return ruling ? [{ said, until: ruling.ruled_at, gives: givesAway(said, asked) }] : [];
    }),
  );
  return (turn, one) => {
    const isOlder = (time: number): boolean => isAgent(turn) || turn.created_at <= time;
    const source = repliedTo.get(turn);
    return (
      gone.get(turn)?.some(({ start, end }) => start < one.end && end > one.start) ||
      (source !== undefined && withdrawalOf({ turnId: source.id }, withdrawals) !== undefined) ||
      withdrawn.some(
        ({ said, until, gives }) => said === one || (isOlder(until) && gives(one, isAgent(turn))),
      ) ||
      rulings.some(
        (ruling) =>
          rank(ruling.by_voice) >= rank(voiceOf(turn)) &&
          isOlder(ruling.ruled_at) && claimsIn(one).some((claim) => denies(ruling, claim)),
      )
    );
  };
}

/**
 * Finds what was said in the words of the question, rare words counting more, the latest first
 * among equals. An agent is heard only where it says more on the question than any person did.
 */
export async function recallStatements(
  store: ContextStore,
  scope: MemoryScope,
  input: RecallInput,
): Promise<ContextRecall | undefined> {
  // Without the rulings nobody could tell what was taken back.
  if (!store.findTurnsByWords || !store.findRulings) return undefined;
  const { query, asOf, pinnedIds, tokenEstimator, onlyTurnIds, voiceOf = voiceOfRole } = input;
  const question = flat(query);
  const mayShow = ({ id, content }: Turn): boolean =>
    (!onlyTurnIds || onlyTurnIds.has(id)) && flat(content) !== question;
  const reader = turnReader(store, scope, mayShow, asOf);
  const byStem = new Map<string, string>();
  for (const word of tokenizeSearch(query))
    if (!isStopWord(word) && !byStem.has(stemOf(word))) byStem.set(stemOf(word), word);
  const words = [...byStem].sort((a, b) => b[1].length - a[1].length).slice(0, MAX_WORDS);
  const asked = new Set(words.map(([stem]) => stem));
  const names = new Set(namesOf(query).flatMap(tokenizeSearch).map(stemOf));
  const isName = (stem: string): boolean => names.has(stem) && asked.has(stem);
  const namesNobody = !words.some(([stem]) => isName(stem));
  const aboutOneself = namesNobody && !FIRST_PERSON.test(query) ? [] : WORDS_ABOUT_ONESELF;
  const [owned, lists] = await Promise.all([
    Promise.all(aboutOneself.map((groups) => reader.find(groups, LOOKUP_LIMIT / 2, 'user'))),
    Promise.all(words.map(([, word]) => reader.find([formsOf(word)]))),
  ]);
  const own = [...new Set(owned.flat())].sort(newerFirst);
  const texts = [...input.knowledge.map(({ fact }) => fact), ...input.beside];
  const held = lists.some((list) => list.length === 0)
    ? texts.filter((text) => flat(text) !== question).map(spelled)
    : [];
  const unknown = words.flatMap(([stem, word], i) =>
    lists[i].length > 0 || held.some((text) => text.includes(spelled(word)))
      ? []
      : { stem, word, i },
  );
  // A name one letter off is somebody else's.
  const slips = unknown
    .map(({ stem, word, i }) => ({ word, i, near: new Set(isName(stem) ? [] : nearMisses(word)) }))
    .filter(({ near }) => near.size > 0)
    .slice(0, MOST_SLIPS);
  await Promise.all(
    slips.map(async ({ i, near }) => {
      lists[i] = await reader.find([[...near]]);
      for (const word of lists[i].flatMap(({ content }) => tokenizeSearch(content)))
        if (near.has(word)) asked.add(stemOf(word));
    }),
  );

  const scores = new Map<Turn, number>();
  for (const list of lists)
    for (const turn of list)
      scores.set(turn, (scores.get(turn) ?? 0) + Math.log(1 + LOOKUP_LIMIT / list.length));
  const naming = new Set(lists.filter((_, i) => isName(words[i][0])).flat());
  const bearing = [...scores].filter(([turn]) => naming.size === 0 || naming.has(turn));
  const isAsked = ({ stems }: Said): boolean => count(stems, asked) > 0;
  const onQuestion = (isWanted: Candidate['isWanted']): Candidate[] =>
    bearing.flatMap(([turn, score]) =>
      candidate(turn, 'question', score, (said) => isAsked(said) && isWanted(said)),
    );
  const matching = onQuestion(({ tells }) => tells).sort(bestFirst);
  const isNews = (name: string): boolean => !asked.has(name);
  // A question counts if its speaker goes on to tell something, a request by itself.
  const asks = onQuestion((said) => !said.tells && said.names.some(isNews)).filter(
    (one) =>
      !isAgent(one.turn) &&
      (shownOf(one).length > wantedIn(one).length || ASKS_TO_DO.test(textOf(wantedIn(one)))),
  );
  const best = matching.find(({ turn }) => !isAgent(turn))?.score ?? 0;
  const answers = matching.filter(
    ({ turn, score }, i) => !isAgent(turn) || (score > best && i < FOLLOWED_UP),
  );

  const speaker = namesNobody
    ? mainSpeaker(own, voiceOf)
    : own.find(({ actor }) => wordsOf(actor).some((word) => isName(stemOf(word))))?.actor;
  const aboutSpeaker = own
    .filter(({ actor }) => actor === speaker)
    .flatMap((turn) =>
      candidate(turn, 'about_speaker', 0, (said) => said.settles && ABOUT_ONESELF.test(said.text)),
    );

  const told = (await reader.told(input.toldTurnIds ?? [])).flatMap((turn) => {
    const bears = (said: Said): boolean => said.tells && isAsked(said);
    const isWanted = saidIn(turn).some(bears) ? bears : ({ tells }: Said) => tells;
    return candidate(turn, 'question', best, isWanted);
  });
  const followed = [...told, ...answers.slice(0, FOLLOWED_UP)];
  const later = await correctionsOf(followed, reader, asked, speaker);
  // One of each in turn, for nobody can say which of the two holds the answer.
  const inTurn = [...later, ...answers]
    .sort(bestFirst)
    .flatMap((one, i) => [one, ...aboutSpeaker.slice(i, i + 1)]);
  // Repeats take no place of their own, but stay: the latest counts, unless it was taken back.
  const alike = new Map<string, Candidate[]>();
  const requests = asks.sort(bestFirst).slice(0, MOST_REQUESTS);
  for (const one of [...told, ...inTurn, ...aboutSpeaker, ...requests]) {
    const key = gist(one, shownOf(one));
    alike.set(key, [...(alike.get(key) ?? []), one]);
  }
  const queue = [...alike.values()]
    .slice(0, MOST_SHOWN)
    .flatMap((same) => same.sort((a, b) => newerFirst(a.turn, b.turn)));
  const isTakenBack = await takenBack(store, scope, queue, reader, asked, voiceOf);

  const statements: RecalledStatement[] = [];
  const seen = new Set<Turn | string>();
  let used = 0;
  for (const one of queue) {
    const { turn, reason } = one;
    const open = saidIn(turn).filter((said) => !isTakenBack(turn, said));
    const shown = shownOf(one, open);
    const again = gist(one, shown);
    if (shown.length === 0 || seen.has(turn) || seen.has(again)) continue;
    seen.add(turn).add(again);
    const statement: RecalledStatement = {
      turnId: turn.id,
      sessionId: turn.session_id,
      knowledgeIds: [],
      speaker: isAgent(turn) ? 'assistant' : flat(turn.actor),
      role: turn.role,
      saidAt: turn.created_at,
      text: saidIn(turn)
        .map((said) => (shown.includes(said) ? said.text : '...'))
        .filter((text, i, texts) => text !== '...' || texts[i - 1] !== '...')
        .join(' '),
      reason,
    };
    const tokens = tokenEstimator(formatStatement(statement));
    if (used + tokens > input.maxTokens) continue;
    used += tokens;
    statements.push(statement);
  }
  statements.sort((a, b) => a.saidAt - b.saidAt || a.turnId - b.turnId);

  const shownWords = [...new Set(statements.flatMap(({ text }) => tokenizeSearch(text)))];
  const bears = bearsOn(query);
  const leftOutKnowledgeIds: number[] = [];
  for (const fact of input.knowledge) {
    const text = flat(fact.fact);
    const turns = turnsBehind(fact);
    if (turns.length > 0 && matchesScope(fact, scope) && !pinnedIds.has(fact.id) && !bears(text))
      leftOutKnowledgeIds.push(fact.id);
    const times = turns.map((id) => reader.known.get(id)?.created_at ?? Infinity);
    const toldAt = turns.length > 0 ? Math.max(...times) : fact.created_at;
    // Told later than the same sentence, it is the latest word and keeps its own date.
    const isSame = ({ turnId, role, saidAt }: RecalledStatement): boolean =>
      role !== 'assistant' &&
      toldAt <= saidAt &&
      saidIn(reader.known.get(turnId)!).some((said) => said.text === text);
    const source = statements.find(
      (one) => one.text.includes(text) && (turns.includes(one.turnId) || isSame(one)),
    );
    source?.knowledgeIds.push(fact.id);
  }
  return {
    question: query,
    statements,
    neverMentioned: unknown.filter(({ stem }) => isName(stem)).map(({ word }) => word),
    readAs: slips
      .map(({ word, near }) => ({ word, as: shownWords.filter((other) => near.has(other)) }))
      .filter(({ as }) => as.length > 0),
    leftOutKnowledgeIds,
    tokenEstimate: used,
  };
}

export function formatStatement({ saidAt, speaker, text }: RecalledStatement): string {
  const date = new Date(saidAt * 1000).toISOString().slice(0, 10);
  return `- [${date}] ${speaker}: ${text}`;
}
