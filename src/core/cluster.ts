import type { Association, KnowledgeMemory } from '../contracts/types.js';
import type { GraphReportSection } from '../contracts/graph-report.js';

/**
 * A cluster of related knowledge facts, identified by community detection.
 */
export interface KnowledgeCluster {
  /** Opaque cluster identifier (not persisted, computed per pass). */
  clusterId: number;
  /** Knowledge fact IDs in this cluster. */
  memberIds: number[];
  /** Top facts by degree within the cluster (limited for readability). */
  topFacts: Array<{ id: number; fact: string; degree: number }>;
  /** Cohesion score: ratio of intra-cluster edges to total possible edges (0..1). */
  cohesion: number;
  /** Number of edges within the cluster. */
  internalEdges: number;
}

/**
 * Relationships between clusters.
 */
export interface InterClusterRelationship {
  clusterA: number;
  clusterB: number;
  /** Number of edges connecting the two clusters. */
  edgeCount: number;
  /** Association types on those edges. */
  types: string[];
}

export interface ClusterResult {
  clusters: KnowledgeCluster[];
  interClusterRelationships: InterClusterRelationship[];
}

/**
 * Each end of the links with what it is linked to, both in the order in which they appear.
 */
export function adjacencyOf<Node>(links: Iterable<readonly [Node, Node]>): Map<Node, Set<Node>> {
  const linked = new Map<Node, Set<Node>>();
  const link = (from: Node, to: Node) => linked.set(from, (linked.get(from) ?? new Set()).add(to));
  for (const [a, b] of links) {
    link(a, b);
    link(b, a);
  }
  return linked;
}

export const joinsFacts = (edge: Association): boolean =>
  edge.source_kind === 'knowledge' && edge.target_kind === 'knowledge';

/**
 * Label propagation community detection.
 *
 * Each node starts with its own label. In each iteration, each node adopts
 * the most frequent label among its neighbors (ties broken by smallest label).
 * Converges when no labels change, or after maxIterations.
 */
function labelPropagation(adj: Map<number, Set<number>>, maxIterations = 20): Map<number, number> {
  const nodes = [...adj.keys()];
  // Initialize: each node is its own label
  const labels = new Map(nodes.map((node) => [node, node]));

  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;

    // Deterministic shuffle using iteration-seeded permutation so identical
    // graphs always yield the same cluster assignments.
    const seed = iter * 2654435761; // Knuth multiplicative hash
    for (let i = nodes.length - 1; i > 0; i--) {
      const j = Math.abs((seed + i * 2246822519) | 0) % (i + 1);
      [nodes[i], nodes[j]] = [nodes[j], nodes[i]];
    }

    for (const node of nodes) {
      // Count neighbor labels
      const labelCounts = new Map<number, number>();
      for (const neighbor of adj.get(node)!) {
        const neighborLabel = labels.get(neighbor)!;
        labelCounts.set(neighborLabel, (labelCounts.get(neighborLabel) ?? 0) + 1);
      }

      // Find max count, break ties by smallest label
      let bestLabel = labels.get(node)!;
      let bestCount = 0;
      for (const [label, count] of labelCounts) {
        if (count > bestCount || (count === bestCount && label < bestLabel)) {
          bestLabel = label;
          bestCount = count;
        }
      }

      if (bestLabel !== labels.get(node)) {
        labels.set(node, bestLabel);
        changed = true;
      }
    }

    if (!changed) break;
  }

  return labels;
}

/**
 * Compute clusters over the knowledge association graph using label propagation.
 * Clusters are ephemeral — computed on each pass, not persisted.
 */
export function computeClusters(
  knowledge: KnowledgeMemory[],
  associations: Association[],
  options: { maxTopFacts?: number; minClusterSize?: number } = {},
): ClusterResult {
  const maxTopFacts = options.maxTopFacts ?? 5;
  const minClusterSize = options.minClusterSize ?? 2;

  const knowledgeIds = new Set(knowledge.map((k) => k.id));
  const knowledgeById = new Map(knowledge.map((k) => [k.id, k]));
  const between = associations.filter(
    (edge) =>
      joinsFacts(edge) &&
      edge.source_id !== edge.target_id &&
      knowledgeIds.has(edge.source_id) &&
      knowledgeIds.has(edge.target_id),
  );
  const adj = adjacencyOf(between.map((edge) => [edge.source_id, edge.target_id]));

  // Run label propagation
  const labels = labelPropagation(adj);

  const clusterMembers = groupBy(labels.keys(), (id) => [labels.get(id)!]);

  const nodeToClusterId = new Map<number, number>();
  const clusters = [...clusterMembers.values()]
    .filter((members) => members.length >= minClusterSize)
    .map((members, clusterId): KnowledgeCluster => {
      for (const id of members) nodeToClusterId.set(id, clusterId);
      const degreeOf = (id: number): number =>
        [...adj.get(id)!].filter((other) => labels.get(other) === labels.get(id)).length;
      const facts = members.map((id) => ({
        id,
        fact: knowledgeById.get(id)?.fact ?? '',
        degree: degreeOf(id),
      }));
      // Each edge is counted from both of its ends.
      const internalEdges = facts.reduce((sum, { degree }) => sum + degree, 0) / 2;
      const possibleEdges = (members.length * (members.length - 1)) / 2;
      return {
        clusterId,
        memberIds: members.sort((a, b) => a - b),
        topFacts: facts.sort((a, b) => b.degree - a.degree).slice(0, maxTopFacts),
        cohesion: possibleEdges > 0 ? internalEdges / possibleEdges : 0,
        internalEdges,
      };
    })
    .sort((a, b) => b.memberIds.length - a.memberIds.length);

  const bridges = new Map<string, InterClusterRelationship>();
  for (const edge of associations) {
    if (!joinsFacts(edge)) continue;
    const ends = [edge.source_id, edge.target_id].map((id) => nodeToClusterId.get(id));
    const [clusterA, clusterB] = ends.sort((a, b) => a! - b!);
    if (clusterA == null || clusterB == null || clusterA === clusterB) continue;
    const key = `${clusterA}:${clusterB}`;
    const bridge = bridges.get(key) ?? { clusterA, clusterB, edgeCount: 0, types: [] };
    bridges.set(key, bridge);
    bridge.edgeCount += 1;
    if (!bridge.types.includes(edge.association_type)) bridge.types.push(edge.association_type);
  }
  const interClusterRelationships = [...bridges.values()];
  interClusterRelationships.sort((a, b) => b.edgeCount - a.edgeCount);

  return { clusters, interClusterRelationships };
}

/**
 * Format cluster results as a GraphReportSection for inclusion in graph reports.
 */
export function formatClustersAsSection(result: ClusterResult): GraphReportSection | null {
  if (result.clusters.length === 0) return null;

  const lines = result.clusters.slice(0, 5).map((cluster) => {
    const topFactLabels = cluster.topFacts
      .slice(0, 3)
      .map((f) => truncate(f.fact, 60))
      .join('; ');
    return `- **Cluster ${cluster.clusterId}** (${cluster.memberIds.length} facts, cohesion ${cluster.cohesion.toFixed(2)}): ${topFactLabels}`;
  });

  const bridges = result.interClusterRelationships.slice(0, 3);
  if (bridges.length > 0) {
    lines.push(
      '',
      '**Bridges:**',
      ...bridges.map(
        (rel) =>
          `- Cluster ${rel.clusterA} ↔ Cluster ${rel.clusterB}: ${rel.edgeCount} edge(s) [${rel.types.join(', ')}]`,
      ),
    );
  }

  return {
    title: 'Knowledge Clusters',
    content: lines.join('\n'),
    priority: 8,
  };
}

/**
 * Given a set of seed knowledge IDs and cluster results, return related
 * IDs from the same clusters. Useful for retrieval expansion — facts in
 * the same cluster are topically related.
 */
export function expandFromClusters(
  seedIds: number[],
  clusterResult: ClusterResult,
  maxExpansion = 10,
): number[] {
  const seeds = new Set(seedIds);
  const related = clusterResult.clusters
    .filter(({ memberIds }) => memberIds.some((id) => seeds.has(id)))
    .flatMap(({ memberIds }) => memberIds.filter((id) => !seeds.has(id)));
  return [...new Set(related)].slice(0, maxExpansion);
}

/** The names of what an association connects. */
export const endsOf = (edge: Association): [source: string, target: string] => [
  `${edge.source_kind}:${edge.source_id}`,
  `${edge.target_kind}:${edge.target_id}`,
];

export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + '...';
}

export function groupBy<Item, Name>(
  items: Iterable<Item>,
  namesOf: (item: Item) => Name[],
): Map<Name, Item[]> {
  const groups = new Map<Name, Item[]>();
  for (const item of items) {
    for (const name of namesOf(item)) {
      const group = groups.get(name);
      if (group) group.push(item);
      else groups.set(name, [item]);
    }
  }
  return groups;
}
