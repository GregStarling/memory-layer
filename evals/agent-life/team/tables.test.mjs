/**
 * README.md says what the result files say, and they all come from one harness and two builds:
 * node --test evals/agent-life/team/tables.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { FILES, results, tables } from './tables.mjs';

const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');

for (const [name, text] of Object.entries(tables)) {
  test(`the table "${name}" in the README is the one of the result files`, () => assert.ok(readme.includes(text), 'print it again with tables.mjs'));
}

test('all results come from one harness, and the README names the build', () => {
  const by = (take) => new Set(Object.values(results).map(take));
  assert.equal(by(({ harness }) => harness).size, 1);
  assert.equal(by(({ marks }) => marks).size, 1);
  assert.equal(results.old.library.digest, results.oldFurther.library.digest);
  const builds = new Set([results.now, results.corrected, results.nowFurther].map(({ library }) => library.digest));
  assert.equal(builds.size, 1);
  assert.ok(readme.includes(`library digest \`${[...builds][0]}\``));
  for (const file of Object.values(FILES)) assert.ok(readme.includes(file) || file.startsWith('team-further-'), file);
});
