/** A proof is worth what its assumptions are. Each has to name a test that is there. */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../../../', import.meta.url);
const read = (file: string): string => fs.readFileSync(new URL(file, ROOT), 'utf8');
const proofs = fs.readdirSync(new URL('docs/proofs/', ROOT)).filter((file) => file !== 'README.md');

/** Whether a test has this title and is not skipped. For `%s` in it, the case has to be there too. */
function hasTest(source: string, title: string): boolean {
  return [...source.matchAll(/(?<!\b(?:skip|todo)\(\s*)'([^'\n]+)'/g)].some(([, template]) => {
    if (template === title) return true;
    const [before, after] = template.split('%s');
    if (after === undefined || !title.startsWith(before) || !title.endsWith(after)) return false;
    return source.includes(`'${title.slice(before.length, title.length - after.length)}'`);
  });
}

describe('the assumptions of a proof', () => {
  it.each(proofs)('name tests that exist: %s', (file) => {
    const [, assumptions] = read(`docs/proofs/${file}`).split('## Assumptions');
    const items = assumptions.split('\n- ').slice(1);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      const tests = [...item.matchAll(/\n {2}`(.+\.test\.ts)`: (.+)/g)];
      expect(tests.length, item).toBeGreaterThan(0);
      for (const [, test, title] of tests) expect(hasTest(read(test), title), title).toBe(true);
    }
  });
});
