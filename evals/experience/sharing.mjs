/**
 * Can agents share experience without sharing memories?
 *
 *   node evals/experience/sharing.mjs --worlds 1-3 --jobs 4 [--out file]
 *
 * Ten agents each live 10,000 decisions, mostly in different problem families.
 *
 *   alone    the average of ten agents who never talk
 *   relayed  each adopts the previous agent's 2,048 tokens, then lives
 *   pooled   the evidence of all ten merged and compiled once
 *
 * Also plants secrets in the raw history and looks for them in what is shared.
 */
import { compileExperience } from '../../dist/core/experience/compiler.js';
import { createExperienceLedger } from '../../dist/core/experience/ledger.js';
import { decideFrom, interval, mean, primary, round, runBenchmark, scoreSplits } from './runner.mjs';
import { createWorld, liveCareer, makeTests } from './worlds.mjs';

const AGENTS = 10;
const EACH = 10_000;

function runWorld(seed) {
  const world = createWorld(seed, { flipShare: 0 });
  const known = world.families.filter((family) => !family.heldOut);
  const lives = Array.from({ length: AGENTS }, (_, i) =>
    liveCareer(world, {
      length: EACH,
      seed: 100 + i,
      agent: `agent-${i}`,
      flipAt: 0,
      badDay: null,
      families: [known[i % 9], known[(i + 3) % 9]],
    }).decisions,
  );
  const tests = makeTests(world, { career: lives.flat() });
  const guess = 1 / world.actions.length;
  const score = (text) => round(primary(scoreSplits(tests, guess, decideFrom(text))));

  const alone = lives.map((decisions) => score(compileExperience(decisions).artifact.text));
  let relay = null;
  const relayed = lives.map((decisions) => {
    relay = compileExperience(decisions, relay ? { inherit: { text: relay.artifact.text, provenance: relay.provenance } } : {});
    return score(relay.artifact.text);
  });
  const team = createExperienceLedger();
  for (const decisions of lives) team.observe(decisions);
  const pooledCompile = compileExperience(team.lived());
  // Telling the team everything a second time must change nothing.
  for (const decisions of lives) team.observe(decisions);
  const repeated = compileExperience(team.lived()).artifact.text === pooledCompile.artifact.text;

  // Secrets: one unique to each of 200 decisions, one client named by a single source.
  const secrets = Array.from({ length: 200 }, (_, i) => `secret-${seed}-${i}`);
  const client = `client-${seed}`;
  const private_ = lives[0].map((decision, i) => {
    if (i < 200) return { ...decision, situation: { ...decision.situation, note: secrets[i] } };
    if (decision.source.endsWith('day-0050')) {
      return { ...decision, situation: { ...decision.situation, client }, action: world.actions[0], outcome: 1, correction: undefined };
    }
    return decision;
  });
  const leaks = (options) => {
    const { artifact } = compileExperience(private_, options);
    return {
      uniqueSecrets: secrets.filter((secret) => artifact.text.includes(secret)).length,
      clientNamedByOneSource: artifact.text.includes(client),
      decisionIds: private_.filter(({ id }) => artifact.text.includes(id)).length,
    };
  };
  return {
    seed,
    alone: round(mean(alone)),
    bestAlone: Math.max(...alone),
    relayed: relayed.at(-1),
    pooled: score(pooledCompile.artifact.text),
    repetitionChangesNothing: repeated,
    leaks: { byDefault: leaks({}), requiringTwoSources: leaks({ minSources: 2 }) },
  };
}

const summarise = (worlds) => ({
  ...Object.fromEntries(
    ['alone', 'bestAlone', 'relayed', 'pooled'].map((name) => [name, interval(worlds, (list) => mean(list.map((w) => w[name])))]),
  ),
  repetitionChangesNothing: worlds.every((w) => w.repetitionChangesNothing),
  leaks: Object.fromEntries(
    ['byDefault', 'requiringTwoSources'].map((name) => [
      name,
      {
        uniqueSecrets: worlds.reduce((n, w) => n + w.leaks[name].uniqueSecrets, 0),
        worldsLeakingClientName: worlds.filter((w) => w.leaks[name].clientNamedByOneSource).length,
        decisionIds: worlds.reduce((n, w) => n + w.leaks[name].decisionIds, 0),
      },
    ]),
  ),
});

await runBenchmark(import.meta.url, 'sharing', runWorld, summarise);
