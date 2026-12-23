import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import type { ScopeLevel } from '../contracts/identity.js';
import type { StorageAdapter } from '../contracts/storage.js';
import { makeScope } from './test-helpers.js';

/**
 * Every SQLite full-text search must read the full-text table first. When the plan
 * starts at the scope index, MATCH is repeated per row and search time grows with
 * the square of the scope size. Searches of a single scope must also decide from
 * the index which rows belong to it: loading every match to find out makes a small
 * scope in a large database slow. This checks the plan of the SQL the adapter
 * really prepares, not wall-clock time.
 */

const scope = makeScope();
const levels: ScopeLevel[] = ['scope', 'workspace', 'system', 'tenant'];

type Search = (adapter: StorageAdapter, activeOnly: boolean) => unknown;

const searches: Array<[name: string, table: string, level: ScopeLevel, search: Search]> = [
  ['searchTurns', 'turns', 'scope', (a, activeOnly) => a.searchTurns(scope, 'alpha', { activeOnly })],
  ['searchKnowledge', 'knowledge_memory', 'scope', (a, activeOnly) => a.searchKnowledge(scope, 'alpha', { activeOnly })],
  ['searchPlaybooks', 'playbooks', 'scope', (a, activeOnly) => a.searchPlaybooks(scope, 'alpha', { activeOnly })],
  ...levels.flatMap((level): Array<[string, string, ScopeLevel, Search]> => [
    [
      `searchKnowledgeCrossScope (${level})`,
      'knowledge_memory',
      level,
      (a, activeOnly) => a.searchKnowledgeCrossScope(scope, level, 'alpha', { activeOnly }),
    ],
    [
      `searchPlaybooksCrossScope (${level})`,
      'playbooks',
      level,
      (a, activeOnly) => a.searchPlaybooksCrossScope(scope, level, 'alpha', { activeOnly }),
    ],
  ]),
];

describe('SQLite full-text search query plans', () => {
  const prepare = Database.prototype.prepare;
  let captured: Array<{ db: Database.Database; sql: string }>;
  let adapter: StorageAdapter;

  beforeEach(() => {
    captured = [];
    Database.prototype.prepare = function (this: Database.Database, sql: string) {
      if (/_fts MATCH/.test(sql)) captured.push({ db: this, sql });
      return prepare.call(this, sql);
    } as typeof prepare;
    adapter = createSQLiteAdapter(':memory:');
  });

  afterEach(() => {
    Database.prototype.prepare = prepare;
    adapter.close();
  });

  it.each(searches)('%s reads the full-text table first', (_name, table, level, search) => {
    for (const activeOnly of [true, false]) {
      captured.length = 0;
      search(adapter, activeOnly);
      expect(captured).toHaveLength(1);

      const { db, sql } = captured[0];
      const params = Array(sql.split('?').length - 1).fill('x');
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      expect(plan[0].detail).toMatch(new RegExp(`^SCAN ${table}_fts VIRTUAL TABLE`));
      // SQLite may happen to choose this order for a plain JOIN; CROSS JOIN makes it stay.
      expect(sql).toMatch(new RegExp(`FROM ${table}_fts\\s+CROSS JOIN ${table}\\b`));
      if (level === 'scope') {
        const lookup = plan.findIndex(({ detail }) => new RegExp(`^SEARCH ${table} USING COVERING INDEX`).test(detail));
        expect(plan[lookup - 1]?.detail).toMatch(/^LIST SUBQUERY/);
      }
    }
  });
});
