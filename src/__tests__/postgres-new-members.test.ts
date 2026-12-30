import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createPostgresAdapter } from '../adapters/postgres/index.js';
import { POSTGRES_TEST_URL, setupPgConcurrency, type PgConcurrencyEnv } from './concurrency/concurrency-harness.js';
import { NEW_MEMBERS } from './contract-new-members.js';

describe.skipIf(!POSTGRES_TEST_URL)('storage members added after 5.1.0, on Postgres', { timeout: 60_000 }, () => {
  let env: PgConcurrencyEnv;
  beforeEach(async () => {
    env = await setupPgConcurrency();
  }, 60_000);
  afterEach(() => env.teardown(), 60_000);

  it('findTurnsByWords reads a rare word from the index, however many turns there are', async () => {
    const scope = { tenant_id: 't', system_id: 's', workspace_id: 'w', collaboration_id: '', scope_id: 'x' };
    const heron = await env.control.insertTurn({ ...scope, session_id: 's0', actor: 'ines', role: 'user', content: 'The heron nests by the sluice gate.' });
    const pool = env.controlPool as pg.Pool;
    await pool.query(
      `INSERT INTO turns (tenant_id, system_id, workspace_id, collaboration_id, scope_id, session_id, actor, role, content, token_estimate, created_at)
       SELECT 't', 's', 'w', '', 'x', 's1', 'ines', 'user', 'The keeper counted basket ' || i || ' for the ferry', 9, 1700000000 + i FROM generate_series(1, 30000) AS i`,
    );
    await pool.query('VACUUM ANALYZE turns');
    const read: number[] = [];
    interface Plan { 'Actual Rows': number; 'Rows Removed by Filter'?: number; 'Rows Removed by Index Recheck'?: number; Plans?: Plan[] }
    const rowsOf = (plan: Plan): number =>
      Math.max(plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0) + (plan['Rows Removed by Index Recheck'] ?? 0), ...(plan.Plans ?? []).map(rowsOf));
    const watched = createPostgresAdapter({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('tsquery')) read.push(rowsOf((await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params)).rows[0]['QUERY PLAN'][0].Plan));
        return pool.query(sql, params);
      },
      connect: () => pool.connect(),
    } as unknown as pg.Pool);
    const forms = ['heron', 'herons', 'heroned', 'heroning', 'nest', 'nests', 'nested', 'nesting', 'sluice', 'sluices', 'gate', 'gates'];
    expect((await watched.findTurnsByWords!(scope, { groups: [forms], limit: 200 })).map(({ id }) => id)).toEqual([heron.id]);
    expect(Math.max(...read)).toBeLessThan(100);
    const [newest] = await watched.findTurnsByWords!(scope, { groups: [['ferry']], limit: 1 });
    expect(newest.content).toContain('basket 30000 ');
  });

  for (const [promise, check] of Object.entries(NEW_MEMBERS)) it(promise, () => check(env.control));
});
