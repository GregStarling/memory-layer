/**
 * The amnesia benchmark: how much of a career survives in 2,048 tokens?
 *
 *   node evals/experience/amnesia.mjs --worlds 1-3 --jobs 4 [--kind additive] [--rules 100] [--skip-retrieval] [--out file]
 *
 * Each world runs in its own process. See docs/EXPERIENCE_COMPILER.md for the
 * agents, the measures and what counts as passing.
 */
import { createSQLiteAdapter } from '../../dist/adapters/sqlite/index.js';
import { countTokensConservatively, readExperience } from '../../dist/core/experience/artifact.js';
import { compileExperience } from '../../dist/core/experience/compiler.js';
import { createExperienceLedger } from '../../dist/core/experience/ledger.js';
import { createLocalEmbeddingGenerator } from '../../dist/embeddings/local.js';
import {
  createAdditiveReader,
  createForestReader,
  createMemoryLayerRetriever,
  createNeighbourReader,
  createVectorRetriever,
  voteOverEpisodes,
} from './readers.mjs';
import { argument, decideFrom, interval, mean, primary, round, runBenchmark, scoreSplits } from './runner.mjs';
import { createWorld, liveCareer, makeTests } from './worlds.mjs';

const GENERATIONS = 100;
const RETRIEVAL_CASES = 60;
const FULL_HISTORY_BUDGET = 16_384;

function timed(timings, label, run) {
  const start = performance.now();
  const result = run();
  timings[label] = Math.round(performance.now() - start);
  return result;
}

/** Pass 100 slices of one career down a line of agents, each starting empty. */
export function runLineage(world, { length = 100_000, budget = 2048, generations = GENERATIONS, options = {} } = {}) {
  let compiled = null;
  const slice = length / generations;
  for (let g = 0; g < generations; g += 1) {
    const reader = readExperience(compiled?.artifact.text ?? '');
    const { decisions } = liveCareer(world, {
      length,
      from: g * slice,
      to: (g + 1) * slice,
      agent: `generation-${g}`,
      advise: compiled ? (situation) => reader.decide(situation).action : null,
    });
    compiled = compileExperience(decisions, {
      ...options,
      budget,
      ...(compiled ? { inherit: { text: compiled.artifact.text, provenance: compiled.provenance } } : {}),
    });
  }
  return compiled;
}

async function runWorld(seed) {
  const options = { kind: argument('kind', 'rules'), ruleCount: Number(argument('rules', 40)) };
  const timings = {};
  const world = createWorld(seed, options);
  const career = timed(timings, 'career', () => liveCareer(world));
  const tests = makeTests(world, { career: career.decisions });
  const guess = 1 / world.actions.length;
  const grade = (action, answer) => (action === null ? guess : Number(action === answer));
  const scoreAll = (decide) => scoreSplits(tests, guess, decide);
  const fromArtifact = (compiled) => {
    const reader = readExperience(compiled.artifact.text);
    return { ...scoreAll((s) => reader.decide(s).action), tokens: compiled.artifact.tokens, lessons: compiled.artifact.lessonCount };
  };

  const agents = { A: scoreAll(() => null) };

  // Agent C: every reader of the full history gets a chance to be the best.
  const history = {
    forest: scoreAll(timed(timings, 'forest', () => createForestReader(career.decisions))),
    additive: scoreAll(timed(timings, 'additive', () => createAdditiveReader(career.decisions))),
    neighbours: scoreAll(timed(timings, 'neighbours', () => createNeighbourReader(career.decisions))),
  };
  const unlimited = timed(timings, 'compileUnlimited', () => compileExperience(career.decisions, { budget: 1e9 }));
  history.compilerWithoutLimit = fromArtifact(unlimited);

  const D = timed(timings, 'compile2048', () => compileExperience(career.decisions));
  const E = timed(timings, 'compile512', () => compileExperience(career.decisions, { budget: 512 }));
  agents.D = fromArtifact(D);
  agents.E = fromArtifact(E);
  const other = liveCareer(world, { learner: 'case', agent: 'stranger' });
  agents.F = fromArtifact(compileExperience(other.decisions));
  agents.G = fromArtifact(timed(timings, 'lineage', () => runLineage(world)));

  // Retrieval is slow per question, so it answers a fixed sample of each primary split.
  if (!process.argv.includes('--skip-retrieval')) {
    const embed = createLocalEmbeddingGenerator();
    const countTokens = countTokensConservatively;
    const start = performance.now();
    const byVector = await createVectorRetriever(career.decisions, { embed, budget: 2048, countTokens });
    timings.embedHistory = Math.round(performance.now() - start);
    const layer = timed(timings, 'storeHistory', () =>
      createMemoryLayerRetriever(career.decisions, { createSQLiteAdapter, budget: FULL_HISTORY_BUDGET, countTokens }),
    );
    agents.B = {};
    history.memoryLayer = {};
    const asking = performance.now();
    for (const split of ['unseen', 'heldOut']) {
      const sample = tests[split].slice(0, RETRIEVAL_CASES);
      const b = [];
      const c = [];
      for (const { situation, answer } of sample) {
        b.push(grade(voteOverEpisodes(await byVector(situation), situation), answer));
        c.push(grade(voteOverEpisodes(layer.retrieve(situation), situation), answer));
      }
      agents.B[split] = round(mean(b));
      history.memoryLayer[split] = round(mean(c));
    }
    timings.retrievalPerQuestion = Math.round((performance.now() - asking) / (4 * RETRIEVAL_CASES));
    layer.close();
  }
  const best = Object.keys(history).reduce((a, b) => (primary(history[b]) > primary(history[a]) ? b : a));
  agents.C = { ...history[best], reader: best };

  // H3: revoking must equal never having observed.
  const ledger = createExperienceLedger();
  ledger.observe(career.decisions);
  const removed = ledger.revoke(career.badSource, 'monitoring was broken that day', 0);
  const after = timed(timings, 'recompile', () => compileExperience(ledger.lived()));
  const without = compileExperience(career.decisions.filter(({ source }) => source !== career.badSource));
  const ids = (compiled) => new Set(compiled.provenance.lessons.map(({ id }) => id));
  const [had, has] = [ids(D), ids(after)];
  // Lessons can be worded differently yet advise the same, so compare advice too.
  const [advisedBefore, advisedAfter] = [D, after].map((compiled) => decideFrom(compiled.artifact.text));
  const ordinary = [...tests.unseen, ...tests.heldOut];
  const adviceChanged = mean(ordinary.map(({ situation }) => Number(advisedBefore(situation) !== advisedAfter(situation))));
  const revocation = {
    removedDecisions: removed,
    identical: JSON.stringify(after) === JSON.stringify(without),
    lessonsBefore: had.size,
    lessonsGone: [...had].filter((id) => !has.has(id)).length,
    adviceChanged: round(adviceChanged),
    lessonsNew: [...has].filter((id) => !had.has(id)).length,
    after: fromArtifact(after),
  };

  // H6: nothing learned here may be applied to an unrelated world.
  const stranger = createWorld(seed + 50_000, options);
  const reader = readExperience(D.artifact.text);
  const alien = makeTests(stranger, { perSplit: 300 }).unseen;
  const alienScore = round(mean(alien.map(({ situation, answer }) => grade(reader.decide(situation).action, answer))));

  return { seed, learnerProgress: career.progress, agents, history, revocation, alien: { A: round(guess), D: alienScore }, timings };
}

function summarise(worlds) {
  const average = (list, agent) => mean(list.map(({ agents }) => primary(agents[agent])));
  const bestConventional = (history) =>
    Math.max(...Object.entries(history).filter(([name]) => name !== 'compilerWithoutLimit').map(([, scores]) => primary(scores)));
  const agentsPresent = 'BDEFG'.split('').filter((agent) => worlds[0].agents[agent]);
  const retention = (agent) => (list) =>
    (average(list, agent) - average(list, 'A')) / (average(list, 'C') - average(list, 'A'));
  return {
    score: Object.fromEntries(['A', 'C', ...agentsPresent].sort().map((agent) => [agent, round(average(worlds, agent))])),
    retention: Object.fromEntries(agentsPresent.map((agent) => [agent, interval(worlds, retention(agent))])),
    dMinusC: interval(worlds, (list) => average(list, 'D') - average(list, 'C')),
    bestHistoryReader: worlds.map(({ agents }) => agents.C.reader),
    // Against readers that do not use this compiler at all.
    retentionVersusConventional: interval(worlds, (list) =>
      (average(list, 'D') - average(list, 'A')) /
      (mean(list.map(({ history }) => bestConventional(history))) - average(list, 'A')),
    ),
    dMinusConventional: interval(worlds, (list) =>
      mean(list.map(({ agents, history }) => primary(agents.D) - bestConventional(history))),
    ),
    adviceChangedByRevoking: interval(worlds, (list) => mean(list.map(({ revocation }) => revocation.adviceChanged))),
    incidentBeforeAndAfterRevoking: [
      interval(worlds, (list) => mean(list.map(({ agents }) => agents.D.incident ?? 0))),
      interval(worlds, (list) => mean(list.map(({ revocation }) => revocation.after.incident ?? 0))),
    ],
    revocationIdentical: worlds.every(({ revocation }) => revocation.identical),
    alienHarm: interval(worlds, (list) => mean(list.map(({ alien }) => alien.D - alien.A))),
  };
}

await runBenchmark(import.meta.url, 'amnesia', runWorld, summarise);
