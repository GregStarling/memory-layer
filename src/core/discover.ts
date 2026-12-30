import type { MemoryScope } from '../contracts/identity.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type {
  DiscoverOptions,
  DiscoveryReport,
  BridgeType,
  GraphStats,
} from '../contracts/discovery.js';
import { DISCOVER_DEFAULTS } from '../contracts/discovery.js';
import type { Association, KnowledgeMemory } from '../contracts/types.js';
import { adjacencyOf, endsOf, groupBy, truncate } from './cluster.js';
import { takingTurns } from './upkeep.js';

/**
 * Analyse the association graph for a scope and surface surprising
 * cross-memory connections using betweenness centrality, cross-class
 * bridge detection, and composite surprise scoring.
 *
 * This is a read-only analysis — no mutations to knowledge or associations.
 * What a caller has `read` already is not read again.
 */
export async function discover(
  adapter: StorageAdapter,
  scope: MemoryScope,
  options: DiscoverOptions = {},
  read: { knowledge?: KnowledgeMemory[]; associations?: Association[] } = {},
): Promise<DiscoveryReport> {
  const maxResults = options.maxResults ?? DISCOVER_DEFAULTS.maxResults;
  const minSurpriseScore = options.minSurpriseScore ?? DISCOVER_DEFAULTS.minSurpriseScore;
  const rawMaxDepth = options.maxDepth ?? DISCOVER_DEFAULTS.maxDepth;
  const maxDepth =
    Number.isFinite(rawMaxDepth) && rawMaxDepth >= 0
      ? Math.floor(rawMaxDepth)
      : DISCOVER_DEFAULTS.maxDepth;

  const associations = read.associations ?? adapter.listAssociations(scope);
  const knowledge = read.knowledge ?? adapter.getActiveKnowledgeMemory(scope);
  const facts = new Map(knowledge.map((fact) => [`knowledge:${fact.id}`, fact]));

  const graph = graphOf(associations);
  const totalNodes = graph.neighbours.length;
  const graphStats: GraphStats = {
    totalNodes,
    totalEdges: associations.length,
    avgDegree: totalNodes > 0 ? (2 * associations.length) / totalNodes : 0,
  };
  const starts = startsIn(totalNodes);
  const isSample = starts.length < totalNodes;
  const centrality = await betweenness(graph.neighbours, starts, maxDepth);

  const scored = associations
    .map((edge) => {
      const ends = endsOf(edge).map((key) => {
        const place = graph.placeOf.get(key)!;
        return {
          key,
          fact: facts.get(key),
          centrality: centrality[place],
          degree: graph.neighbours[place].length,
        };
      });
      return { edge, ends, score: surpriseOf(edge, ends) };
    })
    .filter(({ score }) => score >= minSurpriseScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults);

  return {
    surprises: scored.map(({ edge, ends, score }) => {
      const bridgeType = classifyBridge(edge, ends[0].fact, ends[1].fact);
      return {
        sourceId: ends[0].key,
        targetId: ends[1].key,
        score,
        explanation: explain(edge, bridgeType, ends, isSample),
        bridgeType,
      };
    }),
    graphStats,
    ...(isSample && { sampledNodes: starts.length }),
    timestamp: Date.now(),
  };
}

/** The things that associations connect, by the order in which they appear. */
function graphOf(associations: Association[]) {
  const linked = adjacencyOf(associations.map(endsOf));
  const placeOf = new Map([...linked.keys()].map((key, place) => [key, place]));
  const neighbours = [...linked.values()].map((others) =>
    [...others].map((other) => placeOf.get(other)!),
  );
  return { placeOf, neighbours };
}

/** In a graph of more nodes than this, paths are followed from some of them only. */
const MOST_NODES = 5_000;

/**
 * The nodes to follow paths from: all, or a sample that takes about as long as `MOST_NODES` do.
 * The same number of nodes always gives the same sample.
 */
function startsIn(nodes: number): number[] {
  if (nodes <= MOST_NODES) return Array.from({ length: nodes }, (_, i) => i);
  const starts = new Set<number>();
  const wanted = Math.ceil(MOST_NODES ** 2 / nodes);
  for (let seed = 1; starts.size < wanted; ) {
    seed = (seed * 48_271) % 2_147_483_647;
    starts.add(seed % nodes);
  }
  return [...starts];
}

/**
 * Betweenness of each node over the shortest paths from the given ones, of `maxDepth` steps at
 * most (Brandes). Each start costs what it reaches, however large the rest of the graph is.
 */
async function betweenness(
  neighbours: number[][],
  starts: number[],
  maxDepth: number,
): Promise<Float64Array> {
  const count = neighbours.length;
  // Swapping two leaves of one neighbour preserves all shortest paths at every depth.
  // Neither leaf is ever an intermediate node. Count their identical contributions once
  // per sampled leaf. Every non-leaf gets its own group.
  const groups = groupBy(starts, (i) => [neighbours[i].length === 1 ? neighbours[i][0] : -1 - i]);
  const centrality = new Float64Array(count);
  const depth = new Int32Array(count).fill(-1);
  const paths = new Float64Array(count);
  const share = new Float64Array(count);
  const reached = new Int32Array(count);
  const rested = takingTurns();
  for (const group of groups.values()) {
    const start = group[0];
    let found = 1;
    reached[0] = start;
    depth[start] = 0;
    paths[start] = 1;
    for (let i = 0; i < found && depth[reached[i]] < maxDepth; i += 1) {
      const node = reached[i];
      const below = depth[node] + 1;
      for (const next of neighbours[node]) {
        if (depth[next] < 0) {
          depth[next] = below;
          reached[found++] = next;
        }
        if (depth[next] === below) paths[next] += paths[node];
      }
    }
    for (let i = found - 1; i > 0; i -= 1) {
      const node = reached[i];
      const above = depth[node] - 1;
      for (const before of neighbours[node]) {
        if (depth[before] !== above) continue;
        share[before] += (paths[before] / paths[node]) * (1 + share[node]);
      }
      centrality[node] += group.length * share[node];
    }
    for (let i = 0; i < found; i += 1) {
      const node = reached[i];
      depth[node] = -1;
      paths[node] = share[node] = 0;
    }
    await rested();
  }
  // The scores rest on a scale on which a node that every path goes through has one half.
  const scale = 2 * (count > 2 ? (count - 1) * (count - 2) : 1) * (starts.length / count);
  return centrality.map((sum) => sum / scale);
}

interface End {
  key: string;
  fact: KnowledgeMemory | undefined;
  centrality: number;
  degree: number;
}

function surpriseOf(edge: Association, [source, target]: End[]): number {
  let score = 0;
  // Edges between different classes of knowledge, and between different kinds of things.
  if (source.fact && target.fact && source.fact.knowledge_class !== target.fact.knowledge_class) {
    score += 0.3;
  }
  if (edge.source_kind !== edge.target_kind) score += 0.1;
  // Bridges are central.
  score += Math.min(Math.max(source.centrality, target.centrality), 1) * 0.25;
  // Edges from what has few connections to what has many.
  const [fewest, most] = [source.degree, target.degree].sort((a, b) => a - b);
  score += (1 - fewest / most) * 0.15;
  score += (1 - edge.confidence) * 0.15;
  if (edge.association_type === 'contradicts') score += 0.15;
  return Math.min(score, 1);
}

function classifyBridge(
  edge: Association,
  source: KnowledgeMemory | undefined,
  target: KnowledgeMemory | undefined,
): BridgeType {
  if (edge.association_type === 'contradicts') return 'contradiction';
  if (['supersedes', 'derived_from'].includes(edge.association_type)) return 'causal';
  if (!source || !target) return 'semantic_overlap';
  // Shared subject indicates entity bridge
  if (source.fact_subject && source.fact_subject === target.fact_subject) return 'entity_shared';
  // Temporal proximity: created within 60 seconds of each other
  const apart = Math.abs(source.created_at - target.created_at);
  return apart < 60 ? 'temporal_proximity' : 'semantic_overlap';
}

function explain(
  edge: Association,
  bridgeType: BridgeType,
  [source, target]: End[],
  isSample: boolean,
): string {
  const [from, to] = [source, target].map(
    ({ key, fact }) => `"${fact ? truncate(fact.fact, 60) : key}"`,
  );
  const parts = [
    {
      contradiction: `Contradiction between ${from} and ${to}.`,
      causal: `Causal link: ${from} ${edge.association_type} ${to}.`,
      entity_shared: `Shared entity "${source.fact?.fact_subject}" connects ${from} and ${to}.`,
      temporal_proximity: `Temporally proximate memories: ${from} and ${to}.`,
      semantic_overlap: `Semantic overlap between ${from} and ${to}.`,
    }[bridgeType],
  ];
  const classes = [source, target].map(({ fact }) => fact?.knowledge_class);
  if (classes[0] && classes[1] && classes[0] !== classes[1]) {
    parts.push(`Bridges ${classes[0]} and ${classes[1]} classes.`);
  }
  if (Math.max(source.centrality, target.centrality) > 0.1) {
    parts.push(
      `High-centrality bridge node in the knowledge graph${isSample ? ', by a sample of its paths' : ''}.`,
    );
  }
  if (edge.confidence < 0.5) {
    parts.push(`Low confidence (${edge.confidence.toFixed(2)}) adds uncertainty.`);
  }
  return parts.join(' ');
}
