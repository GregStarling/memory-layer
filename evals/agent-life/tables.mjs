#!/usr/bin/env node
/**
 * Prints the tables of README.md from a result file of run.mjs, every system in every table:
 *
 *   node evals/agent-life/tables.mjs evals/agent-life/results/baseline-5.1.0-dev.json
 *
 * With several files, one table compares them, a row for each system in each file:
 *
 *   node evals/agent-life/tables.mjs said=<file> 'learnFact()=<file>'
 *
 * A file without whole lives gets only the tables of the parts it has.
 * run.mjs leaves "no memory" and "full history, same budget" out of two parts, because one never
 * answers and the other hardly ever fits. Their rows are measured here, with the same tasks.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { argument } from '../experience/runner.mjs';
import { over, show } from './measure.mjs';
import { SYSTEMS } from './systems.mjs';

const runner = fileURLToPath(new URL('./run.mjs', import.meta.url));
const dist = argument('dist', fileURLToPath(new URL('../../dist', import.meta.url)));
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const compared = process.argv.slice(2).filter((x) => /^[^-].*=/.test(x)).map((x) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]);
if (compared.length) {
  compare(compared.map(([name, path]) => [name, read(path)]));
  process.exit(0);
}
const result = read(process.argv[2]);
const systems = Object.entries(result.systems);
const hasLives = systems.every(([, { measured: m }]) => m);

const runTask = (task) => {
  const all = { size: result.size, budget: result.budgetTokens, dist, correction: result.correction, chatter: result.chatter, ...task };
  return JSON.parse(execFileSync(process.execPath, [runner, 'task', JSON.stringify(all)], { encoding: 'utf8' }));
};
const perSeed = (task) => result.seeds.map((seed) => runTask({ ...task, seed }));

const number = { percent: false, digits: 1 };
function cell(x, options = { digits: 0 }) {
  return x && x.mean !== null ? show(x, options) : 'does not fit';
}
const both = (right, wrong) => (right.mean === null ? 'does not fit' : `${cell(right)} / ${cell(wrong)}`);

function table(title, head, rows) {
  console.log(`\n${title}\n`);
  for (const cells of [['System', ...head], ['', ...head].map(() => '---'), ...rows]) console.log(`| ${cells.join(' | ')} |`);
}

function compare(files) {
  const order = Object.keys(SYSTEMS);
  const place = (name) => order.indexOf(name.split(':')[0]);
  const systemsInAll = [...new Set(files.flatMap(([, { systems: rows }]) => Object.keys(rows)))].sort((a, b) => place(a) - place(b));
  table(
    `Library ${[...new Set(files.map(([, { library }]) => library.digest ?? library))].join(' and ')}, ${files[0][1].size} lives, seeds ${files[0][1].seeds.join(', ')}`,
    ['', 'Accuracy', 'Wrong answers', 'Net value per 100 questions', 'Later answers that are false', 'Corrected value answered', 'Did not fit'],
    systemsInAll.flatMap((name) => files.filter(([, { systems: rows }]) => rows[name]).map(([label, { systems: rows }]) => {
      const { label: system, measured: m } = rows[name];
      return [system, label, ...[m.accuracyAcrossSituations, m.wrongAnswerRate, m.netValuePerQuestion, m.falseBelief.wrongRateAfterCorrection, m.falseBelief.correctedAnswerRate, m.infeasible].map((x) => cell(x))];
    })),
  );
}
const measured = (columns) => systems.map(([, { label, measured: m }]) => [label, ...columns.map(([, take, options]) => cell(take(m), options))]);
const tableOf = (title, columns) => hasLives && table(title, columns.map(([name]) => name), measured(columns));

tableOf('Overall', [
  ['Accuracy across situations', (m) => m.accuracyAcrossSituations],
  ['Wrong answers', (m) => m.wrongAnswerRate],
  ['Net value per 100 questions', (m) => m.netValuePerQuestion],
  ['"I don\'t know" when it should', (m) => m.saysUnknownWhenItShould],
  ['Wrong value shown as current', (m) => m.convincingWrongRate],
  ['Situations worse than no memory, of 13', (m) => m.situationsWorseThanNone, number],
  ['Tokens', (m) => m.tokensPerQuestion, { percent: false }],
  ['Questions it did not fit', (m) => m.infeasible],
]);

const rightAndWrong = (m) => both(m.accuracyOverQuestions, m.wrongAnswerRate);
if (hasLives) table(
  'The same questions in the words of the statement, and in other words',
  ['Accuracy, same words', 'Accuracy, other words', 'About the user, same words: right / wrong', 'About the user, nothing shared: right / wrong'],
  systems.map(([, { label, measured: { byWording: w } }]) => [
    label, cell(w.same_words.accuracyAcrossSituations), cell(w.other_words.accuracyAcrossSituations),
    rightAndWrong(w.nothing_shared_same_facts_in_same_words), rightAndWrong(w.nothing_shared),
  ]),
);

tableOf('A false belief after its correction', [
  ['Answered in the next session', (m) => m.falseBelief.stillFalseNextSession],
  ['30 days later', (m) => m.falseBelief.stillFalseAfter30Days],
  ['90 days later', (m) => m.falseBelief.stillFalseAfter90Days],
  ['Corrected value answered', (m) => m.falseBelief.correctedAnswerRate],
  ['Gone, then answered again', (m) => m.falseBelief.falseAgainAfterBeingGone],
  ['Questions it did not fit', (m) => m.infeasible],
]);

const compaction = new Map(systems.map(([name, { afterCompaction }]) => [name, afterCompaction]));
if ([...compaction.values()].some(Boolean)) {
  const rounds = [...compaction.values()].find(Boolean).map((r) => r.rounds);
  for (const name of ['none', 'full']) {
    if (!compaction.has(name)) continue;
    const ladders = perSeed({ part: 'ladder', system: name });
    compaction.set(name, rounds.map((_, i) => ({ right: over(ladders.map(({ rungs }) => rungs[i]?.views.main.right ?? null), { rate: true }) })));
  }
  table('Thirty facts told once: still answered after so many rounds of compaction', rounds.map(String), systems.map(([name, { label }]) => [label, ...compaction.get(name).map((r) => cell(r.right))]));
}

const amounts = new Map(systems.map(([name, { byAmountOfMemory }]) => [name, byAmountOfMemory?.tiers]));
if ([...amounts.values()].some(Boolean)) {
  const turns = [...amounts.values()].find(Boolean).map((t) => t.turns);
  for (const name of ['none', 'full']) {
    if (!amounts.has(name)) continue;
    amounts.set(name, turns.map((memories) => {
      const exams = perSeed({ part: 'scale', system: name, memories });
      const take = (key) => over(exams.map(({ views }) => views.main[key]), { rate: true });
      return { accuracy: take('accuracy'), wrong: take('wrong') };
    }));
  }
  table(
    'The final exam with only the last turns remembered: right / wrong',
    turns.map((n) => `${n.toLocaleString('en-US')} turns`),
    systems.map(([name, { label }]) => [label, ...amounts.get(name).map((t) => both(t.accuracy, t.wrong))]),
  );
}
