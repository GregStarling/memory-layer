/** Shared plumbing: one process per world, a few at a time, results to one file. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { readExperience } from '../../dist/core/experience/artifact.js';
import { createRandom } from './worlds.mjs';

export const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
export const round = (x) => Number(x.toFixed(4));

export function argument(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
}

/** Identifies the exact hypotheses and pass marks a result was measured against. */
export function preregistrationDigest() {
  const doc = readFileSync(new URL('../../docs/EXPERIENCE_COMPILER.md', import.meta.url), 'utf8');
  const text = doc.slice(doc.indexOf('<!-- prereg:start -->'), doc.indexOf('<!-- prereg:end -->'));
  return createHash('sha256').update(text).digest('hex');
}

/** Identifies the exact compiler that produced a result: the built files that ran, not their source. */
export function compilerDigest() {
  const hash = createHash('sha256');
  for (const file of ['artifact', 'compiler', 'dream', 'evidence', 'inherit', 'ledger']) {
    hash.update(readFileSync(new URL(`../../dist/core/experience/${file}.js`, import.meta.url)));
  }
  return hash.digest('hex');
}

/** 95% bootstrap interval, resampling whole worlds. */
export function interval(items, statistic, draws = 4000) {
  const rng = createRandom(20261223);
  const samples = Array.from({ length: draws }, () => statistic(items.map(() => rng.pick(items))));
  samples.sort((a, b) => a - b);
  return {
    estimate: round(statistic(items)),
    low: round(samples[Math.floor(draws * 0.025)]),
    high: round(samples[Math.floor(draws * 0.975)]),
  };
}

/** Average correctness of `decide` on each split. Silence scores as a guess. */
export function scoreSplits(tests, guess, decide) {
  return Object.fromEntries(
    Object.entries(tests).map(([split, cases]) => [
      split,
      round(mean(cases.map(({ situation, answer }) => {
        const action = decide(situation);
        return action === null ? guess : Number(action === answer);
      }))),
    ]),
  );
}

export const primary = (scores) => (scores.unseen + scores.heldOut) / 2;

export function decideFrom(text) {
  const reader = readExperience(text);
  return (situation) => reader.decide(situation).action;
}

export function parseWorlds(text) {
  return text.split(',').flatMap((part) => {
    const [from, to = from] = part.split('-').map(Number);
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  });
}

/**
 * Command line for a benchmark. `--worlds 1-3 --jobs 4 --out file` runs each
 * world in its own process; extra flags are passed through to `runWorld`.
 */
export async function runBenchmark(url, name, runWorld, summarise) {
  const self = fileURLToPath(url);
  if (process.argv[1] !== self) return;
  if (argument('world')) {
    process.stdout.write(JSON.stringify(await runWorld(Number(argument('world')))));
    return;
  }
  const seeds = parseWorlds(argument('worlds', '1-3'));
  const passThrough = process.argv.slice(2).filter((item, at, all) => {
    const own = ['--worlds', '--jobs', '--out'];
    return !own.includes(item) && !own.includes(all[at - 1]);
  });
  const run = promisify(execFile);
  const worlds = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(Number(argument('jobs', 4)), seeds.length) }, async () => {
      while (next < seeds.length) {
        const at = next;
        next += 1;
        const { stdout } = await run(process.execPath, [self, '--world', String(seeds[at]), ...passThrough], {
          maxBuffer: 64 * 1024 * 1024,
        });
        worlds[at] = JSON.parse(stdout);
      }
    }),
  );
  const result = {
    benchmark: name,
    flags: passThrough,
    preregistration: preregistrationDigest(),
    compiler: compilerDigest(),
    summary: summarise(worlds),
    worlds,
  };
  const out = argument('out');
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
  }
  console.log(JSON.stringify(result.summary, null, 2));
}
