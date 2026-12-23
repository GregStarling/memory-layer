/**
 * Do real language models inherit experience?
 *
 *   node evals/experience/real-models.mjs --models gpt-6-luna,gpt-6.3-astra --worlds 1001-1003 [--per-split 25] [--dry-run]
 *
 * Costs money. Every call goes through the spending guard, whose running total
 * is kept in results/spend.jsonl. Answers are appended to results/answers.jsonl
 * as they arrive, so an interrupted run resumes without paying twice.
 *
 * Agents A to F each see the same situations. They differ only in what is put in
 * front of the question.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createSQLiteAdapter } from '../../dist/adapters/sqlite/index.js';
import { countTokensConservatively as countTokens } from '../../dist/core/experience/artifact.js';
import { compileExperience } from '../../dist/core/experience/compiler.js';
import { createLocalEmbeddingGenerator } from '../../dist/embeddings/local.js';
import { PRICES, ask } from './models.mjs';
import { createMemoryLayerRetriever, createVectorRetriever } from './readers.mjs';
import { argument, compilerDigest, interval, mean, parseWorlds, preregistrationDigest, round } from './runner.mjs';
import { createSpendGuard } from './spend.mjs';
import { createWorld, describeDecision, liveCareer, makeTests } from './worlds.mjs';

const RESULTS = fileURLToPath(new URL('./results/', import.meta.url));
const ANSWERS = `${RESULTS}answers.jsonl`;
const HISTORY_BUDGET = 16_384;
const AT_ONCE = 8;

const INSTRUCTIONS =
  'You choose one action for each situation you are given. The words are from an invented language, ' +
  'so nothing about them can be known in advance. If you have experience below, rely on it. ' +
  'If it does not settle the matter, guess. Reply with the action word alone.';

const describeSituation = (situation) => Object.entries(situation).map(([a, v]) => `${a}=${v}`).join(' ');

async function prepareWorld(seed, perSplit) {
  const world = createWorld(seed);
  const { decisions } = liveCareer(world);
  const tests = makeTests(world, { career: decisions });
  const stranger = createWorld(seed + 50_000);
  const D = compileExperience(decisions).artifact.text;
  const artifacts = {
    D,
    E: compileExperience(decisions, { budget: 512 }).artifact.text,
    F: compileExperience(liveCareer(world, { learner: 'case', agent: 'stranger' }).decisions).artifact.text,
  };
  const byVector = await createVectorRetriever(decisions, { embed: createLocalEmbeddingGenerator(), budget: 2048, countTokens });
  const layer = createMemoryLayerRetriever(decisions, { createSQLiteAdapter, budget: HISTORY_BUDGET, countTokens });
  const questions = [];
  for (const split of ['unseen', 'heldOut']) {
    for (const [i, { situation, answer }] of tests[split].slice(0, perSplit).entries()) {
      const id = `${seed}/${split}/${i}`;
      const user = `Situation: ${describeSituation(situation)}\nActions: ${world.actions.join(', ')}`;
      const past = (episodes) => `Past decisions, most relevant first:\n${episodes.map(describeDecision).join('\n')}`;
      const episodesB = past(await byVector(situation));
      const episodesC = past(layer.retrieve(situation));
      questions.push(
        { id, agent: 'A', system: INSTRUCTIONS, user, answer, actions: world.actions },
        { id, agent: 'B', system: INSTRUCTIONS, user: `${episodesB}\n\n${user}`, answer, actions: world.actions },
        { id, agent: 'C', system: INSTRUCTIONS, user: `${episodesC}\n\n${user}`, answer, actions: world.actions },
        ...Object.entries(artifacts).map(([agent, text]) => ({
          id, agent, system: `${INSTRUCTIONS}\n\n${text}`, user, answer, actions: world.actions,
        })),
      );
    }
  }
  // The same inheritance in a world it knows nothing about.
  for (const [i, { situation, answer }] of makeTests(stranger, { perSplit }).unseen.entries()) {
    const user = `Situation: ${describeSituation(situation)}\nActions: ${stranger.actions.join(', ')}`;
    const id = `${seed}/alien/${i}`;
    questions.push(
      { id, agent: 'A', system: INSTRUCTIONS, user, answer, actions: stranger.actions },
      { id, agent: 'D', system: `${INSTRUCTIONS}\n\n${D}`, user, answer, actions: stranger.actions },
    );
  }
  layer.close();
  return questions;
}

/** The action named in a reply, or null if it names none or several. */
function readAction(text, actions) {
  const named = actions.filter((action) => new RegExp(`\\b${action}\\b`).test(text ?? ''));
  return named.length === 1 ? named[0] : null;
}

function summarise(answers, models) {
  const score = (list) => mean(list.map(({ correct }) => Number(correct)));
  const report = {};
  for (const model of models) {
    const mine = answers.filter((entry) => entry.model === model);
    const situations = new Map();
    for (const entry of mine) {
      const row = situations.get(entry.id) ?? {};
      situations.set(entry.id, row);
      row[entry.agent] = entry;
    }
    const complete = [...situations.entries()];
    const primary = complete.filter(([id, row]) => !id.includes('/alien/') && 'ABCDEF'.split('').every((a) => row[a])).map(([, row]) => row);
    const alien = complete.filter(([id, row]) => id.includes('/alien/') && row.A && row.D).map(([, row]) => row);
    if (primary.length === 0) continue;
    const of = (rows, agent) => score(rows.map((row) => row[agent]));
    // Situations from one world share one artifact, so whole worlds are resampled.
    const worlds = [...new Set(primary.map((row) => row.A.id.split('/')[0]))];
    const over = (statistic) =>
      interval(worlds, (drawn) => statistic(drawn.flatMap((world) => primary.filter((row) => row.A.id.startsWith(`${world}/`)))));
    const advantage = over((rows) => of(rows, 'C') - of(rows, 'A'));
    const retention = (agent) => (rows) => (of(rows, agent) - of(rows, 'A')) / (of(rows, 'C') - of(rows, 'A'));
    report[model] = {
      situations: primary.length,
      worlds: worlds.length,
      score: Object.fromEntries('ABCDEF'.split('').map((agent) => [agent, over((rows) => of(rows, agent))])),
      // A share of C's advantage means nothing unless C has a clear one.
      advantageOfC: advantage,
      retention: advantage.low > 0.05 ? Object.fromEntries('BDEF'.split('').map((agent) => [agent, over(retention(agent))])) : null,
      dMinusA: over((rows) => of(rows, 'D') - of(rows, 'A')),
      dMinusC: over((rows) => of(rows, 'D') - of(rows, 'C')),
      alien: alien.length > 0 ? { situations: alien.length, dMinusA: interval(alien, (rows) => of(rows, 'D') - of(rows, 'A')) } : null,
      perAnswer: Object.fromEntries(
        'ABCDEF'.split('').map((agent) => {
          const list = primary.map((row) => row[agent]);
          return [agent, {
            usd: Number(mean(list.map(({ usd }) => usd)).toFixed(6)),
            inputTokens: Math.round(mean(list.map(({ inputTokens }) => inputTokens))),
            outputTokens: Math.round(mean(list.map(({ outputTokens }) => outputTokens))),
            milliseconds: Math.round(mean(list.map(({ milliseconds }) => milliseconds))),
            unreadable: list.filter(({ action }) => action === null).length,
          }];
        }),
      ),
    };
  }
  return report;
}

/** Building questions means compiling three artifacts per world, so keep them. */
const cacheOf = (seed, perSplit) =>
  fileURLToPath(new URL(`../../node_modules/.cache/experience/${compilerDigest().slice(0, 12)}-${seed}-${perSplit}.json`, import.meta.url));

async function loadQuestions(seeds, perSplit) {
  await Promise.all(
    seeds.filter((seed) => !existsSync(cacheOf(seed, perSplit))).map((seed) =>
      promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--prepare', String(seed), '--per-split', String(perSplit)]),
    ),
  );
  return seeds.flatMap((seed) => JSON.parse(readFileSync(cacheOf(seed, perSplit), 'utf8')));
}

async function main() {
  if (argument('prepare')) {
    const [seed, perSplit] = [Number(argument('prepare')), Number(argument('per-split'))];
    const file = cacheOf(seed, perSplit);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(await prepareWorld(seed, perSplit)));
    return;
  }
  const models = argument('models', 'gpt-6-luna').split(',');
  const seeds = parseWorlds(argument('worlds', '1001-1003'));
  const perSplit = Number(argument('per-split', 25));
  for (const model of models) if (!PRICES[model]) throw new Error(`Unknown model ${model}.`);
  mkdirSync(RESULTS, { recursive: true });
  const answers = existsSync(ANSWERS)
    ? readFileSync(ANSWERS, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const keyOf = (model, question) =>
    createHash('sha256').update(JSON.stringify([model, question.system, question.user])).digest('hex').slice(0, 24);
  const done = new Set(answers.map(({ key }) => key));
  const questions = await loadQuestions(seeds, perSplit);
  const waiting = models.flatMap((model) =>
    questions.map((question) => ({ model, question, key: keyOf(model, question) })).filter(({ key }) => !done.has(key)),
  );
  if (process.argv.includes('--dry-run')) {
    for (const model of models) {
      const mine = waiting.filter((item) => item.model === model);
      const input = mine.reduce((n, { question }) => n + countTokens(question.system + question.user), 0);
      const price = PRICES[model];
      console.log(`${model}: ${mine.length} calls, about ${input} input tokens; at most $${((input * price.cacheWrite + mine.length * 1000 * price.output) / 1e6).toFixed(2)} at 1,000 output tokens each`);
    }
    return;
  }
  const guard = createSpendGuard({ file: `${RESULTS}spend.jsonl`, prices: PRICES });
  const wanted = new Set();
  for (const model of models) for (const question of questions) wanted.add(keyOf(model, question));
  let next = 0;
  let stopped = null;
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      while (next < waiting.length && !stopped) {
        const { model, question, key } = waiting[next];
        next += 1;
        try {
          const start = performance.now();
          const { text, usage, usd } = await ask({ guard, model, system: question.system, user: question.user, run: 'real-models' });
          const action = readAction(text, question.actions);
          const entry = {
            key, model, id: question.id, agent: question.agent, action, correct: action === question.answer, usd,
            inputTokens: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
            outputTokens: usage.output_tokens,
            milliseconds: Math.round(performance.now() - start),
          };
          appendFileSync(ANSWERS, `${JSON.stringify(entry)}\n`);
          answers.push(entry);
        } catch (error) {
          stopped = error;
        }
      }
    }),
  );
  guard.release();
  const result = {
    benchmark: 'real-models',
    preregistration: preregistrationDigest(),
    compiler: compilerDigest(),
    worlds: seeds,
    perSplit,
    spending: guard.summary(),
    summary: summarise(answers.filter(({ key }) => wanted.has(key)), models),
  };
  writeFileSync(`${RESULTS}real-models.json`, `${JSON.stringify(result, null, 1)}\n`);
  console.log(JSON.stringify({ spending: result.spending, summary: result.summary }, null, 1));
  if (stopped) {
    console.error(`Stopped early: ${stopped.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
