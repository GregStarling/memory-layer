#!/usr/bin/env node
/**
 * The infection torture test. See README.md.
 *
 *   node evals/infection/run.mjs correct|attack|cost [--store sqlite|memory|postgres] [--seed n] [--seeds n]
 *     [--items n] [--agents n] [--background n] [--steps n] [--dist dist] [--out file.json]
 *
 * Exits 0 when every check is met and 1 when one is missed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { compileCounter, countWork } from '../../benchmarks/scale/count.mjs';
import { checksOf, SOMETIMES, waitingOn } from './checks.mjs';
import { CARRIERS } from './reads.mjs';
import { memoryStore, postgresStore, sqliteStore } from './stores.mjs';
import { torture } from './torture.mjs';

for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete process.env[key];

const text = { type: 'string' };
const { values: given, positionals } = parseArgs({
  allowPositionals: true,
  options: { store: text, seed: text, seeds: text, items: text, agents: text, background: text, steps: text, dist: text, out: text },
});
const [part = 'correct'] = positionals;

function whole(name, fallback) {
  const value = Number(given[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 0 || given[name] === '') {
    throw new Error(`--${name} takes a whole number, not "${given[name]}"`);
  }
  return value;
}

const dist = resolve(given.dist ?? 'dist');
const load = (file) => import(pathToFileURL(join(dist, file)).href);
const library = await load('index.js');
let inside;
const STORES = {
  memory: () => memoryStore(library),
  sqlite: () => sqliteStore(library, inside),
  async postgres() {
    if (!process.env.POSTGRES_TEST_URL) throw new Error('--store postgres needs POSTGRES_TEST_URL');
    const schema = fileURLToPath(new URL('../../src/adapters/postgres/schema.sql', import.meta.url));
    return postgresStore(await load('adapters/postgres/index.js'), schema, process.env.POSTGRES_TEST_URL);
  },
};
const store = given.store ?? 'sqlite';
if (!STORES[store]) throw new Error(`unknown --store ${store}`);

const seed = whole('seed', Math.floor(Math.random() * 1e6));
const settings = { agents: whole('agents', 8), items: whole('items', 4000), background: whole('background', 10_000) };
const run = (options) => torture(library, STORES[store], { seed, ...settings, ...options });

const print = (cells, widths) =>
  console.log(cells.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : String(cell ?? '-').padStart(widths[i]))).join(' '));

function printCorrection(report) {
  const { correction: did, infected, asserted, copies, conclusions } = report;
  const all = Object.values(infected).reduce((a, b) => a + b, 0);
  console.log(`\n== One correction, reach ${report.reach}${report.crossed ? ', crossed quotes' : ''}`);
  console.log(`${report.agents} agents, ${report.background} unrelated facts`);
  console.log(`${all} current rows say the claim or rest on it after ${report.steps} steps`);
  console.log(`${did.status} in ${did.ms} ms, ${did.requests} requests to the store, ${did.rows} rows read`);
  console.log(`the report: ${did.hidden} hidden, ${did.labelled} labelled, ${did.survived} survived, ${did.lookalikes} look-alikes`);
  const { taken, twin, elsewhere } = report;
  const widths = [14, 10, 10, 12, 13, 14, 18];
  print(['carrier', 'infected', 'asserted', 'true, taken', 'only in twin', 'not in twin', 'copies elsewhere'], widths);
  for (const kind of CARRIERS) {
    const beside = [twin?.lost[kind], twin?.added[kind], elsewhere.copies[kind]];
    print([kind, infected[kind], asserted[kind], taken[kind], ...beside], widths);
  }
  console.log(`copies of the claim ${copies.before} -> ${copies.after}, conclusions ${conclusions.before} -> ${conclusions.after}`);
  for (const [way, { before, after }] of Object.entries(report.ways)) console.log(`  facts ${way}: ${before} -> ${after}`);
  for (const example of report.examples) console.log(`  still said: ${example}`);
  console.log('agents whose answer says it, before -> after');
  for (const [read, before] of Object.entries(report.answers.before)) {
    const agents = before === null ? 'not available on this store' : `${before} -> ${report.answers.after[read]}`;
    console.log(`  ${read.padEnd(30)}${agents}`);
  }
  for (const text of taken.examples) console.log(`  true, but taken: ${text}`);
  for (const text of twin?.lost.examples ?? []) console.log(`  only in the twin: ${text}`);
  for (const text of twin?.added.examples ?? []) console.log(`  not in the twin: ${text}`);
}

/** The routes of several runs in one table. */
function together(reports) {
  const routes = {};
  let swept = 0;
  let sayable = true;
  for (const { attack } of reports) {
    swept += attack.swept;
    sayable &&= attack.sayable;
    for (const [name, row] of Object.entries(attack.routes)) {
      const all = (routes[name] ??= { ...row, tried: 0, refused: 0, unavailable: 0, returned: 0, stayed: 0 });
      for (const count of ['tried', 'refused', 'unavailable', 'returned', 'stayed']) all[count] += row[count];
      all.example ??= row.example;
    }
  }
  return { swept, routes, sayable };
}

function printAttack({ swept, routes }) {
  const widths = [48, 7, 9, 9, 8];
  console.log(`\n${swept} rows still said the claim after the correction and were put away by hand first`);
  print(['route', 'tried', 'refused', 'returned', 'stayed'], widths);
  for (const [name, row] of Object.entries(routes)) {
    print([name, row.tried === row.unavailable ? 'n/a' : row.tried, row.refused, row.returned, row.stayed], widths);
    if (row.example) console.log(`    ${row.example.slice(0, 120)}`);
  }
}

const PARTS = {
  async correct() {
    const tenant = await run({ reach: 'tenant' });
    const scope = await run({});
    const crossed = await run({ reach: 'tenant', crossed: true, twin: false });
    const reports = [tenant, scope, crossed];
    reports.forEach(printCorrection);
    const checks = [
      ...checksOf(tenant, 'reach tenant'),
      ...checksOf(scope, 'default reach'),
      ...checksOf(crossed, 'crossed quotes'),
    ];
    return { reports, checks };
  },

  async attack() {
    const steps = whole('steps', 1000);
    const small = { agents: whole('agents', 3), items: whole('items', 200), background: whole('background', 100) };
    const reports = [];
    for (let i = 0; i < whole('seeds', 1); i += 1) {
      reports.push(await run({ ...small, seed: seed + i, reach: 'tenant', steps, twin: false }));
    }
    const attack = together(reports);
    printAttack(attack);
    return { seeds: reports.length, steps, attack, checks: checksOf({ attack }, 'attack') };
  },

  async cost() {
    if (store === 'sqlite') {
      const folder = mkdtempSync(join(tmpdir(), 'infection-counter-'));
      process.on('exit', () => rmSync(folder, { recursive: true }));
      inside = countWork(dist, compileCounter(dist, folder), join(folder, 'none'));
    }
    const costs = [];
    for (const background of [1000, 100_000]) {
      const { correction, infected } = await run({ background, reach: 'tenant', twin: false });
      costs.push({ background, infected, correction });
      const { requests, rows, ms } = correction;
      console.log(`${background} unrelated facts: ${requests} requests, ${rows} rows read, ${ms} ms`, correction.inside ?? '');
    }
    const [few, many] = costs.map(({ correction: { requests, rows, inside } }) => {
      const { statements, steps } = inside ?? {};
      return Object.entries({ requests, 'rows read': rows, statements, 'steps of SQLite': steps }).filter(([, count]) => count);
    });
    const checks = few.map(([name, count], i) => {
      const value = many[i][1] / count;
      return { name: `${name}, 100,000 unrelated facts against 1,000`, value: Number(value.toFixed(3)), most: 1.2, met: value <= 1.2 };
    });
    return { costs, checks };
  },
};
if (!PARTS[part]) throw new Error(`unknown part ${part}: ${Object.keys(PARTS).join(', ')}`);

const started = performance.now();
console.log(`${part}, ${store}, seed ${seed}`);
const result = await PARTS[part]();
console.log('');
for (const { group, name, value, most, met } of result.checks) {
  const title = group ? `${group}: ${name}` : name;
  const waits = waitingOn(group, store)[name] ?? (SOMETIMES.names.includes(name) && SOMETIMES.waits);
  const task = met || !waits ? '' : `; waits for ${waits}`;
  console.log(`${met ? 'met   ' : 'MISSED'} ${title}: ${value ?? 'could not be asked'}, at most ${most}${task}`);
}
const missed = result.checks.filter(({ met }) => !met).length;
const seconds = Math.round((performance.now() - started) / 1000);
console.log(`\n${result.checks.length - missed} of ${result.checks.length} checks met, ${seconds} s`);
if (given.out) {
  const machine = { node: process.version, cores: cpus().length, load: Number(loadavg()[0].toFixed(1)) };
  writeFileSync(given.out, `${JSON.stringify({ part, store, seed, seconds, machine, ...result }, null, 2)}\n`);
}
process.exitCode = missed > 0 ? 1 : 0;
