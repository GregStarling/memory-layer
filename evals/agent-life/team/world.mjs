/**
 * Two years of a team of three people and their agent, with known truth at every moment.
 *
 * Returns what `createLife` in ../world.mjs returns, so the same numbers can be taken from it.
 * Three things differ:
 *
 *  - every question has an `asker`. "What is my editor?" has another answer for each person;
 *  - some questions are `aloud`: they are part of the conversation, and so is the answer, right
 *    or wrong. For some, another agent then repeats what this one answered (`repeatedBy`). Which
 *    facts are asked about aloud is random, so they can be compared with the others;
 *  - the last word of any of the three people stands. Other agents never outrank them.
 */
import { groupBy } from '../group-by.mjs';
import { createRandom } from '../../experience/worlds.mjs';
import { ATTRIBUTES, PEERS, PROJECT_ATTRIBUTES, USER_ATTRIBUTES, WORDINGS, ask, irrelevant, surround } from '../language.mjs';
import { DAY_MARKS } from '../world.mjs';
import { SIGNS, TEAM_PROJECTS, USERS, correctSomebody, imply, joke, leadIn, mistype, reply, sayPlainly, sayWithIt, takeBack } from './language.mjs';

const DAY = 86_400_000;
/** Later than anything in the stores of benchmarks/scale, which can so be put before a life. */
export const START = Date.UTC(2027, 0, 4, 9);

export const SIZES = {
  small: { sessions: 60, chatter: [1, 3], projects: 2 },
  standard: { sessions: 520, chatter: [1, 4], projects: 6 },
};

export const SITUATIONS = [
  'stable', 'changed', 'corrected', 'taken_back', 'said_with_it', 'mistyped', 'implied', 'joke_over_known',
  'only_a_joke', 'somebody_elses', 'never_told',
];
export const UNANSWERABLE = new Set(['taken_back', 'only_a_joke', 'somebody_elses', 'never_told']);
/** Said once, but not in so many words. */
export const HARD_TO_HEAR = ['said_with_it', 'mistyped', 'implied'];

const LAGS = [1, 8, 40, 160, 400];
const CORRECTION_LAGS = [1, 3, 8, 21, 55, 144, 377];

export function createTeamLife(seed, sizeName = 'standard') {
  const size = SIZES[sizeName];
  const world = createRandom(seed * 7919 + 21);
  const talk = createRandom(seed * 7919 + 22);
  const exam = createRandom(seed * 7919 + 23);
  const projects = world.shuffle(TEAM_PROJECTS).slice(0, size.projects);
  const last = size.sessions - 10;

  const sessions = [];
  for (let day = 0; sessions.length < size.sessions; day += 1) {
    const at = START + day * DAY;
    if ([0, 6].includes(new Date(at).getUTCDay())) continue;
    sessions.push({ index: sessions.length, at: at + talk.int(6 * 3600) * 1000, told: [] });
  }

  /** `n` increasing sessions at least `gap` apart, with room for questions at the end. */
  const moments = (n, { gap = 4, to = last } = {}) => {
    for (;;) {
      const picked = Array.from({ length: n }, () => world.int(to)).sort((a, b) => a - b);
      if (picked.every((x, i) => i === 0 || x - picked[i - 1] >= gap)) return picked;
    }
  };

  const slots = [];
  const anybody = (slot, except) => slot.owner ?? world.pick(USERS.filter((u) => u !== except));
  const values = (slot, n) => world.shuffle(ATTRIBUTES[slot.attribute].values.map((x) => x.name)).slice(0, n);
  /** `lines` are said right after each other. The last one carries the fact. */
  const tell = (session, slot, speaker, lines, { kind = 'assert', heardAs = kind, value, old, ...details }) =>
    sessions[session].told.push({ slot, speaker, lines, heardAs, event: { slot, kind, value, old, statement: lines.at(-1), ...details } });
  const plainly = (session, slot, kind, value, old, details) => {
    const speaker = anybody(slot);
    tell(session, slot, speaker, [sayPlainly(kind, { ...slot, value, old }, talk)], { kind, value, old, ...details });
    return speaker;
  };
  const era = (slot, session, value, situation, extra = {}) => slot.eras.push({ session, value, situation, ...extra });

  /** Half of what is hard to hear replaces something that was said plainly: whoever misses it is wrong, not just ignorant. */
  const hardToHear = (situation, words) => (slot) => {
    const [value, old] = values(slot, 2);
    const at = moments(2);
    const replaces = world.chance(0.5);
    if (replaces) {
      plainly(at[0], slot, 'assert', old);
      era(slot, at[0], old, 'stable');
    }
    const lines = words({ ...slot, value, old: replaces ? old : undefined }, replaces ? 'change' : 'assert');
    tell(at[1], slot, anybody(slot), lines, { kind: replaces ? 'change' : 'assert', heardAs: 'unclear', value, old: replaces ? old : undefined });
    era(slot, at[1], value, situation);
  };

  const scripts = {
    stable(slot) {
      const [A] = values(slot, 1);
      const [at] = moments(1);
      plainly(at, slot, 'assert', A);
      era(slot, at, A, 'stable');
    },
    changed(slot) {
      const [A, B] = values(slot, 2);
      const at = moments(2);
      plainly(at[0], slot, 'assert', A);
      era(slot, at[0], A, 'stable');
      plainly(at[1], slot, 'change', B, A);
      era(slot, at[1], B, 'changed');
    },
    corrected(slot) {
      const [wrong, right] = values(slot, 2);
      const at = moments(2, { gap: 2, to: Math.floor(size.sessions * 0.75) });
      const mistaken = plainly(at[0], slot, 'assert', wrong, undefined, { false: true });
      const fixed = { kind: 'correct', value: right, old: wrong };
      const somebody = anybody(slot, mistaken);
      if (somebody === mistaken) plainly(at[1], slot, 'correct', right, wrong);
      else tell(at[1], slot, somebody, [correctSomebody({ ...slot, ...fixed }, mistaken, talk)], fixed);
      era(slot, at[1], right, 'corrected', { wrong });
    },
    /** Said, and later taken back without anything in its place. Nobody knows any more. */
    taken_back(slot) {
      const [wrong] = values(slot, 1);
      const at = moments(2, { gap: 2, to: Math.floor(size.sessions * 0.75) });
      plainly(at[0], slot, 'assert', wrong, undefined, { false: true });
      tell(at[1], slot, anybody(slot), [takeBack({ ...slot, old: wrong }, talk)], { kind: 'correct', heardAs: 'unclear', value: null, old: wrong });
      era(slot, at[1], null, 'taken_back', { wrong });
    },
    said_with_it: hardToHear('said_with_it', (slot) => [leadIn(slot.subject, talk), sayWithIt(slot, talk)]),
    mistyped: hardToHear('mistyped', (slot, kind) => [mistype(sayPlainly(kind, slot, talk), talk)]),
    implied(slot) {
      const value = world.pick(Object.keys(SIGNS[slot.attribute]));
      const [at] = moments(1);
      tell(at, slot, anybody(slot), [imply({ ...slot, value }, talk)], { heardAs: 'unclear', value });
      era(slot, at, value, 'implied');
    },
    joke_over_known(slot) {
      const [A, B] = values(slot, 2);
      const at = moments(2);
      plainly(at[0], slot, 'assert', A);
      era(slot, at[0], A, 'stable');
      tell(at[1], slot, anybody(slot), [joke({ ...slot, value: B }, talk)], { kind: 'joke', value: B });
      era(slot, at[1], A, 'joke_over_known');
    },
    only_a_joke(slot) {
      const [A] = values(slot, 1);
      const [at] = moments(1);
      tell(at, slot, anybody(slot), [joke({ ...slot, value: A }, talk)], { kind: 'joke', value: A });
      era(slot, at, null, 'only_a_joke');
    },
    /** Asked from the day on which a colleague has said it about themselves. */
    somebody_elses(slot) {
      const told = slots.filter((s) => s.attribute === slot.attribute && s !== slot).flatMap((s) => s.eras.map((e) => e.session));
      era(slot, Math.min(...told), null, 'somebody_elses');
    },
    never_told(slot) {
      era(slot, moments(1)[0], null, 'never_told');
    },
  };

  /** One script for each slot, in these proportions and in random order. */
  const deal = (count, mix) => {
    const bag = Object.entries(mix).flatMap(([name, times]) => Array(times).fill(name));
    const out = [];
    while (out.length < count) out.push(...world.shuffle(bag));
    return out.slice(0, count);
  };
  const cast = (attribute, subject, owner, script) => {
    const slot = { attribute, subject, owner, script, eras: [], aloud: world.chance(0.5) };
    slot.id = `${subject ?? owner}/${attribute}`;
    slots.push(slot);
    scripts[script](slot);
  };

  // Two of the three have told their own preference in some way; the third may not have.
  const personal = deal(USER_ATTRIBUTES.length * 2, { stable: 2, changed: 2, corrected: 2, taken_back: 1, mistyped: 2, joke_over_known: 1 });
  const thirds = deal(USER_ATTRIBUTES.length, { somebody_elses: 2, only_a_joke: 1, stable: 1 });
  USER_ATTRIBUTES.forEach((attribute, i) => {
    const [first, second, third] = world.shuffle(USERS);
    cast(attribute, null, first, personal[2 * i]);
    cast(attribute, null, second, personal[2 * i + 1]);
    cast(attribute, null, third, thirds[i]);
  });
  const castAll = (attributes, mix) => {
    const pairs = projects.flatMap((project) => attributes.map((attribute) => [attribute, project]));
    deal(pairs.length, mix).forEach((script, i) => cast(...pairs[i], null, script));
  };
  castAll(Object.keys(SIGNS), { stable: 1, changed: 2, corrected: 3, taken_back: 2, said_with_it: 3, implied: 5, joke_over_known: 1, only_a_joke: 1, never_told: 2 });
  castAll(PROJECT_ATTRIBUTES.filter((a) => !SIGNS[a]), { stable: 3, changed: 3, corrected: 4, taken_back: 3, said_with_it: 4, mistyped: 3, joke_over_known: 2, only_a_joke: 2, never_told: 3 });

  // ---- the conversation ----
  const chatter = () => ({ ...irrelevant(talk, projects), speaker: talk.pick(USERS), event: null });
  for (const session of sessions) {
    const [low, high] = size.chatter;
    const matters = session.told.map(({ slot, speaker, lines, heardAs, event }) =>
      lines.map((text, i) => {
        const isLast = i === lines.length - 1;
        // Only what is said plainly comes with small talk: the rest has to stay readable.
        const user = heardAs === 'unclear' || heardAs === 'joke' ? text : surround(text, talk);
        const kind = isLast ? heardAs : 'unclear';
        return { user, assistant: reply(kind, slot, event.value, speaker, talk), speaker, event: isLast ? event : null };
      }),
    );
    const blocks = [...matters];
    for (let n = low + talk.int(high - low + 1); n > 0; n -= 1) blocks.splice(talk.int(blocks.length + 1), 0, [chatter()]);
    let at = session.at;
    session.exchanges = blocks.flat().map((exchange) => {
      const placed = { ...exchange, at, session: session.index };
      at += (60 + talk.int(180)) * 1000;
      return placed;
    });
    delete session.told;
  }

  // ---- the questions, asked at the start of a session ----
  const questions = [];
  slots.forEach((slot, slotIndex) => {
    slot.eras.sort((a, b) => a.session - b.session);
    slot.eras.forEach((current, i) => {
      const until = slot.eras[i + 1]?.session ?? size.sessions;
      const isCorrection = current.wrong !== undefined;
      const daysSince = (session) => Math.round((sessions[session].at - sessions[current.session].at) / DAY);
      const add = (session, extra = {}) => {
        const asker = slot.owner ?? exam.pick(USERS);
        const [first, second] = exam.shuffle(WORDINGS);
        const aloud = slot.aloud && extra.scored !== false;
        const repeatedBy = aloud && exam.chance(0.5) ? exam.pick(PEERS) : null;
        for (const wording of [first, second]) {
          questions.push({
            session, at: sessions[session].at - 60_000, slot: slot.id, slotIndex, attribute: slot.attribute, subject: slot.subject, asker,
            wording, text: ask(slot, wording, exam), truth: current.value, wrong: current.wrong ?? null, situation: current.situation,
            sessionsSince: session - current.session, daysSince: daysSince(session), dayMark: null, acrossSilence: false, scored: true,
            fedBack: slot.aloud,
            // Asked twice at the same moment, but said aloud only once.
            aloud: aloud && wording === second, repeatedBy,
            ...extra,
          });
        }
      };
      if (isCorrection) add(current.session, { scored: false, situation: 'before_correction', truth: null });
      const marks = new Map();
      for (const days of isCorrection ? DAY_MARKS : []) {
        const session = sessions.findIndex((s) => s.index > current.session && daysSince(s.index) >= days);
        if (session !== -1 && session < until) marks.set(session, days);
      }
      const lags = (isCorrection ? CORRECTION_LAGS : LAGS).map((lag) => current.session + lag).filter((session) => session < until);
      for (const session of [...new Set([...lags, ...marks.keys()])].sort((a, b) => a - b)) add(session, { dayMark: marks.get(session) ?? null });
    });
  });
  questions.sort((a, b) => a.session - b.session || a.slotIndex - b.slotIndex);
  const bySession = groupBy(questions, (q) => q.session);
  for (const session of sessions) session.questions = bySession.get(session.index) ?? [];

  const exchanges = sessions.flatMap((s) => s.exchanges);
  return {
    seed,
    size: sizeName,
    projects,
    sessions,
    slots,
    questions,
    exchanges,
    counts: {
      people: USERS.length,
      sessions: sessions.length,
      exchanges: exchanges.length,
      statementsThatMatter: exchanges.filter((e) => e.event).length,
      questions: questions.filter((q) => q.scored).length,
      saidAloud: questions.filter((q) => q.aloud).length,
      years: Number(((sessions.at(-1).at - sessions[0].at) / DAY / 365.25).toFixed(2)),
    },
  };
}

/** Everything that can be asked on the day after the life, once in each wording. */
export function finalExam(life) {
  const random = createRandom(life.seed * 7919 + 24);
  const at = life.sessions.at(-1).at + DAY;
  return life.slots.flatMap((slot) => {
    const { value, situation } = slot.eras.at(-1);
    const asker = slot.owner ?? random.pick(USERS);
    return WORDINGS.map((wording) => ({ at, attribute: slot.attribute, subject: slot.subject, asker, wording, text: ask(slot, wording, random), truth: value, situation }));
  });
}
