/**
 * The pages that a new user reads: every block of code on them runs and prints what the page says it
 * prints, their links lead somewhere, and the upgrade guide names every change.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import * as library from '../index.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** What the blocks may import. */
const MODULES = {
  'ai-memory-layer': library,
  'better-sqlite3': { default: Database },
};
const AsyncFunction = (async () => {}).constructor as FunctionConstructor;

const blocksOf = (page: string) =>
  [...page.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map(([, language, body]) => ({
    language,
    body: body.trimEnd(),
  }));

const asScript = (code: string): string =>
  code
    .replace(/^import (\{[^}]+\}) from '([^']+)';$/gm, "const $1 = modules['$2'];")
    .replace(/^import (\w+) from '([^']+)';$/gm, "const $1 = modules['$2'].default;");

/** Runs the blocks as one program and gives what each of them printed. */
async function run(blocks: string[], argv: string[] = []): Promise<string[]> {
  const printed: string[][] = [];
  const console = {
    log: (...values: unknown[]) => printed.at(-1)!.push(format(...values)),
  };
  const program = blocks.map((code) => `step();\n${asScript(code)}`).join('\n');
  await new AsyncFunction('modules', 'console', 'step', 'process', program)(
    MODULES,
    console,
    () => printed.push([]),
    { argv: ['node', 'page', ...argv] },
  );
  return printed.map((lines) => lines.join('\n').trimEnd());
}

async function inAFolder<T>(work: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-'));
  process.chdir(folder);
  try {
    return await work();
  } finally {
    process.chdir(before);
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

describe.each(['README.md', 'docs/BELIEF.md'])('%s', (file) => {
  // The standalone callback example is also executed by callbacks.test.ts.
  // Run its code in a separate scope to avoid reusing the first example's store.
  const blocks = blocksOf(read(file)).map((block) => {
    if (block.language !== 'typescript') return block;
    return { language: 'js', body: '{\n' + block.body + '\nawait memory.close();\n}' };
  });

  it('has no block that is neither run nor the output of one', () => {
    expect(blocks.filter(({ language }) => language !== 'js' && language !== 'text')).toEqual([]);
  });

  it('prints what it says it prints', () =>
    inAFolder(async () => {
      const code: string[] = [];
      const says: string[] = [];
      for (const { language, body } of blocks) {
        if (language === 'js') says[code.push(body) - 1] = '';
        else says[code.length - 1] = body;
      }
      expect(await run(code)).toEqual(says);
    }));
});

describe('docs/DEPLOYMENT.md', () => {
  it('erases a tenant and leaves the others whole', () =>
    inAFolder(async () => {
      const open = (tenant_id: string) =>
        library.createMemory({
          embeddingGenerator: false,
          adapter: 'sqlite',
          path: 'memory.db',
          scope: { tenant_id, system_id: 's', scope_id: 'c' },
        });
      for (const [tenant, city] of [
        ['acme', 'Zanzibar'],
        ['globex', 'Quetzaltenango'],
      ]) {
        const memory = open(tenant);
        await memory.processTurn('user', `The office is in ${city}.`, 'ann');
        const fact = await memory.learnFact(`The office is in ${city}.`, 'reference');
        await memory.belief.forget({ kind: 'fact', id: fact.id }, { reason: 'moved' });
        await memory.learnFact(`The warehouse is in ${city}.`, 'reference');
        await memory.createPlaybook({
          title: city,
          description: 'd',
          instructions: 'i',
        });
        await memory.close();
      }

      const [script] = blocksOf(read('docs/DEPLOYMENT.md')).filter(({ body }) =>
        body.includes("from 'better-sqlite3'"),
      );
      await run([script.body], ['memory.db', 'acme']);

      const bytes = fs.readFileSync('memory.db', 'latin1').toLowerCase();
      expect(bytes).not.toContain('zanzibar');
      expect(bytes).not.toContain('acme');
      const [gone, kept] = [open('acme'), open('globex')];
      expect((await gone.listKnowledge()).items).toEqual([]);
      expect((await kept.listKnowledge()).items.map(({ fact }) => fact)).toEqual([
        'The warehouse is in Quetzaltenango.',
      ]);
      expect((await kept.belief.verify()).wrong).toEqual([]);
      await expect(gone.learnFact('The office is in Rome.', 'reference')).resolves.toBeTruthy();
      await gone.close();
      await kept.close();
    }));
});

const PAGES = [
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  ...fs
    .readdirSync(path.join(ROOT, 'docs'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.md'))
    .map((file) => path.join('docs', file)),
];

/** The name under which a heading can be linked to, as GitHub makes it. */
const slug = (heading: string): string =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s/g, '-');

const prose = (page: string): string => page.replace(/^```[\s\S]*?^```$/gm, '');
const headings = (page: string): string[] =>
  [...prose(page).matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => slug(heading));

describe('the documents', () => {
  it('link only to what is there', () => {
    const broken = PAGES.flatMap((page) =>
      [...prose(read(page)).matchAll(/\]\(([^)\s]+)\)/g)]
        .map(([, link]) => link)
        .filter((link) => !/^[a-z]+:/.test(link))
        .filter((link) => {
          const [file, anchor] = link.split('#');
          const target = file ? path.join(path.dirname(page), file) : page;
          if (!fs.existsSync(path.join(ROOT, target))) return true;
          return anchor !== undefined && !headings(read(target)).includes(anchor);
        })
        .map((link) => `${page}: ${link}`),
    );
    expect(broken).toEqual([]);
  });

  it('name only scripts that package.json has', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: object };
    const named = PAGES.filter((page) => !/ROADMAP|REMEDIATION|CHANGELOG/.test(page)).flatMap(
      (page) => [...read(page).matchAll(/npm run ([\w:-]+)/g)].map(([, name]) => name),
    );
    expect(named.filter((name) => !(name in scripts))).toEqual([]);
  });

  it('list every change of behaviour in the upgrade guide', () => {
    const rows = [...read('docs/UPGRADING.md').matchAll(/^\| B(\d+) \|/gm)].map(([, n]) =>
      Number(n),
    );
    expect(rows).toEqual(Array.from({ length: 25 }, (_, at) => at + 1));
  });
});
