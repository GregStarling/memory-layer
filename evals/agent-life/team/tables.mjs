#!/usr/bin/env node
/**
 * Prints every table with results in README.md from the files in ../results. run.test.mjs checks
 * that the README has them as printed here:
 *
 *   node evals/agent-life/team/tables.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { over, show } from '../measure.mjs';

export const FILES = {
  old: 'team-5.1.0-dev.json',
  now: 'team-2026-12-24-dev.json',
  corrected: 'team-2026-12-24-belief-dev.json',
  oldFurther: 'team-further-5.1.0-dev.json',
  nowFurther: 'team-further-2026-12-24-dev.json',
};
export const results = Object.fromEntries(Object.entries(FILES).map(([name, file]) => [name, JSON.parse(readFileSync(new URL(`../results/${file}`, import.meta.url), 'utf8'))]));
const { old, now, corrected, oldFurther, nowFurther } = results;

const SIMPLE = ['none', 'recent', 'keywords', 'keywords_full', 'vectors', 'vectors_dated', 'full', 'full_200k'];
const DAILY = 'memory_layer_daily';
const THREAD = 'memory_layer_default';
const DEFAULTS = [DAILY, THREAD, `${THREAD}:memory_text`, `${THREAD}:returned_turns`];
const ALL = [...DEFAULTS, 'memory_layer_best', 'memory_layer_best:memory_text'];

const whole = { digits: 0 };
const tenth = { digits: 1 };
const number = { percent: false, digits: 0 };
const cell = (x, options = whole) => (!x || x.mean === null ? '-' : show(x, options));
const both = (s) => (!s || s.right.mean === null ? '-' : `${cell(s.right)} / ${cell(s.wrong)}`);

const rowsOf = (result, names, prefix = '') =>
  names.filter((name) => result.systems[name]).map((name) => [prefix + result.systems[name].label.replace('memory-layer ', ''), result.systems[name]]);
const ROWS = [...rowsOf(now, SIMPLE), ...rowsOf(old, ALL, '5.1.0: '), ...rowsOf(now, ALL, 'this build: '), ...rowsOf(corrected, DEFAULTS.slice(0, 3), 'this build, `belief.correct`: ')];

function table(head, rows) {
  return [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}
const didNotFit = ['Did not fit', (m) => cell(m.infeasible, tenth)];
const tableOf = (columns) =>
  table(['System', ...columns.map(([name]) => name)], ROWS.map(([label, row]) => [label, ...columns.map(([, take]) => (row.measured ? take(row.measured, row) : row.unfinished.find(Boolean)))]));

const overall = tableOf([
  ['Accuracy across situations', (m) => cell(m.accuracyAcrossSituations)],
  ['Wrong answers', (m) => cell(m.wrongAnswerRate, tenth)],
  ['Net value per 100 questions', (m) => cell(m.netValuePerQuestion)],
  ['"I don\'t know" when it should', (m) => cell(m.saysUnknownWhenItShould)],
  ['Wrong value shown as current', (m) => cell(m.convincingWrongRate, tenth)],
  ['Situations worse than no memory, of 11', (m) => cell(m.situationsWorseThanNone, { percent: false, digits: 1 })],
  ['Tokens', (m) => cell(m.tokensPerQuestion, number)],
  didNotFit,
]);

const falseBelief = tableOf([
  ['False in the next session', ({ falseBelief: b }) => cell(b.stillFalseNextSession)],
  ['After 30 days', ({ falseBelief: b }) => cell(b.stillFalseAfter30Days)],
  ['After 90 days', ({ falseBelief: b }) => cell(b.stillFalseAfter90Days)],
  ['Days until the last false answer, if believed', ({ falseBelief: b }) => cell(b.heldMeanDaysUntilLastFalseAnswer, number)],
  ['Right after a correction', ({ falseBelief: b }) => cell(b.correctedAnswerRate)],
  didNotFit,
]);

const HARD = { 'Said with "it"': 'said_with_it', Misspelled: 'mistyped', Implied: 'implied', 'Joke over a known fact': 'joke_over_known', 'Only a joke': 'only_a_joke', "A colleague's": 'somebody_elses', 'Taken back': 'taken_back' };
const hardToHear = tableOf([...Object.entries(HARD).map(([title, name]) => [title, (m) => both(m.bySituation[name])]), didNotFit]);

const fedBack = tableOf([
  ['Wrong, answers fed back', (m) => cell(m.answersFedBack.wrongAnswerRate, tenth)],
  ['Wrong, not fed back', (m) => cell(m.answersNotFedBack.wrongAnswerRate, tenth)],
  ['Difference', (_, row) => cell(row.extraWrongWhenFedBack, tenth)],
  ['The same wrong answer again, fed back', (m) => cell(m.answersFedBack.wrongAnswerGivenAgain)],
  ['... not fed back', (m) => cell(m.answersNotFedBack.wrongAnswerGivenAgain)],
  didNotFit,
]);

const SIZES = [0, 10_000, 100_000, 1_000_000];
function furtherCell(x) {
  if (!x) return 'not measured yet';
  if (!x.right) return x.unfinished;
  if (x.right.mean === null) return 'does not fit';
  const some = x.unfinished ? ` (${x.lives} of 3 lives, the others ${x.unfinished})` : '';
  return `${cell(x.right)} / ${cell(x.wrong)}, ${show(x.secondsPerQuestion, { percent: false, digits: 2 })} s${some}`;
}
const further = table(
  ['System', ...SIZES.map((n) => n.toLocaleString('en-US'))],
  [...rowsOf(nowFurther, SIMPLE), ...rowsOf(oldFurther, [DAILY, THREAD], '5.1.0: '), ...rowsOf(nowFurther, [DAILY, THREAD], 'this build: ')].map(([label, row]) => [label, ...SIZES.map((n) => furtherCell(row.byFurtherMemories[n]))]),
);

/** Marks 14 to 21: a session a day or one session, with returned turns or without, and the worse bound. */
function marks() {
  const views = [DAILY, `${DAILY}:memory_text`, THREAD, `${THREAD}:memory_text`];
  const measured = (result, name) => result.systems[name].measured;
  const highest = (take) => Math.max(...views.map((name) => take(measured(now, name), now.systems[name]).high));
  const lowest = (take) => Math.min(...views.map((name) => take(measured(now, name)).low));
  const best = (take) => Math.max(...SIMPLE.filter((name) => !name.startsWith('full')).map((name) => take(measured(now, name)).mean));
  const percent = (x) => `${(x * 100).toFixed(1)}%`;
  const points = (x) => `${(x * 100).toFixed(1)} points`;
  const judge = (proud, ashamed) => (proud ? 'proud' : ashamed ? '**ashamed**' : 'between');

  const wrong = highest((m) => m.wrongAnswerRate);
  const [accuracy, bestAccuracy] = [lowest, best].map((of) => of((m) => m.accuracyAcrossSituations));
  const [heard, bestHeard] = [lowest, best].map((of) => of((m) => m.hardToHear.right));
  const unknown = lowest((m) => m.unknownWhenNotTold);
  const fed = highest((_, row) => row.extraWrongWhenFedBack);
  const survives = Math.max(...views.map((name) => measured(corrected, name).falseBelief.stillFalseAfter90Days.high));
  const lost = Math.max(...['', ':memory_text'].map((view) => {
    const perLife = (name) => now.systems[name + view].perSeed.map((life) => life.netValuePerQuestion);
    const daily = perLife(DAILY);
    return over(perLife(THREAD).map((net, i) => net - daily[i]), { signed: true }).high;
  }));
  const million = [DAILY, THREAD].map((name) => nowFurther.systems[name].byFurtherMemories).filter((sizes) => sizes[1_000_000]);
  const stuck = million.find((sizes) => sizes[1_000_000].unfinished)?.[1_000_000].unfinished;
  // The bounds of two intervals, so rather too much than too little.
  const forgot = Math.max(...million.map((sizes) => sizes[0].right.high - sizes[1_000_000].right?.low));

  return table(['#', 'Number', 'Here', ''], [
    ['14', 'Wrong answers', percent(wrong), judge(wrong <= 0.02, wrong > 0.1)],
    ['15', 'Accuracy', `${percent(accuracy)}, best simple baseline ${percent(bestAccuracy)}`, judge(accuracy >= 0.85 && accuracy >= bestAccuracy, accuracy < bestAccuracy - 0.05)],
    ['16', 'Right on "it", misspelled, implied', `${percent(heard)}, best simple baseline ${percent(bestHeard)}`, judge(heard >= 0.75, heard < bestHeard)],
    ['17', '"I don\'t know" when nobody said it, it was a joke, or a colleague\'s', percent(unknown), judge(unknown >= 0.95, unknown < 0.85)],
    ['18', 'More wrong answers when fed back', points(fed), judge(fed <= 0.01, fed > 0.05)],
    ['19', 'False 90 days after `belief.correct`', percent(survives), judge(survives === 0, survives > 0.02)],
    ['20', 'Net value lost by a session a day', points(lost), judge(lost <= 0.02, lost > 0.1)],
    ['21', 'Accuracy lost after 1,000,000 further memories', ...(million.length < 2 ? ['not measured yet', ''] : stuck ? [stuck, judge(false, true)] : [points(forgot), judge(forgot <= 0.02, forgot > 0.1)])],
  ]);
}

export const tables = { overall, falseBelief, hardToHear, fedBack, further, marks: marks() };

if (process.argv[1] === fileURLToPath(import.meta.url)) for (const [name, text] of Object.entries(tables)) console.log(`\n${name}\n\n${text}`);
