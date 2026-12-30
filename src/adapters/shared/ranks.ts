import type { NormalizedMemoryScope } from '../../contracts/identity.js';
import type { LinkedFacts, RankCell, RankReply, RankRequest } from '../../contracts/ranking.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { ON_PURPOSE } from './input.js';

type Graded = Omit<RankCell, 'key' | keyof NormalizedMemoryScope>;

/** The next smaller number. */
const justBelow = (value: number): number => value * (1 - Number.EPSILON / 2);

/**
 * Names the cell of a fact within its scope: what neither time nor a question moves. Trust is
 * graded in tenths, an even grade for exactly so many and an odd one for what lies between two.
 * From 3 pieces of evidence and 10 uses on, all are alike. `CELL_KEY` says the same in SQL.
 */
function cellKeyOf(fact: Omit<Graded, 'last_accessed_at'>): string {
  const tenths = fact.trust_score * 10;
  const whole = Math.trunc(tenths);
  return JSON.stringify([
    fact.visibility_class,
    fact.knowledge_state,
    fact.knowledge_class,
    fact.fact_type,
    whole * 2 + Number(tenths > whole),
    Math.min(fact.evidence_count, 3),
    Math.min(fact.access_count, 10),
    Math.trunc(fact.contradiction_score * 4),
    ON_PURPOSE.includes(fact.verification_notes!) ? fact.verification_notes : null,
  ]);
}

/** The cell with that name, whose latest use was at the given time. */
export function cellFrom(
  { tenant_id, system_id, workspace_id, collaboration_id, scope_id }: NormalizedMemoryScope,
  key: string,
  lastAccessedAt: number,
): RankCell {
  const [visibility, state, knowledgeClass, type, trust, evidence, uses, contradiction, note] =
    JSON.parse(key);
  return {
    tenant_id,
    system_id,
    workspace_id,
    collaboration_id,
    scope_id,
    key,
    visibility_class: visibility,
    knowledge_state: state,
    knowledge_class: knowledgeClass,
    fact_type: type,
    trust_score: trust % 2 === 0 ? trust / 20 : justBelow((trust + 1) / 20),
    evidence_count: evidence < 3 ? evidence : Infinity,
    access_count: uses,
    contradiction_score: contradiction / 4,
    last_accessed_at: lastAccessedAt,
    verification_notes: note,
  };
}

/** Whether a fact comes first of two that score the same: the last used, then the newest. */
export const isBefore = (
  a: Pick<KnowledgeMemory, 'last_accessed_at' | 'id'>,
  b: Pick<KnowledgeMemory, 'last_accessed_at' | 'id'>,
): boolean =>
  a.last_accessed_at > b.last_accessed_at ||
  (a.last_accessed_at === b.last_accessed_at && a.id > b.id);

/** Says of the links that any fact may have all of them, for a store that has no index of links. */
export const NOT_LOOKED_FOR: LinkedFacts = { ids: [], most: 1 };

/** Answers a rank program from a list of all the facts, for a store that cannot read them by rank. */
export function answersFrom(facts: KnowledgeMemory[]): (request: RankRequest) => RankReply {
  const cells = new Map<string, KnowledgeMemory[]>();
  const placeOf = (cell: NormalizedMemoryScope, key: string): string =>
    JSON.stringify([cell.system_id, cell.workspace_id, cell.collaboration_id, cell.scope_id, key]);
  for (const fact of facts) {
    const place = placeOf(fact, cellKeyOf(fact));
    const cell = cells.get(place);
    if (cell) cell.push(fact);
    else cells.set(place, [fact]);
  }
  for (const cell of cells.values()) cell.sort((a, b) => (isBefore(a, b) ? -1 : 1));

  return (request) => {
    if (request.op === 'cells') {
      return [...cells.values()].map(([first]) =>
        cellFrom(first, cellKeyOf(first), first.last_accessed_at),
      );
    }
    if (request.op === 'linked') return NOT_LOOKED_FOR;
    if (request.op === 'facts') return facts.filter((fact) => request.ids.includes(fact.id));
    const { cell, after, limit } = request;
    const entries = cells.get(placeOf(cell, cell.key)) ?? [];
    const start = after ? entries.findIndex((entry) => entry.id === after.id) + 1 : 0;
    return entries.slice(start, start + limit);
  };
}
