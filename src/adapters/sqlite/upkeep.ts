import { scopeValues, type MemoryScope } from '../../contracts/identity.js';
import type { KnowledgeCount, StorageAdapter } from '../../contracts/storage.js';
import type { Association } from '../../contracts/types.js';
import { SCOPE_WHERE } from '../shared/conditions.js';
import { ASSOCIATIONS } from '../shared/domain/associations.js';
import { getLifecycleReferenceTime } from '../../core/knowledge-lifecycle.js';
import { boundedLimit, NEVER_JUDGED, ON_PURPOSE } from '../shared/input.js';
import { fromColumns } from '../shared/domain/sql.js';
import { FACTS } from '../shared/records/facts.js';
import { CHECKED_AT, IS_CORE, UPKEPT, USED_AT } from './schema.js';

const NEVER = Number.MAX_SAFE_INTEGER;
const DATED = `next_reverification_at - ${CHECKED_AT}`;
/** What is over gets no date. */
const IS_DATED = `knowledge_state NOT IN ('retired', 'superseded')`;
const HERE = `${SCOPE_WHERE} AND ${UPKEPT}`;
const NOT_KEPT = `NOT (knowledge_state IN ('provisional', 'candidate')
  AND COALESCE(verification_notes, '') IN ('${ON_PURPOSE.join("', '")}'))`;
/** Whether a fact rests on words that were not heard in turns, as for `guessesAmong`. */
const IS_CARRIED = `EXISTS (
  SELECT 1 FROM belief_node AS claim
  CROSS JOIN belief_support AS support
    ON support.tenant_id = claim.tenant_id AND support.out_node = claim.node_id
  CROSS JOIN belief_input AS input ON input.support_id = support.support_id
  CROSS JOIN belief_node AS source ON source.node_id = input.in_node
  WHERE claim.tenant_id = knowledge_memory.tenant_id AND claim.ref_kind = 'fact'
    AND claim.ref_id = knowledge_memory.id AND source.carried_state IS NOT NULL)`;
/** Where each kind of thing is that an association can lead to. */
const TABLES = {
  knowledge: 'knowledge_memory',
  work_item: 'work_items',
  playbook: 'playbooks',
  working_memory: 'working_memory',
};
const isGone = (end: 'source' | 'target'): string =>
  `CASE ${end}_kind ${Object.entries(TABLES)
    .map(([kind, table]) => `WHEN '${kind}' THEN ${end}_id NOT IN (SELECT id FROM ${table})`)
    .join(' ')} END`;

/** What maintenance asks for. Each answer costs what it finds, however many other facts there are. */
export function createUpkeepReader(
  list: <Row, Item>(toItem: (row: Row) => Item, query: string, ...params: unknown[]) => Item[],
  using: (index: string) => string,
) {
  const factsOf = (query: string, params: unknown[]) =>
    list((row: object) => fromColumns(FACTS, row), query, ...params);
  const inScope = (index: string): string => `knowledge_memory ${using(index)} WHERE ${HERE}`;

  return {
    listDueKnowledge(scope, { core, other }, now, limit) {
      const here = scopeValues(scope);
      const most = boundedLimit(limit);
      const first = (due: string, index: string, is: string, by: string) =>
        `SELECT * FROM (SELECT id, ${due} AS due, created_at FROM ${inScope(index)} AND ${is}
           AND verification_notes IS NOT '${NEVER_JUDGED}' ORDER BY ${by}, created_at, id LIMIT ?)`;
      const day = 'next_reverification_at';
      const undated = (isCore: 0 | 1) =>
        first(
          `${CHECKED_AT} + ?`,
          'idx_km_dated',
          `${IS_CORE} = ${isCore} AND ${DATED} IS NULL AND ${CHECKED_AT} <= ? AND ${IS_DATED}`,
          CHECKED_AT,
        );
      return factsOf(
        `SELECT knowledge_memory.* FROM (
           ${first(day, 'idx_km_due', `${day} <= ?`, day)}
           UNION ALL ${undated(1)} UNION ALL ${undated(0)}
         ) AS found JOIN knowledge_memory USING (id) ORDER BY due, found.created_at, id LIMIT ?`,
        [
          ...[...here, now, most],
          ...[core, ...here, now - core, most],
          ...[other, ...here, now - other, most],
          most,
        ],
      );
    },

    listMisdatedKnowledge(scope, { core, other }, now, limit) {
      const here = scopeValues(scope);
      const apart = (isCore: 0 | 1, is: string) =>
        `SELECT id FROM ${inScope('idx_km_dated')} AND ${IS_CORE} = ${isCore} AND ${DATED} ${is}`;
      const parts = ([1, 0] as const).flatMap((isCore) => {
        const cadence = isCore ? core : other;
        return [
          {
            query: `${apart(isCore, 'IS NULL')} AND ${CHECKED_AT} > ? AND ${IS_DATED}`,
            params: [...here, now - cadence],
          },
          // The index finds them by a difference. With fractions only the sum is what was stored.
          ...['< ?', '> ?'].map((is) => ({
            query: `${apart(isCore, is)} AND next_reverification_at > ?
                      AND next_reverification_at <> ${CHECKED_AT} + ?`,
            params: [...here, cadence, now, cadence],
          })),
        ];
      });
      return factsOf(
        `SELECT * FROM knowledge_memory
         WHERE id IN (${parts.map(({ query }) => query).join(' UNION ALL ')} LIMIT ?)`,
        [...parts.flatMap(({ params }) => params), boundedLimit(limit)],
      );
    },

    listIdleKnowledge(scope, kind, after, limit) {
      const usedAt = after ? getLifecycleReferenceTime(after) : -1;
      return factsOf(
        `SELECT * FROM ${inScope('idx_km_idle')}
           AND knowledge_state = ? AND knowledge_class = ? AND ${USED_AT} < ? AND ${USED_AT} >= ?
           AND (${USED_AT} > ? OR id > ?) AND access_count <= ? AND ${NOT_KEPT}
           ${kind.isGuess ? `AND NOT ${IS_CARRIED}` : ''}
         ORDER BY ${USED_AT}, id LIMIT ?`,
        [
          ...[...scopeValues(scope), kind.knowledge_state, kind.knowledge_class, kind.before],
          ...[usedAt, usedAt, after?.id ?? 0, kind.maxReads, boundedLimit(limit)],
        ],
      );
    },

    countKnowledge: (scope) =>
      list(
        (count: KnowledgeCount) => count,
        `SELECT knowledge_state, knowledge_class, COUNT(*) AS facts, SUM(trust_score) AS trust,
                SUM(evidence_count) AS evidence
         FROM ${inScope('idx_km_idle')} GROUP BY 1, 2`,
        ...scopeValues(scope),
      ),

    filterKnowledge(scope, { states, madeBy, mostEvidence, isOrphan }, limit = NEVER) {
      const isLinked = (end: 'source' | 'target') =>
        `EXISTS (SELECT 1 FROM associations
           WHERE ${end}_kind = 'knowledge' AND ${end}_id = knowledge_memory.id)`;
      const tests = [
        states && `knowledge_state IN ('${states.join("', '")}')`,
        isOrphan &&
          `access_count = 0 AND NOT ${isLinked('source')} AND NOT ${isLinked('target')}`,
      ];
      return factsOf(
        `SELECT * FROM knowledge_memory WHERE ${HERE} AND created_at <= ? AND evidence_count <= ?
           ${tests.map((test) => (test ? `AND ${test}` : '')).join(' ')}
         ORDER BY last_accessed_at DESC, id DESC LIMIT ?`,
        [...scopeValues(scope), madeBy ?? NEVER, mostEvidence ?? NEVER, boundedLimit(limit)],
      );
    },

    listBrokenAssociations(scope: MemoryScope, { cursor, limit }) {
      const page = `SELECT * FROM associations WHERE ${SCOPE_WHERE} AND id > ? ORDER BY id LIMIT ?`;
      const params = [...scopeValues(scope), cursor, boundedLimit(limit)];
      const [{ last, count }] = list(
        (found: { last: number; count: number }) => found,
        `SELECT MAX(id) AS last, COUNT(*) AS count FROM (${page})`,
        ...params,
      );
      const hasMore = count === limit;
      const items = list(
        (row: object) => fromColumns(ASSOCIATIONS, row) as Association,
        `SELECT * FROM (${page}) WHERE ${isGone('source')} OR ${isGone('target')}`,
        ...params,
      );
      return { items, hasMore, nextCursor: hasMore ? last : null };
    },
  } satisfies Partial<StorageAdapter>;
}
