#!/usr/bin/env node
/**
 * Finds one false sentence in three years of memory, corrects it once and shows what became of it.
 * After `npm run build`, with no key, no network and no question asked:
 *
 *   node examples/debug-your-past/run.mjs [--seed 1] [--small] [--store memory|sqlite|postgres]
 *
 * README.md has the other options. Exits 1 when one of the checks is missed, and 2 when it cannot
 * do what was asked.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { runDemo } from './demo.mjs';
import { closeNetwork } from './offline.mjs';
import { plural } from './report.mjs';
import { loadLibrary, startStore } from './stores.mjs';
import { createWorld } from './world.mjs';

const text = { type: 'string' };
const flag = { type: 'boolean', default: false };
/** The life that recorded/5.1.0.json is about. */
const RECORDED_SEED = 1;
const options = {
  seed: { type: 'string', default: String(RECORDED_SEED) },
  store: { type: 'string', default: 'sqlite' },
  url: { type: 'string', default: process.env.MEMORY_DATABASE_URL },
  ...{ small: flag, hall: text, valve: text, question: text },
  ...{ old: text, record: flag, keep: text, sabotage: flag, help: flag },
};

function refuse(reason) {
  console.error(reason);
  process.exit(2);
}
function readOptions() {
  try {
    return parseArgs({ options }).values;
  } catch (error) {
    return refuse(`${error.message}\nREADME.md lists the options.`);
  }
}
const given = readOptions();
if (given.help) {
  const names = Object.keys(options).map((name) => `--${name}`);
  console.log(`Options: ${names.join(' ')}\nREADME.md says what they do.`);
  process.exit();
}
const { small, store: kind, url, question, sabotage } = given;
const seed = Number(given.seed);
if (!Number.isSafeInteger(seed) || seed < 0)
  refuse(`--seed takes a whole number, not "${given.seed}"`);
if (!['memory', 'sqlite', 'postgres'].includes(kind)) refuse(`there is no store "${kind}"`);
if (kind === 'postgres' && !url)
  refuse('--store postgres needs a database: --url or MEMORY_DATABASE_URL');
if (sabotage && kind !== 'sqlite') refuse('--sabotage writes into the file of a SQLite store');
if (given.old && kind === 'postgres') refuse('--old lives on a memory or sqlite store');
if (given.old && !existsSync(path.join(given.old, 'index.js')))
  refuse(`there is no build in ${given.old}`);
if (given.record && (!given.old || small || kind !== 'sqlite' || seed !== RECORDED_SEED))
  refuse(`--record is for seed ${RECORDED_SEED} at full size on sqlite, lived with --old`);

const world = createWorld(seed, { small });
const numberOf = (text) => (text === undefined ? undefined : Number(text));
const [hall, valve] = [given.hall, given.valve].map(numberOf);
if (hall !== undefined && !world.halls.some(({ number }) => number === hall))
  refuse(`there is no hall ${given.hall}`);
if (valve !== undefined && !world.halls.some(({ valves }) => valves.includes(valve)))
  refuse(`there is no valve ${given.valve}`);

for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY'])
  delete process.env[key];
const network = kind === 'postgres' ? null : closeNetwork();

const started = performance.now();
const dist = fileURLToPath(new URL('../../dist', import.meta.url));
const recorded = new URL('recorded/5.1.0.json', import.meta.url);
const folder = given.keep ?? mkdtempSync(path.join(tmpdir(), 'debug-your-past-'));
if (existsSync(path.join(folder, 'memory.db'))) refuse(`there is a run in ${folder} already`);
mkdirSync(folder, { recursive: true });

/** Lives another history beside this one, in a thread with a clock of its own. */
function beside(history, build, name) {
  const workerData = { history, seed, small, dist: build, kind, folder, name, url };
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL('thread.mjs', import.meta.url), { workerData });
    let result;
    thread.once('message', (message) => (result = message));
    thread.once('error', reject);
    // Not before its store is closed.
    thread.once('exit', () => resolve(result));
  });
}

/** What 5.1.0 made of this life: lived now with --old, else as it was recorded, if it was this life. */
async function onOldVersion() {
  if (given.old) return beside('old', path.resolve(given.old), 'old');
  const old = JSON.parse(readFileSync(recorded, 'utf8'));
  return old.plan === world.digest ? old : null;
}

const build = await loadLibrary({ dist, kind });
const store = await startStore(build, { kind, folder, name: 'memory', url }, world);
const twin = beside('twin', dist, 'twin');
const old = twin.then(onOldVersion);
/** Also when one of them fails: each has a store of its own to put away. */
const others = Promise.allSettled([twin, old]);
try {
  const report = await runDemo({
    ...{ library: build.library, store, world, twin, old, network },
    ...{ hall, valve, question, sabotage, keep: given.keep },
  });
  if (given.record) {
    const life = { recorded: new Date().toISOString().slice(0, 10), ...(await old) };
    writeFileSync(recorded, `${JSON.stringify(life, null, 2)}\n`);
  }
  const missed = report.missed();
  const seconds = Math.round((performance.now() - started) / 1000);
  report.put('');
  report.say(
    `${plural(report.checks.length, 'check')}, ${missed.length} missed, ${seconds} s at a load of ${loadavg()[0].toFixed(1)}.`,
    '',
  );
  if (given.keep) {
    writeFileSync(path.join(folder, 'report.txt'), report.text());
    writeFileSync(
      path.join(folder, 'evidence.json'),
      `${JSON.stringify({ checks: report.checks, steps: report.evidence }, null, 2)}\n`,
    );
    report.say(`The databases, this text and the evidence are in ${folder}.`, '');
  }
  process.exitCode = missed.length > 0 ? 1 : 0;
} finally {
  await others;
  await store.close();
  if (!given.keep) rmSync(folder, { recursive: true });
}
