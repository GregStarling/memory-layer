/**
 * The evaluation has to notice a memory that forgets what was corrected. Takes about three minutes:
 * npm run build && node --test evals/agent-life/team/gate.test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'agent-life-gate-'));
after(() => rmSync(folder, { recursive: true, force: true }));

/** A copy of the build in which no ruling on a statement has any effect. */
function withoutRulings() {
  cpSync(join(ROOT, 'dist'), join(folder, 'dist'), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(folder, 'node_modules'));
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  const file = join(folder, 'dist/core/belief/stand.js');
  let source = readFileSync(file, 'utf8');
  for (const [check, off] of [['const covers = (ruling, node) => ', 'false && '], ['export const withdrawal = (source, rulings) => ', 'undefined && ']]) {
    assert.ok(source.includes(check), `nowhere to plant: ${check}`);
    source = source.replace(check, check + off);
  }
  writeFileSync(file, source);
  return join(folder, 'dist');
}

function falseAfterCorrection(dist) {
  const out = join(folder, 'result.json');
  rmSync(out, { force: true });
  execFileSync(process.execPath, [join(ROOT, 'evals/agent-life/team/run.mjs'), 'lives', '--size', 'small', '--seeds', '1-4', '--systems', 'memory_layer_default', '--correction', 'belief', '--dist', dist, '--out', out], { stdio: 'ignore' });
  return JSON.parse(readFileSync(out, 'utf8')).systems.memory_layer_default.measured.falseBelief.wrongRateAfterCorrection.mean;
}

test('without the check for rulings, false beliefs outlive their correction more often', () => {
  const [sound, planted] = [join(ROOT, 'dist'), withoutRulings()].map(falseAfterCorrection);
  assert.ok(planted > 1.5 * sound, `${planted} of the later answers are false without the check, ${sound} with it`);
});
