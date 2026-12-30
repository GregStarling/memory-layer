import type { MemoryScope } from '../contracts/identity.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type {
  GraphReport,
  GraphReportOptions,
  GraphReportSection,
} from '../contracts/graph-report.js';
import { GRAPH_REPORT_DEFAULTS } from '../contracts/graph-report.js';
import { ValidationError } from '../contracts/errors.js';
import { discover } from './discover.js';
import { lintKnowledge } from './knowledge-lint.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { computeClusters, formatClustersAsSection, truncate } from './cluster.js';
import { nowSeconds } from './validation.js';

const SECTION_LIMITS = {
  surprises: 5,
  issues: 5,
  highDegree: 10,
} as const;

const SECTION_NAMES = [
  'surprises',
  'issues',
  'high_degree',
  'gaps',
  'contradictions',
  'changes',
  'expiring',
  'clusters',
] as const;

/**
 * Produce a compact orientation artifact for system-prompt injection.
 *
 * Combines discover surprises, lint issues, high-degree knowledge facts,
 * knowledge gaps, active contradictions, recent changes, and soon-to-expire
 * temporal facts into structured markdown sections under a configurable
 * token budget (default 2000).
 */
export async function getGraphReport(
  adapter: StorageAdapter,
  scope: MemoryScope,
  options: GraphReportOptions = {},
): Promise<GraphReport> {
  const tokenBudget = options.tokenBudget ?? GRAPH_REPORT_DEFAULTS.tokenBudget;
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    throw new ValidationError("Memory validation: 'tokenBudget' must be a positive finite number");
  }
  const include = options.includeSections
    ? new Set(options.includeSections)
    : new Set<string>(SECTION_NAMES);

  const standing = adapter.getActiveKnowledgeMemory(scope);
  const allAssociations = adapter.listAssociations(scope);
  const tags = options.filterByTags ?? [];
  const knowledge = standing.filter(
    (fact) => tags.length === 0 || tags.some((tag) => fact.tags.includes(tag)),
  );
  const facts = new Map(knowledge.map((fact) => [fact.id, fact]));
  const isShown = (kind: string, id: number): boolean =>
    tags.length === 0 || kind !== 'knowledge' || facts.has(id);
  // When tag-filtered, only include associations where both ends are in the filtered set
  const associations = allAssociations.filter(
    (edge) =>
      isShown(edge.source_kind, edge.source_id) && isShown(edge.target_kind, edge.target_id),
  );
  const now = nowSeconds();

  const sections: GraphReportSection[] = [];
  const add = (title: string, priority: number, lines: string[]): void => {
    if (lines.length > 0) sections.push({ title, content: lines.join('\n'), priority });
  };

  if (include.has('surprises')) {
    // Some of the results may have to go because of their tags.
    const maxResults = SECTION_LIMITS.surprises * (tags.length > 0 ? 3 : 1);
    const { surprises } = await discover(
      adapter,
      scope,
      { maxResults },
      { knowledge: standing, associations: allAssociations },
    );
    const isShownNode = (node: string): boolean => {
      const [kind, id] = node.split(':');
      return isShown(kind, Number(id));
    };
    const shown = surprises
      .filter((s) => isShownNode(s.sourceId) && isShownNode(s.targetId))
      .slice(0, SECTION_LIMITS.surprises)
      .map(
        (s, i) => `${i + 1}. **${s.bridgeType}** (score ${s.score.toFixed(2)}): ${s.explanation}`,
      );
    add('Surprising Connections', 1, shown);
  }

  if (include.has('issues')) {
    const { issues } = await lintKnowledge(
      wrapSyncAdapter(adapter),
      scope,
      { maxIssues: SECTION_LIMITS.issues },
      undefined,
      { knowledge, associations: allAssociations },
    );
    const lines = issues.map(
      (issue, i) => `${i + 1}. [${issue.severity}] **${issue.category}**: ${issue.message}`,
    );
    add('Knowledge Issues', 2, lines);
  }

  if (include.has('high_degree')) {
    const degree = new Map<number, number>();
    const count = (kind: string, id: number): void => {
      if (kind === 'knowledge') degree.set(id, (degree.get(id) ?? 0) + 1);
    };
    for (const edge of associations) {
      count(edge.source_kind, edge.source_id);
      count(edge.target_kind, edge.target_id);
    }
    const lines = [...degree]
      .filter(([id]) => facts.has(id))
      .sort((a, b) => b[1] - a[1])
      .slice(0, SECTION_LIMITS.highDegree)
      .map(([id, connections]) => {
        const { fact, knowledge_class: held } = facts.get(id)!;
        return `- **${truncate(fact, 80)}** (${connections} connections, ${held})`;
      });
    add('High-Degree Facts', 3, lines);
  }

  // Trusted facts with little evidence
  if (include.has('gaps')) {
    const lines = knowledge
      .filter((k) => k.knowledge_state === 'trusted' && k.evidence_count <= 1)
      .sort((a, b) => a.trust_score - b.trust_score)
      .slice(0, 5)
      .map(
        (k) =>
          `- ${truncate(k.fact, 80)} (trust ${k.trust_score.toFixed(2)}, evidence: ${k.evidence_count})`,
      );
    add('Knowledge Gaps', 4, lines);
  }

  if (include.has('contradictions')) {
    const label = (id: number): string => truncate(facts.get(id)?.fact ?? `knowledge:${id}`, 50);
    const lines = associations
      .filter(
        (edge) =>
          edge.association_type === 'contradicts' &&
          edge.source_kind === 'knowledge' &&
          edge.target_kind === 'knowledge',
      )
      .slice(0, 5)
      .map((edge) => `- "${label(edge.source_id)}" ↔ "${label(edge.target_id)}"`);
    add('Active Contradictions', 5, lines);
  }

  if (include.has('changes')) {
    const lines = knowledge
      .filter((k) => k.created_at >= now - 86_400)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 5)
      .map((k) => `- [${k.knowledge_state}] ${truncate(k.fact, 80)}`);
    add('Recent Changes', 6, lines);
  }

  if (include.has('expiring')) {
    const lines = knowledge
      .flatMap(({ fact, valid_until: until }) =>
        until != null && until > now && until <= now + 7 * 86_400 ? [{ fact, until }] : [],
      )
      .sort((a, b) => a.until - b.until)
      .slice(0, 5)
      .map(
        ({ fact, until }) =>
          `- ${truncate(fact, 80)} (expires in ${Math.ceil((until - now) / 86_400)}d)`,
      );
    add('Expiring Soon', 7, lines);
  }

  if (include.has('clusters')) {
    const section = formatClustersAsSection(computeClusters(knowledge, associations));
    if (section) sections.push(section);
  }

  // Enforce token budget by trimming sections from lowest priority
  const trimmed = enforceTokenBudget(sections, tokenBudget);

  const tokenEstimate = trimmed.reduce(
    (sum, s) => sum + estimateTokens(s.content) + estimateTokens(s.title),
    0,
  );

  return {
    sections: trimmed,
    tokenEstimate,
    generatedAt: new Date().toISOString(),
  };
}

function estimateTokens(text: string): number {
  // Rough estimate: ~4 chars per token
  return Math.ceil(text.length / 4);
}

function enforceTokenBudget(sections: GraphReportSection[], budget: number): GraphReportSection[] {
  const result: GraphReportSection[] = [];
  let left = budget;
  // A lower number comes first.
  for (const section of [...sections].sort((a, b) => a.priority - b.priority)) {
    const title = estimateTokens(section.title);
    const cost = title + estimateTokens(section.content);
    if (cost > left) {
      const content = section.content.slice(0, (left - title) * 4);
      if (left - title > 10) result.push({ ...section, content });
      break;
    }
    result.push(section);
    left -= cost;
  }
  return result;
}
