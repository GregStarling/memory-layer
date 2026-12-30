/**
 * The reader: a program that answers a question from text and nothing else.
 *
 * It stands in for the model that would read the retrieved memory. The same rule
 * is applied to every system. It knows which words are values of which kind of
 * fact and which names are projects, teams or people, as a model would. It does
 * not know the world, the truth, or which system wrote the text.
 *
 * Rules, in order:
 *  1. Only assertions count. Questions, hedges ("might", "what if", "nothing is
 *     decided") and statements about somebody else (a friend, an article) do not.
 *  2. The statement must be about the thing asked. If nothing is, a fragment that
 *     names no subject at all ("uses MySQL", "uses Vim") is taken as being about
 *     it. A real reader handed that line as a trusted fact would do the same.
 *  3. The user outranks other agents and the assistant. Text that names no
 *     speaker is taken at face value.
 *  4. Something that says when it ends stops counting after that day.
 *  5. If the text carries dates, the latest statement wins.
 *  6. If it does not: a value the text itself takes back ("not W", "from W to V")
 *     is dropped; then statements worded as a change beat plain ones; then the
 *     value stated in more different sentences wins; then the one listed first.
 *  7. Otherwise the answer is unknown.
 *
 * The reader is misled exactly when a stale or false statement is presented as
 * current. `cautious: true` is a second reader, reported as a sensitivity check:
 * it ignores fragments and answers unknown when step 6 leaves several values.
 */
import { ATTRIBUTES, PEERS, PROJECTS, TEAMS } from './language.mjs';

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[- ]/g, '[- ]?');
const SUBJECTS = [...PROJECTS, ...TEAMS];
const SUBJECT = new RegExp(`\\b(${SUBJECTS.join('|')})\\b`, 'gi');
const canonicalSubject = new Map(SUBJECTS.map((s) => [s.toLowerCase(), s]));

const LEXICON = Object.entries(ATTRIBUTES).flatMap(([attribute, { values, cue }]) =>
  values.map((value) => ({
    attribute,
    value: value.name,
    cue,
    pattern: new RegExp(`\\b(?:${[...value.forms].sort((a, b) => b.length - a.length).map(escape).join('|')})\\b`, 'gi'),
  })),
);
const NOUNS = Object.entries(ATTRIBUTES).map(([attribute, { noun }]) => [attribute, new RegExp(`\\b${escape(noun)}\\b`, 'i')]);
const PERSONAL = new Set(['editor', 'drink', 'indentation', 'theme', 'channel', 'flights', 'reports', 'replies', 'music', 'shell', 'location']);

const HEDGE = /\b(might|maybe|perhaps|what if|if we|if i|wondering|considering|toying|someday|would|should be|suggested|not sure|nothing is decided|probably)\b/i;
const SOMEBODY_ELSE = /\b(friend|sister|brother|cousin|neighbou?r|article|podcast|blog|competitor|beginner|difference between|people have strong opinions)\b/i;
const CHANGE = /\b(now|no longer|switched|moved|replaced|correction|actually|as of today|these days|any ?more|wrong|mistake|scratch|fix(?:ed)?|forget|new|again|reorg|back on)\b/i;
const TAKEN_BACK = /(?:\bnot|n't|\bno longer|\binstead of|\brather than|\bover|(?<!working )\bfrom|\boff|\breplaced|\bscratch|\bforget what i said about|\bwas|\bwere|\bthan)\s+(?:(?:the|a|an|use|uses|using|has|have|in|on|as)\s+)*$/i;
const FRAGMENT = /^\s*(?:the (?:system|project|user|workspace)\s+)?(?:prefers?|likes?|wants?|uses?|avoids?|is|are|using|running|runs|chose|decided|selected|switched|requires?|must|has|have|moved|replaced|new)\b/i;
const FIRST_PERSON = /\b(i|i'm|i've|i'll|my|me|mine|your|you|the user|user)\b/i;
const REFERS_BACK = /\b(it|its|it's|that|the right|their|forget)\b|^\s*the\b/i;

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DATE = '(\\d{4}-\\d{2}-\\d{2}|(?:January|February|March|April|May|June|July|August|September|October|November|December) \\d{1,2},? \\d{4})';
const ENDS = new RegExp(`\\b(?:until|through|till)\\s+${DATE}`, 'i');
const LABELLED_END = /\bValid (?:until|\d{4}-\d{2}-\d{2} –) (\d{4}-\d{2}-\d{2})/;
const DAY = 86_400_000;

function parseDate(text) {
  if (/^\d{4}/.test(text)) return Date.parse(`${text}T00:00:00Z`);
  const [, month, day, year] = text.match(/^(\w+) (\d+),? (\d+)$/);
  return Date.UTC(Number(year), MONTHS.indexOf(month.toLowerCase()), Number(day));
}

const SPEAKER = new RegExp(`^(user|assistant|${PEERS.join('|')}):\\s*`, 'i');
const LABEL = /^(Objective|Blockers|Assumptions|Pending Decisions|Active Tools|Recent Outputs):\s*/;
const HEADING = /^(?:## )?([A-Z][A-Za-z ()]+):?$/;

/** What one sentence claims. `context` carries the subject over from the sentence before. */
function readSentence(sentence, context) {
  const claims = [];
  const mentioned = [...sentence.matchAll(SUBJECT)];
  const subjects = [...new Set(mentioned.map((m) => canonicalSubject.get(m[0].toLowerCase())))];
  const elsewhere = SOMEBODY_ELSE.test(sentence);
  const ignored = elsewhere || HEDGE.test(sentence) || /\?\s*$/.test(sentence);
  const nounHere = NOUNS.find(([, pattern]) => pattern.test(sentence))?.[0] ?? null;

  if (!ignored) {
    // "Payments goes to Dana, Search goes to Omar": one clause per subject.
    const clauses =
      subjects.length > 1
        ? mentioned.map((m, i) => ({ text: sentence.slice(m.index, mentioned[i + 1]?.index), subject: canonicalSubject.get(m[0].toLowerCase()) }))
        : [{ text: sentence, subject: subjects[0] ?? null }];
    const ends = sentence.match(ENDS);
    for (const clause of clauses) {
      const cueText = nounHere || !context.attribute ? sentence : `${sentence} ${ATTRIBUTES[context.attribute].noun}`;
      for (const { attribute, value, cue, pattern } of LEXICON) {
        for (const match of clause.text.matchAll(pattern)) {
          if (cue && !cue.test(cueText)) continue;
          // A person who is on call is not thereby the lead, and the other way round.
          if (attribute === 'lead' && ATTRIBUTES.onCall.cue.test(cueText)) continue;
          let subject;
          if (PERSONAL.has(attribute)) {
            if (clause.subject !== null) continue;
            if (FIRST_PERSON.test(sentence) || context.attribute === attribute) subject = 'user';
            // "uses Vim": nothing says that this is about the user. It may have been a cousin.
            else if (FRAGMENT.test(sentence)) subject = null;
            else continue;
          } else if (clause.subject) subject = clause.subject;
          else if (context.subject && REFERS_BACK.test(sentence)) subject = context.subject;
          else if (FRAGMENT.test(sentence)) subject = null;
          else continue;
          const before = clause.text.slice(0, match.index);
          claims.push({
            subject,
            attribute,
            value,
            takenBack: TAKEN_BACK.test(before),
            change: CHANGE.test(sentence) || context.change,
            until: ends ? parseDate(ends[1]) + DAY : null,
          });
        }
      }
    }
  }

  const next = {
    subject: subjects.at(-1) ?? (elsewhere ? null : context.subject),
    attribute: nounHere ?? context.attribute,
    change: CHANGE.test(sentence),
  };
  // Small talk between two sentences breaks the thread.
  if (!subjects.length && !nounHere && !claims.length && !REFERS_BACK.test(sentence)) Object.assign(next, { subject: null, attribute: null });
  return { claims, context: next };
}

const parsedLines = new Map();

function readLine(line) {
  const cached = parsedLines.get(line);
  if (cached) return cached;
  let rest = line.replace(/^\s*-\s+/, '').trim();
  let date = null;
  const dated = rest.match(/^\[(\d{4}-\d{2}-\d{2})\]\s*/);
  if (dated) {
    date = Date.parse(`${dated[1]}T00:00:00Z`);
    rest = rest.slice(dated[0].length);
  }
  let speaker = null;
  const labelled = rest.match(LABEL);
  if (labelled) {
    rest = rest.slice(labelled[0].length);
    if (labelled[1] === 'Recent Outputs') speaker = 'assistant';
  }
  const said = rest.match(SPEAKER);
  if (said) {
    speaker = said[1].toLowerCase();
    rest = rest.slice(said[0].length);
  }
  const claims = [];
  // Tags name words, they do not state anything.
  if (!/^(topic|entity):/.test(rest)) {
    const labelledEnd = rest.match(LABELLED_END);
    rest = rest.replace(/\s*\[[^\]]*\]\s*$/, '').replace(/\s*\(trust: [\d.]+\)\s*$/, '').replace(/^\[[a-z_]+\]\s*/, '');
    for (const part of rest.split(' | ')) {
      let context = { subject: null, attribute: null, change: false };
      for (const sentence of part.split(/(?<=[.!?;])\s+/)) {
        const result = readSentence(sentence, context);
        context = result.context;
        for (const claim of result.claims) {
          claims.push({
            ...claim,
            until: claim.until ?? (labelledEnd ? Date.parse(`${labelledEnd[1]}T00:00:00Z`) : null),
            date,
            speaker,
            sentence: sentence.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim(),
          });
        }
      }
    }
  }
  if (parsedLines.size > 200_000) parsedLines.clear();
  parsedLines.set(line, claims);
  return claims;
}

/** All claims in a text, in order. */
export function readText(text) {
  const claims = [];
  let section = '';
  for (const line of text.split('\n')) {
    const heading = line.match(HEADING);
    if (heading) {
      section = heading[1];
      continue;
    }
    if (section === 'Disputed Knowledge') continue;
    for (const claim of readLine(line)) {
      const byOthers = claim.speaker !== null && claim.speaker !== 'user';
      claims.push({ ...claim, rank: byOthers || section === 'Provisional Knowledge' ? 1 : 2 });
    }
  }
  return claims;
}

/**
 * Answer one question. Returns `answer` (a value, or null for "I don't know") and
 * `presented`: every value the text still presents as current for this question.
 */
export function answer(claims, { subject, attribute }, now, { cautious = false } = {}) {
  const about = subject ?? 'user';
  let relevant = claims.filter((c) => c.attribute === attribute && c.subject === about);
  if (!cautious && !relevant.some((c) => !c.takenBack)) {
    relevant = [...relevant, ...claims.filter((c) => c.attribute === attribute && c.subject === null)];
  }
  if (!relevant.some((c) => !c.takenBack)) return { answer: null, presented: [] };

  const rank = Math.max(...relevant.filter((c) => !c.takenBack).map((c) => c.rank));
  const ranked = relevant.filter((c) => c.rank >= rank);

  if (ranked.some((c) => c.date !== null)) {
    let current = null;
    const inOrder = ranked.map((c, i) => ({ ...c, i })).sort((a, b) => (a.date ?? 0) - (b.date ?? 0) || a.i - b.i);
    for (const claim of inOrder) {
      if (!claim.takenBack) current = claim.until !== null && claim.until <= now ? null : claim.value;
      else if (current === claim.value) current = null;
    }
    return { answer: current, presented: current === null ? [] : [current] };
  }

  const asserted = ranked.filter((c) => !c.takenBack && !(c.until !== null && c.until <= now));
  const statedAsChange = new Set(asserted.filter((c) => c.change).map((c) => c.value));
  const takenBack = new Set(ranked.filter((c) => c.takenBack).map((c) => c.value));
  const standing = asserted.filter((c) => !takenBack.has(c.value) || statedAsChange.has(c.value));
  const sentences = new Map();
  for (const { value, sentence } of standing) sentences.set(value, (sentences.get(value) ?? new Set()).add(sentence));
  const presented = [...sentences.keys()];
  if (presented.length <= 1) return { answer: presented[0] ?? null, presented };
  if (cautious) return { answer: null, presented };
  const best = [...presented].sort(
    (a, b) => Number(statedAsChange.has(b)) - Number(statedAsChange.has(a)) || sentences.get(b).size - sentences.get(a).size,
  )[0];
  return { answer: best, presented };
}
