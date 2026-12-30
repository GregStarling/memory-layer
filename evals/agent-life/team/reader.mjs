/**
 * Reads what a team said, the way a colleague would, and leaves the answering to
 * ../reader.mjs. Before a line goes there:
 *
 *  - a joke is taken out;
 *  - a slip of the finger is mended, if only one word can have been meant;
 *  - the sign of a value is read as the value (`psql` is PostgreSQL);
 *  - "it" is the project that the message before was about. In a line that is not part of a
 *    conversation there is no message before, and the line is a fragment without a subject;
 *  - "my" belongs to whoever speaks, "Nora's" to Nora, and a reply of the agent to whoever it
 *    replies to. When a line does not say whose it is, it is taken as being about whoever asks,
 *    unless there is something better. Rule 2 of the reader does the same with other fragments.
 */
import { PEERS, USER_ATTRIBUTES } from '../language.mjs';
import { answer, readText } from '../reader.mjs';
import { MISTYPED, NOBODY_KNOWS_WHAT, SIGNS, TEAM_PROJECTS, USERS, slips } from './language.mjs';

const SPOKEN = new RegExp(`^(\\s*(?:- )?(?:\\[\\d{4}-\\d{2}-\\d{2}\\] )?)(?:user: )?(${[...USERS, ...PEERS, 'user', 'assistant'].join('|')}): (.*)$`, 'i');
const HEADING = /^(?:## )?[A-Z][A-Za-z ()]+:?$/;
const PROJECT = new RegExp(`\\b(${TEAM_PROJECTS.join('|')})\\b`, 'g');
const NAME = new RegExp(`\\b(${USERS.join('|')})\\b`, 'gi');

const AFTERTHOUGHT = /^(and pigs fly|just kidding)\b/i;
const JOKE = /^(oh sure|yeah, right|and pigs fly|just kidding)\b/i;

const meant = new Map();
for (const word of MISTYPED) {
  for (const slip of slips(word)) meant.set(slip.toLowerCase(), meant.has(slip.toLowerCase()) ? null : word);
}
for (const word of MISTYPED) meant.delete(word.toLowerCase());
const mend = (text) => text.replace(/[A-Za-z]{4,}/g, (word) => meant.get(word.toLowerCase()) ?? word);

const signs = Object.values(SIGNS).flatMap((bySign) => Object.entries(bySign).map(([value, sign]) => [new RegExp(`\\b${sign}\\b`, 'gi'), value]));
const readSigns = (text) => signs.reduce((read, [sign, value]) => read.replace(sign, value), text);

function withoutJokes(text) {
  const sentences = text.split(/(?<=[.!?;])\s+/);
  return sentences.filter((s, i) => !JOKE.test(s) && !AFTERTHOUGHT.test(sentences[i + 1] ?? '')).join(' ');
}

const lines = new Map();

/** The claims of one line, whose they are, and the project it is about. */
function readLine(line, heading, before) {
  const key = `${before.project}\n${before.speaker}\n${heading}\n${line}`;
  const known = lines.get(key);
  if (known) return known;
  const [, start = '', speaker = null, body = line] = line.match(SPOKEN) ?? [];
  let text = readSigns(mend(withoutJokes(body)));
  if (!text.match(PROJECT)) {
    const it = speaker ? (before.project ?? NOBODY_KNOWS_WHAT) : NOBODY_KNOWS_WHAT;
    text = text.replace(/\bits\b/gi, `${it}'s`).replace(/(^|[.!?] )It (?=\w)/g, `$1${it} `);
  }
  const names = [...new Set(text.match(NAME)?.map((name) => name.toLowerCase()))];
  const isUser = USERS.includes(speaker?.toLowerCase());
  const isReply = speaker === 'assistant';
  const owner = names.length === 1 ? names[0] : isUser ? speaker.toLowerCase() : isReply ? before.speaker : null;
  const said = `${start}${speaker ? `${isUser ? 'user' : speaker}: ` : ''}${text.replace(NAME, 'the user')}`;
  const claims = readText(`${heading}\n${said}`).map((claim) => ({ ...claim, owner, subject: claim.subject === NOBODY_KNOWS_WHAT ? null : claim.subject }));
  const message = speaker && !isReply ? { project: text.match(PROJECT)?.at(-1) ?? null, speaker: isUser ? speaker.toLowerCase() : null } : null;
  const read = { claims, message };
  if (lines.size > 200_000) lines.clear();
  lines.set(key, read);
  return read;
}

const dayOf = (line) => line.match(/\[(\d{4}-\d{2}-\d{2})\]/)?.[1] ?? null;

const NOTHING = { project: null, speaker: null, day: null };

/** All claims in a text, in order. Pass the same `before` again to go on reading a conversation. */
export function readTeam(text, before = { ...NOTHING }) {
  const claims = [];
  let heading = '';
  for (const line of text.split('\n')) {
    if (HEADING.test(line)) {
      heading = line;
      continue;
    }
    const day = dayOf(line);
    // In a list of search results the message before may be months older.
    const read = readLine(line, heading, before.day === day ? before : NOTHING);
    claims.push(...read.claims);
    if (read.message) Object.assign(before, read.message, { day });
  }
  return claims;
}

/** Answers one question of one person. See `answer` in ../reader.mjs. */
export function answerFor(claims, question, now, options) {
  const theirs = claims.flatMap((claim) => {
    if (!USER_ATTRIBUTES.includes(claim.attribute) || claim.owner === question.asker) return [claim];
    return claim.owner === null ? [{ ...claim, subject: null }] : [];
  });
  return answer(theirs, question, now, options);
}
