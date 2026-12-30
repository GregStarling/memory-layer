import type Database from 'better-sqlite3';

import {
  matchesScopeLevel,
  scopeValues,
  type NormalizedMemoryScope,
  type ScopeLevel,
} from '../../contracts/identity.js';
import type { RankCell, RankReply, RankRequest } from '../../contracts/ranking.js';
import { SCOPE_WHERE } from '../shared/conditions.js';
import { fromColumns } from '../shared/domain/sql.js';
import { FACTS } from '../shared/records/facts.js';
import { cellFrom } from '../shared/ranks.js';
import { isBaseVisible } from '../shared/visibility.js';
import type { WordIndex } from './words.js';
import { CELL_KEY, SCOPE, STANDING } from './schema.js';

const RANKED = `knowledge_memory INDEXED BY idx_km_rank WHERE ${STANDING}`;
const LAST = 9e15;

/** Answers rank programs from `idx_km_rank`, which SQLite keeps in step with every write. */
export function createRankReader(db: Database.Database, words: WordIndex) {
  const nextScope = (after: string[]): NormalizedMemoryScope | undefined =>
    db
      .prepare(
        `SELECT ${SCOPE} FROM ${RANKED} AND tenant_id = ?
           AND (system_id, workspace_id, collaboration_id, scope_id) > (?, ?, ?, ?)
         ORDER BY ${SCOPE} LIMIT 1`,
      )
      .get(...after) as NormalizedMemoryScope | undefined;

  /** The scopes of the tenant that hold standing facts, each found by one step through the index. */
  function* scopesOf(tenant: string): Generator<NormalizedMemoryScope> {
    let scope = nextScope([tenant, '', '', '', '']);
    for (; scope; scope = nextScope(scopeValues(scope))) yield scope;
  }

  function* cellsOf(scope: NormalizedMemoryScope): Generator<RankCell> {
    const next = db.prepare(
      `SELECT ${CELL_KEY} AS key, last_accessed_at AS lastUse FROM ${RANKED} AND ${SCOPE_WHERE}
         AND ${CELL_KEY} > ?
       ORDER BY ${CELL_KEY}, last_accessed_at DESC LIMIT 1`,
    );
    for (let key = ''; ; ) {
      const cell = next.get(...scopeValues(scope), key) as {
        key: string;
        lastUse: number;
      };
      if (!cell) return;
      yield cellFrom(scope, cell.key, cell.lastUse);
      key = cell.key;
    }
  }

  return (scope: NormalizedMemoryScope, level: ScopeLevel) => {
    const isLocal = level === 'scope';
    const isVisible = (item: NormalizedMemoryScope & Pick<RankCell, 'visibility_class'>) =>
      matchesScopeLevel(item, scope, level) &&
      (isLocal || isBaseVisible(item.visibility_class, item, scope));

    return (request: RankRequest): RankReply => {
      if (request.op === 'entries') {
        const { cell, after, limit } = request;
        return db
          .prepare(
            `SELECT id, fact, slot_key, trust_score, evidence_count, access_count,
                    contradiction_score, last_accessed_at, created_at
             FROM ${RANKED} AND ${SCOPE_WHERE} AND ${CELL_KEY} = ?
               AND (last_accessed_at, id) < (?, ?)
             ORDER BY last_accessed_at DESC, id DESC LIMIT ?`,
          )
          .all(
            ...scopeValues(cell),
            cell.key,
            after?.last_accessed_at ?? LAST,
            after?.id ?? LAST,
            limit,
          ) as RankReply;
      }
      if (request.op === 'linked') {
        return words.linked(request, scope, isLocal ? undefined : level);
      }
      if (request.op === 'facts') {
        const rows = db
          .prepare(
            `SELECT * FROM knowledge_memory
             WHERE id IN (SELECT value FROM json_each(?)) AND ${STANDING}`,
          )
          .all(JSON.stringify(request.ids)) as object[];
        return rows.map((row) => fromColumns(FACTS, row)).filter(isVisible);
      }
      const cells: RankCell[] = [];
      for (const place of isLocal ? [scope] : scopesOf(scope.tenant_id)) {
        if (!matchesScopeLevel(place, scope, level)) continue;
        for (const cell of cellsOf(place)) if (isVisible(cell)) cells.push(cell);
      }
      return cells;
    };
  };
}
