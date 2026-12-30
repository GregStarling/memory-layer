// Planted faults the gate and the runner have to catch. Takes a few minutes.
// npm run build && node --test benchmarks/scale/gate.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { judge, unsound } from './gate-rules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-layer-gate-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** TMPDIR moves the generated databases of the planted builds into the folder removed afterwards. */
function node(script, ...args) {
  return spawnSync(process.execPath, [path.join(HERE, script), ...args],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp }, maxBuffer: 32e6 });
}

/** A copy of the build whose SQLite adapter also runs `sql` in every call of `method`. */
function planted(method, sql) {
  const dir = fs.mkdtempSync(path.join(tmp, 'plant-'));
  fs.cpSync(path.join(ROOT, 'dist'), path.join(dir, 'dist'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const file = path.join(dir, 'dist/adapters/sqlite/index.js');
  const source = fs.readFileSync(file, 'utf8');
  const head = new RegExp(`\\n        ${method}\\([^)]*\\) \\{\\n`);
  assert.match(source, head, `nowhere to plant: the built SQLite adapter has no method ${method}`);
  fs.writeFileSync(file, source.replace(head, (found) => `${found}db.prepare(${JSON.stringify(sql)}).all();\n`));
  return path.join(dir, 'dist');
}

function gateFails(dist, ...expected) {
  const run = node('gate.mjs', '--dist', dist);
  assert.equal(run.status, 1, `the gate passed a planted fault\n${run.stdout}`);
  for (const line of expected) assert.ok(run.stderr.includes(`- ${line} `), `no "${line}" failure in:\n${run.stderr.slice(-3000)}`);
}

/** The cheapest way to read every fact: a count over the tenant index. */
const EVERY_FACT = "SELECT count(*) FROM knowledge_memory WHERE tenant_id = 'bench'";

test('the build itself passes', () => {
  const run = node('gate.mjs');
  assert.equal(run.status, 0, run.stderr.slice(-3000));
});

test('reading every fact through an index fails each operation that does it', () => {
  gateFails(planted('getActiveWorkItems', EVERY_FACT), 'get_context: steps', 'cold_start: steps', 'process_turn: steps',
    'turn_with_extraction: steps', 'compaction: steps');
});

test('reading every fact on each stored turn fails process_turn', () => {
  gateFails(planted('insertTurn', EVERY_FACT), 'process_turn: steps');
});

test('a full scan of a small table fails get_context', () => {
  gateFails(planted('getActiveWorkItems', "SELECT count(*) FROM playbooks WHERE instructions = ''"), 'get_context: scanned');
});

const work = { status: 'ok', statements: 10, rows: 10, scanned: 0, steps: 10_000 };

test('an operation that breaks fails the gate, recorded or not, and cannot be recorded', () => {
  for (const status of ['error', 'partial_errors', 'crashed', 'timeout', 'no_samples', 'not_run']) {
    const counts = { get_context: work, why: { status } };
    assert.deepEqual(judge({ get_context: work, why: { status: 'not_available' } }, counts).failures, [`why: ${status}`]);
    assert.deepEqual(judge({ get_context: work }, counts).failures, [`why: ${status}`]);
    assert.deepEqual(unsound(counts), [`why: ${status}`]);
  }
});

test('the verdict counts what is gated and names what is not', () => {
  const recorded = { get_context: work, learn_fact: work, why: { status: 'not_available' } };
  const verdict = judge(recorded, { get_context: { ...work, steps: 4000 }, why: work });
  assert.equal(verdict.gated, 1);
  assert.deepEqual(verdict.ungated, ['why']);
  assert.deepEqual(verdict.failures, ['learn_fact: was ok, now absent']);
  assert.deepEqual(verdict.notes, [
    'get_context: steps 10000 -> 4000, below the record; --record keeps the gain',
    'why is not gated yet: run with --record',
  ]);
});

test('--deadline still applies after the generated data was verified', () => {
  const out = path.join(tmp, 'deadline.json');
  const args = ['--sizes', '1000', '--ops', 'get_context,learn_fact', '--counts', '--cache', path.join(tmp, 'deadline'), '--out', out];
  assert.equal(node('run.mjs', ...args).status, 0);
  assert.equal(node('run.mjs', ...args, '--deadline', '0.001').status, 0);
  const { ops } = JSON.parse(fs.readFileSync(out, 'utf8')).sizes[1000];
  assert.deepEqual(Object.values(ops).map((op) => op.status), ['not_run', 'not_run']);
});
