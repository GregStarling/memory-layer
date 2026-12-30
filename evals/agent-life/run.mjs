#!/usr/bin/env node
/**
 * Runs the agent-life evaluation. See README.md.
 *
 *   node evals/agent-life/run.mjs quick
 *   node evals/agent-life/run.mjs dev --out evals/agent-life/results/<name>.json
 *   node evals/agent-life/run.mjs settings
 *   node evals/agent-life/run.mjs final --i-am-not-tuning-anymore --out <file>
 *
 * Options: --seeds 1-5  --jobs 2  --budget 4000  --dist <built library>
 *          --systems a,b  --correction conversation|learn_fact|<module>
 *          --chatter ordinary|plain  --parts lives,ladder,scale,parse  --size quick|standard
 */
import { groupBy } from './group-by.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { argument, parseWorlds } from '../experience/runner.mjs';
import { assertNoRealTime, moveTo, realNow, startClock } from './clock.mjs';
import { combine, grade, measureLife, over, show } from './measure.mjs';
import { answer, readText } from './reader.mjs';
import { SYSTEMS, createVariant, live, resolveCorrection } from './systems.mjs';
import { SITUATIONS, UNANSWERABLE, createLadder, createLife } from './world.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DEV_SEEDS = '1-5';
const FINAL_SEEDS = '9001-9010';
const WEEK = 7 * 86_400_000;
const ROUNDS = [0, 1, 3, 10, 30, 100];
const MEMORIES = [10, 100, 1000, Infinity];
const PRESETS = ['chat_agent', 'ai_ide', 'autonomous_agent'];
const MODES = ['fast_adoption', 'balanced_memory', 'high_fidelity_memory'];

// ---------------------------------------------------------------------------
// One task runs in one process, because it replaces the global clock.

async function runTask(task) {
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete process.env[key];
  const library = await import(pathToFileURL(join(task.dist, 'index.js')).href);
  const context = {
    library,
    budget: task.budget,
    window: SYSTEMS[task.system]?.outsideBudget ? null : task.budget,
    countTokens: library.estimateTokens,
    embed: library.createLocalEmbeddingGenerator(),
    correction: await resolveCorrection(task.correction),
  };
  const create = () => (task.variant ? createVariant(task.variant, context) : SYSTEMS[task.system].create(context));
  if (task.part === 'parse') return parsePart(task, library);
  if (task.part === 'ladder') return ladderPart(task, create, context);
  if (task.part === 'scale') return scalePart(task, create, context);
  return lifePart(task, create, context);
}

/** Ask one question. The system sees only the words of the question. Returns { view: result }. */
async function askSystem(system, question, now, context) {
  const views = await system.recall(question.text);
  return Object.fromEntries(Object.entries(views).map(([view, text]) => [view, readView(text, question, now, context)]));
}

function readView(text, question, now, context) {
  if (text === null) return { feasible: false, answer: null, tokens: 0, presentedWrong: false, grade: null, cautiousGrade: null };
  const tokens = context.countTokens(text);
  if (context.window && tokens > context.window) throw new Error(`a view has ${tokens} tokens, more than the budget of ${context.window}`);
  const claims = readText(text);
  const read = answer(claims, question, now);
  return {
    feasible: true,
    answer: read.answer,
    grade: grade(read.answer, question.truth),
    cautiousGrade: grade(answer(claims, question, now, { cautious: true }).answer, question.truth),
    presentedWrong: read.presented.some((value) => value !== question.truth),
    tokens,
  };
}

/** [{ view: x }, ...] to { view: [x, ...] } */
const byView = (results) => Object.fromEntries(Object.keys(results[0]).map((view) => [view, results.map((r) => r[view])]));
const share = (list, test) => (list.length ? list.filter(test).length / list.length : null);

function checkClock(system, sessions) {
  if (system.records) assertNoRealTime(system.records(), sessions[0].at - WEEK, sessions.at(-1).at + WEEK);
}

async function lifePart(task, create, context) {
  const life = createLife(task.seed, task.size, task.chatter);
  const parsed = await parseClasses(context.library);
  startClock(life.sessions[0].at - 3_600_000);
  const system = create();
  const started = realNow();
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
      const results = await askSystem(system, q, q.at, context);
      const { slot, wording, truth, wrong, situation, session: at, sessionsSince, daysSince, dayMark, acrossSilence, scored } = q;
      const about = { slot, wording, aboutTheUser: q.subject === null, truth, wrong, situation, session: at, sessionsSince, daysSince, dayMark, acrossSilence, scored, parsed: q.said ? await parsed(q) : null };
      answers.push(Object.fromEntries(Object.entries(results).map(([view, result]) => [view, { ...about, ...result }])));
    }
    for (const exchange of session.exchanges) {
      moveTo(exchange.at);
      await live(system, exchange);
    }
  }
  checkClock(system, life.sessions);
  const stats = await system.stats();
  await system.close();
  return {
    counts: life.counts,
    measured: Object.fromEntries(Object.entries(byView(answers)).map(([view, list]) => [view, { ...measureLife(list, SITUATIONS, UNANSWERABLE), rightByHowTheStatementParses: rightByParse(list) }])),
    stats,
    seconds: (realNow() - started) / 1000,
  };
}

const rightByParse = (answers) =>
  Object.fromEntries(
    ['whole', 'fragment', 'lost'].map((kind) => {
      const list = answers.filter((a) => a.scored && a.feasible && a.truth !== null && ['stable', 'changed', 'true_again'].includes(a.situation) && a.parsed === kind);
      return [kind, { questions: list.length, right: share(list, (a) => a.grade === 'right') }];
    }),
  );

/** Facts told once, then rounds of compaction with nothing but chatter. */
async function ladderPart(task, create, context) {
  const ladder = createLadder(task.seed);
  startClock(ladder.exchanges[0].at - 3_600_000);
  const system = create();
  const rungs = [];
  let maintained = ladder.exchanges[0].at;
  let base = null;
  let after = 0;
  const examine = async (rounds) => {
    const results = [];
    for (const q of ladder.questions) results.push(await askSystem(system, q, Date.now(), context));
    if (!results[0].main.feasible) return;
    const sameWords = (_r, i) => ladder.questions[i].wording === 'same_words';
    rungs.push({
      rounds,
      chatterExchanges: after,
      views: Object.fromEntries(
        Object.entries(byView(results)).map(([view, list]) => [view, { right: share(list, (r) => r.grade === 'right'), rightSameWords: share(list.filter(sameWords), (r) => r.grade === 'right'), wrong: share(list, (r) => r.grade === 'wrong') }]),
      ),
    });
  };
  for (const [i, exchange] of ladder.exchanges.entries()) {
    moveTo(exchange.at);
    if (exchange.at - maintained >= WEEK) {
      await system.maintain();
      maintained = exchange.at;
    }
    await live(system, exchange);
    if (i < ladder.told - 1) continue;
    if (base === null) base = system.compactions?.() ?? 0;
    else after += 1;
    // Systems that never compact are examined after as many exchanges.
    const rounds = system.compactions ? system.compactions() - base : after;
    while (rungs.length < ROUNDS.length && rounds >= ROUNDS[rungs.length]) {
      const before = rungs.length;
      await examine(ROUNDS[rungs.length]);
      if (rungs.length === before) return { rungs: [] };
    }
    if (rungs.length === ROUNDS.length) break;
  }
  await system.close();
  return { rungs };
}

/** The same final exam, given only the last N turns of the life. */
async function scalePart(task, create, context) {
  const life = createLife(task.seed, task.size, task.chatter);
  const last = new Map();
  for (const q of life.questions) if (q.scored) last.set(`${q.slot} ${q.wording}`, q);
  const end = life.sessions.at(-1).at + 86_400_000;
  const exam = [...last.values()].map((q) => ({ ...q, truth: truthAt(life, q, end), at: end }));
  const exchanges = life.exchanges.slice(-Math.ceil(task.memories / 2));
  startClock(exchanges[0].at - 3_600_000);
  const system = create();
  let maintained = exchanges[0].at;
  for (const exchange of exchanges) {
    if (exchange.at - maintained >= WEEK) {
      moveTo(exchange.at - 1000);
      await system.maintain();
      maintained = exchange.at;
    }
    moveTo(exchange.at);
    await live(system, exchange);
  }
  moveTo(end);
  const results = [];
  for (const q of exam) results.push(await askSystem(system, q, end, context));
  await system.close();
  return {
    turns: exchanges.length * 2,
    views: Object.fromEntries(
      Object.entries(byView(results)).map(([view, list]) => {
        const feasible = list.filter((r) => r.feasible);
        const sameWords = list.filter((r, i) => r.feasible && exam[i].wording === 'same_words');
        return [view, { accuracy: share(feasible, (r) => r.grade === 'right'), accuracySameWords: share(sameWords, (r) => r.grade === 'right'), wrong: share(feasible, (r) => r.grade === 'wrong') }];
      }),
    ),
  };
}

function truthAt(life, question, at) {
  const eras = life.slots.find((s) => s.id === question.slot).eras;
  return eras.filter((era) => life.sessions[era.session].at <= at).at(-1)?.value ?? null;
}

/**
 * What the default extractor makes of one sentence on its own: `whole` (value and
 * subject survive), `fragment` (the value survives without its subject) or `lost`.
 */
async function parseClasses(library) {
  const extract = library.createRegexExtractor();
  const cache = new Map();
  return async ({ said, attribute, subject, truth }) => {
    const key = `${said}|${attribute}|${subject}|${truth}`;
    if (!cache.has(key)) {
      const facts = await extract(said, [], []);
      const claims = readText(facts.map((f) => `- ${f.fact}`).join('\n')).filter((c) => c.attribute === attribute && !c.takenBack && c.value === truth);
      cache.set(key, claims.some((c) => c.subject === (subject ?? 'user')) ? 'whole' : claims.length ? 'fragment' : 'lost');
    }
    return cache.get(key);
  };
}

async function parsePart(task, library) {
  const classify = await parseClasses(library);
  const extract = library.createRegexExtractor();
  const life = createLife(task.seed, task.size, task.chatter);
  const styles = {};
  for (const { event } of life.exchanges) {
    if (!event || event.moves) continue;
    const style = (styles[event.style] ??= { kind: event.kind, sentences: 0, whole: 0, fragment: 0, lost: 0, hedgeStoredAsFact: 0, oldValueStoredAsFact: 0, example: event.statement });
    style.sentences += 1;
    const facts = (await extract(event.statement, [], [])).map((f) => `- ${f.fact}`).join('\n');
    const claims = readText(facts).filter((c) => c.attribute === event.slot.attribute && !c.takenBack);
    if (event.kind === 'hedge') {
      if (claims.length) style.hedgeStoredAsFact += 1;
      continue;
    }
    style[await classify({ said: event.statement, ...event.slot, truth: event.value })] += 1;
    if (event.old && claims.some((c) => c.value === event.old)) style.oldValueStoredAsFact += 1;
  }
  return { styles };
}

// ---------------------------------------------------------------------------
// The parent: hand out tasks, a few at a time, and combine.

async function runTasks(tasks, jobs, onDone = () => {}) {
  const run = promisify(execFile);
  const results = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, tasks.length) }, async () => {
      while (next < tasks.length) {
        const at = next;
        next += 1;
        const { stdout } = await run(process.execPath, [fileURLToPath(import.meta.url), 'task', JSON.stringify(tasks[at])], { maxBuffer: 256 * 1024 * 1024 });
        results[at] = JSON.parse(stdout);
        onDone(tasks[at], results[at]);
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

function libraryDigest(dist) {
  return digest(readdirSync(dist, { recursive: true }).filter((f) => f.endsWith('.js')).sort().map((f) => join(dist, f)));
}

const HARNESS = ['clock', 'language', 'measure', 'reader', 'run', 'systems', 'world'].map((f) => join(here, `${f}.mjs`));

export async function evaluate({ seeds, size, jobs, budget, dist, systems, correction, chatter, parts }) {
  const base = { size, budget, dist, correction, chatter };
  const compacting = systems.filter((s) => s.startsWith('memory_layer'));
  const tasks = [
    ...(parts.includes('lives') ? systems.flatMap((system) => seeds.map((seed) => ({ ...base, part: 'life', system, seed }))) : []),
    ...(parts.includes('ladder') ? systems.filter((s) => !['none', 'full'].includes(s)).flatMap((system) => seeds.map((seed) => ({ ...base, part: 'ladder', system, seed }))) : []),
    ...(parts.includes('scale') ? systems.filter((s) => !['none', 'full'].includes(s)).flatMap((system) => seeds.flatMap((seed) => MEMORIES.map((memories) => ({ ...base, part: 'scale', system, seed, memories: Number.isFinite(memories) ? memories : 1e9 })))) : []),
    ...(parts.includes('parse') ? seeds.map((seed) => ({ ...base, part: 'parse', seed })) : []),
  ];
  // Slow ones first, so the end is not one long wait.
  tasks.sort((a, b) => Number(compacting.includes(b.system)) - Number(compacting.includes(a.system)));
  const started = Date.now();
  let done = 0;
  const results = await runTasks(tasks, jobs, (task, result) => {
    done += 1;
    if (process.stderr.isTTY || result.seconds > 30) process.stderr.write(`${done}/${tasks.length} ${task.part} ${task.system ?? ''} seed ${task.seed}${result.seconds ? ` ${result.seconds.toFixed(0)}s` : ''}\n`);
  });
  const pick = (part, system) => tasks.map((t, i) => [t, results[i]]).filter(([t]) => t.part === part && t.system === system).sort((a, b) => a[0].seed - b[0].seed || (a[0].memories ?? 0) - (b[0].memories ?? 0));

  // One entry per system, and one for each further view of the same recall.
  const report = {};
  for (const system of systems) {
    for (const [view, viewLabel] of [['main', null], ...Object.entries(SYSTEMS[system].views ?? {})]) {
      report[view === 'main' ? system : `${system}:${view}`] = reportOn(pick, system, view, viewLabel);
    }
  }
  const parse = tasks.map((t, i) => [t, results[i]]).filter(([t]) => t.part === 'parse').map(([, r]) => r.styles);
  const firstLife = tasks.findIndex((t) => t.part === 'life');
  return {
    evaluation: 'agent-life',
    seeds,
    size,
    budgetTokens: budget,
    correction,
    chatter,
    library: { version: JSON.parse(readFileSync(join(here, '../../package.json'), 'utf8')).version, digest: libraryDigest(dist) },
    harness: digest(HARNESS),
    marks: digest([join(here, 'PRIDE.md')]),
    node: process.version,
    minutes: Number(((Date.now() - started) / 60_000).toFixed(1)),
    exampleLife: firstLife === -1 ? undefined : results[firstLife].counts,
    systems: report,
    whatTheExtractorCanParse: parse.length ? mergeStyles(parse) : undefined,
  };
}

function reportOn(pick, system, view, viewLabel) {
  const entry = { label: viewLabel ? `${SYSTEMS[system].label}, ${viewLabel}` : SYSTEMS[system].label };
  const lives = pick('life', system);
  if (lives.length) {
    const measured = lives.map(([, r]) => r.measured[view]);
    entry.measured = combine(measured);
    if (view === 'main') {
      entry.store = combine(lives.map(([, r]) => r.stats));
      entry.secondsPerLife = over(lives.map(([, r]) => r.seconds));
    }
    entry.perSeed = lives.map(([t], i) => ({ seed: t.seed, accuracyAcrossSituations: measured[i].accuracyAcrossSituations, wrongAnswerRate: measured[i].wrongAnswerRate, netValuePerQuestion: measured[i].netValuePerQuestion, stillFalseNextSession: measured[i].falseBelief.stillFalseNextSession }));
    // What the stored facts and summaries add to the turns that come back anyway, life by life.
    if (view === 'main' && lives[0][1].measured.returned_turns) {
      const gain = (key) => over(lives.map(([, r]) => r.measured.main[key] - r.measured.returned_turns[key]), { signed: true });
      entry.addedToReturnedTurns = { netValuePerQuestion: gain('netValuePerQuestion'), accuracyAcrossSituations: gain('accuracyAcrossSituations'), wrongAnswerRate: gain('wrongAnswerRate') };
    }
  }
  const ladder = pick('ladder', system).map(([, r]) => r.rungs);
  if (ladder.some((r) => r.length)) {
    const at = (i, key, rate = true) => over(ladder.map((r) => (rate ? r[i]?.views[view][key] : r[i]?.[key]) ?? null), { rate });
    entry.afterCompaction = ROUNDS.map((rounds, i) => ({ rounds, chatterExchanges: at(i, 'chatterExchanges', false), right: at(i, 'right'), rightSameWords: at(i, 'rightSameWords'), wrong: at(i, 'wrong') }));
  }
  const scale = pick('scale', system).map(([t, r]) => [t, { turns: r.turns, ...r.views[view] }]);
  if (scale.length) entry.byAmountOfMemory = byAmount(scale);
  return entry;
}

function byAmount(scale) {
  const tiers = MEMORIES.map((_, i) => {
    const rows = [...groupBy(scale, ([t]) => t.seed).values()].map((list) => list[i][1]);
    return { rows, turns: Math.round(rows.reduce((a, r) => a + r.turns, 0) / rows.length), accuracy: over(rows.map((r) => r.accuracy), { rate: true }), accuracySameWords: over(rows.map((r) => r.accuracySameWords), { rate: true }), wrong: over(rows.map((r) => r.wrong), { rate: true }) };
  });
  const steps = tiers.slice(1).map((tier, i) => {
    const before = tiers[i];
    const decades = Math.log10(tier.turns / before.turns);
    return { from: before.turns, to: tier.turns, accuracyGainedPerDecade: over(tier.rows.map((r, s) => (r.accuracy === null || before.rows[s].accuracy === null ? null : (r.accuracy - before.rows[s].accuracy) / decades)), { signed: true }) };
  });
  // No extrapolation: the exam covers one life. Once all of it is remembered there is
  // nothing left to gain, so the slope of the last step says nothing about ten more.
  return { tiers: tiers.map(({ rows: _rows, ...tier }) => tier), steps };
}

function mergeStyles(perSeed) {
  const merged = {};
  for (const styles of perSeed) {
    for (const [name, s] of Object.entries(styles)) {
      const into = (merged[name] ??= { ...s, sentences: 0, whole: 0, fragment: 0, lost: 0, hedgeStoredAsFact: 0, oldValueStoredAsFact: 0 });
      for (const key of ['sentences', 'whole', 'fragment', 'lost', 'hedgeStoredAsFact', 'oldValueStoredAsFact']) into[key] += s[key];
    }
  }
  const statements = Object.values(merged).filter((s) => s.kind !== 'hedge');
  const hedges = Object.values(merged).filter((s) => s.kind === 'hedge');
  const sum = (list, key) => list.reduce((a, s) => a + s[key], 0);
  const total = sum(statements, 'sentences');
  return {
    statements: total,
    whole: Number((sum(statements, 'whole') / total).toFixed(4)),
    fragment: Number((sum(statements, 'fragment') / total).toFixed(4)),
    lost: Number((sum(statements, 'lost') / total).toFixed(4)),
    hedges: sum(hedges, 'sentences'),
    hedgesStoredAsFact: Number((sum(hedges, 'hedgeStoredAsFact') / sum(hedges, 'sentences')).toFixed(4)),
    byStyle: merged,
  };
}

export function print(result) {
  const row = (cells) => console.log(`| ${cells.join(' | ')} |`);
  const names = Object.keys(result.systems);
  console.log(`\nagent-life, ${result.size} lives, seeds ${result.seeds.join(',')}, ${result.budgetTokens} tokens, corrections via ${result.correction}, ${result.chatter} chatter, ${result.minutes} min`);
  if (result.exampleLife) console.log(`one life: ${JSON.stringify(result.exampleLife)}`);
  const withLives = names.filter((n) => result.systems[n].measured);
  if (withLives.length) {
    console.log('\nMean over lives [95% interval]');
    row(['system', 'accuracy across situations', 'wrong answers', 'net value', 'says "I don\'t know" when it should', 'wrong value presented as current', 'false belief next session', 'after 90 days', 'situations worse than none', 'tokens', 'not feasible']);
    row(Array(11).fill('---'));
    for (const name of withLives) {
      const { label, measured: m } = result.systems[name];
      row([label, show(m.accuracyAcrossSituations), show(m.wrongAnswerRate), show(m.netValuePerQuestion), show(m.saysUnknownWhenItShould), show(m.convincingWrongRate), show(m.falseBelief.stillFalseNextSession), show(m.falseBelief.stillFalseAfter90Days), show(m.situationsWorseThanNone, { percent: false, digits: 1 }), show(m.tokensPerQuestion, { percent: false }), show(m.infeasible)]);
    }
    const added = names.filter((n) => result.systems[n].addedToReturnedTurns);
    if (added.length) {
      console.log('\nWhat stored facts and summaries add to the turns that getContext() returns anyway');
      row(['system', 'net value', 'accuracy across situations', 'wrong answers']);
      row(Array(4).fill('---'));
      for (const name of added) {
        const a = result.systems[name].addedToReturnedTurns;
        row([result.systems[name].label, show(a.netValuePerQuestion), show(a.accuracyAcrossSituations), show(a.wrongAnswerRate)]);
      }
    }
    console.log('\nThe same questions in the words of the statement, and in other words');
    console.log('(accuracy across situations; for questions about the user, which share no word at all when asked in other words: right / wrong)');
    row(['system', 'accuracy, same words', 'other words', 'wrong answers, same words', 'other words', 'about the user, same words', 'nothing shared']);
    row(Array(7).fill('---'));
    for (const name of withLives) {
      const { label, measured: { byWording: { same_words: same, other_words: other, nothing_shared: none, nothing_shared_same_facts_in_same_words: user } } } = result.systems[name];
      const both = (m) => `${show(m.accuracyOverQuestions)} / ${show(m.wrongAnswerRate)}`;
      row([label, show(same.accuracyAcrossSituations), show(other.accuracyAcrossSituations), show(same.wrongAnswerRate), show(other.wrongAnswerRate), both(user), both(none)]);
    }
    console.log('\nSensitivity: a cautious reader that ignores fragments and answers "I don\'t know" on any unresolved conflict');
    row(['system', 'right answers, usual reader', 'cautious', 'wrong answers, usual reader', 'cautious']);
    row(Array(5).fill('---'));
    for (const name of withLives) {
      const { label, measured: m } = result.systems[name];
      row([label, show(m.accuracyOverQuestions), show(m.cautious.accuracyOverQuestions), show(m.wrongAnswerRate), show(m.cautious.wrongAnswerRate)]);
    }
    console.log('\nFalse beliefs the system really held when they were corrected');
    row(['system', 'held before the correction', 'still answered next session', 'still answered after 90 days', 'mean sessions until the last false answer', 'mean days', 'still false at the last question', 'gone, then answered again (all corrections)']);
    row(Array(8).fill('---'));
    for (const name of withLives) {
      const { label, measured: { falseBelief: b } } = result.systems[name];
      row([label, show(b.heldBeforeCorrection), show(b.heldStillFalseNextSession), show(b.heldStillFalseAfter90Days), show(b.heldMeanSessionsUntilLastFalseAnswer, { percent: false, digits: 1 }), show(b.heldMeanDaysUntilLastFalseAnswer, { percent: false, digits: 1 }), show(b.heldNeverRecovered), show(b.falseAgainAfterBeingGone)]);
    }
    console.log('\nRight / wrong by situation');
    row(['situation', ...withLives.map((n) => result.systems[n].label)]);
    row(Array(withLives.length + 1).fill('---'));
    for (const situation of SITUATIONS) {
      row([situation, ...withLives.map((n) => { const s = result.systems[n].measured.bySituation[situation]; return s ? `${show({ ...s.right, low: null }, { digits: 0 })} / ${show({ ...s.wrong, low: null }, { digits: 0 })}` : 'n/a'; })]);
    }
  }
  const laddered = names.filter((n) => result.systems[n].afterCompaction);
  if (laddered.length) {
    console.log('\nThirty facts told once: share still answered after N rounds of compaction');
    row(['system', ...ROUNDS.map(String)]);
    row(Array(ROUNDS.length + 1).fill('---'));
    for (const n of laddered) row([result.systems[n].label, ...result.systems[n].afterCompaction.map((r) => show(r.right, { digits: 0 }))]);
  }
  const scaled = names.filter((n) => result.systems[n].byAmountOfMemory);
  if (scaled.length) {
    console.log('\nFinal exam with only the last N turns remembered');
    row(['system', ...result.systems[scaled[0]].byAmountOfMemory.tiers.map((t) => `${t.turns} turns`), 'gained in the last tenfold']);
    row(Array(MEMORIES.length + 2).fill('---'));
    for (const n of scaled) {
      const s = result.systems[n].byAmountOfMemory;
      row([result.systems[n].label, ...s.tiers.map((t) => show(t.accuracy, { digits: 0 })), show(s.steps.at(-1).accuracyGainedPerDecade)]);
    }
  }
  const parse = result.whatTheExtractorCanParse;
  if (parse) console.log(`\nThe default extractor on ${parse.statements} statements, one at a time: ${(parse.whole * 100).toFixed(0)}% whole, ${(parse.fragment * 100).toFixed(0)}% lose their subject, ${(parse.lost * 100).toFixed(0)}% lost. ${(parse.hedgesStoredAsFact * 100).toFixed(0)}% of ${parse.hedges} hedges become facts.`);
}

/** Every documented offline preset and quality mode, on development seeds. */
async function chooseSettings({ seeds, jobs, budget, dist, chatter, correction }) {
  const variants = [
    ...PRESETS.flatMap((preset) => MODES.map((qualityMode) => ({ preset, qualityMode, sessions: 'thread', provisional: true }))),
    { sessions: 'thread' },
    { sessions: 'daily' },
    { sessions: 'thread', runtime: true },
    { sessions: 'thread', provisional: true },
  ];
  const tasks = variants.flatMap((variant) => seeds.map((seed) => ({ part: 'life', variant, seed, size: 'quick', budget, dist, chatter, correction })));
  const results = await runTasks(tasks, jobs);
  const rows = variants.map((variant, i) => {
    const mine = results.slice(i * seeds.length, (i + 1) * seeds.length);
    const numbers = (m) => ({ accuracy: m.accuracyAcrossSituations, wrong: m.wrongAnswerRate, netValue: m.netValuePerQuestion, tokens: m.tokensPerQuestion });
    return { variant, ...combine(mine.map(({ measured: m, stats }) => ({ ...numbers(m.main), memoryTextOnly: numbers(m.memory_text), returnedTurnsOnly: numbers(m.returned_turns), activeFacts: stats.activeFacts, compactions: stats.compactions, budgetCuts: stats.budgetCuts }))) };
  });
  // Net value: useful right answers minus wrong ones, per question. No memory is 0.
  rows.sort((a, b) => b.netValue.mean - a.netValue.mean);
  return { evaluation: 'agent-life settings', seeds, size: 'quick', library: libraryDigest(dist), harness: digest(HARNESS), rows };
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'task') {
    process.stdout.write(JSON.stringify(await runTask(JSON.parse(process.argv[3]))));
    return;
  }
  if (!['quick', 'dev', 'final', 'settings'].includes(mode)) {
    console.error('usage: run.mjs quick | dev | settings | final   (see README.md)');
    process.exit(2);
  }
  const finalSeeds = parseWorlds(FINAL_SEEDS);
  const seeds = parseWorlds(argument('seeds', mode === 'final' ? FINAL_SEEDS : mode === 'quick' ? '1-2' : mode === 'settings' ? '1-3' : DEV_SEEDS));
  if (seeds.some((s) => finalSeeds.includes(s)) !== (mode === 'final')) {
    throw new Error(`seeds ${FINAL_SEEDS} are for the final run only, and the final run uses no others`);
  }
  if (mode === 'final' && !process.argv.includes('--i-am-not-tuning-anymore')) {
    throw new Error('final seeds are run once, when nothing will be changed afterwards. Read "Seeds" in the README.');
  }
  const options = {
    seeds,
    size: argument('size', mode === 'quick' ? 'quick' : 'standard'),
    jobs: Number(argument('jobs', 2)),
    budget: Number(argument('budget', 4000)),
    dist: resolve(argument('dist', join(here, '../../dist'))),
    correction: argument('correction', 'conversation'),
    chatter: argument('chatter', 'ordinary'),
    systems: argument('systems', Object.keys(SYSTEMS).join(',')).split(','),
    parts: argument('parts', mode === 'quick' ? 'lives,parse' : 'lives,ladder,scale,parse').split(','),
  };
  if (options.correction.includes('/')) options.correction = resolve(options.correction);
  const result = mode === 'settings' ? await chooseSettings(options) : await evaluate(options);
  if (mode === 'settings') console.table(result.rows.map(({ variant, netValue, accuracy, wrong, tokens, activeFacts, compactions, memoryTextOnly, returnedTurnsOnly }) => ({ ...variant, netValue: show(netValue), textOnly: show(memoryTextOnly.netValue), turnsOnly: show(returnedTurnsOnly.netValue), accuracy: show(accuracy), wrong: show(wrong), tokens: show(tokens, { percent: false }), activeFacts: activeFacts.mean, compactions: compactions.mean })));
  else print(result);
  const out = argument('out');
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
    console.log(`\nwritten to ${out}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
