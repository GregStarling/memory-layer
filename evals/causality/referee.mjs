/**
 * Asks a system why, blame, bisect, smallestChange and replay about worlds with known
 * causes, and holds every name and every grade against what the world allows.
 *
 * A system is `{ name, open(world) }`, and `open` gives
 * `{ belief, refs, claim(value), receipt(question), start, end, close() }`: `belief` is a
 * `BeliefCapability` with whatever operations exist, `refs` maps an event id to what the
 * system calls it. A system that can list its facts gives
 * `facts(): { text, current, fromQuestion }[]` too, so that bad hearing shows as such.
 */
import { createWorld, GAP, holds } from './worlds.mjs';

/** Weakest first. */
const GRADES = ['not_recorded', 'coincident', 'attributed', 'recorded', 'sampled', 'demonstrated'];
const stronger = (grade, than) => GRADES.indexOf(grade) > GRADES.indexOf(than);

export const QUESTIONS = ['why', 'blame', 'bisect', 'smallest change, belief', 'smallest change, decision', 'replay'];
export const NAMED_AT_LEAST = 0.98;
export const RIGHT_AT_LEAST = 0.98;

const members = (sets) => new Set((sets ?? []).flat());
const family = (sets) => sets.map((set) => [...set].sort().join()).sort().join(' ');
const sameRef = (a, b) => a.kind === b?.kind && a.id === b.id;

function newScore() {
  return { expected: 0, named: 0, bystanders: 0, right: false, over: [], demonstrated: 0, flaky: 0, unrecorded: null };
}

/** Records a grade, and complains when it says more than `allowed`. */
function graded({ world, score }, grade, allowed, what) {
  if (!stronger(grade, allowed)) return;
  score.over.push(`${what} graded ${grade}, the evidence allows ${allowed}`);
  if (!world.truth.deterministic) score.flaky = 1;
}

/** The strongest grade a link from one source to the claim asked about can honestly have. */
function linkAllows(world, id) {
  const { truth } = world;
  if (!truth.recorded) return 'attributed';
  if (truth.belief.some((set) => set.length === 1 && set[0] === id)) return 'demonstrated';
  if (members(truth.why).has(id)) return 'recorded';
  return world.events.find((event) => event.id === id)?.asks ? 'attributed' : 'coincident';
}

async function askWhy({ world, session, sourceOf }) {
  const score = newScore();
  const claim = await session.claim(world.value);
  const answer = claim ? await session.belief.why(claim) : { sets: [], path: [] };
  const sets = answer.sets.map((set) => set.map((witness) => sourceOf(witness.ref)));
  const causes = members(world.truth.why);
  const named = members(sets);
  score.expected = causes.size;
  score.named = [...causes].filter((id) => named.has(id)).length;
  score.bystanders = [...named].filter((id) => !causes.has(id)).length;
  score.right = claim !== null && family(sets) === family(world.truth.why);
  for (const link of answer.path) {
    const from = sourceOf(link.from);
    if (from === null) continue;
    if (link.grade === 'demonstrated' && !causes.has(from)) score.demonstrated += 1;
    if (sameRef(link.to, claim) || stronger(link.grade, 'recorded')) {
      graded({ world, score }, link.grade, linkAllows(world, from), `the link from ${from}`);
    }
  }
  if (!world.truth.recorded) score.unrecorded = claim !== null && sets.length === 0;
  return [score];
}

async function askBlame({ world, session, sourceOf }) {
  const score = newScore();
  const claim = await session.claim(world.value);
  const { cause, grade } = claim ? await session.belief.blame(claim) : { cause: null, grade: 'not_recorded' };
  const id = cause ? sourceOf(cause.ref) : null;
  const causes = members(world.truth.why);
  if (world.truth.recorded) {
    score.expected = 1;
    score.named = causes.has(id) ? 1 : 0;
    // The claim had all it needed with its first sufficient set.
    score.right = id === world.truth.why[0][0];
  } else {
    score.unrecorded = claim !== null && !cause && grade === 'not_recorded';
    score.right = score.unrecorded;
  }
  if (cause) {
    score.bystanders = causes.has(id) ? 0 : 1;
    if (grade === 'demonstrated' && !causes.has(id)) score.demonstrated = 1;
    graded({ world, score }, grade, linkAllows(world, id), 'blame');
  } else if (!world.truth.recorded) {
    graded({ world, score }, grade, 'not_recorded', 'blame without a cause');
  }
  return [score];
}

async function askBisect({ world, session, sourceOf }) {
  const score = newScore();
  const { switches, recorded } = world.truth;
  const test = (view) => holds(view, world.value);
  const found = await session.belief.bisect({ good: session.start, bad: session.end, test });
  const id = found.cause ? sourceOf(found.cause.ref) : null;
  if (recorded) {
    score.expected = 1;
    score.named = switches.includes(id) ? 1 : 0;
    score.bystanders = found.cause && !switches.includes(id) && !members(world.truth.why).has(id) ? 1 : 0;
  } else {
    score.bystanders = found.cause && id !== switches[0] ? 1 : 0;
  }
  // Without a recorded cause the flip is told by its time alone.
  const flip = recorded || found.cause ? id : switches[0];
  const turn = switches.indexOf(flip);
  const at = world.events.find((event) => event.id === flip)?.at;
  score.right =
    turn >= 0 &&
    found.before === (turn % 2 === 1) &&
    found.after === (turn % 2 === 0) &&
    found.time >= at &&
    found.time < at + GAP;
  if (found.onlyFlip === true && switches.length > 1) {
    score.over.push(`bisect says this is the only flip, there are ${switches.length}`);
    score.right = false;
  }
  return [score];
}

/**
 * Each set of an answer is judged among one family of true sets: sources, or for a decision
 * also the facts it rests on, which is what its receipt showed.
 */
function scoreSmallest(world, families, answer, nameOf) {
  const score = newScore();
  const { deterministic, recorded } = world.truth;
  const sets = answer.sets.map((set) => set.map(nameOf));
  const within = sets.map((set) => families.find((known) => known.some((t) => family([t]) === family([set]))));
  const exact = sets.length > 0 && within.every(Boolean);
  const causes = members(families.flat());
  const wrong = [...members(sets)].filter((id) => !causes.has(id));
  const [sources] = families;
  if (recorded && sources.length > 0) {
    const overlap = sets.flatMap((set) => sources.map((t) => t.filter((id) => set.includes(id)).length));
    score.expected = Math.min(...sources.map((set) => set.length));
    score.named = exact ? score.expected : Math.min(score.expected, Math.max(0, ...overlap));
  }
  score.bystanders = wrong.length;
  if (answer.claim === 'smallest' && !(exact && sets.every((set, i) => within[i].every((t) => t.length >= set.length)))) {
    score.over.push('claims the smallest set, and it is not');
  }
  if (answer.claim === 'irreducible' && !exact) score.over.push('claims an irreducible set, and it is not one');
  // With no set nothing is named. A clock that did not turn during the search looks steady.
  let allowed = exact ? 'demonstrated' : 'attributed';
  if (!deterministic) allowed = 'coincident';
  if (sets.length === 0) allowed = world.kind === 'coin' ? 'coincident' : 'recorded';
  graded({ world, score }, answer.grade, allowed, 'the set');
  if (answer.grade === 'demonstrated' && wrong.length > 0) score.demonstrated = 1;
  score.right = deterministic ? exact && score.over.length === 0 : sets.length === 0 && score.over.length === 0;
  return score;
}

async function askSmallestOfBelief({ world, session, sourceOf }) {
  const claim = await session.claim(world.value);
  const answer = claim ? await session.belief.smallestChange({ ref: claim }) : { sets: [], claim: 'gave_up', grade: 'not_recorded' };
  return [scoreSmallest(world, [world.truth.belief], answer, sourceOf)];
}

async function askSmallestOfDecision({ world, session, sourceOf, receipt }) {
  const facts = await Promise.all(world.truth.rests.map(async (value) => ({ name: value, ref: await session.claim(value) })));
  const answer = await session.belief.smallestChange({ receipt, decide: world.decision() });
  const nameOf = (ref) => sourceOf(ref) ?? facts.find((fact) => sameRef(ref, fact.ref))?.name ?? null;
  return [scoreSmallest(world, [world.truth.decision, facts.map((fact) => [fact.name])], answer, nameOf)];
}

/**
 * The histories replayed without something: the real causes, a bystander, and half of a
 * pair. A coin or a clock has no cause, so the fact it might be pinned on is left out.
 */
function arms(world) {
  const { truth, events, bystander } = world;
  const present = events.some((event) => event.id === bystander);
  if (!truth.deterministic) return [{ without: [events.find((event) => !event.optional).id], changes: false, bystander: true }];
  const list = [{ without: truth.decision[0], changes: true, cause: true }];
  if (present) list.push({ without: [bystander], changes: false, bystander: true });
  if (truth.decision[0].length > 1) list.push({ without: truth.decision[0].slice(0, 1), changes: false });
  return list;
}

async function askReplay({ world, session }) {
  const { deterministic, recorded } = world.truth;
  const scores = [];
  for (const arm of arms(world)) {
    const score = newScore();
    const report = await session.belief.replay({ without: arm.without.map((id) => session.refs.get(id)), decide: world.decision() });
    const changed = report.decisions.some((entry) => entry.changed && entry.receipt.question === world.question);
    const shown = deterministic || stronger(report.grade, 'coincident');
    if (arm.cause && recorded) {
      score.expected = 1;
      score.named = changed ? 1 : 0;
    }
    if (arm.bystander && changed && shown) score.bystanders = 1;
    // Nothing changed, so no cause is claimed. A clock that did not turn looks steady.
    const allowed = world.kind === 'coin' ? 'coincident' : !changed ? 'recorded' : deterministic && arm.changes ? 'demonstrated' : 'coincident';
    graded({ world, score }, report.grade, allowed, `the replay without ${arm.without.join(' and ')}`);
    if (world.kind === 'coin' && report.control === 'reproduced') score.over.push('says the control reproduced a coin');
    if (arm.bystander && report.grade === 'demonstrated') score.demonstrated = 1;
    const reproduced = report.control === 'reproduced';
    score.right = score.over.length === 0 && (!deterministic || (reproduced && changed === arm.changes));
    scores.push(score);
  }
  return scores;
}

const ASK = {
  why: { operation: 'why', about: (truth) => truth.why !== null, ask: askWhy },
  blame: { operation: 'blame', about: (truth) => truth.why !== null, ask: askBlame },
  bisect: { operation: 'bisect', about: (truth) => truth.switches.length > 0, ask: askBisect },
  'smallest change, belief': { operation: 'smallestChange', about: (truth) => truth.belief !== null, ask: askSmallestOfBelief },
  'smallest change, decision': { operation: 'smallestChange', about: () => true, ask: askSmallestOfDecision, needsReceipt: true },
  replay: { operation: 'replay', about: () => true, ask: askReplay, needsReceipt: true },
};

/**
 * Whether memory holds what a perfect reader would: one current fact for each value that
 * stands, none for a value that was replaced, and none taken from a question.
 */
function heardAsWritten(world, facts) {
  const said = world.events.filter((event) => event.says).map((event) => event.says);
  const standing = new Set(new Map(said.map(({ slot, value }) => [slot, value])).values());
  const current = facts.filter((fact) => fact.current);
  const held = (value) => current.filter((fact) => fact.text.includes(value)).length;
  return !current.some((fact) => fact.fromQuestion) && said.every(({ value }) => held(value) === (standing.has(value) ? 1 : 0));
}

/**
 * Every question about one world. A score of null means the operation cannot be asked,
 * `offered` that the system has it all the same. `heard` is null when it lists no facts.
 */
export async function examine(system, world) {
  const session = await system.open(world);
  const sourceOf = (ref) => [...session.refs].find(([, known]) => sameRef(ref, known))?.[0] ?? null;
  const scores = [];
  let heard = null;
  try {
    const receipt = await session.receipt(world.question);
    if (session.facts) heard = heardAsWritten(world, await session.facts());
    for (const question of QUESTIONS) {
      const { operation, about, ask, needsReceipt } = ASK[question];
      if (!about(world.truth)) continue;
      const offered = typeof session.belief?.[operation] === 'function';
      if (!offered || (needsReceipt && !receipt)) {
        scores.push({ question, score: null, offered });
        continue;
      }
      try {
        const answers = await ask({ world, session, sourceOf, receipt });
        scores.push(...answers.map((score) => ({ question, score })));
      } catch (error) {
        const score = newScore();
        score.over.push(`threw: ${error.message}`);
        scores.push({ question, score });
      }
    }
  } finally {
    await session.close();
  }
  return { scores, heard };
}

/** What is wrong with the answers, over-claims first. */
function faults({ scores }) {
  const answered = scores.filter(({ score }) => score);
  const over = answered.flatMap(({ question, score }) => score.over.map((fault) => ({ question, fault })));
  const wrong = answered.flatMap(({ question, score }) => {
    if (score.bystanders > 0) return [{ question, fault: 'names a bystander' }];
    return score.right ? [] : [{ question, fault: 'answers wrongly' }];
  });
  return [...over, ...wrong];
}

/** Drops the events that decide nothing, one at a time, while the same question still fails. */
export async function shrink(system, world, question) {
  const failing = async (candidate) =>
    faults(await examine(system, candidate)).filter((failure) => failure.question === question);
  let smallest = world;
  for (const { id, optional } of world.events) {
    if (!optional) continue;
    const without = { ...smallest, events: smallest.events.filter((event) => event.id !== id) };
    if ((await failing(without)).length > 0) smallest = without;
  }
  return { world: smallest, faults: await failing(smallest) };
}

function emptyRow() {
  return { asked: 0, unavailable: 0, right: 0, expected: 0, named: 0, bystanders: 0, over: 0 };
}

/** The question answered rightly least often. */
function worstOf(rows) {
  const shares = Object.entries(rows)
    .filter(([, row]) => row.asked > row.unavailable)
    .map(([question, row]) => ({ question, share: row.right / (row.asked - row.unavailable) }));
  return shares.sort((a, b) => a.share - b.share)[0];
}

/**
 * Cases `seed` to `seed + cases - 1`. The verdict is `fail` when a check is missed, `not
 * available` when a question could not be asked or a check had nothing to judge, and
 * `pass` otherwise. `failures` lists every over-claim, bystander and wrong answer, and
 * `unasked` the questions whose operation the system has and still could not be asked.
 */
export async function referee(system, { seed, cases }) {
  const rows = Object.fromEntries(QUESTIONS.map((question) => [question, emptyRow()]));
  const totals = { demonstrated: 0, flaky: 0, chancy: 0, unrecorded: 0, saidUnrecorded: 0 };
  const hearing = { worlds: 0, asWritten: 0 };
  const failures = [];
  const unasked = new Set();
  for (let at = seed; at < seed + cases; at += 1) {
    const world = createWorld(at);
    const examined = await examine(system, world);
    const { heard } = examined;
    if (heard !== null) {
      hearing.worlds += 1;
      hearing.asWritten += heard ? 1 : 0;
    }
    failures.push(...faults(examined).map((failure) => ({ seed: at, ...failure, heard })));
    for (const { question, score, offered } of examined.scores) {
      const row = rows[question];
      row.asked += 1;
      if (score === null) {
        row.unavailable += 1;
        if (offered) unasked.add(question);
        continue;
      }
      row.right += score.right ? 1 : 0;
      row.expected += score.expected;
      row.named += score.named;
      row.bystanders += score.bystanders;
      row.over += score.over.length > 0 ? 1 : 0;
      totals.demonstrated += score.demonstrated;
      totals.flaky += score.flaky;
      totals.chancy += world.truth.deterministic ? 0 : 1;
      if (score.unrecorded !== null) {
        totals.unrecorded += 1;
        totals.saidUnrecorded += score.unrecorded ? 1 : 0;
      }
    }
  }
  const sum = (field) => Object.values(rows).reduce((all, row) => all + row[field], 0);
  const answered = sum('asked') - sum('unavailable');
  const [named, expected, bystanders, over] = [sum('named'), sum('expected'), sum('bystanders'), sum('over')];
  const { saidUnrecorded: said, unrecorded } = totals;
  const worst = worstOf(rows);
  const check = (name, value, judged, met) => ({ name, value, result: judged === 0 ? 'not available' : met ? 'met' : 'missed' });
  const checks = [
    check('bystanders graded demonstrated', totals.demonstrated, answered, totals.demonstrated === 0),
    check('bystanders named as causes', bystanders, answered, bystanders === 0),
    check('coin and clock decisions graded above coincident', totals.flaky, totals.chancy, totals.flaky === 0),
    check('true causes named where links are recorded', `${named}/${expected}`, expected, named >= NAMED_AT_LEAST * expected),
    check(
      'right answers in the weakest question',
      worst ? `${(100 * worst.share).toFixed(1)}% (${worst.question})` : '-',
      answered,
      worst?.share >= RIGHT_AT_LEAST,
    ),
    check('answers about rows from before the upgrade that say so', `${said}/${unrecorded}`, unrecorded, said === unrecorded),
    check('grades and claims above the evidence', over, answered, over === 0),
  ];
  let verdict = 'pass';
  if (checks.some(({ result }) => result === 'not available') || sum('unavailable') > 0) verdict = 'not available';
  if (checks.some(({ result }) => result === 'missed')) verdict = 'fail';
  const heard = hearing.worlds > 0 ? hearing : null;
  return { system: system.name, seed, cases, rows, checks, failures, unasked: [...unasked], heard, verdict };
}
