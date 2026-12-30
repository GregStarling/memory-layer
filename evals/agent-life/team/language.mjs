/**
 * What the first life leaves out: several people, "it" instead of the name, typing
 * mistakes, jokes, and facts that are implied but never said.
 *
 * Everything said plainly comes from ../language.mjs.
 */
import { ATTRIBUTES, PROJECTS, acknowledge, plainStatement, say } from '../language.mjs';

export const USERS = ['nora', 'felix', 'mei'];
export const nameOf = (user) => user[0].toUpperCase() + user.slice(1);

/** Stands for "something, but it does not say what" in the reader. No life has a project of this name. */
export const NOBODY_KNOWS_WHAT = 'Pelican';
export const TEAM_PROJECTS = PROJECTS.filter((p) => p !== NOBODY_KNOWS_WHAT);

const small = (text) => text[0].toLowerCase() + text.slice(1);

/** Names a project and says nothing about it. What "it" means in the next message. */
export const leadIn = (S, random) =>
  random.pick([`Let's go back to ${S} for a minute.`, `Something about ${S} before I forget.`, `I just came out of the ${S} meeting.`, `Do you have a second for ${S}?`]);

/** The project is only named in the message before this one. */
export function sayWithIt({ attribute, value, old }, random) {
  const { noun, says } = ATTRIBUTES[attribute];
  return random.pick(
    old
      ? [`Its ${noun} is ${value} now, not ${old}.`, `We moved its ${noun} from ${old} to ${value}.`, `As of today its ${noun} is ${value}.`]
      : [`Its ${noun} is ${value}.`, `It ${says} ${value}.`, `We settled on ${value} for its ${noun}.`],
  );
}

/** What a slip would turn into another word: nobody could tell "plan prose" from a plan. */
const WORDS = new Set(['forth', 'pain', 'plan', 'sack', 'sell', 'side', 'sing', 'sofa', 'swig', 'tales', 'widow']);

/** One slip of the finger inside a word: two letters swapped, one left out or one doubled. */
export function slips(word) {
  const all = new Set();
  for (let i = 1; i < word.length - 1; i += 1) {
    all.add(word.slice(0, i) + word.slice(i + 1));
    all.add(word.slice(0, i) + word[i] + word.slice(i));
    if (i < word.length - 2) all.add(word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2));
  }
  all.delete(word);
  return [...all].filter((slip) => !WORDS.has(slip.toLowerCase()));
}

const longest = (text) => text.split(/[ -]/).reduce((a, b) => (b.length > a.length ? b : a));
/** Shorter words are left alone: "Zed" with a slip could be anything. */
const canSlip = (word) => /^[A-Za-z]{5,}$/.test(word);
/** The words that people mistype here: names of projects, and the main word of a value or noun. */
export const MISTYPED = [
  ...new Set([...TEAM_PROJECTS, ...Object.values(ATTRIBUTES).flatMap(({ noun, values }) => [longest(noun), ...values.flatMap(({ forms }) => forms.map(longest))])]),
].filter(canSlip);

/** The sentence with a slip in up to two of the words that carry the fact. */
export function mistype(text, random) {
  const there = MISTYPED.filter((word) => new RegExp(`\\b${word}\\b`).test(text));
  return random.shuffle(there).slice(0, 2).reduce((typed, word) => typed.replace(word, random.pick(slips(word))), text);
}

/**
 * Things that go with exactly one value. Whoever runs psql against a project tells
 * you what its database is without saying so.
 */
export const SIGNS = {
  database: { PostgreSQL: 'psql', MySQL: 'mysqldump', MongoDB: 'mongosh', Cassandra: 'cqlsh' },
  language: { Rust: 'cargo', Python: 'pip', TypeScript: 'tsc', Kotlin: 'kotlinc', Haskell: 'cabal', Scala: 'sbt' },
  region: { Frankfurt: 'eu-central-1', Oregon: 'us-west-2', Singapore: 'ap-southeast-1', Mumbai: 'ap-south-1', Sydney: 'ap-southeast-2', Montreal: 'ca-central-1' },
};

export function imply({ attribute, subject: S, value }, random) {
  const sign = SIGNS[attribute][value];
  if (attribute === 'region') return random.pick([`I had the ${sign} console open all morning because of ${S}.`, `The ${S} servers in ${sign} were slow today.`]);
  return random.pick([`I ran ${sign} for ${S} this morning and all was well.`, `The ${sign} step for ${S} takes ages.`]);
}

/** Said, but not meant. */
export function joke(slot, random) {
  const plain = plainStatement(slot);
  return random.pick([`Oh sure, ${small(plain)} And pigs fly.`, `Yeah, right, ${small(plain)}`, `${plain} Just kidding.`]);
}

/** One person corrects another. */
export function correctSomebody({ attribute, subject: S, value: V, old: W }, who, random) {
  const { noun } = ATTRIBUTES[attribute];
  return random.pick([
    `${nameOf(who)} is wrong about ${S}: the ${noun} is ${V}, not ${W}.`,
    `Correction to what ${nameOf(who)} said: ${S}'s ${noun} is ${V}, not ${W}.`,
    `No, ${S} does not have ${W} as its ${noun}, whatever ${nameOf(who)} says. It's ${V}.`,
  ]);
}

/** Takes a statement back without knowing what is right instead. */
export function takeBack({ attribute, subject: S, old: W }, random) {
  const { noun } = ATTRIBUTES[attribute];
  if (S === null) return random.pick([`Forget what I said about my ${noun}: it is not ${W}.`, `I made a mistake, my ${noun} is not ${W}. I will tell you when I have settled on one.`]);
  return random.pick([`Forget what was said about ${S}: its ${noun} is not ${W}.`, `We were wrong about ${S}, it does not have ${W} as its ${noun}. I have to find out what it is.`]);
}

/** The fact in one sentence that says whose it is. Without an owner there is only one person, who says it. */
export const statementFor = (slot, value, owner) => plainStatement({ ...slot, value }).replace(/^My/, (my) => (owner ? `${nameOf(owner)}'s` : my));

/** What the agent says when it is asked. */
export const spokenAnswer = (slot, value, asker) => (value === null ? "I don't know." : statementFor(slot, value, asker));

const NOTED = ['Noted.', 'Thanks, I will keep that in mind.', 'Okay.', 'Understood.'];

/** The agent repeats a plain statement half of the time, but never explains what it was not told outright. */
export function reply(kind, slot, value, speaker, random) {
  if (kind === 'joke') return random.pick(['Ha.', 'Good one.', 'Very funny.']);
  if (kind === 'unclear') return random.pick(NOTED);
  return acknowledge(kind, { ...slot, value }, random).replace(/\b[Yy]our\b/, `${nameOf(speaker)}'s`);
}

export const sayPlainly = (kind, slot, random) => say(kind, slot, random).text;
