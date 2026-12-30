import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { LintOptions, LintReport, LintIssue, LintCategory } from '../contracts/lint.js';
import type { OntologyConfig } from '../contracts/ontology.js';
import type { KnowledgeFilter, KnowledgeCount } from '../contracts/storage.js';
import type { Association, KnowledgeMemory, KnowledgeState } from '../contracts/types.js';
import { limitFor } from '../adapters/shared/input.js';
import { adjacencyOf, endsOf, joinsFacts } from './cluster.js';
import { checkOntologyViolations } from './ontology.js';
import { answersOf } from './upkeep.js';
import { nowSeconds } from './validation.js';

const DEFAULT_MAX_ISSUES = 100;
const DEFAULT_MIN_ORPHAN_AGE_DAYS = 7;
const DEFAULT_STALE_PROVISIONAL_DAYS = 14;
const SECONDS_PER_DAY = 86_400;
const JUDGED: KnowledgeState[] = ['provisional', 'trusted', 'disputed', 'superseded', 'retired'];

/** What a scope knows, all of it, for who has read that already or cannot ask the store. */
export interface KnownGraph {
  knowledge: KnowledgeMemory[];
  associations: Association[];
}

/** What the checks ask for. */
interface LintSource {
  count(): Promise<KnowledgeCount[]>;
  matching(filter: KnowledgeFilter, limit: number): Promise<KnowledgeMemory[]>;
  contradictions(): Promise<Association[]>;
  /** Those of the facts that stand. */
  standing(ids: number[]): Promise<KnowledgeMemory[]>;
}

const isContradiction = (edge: Association): boolean =>
  edge.association_type === 'contradicts' && joinsFacts(edge);

function sourceOf({ knowledge, associations }: KnownGraph): LintSource {
  return {
    count: async () => answersOf(knowledge).countKnowledge(),
    async matching({ states, madeBy = Infinity, mostEvidence = Infinity, isOrphan }, limit) {
      const linked = new Set(associations.flatMap(endsOf));
      const isMeant = (fact: KnowledgeMemory): boolean =>
        (!states || states.includes(fact.knowledge_state)) &&
        fact.created_at <= madeBy &&
        fact.evidence_count <= mostEvidence &&
        (!isOrphan || (fact.access_count === 0 && !linked.has(`knowledge:${fact.id}`)));
      return knowledge.filter(isMeant).slice(0, limit);
    },
    contradictions: async () => associations,
    async standing(ids) {
      const wanted = new Set(ids);
      return knowledge.filter(({ id }) => wanted.has(id));
    },
  };
}

/** The facts that contradict each other, directly or through others. */
function contradictionClusters(edges: Association[]): number[][] {
  const opposed = adjacencyOf(edges.map((edge) => [edge.source_id, edge.target_id]));
  const visited = new Set<number>();
  return [...opposed.keys()].flatMap((start) => {
    const cluster: number[] = [];
    const queue = [start];
    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      cluster.push(current);
      queue.push(...opposed.get(current)!);
    }
    return cluster.length >= 2 ? [cluster] : [];
  });
}

function summaryOf(issues: LintIssue[]): LintReport['summary'] {
  const bySeverity = { info: 0, warning: 0, error: 0 };
  const byCategory: Record<string, number> = {};
  for (const issue of issues) {
    bySeverity[issue.severity] += 1;
    byCategory[issue.category] = (byCategory[issue.category] ?? 0) + 1;
  }
  return { totalIssues: issues.length, bySeverity, byCategory };
}

function statsOf(counted: KnowledgeCount[]): LintReport['stats'] {
  const sum = (of: 'facts' | 'trust' | 'evidence') =>
    counted.reduce((total, group) => total + group[of], 0);
  const countBy = (of: 'knowledge_state' | 'knowledge_class') => {
    const counts: Record<string, number> = {};
    for (const group of counted) counts[group[of]] = (counts[group[of]] ?? 0) + group.facts;
    return counts;
  };
  const total = sum('facts');
  return {
    totalKnowledge: total,
    byState: countBy('knowledge_state'),
    byClass: countBy('knowledge_class'),
    averageTrustScore: total > 0 ? sum('trust') / total : 0,
    averageEvidenceCount: total > 0 ? sum('evidence') / total : 0,
  };
}

/**
 * Looks for what may be wrong with the standing facts. The store counts them and gives only those
 * that the report names, unless the caller has `read` them all already.
 */
export async function lintKnowledge(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  options: LintOptions = {},
  ontology?: OntologyConfig,
  read?: KnownGraph,
): Promise<LintReport> {
  const { categories, filterByTags: tags = [], maxIssues = DEFAULT_MAX_ISSUES } = options;
  const now = nowSeconds();
  const ageOf = (fact: KnowledgeMemory) => Math.floor((now - fact.created_at) / SECONDS_PER_DAY);
  const madeBefore = (days: number) => now - days * SECONDS_PER_DAY;

  async function readAll(): Promise<KnownGraph> {
    const knowledge = await adapter.getActiveKnowledgeMemory(scope);
    return {
      knowledge: knowledge.filter(
        (fact) => tags.length === 0 || tags.some((tag) => fact.tags.includes(tag)),
      ),
      associations: await adapter.listAssociations(scope),
    };
  }
  const { countKnowledge, filterKnowledge, runRankProgram } = adapter;
  const canAsk = countKnowledge && filterKnowledge && runRankProgram && tags.length === 0 && !read;
  const known = canAsk ? undefined : (read ?? (await readAll()));
  const source: LintSource = known
    ? sourceOf(known)
    : {
        count: () => adapter.countKnowledge!(scope),
        matching: (filter, limit) => adapter.filterKnowledge!(scope, filter, limitFor(limit)),
        contradictions: () => adapter.listAssociations(scope, 'contradicts'),
        standing: (ids) =>
          adapter.runRankProgram!(scope, 'scope', function* () {
            return (yield { op: 'facts', ids }) as KnowledgeMemory[];
          }),
      };
  const stats = statsOf(await source.count());

  /** One issue for each of these facts. */
  const issuesOf = (
    category: LintCategory,
    severity: LintIssue['severity'],
    facts: KnowledgeMemory[],
    about: (fact: KnowledgeMemory) => { message: string; details: Record<string, unknown> },
  ): LintIssue[] =>
    facts.map((fact) => ({ severity, category, knowledgeIds: [fact.id], ...about(fact) }));

  /** The checks in the order of their issues. Each gives so many at most. */
  const checks: Record<LintCategory, (limit: number) => Promise<LintIssue[]>> = {
    async orphan_knowledge(limit) {
      const madeBy = madeBefore(options.minOrphanAgeDays ?? DEFAULT_MIN_ORPHAN_AGE_DAYS);
      const facts = await source.matching({ isOrphan: true, madeBy }, limit);
      return issuesOf('orphan_knowledge', 'warning', facts, (fact) => ({
        message: `Knowledge #${fact.id} has no associations and has never been accessed (age: ${ageOf(fact)}d)`,
        details: { fact: fact.fact, createdAt: fact.created_at, accessCount: fact.access_count },
      }));
    },

    async contradiction_cluster() {
      const edges = (await source.contradictions()).filter(isContradiction);
      const ends = new Set(edges.flatMap((edge) => [edge.source_id, edge.target_id]));
      const standing = new Set((await source.standing([...ends])).map(({ id }) => id));
      const apart = edges.filter(
        (edge) => standing.has(edge.source_id) && standing.has(edge.target_id),
      );
      return contradictionClusters(apart).map((cluster) => ({
        severity: 'warning',
        category: 'contradiction_cluster',
        message: `Contradiction cluster with ${cluster.length} knowledge items: [${cluster.join(', ')}]`,
        knowledgeIds: cluster,
        details: { clusterSize: cluster.length },
      }));
    },

    async evidence_concentration(limit) {
      const facts = await source.matching({ states: JUDGED, mostEvidence: 1 }, limit);
      return issuesOf('evidence_concentration', 'info', facts, (fact) => ({
        message: `Knowledge #${fact.id} has only ${fact.evidence_count} evidence item(s) but is in '${fact.knowledge_state}' state`,
        details: {
          fact: fact.fact,
          evidenceCount: fact.evidence_count,
          state: fact.knowledge_state,
        },
      }));
    },

    async trust_distribution() {
      const total = stats.totalKnowledge;
      const shares = [
        {
          name: 'provisionalAndCandidate',
          states: ['provisional', 'candidate'],
          most: 0.5,
          severity: 'warning',
        },
        { name: 'disputed', states: ['disputed'], most: 0.1, severity: 'error' },
      ] as const;
      const issues: LintIssue[] = [];
      for (const { name, states, most, severity } of shares) {
        const count = states.reduce((sum, state) => sum + (stats.byState[state] ?? 0), 0);
        if (total === 0 || count / total <= most) continue;
        const facts = await source.matching({ states: [...states] }, count);
        issues.push({
          severity,
          category: 'trust_distribution',
          message: `${count} of ${total} knowledge items (${Math.round((count / total) * 100)}%) are ${states.join(' or ')}`,
          knowledgeIds: facts.map(({ id }) => id),
          details: { [name]: count, total, percentage: count / total },
        });
      }
      return issues;
    },

    async stale_provisional(limit) {
      const madeBy = madeBefore(DEFAULT_STALE_PROVISIONAL_DAYS);
      const facts = await source.matching({ states: ['provisional'], madeBy }, limit);
      return issuesOf('stale_provisional', 'warning', facts, (fact) => ({
        message: `Knowledge #${fact.id} has been provisional for ${ageOf(fact)} days`,
        details: { fact: fact.fact, createdAt: fact.created_at, ageDays: ageOf(fact) },
      }));
    },

    async ontology_violation() {
      if (!ontology) return [];
      const { knowledge, associations } = known ?? (await readAll());
      return checkOntologyViolations(knowledge, associations, ontology);
    },
  };

  const issues: LintIssue[] = [];
  for (const [category, check] of Object.entries(checks)) {
    const left = maxIssues - issues.length;
    if (left <= 0) break;
    if (categories && !categories.includes(category as LintCategory)) continue;
    issues.push(...(await check(left)).slice(0, left));
  }
  return { issues, summary: summaryOf(issues), stats, generatedAt: now };
}
