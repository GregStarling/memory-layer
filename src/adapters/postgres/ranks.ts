import { matchesScopeLevel, scopeValues } from '../../contracts/identity.js';
import type { NormalizedMemoryScope, ScopeLevel } from '../../contracts/identity.js';
import type { RankEntry, RankReply, RankRequest } from '../../contracts/ranking.js';
import type { Condition } from '../shared/conditions.js';
import { fromColumns } from '../shared/domain/sql.js';
import { FACTS } from '../shared/records/facts.js';
import { cellFrom, NOT_LOOKED_FOR } from '../shared/ranks.js';
import { isBaseVisible } from '../shared/visibility.js';
import { CELL, cellKey, SCOPE_COLUMNS, STANDING } from './migrations.js';
import type { PgClient } from './pool.js';

const PLACE = SCOPE_COLUMNS.split(', ');
const RANKED = `knowledge_memory WHERE ${STANDING}`;
const NAMED = CELL.map((_, i) => `part${i}`);
const ENTRY = `SELECT id, fact, slot_key, trust_score, evidence_count, access_count,
    contradiction_score, last_accessed_at, created_at
  FROM ${RANKED} AND ${[...PLACE, ...CELL].map((part, i) => `${part} = $${i + 1}`).join(' AND ')}
    AND (last_accessed_at, id) < ($15::bigint, $16::bigint)
  ORDER BY last_accessed_at DESC, id DESC LIMIT $17`;
const LAST = '9223372036854775807';

/**
 * The cells of a scope, or all that are seen in its tenant, by one step through `idx_km_rank` for
 * each. Those that have a scope and a class which the reader may not see are passed over in one.
 */
function cellsWhere(seen: string, isLocal: boolean): string {
  const [where, visible] = isLocal ? [seen, 'TRUE'] : ['tenant_id = $1', seen];
  const place = isLocal ? [] : PLACE.slice(1);
  const step = (beyond: string): string =>
    `(SELECT ${SCOPE_COLUMNS}, ${CELL.map((part, i) => `${part} AS ${NAMED[i]}`).join(', ')},
        last_accessed_at, (${visible}) AS visible
      FROM ${RANKED} AND ${where} ${beyond}
      ORDER BY ${[...place, ...CELL].join(', ')}, last_accessed_at DESC LIMIT 1)`;
  const beyond = (condition: string, count: number): string =>
    step(`AND ${condition} AND (${[...place, ...CELL].slice(0, count).join(', ')})
        > (${[...place, ...NAMED]
          .slice(0, count)
          .map((name) => `cell.${name}`)
          .join(', ')})`);
  const next = isLocal
    ? beyond('TRUE', CELL.length)
    : `(${beyond('cell.visible', place.length + CELL.length)}
       UNION ALL ${beyond('NOT cell.visible', place.length + 1)})`;
  return `WITH RECURSIVE cell AS (
      ${step('')} UNION ALL SELECT next.* FROM cell CROSS JOIN LATERAL ${next} AS next
    )
    SELECT ${SCOPE_COLUMNS}, ${cellKey(NAMED)} AS key, last_accessed_at FROM cell WHERE visible`;
}

/** Answers the requests of rank programs from `idx_km_rank`, which Postgres keeps in step with every write. */
export function createRankReader(query: PgClient['query']) {
  return (scope: NormalizedMemoryScope, level: ScopeLevel, seen: Condition) => {
    const isLocal = level === 'scope';

    return async (request: RankRequest): Promise<RankReply> => {
      if (request.op === 'cells') {
        const { rows } = await query(cellsWhere(seen.clause, isLocal), seen.params);
        return rows.map((row) =>
          cellFrom(
            row as unknown as NormalizedMemoryScope,
            JSON.stringify(row.key),
            Number(row.last_accessed_at),
          ),
        );
      }
      if (request.op === 'linked') return NOT_LOOKED_FOR;
      if (request.op === 'facts') {
        const { rows } = await query(`SELECT * FROM ${RANKED} AND id = ANY ($1::bigint[])`, [
          request.ids,
        ]);
        return rows
          .map((row) => fromColumns(FACTS, row))
          .filter(
            (fact) =>
              matchesScopeLevel(fact, scope, level) &&
              (isLocal || isBaseVisible(fact.visibility_class, fact, scope)),
          );
      }
      const { cell, after, limit } = request;
      const { rows } = await query(ENTRY, [
        ...scopeValues(cell),
        ...(JSON.parse(cell.key) as unknown[]).map((part) => part ?? ''),
        after?.last_accessed_at ?? LAST,
        after?.id ?? LAST,
        limit,
      ]);
      return rows.map(
        (row): RankEntry => ({
          id: Number(row.id),
          fact: String(row.fact),
          slot_key: row.slot_key as string | null,
          trust_score: Number(row.trust_score),
          evidence_count: Number(row.evidence_count),
          access_count: Number(row.access_count),
          contradiction_score: Number(row.contradiction_score),
          last_accessed_at: Number(row.last_accessed_at),
          created_at: Number(row.created_at),
        }),
      );
    };
  };
}
