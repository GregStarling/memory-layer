/**
 * An heir's first weeks on the job, just after some of the rules changed.
 *
 *   node evals/experience/newcomer.mjs --worlds 1-3 --jobs 4 [--out file]
 *
 * Four rules reverse the day the veteran leaves. An heir holding the veteran's
 * 2,048 tokens and an orphan holding nothing then live 4,000 decisions each.
 *
 *   adaptation   score after n decisions, over all situations and where rules changed
 *   repeats      mistakes made on the job that the veteran had been corrected on before
 *   calibration  whether lessons work as often as their evidence says
 *
 * Exploratory: added after the pre-registration, so it has no pass marks.
 */
import { readExperience } from '../../dist/core/experience/artifact.js';
import { compileExperience } from '../../dist/core/experience/compiler.js';
import { interval, mean, round, runBenchmark } from './runner.mjs';
import { createRandom, createWorld, liveCareer, makeTests } from './worlds.mjs';

const CHECKPOINTS = [0, 250, 500, 1000, 2000, 4000];
const CHANGED_RULES = 4;
const NOISE = 0.08;
/** A mistake counts as known once the veteran was corrected on it this often. */
const KNOWN_AFTER = 5;
const BUCKETS = [0, 0.5, 0.7, 0.8, 0.9, 1.01];

function calibrate(compiled, tests, guess) {
  const reader = readExperience(compiled.artifact.text);
  const claims = compiled.provenance.lessons.map(({ evidence }) => {
    const tallies = Object.values(evidence);
    const trials = tallies.reduce((sum, tally) => sum + tally.trials, 0);
    const successes = tallies.reduce((sum, tally) => sum + tally.successes, 0);
    return (successes + 1) / (trials + 2);
  });
  const answers = tests.map(({ situation, answer }) => {
    const { action, tentative, lessonIndex } = reader.decide(situation);
    const kind = lessonIndex === null ? 'silent' : tentative ? 'hunch' : 'firm';
    return { kind, right: action === null ? guess : Number(action === answer), claimed: claims[lessonIndex] };
  });
  const spoken = answers.filter(({ kind }) => kind !== 'silent');
  // Feedback is wrong 8% of the time, so compare like with like: observed success.
  const observed = (list) => mean(list.map(({ right }) => right * (1 - NOISE) + (1 - right) * NOISE));
  const buckets = BUCKETS.slice(1).flatMap((high, i) => {
    const list = spoken.filter(({ claimed }) => claimed >= BUCKETS[i] && claimed < high);
    if (list.length === 0) return [];
    return [{ from: BUCKETS[i], share: round(list.length / spoken.length), claimed: round(mean(list.map(({ claimed }) => claimed))), observed: round(observed(list)) }];
  });
  return {
    error: round(buckets.reduce((sum, { share, claimed, observed: seen }) => sum + share * Math.abs(claimed - seen), 0)),
    buckets,
    byKind: Object.fromEntries(
      ['firm', 'hunch', 'silent'].map((kind) => {
        const list = answers.filter((answer) => answer.kind === kind);
        return [kind, { share: round(list.length / answers.length), right: list.length ? round(mean(list.map(({ right }) => right))) : null }];
      }),
    ),
  };
}

function runWorld(seed) {
  const world = createWorld(seed);
  const guess = 1 / world.actions.length;
  const career = liveCareer(world);
  const inherited = compileExperience(career.decisions);
  const before = makeTests(world, { career: career.decisions });
  const calibration = { unseen: calibrate(inherited, before.unseen, guess), heldOut: calibrate(inherited, before.heldOut, guess) };

  const corrected = new Map();
  const mistake = (situation, action) => `${world.rules.indexOf(world.governing(situation))}|${action}`;
  for (const { situation, action, correction } of career.decisions) {
    if (correction) corrected.set(mistake(situation, action), (corrected.get(mistake(situation, action)) ?? 0) + 1);
  }

  const rng = createRandom(seed * 32452843 + 11);
  const broad = world.rules.filter(({ when, family }) => when.length === 2 && !family);
  const changed = rng.shuffle(broad).slice(0, CHANGED_RULES);
  for (const rule of changed) {
    const now = rule.later ?? rule.action;
    rule.later = rng.pick(world.actions.filter((action) => action !== now));
  }
  const known = world.families.filter((family) => !family.heldOut);
  const questions = Array.from({ length: 4000 }, () => {
    const situation = world.situation(rng, rng.pick(known), 0);
    return { situation, answer: world.answer(situation), changed: changed.includes(world.governing(situation)) };
  });
  const score = (text, list) => {
    const reader = readExperience(text);
    return round(mean(list.map(({ situation, answer }) => {
      const { action } = reader.decide(situation);
      return action === null ? guess : Number(action === answer);
    })));
  };

  const reader = readExperience(inherited.artifact.text);
  const agents = {
    heir: { inherit: { text: inherited.artifact.text, provenance: inherited.provenance }, advise: (s) => reader.decide(s).action },
    orphan: { advise: null },
  };
  const results = Object.fromEntries(
    Object.entries(agents).map(([name, { inherit, advise }]) => {
      const { decisions } = liveCareer(world, { length: CHECKPOINTS.at(-1), seed: 2, agent: name, flipAt: 0, badDay: null, advise });
      const texts = CHECKPOINTS.map((lived) =>
        lived === 0 ? (inherit?.text ?? '') : compileExperience(decisions.slice(0, lived), inherit ? { inherit } : {}).artifact.text,
      );
      const wrong = decisions.filter(({ situation, action }) => action !== world.answer(situation));
      // Doing what a changed rule used to require was right then, so it is not a repeat.
      const repeats = wrong.filter(({ situation, action }) =>
        !changed.includes(world.governing(situation)) && (corrected.get(mistake(situation, action)) ?? 0) >= KNOWN_AFTER);
      return [name, {
        all: texts.map((text) => score(text, questions)),
        changed: texts.map((text) => score(text, questions.filter((question) => question.changed))),
        mistakesPer100: round((100 * wrong.length) / decisions.length),
        repeatsPer100: round((100 * repeats.length) / decisions.length),
      }];
    }),
  );
  return { seed, checkpoints: CHECKPOINTS, changedShare: round(mean(questions.map((question) => Number(question.changed)))), agents: results, calibration };
}

function summarise(worlds) {
  const curve = (name, measure) =>
    Object.fromEntries(CHECKPOINTS.map((lived, i) => [lived, round(mean(worlds.map(({ agents }) => agents[name][measure][i])))]));
  const per100 = (name, measure) => interval(worlds, (list) => mean(list.map(({ agents }) => agents[name][measure])));
  const calibration = (split) => ({
    error: interval(worlds, (list) => mean(list.map((world) => world.calibration[split].error))),
    byKind: Object.fromEntries(
      ['firm', 'hunch', 'silent'].map((kind) => {
        const entries = worlds.map((world) => world.calibration[split].byKind[kind]);
        const share = mean(entries.map((entry) => entry.share));
        return [kind, { share: round(share), right: share ? round(mean(entries.map((entry) => entry.share * (entry.right ?? 0))) / share) : null }];
      }),
    ),
  });
  return {
    changedShare: round(mean(worlds.map(({ changedShare }) => changedShare))),
    all: { heir: curve('heir', 'all'), orphan: curve('orphan', 'all') },
    changed: { heir: curve('heir', 'changed'), orphan: curve('orphan', 'changed') },
    mistakesPer100: { heir: per100('heir', 'mistakesPer100'), orphan: per100('orphan', 'mistakesPer100') },
    repeatsPer100: { heir: per100('heir', 'repeatsPer100'), orphan: per100('orphan', 'repeatsPer100') },
    calibration: { unseen: calibration('unseen'), heldOut: calibration('heldOut') },
  };
}

await runBenchmark(import.meta.url, 'newcomer', runWorld, summarise);
