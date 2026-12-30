/**
 * What a turn states: who says it, how it is meant, and where the statement ends.
 *
 * A statement keeps the words as they were said. An answer stays with its question, and a
 * sentence that leans on the one before it stays with that one, so none loses what it is
 * about. Where a sentence names a subject and one of its attributes ("the owner of Beacon is
 * Mina"), the reading says so. Where it does not, it claims nothing about a slot.
 */
import type { Stance, Voice } from '../../contracts/statement.js';
import type { FactType, Turn } from '../../contracts/types.js';
import { contentStems } from '../../adapters/shared/index.js';

/** A pattern written over several lines, as one. */
export const oneLine = (parts: TemplateStringsArray, ...values: string[]) =>
  String.raw(parts, ...values).replace(/\n\s*/g, '');
const wide = (parts: TemplateStringsArray, ...values: string[]): RegExp =>
  new RegExp(oneLine(parts, ...values), 'i');

export type DomainGroups = Record<string, string[]>;

/** What a sentence says about what. @experimental */
export interface StatementClaim {
  /** `user`, `we`, or the name of the thing as said, in lower case and without its article. */
  subject: string;
  attribute: string;
  value: string;
  negated: boolean;
  /** The attribute holds one value at a time, so another value replaces this one. */
  exclusive: boolean;
}

/** How a statement was read. @experimental */
export interface StatementReading {
  /** The words exactly as they stand in the source at `start`..`end`. */
  text: string;
  start: number;
  end: number;
  stance: Stance;
  negative: boolean;
  /** Nothing in it was left unread, so it may be believed, and may replace what was believed. */
  whole: boolean;
  claim: StatementClaim | null;
  /** A value the statement says no longer holds. */
  replaces: string | null;
  factType: FactType;
}

/** A statement with the turns in which it was said, first to last. */
export interface SaidStatement<T extends Utterance = Utterance> extends StatementReading {
  turns: T[];
  /** Before the name of an agent was put in front of its words. */
  source: string;
}

/** What reading needs to know of a turn. */
export type Utterance = Pick<Turn, 'role' | 'actor' | 'content'>;

/** Whose voice a turn is heard in. A host that knows more than the role says so. */
export type VoiceOf = (turn: Utterance) => Voice;

/** By the role alone, never by a name: a caller without a configured voice speaks as a person. */
export const voiceOfRole: VoiceOf = ({ role }) =>
  role === 'assistant' ? 'model' : role === 'system' ? 'operator' : 'person';

/** Whether somebody of this voice can settle something by saying it. */
export const isTestimony = (voice: Voice) =>
  voice === 'person' || voice === 'operator';

export const DOMAIN_GROUPS: DomainGroups = {
  theme: ['dark', 'light'],
  editor: ['vim', 'neovim', 'emacs', 'vscode', 'cursor'],
  language: ['typescript', 'javascript', 'python', 'rust', 'go', 'java'],
  database: ['sqlite', 'postgres', 'postgresql', 'mysql', 'mongodb', 'redis', 'dynamodb'],
  deployment: [
    'local',
    'cloud',
    'hosted',
    'onprem',
    'on-prem',
    'staging',
    'production',
    'deploy',
  ],
  framework: [
    'react',
    'nextjs',
    'next',
    'vue',
    'svelte',
    'express',
    'fastify',
    'django',
    'flask',
  ],
  testing: ['vitest', 'jest', 'pytest', 'playwright', 'cypress'],
  packaging: ['npm', 'pnpm', 'yarn', 'docker', 'container'],
  style: ['tailwind', 'eslint', 'prettier', 'biome'],
  version_control: ['git', 'github', 'gitlab'],
  os: ['linux', 'macos', 'windows', 'ubuntu'],
};

// ---------------------------------------------------------------------------
// Sentences

export interface Sentence {
  text: string;
  start: number;
  end: number;
}

const ABBREVIATION = wide`
  (?:\b(?:e\.g|i\.e|etc|vs|approx|no|mr|mrs|ms|dr|st|inc|ltd|jan|feb|mar|apr|jun|jul|aug|sep|sept|
  oct|nov|dec)|\b[A-Z])\.$
`;

/** After these comes a name, capital or not. */
const TITLE =
  /(?:^|[\s(])(?:Dr|Mr|Mrs|Ms|Prof|St|Mt|Capt|Gen|Sen|Rev|e\.g|i\.e|vs)\.$|(?:^|\s(?!an?\s)\p{Ll}+\s)\p{Lu}\.$/u;

/** "Quick update on Theo.", "I was wrong about Kestrel.": what comes next is about that. */
const OPENS = oneLine`
  (?:(?:sorry,? )?(?:i|we) (?:was|were|mixed|got|made)\b[^.:,]*? |(?:an? )?(?:[a-z-]+ )?(?:update|
  correction|change|news|note|fix|word) )?(?:about|on|for|regarding)\s
`;
const OPENING = new RegExp(`^${OPENS}[^.:,]+\\.$`, 'i');
/** "Earlier I said my editor was Vim. That was a mistake." */
const SAID_BEFORE = wide`
  ^(?:(?:earlier|before|yesterday),? )?i (?:said|told you|wrote)\b[^.]+\.(?: (?:that|this|it|
  i)(?:'s| is| was) [^.]+\.)?$
`;

/** Whether a sentence is only understood with the next one. */
const opens = (sentence: string, next: string) =>
  (OPENING.test(sentence) && /^\s+(?:the|its|his|her|their)\s/i.test(next)) ||
  (SAID_BEFORE.test(sentence) && /^\s+(?:that|this|it|i)(?:['’]s| is| was)\s/i.test(next));

/** Sentences with their exact place in the text. A dot inside `Node.js` or `3.5` ends nothing. */
export function splitSentences(text: string): Sentence[] {
  const sentences: Sentence[] = [];
  let from = 0;
  const push = (to: number): void => {
    const raw = text.slice(from, to);
    const trimmed = raw.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '');
    if (/[\p{L}\p{N}]/u.test(trimmed)) {
      const start = from + raw.lastIndexOf(trimmed);
      sentences.push({ text: trimmed, start, end: start + trimmed.length });
    }
    from = to;
  };
  for (const match of text.matchAll(/[.!?…]+["'”’)\]]*(?=\s|$)|\n+/g)) {
    const to = match.index + match[0].length;
    if (
      match[0] === '.' &&
      TITLE.test(text.slice(from, to)) &&
      /^ +\p{Lu}/u.test(text.slice(to))
    )
      continue;
    if (
      match[0] === '.' &&
      ABBREVIATION.test(text.slice(from, to)) &&
      /^\s+[\p{Ll}\p{N}]/u.test(text.slice(to))
    )
      continue;
    if (opens(text.slice(from, to).trim(), text.slice(to))) continue;
    push(to);
  }
  push(text.length);
  return sentences;
}

// ---------------------------------------------------------------------------
// Stance: how the sentence is meant

const REPORTING =
  'say|says|said|saying|claims?|claimed|thinks?|thought|believes?|believed|suggests?|suggested|' +
  'insists?|insisted|argues?|argued|reckons?|reckoned|mentions?|mentioned|(?<!\\ba\\s)reports?(?! to)|reported|' +
  'told|tells|heard|proposes?|proposed|swears?|swore|recommends?|recommended|announced|wrote|' +
  'writes|promis(?:es|ed)|assur(?:es|ed)|telling';
const FIRST_PERSON_REPORT = new RegExp(
  `\\b(?:i|we|i have|we have|i just|i already)\\s+(?:${REPORTING})\\b`,
  'gi',
);
/** "all reports" and "the claims" are things, not something said. */
const ATTRIBUTED = new RegExp(
  oneLine`
    (?<!\b(?:the|all|any|no|my|our|your|these|those|of)\s)\b(?:${REPORTING})\b|\b(?:according to|
    under the impression|rumou?r|word is|supposedly|allegedly|reportedly|apparently)\b
  `,
  'i',
);
const OPINION = wide`
  \b(?:i|we)\s+(?:(?:just|really|kind of|sort of|do not|did not|would|never|no longer|
  also)\s+)*(?:think|thought|guess|suppose|suspect|believe|assume|feel like|doubt|wonder|heard|
  hope|wish|bet|reckon|expect|figure|dream(?:t|ed)?)\b
`;
const HEDGED = wide`
  \b(?:maybe|perhaps|possibly|probably|presumably|might|could|likely|unlikely|unsure|uncertain|
  unclear|undecided|tentative(?:ly)?|wondering|inclined|considering|contemplating|thinking (?:of|
  about)|toying|leaning|i suppose|tempted|debating|not (?:yet )?(?:sure|certain|decided|settled|
  final)|no idea|(?:my|a|just a|only a) guess|some ?day|one day|at some point|eventually|seems?|
  in theory|nothing (?:is|has been) (?:decided|settled|final)|open question|up in the air|
  would be (?:nice|good|great|better))\b
`;
const MODAL_MAY = /\bmay\b(?!\s+\d)/;
const FUTURE =
  /\b(?:will|shall|going to|plan(?:s|ning)? to|about to|intends? to|hop(?:e|es|ing) to)\b/i;
const FROM_NOW = wide`
  \b(?:from (?:now|today) on(?:wards?)?|as of (?:now|today)|starting (?:now|today)|
  effective immediately|going forward)\b
`;
const CONDITIONAL = wide`
  ^should (?=[^?]+,)|\b(?:if|unless|assuming|(?<!\bi )suppos(?:e|ing)|imagine|pretend|
  provided (?:that)?|in case|in the event|as long as|depending on|depends on (?:whether|how|what)|
  whether|what if|hypothetically|otherwise|would(?! (?:like|love|prefer|rather)\b))\b
`;
const JOKING = wide`
  \b(?:kidding|joking|jk|lol|(?:ha){2,}h?|yeah,? right|oh,? (?:sure|great|yeah|right)|as if|
  sarcasm)\b|(?:^|\s)/s\b|;-?\)
`;
const ASKED = /\?[!?"'”’)\]]*$/;
const INVERTED = wide`
  ^(?:(?:so|and|but|or|ok(?:ay)?|hey|well|also|then)\b,?\s*)*(?:(?:who|what|which|where|when|why|
  how|whose)\s+)?(?:is|are|am|was|were|do|does|did|can|could|should|would|will|has|have|had|may|
  must|shall)\s+(?:i|we|you|he|she|it|they|the|this|that|these|those|there|my|our|your|any|anyone|
  somebody|someone)\b
`;
const ASKING = /^(?:who|why|how come|are you|do you|did you|have you)\b/i;
/** "Does Kestrel use MySQL", asked without a question mark. */
const INVERTED_NAME =
  /^(?:Is|Are|Was|Were|Do|Does|Did|Has|Have|Can|Could|Will|Would)\s+\p{Lu}[\w.-]*\s/u;
const PER_SOMEBODY = /^per\s+(?:\p{Lu}|the\s)/iu;
export const DENIAL_OF =
  /^(?:it is|it's|it’s) (?:false|untrue|not true|not the case) that\s+/i;
const NEGATIVE = wide`
  \b(?:not|never|no longer|cannot|nobody|no one|none|neither|nor|without|avoids?|stop(?:ped)?|
  quit|hates?|dislikes?|refuses?|false|untrue)\b
`;
const NOT_NEGATIVE = /\bnot only\b/gi;
/** "Omar handles payroll now, not Dana" denies nothing of Omar. */
const GONE_AFTER = /, not (?!yet\b|confirmed\b|sure\b)[^,]+$/i;

const CONTRACTIONS: Array<[RegExp, string]> = [
  [/\bcan't\b/gi, 'can not'],
  [/\bcannot\b/gi, 'can not'],
  [/\bwon't\b/gi, 'will not'],
  [/\bshan't\b/gi, 'shall not'],
  [/n't\b/gi, ' not'],
  [/\b(I)'m\b/gi, '$1 am'],
  [/'re\b/gi, ' are'],
  [/'ve\b/gi, ' have'],
  [/'ll\b/gi, ' will'],
  [/\b(I|we|they|you)'d\b/gi, '$1 would'],
  [/\b(it|that|there|here|what|he|she|nothing|who)'s\b/gi, '$1 is'],
  [/\blet's\b/gi, 'let us'],
  [
    /\b(\p{Lu}[\w.-]*)'s(?=\s+(?:now|not|no longer|on|in|at|back|gone|dead|done|moving|moved|using|running|being|been|the|a|an|our|my|led|going|staying|switching|based)\b)/gu,
    '$1 is',
  ],
  [/\bany ?more\b/gi, 'anymore'],
];

/** Same words, one spelling: straight quotes and no contractions. Used for reading, never stored. */
function plain(text: string): string {
  // Parse horizontal space once. All offsets and quotes still refer to the original sentence.
  text = text.replace(/[^\S\r\n]+/g, ' ');
  if (!/['’‘“”]|cannot|gonna|any ?more/i.test(text)) return text;
  return CONTRACTIONS.reduce(
    (result, [pattern, full]) => result.replace(pattern, full),
    text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"'),
  );
}

/** Is anything denied in it? Two sentences that differ in this are never the same sentence. */
export function isNegative(text: string): boolean {
  return NEGATIVE.test(plain(text).replace(NOT_NEGATIVE, ' '));
}

/** What follows these is so, whoever noticed it: "I just realized that", "nobody has documented that". */
const FACTIVE_LEAD = wide`
  ^(?:while [^,;:]{3,60}?,?\s+(?=i\b|we\b))?(?:(?:it )?turns out|(?:i|we)\s+(?:(?:just|also|
  only just|recently)\s+)*(?:notic(?:e|ed)|reali[sz]ed?|discovered|learned|found out|remembered|
  forgot to (?:mention|say|add|tell you|write down)|should (?:mention|add|point out))|(?:nobody|
  no one|i never|we never)\s+(?:has\s+|have\s+)?(?:wrote down|written down|mentioned|documented|
  noted|told you|recorded))\s+(?:that\s+)?(?!to\b)(?=\S+\s+\S)
`;

/** Takes back what was just said, and says nothing else. */
const WITHDRAWS = wide`
  ^(?:(?:never ?mind|scratch|strike|forget|ignore|disregard)(?: (?:that|it|this|me|
  what i (?:just )?said(?! (?:about|on|regarding)\b)))?(?! (?:what|about)\b)|i was wrong|
  i (?:take|took) (?:that|it) back|(?:(?:actually,? )?no,? )?(?:that|this|it) (?:is|was) (?:wrong|not true|not right|false|
  a mistake))(?:[,.!\s]*$)
`;
/** Corrects what was just said, often without naming it: "sorry, make that Tuesday". */
export const TAKES_BACK = wide`
  \b(?:sorry|oops|wait|actually|correction|scratch that|never mind|nevermind|(?:i|we) (?:mean|
  meant)|make (?:that|it)|rather|instead|my mistake|wrong)\b|^no\b
`;
/** Makes sense only together with the sentence before it. */
const LEANS = wide`
  ^(?:it|its|it's|that|that's|this|these|those|they|their|he|his|she|her|there|then|instead|sorry|
  oops|wait|no|nope|yes|yep|not|(?:just |only )?(?:kidding|joking)|scratch that|make that|
  i (?:mean|meant))\b
`;
// A qualification with no claim of its own can reach across a sentence boundary.
// Keep "I think." distinct from "I think the train is late."
const QUALIFIES_LAST = wide`
  ^(?:but )?(?:at least i think so|i (?:think|guess|suppose|believe)(?: so)?|(?:i |it |that )?
  (?:might|could|may) (?:be wrong|be mistaken|be misremembering|have changed(?: since)?)|
  (?:i(?:'m| am) )?not (?:100% |entirely |quite )?(?:sure|certain)|(?:just |only )?my guess|
  (?:that(?:'s| is) )?(?:just |only )?a guess|probably|perhaps|maybe|allegedly|hopefully|
  unconfirmed|unverified|pretty sure|correct me if i(?:'m| am) wrong|(?:i )?need to (?:double[ -])?
  check|do(?:n't| not) quote me on that|take that with a (?:grain|pinch) of salt|
  no idea if that(?:'s| is) still true|this is from memory|according to [^,;:.!?]{1,64})
  (?: though)?[.!…]*$
`;
const QUALIFIES_NEXT = wide`
  ^(?:this is (?:only |just )?(?:a rumou?r|a guess|unverified|from the [^.!?]{1,48})|
  (?:i(?:'m| am) )?not sure about this(?: one)?|(?:purely |just )?a guess(?: on my (?:part|side))?|
  i (?:haven't|have not) checked this|my working assumption is this|(?:unverified|unconfirmed):|
  (?:just )?thinking out loud(?: here)?|take this with a (?:grain|pinch) of salt|
  one possible explanation)[.:!…]*$
`;
// Instructions to transform text or imagine a situation do not endorse its contents.
const MATERIAL = wide`
  ^(?:please )?(?:translat(?:e|ing)|paraphrase|proofread|rewrite|summari[sz]e|fix the grammar|
  write (?:a|an) (?:letter|story|dialogue|email)|let(?:'s| us) (?:play a game|role[ -]?play)|
  pretend|imagine|suppose the following|hypothetical scenario|here is a riddle)\b
`;
const PAUSE = /^wait,? (?:one|a) (?:sec(?:ond)?|minute|moment)[.!…]*$/i;
const AFTERTHOUGHT = /^or\b/i;
const FEW_WORDS = 4;

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

const leans = (sentence: string) =>
  LEANS.test(sentence) || wordCount(sentence) <= FEW_WORDS;

type Manner = Pick<StatementReading, 'stance' | 'negative' | 'whole'>;

/** Asserted or denied outright, by the person who says it. */
export const isFirm = (stance: Stance) =>
  stance === 'asserted' || stance === 'denied';

function mannerOf(sentence: string, before?: Manner): Manner {
  const full = plain(sentence);
  if (QUALIFIES_LAST.test(full) || QUALIFIES_NEXT.test(full)) {
    return { stance: 'hedged', negative: false, whole: false };
  }
  if (WITHDRAWS.test(full)) return { stance: 'withdrawn', negative: false, whole: true };
  const quotes = [...full.matchAll(/"([^"]+)"|(?<=^|\s)'([^']+)'(?=\s|[.,;!?]|$)/g)]
    .map((match) => match[1] ?? match[2] ?? '')
    .filter((quote) => wordCount(quote) >= 3);
  const text = quotes
    .reduce((result, quote) => result.replace(quote, ' '), full)
    .replace(FACTIVE_LEAD, '');
  const told = text.replace(NOT_NEGATIVE, ' ').replace(GONE_AFTER, '');
  const negative = NEGATIVE.test(told) || /^nop?e?\W*$/i.test(text);
  const asks =
    ASKED.test(sentence) ||
    (INVERTED.test(text) && !/^should\b[^?]+,/i.test(text)) ||
    ASKING.test(text) ||
    INVERTED_NAME.test(text);
  // "At eight. Or was it nine?" doubts what was just said.
  const isAfterthought =
    before !== undefined && before.stance !== 'asked' && AFTERTHOUGHT.test(text);
  const checks: Array<[Stance, boolean]> = [
    ['joking', JOKING.test(text)],
    ['hedged', asks && isAfterthought],
    ['asked', asks],
    ['quoted', quotes.length > 0],
    ['conditional', CONDITIONAL.test(text)],
    [
      'hedged',
      OPINION.test(text) ||
        HEDGED.test(text) ||
        (MODAL_MAY.test(text) && !FROM_NOW.test(text)),
    ],
    ['planned', FUTURE.test(text) && !FROM_NOW.test(text)],
    [
      'attributed',
      PER_SOMEBODY.test(text) || ATTRIBUTED.test(text.replace(FIRST_PERSON_REPORT, ' ')),
    ],
  ];
  const doubt = checks.find(([, applies]) => applies)?.[0];
  const stance = doubt ?? (negative ? 'denied' : 'asserted');
  return {
    stance,
    negative,
    whole: isFirm(stance) && isReadWhole(sentence, before),
  };
}

/** Several sentences are as firm as the least firm of them. A question is what its answer says. */
function mannerOfAll(sentences: Manner[]): Manner {
  const told = sentences.filter(({ stance }) => stance !== 'asked');
  const least =
    told.find(({ stance }) => stance === 'joking' || stance === 'withdrawn') ??
    told.find(({ stance }) => !isFirm(stance)) ??
    told[0] ??
    sentences[0];
  if (!least) return least;
  const { stance, negative } = least;
  return { stance, negative, whole: told.every(({ whole }) => whole) };
}

/** The sentences of a text and how each is meant, which may depend on the one before it. */
function readSentences(text: string): Array<Sentence & Manner> {
  let before: Manner | undefined;
  let material = false;
  let fence = '';
  const marks = text.matchAll(/```|"""|<\/?document>/gi);
  let mark = marks.next().value;
  return splitSentences(text).map((sentence) => {
    if (MATERIAL.test(sentence.text)) material = true;
    let quoted = material || !!fence;
    while (mark && mark.index < sentence.end) {
      const token = mark[0].toLowerCase();
      if (token === fence) fence = '';
      else if (!fence && token !== '</document>') {
        fence = token === '<document>' ? '</document>' : token;
      }
      quoted = mark.index >= sentence.start ? quoted || !!fence : material || !!fence;
      mark = marks.next().value;
    }
    before = quoted
      ? { stance: 'quoted', negative: false, whole: false }
      : mannerOf(sentence.text, before);
    return { ...sentence, ...before };
  });
}

/** How a statement is meant. */
export const readStance = (statement: string): Manner =>
  mannerOfAll(readSentences(statement)) ?? mannerOf(statement);

/** Whether the next sentence belongs to what was said before it. */
function belongs(before: Sentence & Manner, next: Sentence & Manner): boolean {
  if (next.stance === 'asked') return false;
  if (QUALIFIES_LAST.test(next.text) || QUALIFIES_NEXT.test(before.text)) return true;
  if (before.stance === 'asked') {
    // "Can you help?" asks the listener, and what follows is no answer to it.
    const [asked, told] = [contentStems(before.text), contentStems(next.text)];
    const restates = [...told].some((stem) => asked.has(stem));
    return leans(next.text) || !(restates || /\byou\b/i.test(before.text));
  }
  const isShortJoke = next.stance === 'joking' && wordCount(next.text) <= FEW_WORDS;
  if (AFTERTHOUGHT.test(next.text) || isShortJoke) return true;
  const settles =
    isFirm(next.stance) || next.stance === 'joking' || next.stance === 'withdrawn';
  return (
    settles &&
    (LEANS.test(next.text) || (TAKES_BACK.test(next.text) && !readClaim(next.text)))
  );
}

/** What an export says to memory alone. */
export const OWN_COMMENT = / ?<!--\s*memory-layer\s[\w\s]*-->/g;

/** The statements of a text, each with all the sentences that it takes to understand it. */
export function splitStatements(text: string): Array<Sentence & Manner> {
  const content = text.replace(OWN_COMMENT, (comment) => ' '.repeat(comment.length));
  const statements: Array<Sentence & Manner> = [];
  let last: (Sentence & Manner) | null = null;
  for (const next of readSentences(content)) {
    const before = statements.at(-1);
    if (before && last && belongs(last, next)) {
      const { start } = before;
      const manner = mannerOfAll([before, next]);
      statements[statements.length - 1] = {
        ...manner,
        start,
        end: next.end,
        text: content.slice(start, next.end),
      };
    } else statements.push(next);
    last = next;
  }
  return statements;
}

// ---------------------------------------------------------------------------
// Subject and attribute

const LEAD = wide`
  ^(?:actually|correction|sorry|oops|wait|no|i was wrong|by the way|btw|fyi|heads up|for the record|
  (?:just )?so you know|(?:a )?(?:quick |small )?(?:(?:note|update|reminder)|(?:fix|correction|
  change|update)(?: [^:]{1,40})?(?=:))|(?:please )?(?:note|remember)(?: that)?|also|and|but|so|
  then|maybe|perhaps|probably|(?:i|we) (?:think|believe|guess)(?: that)?|ok(?:ay)?|well|yes|yeah|
  hey|hi|(?:i|we) (?:decided|agreed|confirmed) that|(?:as of|from|starting) (?:now|today|
  this (?:week|month|quarter|year|sprint|release))(?: on)?|now|today|currently|right now|
  these days)(?=[\s,:;.-])[\s,:;.-]*
`;
/** Says what kind of statement follows. "Old rule:" and "proposed policy:" say more than that. */
const KIND_LEAD = wide`
  ^(?:(?:critical|important|hard|key|strict|new) )?(?:constraint|requirement|rule|policy|decision|
  preference):\s+
`;
/** Where the clause ends and a reason, a comparison or a second clause begins. */
const TAIL =
  /\s*(?:[,;(]|\s[-–—]+\s|\b(?:because|since|so that|which|but|while|when|whereas)\b).*$/i;
const TIME_TAIL = wide`
  \s+(?:now|anymore|again|instead|these days|at the moment|right now|currently|from now on|
  already|after all|then|recently|today)$
`;
/** Says when it holds, so it takes the place of nothing that holds always. */
const LIMITED = wide`
  \b(?:until|till|for now|for the time being|temporarily|when(?:ever)?|which|(?:this|for the next|
  just for the) (?:week|month))\b
`;
const ONE_OF_SEVERAL =
  /\b(?:also|too|as well|additionally|both|another|other|one of|some of)\b/i;
const SEVERAL = /\s(?:and|or|plus)\s/i;
/** Holds for a while or beside others, so it says nothing about another value. */
export const isLimited = (text: string) =>
  LIMITED.test(text) || ONE_OF_SEVERAL.test(text) || STARTS_LATER.test(text);

/** "From 17 August it is gluten-free": not yet. */
const STARTS_LATER =
  /\b(?:from|starting|beginning) (?:on )?(?:next\b|\d{4}-\d|(?:\d{1,2}(?:st|nd|rd|th)? )?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\p{L}*\b)/iu;

export const isPronoun = (word: string) =>
  /^(?:i|we|you|he|she|it|they|there|this|that|these|those)$/i.test(word);
const isName = (word: string) =>
  /^\p{Lu}[\w.+#/&-]*$/u.test(word) && word !== 'I';
const bare = (text: string) =>
  text
    .trim()
    .replace(/^(?:the|a|an|my|our)\s+/i, '')
    .replace(/[.!?;:,]+$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();

const DAY_OR_MONTH =
  '(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|january|february|march|april|may|june|july|august|september|october|november|december)';
const NOUN = String.raw`[\p{L}\p{N}][\p{L}\p{N}.+#/&-]*(?: [\p{L}\p{N}][\p{L}\p{N}.+#/&-]*){0,3}`;
type Owned = [RegExp, (match: RegExpMatchArray) => [subject: string, attribute: string]];
const OWNED: Owned[] = [
  [new RegExp(`^(?:the )?(${NOUN})'s (${NOUN})$`, 'iu'), (m) => [m[1], m[2]]],
  [
    new RegExp(`^(?:the|my|our) (${NOUN}) (?:for|of) (?:the )?(${NOUN})$`, 'iu'),
    (m) => [m[2], m[1]],
  ],
  [new RegExp(`^my (${NOUN})$`, 'iu'), (m) => ['user', m[1]]],
  [new RegExp(`^our (${NOUN})$`, 'iu'), (m) => ['we', m[1]]],
];
/** "The mobile team lead", "catalog language" */
const COMPOUND =
  /^(?:[Tt]he ((?:[\p{L}\p{N}-]+ ){1,3})|(?!(?:[Tt]he|[Aa]n?|[Mm]y|[Oo]ur|[Tt]his|[Tt]hat) )([\p{L}-]+) )(\p{Ll}[\p{L}-]+)$/u;

/** "Kestrel's database", "the database for Kestrel", "my editor". */
function readOwned(phrase: string): [subject: string, attribute: string] | null {
  for (const [form, read] of OWNED) {
    const match = phrase.match(form);
    if (match) return read(match).map(bare) as [string, string];
  }
  return null;
}
const readCompound = (phrase: string): [subject: string, attribute: string] | null => {
  const [, definite, bareName, attribute] = phrase.match(COMPOUND) ?? [];
  return attribute ? [bare(definite ?? bareName), attribute] : null;
};

/** "switched its owner from Lee to Mina", "replaced Lee with Mina as the owner of Beacon". */
const CHANGED =
  /^(.+?) (?:has |have |just )*(?:moved|switched|migrated|changed|went)(.*?)(?:\bfrom (.+?) )?to (.+)$/i;
const REPLACED =
  /^(.+?) (?:has |have |just )*(?:replaced|swapped|ditched|dropped) (.+?) (?:with|for|by) (.+?)(?: as (.+))?$/i;
const STATES = /^(.+?) (?:is|are) (not |no longer )?(.+)$/i;
const PREFERS =
  /^(i|we|(?:the )?user) (do not |does not |no longer |never )?(?:prefers?|favou?rs?) (.+)$/i;
/** "I use Vim as my editor", "Kestrel runs on Go as its language", "we prefer Go for scripts". */
const SERVES = new RegExp(
  oneLine`
    ^(${NOUN}) (?:(?!on |with )\p{Ll}+(?: on| with)? (.+?) as (?:the|my|our|its|their)|
    (?:prefers?|favou?rs?) (.+?) for) (${NOUN})$
  `,
  'iu',
);
/** Other ways to say "the lead for Search is Dana": a topic, a correction, or somebody new. */
const REWORDED: Array<[RegExp, string]> = [
  [
    new RegExp(
      oneLine`
        ^${OPENS}(?!${DAY_OR_MONTH}|\d)(?:the |my |our )?(${NOUN})[.:,] (?:the|its|his|her|
        their) (?:right |correct |new )?(${NOUN}) (is|are)\s
      `,
      'iu',
    ),
    'the $2 for $1 $3 ',
  ],
  // "Scratch Lena for Pelican: the right lead is Sofia"
  [
    new RegExp(
      oneLine`
        ^(?:scratch|scrap|strike|forget|ignore) (.+?) for (${NOUN}): the (?:right |correct |
        new )?(${NOUN}) is (.+)$
      `,
      'iu',
    ),
    'the $3 for $2 is $4, not $1',
  ],
  // "I said the lead was Lena. That was a mistake. It is Sofia"
  [
    wide`
      ^(?:(?:(?:earlier|before|yesterday),? )?i (?:said|told you|
      wrote)(?: earlier| before)?(?: that)? )?(.+?) (?:was|were) (.+?)[.,] (?:(?:that|this|it|
      i) (?:is|was) (?:a mistake|wrong|mistaken|not right|not true)[.,] )?(?:it|that) is (.+)$
    `,
    '$1 is $3, not $2',
  ],
  [
    new RegExp(`^(.+?) (?:has|have) (?:got )?a new (${NOUN}): `, 'iu'),
    'the $2 for $1 is ',
  ],
  [new RegExp(`^(?:a )?new (${NOUN}) for (${NOUN}): `, 'iu'), 'the $1 for $2 is '],
  [/^(the|my|our) new (?=.+ (?:is|are) )/i, '$1 '],
];
/** "New leads all round: mobile goes to Marcus and web goes to Priya." */
const NEW_ONES = /^[^:]*\bnew (\p{Ll}+?)s\b[^:]*: (.+)$/iu;
const GOES_TO = /^(.+?) (?:goes to|is|gets) (.+)$/i;

interface Claimed {
  claim: StatementClaim | null;
  replaces: string | null;
}

/** A sentence without what leads into it and without its last dot. */
export function withoutLead(sentence: string): string {
  let clause = plain(sentence).trim();
  for (let before = ''; before !== clause; ) {
    before = clause;
    clause = REWORDED.reduce((text, [form, plain]) => text.replace(form, plain), clause)
      .replace(LEAD, '')
      .replace(KIND_LEAD, '')
      .replace(DATE_LEAD, '')
      .replace(FACTIVE_LEAD, '');
  }
  return clause
    .replace(/^([^:]{2,60}):\s+/, (label, name) =>
      readOwned(name) ? `${name} is ` : label,
    )
    .replace(/[.!…]+$/, '');
}

/** The clause that carries the claim: without its reasons and its dates. */
const clauseOf = (sentence: string) =>
  withoutLead(sentence)
    .replace(TAIL, '')
    .replace(TIME_TAIL, '')
    .replace(/ now(?= (?!that\b))/i, '')
    .trim();

// ---------------------------------------------------------------------------
// Whether all of a sentence was read. Language has no end of ways to say "not really": a lead
// ("in my dream"), a remark at the end ("as far as I know"), another clause around the claim
// ("legend has it that"). They are not listed. What is no plain clause was not understood.

/** Asks for something without a question: "can you check" is one, "tell me about" is not. */
export const REQUESTS = wide`
  ^(?:(?:and|so|ok|okay|hi|hey|thanks|then|also|well|please)[,.! ]+)*(?:tell|show|give|remind|
  help|teach|send) (?:me|us)\b
`;
const DATE_LEAD = new RegExp(
  oneLine`
    ^(?:on|in|since|from|by|as of) (?:${DAY_OR_MONTH}|\d+(?:st|nd|rd|th)?)(?: (?:${DAY_OR_MONTH}|
    \d+(?:st|nd|rd|th)?))*(?:, \d{4})?,?\s+
  `,
  'i',
);
const REASON = /,?\s+(?:because|since|so that|due to|in order to)\s.*$/i;
/** "Nobody confirmed" and "if Bob confirmed" confirm nothing. */
const SOMEBODY = oneLine`
  (?!(?:no|not|nobody|none|neither|never|nothing|hardly|if|once|when|unless|until|till|before|
  after|but|or|who|which)\b)[\w'-]+
`;
const CONFIRMED = oneLine`
  (?:as )?${SOMEBODY}(?: ${SOMEBODY}){0,4} (?:confirmed|verified)(?: it| this| that)?|
  (?:confirmed|verified) by ${SOMEBODY}(?: ${SOMEBODY}){0,3}
`;
const CLOSING = new RegExp(
  oneLine`
    ,\s*(?:not (?!yet|confirmed|verified|sure|certain)[^,]+|by the way|btw|fyi|thanks|thank you|
    please|too|now|again|as usual|${CONFIRMED})$
  `,
  'i',
);
/** Said around a claim without changing it. A doubt, a day or a "no" would. */
const AROUND = new RegExp(
  oneLine`
    ^(?:(?:actually|by the way|btw|fyi|for the record|(?:just )?so you know|as of (?:now|today|
    this (?:week|month|quarter|year|sprint|release)))[\s,:-]+)+|,\s*(?:by the way|btw|fyi|thanks|
    thank you|${CONFIRMED})[.!]*$
  `,
  'gi',
);
/** The words of a claim, by which it is known again however it is wrapped. */
export const claimIn = (sentence: string) => sentence.trim().replace(AROUND, '');
const REPORT = new RegExp(
  `^(?:\\[[^\\]]+\\]|according to [^,;:]+,|${SOMEBODY}(?: ${SOMEBODY}){0,3} (?:says|said|reports|reported)(?:[:,]| that)?)\\s+`,
  'i',
);
/** The claim that a sentence only passes on: "according to ticket 31, X", "Dana says: X", "[noted in May] X". */
export const reportedIn = (sentence: string): string | null => {
  const claim = sentence.trim().replace(REPORT, '');
  return claim === sentence.trim() ? null : claimIn(claim);
};
/** Breaks off in the middle: "The user prefers vim and". */
const UNFINISHED = /(?:\b(?:and|or|but|because|that|the|an?|to|of|with|if)|,)$/i;
const LIST = /(?:, [\w-]+(?: [\w-]+)?)+,? (?:and|or) (?=\S)/g;
/** A remark, a second thought or a clause of another kind. A comma inside a number is none. */
const REMARK = wide`
  [;()]|:(?!\d)|\s[-–—]+\s|,(?!\d)|\b(?:but|although|though|while|whereas|except|anyway|in (?:the|
  my|this|that|a|an|his|her|our) (?:\w+ )?(?:film|movie|book|novel|story|dream|play|game|show|
  song|joke))\b
`;
/** Openings that are no subject. */
const NO_SUBJECT = wide`
  ^(?:not?|yes|in|on|at|once|when|whenever|after|before|as|for|from|by|with|without|during|under|
  over|until|since|like|because|where|how|what|per|to)\b
`;
const RULE = /^(?:always|never|do not|avoid|keep|use)\s/i;
const PRONOUN = wide`
  ^(?:i|we|you|he|she|it|they|there|this|that|these|those)\s+(?:\w+ly\s+|also\s+|now\s+|
  just\s+)?\S+
`;
const DETERMINER =
  /^(?:the|an?|my|our|your|his|her|their|its|all|every|each|both|some|most|no|\d[\w.,]*)\s/i;
/** "Visitors park behind the barn" */
const THEY_DO =
  /^(?:\p{L}+ )?\p{L}*[^s\W]s \p{Ll}+ (?:at|in|on|by|to|from|with|for|under|behind|out)\b/iu;
const AUXILIARY = 'is|are|was|were|has|have|had|will|does|do|did|can|must|should';
const FINITE = new RegExp(
  `\\s(?:${AUXILIARY}|[\\w-]+(?:[^s\\W]s|ed)|took|chose)(?=\\s|$)`,
  'i',
);
/** Another subject with a verb of its own: "legend has it that the well is", "I am sure the tenor is". */
const SECOND_CLAUSE = new RegExp(
  [
    '\\s(?:i|we|he|she|they)\\s+(?!and\\b|or\\b)\\w+',
    `\\s(?:it|there)\\s+(?:${AUXILIARY})\\b`,
    '\\sthat\\s+(?:the|an?|my|our|your|his|her|their|it|there|nobody|everybody)\\b',
    `\\s(?:the|an?|my|our|your|his|her|their|its)\\s+(?:[\\w'-]+\\s+){1,4}?(?:${AUXILIARY})\\b`,
    "\\s(?:the|an?|my|our|your|his|her|their|its)\\s+[\\w'-]+\\s+[\\w-]+(?:[^s\\W]s|ed)(?=\\s|$)",
  ].join('|'),
  'i',
);
const NAMED_CLAUSE = new RegExp(`\\s\\p{Lu}[\\w-]*\\s+(?:${AUXILIARY})\\s`, 'u');

function isPlainClause(sentence: string): boolean {
  const clause = sentence.replace(
    / (?:no longer|never|not|also|now|always|usually|still|only)(?= )/gi,
    '',
  );
  if (RULE.test(clause)) return !SECOND_CLAUSE.test(clause);
  if (NO_SUBJECT.test(clause)) return false;
  const pronoun = clause.match(PRONOUN);
  const verb = pronoun ? null : clause.match(FINITE);
  // Without one of these at its head, "Write a story about dogs" would pass for a statement about Write.
  const isNear =
    verb &&
    /^\S+(?: (?!(?:the|an?|my|our|your)$)\S+)?$/i.test(clause.slice(0, verb.index));
  const hasSubject = DETERMINER.test(clause) || isNear || THEY_DO.test(clause);
  if (!pronoun && !hasSubject && !readClaimForm(clause)) return false;
  const rest = clause.slice(
    pronoun ? pronoun[0].length : verb ? verb.index! + verb[0].length : 0,
  );
  return !SECOND_CLAUSE.test(rest) && !NAMED_CLAUSE.test(rest);
}

/** The clauses of a sentence that says several things, each with a subject and a verb of its own. */
function splitClauses(sentence: string): string[] {
  const [, noun, list] = sentence.match(NEW_ONES) ?? [];
  const parts = (list ?? sentence).split(/(?:[,;]\s+(?:and\s+)?|\s+and\s+)/);
  const moves = noun ? parts.map((part) => part.match(GOES_TO)) : [null];
  if (moves.every((move) => move !== null))
    return moves.map(([, subject, value]) => `the ${noun} for ${subject} is ${value}`);
  const areWhole = parts.length > 1 && parts.every((part) => isPlainClause(part));
  return areWhole ? parts : sentence.split(/[,;]\s+and\s+|;\s+/);
}

/** What a statement says, clause by clause, without its reasons. */
export const clausesOf = (statement: string): string[] =>
  splitSentences(statement)
    .filter(({ text }) => mannerOf(text).stance !== 'asked')
    .flatMap(({ text }) => splitClauses(withoutLead(text).replace(CLOSING, '')))
    .map((clause) => clause.replace(TAIL, '').trim());

/** Hopes for what "should always" is a rule for: "the roof should hold". What "we should" do is a plan. */
const HOPE = /\bshould\s+(?!not|never|always|only|be\s+\w+(?:ed|en|nt|t)\b)/i;
const OUR_PLAN = /\b(?:i|we|you)\s+should\b/i;

/** After a question or as a correction, a few words are a whole statement: "In the blue tin." */
function isReadWhole(sentence: string, before?: Manner): boolean {
  if (REQUESTS.test(sentence)) return false;
  if (HOPE.test(sentence) && !OUR_PLAN.test(sentence)) return false;
  const clause = withoutLead(sentence.replace(DENIAL_OF, ''))
    .replace(REASON, '')
    .replace(CLOSING, '')
    .replace(LIST, ' and ')
    .trim();
  if (UNFINISHED.test(clause)) return false;
  const isFragment =
    before?.stance === 'asked' ||
    (TAKES_BACK.test(sentence) &&
      wordCount(clause) <= FEW_WORDS &&
      !/^not?\b/i.test(clause));
  const clauses = splitClauses(clause);
  const isRead = isFragment ? (part: string) => !SECOND_CLAUSE.test(part) : isPlainClause;
  return clauses.every((part) => !REMARK.test(part) && isRead(part));
}

// ---------------------------------------------------------------------------
// What kind of answer a value is

export const NUMBER_WORDS =
  'one two three four five six seven eight nine ten eleven twelve'.split(' ');
const DATE = new RegExp(
  oneLine`
    ^(?=.*(?:${DAY_OR_MONTH}|\d{4}-\d\d))(?:${DAY_OR_MONTH}|[\d-]+(?:st|nd|rd|th)?|of|the|[,\s])+$
  `,
  'i',
);
const AMOUNT = new RegExp(
  `^([$€£]?)\\s?(?:\\d[\\d.,:]*|(?:${NUMBER_WORDS.join('|')})\\b)\\s*(\\p{L}*)$`,
  'iu',
);
/** Said of somebody who has a name of their own: "the owner is Dutch". Some are names too, and then nobody can tell. */
const ORIGIN =
  /^(?:\p{L}+(?:ish|ese|[^aeiou]ian|ican)|\p{L}{3,}ean|french|dutch|swiss|greek|german|czech|thai|catholic|muslim|hindu)$/iu;

/** A date, or an amount of one thing. Everything else that a slot holds is a name. */
export function kindOf(value: string): string {
  if (DATE.test(value)) return 'date';
  if (/^(?:noon|midnight|night|dawn|dusk)$/i.test(value)) return 'amount:';
  // "Two Forks" is a caterer.
  const amount = /^\p{Lu}\p{Ll}+ \p{Lu}/u.test(value) ? null : value.match(AMOUNT);
  return amount
    ? `amount:${amount[1]}${amount[2]}`.toLowerCase().replace(/s$/, '')
    : 'name';
}

/** "Postgres" and "MySQL" are both databases. */
export const toolGroupOf = (
  value: string,
  domainGroups: DomainGroups = DOMAIN_GROUPS,
): string | undefined =>
  Object.keys(domainGroups).find((group) => domainGroups[group].includes(bare(value)));

/**
 * Whether a value answers the attribute, so that another answer takes its place. "Allergic to
 * nuts", "on holiday" and "Dutch" are said of the owner and do not say who that is.
 */
export function isAnswer(
  value: string,
  domainGroups: DomainGroups = DOMAIN_GROUPS,
): boolean {
  if (kindOf(value) !== 'name' || /^[\d ]+$/.test(value)) return true;
  const words = value.replace(/^(?:the|an?)\s+/i, '').split(/\s+/);
  return (
    (toolGroupOf(value, domainGroups) !== undefined || /^\p{Lu}/u.test(words[0])) &&
    !ORIGIN.test(words[0]) &&
    words.slice(1).every((word) => /^(?:[\p{Lu}\d&]|(?:de|van|von|der|of)$)/u.test(word))
  );
}

interface Change {
  subject: string;
  old: string | null;
  value: string;
  about: string | null;
}

export function readChange(sentence: string): Change | null {
  const clause = clauseOf(sentence);
  const replaced = clause.match(REPLACED);
  if (replaced) {
    const [, subject, old, value, about = null] = replaced;
    return { subject, old, value, about };
  }
  const changed = clause.match(CHANGED);
  if (!changed) return null;
  const [, subject, detail, old = null, value] = changed;
  const object = detail.trim();
  const about = object ? object.replace(/^its /i, `${subject}'s `) : subject;
  return { subject, old, value, about: readOwned(about) ? about : null };
}

const GONE = wide`
  (?:, not|\b(?:is|are) (?:not|no longer)(?=[^,]+, (?:it is|but)\b)|\binstead of|\brather than|
  \bt(?:akes?|aken|ook) over .+ from|^(?:scratch|strike|forget|
  ignore)) ([^,:;]+?)(?: for [^,:;]+)?(?=[,:;]|$)
`;
/** The value that a sentence says no longer holds. */
export function valueGoneIn(sentence: string): string | null {
  const gone = readChange(sentence)?.old ?? withoutLead(sentence).match(GONE)?.[1];
  return gone ? bare(gone) : null;
}

const readClaimForm = (clause: string) => readOwned(clause.match(STATES)?.[1] ?? '') !== null;

/** Possession alone does not imply a unique member of a family or group. */
export const allowsSeveral = (role: string) =>
  /\b(?:sister|brother|sibling|child|son|daughter|cousin|aunt|uncle|niece|nephew|grandchild|friend|colleague|coworker|teammate|neighbou?r|customer|client|pet|dog|cat)$/i.test(role)
  && !/\b(?:only|sole|primary|eldest|youngest|oldest)\b/i.test(role);

/** What a sentence says about what, if it names both a subject and one of its attributes. */
function readClaim(
  sentence: string,
  domainGroups: DomainGroups = DOMAIN_GROUPS,
): Claimed | null {
  const clause = clauseOf(sentence);
  const make = (
    owned: [string, string] | null,
    value: string,
    { negated = false, exclusive = isAnswer(value, domainGroups) } = {},
  ): Claimed => ({
    replaces: valueGoneIn(sentence),
    claim: owned && {
      subject: owned[0],
      attribute: owned[1],
      value: bare(value),
      negated,
      exclusive: exclusive && !isLimited(sentence) && !SEVERAL.test(sentence),
    },
  });
  const change = readChange(sentence);
  if (change) return make(change.about ? readOwned(change.about) : null, change.value);
  const states = clause.match(STATES);
  if (states) {
    const [, subject, denied, value] = states;
    const answer = isAnswer(value, domainGroups);
    const owned = readOwned(subject) ?? (answer ? readCompound(subject) : null);
    const isOne = clause.startsWith(`${subject} is `) && answer;
    if (owned) return make(owned, value, { negated: Boolean(denied), exclusive: isOne && !allowsSeveral(owned[1]) });
    // "Mina is the owner of Beacon"
    const reversed = /^(?:the|our) /i.test(value)
      ? (readOwned(value) ?? readCompound(value))
      : null;
    // "Tom is our customer" says nothing against another one.
    const exclusive = /^the /i.test(value);
    if (reversed && isName(subject))
      return make(reversed, subject, { negated: Boolean(denied), exclusive });
  }
  const serves = clause.match(SERVES);
  if (serves) {
    const [, subject, used, preferred, role] = serves;
    const who = /^(?:i|(?:the )?user)$/i.test(subject) ? 'user' : bare(subject);
    // "I count Tom as my friend" says nothing against another one.
    const exclusive = !used || / as the /i.test(clause);
    return make([who, bare(role)], used ?? preferred, { exclusive });
  }
  const prefers = clause.match(PREFERS);
  if (!prefers) return null;
  const words = bare(prefers[3])
    .replace(/\s(?:over|to|instead of|rather than)\s.*$/, '')
    .split(/[^a-z0-9+#.-]+/);
  const group = Object.entries(domainGroups).find(([, names]) =>
    words.some((word) => names.includes(word)),
  );
  if (!group) return null;
  const [kind, terms] = group;
  // "Dark mode" is a theme, "dark chocolate" is not.
  const exclusive = words.every(
    (word) => terms.includes(word) || word === kind || word === 'mode',
  );
  const who = /^we$/i.test(prefers[1]) ? 'we' : 'user';
  return make([who, kind], prefers[3], { negated: Boolean(prefers[2]), exclusive });
}

// ---------------------------------------------------------------------------
// Statements

/** "We must finish the report this week" is a thing to do and no rule, and neither is "a parcel that never came". */
const FOR_NOW =
  /\b(?:this|by the end of the|before the) (?:week|month|morning|afternoon|evening)\b/i;

function typeOf(text: string): FactType {
  if (
    !FOR_NOW.test(text) &&
    /^keep\b|\b(?:must|should|requires?|required|cannot|can't|(?<!\b(?:that|which|who) )(?:never|always)|avoid|did not work|didn't work)\b/i.test(
      text,
    )
  )
    return 'constraint';
  if (
    /\b(?:prefers?|likes?|loves?|hates?|dislikes?|better than|favou?rite|rather|went with)\b/i.test(
      text,
    )
  )
    return 'preference';
  if (
    /\b(?:decided|chose|chosen|selected|picked|settled on|switched|migrated|replaced)\b/i.test(
      text,
    )
  )
    return 'decision';
  const [first] = text.toLowerCase().split(/\s/, 1);
  const isTool = Object.values(DOMAIN_GROUPS).some((names) => names.includes(first));
  return isTool || /\b(?:named|called)\b/i.test(text) ? 'entity' : 'reference';
}

/** Read one statement. @experimental */
export function readStatement(
  statement: string,
  options?: { domainGroups?: DomainGroups },
): StatementReading {
  const told = splitSentences(statement).filter(
    ({ text }) => mannerOf(text).stance !== 'asked',
  );
  const corrected = told.slice(1).some(({ text }) => TAKES_BACK.test(text));
  const read =
    told[0] && !corrected ? readClaim(told[0].text, options?.domainGroups) : null;
  const manner = readStance(statement);
  return {
    text: statement,
    start: 0,
    end: statement.length,
    ...manner,
    claim: read?.claim
      ? { ...read.claim, exclusive: read.claim.exclusive && manner.whole }
      : null,
    replaces: read?.replaces ?? null,
    factType: typeOf(told.map(({ text }) => text).join(' ')),
  };
}

export interface TurnStatements<T extends Utterance = Utterance> {
  turn: T;
  statements: StatementReading[];
}

/** Read turns in the order they were said. A speaker may take back what they said a turn before. */
export function readTurns<T extends Utterance>(
  turns: T[],
  options?: { domainGroups?: DomainGroups },
): TurnStatements<T>[] {
  const previous = new Map<string, StatementReading>();
  return turns.map((turn, index) => {
    const speaker = `${turn.role}:${turn.actor}`;
    const statements = splitStatements(turn.content).map((statement) => ({
      ...readStatement(statement.text, options),
      ...statement,
    }));
    const [first] = statements;
    const earlier = previous.get(speaker);
    if (first && earlier && isFirm(earlier.stance)) {
      const last = turns[index - 1];
      const reply =
        last?.role === 'assistant' &&
        /\?\s*$/.test(last.content) &&
        /^no(?:pe)?[.!]*$/i.test(first.text);
      const corrects =
        !reply &&
        !PAUSE.test(first.text) &&
        TAKES_BACK.test(first.text) &&
        leans(first.text) &&
        !first.claim;
      if (first.stance === 'withdrawn' || corrects) earlier.stance = 'withdrawn';
      else if (/^(?:just |only )?(?:kidding|joking)\b/i.test(first.text))
        earlier.stance = 'joking';
    }
    if (first) previous.set(speaker, statements.at(-1)!);
    return { turn, statements };
  });
}

// ---------------------------------------------------------------------------
// One claim at a time. A sentence is taken apart where each part has a subject and a verb of its
// own and nothing in one is needed to understand another. Left whole it only says two things at
// once. A part cut off wrongly says what nobody has said.

/** Holds the parts of a sentence together, wherever it stands. */
const BINDS = wide`
  [?"“”()[\]{}]|:(?!\d)|\s[-–—]+\s|\b(?:either|neither|nor|or|both|not only|whether|than|because|
  since|so|which|who|whose|whom|that|while|when(?:ever)?|once|until|till|although|though|
  respectively)\b|\bthe (?:more|less|fewer|better|worse|sooner|later|longer|
  shorter|bigger|larger|smaller|higher|lower|older|faster|slower|\w+ier)\b.*, the
`;
/** Looks back at the part before it. */
export const LOOKS_BACK = wide`
  \b(?:it|its|he|him|his|she|her|hers|they|them|their|theirs|this|these|those|there|ones|others?|
  another|latter|former|rest|same|too|also|as well|again|instead|then|thus|therefore|hence|such)\b|
  \b(?:the|an?) \S+ one\b|
  ^(?:one\b|the (?:first|second|third|last) (?:is|are|was|were|has|had)\b)
`;
/** Told from plural nouns by a list: "the team leads" and "the cups" look alike. */
const VERB = oneLine`
  (?:accept|add|allow|approve|arrive|ask|become|begin|belong|build|buy|call|change|clean|close|come|
  contain|cost|cover|depend|deploy|drink|drive|drop|eat|end|expect|expire|face|fail|finish|fix|freeze|get|
  go|grow|handle|hate|have|hire|hold|host|join|keep|know|land|last|lead|leave|like|live|love|make|manage|
  mean|meet|migrate|move|need|open|own|paint|pay|play|prefer|reject|remove|replace|report|require|
  rotate|run|sell|send|serve|ship|sign|sit|speak|start|stay|stop|store|support|switch|take|teach|test|
  turn|use|visit|want|work|write)(?:e?[sd]|ped)?|(?:teaches|went|took|left|came|got|made|kept|held|
  met|sold|bought|taught|spoke|wrote|paid|built|began|chose|became|led|ran|won|lost|sent|grew|saw|
  sees?|quit)
`;
const STARTS_LATE = String.raw`(?:yesterday|today|tonight|tomorrow|now|sometimes|this|last|next|\w+ly)`;
const CLAUSE = oneLine`
    (?!(?:${AUXILIARY}|${VERB}|${STARTS_LATE}|and|but|not|never)\b)(?:(?:i|we|you) [\w']+|
    (?:(?:the|an?|my|our|your|all|every|each|no|some) )?[^\s,]+(?: (?:(?:of|for|on|in|at|with|from|
    to) (?:the |our |my )?)?(?!(?:the|an?|my|our|your)\b)[^\s,]+){0,5}? (?:${AUXILIARY}|${VERB}))(?= \S)
`;
const STARTS = new RegExp(`^${CLAUSE}`, 'i');
const JOINT = new RegExp(
  String.raw`(\s*;\s+|,\s+(?:(?:and|but)\s+)?|\s+(?:and|but)\s+)(?=${CLAUSE})`,
  'i',
);
const WHEN = oneLine`
  (?:${DAY_OR_MONTH}|(?:week|weekend|weekday|day|night|morning|afternoon|evening|month|quarter|
  year|sprint|season|summer|winter|spring|autumn|term|hour|time|holiday)s?|christmas|easter|\d{4})
`;
/** Says of all that follows when, where or for whom it is so. */
const FRAME = wide`
  ^(?:(?:on|in|at|by|for|from|since|until|till|during|with|without|within|under|over|after|before|
  between|behind|near|inside|outside|across|through|throughout|around|about|as|per|to|of|off|out|
  apart|besides|despite|like|via|against|among|beyond|beside|above|below|except|given|starting|
  beginning|effective|come|here|there|elsewhere|next|last|yesterday|today|tomorrow|upstairs|downstairs|abroad|overseas|indoors|
  outdoors|nearby|online|offline|often|nowadays)\b|
  (?:(?:every|each|most|some|all|many|both|these|those|once|twice|half|the (?:next|last|past|first|
  coming|following|whole|entire|same|other)) (?:(?!(?:${AUXILIARY}|${VERB})\b)\S+ ){0,3}?)?
  ${WHEN}(?: ${WHEN})?(?!,? (?:${AUXILIARY}|${VERB})\b)(?=,? ))
`;
/** Behind a verb that has all it needs, so it may be meant for the part before as well. */
const TRAILS = wide`
  ^ (?!(?:on|in|at|by|from|for|under|behind|every|each)\b)\S.* (?:(?:on|in|at|by|for|after|before|
  during|every|each|this|next|last) \S.*|today|tonight|tomorrow|now)$
`;

const trails = (part: string) => TRAILS.test(part.replace(STARTS, ''));
export const isFramed = (sentence: string) => FRAME.test(sentence);
/** Whether part of a sentence would be understood without the rest. */
export const standsAlone = (part: string) => {
  const { stance, whole } = mannerOf(part);
  return STARTS.test(part) && isFirm(stance) && whole;
};

const FOLLOWS = /^(?:so|because|since|as|which|hence|thus|therefore|meaning)\b/i;
/** A verb that is on no list, told by its ending and by what stands around it. */
const ACTS =
  /^(?:\p{Lu}[\w-]* (?:\w+ly )?[\w-]+(?:[^s\W]s|ed) (?!(?:of|for)\b)|(?:the|my|our|your) (?:[\w-]+ ){1,3}?(?:\w+ly )?[\w-]+(?:[^s\W]s|ed) (?!(?:of|for|from|in|on|at|with|to|and)\b))\S/u;
const ORDERS = /^(?:always|never|do not|don't|avoid|keep|use) (?!\S+s\b)\S/i;

/**
 * What becomes of the words behind a claim when that is taken away: they say something by
 * themselves, or nothing without it. Undefined if nobody can tell.
 */
export function isApart(part: string, isClause: boolean): boolean | undefined {
  if (FOLLOWS.test(part)) return false;
  // A possessive after an explicit local subject and verb can refer to
  // that subject. A leading possessive still depends on the previous claim.
  const subject = isClause && ACTS.test(part) ? part.replace(/\bits (?=\w)/i, '') : part;
  if (LOOKS_BACK.test(subject)) return contentStems(part).size > 1 ? undefined : false;
  const isSaid = standsAlone(part) || (isClause && (ACTS.test(part) || ORDERS.test(part)));
  return isSaid || undefined;
}

/** "We have a staging box, and the box is in Dublin." */
const isNamedIn = (before: string, part: string) =>
  [...part.matchAll(/\b(?:the|every|each) ([\p{L}-]+)/giu)].some(([, noun]) =>
    new RegExp(`\\b(?:an?|some|two|new) (?:\\S+ ){0,2}${noun}(?!\\p{L})`, 'iu').test(
      before,
    ),
  );

/** The claims of a statement, each with its place, or the statement alone if it cannot be taken apart. */
export function claimsOf(statement: StatementReading): StatementReading[] {
  const { text, start, stance } = statement;
  // The grammar applies only to short, ordinary sentences. Longer texts,
  // repeated separators and lists stay as written, including their offsets.
  if (
    text.length > 768 ||
    !isFirm(stance) ||
    !/[,;]| (?:and|but) /i.test(text) ||
    /\s{2,}|\bthis time around\b/i.test(text) ||
    BINDS.test(text) ||
    isFramed(text) ||
    splitSentences(text).length > 1
  )
    return [statement];
  // The parts, with a joint between every two.
  const pieces = text.split(JOINT);
  if (pieces.length === 1 || pieces.length > 17) return [statement];
  const areApart = pieces.every((part, i) => {
    if (i % 2 === 1) return true;
    const before = pieces.slice(0, i).join('');
    const isTied = i > 0 && (LOOKS_BACK.test(part) || isNamedIn(before, part));
    const isShared =
      i > 0 && !/[,;]/.test(pieces[i - 1]) && trails(part) && !trails(pieces[i - 2]);
    // The first part would keep the frame, and what comes after it would lose it.
    const isFrame = i < pieces.length - 1 && isFramed(part);
    return standsAlone(part) && !isTied && !isShared && !isFrame;
  });
  if (!areApart) return [statement];
  let end = start;
  const places = pieces.map((piece) => ({ start: end, end: (end += piece.length) }));
  return pieces.flatMap((part, i) =>
    i % 2 === 0 ? { ...readStatement(part), ...places[i] } : [],
  );
}

/** A claim from within a sentence as a sentence of its own. A name keeps its first letter. */
export const asSentence = (claim: string) =>
  claim.replace(/^(?:the|an?|my|our|your|all|every|each|no|some|we|you)\b/, (word) =>
    word.replace(/^./, (letter) => letter.toUpperCase()),
  );

/** The turns with the claims of each statement that makes several before it. */
export const byClaim = <T extends Utterance>(
  read: TurnStatements<T>[],
): TurnStatements<T>[] =>
  read.map(({ turn, statements }) => ({
    turn,
    statements: statements.flatMap((statement) => [
      ...claimsOf(statement).filter((claim) => claim !== statement),
      statement,
    ]),
  }));

const SMALL_TALK = wide`
  ^(?:just|thanks|thank you|hi|hey|hello|good (?:morning|evening|afternoon|night|luck)|ok(?:ay)?|
  great|nice|cool|sure|sounds|see you|talk to you|let me|let's see)\b
`;

/** "Billing uses Postgres", "I like tea" */
const SHORT = /^(?:(?:I|We) (?!am|are)\p{Ll}+ \S+|\S+ \p{Ll}+ \p{Lu}\S+)$/u;

/** Can the listener use this at all, or is it a greeting, a shrug or half a thought? */
function saysSomething({ text, claim, factType, whole }: StatementReading): boolean {
  if (claim || factType === 'constraint' || factType === 'entity') return true;
  const isLong = wordCount(text) >= FEW_WORDS || (whole && SHORT.test(text));
  const body = text.replace(DENIAL_OF, '');
  return isLong && !LEANS.test(body) && !SMALL_TALK.test(body);
}

/**
 * The statements worth keeping from what was said to the assistant, each once, in the order in
 * which they were last said. What a model said is not evidence about the world of a person: the
 * assistant's turns stay in the archive, and what another agent reports is kept as its report.
 */
export function formStatements<T extends Utterance>(
  read: TurnStatements<T>[],
  voiceOf: VoiceOf = voiceOfRole,
): SaidStatement<T>[] {
  const byText = new Map<string, SaidStatement<T>>();
  for (const { turn, statements } of read) {
    if (turn.role === 'assistant') continue;
    const reported = !isTestimony(voiceOf(turn));
    for (const statement of statements) {
      const { stance } = statement;
      if (stance === 'withdrawn' || stance === 'asked' || !saysSomething(statement))
        continue;
      const text = reported ? `${turn.actor} said: ${statement.text}` : statement.text;
      const key = `${stance}:${text.toLowerCase().replace(/[.!\s]+$/, '')}`;
      const earlier = byText.get(key);
      byText.delete(key);
      byText.set(key, {
        ...statement,
        text,
        source: statement.text,
        ...(reported && isFirm(stance) && { stance: 'attributed' as const }),
        turns: [...(earlier?.turns ?? []), turn],
      });
    }
  }
  return [...byText.values()];
}

/** How much a statement is worth keeping when there is no room for all of them. */
export function statementRank({ stance, claim, factType }: StatementReading): number {
  if (!isFirm(stance)) return 2;
  return claim || factType === 'constraint' ? 0 : 1;
}
