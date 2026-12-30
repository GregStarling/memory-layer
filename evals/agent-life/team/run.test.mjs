/**
 * What the runner does when something goes wrong:
 * npm run build && node --test evals/agent-life/team/run.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'agent-life-runner-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const scratch = join(folder, 'tmp');
mkdirSync(scratch);

/** The library with one export replaced. */
function buildWith(name, code) {
  const dist = join(folder, name);
  mkdirSync(dist);
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dist, 'index.js'), `import { writeFileSync } from 'node:fs';\nexport * from ${JSON.stringify(join(ROOT, 'dist/index.js'))};\n${code}\n`);
  return dist;
}

function run(mode, dist, ...more) {
  const args = [join(ROOT, 'evals/agent-life/team/run.mjs'), mode, '--size', 'small', '--seeds', '1', '--dist', dist, ...more];
  return spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, TMPDIR: scratch } });
}
const rowsOf = (path) => JSON.parse(readFileSync(path, 'utf8')).systems;

test('a build that crashes is a result beside the others, a failed run, and is tried again', () => {
  const out = join(folder, 'crash.json');
  const keep = join(folder, 'kept');
  const crashing = buildWith('crashing', "export const createMemory = () => { throw new TypeError('planted'); };\nexport const createMemoryManager = createMemory;");
  const { status, stdout } = run('lives', crashing, '--systems', 'none,memory_layer_default', '--out', out, '--keep', keep);
  assert.equal(status, 1);
  assert.match(stdout, /1 of 1 lives crashed \(TypeError: planted\)/);
  const { none, memory_layer_default: broken } = rowsOf(out);
  assert.ok(none.measured);
  assert.deepEqual(broken.unfinished, ['crashed (TypeError: planted)']);
  assert.equal(readdirSync(keep).length, 1, 'only what finished is kept');
});

test('a file with another evaluation is refused before anything is run', () => {
  const out = join(folder, 'other.json');
  writeFileSync(out, '{"evaluation":"agent-life team","part":"further"}');
  const marker = join(folder, 'was-run');
  const telling = buildWith('telling', `writeFileSync(${JSON.stringify(marker)}, '');`);
  const { status, stderr } = run('lives', telling, '--systems', 'none', '--out', out);
  assert.notEqual(status, 0);
  assert.match(stderr, /holds a different evaluation: part differs/);
  assert.ok(!existsSync(marker), 'nothing was measured');
});

test('a task stopped at its time limit leaves nothing behind, and gets another chance with more time', () => {
  const out = join(folder, 'late.json');
  const keep = join(folder, 'kept-late');
  const hanging = buildWith('hanging', 'export const createMemory = ({ path }) => { writeFileSync(path, "a copy"); for (;;); };');
  const options = ['--further', '0', '--systems', 'memory_layer_default', '--keep', keep];
  const late = run('further', hanging, ...options, '--minutes', '0.1', '--out', out);
  assert.equal(late.status, 0, late.stderr);
  assert.equal(rowsOf(out).memory_layer_default.byFurtherMemories[0].unfinished, 'not finished after 0.1 minutes, while opening');
  assert.deepEqual(readdirSync(scratch).filter((name) => name !== 'agent-life-further'), []);

  assert.match(run('further', hanging, ...options, '--minutes', '0.1').stdout, /not finished after 0.1 minutes/);
  assert.equal(readdirSync(keep).length, 1);
  assert.match(run('further', hanging, ...options, '--minutes', '0.15').stdout, /not finished after 0.15 minutes/);
});
