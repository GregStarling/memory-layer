/**
 * The index of the laws, docs/laws.json: each law, the bugs behind it and the tests that hold
 * it. A test holds the laws whose ids its title begins with; a test of another kind is listed
 * by hand. As a reporter, of the whole suite and of the job with a Postgres server, this fails
 * the run when a listed test was skipped or did not run, or one that names a law is not
 * listed. After tests were added, renamed or unpinned, `UPDATE_LAWS=1 npx vitest run` rewrites
 * the index and docs/LAWS.md.
 *
 * Only a test whose full name says Postgres may be skipped, and only where there is no server:
 * the job with one then has to run it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sourceFiles } from '../helpers/source-files.js';

import type { Reporter, TestModule, Vitest } from 'vitest/node';

import postgresConfig from '../../../vitest.postgres.config.js';

export interface Held {
  file: string;
  /** The title of the test, or for one listed by hand a part of its full name. */
  test: string;
  /** The suites it has to run in, one for each store. Not for a test listed by hand. */
  in?: string[];
  /** Set while the law does not hold: the task that owns the fix, or `?`. */
  owner?: string;
  /** Of a pin, whether it is about the Experience Compiler. */
  compiler?: true;
}

export interface LawEntry {
  id: string;
  law: string;
  bugs: string[];
  properties: Held[];
}

/** A case that was reproduced against 5.1.0, and where it is a test today. */
export interface Counterexample {
  id: string;
  laws: string[];
  owner: string;
  tests: string[];
}

export interface LawIndex {
  laws: LawEntry[];
  counterexamples: Counterexample[];
}

export const ROOT = path.resolve(import.meta.dirname, '../../..');
export const INDEX = path.join(ROOT, 'docs/laws.json');
export const PAGE = path.join(ROOT, 'docs/LAWS.md');

export const readIndex = (): LawIndex => JSON.parse(fs.readFileSync(INDEX, 'utf8')) as LawIndex;

const ID = '(?:[ECP]-L|R|XC)\\d+';
const TITLE = new RegExp(`^(${ID}(?: ${ID})*)(?::| is broken:)`);

/** The laws that a test names, if its title begins with them. */
export const idsOf = (title: string): string[] => TITLE.exec(title)?.[1]!.split(' ') ?? [];

export interface Ran {
  file: string;
  test: string;
  /** With the names of the suites around it. */
  name: string;
  skipped: boolean;
}

const byTitle = (held: Held): boolean => idsOf(held.test).length > 0;

const matches = (held: Held, ran: Ran): boolean =>
  ran.file === held.file &&
  (byTitle(held) ? ran.test === held.test : ran.name.includes(held.test));

/** The suites around a test, by name. */
const suiteOf = ({ test, name }: Ran): string => name.slice(0, -test.length - ' > '.length);

const globbed = (file: string, patterns: readonly string[]): boolean =>
  patterns.some((pattern) => file === pattern || path.matchesGlob(file, pattern));

/** What a run had: a Postgres server, and the files that it had to run. */
export interface Had {
  server: boolean;
  due(file: string): boolean;
}

/** Whether it may be skipped: it waits for a server, and the job with one runs it. */
const waits = ({ file, name }: Ran, { server }: Had): boolean =>
  !server && /postgres/i.test(name) && globbed(file, postgresConfig.test!.include!);

/** What is wrong with the index after a run. */
export function problems(index: LawIndex, run: readonly Ran[], had: Had): string[] {
  const { laws } = index;
  const found = new Set<string>();
  const ranOrWaits = (tests: readonly Ran[]) =>
    tests.some((ran) => !ran.skipped || waits(ran, had));
  for (const { id, properties } of laws) {
    if (properties.length === 0) found.add(`${id} has no property`);
    for (const held of properties) {
      if (!had.due(held.file)) continue;
      const tests = run.filter((ran) => matches(held, ran));
      const fail = (how: string, suite = '') =>
        found.add(`${id}: its property ${how}: ${held.file} "${suite}${held.test}"`);
      if (tests.length === 0) fail('did not run');
      else if (!held.in) {
        if (!tests.every((ran) => ranOrWaits([ran]))) fail('was skipped');
      } else {
        for (const suite of held.in) {
          const there = tests.filter((ran) => suiteOf(ran) === suite);
          if (!ranOrWaits(there)) fail(there.length ? 'was skipped' : 'did not run', `${suite} > `);
        }
      }
    }
  }
  for (const ran of run) {
    for (const id of idsOf(ran.test)) {
      const entry = laws.find((law) => law.id === id);
      if (!entry) {
        found.add(`${ran.file} names ${id}, which is no law of the index`);
        continue;
      }
      const held = entry.properties.filter((one) => matches(one, ran));
      if (held.some((one) => !one.in || one.in.includes(suiteOf(ran)))) continue;
      // A suite that never runs it claims nothing; a test that nowhere runs does.
      if (!ran.skipped) found.add(`${id}: not listed: ${ran.file} "${ran.name}"`);
      else if (held.length === 0) {
        found.add(`${id}: a new test is skipped: ${ran.file} "${ran.name}"`);
      }
    }
  }
  return [...found];
}

/** The test files that name a counterexample. */
export const naming = (id: string, sources: ReadonlyArray<[string, string]>): string[] => {
  const whole = new RegExp(`(?<![\\w-])${id}(?![\\w-])`);
  return sources.filter(([, source]) => whole.test(source)).map(([file]) => file);
};

/** Every test file and what is in it, but the tests of the index, which name cases at will. */
export const testSources = (): Array<[string, string]> =>
  sourceFiles(ROOT, '.test.ts')
    .filter((file) => !file.endsWith('property/index.test.ts'))
    .map((file) => [file, fs.readFileSync(path.join(ROOT, file), 'utf8')]);

/**
 * The index with the tests of a run in the place of those listed by their titles. A test that
 * was skipped is taken in only if it waits for a server, and one listed before stays listed,
 * so that skipping a test never takes it out of the index or excuses it.
 */
export function updated(
  index: LawIndex,
  run: readonly Ran[],
  had: Had,
  sources: ReadonlyArray<[string, string]>,
): LawIndex {
  const laws = index.laws.map((law) => {
    const kept = law.properties.filter((held) => !byTitle(held) || !had.due(held.file));
    const titled = new Map<string, Held>();
    for (const ran of run) {
      const { file, test, name } = ran;
      if (!had.due(file) || !idsOf(test).includes(law.id)) continue;
      const before = law.properties.find((held) => held.file === file && held.test === test);
      const suite = suiteOf(ran);
      if (ran.skipped && !before?.in?.includes(suite) && !waits(ran, had)) continue;
      const key = `${file} ${test}`;
      const owner = before?.owner ?? /\(([a-z0-9-]+)\)$/.exec(test)?.[1] ?? '?';
      const isPin = test.includes(' is broken:');
      const held = titled.get(key) ?? {
        file,
        test,
        in: [],
        ...(isPin && { owner }),
        ...(isPin && name.startsWith('experience') && { compiler: true }),
      };
      titled.set(key, { ...held, in: [...new Set([...held.in!, suite])].sort() });
    }
    const order = (held: Held) => `${held.owner ? 1 : 0} ${held.file} ${held.test}`;
    const properties = [...kept, ...titled.values()].sort((a, b) => (order(a) < order(b) ? -1 : 1));
    return { ...law, properties };
  });
  const counterexamples = index.counterexamples.map((one) => ({
    ...one,
    tests: naming(one.id, sources),
  }));
  return { laws, counterexamples };
}

/** How many tests pin a law as broken, the Experience Compiler's apart. */
export function pins({ laws }: LawIndex): { memory: number; compiler: number } {
  const all = new Map<string, Held>();
  for (const held of laws.flatMap((law) => law.properties)) {
    if (held.owner) all.set(`${held.file} ${held.test}`, held);
  }
  const compiler = [...all.values()].filter((held) => held.compiler).length;
  return { memory: all.size - compiler, compiler };
}

/** docs/LAWS.md. */
export function page(index: LawIndex): string {
  const { memory, compiler } = pins(index);
  const test = ({ file, test, in: suites = [] }: Held) => {
    const server =
      suites.length > 0 && suites.every((suite) => /postgres/i.test(`${suite} ${test}`));
    const where = server ? 'needs Postgres' : suites.length > 1 ? `in ${suites.join('; ')}` : '';
    return `\`${path.basename(file)}\`: ${test}${where && ` (${where})`}`;
  };
  const unheld = index.laws.filter(({ properties }) => properties.every(({ owner }) => owner));
  const laws = index.laws.map(({ id, law, bugs, properties }) => {
    const holds = properties.filter(({ owner }) => !owner);
    const broken = properties.filter(({ owner }) => owner);
    return [
      `## ${id}`,
      '',
      law,
      '',
      ...(holds.length > 0 ? ['Held by:', ''] : ['Held by nothing yet.']),
      ...holds.map((held) => `- ${test(held)}`),
      ...(broken.length > 0 ? ['', 'Broken today:', ''] : []),
      // A pin of a gap says its owner in its title already.
      ...broken.map(
        (held) => `- ${test(held).replace(` (${held.owner})`, '')} (owner: ${held.owner})`,
      ),
      '',
      'Bugs behind it:',
      '',
      ...bugs.map((bug) => `- ${bug}`),
      '',
    ].join('\n');
  });
  const cases = index.counterexamples.map(({ id, laws, owner, tests }) => {
    const files = tests.map((file) => `\`${file}\``).join(' ');
    return `| ${id} | ${laws.join(' ')} | ${owner} | ${files || 'not yet'} |`;
  });
  return [
    '# Laws',
    '',
    'Generated from `laws.json` by `src/__tests__/property/law-index.ts`; do not edit.',
    'Each law was read out of bugs that this project once had, and names the tests that hold it.',
    'The whole suite fails when one of them is skipped or does not run. The job with a Postgres',
    'server makes the same check of what it runs.',
    '',
    `Laws: ${index.laws.length}. Tests that pin a law as broken: ${memory} in manager and storage,`,
    `${compiler} in the Experience Compiler.`,
    `Laws that only such a test speaks of, so that nothing holds them yet: ${
      unheld.map(({ id }) => id).join(', ') || 'none'
    }.`,
    '',
    ...laws,
    '# Counterexamples',
    '',
    `Cases reproduced against 5.1.0: ${index.counterexamples.length}. A test in the repository`,
    `names ${index.counterexamples.filter(({ tests }) => tests.length > 0).length} of them today.`,
    'The law is the one that a case breaks.',
    '',
    '| Case | Law | Owner | Test |',
    '|---|---|---|---|',
    ...cases,
    '',
  ].join('\n');
}

export default class LawReporter implements Reporter {
  private vitest!: Vitest;

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
  }

  async onTestRunEnd(modules: ReadonlyArray<TestModule>, _errors: unknown, reason: string) {
    // A run that was told to leave tests out says nothing about the index.
    if (reason === 'interrupted' || this.vitest.config.testNamePattern) return;
    const run = modules.flatMap((module) =>
      [...module.children.allTests()].map((test) => ({
        file: path.relative(ROOT, module.moduleId),
        test: test.name,
        name: test.fullName,
        skipped: test.result().state === 'skipped',
      })),
    );
    const whole = modules.length === (await this.vitest.globTestSpecifications()).length;
    const files = new Set(modules.map((module) => path.relative(ROOT, module.moduleId)));
    const had: Had = {
      server: !!process.env.POSTGRES_TEST_URL,
      due: whole ? (file) => globbed(file, this.vitest.config.include) : (file) => files.has(file),
    };
    let index = readIndex();
    if (process.env.UPDATE_LAWS && whole) {
      index = updated(index, run, had, testSources());
      fs.writeFileSync(INDEX, `${JSON.stringify(index, null, 2)}\n`);
      fs.writeFileSync(PAGE, page(index));
    }
    const found = problems(index, run, had);
    if (found.length === 0) return;
    this.vitest.logger.error(
      [
        '\nThe index of laws (docs/laws.json) does not match the run:',
        ...found.map((line) => `  ${line}`),
        'After a deliberate change: UPDATE_LAWS=1 npx vitest run\n',
      ].join('\n'),
    );
    process.exitCode = 1;
  }
}
