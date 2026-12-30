#!/usr/bin/env node
// Fails when an operation breaks, or does more database work than results/rows-read.json says it may.
// node benchmarks/scale/gate.mjs [--dist dist] [--record]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED, judge, unsound } from './gate-rules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RECORDED = path.join(HERE, 'results/rows-read.json');
const SIZE = 1000;
const { values: args } = (await import('node:util')).parseArgs({
  options: { dist: { type: 'string', default: path.join(HERE, '../../dist') }, record: { type: 'boolean', default: false } },
});

const out = path.join(os.tmpdir(), `memory-layer-rows-read-${process.pid}.json`);
const run = spawnSync(process.execPath, [path.join(HERE, 'run.mjs'), '--counts', '--sizes', String(SIZE),
  '--dist', args.dist, '--no-fingerprint', '--out', out], { stdio: 'inherit' });
if (run.status !== 0) process.exit(1);
const measured = JSON.parse(fs.readFileSync(out, 'utf8')).sizes[SIZE];
fs.rmSync(out);
if (measured.failed) { console.error(measured.failed); process.exit(1); }

const counts = Object.fromEntries(Object.entries(measured.ops).map(([op, entry]) => [op, {
  status: entry.status,
  ...Object.fromEntries(Object.keys(ALLOWED).filter((key) => entry[`mean_${key}`] !== undefined).map((key) => [key, entry[`mean_${key}`]])),
}]));

if (args.record) {
  const broken = unsound(counts);
  if (broken.length) {
    console.error(`not recorded, these operations broke:\n- ${broken.join('\n- ')}`);
    process.exit(1);
  }
  fs.writeFileSync(RECORDED, `{\n${Object.entries(counts).map(([op, entry]) => `  ${JSON.stringify(op)}: ${JSON.stringify(entry)}`).join(',\n')}\n}\n`);
  console.log(`recorded ${Object.keys(counts).length} operations in ${RECORDED}`);
  process.exit(0);
}

const { failures, notes, gated, ungated } = judge(JSON.parse(fs.readFileSync(RECORDED, 'utf8')), counts);
for (const note of notes) console.log(note);
if (failures.length) {
  console.error(`rows-read gate FAILED:\n- ${failures.join('\n- ')}\nIf the extra work is intended, run node benchmarks/scale/gate.mjs --record and say why in the commit.`);
  process.exit(1);
}
console.log(`rows-read gate passed: ${gated} operations gated${ungated.length ? `, not gated: ${ungated.join(', ')}` : ''}`);
