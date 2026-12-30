import { spawnSync } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { afterEach, describe, expect, it } from 'vitest';

import { runBeliefCommand } from '../cli/belief.js';
import { createMemory } from '../composition/quick.js';
import { runInspectCommand } from '../cli/inspect.js';

describe('inspect CLI helpers', () => {
  const paths: string[] = [];

  afterEach(async () => {
    await Promise.all(
      paths.splice(0, paths.length).map(async (dbPath) => {
        await fs.rm(dbPath, { force: true });
      }),
    );
  });

  async function createDbPath(): Promise<string> {
    const dbPath = path.join(
      os.tmpdir(),
      `memory-layer-inspect-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
    );
    paths.push(dbPath);
    return dbPath;
  }

  it('lists stored knowledge', async () => {
    const dbPath = await createDbPath();
    const manager = createMemory({ path: dbPath, scope: 'default' });
    await manager.learnFact('The incident runbook lives in docs/incidents.md', 'reference');
    await manager.close();

    const output = await runInspectCommand('knowledge', { dbPath, limit: 10 });
    expect(output).toContain('docs/incidents.md');
    expect(output).toContain('hasMore=');
  });

  it('shows knowledge detail and recent changes', async () => {
    const dbPath = await createDbPath();
    const manager = createMemory({ path: dbPath, scope: 'default' });
    const since = new Date().toISOString();
    const knowledge = await manager.learnFact(
      'Use the rollback checklist before restoring traffic',
      'reference',
    );
    await manager.close();

    const detail = await runInspectCommand('knowledge', { dbPath, id: knowledge.id });
    expect(detail).toContain(`Knowledge ${knowledge.id}`);
    expect(detail).toContain('Audits');

    const changes = await runInspectCommand('changes', { dbPath, since });
    expect(changes).toContain('rollback checklist');
  });

  it('prints what a branch and a search of the past have found', async () => {
    const dbPath = await createDbPath();
    const manager = createMemory({ path: dbPath, scope: 'default' });
    const { id } = await manager.learnFact('We deploy on Fridays', 'constraint');
    const wrong = { kind: 'wrong' as const, reason: 'r', to: 'We deploy on Mondays' };
    await manager.belief.correct({ kind: 'fact', id }, wrong);
    await manager.close();

    const question = 'When do we deploy?';
    const change = { reason: 'r', to: 'We deploy on Sundays', question };
    const branch = await runBeliefCommand('branch', '2', change, { dbPath });
    expect(branch).toMatch(
      /factsBefore:\n {2}- We deploy on Mondays\nfactsAfter:\n {2}- We deploy on Sundays/,
    );
    const gone = { question, shows: 'Fridays', good: { event: '2' } };
    const bisect = await runBeliefCommand('bisect', undefined, gone, { dbPath });
    expect(bisect).toMatch(/before: true\nafter: false/);
  });
});

describe('belief commands', () => {
  const bin = fileURLToPath(new URL('../../bin/memory-server.mjs', import.meta.url));

  /** A refusal comes before anything is opened, so it needs no build. */
  const refusalOf = (line: string) => {
    const run = spawnSync(process.execPath, [bin, ...line.split(' ')], { encoding: 'utf8' });
    return [run.status, run.stderr.trim()];
  };

  it.each([
    ['correct 1 --reason r --dryrun', "memory-layer correct does not take '--dryrun'"],
    ['correct 1 --reason r --dry-run=true', "memory-layer correct does not take '--dry-run=true'"],
    ['correct 1 --reason=r', "memory-layer correct does not take '--reason=r'"],
    ['correct 1 2 --reason r', "memory-layer correct does not take '2'"],
    ['correct 1 --reason --db a.db', '--reason needs a value'],
    ['correct 1 --to --reason r', '--to needs a value'],
    ['branch 1 --reason r --dry-run', "memory-layer branch does not take '--dry-run'"],
    ['proposals 1', "memory-layer proposals does not take '1'"],
    ['bisect 1 --shows x', "memory-layer bisect does not take '1'"],
  ])('refuses %s', (line, message) => {
    expect(refusalOf(line)).toEqual([1, message]);
  });
});
