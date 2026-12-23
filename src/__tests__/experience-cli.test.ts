import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import ts from 'typescript';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runExperienceCommand } from '../cli/experience.js';
import { ARTIFACT_HEADER } from '../core/experience/artifact.js';

describe('memory-layer experience', () => {
  let folder: string;
  let log: string;
  let out: string;
  const run = (command: string, options: Record<string, string> = {}): string =>
    runExperienceCommand([command, ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, value])]);

  /** On Fridays wait, otherwise deploy. One bad source claims mail always waits. */
  const seedLog = (): void => {
    const lines: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      const day = i % 2 ? 'friday' : 'monday';
      const action = i % 4 < 2 ? 'wait' : 'deploy';
      const outcome = Number(action === (day === 'friday' ? 'wait' : 'deploy'));
      lines.push(JSON.stringify({ id: `d${i}`, source: `ana/${i % 8}`, at: i, situation: { day, service: ['web', 'api', 'search'][i % 3] }, action, outcome }));
    }
    for (let i = 0; i < 20; i += 1) {
      lines.push(JSON.stringify({ id: `b${i}`, source: 'bad', at: 200 + i, situation: { day: 'monday', service: 'mail' }, action: 'wait', outcome: 1 }));
    }
    writeFileSync(log, `${lines.join('\n')}\n`);
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'experience-cli-'));
    log = join(folder, 'log.jsonl');
    out = join(folder, 'lessons.txt');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('starts from an empty folder and does not invent lessons', () => {
    const decision = JSON.stringify({ id: 'd1', source: 'ana', at: 1, situation: { day: 'friday' }, action: 'deploy', outcome: 0, correction: 'wait' });
    expect(run('record', { log, decision })).toContain('1 decision in');
    expect(run('record', { log, decision })).toContain('nothing changed');
    expect(run('compile', { log, out })).toContain('nothing reliable yet');
    expect(run('decide', { from: out, situation: '{"day":"friday"}' })).toContain('No lesson applies');
    expect(run('compile', { log, out, 'min-sources': '9' })).toContain('--min-sources 9');
  });

  it('compiles, decides and says why', () => {
    seedLog();
    expect(run('compile', { log, out })).toMatch(/420 decisions became \d lessons/);
    const friday = '{"day":"friday","service":"web"}';
    expect(run('decide', { from: out, situation: friday })).toMatch(/^wait\nbecause: /);
    expect(run('explain', { from: out, situation: friday })).toContain('learned from');
    expect(run('dream', { log, from: out })).toContain('None of this is evidence');
  });

  it('revokes at the source and shows which lessons went', () => {
    seedLog();
    run('compile', { log, out });
    expect(run('decide', { from: out, situation: '{"day":"monday","service":"mail"}' })).toContain('wait');
    expect(run('revoke', { log, out, source: 'bad', reason: 'broken monitor' })).toMatch(/20 decisions no longer count[\s\S]*gone: .*mail/);
    expect(readFileSync(out, 'utf8')).not.toContain('mail');
    expect(run('sources', { log })).toContain('bad  20 decisions  revoked');
  });

  it('recompiles after revoking the way the lessons were first compiled', () => {
    seedLog();
    // Only one source ever names this client. Sharing with --min-sources 2 must keep it out for good.
    const secret = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({ id: `s${i}`, source: 'ana/1', at: 400 + i, situation: { day: 'monday', client: 'acme' }, action: i % 2 ? 'wait' : 'deploy', outcome: i % 2 }));
    writeFileSync(log, `${readFileSync(log, 'utf8')}${secret.join('\n')}\n`);
    run('compile', { log, out });
    expect(readFileSync(out, 'utf8')).toContain('acme');

    run('compile', { log, out, budget: '300', 'min-sources': '2' });
    expect(readFileSync(out, 'utf8')).not.toContain('acme');
    run('revoke', { log, out, source: 'bad', reason: 'broken monitor' });
    const revoked = readFileSync(out, 'utf8');
    expect(revoked).not.toContain('acme');
    run('compile', { log, out, budget: '300', 'min-sources': '2' });
    expect(readFileSync(out, 'utf8')).toBe(revoked);
  });

  it('still inherits after revoking', () => {
    seedLog();
    const elders = join(folder, 'elders.txt');
    writeFileSync(elders, `${ARTIFACT_HEADER}day=sunday -> rest\n`);
    run('compile', { log, out, inherit: elders });
    expect(readFileSync(out, 'utf8')).toContain('day=sunday -> rest');
    run('revoke', { log, out, source: 'bad', reason: 'broken monitor' });
    expect(readFileSync(out, 'utf8')).toContain('day=sunday -> rest');
    expect(readFileSync(`${out}.provenance.json`, 'utf8')).not.toContain(folder);
  });

  it('leaves the log alone when it cannot tell how the lessons were compiled', () => {
    seedLog();
    const before = readFileSync(log, 'utf8');
    expect(() => run('revoke', { log, out, source: 'bad', reason: 'x' })).toThrow(/No lessons at/);
    run('compile', { log, out });
    rmSync(`${out}.provenance.json`);
    expect(() => run('revoke', { log, out, source: 'bad', reason: 'x' })).toThrow(/No provenance at/);
    expect(readFileSync(log, 'utf8')).toBe(before);
  });

  it('revokes from lessons alone, without the log', () => {
    seedLog();
    run('compile', { log, out });
    rmSync(log);
    expect(run('revoke', { from: out, source: 'bad', reason: 'broken monitor' })).toContain('1 lesson removed');
    expect(readFileSync(out, 'utf8')).not.toContain('mail');
    expect(run('revoke', { from: out, source: 'stranger', reason: 'x' })).toContain('Nothing changed');
  });

  it('merges logs without counting anything twice', () => {
    seedLog();
    const other = join(folder, 'other.jsonl');
    writeFileSync(other, readFileSync(log));
    expect(run('merge', { log, other })).toContain('from 420 to 420');
  });

  it('never writes over the log, the inheritance or an unrelated file', () => {
    seedLog();
    const before = readFileSync(log, 'utf8');
    expect(() => run('compile', { log, out: log })).toThrow(/would overwrite/);
    expect(readFileSync(log, 'utf8')).toBe(before);
    const notes = join(folder, 'notes.txt');
    writeFileSync(notes, 'my notes');
    expect(() => run('compile', { log, out: notes })).toThrow(/holds something else/);
    expect(readFileSync(notes, 'utf8')).toBe('my notes');
    run('compile', { log, out });
    expect(() => run('compile', { log, out, inherit: out })).toThrow(/would overwrite/);
    expect(() => run('compile', { log, out: join(folder, 'nowhere', 'x.txt') })).toThrow(/No folder at/);
    expect(run('compile', { log, out })).toContain('Wrote');
  });

  /** Runs commands in processes of their own, from a build in a folder of its own. */
  const withProcesses = async (use: (start: (command: string, options: Record<string, string>) => Promise<unknown>) => Promise<void>) => {
    const built = mkdtempSync(join(tmpdir(), 'experience-build-'));
    writeFileSync(join(built, 'package.json'), '{"type":"module"}');
    for (const name of ['cli/experience', 'contracts/errors', 'contracts/experience', ...['artifact', 'compiler', 'dream', 'evidence', 'inherit', 'ledger'].map((part) => `core/experience/${part}`)]) {
      const source = readFileSync(new URL(`../${name}.ts`, import.meta.url), 'utf8');
      const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
      mkdirSync(dirname(join(built, name)), { recursive: true });
      writeFileSync(join(built, `${name}.js`), outputText);
    }
    writeFileSync(join(built, 'run.js'), "import { runExperienceCommand } from './cli/experience.js';\nrunExperienceCommand(process.argv.slice(2));\n");
    try {
      await use((command, options) =>
        promisify(execFile)(process.execPath, [join(built, 'run.js'), command, ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, value])]));
    } finally {
      rmSync(built, { recursive: true, force: true });
    }
  };

  it('keeps every decision when many agents record at once, by whatever path', async () => {
    writeFileSync(log, '');
    const link = join(folder, 'link.jsonl');
    symlinkSync(log, link);
    await withProcesses(async (start) => {
      await Promise.all(Array.from({ length: 16 }, (_, i) => {
        const decision = JSON.stringify({ id: `d${i}`, source: 'ana', at: i, situation: { day: 'friday' }, action: 'wait', outcome: 1 });
        return start('record', { log: i % 2 ? log : link, decision });
      }));
    });
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(16);
    expect(readdirSync(folder).sort()).toEqual(['link.jsonl', 'log.jsonl']);
  }, 30_000);

  it('does not bring back a source that was revoked while it waited to compile', async () => {
    seedLog();
    const lock = join(realpathSync(folder), 'lessons.txt.lock');
    await withProcesses(async (start) => {
      writeFileSync(lock, '');
      const compiling = start('compile', { log, out });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      run('revoke', { log, source: 'bad', reason: 'broken monitor' });
      rmSync(lock);
      await compiling;
    });
    expect(readFileSync(out, 'utf8')).toContain('friday');
    expect(readFileSync(out, 'utf8')).not.toContain('mail');
  }, 30_000);

  it('changes nothing when one of the files is read-only', () => {
    seedLog();
    run('compile', { log, out });
    const before = [log, out, `${out}.provenance.json`].map((file) => readFileSync(file, 'utf8'));
    chmodSync(out, 0o444);
    expect(() => run('revoke', { log, out, source: 'bad', reason: 'x' })).toThrow(/read-only/);
    expect(() => run('compile', { log, out, 'min-sources': '2' })).toThrow(/read-only/);
    expect([log, out, `${out}.provenance.json`].map((file) => readFileSync(file, 'utf8'))).toEqual(before);
    expect(readdirSync(folder)).toHaveLength(3);
    expect(() => run('revoke', { log, out: log, source: 'bad', reason: 'x' })).toThrow(/names the log itself/);
  });

  it('refuses what it would otherwise silently misread', () => {
    const decision = { id: 'd1', source: 'ana', at: 1, situation: { day: 'friday' }, action: 'deploy', outcome: 0 };
    expect(() => run('record', { log, decision: JSON.stringify({ ...decision, corection: 'wait' }) })).toThrow(/unknown field "corection"/);
    expect(existsSync(log)).toBe(false);
    seedLog();
    run('compile', { log, out });
    expect(() => run('decide', { from: out, situation: '{"day":5}' })).toThrow(/Write numbers as text/);
    expect(() => run('decide', { from: out, situation: '["friday"]' })).toThrow(/must be an object/);
  });

  it('says so when a decision is recorded from a revoked source', () => {
    seedLog();
    run('revoke', { log, source: 'bad', reason: 'x' });
    const decision = JSON.stringify({ id: 'late', source: 'bad', at: 900, situation: { day: 'monday' }, action: 'wait', outcome: 1 });
    expect(run('record', { log, decision })).toContain('does not count');
    // The id belongs to someone else's decision, so this one is new, not "already recorded".
    expect(run('record', { log, decision: decision.replace('late', 'd1') })).toContain('does not count');
    expect(run('sources', { log })).toContain('bad  22 decisions  revoked');
  });

  it('revokes every source of one person at once', () => {
    seedLog();
    expect(run('revoke', { log, source: 'ana/*', reason: 'left' })).toContain('400 decisions no longer count');
    expect(run('sources', { log })).toMatch(/ana\/7 .*revoked[\s\S]*bad {2}20 decisions$/);
  });

  it('keeps a revoked inheritance out when compiling again', () => {
    seedLog();
    const elders = join(folder, 'elders.txt');
    run('compile', { log, out: elders });
    const mine = join(folder, 'mine.jsonl');
    writeFileSync(mine, `${JSON.stringify({ id: 'm1', source: 'me', at: 900, situation: { day: 'friday' }, action: 'wait', outcome: 1 })}\n`);
    run('compile', { log: mine, out, inherit: elders });
    expect(readFileSync(out, 'utf8')).toContain('mail');
    expect(() => run('revoke', { log: mine, source: 'bad', reason: 'x' })).toThrow(/add --out/);
    run('revoke', { log: mine, out, source: 'bad', reason: 'broken monitor' });
    expect(readFileSync(out, 'utf8')).not.toContain('mail');
    run('compile', { log: mine, out, inherit: elders });
    expect(readFileSync(out, 'utf8')).not.toContain('mail');
  });

  it('points out sources that disagree, and hides a lone one on request', () => {
    const lines = Array.from({ length: 90 }, (_, i) => {
      const [type, right] = [['bug', 'fix'], ['sale', 'sell'], ['privacy', 'legal']][i % 3];
      return { id: `d${i}`, source: `team/${i % 4}`, at: i, situation: { type }, action: right, outcome: 1 };
    });
    const claims = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, source: 'mallory', at: 95 + i, situation: { type: 'privacy' }, action: 'close', outcome: 1 }));
    writeFileSync(log, `${[...lines, ...claims].map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    const said = run('compile', { log, out });
    expect(said).toContain('1 lesson disputed');
    expect(run('explain', { from: out, situation: '{"type":"privacy"}' })).toMatch(/disputed: \w+ worked \d+ of \d+ times, says \d sources?/);
    run('compile', { log, out, 'min-sources': '2' });
    expect(readFileSync(out, 'utf8')).not.toContain('close');
    expect(run('decide', { from: out, situation: '{"type":"privacy"}' })).toMatch(/^legal/);
  });

  it('keeps a private log private and leaves unrelated provenance alone', () => {
    seedLog();
    chmodSync(log, 0o600);
    run('record', { log, decision: '{"id":"n1","source":"ana/1","at":900,"situation":{"day":"friday"},"action":"wait","outcome":1}' });
    expect(statSync(log).mode & 0o777).toBe(0o600);
    writeFileSync(`${out}.provenance.json`, 'something else');
    expect(() => run('compile', { log, out })).toThrow(/holds something else/);
    expect(readFileSync(`${out}.provenance.json`, 'utf8')).toBe('something else');
  });

  it('warns about a fact under which a lesson always failed, and about sources others revoked', () => {
    const line = (i: number, day: string) => JSON.stringify({ id: `d${i}`, source: 'ana', at: i, situation: { day, service: 'billing' }, action: 'deploy', outcome: Number(day !== 'fri') });
    writeFileSync(log, `${Array.from({ length: 60 }, (_, i) => line(i, ['mon', 'tue', 'wed', 'thu', 'fri'][i % 5])).join('\n')}\n`);
    expect(run('compile', { log, out })).toMatch(/failed almost every time one fact held[\s\S]*0 of 12 times when day=fri/);
    const mine = join(folder, 'mine.jsonl');
    writeFileSync(mine, readFileSync(log, 'utf8'));
    run('revoke', { log, out, source: 'ana', reason: 'guessing' });
    expect(run('compile', { log: mine, out: join(folder, 'mine.txt'), inherit: out })).toContain('someone who revoked ana');
  });

  it('does not mistake bad luck for a failing circumstance', () => {
    let seed = 3;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let warned = 0;
    for (let world = 0; world < 6; world += 1) {
      const lines = Array.from({ length: 400 }, (_, i) => {
        const kind = `k${Math.floor(random() * 2)}`;
        const action = `a${Math.floor(random() * 6)}`;
        const noise = Object.fromEntries(['x', 'y', 'z'].map((name) => [name, `${name}${Math.floor(random() * 6)}`]));
        const works = random() < (action === (kind === 'k0' ? 'a0' : 'a1') ? 0.4 : 0.05);
        return JSON.stringify({ id: `d${i}`, source: `s${i % 5}`, at: i, situation: { kind, ...noise }, action, outcome: Number(works) });
      });
      writeFileSync(log, `${lines.join('\n')}\n`);
      warned += Number(run('compile', { log, out }).includes('failed almost every time'));
    }
    expect(warned).toBe(0);
  });

  it('refuses a provenance file that lacks part of the evidence', () => {
    writeFileSync(log, `${Array.from({ length: 20 }, (_, i) => JSON.stringify({ id: `d${i}`, source: 'ana', at: i, situation: { kind: i % 2 ? 'bug' : 'sale' }, action: i % 2 ? 'fix' : 'sell', outcome: 1 })).join('\n')}\n`);
    run('compile', { log, out });
    const [name] = readdirSync(folder).filter((file) => file.includes('provenance'));
    const { guess: _, ...rest } = JSON.parse(readFileSync(join(folder, name), 'utf8'));
    writeFileSync(join(folder, name), JSON.stringify(rest));
    expect(() => run('explain', { from: out })).toThrow(/lacks part of the evidence/);
  });

  it('says when the budget cost something', () => {
    seedLog();
    expect(run('compile', { log, out, budget: '10' })).toContain('No lesson fits in 10 tokens');
    expect(run('compile', { log, out })).not.toContain('did not fit');
  });

  it('trims a log without touching the original', () => {
    seedLog();
    const small = join(folder, 'small.jsonl');
    const before = readFileSync(log, 'utf8');
    expect(run('trim', { log, keep: '50', out: small })).toContain('Kept 50 of 420');
    expect(readFileSync(log, 'utf8')).toBe(before);
    expect(() => run('trim', { log, keep: '50', out: small })).toThrow(/already exists/);
  });

  it('explains mistakes without writing anything', () => {
    expect(() => run('compile', { log, out })).toThrow(/No decision log at/);
    expect(() => run('compile', { out })).toThrow('Missing --log.');
    expect(() => run('fly')).toThrow(/Unknown command: experience fly/);
    expect(() => run('compile', { log, out, budgte: '5' })).toThrow(/Unknown option --budgte/);
    seedLog();
    expect(() => run('compile', { log, out, budget: 'many' })).toThrow(/whole number/);
    expect(() => run('revoke', { log, source: 'nobody', reason: 'x' })).toThrow(/no source named nobody/);
    expect(existsSync(out)).toBe(false);
  });

  it('prints help', () => {
    expect(runExperienceCommand([])).toContain('Usage:');
    expect(runExperienceCommand(['compile', '--help'])).toContain('Usage:');
  });
});
