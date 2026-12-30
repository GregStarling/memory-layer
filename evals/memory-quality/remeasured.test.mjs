/**
 * The remeasured metrics have to fail for a library that does nothing, and to be able to succeed:
 * npm run build && node --test evals/memory-quality/remeasured.test.mjs
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CONSTRAINT_CONFLICT_CASES } from './contradictions.mjs';
import { CLASHES_IN_OTHER_WORDS, clashIsSettled, fallenBehind, settledClashes } from './remeasured.mjs';
import { LOWER_IS_BETTER, THRESHOLDS } from './shared.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'remeasured-'));
after(() => rmSync(folder, { recursive: true, force: true }));

const baseline = JSON.parse(readFileSync(new URL('./baseline.json', import.meta.url), 'utf8'));
const PLAIN = CONSTRAINT_CONFLICT_CASES.map(({ fact, anti }) => [fact, anti]);

/** This folder beside a copy of the build that finds no facts. */
async function withoutExtraction() {
  for (const part of ['dist', 'evals/memory-quality', 'package.json']) cpSync(join(ROOT, part), join(folder, part), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(folder, 'node_modules'));
  const file = join(folder, 'dist/core/orchestrator.js');
  const source = readFileSync(file, 'utf8');
  const start = 'export async function extractKnowledge(adapter, workingMemoryId, scope, extractor, options) {';
  assert.ok(source.includes(start), 'nowhere to plant');
  writeFileSync(file, source.replace(start, `${start} return [];`));
  return import(pathToFileURL(join(folder, 'evals/memory-quality/remeasured.mjs')).href);
}

test('a library that finds no facts settles no clash and updates nothing', async () => {
  const empty = await withoutExtraction();
  assert.equal(await empty.settledClashes(CLASHES_IN_OTHER_WORDS), 0);
  assert.equal(await empty.settledClashes(PLAIN), 0);
  const { actual, passed } = (await empty.remeasure()).find(({ metric }) => metric === 'updateCorrectnessRate');
  assert.deepEqual({ actual, passed }, { actual: 0, passed: false });
});

test('a clash that the library does see counts', async () => {
  const rate = await settledClashes(PLAIN);
  assert.ok(rate >= THRESHOLDS.contradictionResolutionAccuracy, `${rate} of the plain denials`);
});

test('a clash is settled when it is marked and something is still known', () => {
  const row = (id, more) => ({ id, knowledge_state: 'trusted', superseded_by_id: null, retired_at: null, ...more });
  const clash = [{ association_type: 'contradicts', source_id: 2, target_id: 1 }];
  const provisional = { knowledge_state: 'provisional' };
  assert.equal(clashIsSettled([], []), false, 'nothing stored');
  assert.equal(clashIsSettled([row(1)], []), false, 'the second one was lost');
  assert.equal(clashIsSettled([row(1), row(2, provisional)], []), false, 'side by side, unnoticed');
  assert.equal(clashIsSettled([row(1), row(2)], clash), false, 'both trusted');
  assert.equal(clashIsSettled([row(1, { knowledge_state: 'disputed', retired_at: 5 })], []), false, 'nothing left');
  assert.equal(clashIsSettled([row(1), row(2, provisional)], clash), true);
  assert.equal(clashIsSettled([row(1, { knowledge_state: 'disputed' })], []), true);
  assert.equal(clashIsSettled([row(1, { knowledge_state: 'superseded', superseded_by_id: 2 }), row(2)], []), true);
});

test('a value that gets worse is reported, and one without a record is an error', () => {
  const recorded = { updateCorrectnessRate: 0.5, falseMemoryRate: 0.5 };
  const now = (updates, falseShown) => [{ metric: 'updateCorrectnessRate', actual: updates }, { metric: 'falseMemoryRate', actual: falseShown }];
  assert.deepEqual(fallenBehind(now(0.5, 0.5), recorded), []);
  assert.deepEqual(fallenBehind(now(1, 0), recorded), []);
  assert.deepEqual(fallenBehind(now(0, 1), recorded), ['updateCorrectnessRate: 0.5 -> 0', 'falseMemoryRate: 0.5 -> 1']);
  assert.throws(() => fallenBehind([{ metric: 'aNewOne', actual: 0 }], recorded), /aNewOne/);
});

test('the table in evals/README.md holds the recorded values that miss their threshold', () => {
  const readme = readFileSync(join(ROOT, 'evals/README.md'), 'utf8');
  const rows = Object.fromEntries([...readme.matchAll(/^\| (\w+) \| [\d.]+ \| ([\d.]+) \| at (?:least|most) [\d.]+ \|$/gm)].map(([, metric, value]) => [metric, Number(value)]));
  const missed = Object.entries(baseline.remeasured).filter(([metric, value]) => (LOWER_IS_BETTER.has(metric) ? value > THRESHOLDS[metric] : value < THRESHOLDS[metric]));
  assert.deepEqual(rows, Object.fromEntries(missed.map(([metric, value]) => [metric, Number(value.toFixed(3))])));
});
