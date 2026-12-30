/**
 * Counts code, comment and blank lines per directory of src (.ts and .sql,
 * __tests__ excluded) and compares them with the base commit and the ceilings
 * in code-budget.json.
 *
 *   node scripts/count-code.mjs          this tree
 *   node scripts/count-code.mjs <tree>   another tree that holds a src directory
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const GENERATED = /@generated|do not edit/i;

export function readBudget() {
  return JSON.parse(fs.readFileSync(new URL('code-budget.json', import.meta.url), 'utf8'));
}

export function classify(text) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const result = { code: [], comment: 0, blank: 0 };
  let inBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (inBlock || trimmed.startsWith('/*')) {
      const close = trimmed.indexOf('*/', inBlock ? 0 : 2);
      inBlock = close === -1;
      // Code after the closing mark makes it a code line.
      if (inBlock || close + 2 === trimmed.length) result.comment += 1;
      else result.code.push(trimmed);
    } else if (!trimmed) result.blank += 1;
    else if (trimmed.startsWith('//')) result.comment += 1;
    // SQL "--" lines count as code, as they did when the base figure was taken.
    else result.code.push(trimmed);
  }
  return result;
}

export function readTree(root) {
  const tree = { files: new Map(), generated: [], uncounted: [] };
  for (const name of fs.readdirSync(path.join(root, 'src'), { recursive: true }).sort()) {
    const file = path.posix.join('src', name.split(path.sep).join('/'));
    const full = path.join(root, file);
    if (file.split('/').includes('__tests__') || !fs.statSync(full).isFile()) continue;
    if (!/\.(ts|sql)$/.test(file)) {
      tree.uncounted.push(file);
      continue;
    }
    const text = fs.readFileSync(full, 'utf8');
    if (GENERATED.test(text.slice(0, 500))) tree.generated.push(file);
    tree.files.set(file, classify(text));
  }
  return tree;
}

function sum(rows) {
  const total = { files: 0, code: 0, comment: 0, blank: 0, chars: 0 };
  for (const row of rows) {
    for (const key of Object.keys(total)) total[key] += row[key];
  }
  return total;
}

export function byDirectory(tree) {
  const directories = {};
  for (const [file, { code, comment, blank }] of tree.files) {
    const directory = path.posix.dirname(file);
    const chars = code.reduce((length, line) => length + line.length, 0);
    const row = { files: 1, code: code.length, comment, blank, chars };
    directories[directory] = sum([directories[directory] ?? sum([]), row]);
  }
  return directories;
}

export function totals(tree) {
  return sum(Object.values(byDirectory(tree)));
}

export function charsPerLine({ chars, code }) {
  return code ? chars / code : 0;
}

/** A directory without a ceiling has a ceiling of zero. */
export function overCeiling(tree, ceilings) {
  return Object.entries(byDirectory(tree)).flatMap(([directory, { code }]) => {
    const ceiling = ceilings[directory] ?? 0;
    return code > ceiling ? [`${directory}: ${code} code lines, ceiling ${ceiling}`] : [];
  });
}

/** Code lines removed and added between two trees, so that added - removed is the net change. */
export function churn(before, after) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'count-code-'));
  try {
    for (const [side, tree] of [['before', before], ['after', after]]) {
      fs.mkdirSync(path.join(temp, side));
      for (const [file, { code }] of tree.files) {
        const target = path.join(temp, side, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, code.map((line) => `${line}\n`).join(''));
      }
    }
    const diff = spawnSync(
      'git',
      ['diff', '--no-index', '--numstat', '--find-renames', '--minimal', '--no-ext-diff', 'before', 'after'],
      { cwd: temp, encoding: 'utf8' },
    );
    if (diff.status !== 0 && diff.status !== 1) {
      throw new Error(`git diff failed: ${diff.error?.message ?? diff.stderr}`);
    }
    const result = { removed: 0, added: 0 };
    for (const line of diff.stdout.split('\n').filter(Boolean)) {
      const [added, removed] = line.split('\t');
      result.added += Number(added);
      result.removed += Number(removed);
    }
    return result;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** The tree of a commit, or null when this clone does not have it (a shallow checkout). */
function readCommit(commit) {
  let archive;
  try {
    archive = execFileSync('git', ['archive', commit, 'src'], {
      cwd: REPO,
      maxBuffer: 2 ** 28,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'count-code-'));
  try {
    execFileSync('tar', ['-xf', '-'], { cwd: temp, input: archive });
    return readTree(temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function report(root) {
  const budget = readBudget();
  const now = readTree(root);
  const base = readCommit(budget.base.commit);
  const directories = byDirectory(now);
  const baseDirectories = base ? byDirectory(base) : {};

  const table = [
    ['directory', 'files', 'code', 'comment', 'blank', 'chars/line', budget.base.commit, 'ceiling'],
  ];
  const row = (name, counts, before, ceiling) => [
    name,
    counts.files,
    counts.code,
    counts.comment,
    counts.blank,
    charsPerLine(counts).toFixed(2),
    before,
    ceiling,
  ];
  for (const name of Object.keys({ ...baseDirectories, ...directories }).sort()) {
    const counts = directories[name] ?? sum([]);
    const before = base ? (baseDirectories[name]?.code ?? 0) : '-';
    table.push(row(name, counts, before, budget.ceilings[name] ?? 0));
  }
  const total = totals(now);
  table.push(row('total', total, base ? totals(base).code : '-', ''));

  const widths = table[0].map((_, column) => Math.max(...table.map((r) => String(r[column]).length)));
  for (const cells of table) {
    console.log(
      cells
        .map((cell, i) => (i ? String(cell).padStart(widths[i]) : String(cell).padEnd(widths[i])))
        .join('  '),
    );
  }

  const gap = total.code - budget.target;
  console.log(
    `\ntarget ${budget.target} code lines: ${gap > 0 ? `${gap} over` : `met, ${-gap} under`}`,
  );
  if (base) {
    const { removed, added } = churn(base, now);
    console.log(
      `since ${budget.base.commit}: removed ${removed}, added ${added}, net ${added - removed}`,
    );
  } else {
    console.log(`since ${budget.base.commit}: unknown, the commit is not in this clone`);
  }
  console.log(`generated files in src: ${now.generated.join(', ') || 'none'}`);
  console.log(`files in src not counted: ${now.uncounted.join(', ') || 'none'}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  report(path.resolve(process.argv[2] ?? REPO));
}
