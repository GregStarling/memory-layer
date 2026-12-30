import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runExperienceCommand } from '../../cli/experience.js';
import type { NewLivedDecision } from '../../contracts/experience.js';
import { compileExperience, countRetellingsOnce } from '../../core/experience/compiler.js';
import { total } from '../../core/experience/evidence.js';
import { revokeInherited } from '../../core/experience/inherit.js';
import { createExperienceLedger, parseExperienceLedger } from '../../core/experience/ledger.js';

const ledgerOf = (decisions: NewLivedDecision[]) => {
  const ledger = createExperienceLedger();
  ledger.observe(decisions);
  return ledger;
};

/** On Fridays wait, on Mondays ship, as one source saw it. */
const lived = Array.from({ length: 40 }, (_, i): NewLivedDecision => ({
  id: `k${i}`, source: 'agent-a', at: i, situation: { day: i % 2 ? 'fri' : 'mon' }, action: i % 2 ? 'wait' : 'ship', outcome: 1,
}));

describe('experience counterexamples', () => {
  const shared = (decisions: NewLivedDecision[]) =>
    compileExperience(ledgerOf(decisions).lived(), { minSources: 2 }).artifact.text;
  const copy = (source: string, decisions = lived) => decisions.map((d) => ({ ...d, id: `${source}/${d.id}`, source }));
  /** The same life, lived by someone else at other times. */
  const elsewhen = (source: string, decisions = lived) => copy(source, decisions).map((d) => ({ ...d, at: d.at + 100 }));
  /** Decisions of a source that teach nothing about the days. */
  const otherLife = (source: string, length: number) =>
    Array.from({ length }, (_, i): NewLivedDecision => ({
      id: `${source}/own${i}`, source, at: 1000 + i, situation: { tool: i % 2 ? 'x' : 'y' }, action: i % 2 ? 'p' : 'q', outcome: 1,
    }));

  it('IND-26 a log copied under a second source name, whole or in part, does not satisfy minSources 2', () => {
    expect(shared([...lived, ...copy('agent-b')])).toBe('');
    expect(shared([...lived, ...copy('agent-0', lived.slice(0, 20))])).toBe('');
    // However much the copier has lived besides, and however little it took.
    expect(shared([...lived, ...copy('agent-b', lived.slice(0, 2)), ...otherLife('agent-b', 60)])).not.toMatch(/day=/);
    expect(shared([...lived, ...copy('agent-b', lived.slice(0, 20)), ...otherLife('agent-b', 30)])).not.toMatch(/day=/);
    // A correction added to a copy does not make it another decision.
    expect(shared([...lived, ...copy('agent-b').map((d) => ({ ...d, correction: 'hold' }))])).toBe('');
    // A second source that lived the same things at other times, or with other results, does count.
    expect(shared([...lived, ...elsewhen('agent-b')])).toContain('day=fri -> wait');
    expect(shared([...lived, ...copy('agent-b').map((d) => ({ ...d, outcome: 0.9 }))])).toContain('day=fri -> wait');
    // Saying a thing twice under one name is no retelling: that source still vouches.
    const twice = [...lived, ...lived.map((d) => ({ ...d, id: `${d.id}/again` }))];
    expect(shared([...twice, ...elsewhen('agent-b')])).toContain('day=fri -> wait');
  });

  it('IND-26 what two names tell counts once as evidence and is credited to neither', () => {
    const real = [...lived, ...elsewhen('agent-c')];
    const retold = copy('agent-0', lived.slice(0, 2));
    const compiled = compileExperience(ledgerOf([...real, ...retold]).lived(), { minSources: 2 });

    expect(compiled.artifact.text).toContain('day=fri -> wait');
    // With agent-c gone only agent-a is left, whatever agent-0 retold.
    expect(revokeInherited(compiled, 'agent-c', 'x').compiled.artifact.text).toBe('');

    const failed = lived.slice(0, 4).map((d) => ({ ...d, id: `${d.id}/failed`, at: d.at + 0.5, outcome: 0 }));
    const ledger = ledgerOf([...real, ...failed, ...copy('agent-0', failed)]);
    const { provenance } = compileExperience(ledger.lived(), { minSources: 2 });
    const failures = provenance.lessons.map(({ evidence }) => {
      const { trials, successes } = total(Object.values(evidence));
      return trials - successes;
    });
    expect(failures.reduce((sum, n) => sum + n, 0)).toBe(failed.length);
    // The evidence is named by everything compiled, copies included.
    expect(provenance.evidenceDigest).toBe(ledger.digest());
  });

  it('IND-26 what two names retell does not drown out what two sources lived', () => {
    const acme = (source: string, action: string, length: number, from: number) =>
      Array.from({ length }, (_, i): NewLivedDecision => ({
        id: `${source}/${i}`, source, at: from + i, situation: { client: 'acme' }, action, outcome: 1,
      }));
    const retold = acme('agent-a', 'escalate', 60, 300);
    const lived = [...acme('agent-c', 'escalate', 1, 400), ...acme('agent-d', 'wait', 20, 100), ...acme('agent-e', 'wait', 20, 200)];

    expect(shared([...retold, ...copy('agent-b', retold), ...lived])).toContain('client=acme -> wait');
  });

  it('IND-26 a retelling under an earlier name does not erase a correction', () => {
    const [first] = ledgerOf([{ ...lived[0], correction: 'hold' }]).lived();
    const [again] = ledgerOf(copy('agent-0', lived.slice(0, 1))).lived();

    expect(countRetellingsOnce([again, first]).decisions).toEqual([first]);
  });

  it('Q-C31 a log whose last line was cut off opens and says which line it left out', () => {
    const log = ledgerOf(lived.slice(0, 3)).toJSONL();
    const cut = log.slice(0, -20);
    const ledger = parseExperienceLedger(cut);

    expect(ledger.lived().map(({ id }) => id)).toEqual(['k0', 'k1']);
    expect(ledger.cutLine).toEqual({ line: 3, text: cut.split('\n')[2] });
    expect(parseExperienceLedger(log).cutLine).toBeUndefined();
    // Damage anywhere else still refuses to open.
    expect(() => parseExperienceLedger(`${cut}\n`)).toThrow(/^Line 3:/);
    expect(() => parseExperienceLedger(`{"kind\n${log}`)).toThrow(/^Line 1:/);
    expect(() => parseExperienceLedger(`${log}oops`)).toThrow(/^Line 4:/);
    expect(() => parseExperienceLedger(`${log}{"kind":"lived"}`)).toThrow(/^Line 4:/);
  });

  it('Q-C31 the command line reads a cut log and never writes over the cut line', () => {
    const folder = mkdtempSync(join(tmpdir(), 'experience-cut-'));
    try {
      const [log, other, out] = ['log.jsonl', 'other.jsonl', 'lessons.txt'].map((name) => join(folder, name));
      const run = (command: string, options: Record<string, string>): string =>
        runExperienceCommand([command, ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, value])]);
      const whole = ledgerOf(lived).toJSONL();
      const cut = whole.slice(0, -20);
      writeFileSync(log, cut);
      writeFileSync(other, whole);
      const leftOut = 'Line 40 of';

      expect(run('sources', { log })).toContain(leftOut);
      expect(run('compile', { log, out })).toContain(leftOut);
      expect(run('dream', { log, from: out })).toContain(leftOut);
      const small = join(folder, 'small.jsonl');
      expect(() => run('trim', { log, keep: '5', out: small })).toThrow(leftOut);
      expect(() => run('merge', { log: other, other: log })).toThrow(leftOut);
      expect(existsSync(small)).toBe(false);
      expect(readFileSync(other, 'utf8')).toBe(whole);

      const decision = JSON.stringify({ ...lived[0], id: 'new' });
      expect(() => run('record', { log, decision })).toThrow(leftOut);
      expect(() => run('merge', { log, other })).toThrow(leftOut);
      expect(() => run('revoke', { log, source: 'agent-a', reason: 'x' })).toThrow(leftOut);
      expect(() => run('revoke', { log, out, source: 'agent-a', reason: 'x' })).toThrow(leftOut);
      expect(readFileSync(log, 'utf8')).toBe(cut);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('names the line when undoing a revocation brings back an id that was used again', () => {
    const ledger = ledgerOf(lived.slice(0, 1));
    ledger.revoke('agent-a', 'x');
    ledger.observe({ ...lived[0], source: 'agent-b', action: 'other' });
    const undone = ledger.toJSONL().split('\n').filter((line) => !line.includes('"revoked"')).join('\n');

    expect(() => parseExperienceLedger(undone)).toThrow(/^Line 2: Decision k0 already exists/);
  });

  it('IND-26 the command line says how many decisions two names told', () => {
    const folder = mkdtempSync(join(tmpdir(), 'experience-retold-'));
    try {
      const [log, out] = ['log.jsonl', 'lessons.txt'].map((name) => join(folder, name));
      writeFileSync(log, ledgerOf([...lived, ...copy('agent-b')]).toJSONL());
      const compile = (minSources: string) =>
        runExperienceCommand(['compile', '--log', log, '--out', out, '--min-sources', minSources]);

      expect(compile('2')).toContain('vouching for no source: 40 decisions');
      expect(compile('1')).not.toContain('vouching for no source');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
