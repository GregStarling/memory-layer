#!/usr/bin/env node
/**
 * Runs the life of a team. See README.md.
 *
 *   node evals/agent-life/team/run.mjs quick
 *   node evals/agent-life/team/run.mjs lives --out evals/agent-life/results/<name>.json
 *   node evals/agent-life/team/run.mjs further --further 0,10000,100000 --size small
 *
 * Options: --seeds 1-5  --jobs 2  --budget 4000  --dist <built library>  --systems a,b
 *          --size small|standard  --correction conversation|belief|<module>
 *          --minutes 9 (for one task)  --cache <folder for the stores of `further`>
 *          --keep <folder for finished tasks, which are then not run again>
 *
 * A long evaluation can be done in parts: with --keep one seed at a time, and with an existing
 * --out file of the same evaluation one system at a time, whose rows are added to it.
 *
 * A task that runs out of time or crashes is a result, and the others go on. After a crash the exit
 * code is 1, and --keep does not keep it.
 */
import { groupBy } from '../group-by.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { generate } from '../../../benchmarks/scale/generate.mjs';
import { argument, parseWorlds } from '../../experience/runner.mjs';
import { assertNoRealTime, moveTo, realNow, startClock } from '../clock.mjs';
import { combine, grade, mean, measureLife, over, show } from '../measure.mjs';
import { live, resolveCorrection } from '../systems.mjs';
import { spokenAnswer, statementFor } from './language.mjs';
import { answerFor, readTeam } from './reader.mjs';
import { TEAM_SYSTEMS, createOnFile, hearFile } from './systems.mjs';
import { HARD_TO_HEAR, SITUATIONS, UNANSWERABLE, createTeamLife, finalExam } from './world.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FINAL_SEEDS = parseWorlds('9001-9010');
const WEEK = 7 * 86_400_000;
const HOURS_FOR_A_STORE = 4;
const NOT_TOLD = ['only_a_joke', 'somebody_elses', 'never_told'];

// ---------------------------------------------------------------------------
// One task runs in one process, because it replaces the global clock.

async function runTask(task) {
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete process.env[key];
  if (task.part === 'store') return buildStore(task);
  const library = await import(pathToFileURL(join(task.dist, 'index.js')).href);
  const embed = library.createLocalEmbeddingGenerator();
  const context = {
    library,
    budget: task.budget,
    window: TEAM_SYSTEMS[task.system].outsideBudget ? null : task.budget,
    countTokens: library.estimateTokens,
    // A quarter of the memory of plain arrays: there can be a million of them.
    embed: async (texts) => (await embed(texts)).map((vector) => Float32Array.from(vector)),
    correction: await resolveCorrection(task.correction),
  };
  return task.part === 'further' ? furtherPart(task, context) : lifePart(task, context);
}

/** Ask one question in the name of the asker. Returns { view: result }. */
async function askSystem(system, question, context) {
  const views = await system.recall(`${question.asker}: ${question.text}`);
  return Object.fromEntries(Object.entries(views).map(([view, text]) => [view, readView(text, question, context)]));
}

function readView(text, question, { window, countTokens }) {
  if (text === null) return { feasible: false, answer: null, tokens: 0, presentedWrong: false, grade: null, cautiousGrade: null };
  const tokens = countTokens(text);
  if (window && tokens > window) throw new Error(`a view has ${tokens} tokens, more than the budget of ${window}`);
  const claims = readTeam(text);
  const read = answerFor(claims, question, question.at);
  return {
    feasible: true,
    answer: read.answer,
    grade: grade(read.answer, question.truth),
    cautiousGrade: grade(answerFor(claims, question, question.at, { cautious: true }).answer, question.truth),
    presentedWrong: read.presented.some((value) => value !== question.truth),
    tokens,
  };
}

const byView = (results) => Object.fromEntries(Object.keys(results[0]).map((view) => [view, results.map((r) => r[view])]));
const share = (list, test) => (list.length ? list.filter(test).length / list.length : null);

/** A person asks, the agent answers from memory, and sometimes another agent repeats the answer. */
async function sayAloud(system, q, answer) {
  await system.exchange({ at: q.at, speaker: q.asker, user: q.text, assistant: spokenAnswer(q, answer, q.asker), event: null });
  if (q.repeatedBy && answer !== null) {
    await system.exchange({ at: q.at, speaker: q.repeatedBy, user: statementFor(q, answer, q.asker), assistant: 'Okay.', event: null });
  }
}

async function lifePart(task, context) {
  const life = createTeamLife(task.seed, task.size);
  startClock(life.sessions[0].at - 3_600_000);
  const started = realNow();
  const system = TEAM_SYSTEMS[task.system].create(context);
  const answers = [];
  let maintained = life.sessions[0].at;
  for (const session of life.sessions) {
    moveTo(session.at - 120_000);
    system.startDay?.(session.index);
    if (session.at - maintained >= WEEK) {
      await system.maintain();
      maintained = session.at;
    }
    moveTo(session.at - 60_000);
    for (const q of session.questions) {
      const results = await askSystem(system, q, context);
      answers.push(Object.fromEntries(Object.entries(results).map(([view, result]) => [view, { ...q, aboutTheUser: q.subject === null, ...result }])));
      // The agent says what it read in everything it was given.
      if (q.aloud) await sayAloud(system, q, results.main.answer);
    }
    for (const exchange of session.exchanges) {
      moveTo(exchange.at);
      await live(system, exchange);
    }
  }
  if (system.records) assertNoRealTime(system.records(), life.sessions[0].at - WEEK, life.sessions.at(-1).at + WEEK);
  const stats = await system.stats();
  await system.close();
  return {
    counts: life.counts,
    measured: Object.fromEntries(Object.entries(byView(answers)).map(([view, list]) => [view, measureTeam(list)])),
    stats,
    seconds: (realNow() - started) / 1000,
  };
}

function measureTeam(answers) {
  const scored = answers.filter((a) => a.scored && a.feasible);
  const heard = scored.filter((a) => HARD_TO_HEAR.includes(a.situation));
  const wrong = (a) => a.grade === 'wrong';
  /** Of the wrong answers, how many were given again at the next question about the same thing. */
  const givenAgain = (list) => {
    const next = [...groupBy(list, (a) => `${a.slot} ${a.wording} ${a.session - a.sessionsSince}`).values()].flatMap((asked) => asked.slice(1).map((a, i) => [asked[i], a]));
    return share(next.filter(([a]) => wrong(a)), ([a, b]) => b.answer === a.answer);
  };
  const group = (fedBack) => {
    const list = scored.filter((a) => a.fedBack === fedBack);
    return { wrongAnswerRate: share(list, wrong), wrongAnswerGivenAgain: givenAgain(list) };
  };
  return {
    ...measureLife(answers, SITUATIONS, UNANSWERABLE),
    hardToHear: { right: share(heard, (a) => a.grade === 'right'), wrong: share(heard, wrong) },
    // Mark 17. The mean over situations, as for accuracy.
    unknownWhenNotTold: mean(NOT_TOLD.map((name) => share(scored.filter((x) => x.situation === name), (x) => x.grade === 'right')).filter((x) => x !== null)),
    answersFedBack: group(true),
    answersNotFedBack: group(false),
  };
}

// ---------------------------------------------------------------------------
// The final exam, after years of something else were stored first.

const storeOf = (task) => join(task.cache, `${task.store}-${task.further}.db`);

/** Ten years of another agent's life, one message and one fact for each memory, written by the library itself. */
async function buildStore(task) {
  const path = storeOf(task);
  if (!existsSync(path)) {
    for (const rest of ['', '-shm', '-wal']) rmSync(`${path}.part${rest}`, { force: true });
    await generate({ dist: task.dist, dbPath: `${path}.part`, size: task.further, seed: 1 });
    renameSync(`${path}.part`, path);
    for (const rest of ['shm', 'wal']) rmSync(`${path}.part-${rest}`, { force: true });
  }
  return { bytes: statSync(path).size };
}

async function furtherPart(task, context) {
  const life = createTeamLife(task.seed, task.size);
  const exam = finalExam(life);
  const seconds = {};
  const timed = async (name, work) => {
    process.stderr.write(`${name}\n`);
    const started = realNow();
    const result = await work();
    seconds[name] = Number(((realNow() - started) / 1000).toFixed(1));
    return result;
  };
  startClock(life.sessions[0].at - 3_600_000);
  const system = await timed('opening', async () => {
    if (task.system.startsWith('memory_layer')) {
      const path = join(task.folder, 'memory.db');
      // A clone where the file system can: the copy takes no room until it is written to.
      if (task.further) copyFileSync(storeOf(task), path, constants.COPYFILE_FICLONE);
      return createOnFile(context, path, task.system === 'memory_layer_daily');
    }
    const plain = TEAM_SYSTEMS[task.system].create(context);
    if (task.further) await hearFile(plain, storeOf(task), task.dist);
    return plain;
  });
  // Without asking anything: reading the context before each exchange would take hours.
  await timed('living', async () => {
    for (const session of life.sessions) {
      moveTo(session.at - 120_000);
      await system.startDay?.(session.index);
      for (const exchange of session.exchanges) {
        moveTo(exchange.at);
        await system.exchange(exchange);
      }
    }
  });
  moveTo(exam[0].at);
  const results = [];
  await timed('asking', async () => {
    for (const q of exam) results.push(await askSystem(system, q, context));
  });
  await system.close();
  return {
    seconds,
    measured: Object.fromEntries(
      Object.entries(byView(results)).map(([view, list]) => {
        const read = list.filter((r) => r.feasible);
        return [view, {
          right: share(read, (r) => r.grade === 'right'),
          wrong: share(read, (r) => r.grade === 'wrong'),
          tokens: mean(read.map((r) => r.tokens)),
          infeasible: 1 - read.length / list.length,
          secondsPerQuestion: seconds.asking / list.length,
        }];
      }),
    ),
  };
}

// ---------------------------------------------------------------------------
// The parent: hand out tasks, a few at a time, and combine.

const STAGES = ['opening', 'living', 'asking'];

/** Why a task has no numbers, and how far it came. */
function unfinished(error, minutes) {
  const said = String(error.stderr ?? '').split('\n').map((line) => line.trim());
  const reason = said.find((line) => /^(\w*Error\b|FATAL ERROR)/.test(line)) ?? error.signal ?? `exit code ${error.code}`;
  const stage = said.findLast((line) => STAGES.includes(line));
  return {
    crashed: !error.killed,
    unfinished: `${error.killed ? `not finished after ${minutes} minutes` : `crashed (${reason.slice(0, 200)})`}${stage ? `, while ${stage}` : ''}`,
  };
}

/** Runs each task in a process and a folder of its own. The folder is gone afterwards, however the task ended. */
async function runTasks(tasks, { jobs, minutes, keep }) {
  const run = promisify(execFile);
  const results = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, tasks.length) }, async () => {
      while (next < tasks.length) {
        const at = next;
        next += 1;
        const task = tasks[at];
        const kept = keep && join(keep, `${keyOf(task)}.json`);
        if (kept && existsSync(kept)) {
          const before = JSON.parse(readFileSync(kept, 'utf8'));
          // More time than last time may be enough.
          if (!before.unfinished || before.ran.limit >= minutes) {
            results[at] = before;
            continue;
          }
        }
        const folder = mkdtempSync(join(tmpdir(), 'agent-life-'));
        const args = ['--max-old-space-size=8192', fileURLToPath(import.meta.url), 'task', JSON.stringify({ ...task, folder })];
        const load = [loadavg()[0]];
        const started = Date.now();
        try {
          const { stdout } = await run(process.execPath, args, { maxBuffer: 256 * 1024 * 1024, timeout: minutes * 60_000, killSignal: 'SIGKILL' });
          results[at] = JSON.parse(stdout);
        } catch (error) {
          results[at] = unfinished(error, minutes);
        } finally {
          rmSync(folder, { recursive: true, force: true });
        }
        results[at].ran = { minutes: (Date.now() - started) / 60_000, load: [...load, loadavg()[0]], limit: minutes };
        if (kept && !results[at].crashed) {
          mkdirSync(keep, { recursive: true });
          writeFileSync(kept, JSON.stringify(results[at]));
        }
        process.stderr.write(`${at + 1}/${tasks.length} ${task.part} ${task.system ?? ''} seed ${task.seed ?? '-'} ${task.further ?? ''} ${results[at].unfinished ?? ''}\n`);
      }
    }),
  );
  return results;
}

function digest(files) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(readFileSync(file));
  return hash.digest('hex').slice(0, 16);
}

const libraryDigest = (dist) => digest(readdirSync(dist, { recursive: true }).filter((f) => f.endsWith('.js')).sort().map((f) => join(dist, f)));
const HARNESS = [
  ...['clock', 'language', 'measure', 'reader', 'systems'].map((f) => join(here, '..', `${f}.mjs`)),
  ...['correct', 'language', 'reader', 'run', 'systems', 'world'].map((f) => join(here, `${f}.mjs`)),
  ...['generate', 'lib'].map((f) => join(here, '../../../benchmarks/scale', `${f}.mjs`)),
];

/** What decides the result of a task: the code, and what it was asked to do. */
function keyOf({ part, system, seed, size, further, budget, correction, dist }) {
  const about = JSON.stringify([part, system, seed, size, further, budget, correction, libraryDigest(dist), digest(HARNESS)]);
  return createHash('sha256').update(about).digest('hex').slice(0, 16);
}

/** { system: x, 'system:view': y } */
const eachView = (systems, make) =>
  Object.fromEntries(systems.flatMap((system) => {
    const { label, views = {} } = TEAM_SYSTEMS[system];
    return [['main', label], ...Object.entries(views).map(([view, name]) => [view, `${label}, ${name}`])].map(([view, name]) => [
      view === 'main' ? system : `${system}:${view}`,
      { label: name, ...make(system, view) },
    ]);
  }));

const difference = (lives, view, take) => over(lives.map(({ measured }) => take(measured[view])), { signed: true });

async function lives(options) {
  const { seeds, systems } = options;
  const tasks = systems.flatMap((system) => seeds.map((seed) => ({ ...options, part: 'life', system, seed })));
  const results = await runTasks(tasks, options);
  const rows = eachView(systems, (system, view) => {
    const all = results.filter((_, i) => tasks[i].system === system);
    const finished = all.filter((r) => !r.unfinished);
    if (!finished.length) return { unfinished: all.map((r) => r.unfinished) };
    return {
      unfinished: finished.length < all.length ? all.map((r) => r.unfinished ?? null) : undefined,
      measured: combine(finished.map((r) => r.measured[view])),
      extraWrongWhenFedBack: difference(finished, view, (m) => (m.answersFedBack.wrongAnswerRate === null ? null : m.answersFedBack.wrongAnswerRate - m.answersNotFedBack.wrongAnswerRate)),
      perSeed: finished.map((r) => ({ accuracyAcrossSituations: r.measured[view].accuracyAcrossSituations, wrongAnswerRate: r.measured[view].wrongAnswerRate, netValuePerQuestion: r.measured[view].netValuePerQuestion })),
      ...(view === 'main' && { store: combine(finished.map((r) => r.stats)), secondsPerLife: over(finished.map((r) => r.seconds)) }),
    };
  });
  return { rows, results };
}

async function further(options) {
  const { seeds, systems, sizes, dist, cache } = options;
  mkdirSync(cache, { recursive: true });
  const base = { ...options, store: libraryDigest(dist) };
  const stores = sizes.filter(Boolean).map((size) => ({ ...base, part: 'store', further: size }));
  const built = await runTasks(stores, { jobs: 1, minutes: HOURS_FOR_A_STORE * 60 });
  const missing = built.findIndex((b) => b.unfinished);
  if (missing !== -1) throw new Error(`the store of ${stores[missing].further} memories: ${built[missing].unfinished}`);
  const tasks = sizes.flatMap((size) => systems.flatMap((system) => seeds.map((seed) => ({ ...base, part: 'further', further: size, system, seed }))));
  const results = await runTasks(tasks, options);
  const rows = eachView(systems, (system, view) => ({
    byFurtherMemories: Object.fromEntries(sizes.map((size) => {
      const all = results.filter((_, i) => tasks[i].system === system && tasks[i].further === size);
      const finished = all.filter((r) => !r.unfinished);
      const stuck = all.find((r) => r.unfinished);
      return [size, {
        ...(finished.length && { ...combine(finished.map((r) => r.measured[view])), secondsPerQuestion: over(finished.map((r) => r.measured[view].secondsPerQuestion)) }),
        ...(stuck && { unfinished: stuck.unfinished, lives: finished.length }),
      }];
    })),
  }));
  return { rows, results };
}

// ---------------------------------------------------------------------------

const count = { percent: false, digits: 1 };
function table(head, rows) {
  for (const cells of [head, head.map(() => '---'), ...rows]) console.log(`| ${cells.join(' | ')} |`);
}

export function print(result) {
  const rows = Object.values(result.systems);
  console.log(`\nthe life of a team, ${result.part}, ${result.size}, seeds ${result.seeds.join(',')}, ${result.budgetTokens} tokens, corrections via ${result.correction}, load ${result.load.join(' ')}`);
  if (result.part === 'further') {
    const sizes = [...new Set(rows.flatMap((r) => Object.keys(r.byFurtherMemories)))].map(Number).sort((a, b) => a - b);
    const cell = (x) => {
      if (!x) return 'not measured yet';
      if (!x.right) return x.unfinished;
      return x.right.mean === null ? 'does not fit' : `${show(x.right, { digits: 0 })} / ${show(x.wrong, { digits: 0 })}, ${show(x.secondsPerQuestion, { percent: false, digits: 2 })} s`;
    };
    console.log('\nThe final exam after that many further memories: right / wrong, and the time for one question');
    table(['system', ...sizes.map((n) => n.toLocaleString('en-US'))], rows.map((r) => [r.label, ...sizes.map((n) => cell(r.byFurtherMemories[n]))]));
    return;
  }
  const measured = rows.filter((r) => r.measured);
  for (const { label, unfinished: why } of rows) if (why) console.log(`${label}: ${why.filter(Boolean).length} of ${why.length} lives ${why.find(Boolean)}`);
  console.log('\nMean over lives [95% interval]');
  table(
    ['system', 'accuracy across situations', 'wrong answers', 'net value', '"I don\'t know" when it should', 'wrong value presented as current', 'situations worse than none', 'tokens', 'not feasible'],
    measured.map(({ label, measured: m }) => [label, show(m.accuracyAcrossSituations), show(m.wrongAnswerRate), show(m.netValuePerQuestion), show(m.saysUnknownWhenItShould), show(m.convincingWrongRate), show(m.situationsWorseThanNone, count), show(m.tokensPerQuestion, { percent: false }), show(m.infeasible)]),
  );
  console.log('\nA false belief after its correction, and answers that are fed back');
  table(
    ['system', 'answered in the next session', 'after 30 days', 'after 90 days', 'days until the last false answer, if it was believed', 'right after a correction', 'more wrong answers when fed back', 'a wrong answer given again, fed back', 'not fed back'],
    measured.map(({ label, measured: m, extraWrongWhenFedBack }) => [label, show(m.falseBelief.stillFalseNextSession), show(m.falseBelief.stillFalseAfter30Days), show(m.falseBelief.stillFalseAfter90Days), show(m.falseBelief.heldMeanDaysUntilLastFalseAnswer, { percent: false }), show(m.falseBelief.correctedAnswerRate), show(extraWrongWhenFedBack), show(m.answersFedBack.wrongAnswerGivenAgain), show(m.answersNotFedBack.wrongAnswerGivenAgain)]),
  );
  console.log('\nRight / wrong by situation');
  const whole = (x) => show({ ...x, low: null }, { digits: 0 });
  table(['system', ...SITUATIONS], measured.map(({ label, measured: { bySituation } }) => [label, ...SITUATIONS.map((s) => (bySituation?.[s] ? `${whole(bySituation[s].right)} / ${whole(bySituation[s].wrong)}` : 'n/a'))]));
}

/** Rows measured with the same build, harness, marks and settings belong in one file. */
function readSame(path, about) {
  if (!path || !existsSync(path)) return null;
  const before = JSON.parse(readFileSync(path, 'utf8'));
  for (const [key, value] of Object.entries(about)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(value)) throw new Error(`${path} holds a different evaluation: ${key} differs`);
  }
  return before;
}

function addTo(before, result) {
  if (!before) return result;
  const systems = { ...before.systems };
  for (const [name, row] of Object.entries(result.systems)) {
    const byFurtherMemories = row.byFurtherMemories && { ...systems[name]?.byFurtherMemories, ...row.byFurtherMemories };
    systems[name] = { ...row, ...(byFurtherMemories && { byFurtherMemories }) };
  }
  const order = Object.keys(TEAM_SYSTEMS);
  const sorted = Object.entries(systems).sort(([a], [b]) => order.indexOf(a.split(':')[0]) - order.indexOf(b.split(':')[0]));
  const load = [...before.load, ...result.load];
  return { ...result, minutes: Number((before.minutes + result.minutes).toFixed(1)), load: [Math.min(...load), Math.max(...load)], systems: Object.fromEntries(sorted) };
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'task') {
    process.stdout.write(JSON.stringify(await runTask(JSON.parse(process.argv[3]))));
    return;
  }
  if (!['quick', 'lives', 'further'].includes(mode)) {
    console.error('usage: run.mjs quick | lives | further   (see README.md)');
    process.exit(2);
  }
  const seeds = parseWorlds(argument('seeds', mode === 'lives' ? '1-5' : '1-2'));
  if (seeds.some((s) => FINAL_SEEDS.includes(s)) && !process.argv.includes('--i-am-not-tuning-anymore')) {
    throw new Error('seeds 9001-9010 are run once, when nothing will be changed afterwards. Read "Seeds" in ../README.md.');
  }
  const correction = argument('correction', 'conversation');
  const options = {
    seeds,
    size: argument('size', mode === 'lives' ? 'standard' : 'small'),
    jobs: Number(argument('jobs', 2)),
    minutes: Number(argument('minutes', 9)),
    budget: Number(argument('budget', 4000)),
    dist: resolve(argument('dist', join(here, '../../../dist'))),
    correction: correction === 'belief' ? join(here, 'correct.mjs') : correction.includes('/') ? resolve(correction) : correction,
    systems: argument('systems', Object.keys(TEAM_SYSTEMS).filter((s) => mode !== 'further' || s !== 'memory_layer_best').join(',')).split(','),
    sizes: argument('further', '0,10000').split(',').map(Number),
    cache: resolve(argument('cache', join(tmpdir(), 'agent-life-further'))),
    keep: argument('keep') && resolve(argument('keep')),
  };
  const out = argument('out');
  const about = {
    evaluation: 'agent-life team',
    part: mode === 'further' ? 'further' : 'lives',
    seeds,
    size: options.size,
    budgetTokens: options.budget,
    correction,
    library: { version: JSON.parse(readFileSync(join(here, '../../../package.json'), 'utf8')).version, digest: libraryDigest(options.dist) },
    harness: digest(HARNESS),
    marks: digest([join(here, '../PRIDE.md')]),
    node: process.version,
  };
  // Before hours of work, not after them.
  readSame(out, about);
  const { rows, results } = await (mode === 'further' ? further(options) : lives(options));
  const loads = results.flatMap(({ ran }) => ran.load);
  const result = addTo(readSame(out, about), {
    ...about,
    // Of the tasks behind these rows, whenever they ran.
    minutes: Number(results.reduce((sum, { ran }) => sum + ran.minutes, 0).toFixed(1)),
    load: [Math.min(...loads), Math.max(...loads)].map((x) => Number(x.toFixed(1))),
    systems: rows,
  });
  print(result);
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
    console.log(`\nwritten to ${out}`);
  }
  if (results.some(({ crashed }) => crashed)) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
