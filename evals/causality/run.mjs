#!/usr/bin/env node
/**
 * Referees a debugger. See README.md.
 *
 *   node evals/causality/run.mjs [--system memory|stand-in] [--cases 500] [--seed n] [--dist dist]
 *
 * Exits 0 on a pass, 1 when a check is missed, and 2 when nothing failed but something
 * could not be asked. A flag or number it cannot read stops it before it asks anything.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { memoryLayer } from './memory.mjs';
import { QUESTIONS, referee, shrink } from './referee.mjs';
import { similarity } from './similarity.mjs';
import { standIn } from './stand-in.mjs';
import { createWorld } from './worlds.mjs';

for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete process.env[key];

const text = { type: 'string' };
const { values: given } = parseArgs({ options: { system: text, cases: text, seed: text, dist: text } });

function whole(name, fallback, least) {
  const value = Number(given[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < least || given[name] === '') {
    throw new Error(`--${name} takes a whole number from ${least}, not "${given[name]}"`);
  }
  return value;
}

const cases = whole('cases', 500, 1);
const seed = whole('seed', Math.floor(Math.random() * 1e9), 0);
const chosen = given.system ?? 'memory';
if (chosen !== 'memory' && chosen !== 'stand-in') throw new Error(`unknown --system ${chosen}`);
const system =
  chosen === 'stand-in'
    ? standIn()
    : memoryLayer(await import(pathToFileURL(resolve(given.dist ?? 'dist', 'index.js')).href));

const report = await referee(system, { seed, cases });
const baseline = await referee(similarity(), { seed, cases });

const percent = (part, whole) => (whole === 0 ? '-' : `${((100 * part) / whole).toFixed(1)}%`);
const line = (cells) => cells.map((cell, i) => (i === 0 ? cell.padEnd(27) : String(cell).padStart(16))).join('');
const cells = (row) =>
  row.unavailable === row.asked
    ? ['not available', '', '', '']
    : [percent(row.right, row.asked - row.unavailable), percent(row.named, row.expected), row.bystanders, row.over];
const beside = (row) => (row.unavailable === row.asked ? ['not available', ''] : [percent(row.named, row.expected), row.bystanders]);

console.log(`${report.system}, ${cases} cases from seed ${seed}; beside it: ${baseline.system}\n`);
console.log(line(['question', 'asked', 'right', 'causes named', 'bystanders', 'over-claimed', 'baseline named', 'its bystanders']));
for (const question of QUESTIONS) {
  const row = report.rows[question];
  console.log(line([question, row.asked, ...cells(row), ...beside(baseline.rows[question])]));
}
console.log('');
for (const { name, value, result } of report.checks) console.log(`${result.padEnd(15)}${name}: ${value}`);
if (report.heard) {
  const { asWritten, worlds } = report.heard;
  console.log(`\nheard as written: ${asWritten} of ${worlds} worlds. In the others a wrong answer may be bad hearing.`);
}

const first = report.failures.find((failure) => failure.heard !== false) ?? report.failures[0];
if (first) {
  const { world, faults } = await shrink(system, createWorld(first.seed), first.question);
  const unheard = first.heard === false ? ', not heard as written' : '';
  console.log(`\nSmallest failing case, ${world.kind}${unheard}, --seed ${first.seed} --cases 1:`);
  for (const event of world.events) console.log(`  ${event.id} ${event.speaker}${event.legacy ? ' (before the upgrade)' : ''}: ${event.text}`);
  console.log(`  asked: ${world.question}`);
  for (const { question, fault } of faults) console.log(`  ${question}: ${fault}`);
}
console.log(`\nverdict: ${report.verdict}`);
process.exitCode = { pass: 0, fail: 1, 'not available': 2 }[report.verdict];
