/**
 * Which memories matter? Keep a few of 100,000 decisions, recompile from those
 * alone, and see how much of the improvement survives.
 *
 *   node evals/experience/memory-value.mjs --worlds 1-3 --jobs 4 [--out file]
 *
 *   essential  corrected mistakes, newest first
 *   retrieved  the ones similarity search returns most often
 *   recent     the newest
 *   random     any
 *
 * Also measures single days: what is lost, or gained, by forgetting each one.
 */
import { compileExperience } from '../../dist/core/experience/compiler.js';
import { selectEssential } from '../../dist/core/experience/dream.js';
import { decideFrom, interval, mean, primary, round, runBenchmark, scoreSplits } from './runner.mjs';
import { createRandom, createWorld, liveCareer, makeTests } from './worlds.mjs';

const SIZES = [100, 317, 1000, 3000, 10_000];

function mostRetrieved(decisions, rng, questions = 400, neighbours = 60) {
  const names = [...new Set(decisions.flatMap(({ situation }) => Object.keys(situation)))];
  const ids = new Map();
  const code = (value) => {
    if (value === undefined) return -1;
    if (!ids.has(value)) ids.set(value, ids.size);
    return ids.get(value);
  };
  const width = names.length;
  const table = new Int16Array(decisions.length * width);
  decisions.forEach(({ situation }, r) => names.forEach((name, c) => (table[r * width + c] = code(situation[name]))));
  const hits = new Uint32Array(decisions.length);
  const similarity = new Uint8Array(decisions.length);
  for (let q = 0; q < questions; q += 1) {
    const at = rng.int(decisions.length) * width;
    const counts = new Uint32Array(width + 1);
    for (let r = 0; r < decisions.length; r += 1) {
      let same = 0;
      for (let c = 0; c < width; c += 1) if (table[at + c] >= 0 && table[r * width + c] === table[at + c]) same += 1;
      similarity[r] = same;
      counts[same] += 1;
    }
    let floor = width;
    for (let total = counts[floor]; total < neighbours && floor > 0; total += counts[floor]) floor -= 1;
    for (let r = 0; r < decisions.length; r += 1) if (similarity[r] >= floor) hits[r] += 1;
  }
  return decisions
    .map((decision, r) => ({ decision, hits: hits[r] }))
    .sort((a, b) => b.hits - a.hits)
    .map(({ decision }) => decision);
}

function runWorld(seed) {
  const world = createWorld(seed);
  const { decisions, badSource } = liveCareer(world);
  const tests = makeTests(world, { career: decisions, perSplit: 600 });
  const guess = 1 / world.actions.length;
  const score = (compiled) => scoreSplits(tests, guess, decideFrom(compiled.artifact.text));
  const full = compileExperience(decisions);
  const advantage = primary(score(full)) - guess;
  const kept = (list) => round((primary(score(compileExperience(list))) - guess) / advantage);
  const rng = createRandom(seed * 86028121 + 1);
  const orders = {
    essential: selectEssential(decisions, SIZES.at(-1)),
    retrieved: mostRetrieved(decisions, rng),
    recent: [...decisions].reverse(),
    random: rng.shuffle(decisions),
  };
  const retained = Object.fromEntries(
    Object.entries(orders).map(([name, order]) => [
      name,
      Object.fromEntries(SIZES.map((size) => [size, kept(order.slice(0, size))])),
    ]),
  );

  // Forget one day at a time. The bad day should be the only one worth forgetting.
  const without = (source) => score(compileExperience(decisions.filter((decision) => decision.source !== source)));
  const base = score(full);
  const change = (scores) => ({
    primary: round(primary(scores) - primary(base)),
    incident: round(scores.incident - base.incident),
  });
  const ordinary = rng.shuffle([...new Set(decisions.map(({ source }) => source))].filter((s) => s !== badSource)).slice(0, 3);
  return { seed, retained, forgetting: { badDay: change(without(badSource)), ordinaryDays: ordinary.map((s) => change(without(s))) } };
}

function summarise(worlds) {
  return {
    advantageRetained: Object.fromEntries(
      Object.keys(worlds[0].retained).map((name) => [
        name,
        Object.fromEntries(SIZES.map((size) => [size, interval(worlds, (list) => mean(list.map((w) => w.retained[name][size])))])),
      ]),
    ),
    forgettingBadDay: {
      primary: interval(worlds, (list) => mean(list.map((w) => w.forgetting.badDay.primary))),
      incident: interval(worlds, (list) => mean(list.map((w) => w.forgetting.badDay.incident))),
    },
    forgettingOrdinaryDay: {
      primary: interval(worlds, (list) => mean(list.flatMap((w) => w.forgetting.ordinaryDays.map((d) => d.primary)))),
      incident: interval(worlds, (list) => mean(list.flatMap((w) => w.forgetting.ordinaryDays.map((d) => d.incident)))),
    },
  };
}

await runBenchmark(import.meta.url, 'memory-value', runWorld, summarise);
