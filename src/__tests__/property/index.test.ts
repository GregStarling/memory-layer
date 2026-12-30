/** docs/laws.json, docs/LAWS.md and the check that law-index.ts makes of them after a run. */
import fs from 'node:fs';
import path from 'node:path';
import { sourceFiles } from '../helpers/source-files.js';

import { describe, expect, it } from 'vitest';

import postgresConfig from '../../../vitest.postgres.config.js';
import {
  idsOf,
  naming,
  page,
  PAGE,
  pins,
  problems,
  readIndex,
  ROOT,
  testSources,
  updated,
  type Had,
  type LawIndex,
  type Ran,
} from './law-index.js';

const index = readIndex();
const range = (prefix: string, last: number) =>
  Array.from({ length: last }, (_, i) => `${prefix}${i + 1}`);
const MINED = [
  ...range('R', 19),
  ...range('E-L', 15),
  ...range('C-L', 13),
  ...range('P-L', 16),
  ...range('XC', 15),
];

describe('the index of laws', () => {
  it('has every mined law, with its words, its bugs and a property', () => {
    expect(index.laws.map(({ id }) => id).sort()).toEqual([...MINED].sort());
    for (const { id, law, bugs, properties } of index.laws) {
      expect(law, id).not.toBe('');
      expect(bugs.length, id).toBeGreaterThan(0);
      expect(properties.length, id).toBeGreaterThan(0);
    }
  });

  it('names tests that are there, and every test that names a counterexample', { timeout: 60_000 }, () => {
    for (const { properties } of index.laws) {
      for (const { file } of properties) {
        expect(fs.existsSync(path.join(ROOT, file)), file).toBe(true);
      }
    }
    const ids = new Set(index.laws.map(({ id }) => id));
    const sources = testSources();
    for (const { id, laws, owner, tests } of index.counterexamples) {
      expect(laws.every((law) => ids.has(law)) && owner !== '', id).toBe(true);
      expect(tests, id).toEqual(naming(id, sources));
    }
  });

  it('is printed as docs/LAWS.md', () => {
    expect(fs.readFileSync(PAGE, 'utf8')).toBe(page(index));
  });
});

describe('the check of a run', () => {
  // A file that both the whole suite and the job with a server run.
  const file = 'src/__tests__/property/a.test.ts';
  const held = { file, test: 'R1: a', in: ['memory', 'postgres'] };
  const small: LawIndex = {
    laws: [{ id: 'R1', law: 'a', bugs: ['b'], properties: [held] }],
    counterexamples: [],
  };
  const ran = (suite: string, test = 'R1: a'): Ran => ({
    file,
    test,
    name: `${suite} > ${test}`,
    skipped: false,
  });
  const skip = (one: Ran): Ran => ({ ...one, skipped: true });
  const [memory, postgres] = [ran('memory'), ran('postgres')];
  const without: Had = { server: false, due: () => true };
  const withServer: Had = { ...without, server: true };

  it('passes when every listed test ran, and skips a Postgres one where there is no server', () => {
    expect(problems(small, [memory, postgres], withServer)).toEqual([]);
    expect(problems(small, [memory, skip(postgres)], without)).toEqual([]);
    // A suite that leaves it out, and never claimed it.
    expect(problems(small, [memory, postgres, skip(ran('sqlite'))], withServer)).toEqual([]);
  });

  const unheld = { ...small, laws: [{ ...small.laws[0]!, properties: [] }] };
  it.each<[string, LawIndex, Ran[], Had, string]>([
    ['a law has no property', unheld, [], without, 'R1 has no property'],
    ['its property was skipped', small, [skip(memory), postgres], without, 'was skipped'],
    ['the server skips one', small, [memory, skip(postgres)], withServer, 'was skipped'],
    ['one suite no longer has it', small, [postgres], without, 'did not run: ' + file],
    ['its property is gone', small, [ran('memory', 'b')], without, 'did not run'],
    ['its file did not run', small, [], without, 'did not run'],
    ['a new test is unlisted', small, [memory, ran('memory', 'R1: new')], without, 'not listed'],
    ['a new one is skipped', small, [memory, skip(ran('memory', 'R1: n'))], without, 'is skipped'],
    ['a test names no law', small, [memory, ran('memory', 'R99: a')], without, 'no law'],
  ])('fails when %s', (_, listed, run, had, says) => {
    expect(problems(listed, run, had).join('\n')).toContain(says);
  });

  it('never excuses or drops a test because it was skipped', () => {
    const run = [skip(memory), skip(postgres)];
    const after = updated(small, run, without, []);
    expect(after.laws[0]!.properties).toEqual([held]);
    expect(problems(after, run, without).join()).toContain('"memory > R1: a"');
    const newer = [memory, postgres, skip(ran('memory', 'R1: n')), skip(ran('postgres', 'R1: p'))];
    const taken = updated(small, newer, without, []).laws[0]!.properties;
    expect(taken.map(({ test }) => test)).toEqual(['R1: a', 'R1: p']);
  });

  it('excuses no test that the job with a server does not run', () => {
    const elsewhere = 'src/__tests__/context.test.ts';
    const there = { ...skip(postgres), file: elsewhere };
    const listed = updated(small, [{ ...there, skipped: false }], without, []);
    expect(problems(listed, [there], without)).toHaveLength(1);
  });

  it('judges a part of the suite only by the files that ran', () => {
    expect(problems(small, [], { server: false, due: () => false })).toEqual([]);
  });

  it('takes tests from a run, keeps what was listed by hand, and counts pins apart', () => {
    const byHand = { file, test: 'a suite of another kind' };
    const elsewhere = { file: 'src/__tests__/b.test.ts', test: 'R1: b', in: ['memory'] };
    const before: LawIndex = {
      laws: [{ ...small.laws[0]!, properties: [held, byHand, elsewhere] }],
      counterexamples: [{ id: 'T-1', laws: ['R1'], owner: 'x', tests: [] }],
    };
    const run = [
      ran('memory', 'R1 is broken: b (some-task)'),
      ran('experience', 'R1 is broken: c'),
      ran('memory > a suite of another kind', 'one'),
    ];
    const had: Had = { server: false, due: (name) => name === file };
    const sources: Array<[string, string]> = [
      [file, 'T-1: a'],
      ['src/c.test.ts', 'T-14 XT-1'],
    ];
    const after = updated(before, run, had, sources);
    expect(after.laws[0]!.properties).toEqual([
      elsewhere,
      byHand,
      { file, test: 'R1 is broken: b (some-task)', in: ['memory'], owner: 'some-task' },
      { file, test: 'R1 is broken: c', in: ['experience'], owner: '?', compiler: true },
    ]);
    expect(after.counterexamples[0]!.tests).toEqual([file]);
    expect(pins(after)).toEqual({ memory: 1, compiler: 1 });
    expect(idsOf('E-L2 C-L6 R7: x')).toEqual(['E-L2', 'C-L6', 'R7']);
  });

  it('is made by the job with a server too', () => {
    expect(postgresConfig.test!.reporters).toContain('./src/__tests__/property/law-index.ts');
  });
});

/** Suites that wait for a Postgres server. */
const needsPostgres = /POSTGRES_TEST_URL|POSTGRES_ENABLED|openPostgres\(/;

const unlisted = (listed: readonly string[], suites: ReadonlyArray<[string, string]>): string[] =>
  suites
    .filter(([, source]) => needsPostgres.test(source))
    .map(([file]) => file)
    .filter((file) => !listed.some((entry) => file === entry || path.matchesGlob(file, entry)));

describe('the gates', () => {
  // It reads every suite, which takes a while on a busy machine.
  const gate = 'E-L15 C-L13 P-L16: every suite that waits for a database server is one the job with one runs';
  it(gate, { timeout: 60_000 }, () => {
    const suites = sourceFiles(ROOT, '.test.ts')
      .filter((file) => file.startsWith('src/__tests__/'))
      .map((file): [string, string] => [file, fs.readFileSync(path.join(ROOT, file), 'utf8')]);
    const listed = postgresConfig.test!.include!;
    expect(unlisted(listed, suites)).toEqual([]);
    // Left out of the list, a suite is found.
    expect(unlisted([], suites).length).toBeGreaterThan(5);
  });
});
