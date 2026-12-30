import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  charsPerLine,
  churn,
  classify,
  overCeiling,
  readBudget,
  readTree,
  totals,
} from '../../scripts/count-code.mjs';

const budget = readBudget();
const temporary: string[] = [];

function treeOf(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-budget-'));
  temporary.push(root);
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  return readTree(root);
}

const statements = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => `const value${from + i} = ${from + i};\n`).join('');

afterEach(() => {
  for (const root of temporary.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('code budget', () => {
  const tree = readTree(fileURLToPath(new URL('../..', import.meta.url)));

  it('keeps every directory of src within its ceiling', () => {
    console.log(`src: ${totals(tree).code} code lines, target ${budget.target}`);
    expect(overCeiling(tree, budget.ceilings)).toEqual([]);
  });

  it('keeps code lines no more than 5% longer than at the base commit', () => {
    expect(charsPerLine(totals(tree))).toBeLessThanOrEqual(budget.base.charsPerLine * 1.05);
  });

  it('fails a directory that grows past its ceiling, and one that has none', () => {
    const ceilings = { 'src/core': 100 };
    expect(overCeiling(treeOf({ 'src/core/a.ts': statements(100) }), ceilings)).toEqual([]);
    expect(overCeiling(treeOf({ 'src/core/a.ts': statements(150) }), ceilings)).toEqual([
      'src/core: 150 code lines, ceiling 100',
    ]);
    expect(overCeiling(treeOf({ 'src/new/a.ts': statements(1) }), ceilings)).toEqual([
      'src/new: 1 code lines, ceiling 0',
    ]);
  });

  it('sees lines joined to save space', () => {
    const spread = treeOf({ 'src/a.ts': statements(40) });
    const joined = treeOf({ 'src/a.ts': statements(40).replace(/;\n(?=c)/g, '; ') });
    expect(charsPerLine(totals(joined))).toBeGreaterThan(charsPerLine(totals(spread)) * 1.05);
  });

  it('tells code from comments and blank lines', () => {
    const source = [
      '/**',
      ' * Doc.',
      ' */',
      '',
      '// note',
      '/* one line */',
      '/* before */ const a = 1;',
      'const b = 2; // trailing',
      '',
    ].join('\n');
    expect(classify(source)).toEqual({
      code: ['/* before */ const a = 1;', 'const b = 2; // trailing'],
      comment: 5,
      blank: 1,
    });
  });

  it('counts neither tests nor other files, and names the latter', () => {
    const counted = treeOf({
      'src/a.ts': statements(1),
      'src/schema.sql': 'SELECT 1;\n',
      'src/table.json': '{}\n',
      'src/built.ts': '// @generated\nconst a = 1;\n',
      'src/__tests__/a.test.ts': statements(9),
    });
    expect(totals(counted).code).toBe(3);
    expect(counted.uncounted).toEqual(['src/table.json']);
    expect(counted.generated).toEqual(['src/built.ts']);
  });

  it('reports removed and added lines that add up to the net change', () => {
    const before = treeOf({
      'src/a.ts': `// about a\n${statements(30)}`,
      'src/b.ts': statements(20, 100),
    });
    const after = treeOf({
      'src/a.ts': `${statements(25)}\n${statements(3, 500)}`,
      'src/moved/b.ts': statements(20, 100),
    });
    expect(churn(before, after)).toEqual({ removed: 5, added: 3 });
    expect(totals(after).code - totals(before).code).toBe(3 - 5);
  });
});
