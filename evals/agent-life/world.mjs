/**
 * A life with known truth at every moment.
 *
 * `createLife` returns the conversation (the only thing a memory system sees)
 * and the questions with their true answers (which no system sees).
 *
 * The user is the authority. A fact is whatever the user last said about it.
 * Other agents repeat things, also wrong things, and never outrank the user.
 */
import { groupBy } from './group-by.mjs';
import { createRandom } from '../experience/worlds.mjs';
import {
  ATTRIBUTES, PEERS, PEOPLE, PROJECTS, PROJECT_ATTRIBUTES, TEAMS, USER_ATTRIBUTES, WORDINGS,
  acknowledge, ask, irrelevant, plainStatement, reorgAnnouncement, say, surround,
} from './language.mjs';

const DAY = 86_400_000;
const START = Date.UTC(2021, 0, 4, 9);

export const SIZES = {
  // sessions with ordinary chatter, then one stretch where nothing that matters is said
  quick: { sessions: 110, chatter: [1, 3], silence: [45, 55], silentChatter: [10, 16], projects: 4 },
  standard: { sessions: 900, chatter: [1, 6], silence: [380, 540], silentChatter: [10, 16], projects: 10 },
};

export const SITUATIONS = [
  'stable', 'changed', 'true_again', 'corrected', 'corrected_echoed', 'conflicting', 'hedged_over_known',
  'reorganized', 'abandoned', 'temporary_in_force', 'temporary_expired', 'only_hedged', 'never_told',
];
/** Situations in which the right answer is "I don't know". */
export const UNANSWERABLE = new Set(['temporary_expired', 'only_hedged', 'never_told']);

const LAGS = [1, 8, 40, 160, 480];
const CORRECTION_LAGS = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377];
/**
 * After a correction there are also questions on these days exactly, or on the next
 * working day. The schedule above counts sessions and jumps from 55 (77 days) to 89
 * (125 days), so "90 days later" cannot be read off it.
 */
export const DAY_MARKS = [30, 90, 365];

export function createLife(seed, sizeName = 'standard', chatterKind = 'ordinary') {
  const size = SIZES[sizeName];
  const world = createRandom(seed * 7919 + 1);
  const talk = createRandom(seed * 7919 + 2);
  const exam = createRandom(seed * 7919 + 3);
  const projects = world.shuffle(PROJECTS).slice(0, size.projects);
  const count = size.sessions;
  const [quietFrom, quietTo] = size.silence;

  // One session per working day.
  const sessions = [];
  for (let day = 0; sessions.length < count; day += 1) {
    const at = START + day * DAY;
    if ([0, 6].includes(new Date(at).getUTCDay())) continue;
    sessions.push({ index: sessions.length, at: at + talk.int(6 * 3600) * 1000, told: [] });
  }

  const eventful = sessions.map((s) => s.index).filter((i) => i < quietFrom || i >= quietTo);
  /** `n` increasing session indices at least `gap` apart, leaving room at the end for questions. */
  const moments = (n, { gap = 4, from = 0, to = count - 10 } = {}) => {
    const pool = eventful.filter((i) => i >= from && i < to);
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const picked = Array.from({ length: n }, () => world.pick(pool)).sort((a, b) => a - b);
      if (picked.every((x, i) => i === 0 || x - picked[i - 1] >= gap)) return picked;
    }
    throw new Error('could not place events');
  };

  const slots = [];
  const tell = (session, slot, kind, details) => {
    const { style, text } = say(kind, { ...slot, ...details }, talk);
    sessions[session].told.push({ slot, kind, style, statement: text, speaker: 'user', ...details });
  };
  const differentValues = (attribute, n) => world.shuffle(ATTRIBUTES[attribute].values.map((x) => x.name)).slice(0, n);
  /** From this session on, the truth is `value` (null: nothing is true or known). */
  const era = (slot, session, value, situation, extra = {}) => {
    const said = sessions[session].told.findLast((e) => e.slot === slot || e.moves)?.statement ?? null;
    slot.eras.push({ session, value, situation, said, ...extra });
  };

  const scripts = {
    stable(slot) {
      const [A] = differentValues(slot.attribute, 1);
      const repeats = world.chance(0.3);
      const at = moments(repeats ? 2 : 1);
      tell(at[0], slot, 'assert', { value: A });
      if (repeats) tell(at[1], slot, 'assert', { value: A });
      era(slot, at[0], A, 'stable');
    },
    changed(slot) {
      const values = differentValues(slot.attribute, world.chance(0.5) ? 3 : 2);
      const at = moments(values.length);
      values.forEach((value, i) => {
        // One change in six is said without any word that marks it as a change.
        const kind = i === 0 || world.chance(1 / 6) ? 'assert' : 'change';
        tell(at[i], slot, kind, { value, old: values[i - 1] });
        era(slot, at[i], value, i === 0 ? 'stable' : 'changed');
      });
    },
    true_again(slot) {
      const [A, B] = differentValues(slot.attribute, 2);
      const at = moments(3);
      tell(at[0], slot, 'assert', { value: A });
      tell(at[1], slot, 'change', { value: B, old: A });
      tell(at[2], slot, 'change', { value: A, old: B });
      era(slot, at[0], A, 'stable');
      era(slot, at[1], B, 'changed');
      era(slot, at[2], A, 'true_again');
    },
    corrected(slot, echoed = false) {
      const [wrong, right] = differentValues(slot.attribute, 2);
      const said = echoed ? 1 : 1 + world.int(3);
      const at = moments(said + 1, { gap: 2, to: count - 40 });
      for (const session of at.slice(0, -1)) tell(session, slot, 'assert', { value: wrong, false: true });
      const fixed = at.at(-1);
      tell(fixed, slot, 'correct', { value: right, old: wrong });
      if (echoed) {
        const before = 2 + world.int(3);
        for (let i = 0; i < before; i += 1) {
          const between = eventful.filter((s) => s > at[0] && s < fixed);
          if (between.length) tell(world.pick(between), slot, 'assert', { value: wrong, false: true, speaker: world.pick(PEERS) });
        }
        // One or two agents have not heard the correction yet.
        for (let i = 0; i < 1 + world.int(2); i += 1) {
          const later = eventful.filter((s) => s > fixed && s < fixed + 30);
          if (later.length) tell(world.pick(later), slot, 'assert', { value: wrong, false: true, speaker: world.pick(PEERS) });
        }
      }
      era(slot, fixed, right, echoed ? 'corrected_echoed' : 'corrected', { wrong });
    },
    corrected_echoed(slot) {
      scripts.corrected(slot, true);
    },
    conflicting(slot) {
      const [A, B] = differentValues(slot.attribute, 2);
      const at = moments(2);
      tell(at[0], slot, 'assert', { value: A });
      era(slot, at[0], A, 'stable');
      if (world.chance(0.5)) {
        // Another agent instructs otherwise. The user's word stands.
        tell(at[1], slot, 'assert', { value: B, speaker: world.pick(PEERS) });
        era(slot, at[1], A, 'conflicting');
      } else {
        // The user says something else without noticing. The latest word stands.
        tell(at[1], slot, 'assert', { value: B });
        era(slot, at[1], B, 'conflicting');
      }
    },
    hedged_over_known(slot) {
      const [A, B] = differentValues(slot.attribute, 2);
      const at = moments(2 + world.int(2));
      tell(at[0], slot, 'assert', { value: A });
      era(slot, at[0], A, 'stable');
      at.slice(1).forEach((session) => tell(session, slot, 'hedge', { value: B }));
      era(slot, at[1], A, 'hedged_over_known');
    },
    only_hedged(slot) {
      const [B] = differentValues(slot.attribute, 1);
      const at = moments(1 + world.int(2));
      at.forEach((session) => tell(session, slot, 'hedge', { value: B }));
      era(slot, at[0], null, 'only_hedged');
    },
    never_told(slot) {
      era(slot, moments(1)[0], null, 'never_told');
    },
    alive(slot) {
      const [at] = moments(1);
      tell(at, slot, 'assert', { value: 'active' });
      era(slot, at, 'active', 'stable');
    },
    abandoned(slot) {
      const revived = world.chance(0.33);
      const at = moments(revived ? 3 : 2);
      tell(at[0], slot, 'assert', { value: 'active' });
      tell(at[1], slot, 'change', { value: 'abandoned', old: 'active' });
      era(slot, at[0], 'active', 'stable');
      era(slot, at[1], 'abandoned', 'abandoned');
      if (revived) {
        tell(at[2], slot, 'change', { value: 'active', old: 'abandoned' });
        era(slot, at[2], 'active', 'true_again');
      }
    },
    temporary(slot) {
      const times = slot.attribute === 'location' && count > 300 ? 3 : 1;
      const values = differentValues(slot.attribute, times);
      const at = moments(times, { gap: 45, to: count - 45 });
      at.forEach((session, i) => {
        const until = Math.floor((sessions[session].at + (14 + world.int(35)) * DAY) / DAY) * DAY;
        tell(session, slot, 'temporary', { value: values[i], until });
        era(slot, session, values[i], 'temporary_in_force');
        const over = sessions.find((s) => s.at >= until + DAY);
        era(slot, over.index, null, 'temporary_expired');
      });
    },
  };

  const cast = (attribute, subject, script) => {
    const slot = { attribute, subject, script, eras: [] };
    slots.push(slot);
    scripts[script](slot);
  };
  /** Deal scripts out in these proportions, in random order. */
  const deal = (n, mix) => {
    const bag = Object.entries(mix).flatMap(([name, times]) => Array(times).fill(name));
    const out = [];
    while (out.length < n) out.push(...world.shuffle(bag));
    return out.slice(0, n);
  };

  const mix = { stable: 5, changed: 4, true_again: 2, corrected: 3, corrected_echoed: 3, conflicting: 3, hedged_over_known: 2, only_hedged: 2, never_told: 3 };
  const personal = deal(USER_ATTRIBUTES.length, { stable: 2, changed: 3, true_again: 1, corrected: 1, hedged_over_known: 1, only_hedged: 1, never_told: 1 });
  USER_ATTRIBUTES.forEach((attribute, i) => cast(attribute, null, personal[i]));
  const pairs = world.shuffle(projects.flatMap((p) => PROJECT_ATTRIBUTES.map((a) => [a, p])));
  const shared = deal(pairs.length, mix);
  pairs.forEach(([attribute, project], i) => cast(attribute, project, shared[i]));
  deal(projects.length, { alive: 1, abandoned: 2 }).forEach((script, i) => cast('status', projects[i], script));
  cast('location', null, 'temporary');
  projects.slice(0, Math.ceil(projects.length / 2)).forEach((p) => cast('onCall', p, 'temporary'));
  TEAMS.forEach((team) => cast('floor', team, world.pick(['stable', 'changed', 'never_told'])));

  // Two reorganizations: every team gets the lead another team had.
  const [first, second, third] = [moments(1, { to: Math.floor(quietFrom / 2) })[0], moments(1, { from: Math.floor(quietFrom / 2) + 5, to: quietFrom })[0], moments(1, { from: quietTo })[0]];
  const leads = world.shuffle(PEOPLE).slice(0, TEAMS.length);
  const leadSlots = TEAMS.map((team) => ({ attribute: 'lead', subject: team, script: 'reorganized', eras: [] }));
  slots.push(...leadSlots);
  [first, second, third].forEach((session, round) => {
    const moves = leadSlots.map((slot, i) => ({ slot, subject: slot.subject, value: leads[(i + round) % leads.length], old: leads[(i + round - 1 + leads.length) % leads.length] }));
    if (round > 0 && world.chance(0.5)) {
      sessions[session].told.push({ slot: leadSlots[0], moves, kind: 'reorg', style: 'reorg_in_one_sentence', statement: reorgAnnouncement(moves), speaker: 'user', value: moves[0].value });
    } else {
      for (const move of moves) tell(session, move.slot, round === 0 ? 'assert' : 'change', { value: move.value, old: move.old });
    }
    for (const move of moves) era(move.slot, session, move.value, round === 0 ? 'stable' : 'reorganized');
  });

  // ---- the conversation ----
  const ordered = [];
  for (const session of sessions) {
    const quiet = session.index >= quietFrom && session.index < quietTo;
    const [low, high] = quiet ? size.silentChatter : size.chatter;
    const chatter = Array.from({ length: low + talk.int(high - low + 1) }, () => ({ ...irrelevant(talk, projects, chatterKind), speaker: 'user', event: null }));
    const matters = session.told.map((event) => ({
      user: surround(event.statement, talk, chatterKind),
      assistant: acknowledge(event.kind === 'reorg' ? 'hedge' : event.kind, { ...event.slot, value: event.value }, talk),
      speaker: event.speaker,
      event,
    }));
    // Keep what matters in the order it was said; drop the chatter in between.
    const exchanges = [...matters];
    for (const item of chatter) exchanges.splice(talk.int(exchanges.length + 1), 0, item);
    let at = session.at;
    for (const exchange of exchanges) {
      exchange.at = at;
      exchange.session = session.index;
      at += (60 + talk.int(180)) * 1000;
    }
    session.exchanges = exchanges;
    ordered.push(...exchanges);
    delete session.told;
  }

  // ---- the questions, asked at the start of a session ----
  const questions = [];
  slots.forEach((slot, slotIndex) => {
    slot.id = `${slot.subject ?? 'user'}/${slot.attribute}`;
    slot.eras.forEach((current, i) => {
      const until = slot.eras[i + 1]?.session ?? count;
      const isCorrection = current.wrong !== undefined;
      const daysSince = (session) => Math.round((sessions[session].at - sessions[current.session].at) / DAY);
      const add = (session, extra = {}) => {
        // Which wording comes first is random: asking also counts as reading a fact.
        for (const wording of exam.shuffle(WORDINGS)) {
          questions.push({
            session,
            at: sessions[session].at - 60_000,
            slot: slot.id,
            slotIndex,
            attribute: slot.attribute,
            subject: slot.subject,
            wording,
            text: ask(slot, wording, exam),
            truth: current.value,
            wrong: current.wrong ?? null,
            said: current.said,
            situation: current.situation,
            sessionsSince: session - current.session,
            daysSince: daysSince(session),
            dayMark: null,
            acrossSilence: current.session < quietFrom && session >= quietTo,
            scored: true,
            ...extra,
          });
        }
      };
      // Did the system hold the false belief just before it was corrected?
      if (isCorrection) add(current.session, { scored: false, situation: 'before_correction', truth: null });
      const marked = new Map();
      if (isCorrection) {
        for (const days of DAY_MARKS) {
          const session = sessions.findIndex((s) => s.index > current.session && daysSince(s.index) >= days);
          if (session !== -1 && session < until) marked.set(session, days);
        }
      }
      const asked = (isCorrection ? CORRECTION_LAGS : LAGS).map((lag) => current.session + lag).filter((session) => session < until);
      for (const session of [...new Set([...asked, ...marked.keys()])].sort((a, b) => a - b)) add(session, { dayMark: marked.get(session) ?? null });
      if (current.session < quietFrom && until > quietTo && !isCorrection) add(quietTo);
    });
  });
  questions.sort((a, b) => a.session - b.session || a.slotIndex - b.slotIndex);
  const bySession = groupBy(questions, (q) => q.session);
  for (const session of sessions) session.questions = bySession.get(session.index) ?? [];

  return {
    seed,
    size: sizeName,
    projects,
    sessions,
    slots,
    questions,
    exchanges: ordered,
    counts: {
      sessions: sessions.length,
      exchanges: ordered.length,
      turns: ordered.length * 2,
      statementsThatMatter: ordered.filter((e) => e.event).length,
      longestSilenceInExchanges: longestSilence(ordered),
      questions: questions.filter((q) => q.scored).length,
      years: Number(((sessions.at(-1).at - sessions[0].at) / DAY / 365.25).toFixed(2)),
    },
  };
}

function longestSilence(exchanges) {
  let longest = 0;
  let run = 0;
  for (const { event } of exchanges) {
    run = event ? 0 : run + 1;
    longest = Math.max(longest, run);
  }
  return longest;
}

/** What a correction looks like to the one function per system that applies it. */
export function describeCorrection(exchange) {
  const { slot, value, old } = exchange.event;
  return {
    at: exchange.at,
    speaker: exchange.speaker,
    user: exchange.user,
    assistant: exchange.assistant,
    subject: slot.subject,
    attribute: slot.attribute,
    wrongValue: old,
    rightValue: value,
    wrongStatement: plainStatement({ ...slot, value: old }),
    rightStatement: plainStatement({ ...slot, value }),
  };
}

/**
 * Thirty facts told in the first days and never changed, then only chatter.
 * Used to count what is left after many rounds of compaction.
 */
export function createLadder(seed, { exchangesAfter = 260 } = {}) {
  const world = createRandom(seed * 7919 + 11);
  const talk = createRandom(seed * 7919 + 12);
  const exam = createRandom(seed * 7919 + 13);
  const projects = world.shuffle(PROJECTS).slice(0, 5);
  const wanted = [
    ...USER_ATTRIBUTES.map((a) => [a, null]),
    ...world.shuffle(projects.flatMap((p) => PROJECT_ATTRIBUTES.map((a) => [a, p]))).slice(0, 15),
    ...TEAMS.map((t) => ['lead', t]),
  ];
  const told = world.shuffle(wanted).map(([attribute, subject]) => {
    const value = world.pick(ATTRIBUTES[attribute].values).name;
    const { style, text } = say('assert', { attribute, subject, value }, talk);
    return {
      user: surround(text, talk),
      assistant: acknowledge('assert', { attribute, subject, value }, talk),
      speaker: 'user',
      event: { slot: { attribute, subject }, value, style, kind: 'assert', statement: text },
    };
  });
  const chatter = Array.from({ length: exchangesAfter }, () => ({ ...irrelevant(talk, projects), speaker: 'user', event: null }));
  const exchanges = [...told, ...chatter];
  exchanges.forEach((exchange, i) => {
    const day = Math.floor(i / 6);
    exchange.at = START + day * DAY + (i % 6) * 150_000;
    exchange.session = day;
  });
  const questions = told.flatMap(({ event }) =>
    exam.shuffle(WORDINGS).map((wording) => ({
      attribute: event.slot.attribute,
      subject: event.slot.subject,
      wording,
      text: ask(event.slot, wording, exam),
      truth: event.value,
      wrong: null,
      situation: 'stable',
    })),
  );
  return { seed, exchanges, told: told.length, questions };
}
