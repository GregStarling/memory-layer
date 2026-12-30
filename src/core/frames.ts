/**
 * When a later statement takes the place of an earlier one.
 *
 * Two statements meet where they say the same but for one value: "Priya leads the mobile team" and
 * "Marcus leads the mobile team now". The later one replaces the earlier if only one value can stand
 * in that place, or if there can be one at a time and either says that it is so now. Which places
 * those are is listed, never told from the form of a word: after "Dana is fluent in French now" or
 * "Rex is my dog" nobody knows about her German or the other dog, and both stand. A replacement that
 * is missed leaves both to be read, a false one hides what is true.
 */
import { isStopWord, stemOf, wordsOf } from '../adapters/shared/index.js';
import {
  allowsSeveral,
  clausesOf,
  isAnswer,
  isLimited,
  isNegative,
  isPronoun,
  kindOf,
  oneLine,
  readChange,
  toolGroupOf,
  valueGoneIn,
} from './claims/statements.js';

/** What the later of two statements means for the earlier one. */
export type Bearing = 'replaces' | 'questions' | null;

interface Place {
  value: string;
  /** The other words with a gap where the value stands. For who is or does something, in any order. */
  around: string;
  role: 'subject' | 'is' | 'at' | 'object';
  /** Only one value can stand here. */
  isOnly: boolean;
  /** One value stands here at a time. */
  isCurrent: boolean;
  /** To find other statements with the same place. */
  words: string[];
  /** Nothing is said but what somebody does with the value: "We deploy to eu-west". */
  isAll: boolean;
}

/** What a statement says, read once however many others it is held against. */
export interface Frames {
  clauses: Clause[];
  /** Holds only for a while, or beside others. */
  isLimited: boolean;
  /** Says that it is so now. */
  isNow: boolean;
  /** The value that it says is gone, and the change that it tells of. */
  gone: string | null;
  change: ReturnType<typeof readChange>;
  roots: string[];
  first: string;
}

interface Clause {
  subject: string[];
  roots: Set<string>;
  places: Place[];
}

const PREPOSITION =
  /^(?:at|in|on|by|to|from|with|for|of|under|into|behind|after|before|between|near|as|about|over|through)$/i;
/** One is in charge of a thing at a time. Many may know, like, use or own it. */
const LEADS = /^(?:lead|head|chair|run|manage|handle)s?$/i;
/**
 * A relation and the kind of its value, where one value stands at a time: where a thing is kept,
 * when it is due, when a day begins. It may be sold, approved or closed at many places and times.
 */
const ONE_AT_A_TIME = new RegExp(
  oneLine`
    ^(?:(?:hosted|located|based|stored|housed|parked|scheduled|due) (?:at|in|on|under|behind|near) |
    (?:scheduled|due) for (?:day|date|time)$|is [a-z]+ (?:date|time)$|
    (?:starts|begins|opens|closes|ends|finishes) at time$|[a-z]+ (?!in )[a-z]+ amount$|
    (?:lives?|resides?) (?:at|in|on|under|behind|near) name$|reports? to name$|
    (?:led|headed|chaired|run|managed|handled) by name$)
  `,
  'i',
);
/** What takes a number takes one: "requires two approvals", but "sells two sizes". */
const COUNTS = /^(?:requires?|ha(?:s|ve)|costs?|takes?|needs?|lasts?|allows?)$/i;
const DEFINITE = /^(?:the|my|our)$/i;
const INDEFINITE = /^(?:an?|one|some)$/i;
const ARTICLE = /^(?:the|an?|my|our|your|his|her|their|its|every|each)$/i;
const BE = /^(?:is|are)$/i;
const AUXILIARY = /^(?:is|are|was|were|has|have|had|does|do|did|must|can|may|will)$/i;
const PAST = /^(?:was|were|had|did|\p{L}+ed)$/iu;
const NOW =
  /\b(?:now|nowadays|today|currently|instead|again|these days|from (?:now|today)|no longer|anymore|new)\b/i;
/** Says when and not what. "Is called Berta" says what "is Berta" does. */
const ASIDE = new RegExp(
  oneLine`
    \b(?:from (?:now|today)(?: on)?|as of (?:now|today)|these days|now|nowadays|today|currently|
    again|instead(?! of)|already|still|just)\b|(?<=\b(?:is|are) )(?:called|named)\b|
    \b(?:instead of|rather than) .*$
  `,
  'gi',
);
const CHANGES = new Set([
  ...['move', 'switch', 'chang', 'change', 'migrat', 'migrate', 'replac', 'replace', 'swap'],
  ...['go', 'went', 'take', 'took', 'taken', 'over', 'long', 'anymor', 'instead'],
]);

/** "Owner", "owns" and "owned" have one root, and so have "lead" and "led". */
function rootOf(word: string): string {
  const root = word === 'led' ? 'lead' : stemOf(word.toLowerCase());
  return root.length > 4 && /[eo]r$/.test(root) ? rootOf(root.slice(0, -2)) : root;
}

/** "Friday" comes again each week, "4 May" does not. */
function measureOf(value: string): 'name' | 'day' | 'date' | 'time' | 'amount' {
  const kind = kindOf(value);
  if (kind === 'date') return /\d/.test(value) ? 'date' : 'day';
  if (kind === 'name') return 'name';
  return /^amount:(?:[ap]m)?$/.test(kind) ? 'time' : 'amount';
}

const isContent = (word: string) =>
  !isStopWord(word.toLowerCase()) && !PREPOSITION.test(word) && !ARTICLE.test(word);
const rootsOf = (words: string[]): string[] =>
  words
    .filter((word) => isContent(word) || /^(?:my|our)$/i.test(word))
    .flatMap(wordsOf)
    .map(rootOf);

/** Where the subject ends. */
function verbAt(words: string[]): number {
  if (isPronoun(words[0])) return 1;
  const preposition = words.findIndex((word) => PREPOSITION.test(word));
  const auxiliary = words.findIndex((word, i) => i > 0 && AUXILIARY.test(word));
  const verb = words.findIndex(
    (word, i) =>
      i > 0 &&
      /^(?:\p{Ll}+(?:[^s\P{L}]s|ed)|took|chose)$/u.test(word) &&
      !ARTICLE.test(words[i - 1]),
  );
  if (verb > 0 && (auxiliary < 0 || verb < auxiliary) && (preposition < 0 || verb < preposition))
    return verb;
  return auxiliary;
}

function readClause(text: string): Clause {
  const words = text.replace(ASIDE, ' ').match(/[\p{L}\p{N}$€£][^\s,;!?]*/gu) ?? [];
  const verb = words.length > 0 ? verbAt(words) : -1;
  const subject = words.slice(0, Math.max(0, verb));
  const [first = '', last = ''] = [subject[0], subject.at(-1)];
  const isBe = verb > 0 && BE.test(words[verb]);
  // "The front door code", "catalog language", but not "Dana Smith"
  const isDefinite =
    DEFINITE.test(first) ||
    (!INDEFINITE.test(first) && subject.length > 1 && /^\p{Ll}/u.test(last));
  // "Wolves live in Poland", "backups are stored in Dublin" and "a van is parked in bay 2" speak of many.
  const isOne =
    !INDEFINITE.test(first) && (/^(?:i|we)$/i.test(first) || /s$/.test(words[verb] ?? ''));
  const places: Place[] = [];

  /** The word for the relation has other forms: "led by", "the leader of". */
  const isRelation = (word: string) =>
    word === words[verb] || rootOf(word) !== stemOf(word.toLowerCase());

  function add(
    from: number,
    to: number,
    place: Pick<Place, 'role' | 'isOnly' | 'isCurrent'>,
  ): void {
    const value = words
      .slice(from, to)
      .join(' ')
      .replace(/[.:]+$/, '');
    if (to - from > 4 || isPronoun(value)) return;
    // "The owner is Dutch" does not say who it is.
    const isOnly = place.isOnly && isAnswer(value);
    const before = words[from - 1] ?? '';
    const others = [...words.slice(0, from), ...words.slice(to)];
    const gap = [...words.slice(0, from), '_', ...words.slice(to)];
    const told = others.filter((word) => isContent(word) && !CHANGES.has(rootOf(word)));
    const isWho =
      place.role === 'subject' || (place.role === 'is' && isDefinite) || /^by$/i.test(before);
    const around = isWho
      ? rootsOf(others).sort()
      : gap.filter((word) => !ARTICLE.test(word)).map(rootOf);
    places.push({
      ...place,
      isOnly,
      isCurrent: isOnly || place.isCurrent,
      value,
      around: [...(INDEFINITE.test(before) ? ['a'] : []), ...around].join(' '),
      words: isWho && !told.every(isRelation) ? told.filter((word) => !isRelation(word)) : told,
      isAll: others.every((word) => !isContent(word) || word === words[verb]),
    });
  }

  if (subject.length > 0 && !ARTICLE.test(first)) {
    const [next = '', then = ''] = words.slice(verb + 1);
    const does = isBe ? next.replace(/(?:(n)n)?ing$/, '$1') : words[verb];
    const what = isBe ? then : next;
    // "Leads design", "runs Linux" and "handles stress well" may be said of many.
    const isCurrent = LEADS.test(does) && DEFINITE.test(what);
    add(0, verb, { role: 'subject', isOnly: isBe && /^the$/i.test(next), isCurrent });
  }
  const isGap = (i: number) => PREPOSITION.test(words[i]) || ARTICLE.test(words[i]);
  for (let from = verb + 1, to; verb > 0 && from < words.length; from = to) {
    to = from + 1;
    if (isGap(from)) continue;
    while (to < words.length && !isGap(to)) to += 1;
    const measure = measureOf(words.slice(from, to).join(' '));
    const article = ARTICLE.test(words[from - 1]) ? words[from - 1] : '';
    const isKind = INDEFINITE.test(article) && measure === 'name';
    const before = from - (article ? 2 : 1);
    if (PREPOSITION.test(words[before])) {
      const relation = `${words[before - 1]} ${words[before]} ${measure}`;
      const isCurrent = (isOne || measure === 'amount') && ONE_AT_A_TIME.test(relation);
      if (!isKind) add(from, to, { role: 'at', isOnly: false, isCurrent });
    } else if (isBe && before === verb) {
      const isOnly = isOne && !isKind && (measure !== 'name' || (isDefinite && !allowsSeveral(subject.join(' '))));
      if (to === words.length) add(from, to, { role: 'is', isOnly, isCurrent: false });
    } else {
      const [next = '', then = ''] = words.slice(to);
      const isUsed = /^(?:uses?|prefers?) as (?:the|my|our)$/i.test(
        `${words[verb]} ${next} ${then}`,
      );
      const isCurrent = isUsed || (measure === 'amount' && COUNTS.test(words[verb]));
      add(from, to, { role: 'object', isOnly: false, isCurrent });
    }
  }
  return {
    subject: rootsOf(subject).length > 0 ? rootsOf(subject) : [first.toLowerCase()],
    roots: new Set(rootsOf(words)),
    // An event of the past holds no place.
    places: PAST.test(words[verb]) ? [] : places,
  };
}

export function readFrames(text: string): Frames {
  const clauses = clausesOf(text);
  const words = wordsOf(clauses.join(' '));
  return {
    clauses: clauses.filter((clause) => !isNegative(clause)).map(readClause),
    isLimited: isLimited(text),
    isNow: NOW.test(text),
    gone: valueGoneIn(text),
    change: readChange(text),
    roots: rootsOf(words),
    first: words[0] ?? '',
  };
}

const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
const isSameTool = (one: string, other: string) =>
  toolGroupOf(one) !== undefined && toolGroupOf(one) === toolGroupOf(other);

/** What it means for one claim that another gives the same place another value. */
function meet(held: Place, said: Place, isNow: boolean): Bearing {
  const { value, around } = held;
  if (around !== said.around || same(value, said.value)) return null;
  if (kindOf(value) !== kindOf(said.value)) return null;
  // "Reports to Ann" and "reports to the board" may both be so.
  const isAlike = isAnswer(value) === isAnswer(said.value);
  const isCurrent = held.isCurrent && said.isCurrent && isAlike;
  if ((held.isOnly && said.isOnly) || (isCurrent && isNow)) return 'replaces';
  return isCurrent || isNow ? 'questions' : null;
}

/** "The meeting has moved to Room 9", after "The meeting is in Room 4". */
function movesOn({ subject, places }: Clause, { change }: Frames): boolean {
  if (!change || change.about || change.old) return false;
  const { value } = change;
  const [first, last] = [value.split(' ')[0], value.split(' ').at(-1)];
  const isAlike = (held: string) =>
    kindOf(held) === kindOf(value) &&
    (kindOf(held) !== 'name' ||
      isSameTool(held, value) ||
      held.split(' ')[0] === first ||
      held.split(' ').at(-1) === last);
  return (
    rootsOf(change.subject.split(' ')).join(' ') === subject.join(' ') &&
    places.some(({ role, value: held }) => role !== 'subject' && isAlike(held))
  );
}

/**
 * Whether the later statement says that the value is gone, and is about nothing else than the
 * earlier one: "Marcus takes over the mobile team from Priya", after "Priya leads the mobile team".
 */
function isEnded({ subject, roots, places }: Clause, later: Frames): boolean {
  const { gone, change } = later;
  const held = places.find(({ value }) => gone !== null && same(value, gone));
  if (!held || (held.role === 'object' && !roots.has('use'))) return false;
  const old = rootsOf(gone!.split(' '));
  const about = later.roots.filter((root) => !CHANGES.has(root) && !old.includes(root));
  const rest = about.filter((root) => !roots.has(root));
  const values = later.clauses.flatMap((one) => one.places.map(({ value }) => value));
  const isTold = [change?.value ?? '', ...values].some((value) => {
    const given = rootsOf(value.split(' '));
    return rest.every((root) => given.includes(root));
  });
  const isOwn =
    isPronoun(subject[0]) && subject[0] === later.first && (held.isAll || held.isCurrent);
  return isTold && (about.length > rest.length || isOwn);
}

/** What the later of two plain statements of people means for the earlier one. */
export function bearingOf(earlier: Frames, later: Frames): Bearing {
  if (earlier.isLimited || later.isLimited) return null;
  const isNow = earlier.isNow || later.isNow;
  const said = later.clauses.flatMap(({ places }) => places);
  const found = earlier.clauses.flatMap((held): Bearing[] =>
    isEnded(held, later) || movesOn(held, later)
      ? ['replaces']
      : held.places.flatMap((place) => said.map((other) => meet(place, other, isNow))),
  );
  // Of a sentence that says several things the others still hold.
  if (found.includes('replaces') && earlier.clauses.length === 1) return 'replaces';
  return found.some(Boolean) ? 'questions' : null;
}

/**
 * By which words to look for the statements that this one may replace. Where many values can stand
 * nothing is looked for: each search costs more the more is known.
 */
export const wordsAround = (frames: Frames): Set<string> =>
  new Set([
    frames.gone ?? '',
    frames.change?.subject ?? '',
    ...frames.clauses
      .flatMap(({ places }) => places)
      .filter(({ isCurrent }) => isCurrent)
      .map(({ words }) => words.slice(0, 4).join(' ')),
  ]);
