/** What SQLite finds by index for maintenance is what looking at every fact finds. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { KEPT, NEVER_JUDGED } from '../../adapters/shared/input.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import {
  KNOWLEDGE_CLASSES,
  type Association,
  type KnowledgeMemory,
  type KnowledgeState,
} from '../../contracts/types.js';
import type {
  BeliefNode, BeliefSupport, Standing, StoreReply, StoreRequest,
} from '../../contracts/belief.js';
import { normalizeScope } from '../../contracts/identity.js';
import { NEW, NO_KEYS, NO_SOURCE } from '../../core/belief/commit.js';
import { foundedAmong } from '../../core/belief/extract.js';
import { run } from '../../core/belief/program.js';
import { discover } from '../../core/discover.js';
import { lintKnowledge } from '../../core/knowledge-lint.js';
import { answersOf } from '../../core/upkeep.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import { makeScope } from '../test-helpers.js';
import { check, type Property, type Rng } from './kit.js';

const NOW = 1_800_000_000;
const CADENCE = { core: 50, other: 20 };
const STATES: KnowledgeState[] = ['trusted', 'provisional', 'disputed', 'candidate'];
const scope = makeScope();
const OTHERS = makeScope({ tenant_id: 'other' });

interface Fact {
  isElsewhere: boolean;
  isGone: boolean;
  state: KnowledgeState;
  class: KnowledgeMemory['knowledge_class'];
  notes: string | null;
  madeAgo: number;
  /** Before now, or null for never. */
  confirmedAgo: number | null;
  verifiedAgo: number | null;
  dueIn: number | null;
  reads: number;
  evidence: number;
}
interface Case {
  facts: Fact[];
  /** Places of facts, and whether they contradict each other. */
  links: Array<[from: number, to: number, isContradiction: boolean]>;
  limit: number;
}

function generate(rng: Rng): Case {
  const ago = () => rng.int(80);
  const facts = Array.from({ length: 1 + rng.int(12) }, () => ({
    isElsewhere: rng.chance(0.15),
    isGone: rng.chance(0.1),
    state: rng.pick(STATES),
    class: rng.pick(KNOWLEDGE_CLASSES),
    notes: rng.pick([null, null, 'seen', NEVER_JUDGED, KEPT]),
    madeAgo: ago(),
    confirmedAgo: rng.chance(0.3) ? ago() : null,
    verifiedAgo: rng.chance(0.3) ? ago() : null,
    dueIn: rng.chance(0.6) ? rng.int(100) - 50 : null,
    reads: rng.int(3),
    evidence: rng.int(3),
  }));
  const place = () => rng.int(facts.length);
  return {
    facts,
    links: Array.from({ length: rng.int(6) }, () => [place(), place(), rng.chance(0.6)]),
    limit: 1 + rng.int(6),
  };
}

function open({ facts, links }: Case) {
  const adapter = createSQLiteAdapter(':memory:');
  const ids = facts.map((fact, i) => {
    const { id } = adapter.insertKnowledgeMemory({
      ...(fact.isElsewhere ? OTHERS : scope),
      fact: `fact ${i}`,
      fact_type: 'entity',
      source: 'manual',
      confidence: 'medium',
      knowledge_state: fact.state,
      knowledge_class: fact.class,
      verification_notes: fact.notes,
      created_at: NOW - fact.madeAgo,
      last_confirmed_at: fact.confirmedAgo === null ? null : NOW - fact.confirmedAgo,
      last_verified_at: fact.verifiedAgo === null ? null : NOW - fact.verifiedAgo,
      next_reverification_at: fact.dueIn === null ? null : NOW + fact.dueIn,
      evidence_count: fact.evidence,
      trust_score: 0.5,
    });
    for (let read = 0; read < fact.reads; read += 1) adapter.touchKnowledgeMemory(id);
    if (fact.isGone) adapter.retireKnowledgeMemory(id, NOW);
    return id;
  });
  for (const [from, to, isContradiction] of links) {
    // Somebody else has a link as broken as ours.
    for (const owner of [scope, OTHERS]) {
      const task = adapter.insertWorkItem({ ...owner, title: 'Look', kind: 'objective' });
      adapter.insertAssociation({
        ...{ ...owner, source_kind: 'knowledge', source_id: ids[from] },
        ...{ target_kind: 'work_item', target_id: task.id, association_type: 'related_to' },
      });
      if (isContradiction) adapter.deleteWorkItem(task.id);
    }
    try {
      adapter.insertAssociation({
        ...scope,
        source_kind: 'knowledge',
        source_id: ids[from],
        target_kind: 'knowledge',
        target_id: ids[to],
        association_type: isContradiction ? 'contradicts' : 'supports',
      });
    } catch {
      // The same link again.
    }
  }
  return adapter;
}

function* shrink({ facts, links, limit }: Case): Iterable<Case> {
  for (let i = 0; i < links.length; i += 1) yield { facts, links: links.toSpliced(i, 1), limit };
  for (let i = 0; i < facts.length; i += 1) {
    if (links.some((link) => link.includes(i))) continue;
    const moved = (place: number) => (place > i ? place - 1 : place);
    const kept = links.map(([from, to, is]): Case['links'][number] => [moved(from), moved(to), is]);
    if (facts.length > 1) yield { facts: facts.toSpliced(i, 1), links: kept, limit };
  }
}

describe('upkeep', () => {
  afterEach(() => void vi.useRealTimers());

  it('finds by index what looking at every fact finds', async () => {
    const property: Property<Case> = {
      name: 'upkeep by index',
      generate,
      shrink,
      runs: 60,
      async test(value) {
        const adapter = open(value);
        const all = adapter.getActiveKnowledgeMemory(scope);
        const plain = answersOf(all);
        const ids = (facts: KnowledgeMemory[]) => facts.map(({ id }) => id);
        expect(ids(adapter.listDueKnowledge!(scope, CADENCE, NOW, value.limit))).toEqual(
          ids(plain.listDueKnowledge(CADENCE, NOW, value.limit)),
        );
        const misdated = ids(plain.listMisdatedKnowledge(CADENCE, NOW, 100)).sort((a, b) => a - b);
        const found = ids(adapter.listMisdatedKnowledge!(scope, CADENCE, NOW, 100));
        expect(found.sort((a, b) => a - b)).toEqual(misdated);
        for (const knowledge_class of KNOWLEDGE_CLASSES) {
          const kind = {
            knowledge_state: value.facts[0].state,
            knowledge_class,
            before: NOW - 8 * value.limit,
            maxReads: 1,
          };
          for (const after of [null, ...all]) {
            expect(ids(adapter.listIdleKnowledge!(scope, kind, after, value.limit))).toEqual(
              ids(plain.listIdleKnowledge(kind, after, value.limit)),
            );
          }
        }
        const byKind = (counts: object[]) => counts.map((count) => JSON.stringify(count)).sort();
        expect(byKind(adapter.countKnowledge!(scope))).toEqual(byKind(plain.countKnowledge()));

        const broken: number[] = [];
        for (let cursor: number | null = 0; cursor !== null;) {
          const page = adapter.listBrokenAssociations!(scope, { cursor, limit: value.limit });
          broken.push(...page.items.map(({ id }) => id));
          cursor = page.nextCursor;
        }
        const isBroken = ({ target_kind: kind, target_id: id }: Association) =>
          kind === 'work_item' && !adapter.getWorkItemById(id);
        const byLooking = adapter.listAssociations(scope).filter(isBroken);
        expect(broken).toEqual(byLooking.map(({ id }) => id).sort((a, b) => a - b));

        const store = wrapSyncAdapter(adapter);
        const options = { minOrphanAgeDays: 0, maxIssues: value.limit };
        const read = { knowledge: all, associations: adapter.listAssociations(scope) };
        const bySql = await lintKnowledge(store, scope, options);
        const byHand = await lintKnowledge(store, scope, options, undefined, read);
        expect(bySql.issues).toEqual(byHand.issues);
        expect(bySql.issues.length).toBeLessThanOrEqual(value.limit);
        adapter.close();
      },
    };
    await check(property);
  });

  it('changes a set of facts as it changes each of them', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1000 });
    await check<Case & { patched: Array<[place: number, trust: number]>; retired: number[] }>({
      name: 'upkeep in sets',
      generate(rng) {
        const value = generate(rng);
        const places = value.facts.map((_, i) => i).filter(() => rng.chance(0.6));
        return {
          ...value,
          patched: places.map((place) => [place, rng.int(3) / 4]),
          retired: value.facts.map((_, i) => i).filter(() => rng.chance(0.4)),
        };
      },
      *shrink(value) {
        for (const i of value.patched.keys())
          yield { ...value, patched: value.patched.toSpliced(i, 1) };
        for (const i of value.retired.keys())
          yield { ...value, retired: value.retired.toSpliced(i, 1) };
      },
      runs: 40,
      test(value) {
        const [inSets, oneByOne] = [open(value), open(value)];
        const idAt = (place: number) => place + 1;
        const patches = new Map(
          value.patched.map(([place, trust]) => [
            idAt(place),
            { trust_score: trust, next_reverification_at: NOW + place },
          ]),
        );
        inSets.updateKnowledgeMemories!(patches);
        for (const [id, patch] of patches) oneByOne.updateKnowledgeMemory(id, patch);
        const retired = value.retired.map(idAt);
        const isKnown = (id: number) => inSets.getKnowledgeMemoryById(id)!;
        const standing = retired.filter((id) => isKnown(id).retired_at === null);
        expect(inSets.retireKnowledgeMemories!(retired.map(isKnown), NOW)).toEqual(standing);
        for (const id of retired) {
          oneByOne.retireKnowledgeMemory(id, NOW, { reason: 'maintenance' });
        }
        const [set, each] = [inSets, oneByOne].map((adapter) => ({
          facts: value.facts.map((_, i) => adapter.getKnowledgeMemoryById(idAt(i))),
          events: adapter
            .listMemoryEvents(scope, { limit: 1_000 })
            .events.filter(({ entity_kind: kind }) => kind === 'knowledge_memory')
            .map(({ event_type, entity_id, payload }) => ({ event_type, entity_id, payload })),
        }));
        expect(set).toEqual(each);
        inSets.close();
        oneByOne.close();
      },
    });
  });

  it('gives an edge the centrality that all shortest paths together give', async () => {
    type Graph = { nodes: number; edges: Array<[number, number]> };
    /** For each pair the share of its shortest paths that go through a node, counted one by one. */
    function centralityOf({ nodes, edges }: Graph, depth: number): number[] {
      const isLinked = (a: number, b: number) =>
        edges.some(([from, to]) => (from === a && to === b) || (from === b && to === a));
      const through = Array.from({ length: nodes }, () => 0);
      for (let from = 0; from < nodes; from += 1) {
        for (let to = from + 1; to < nodes; to += 1) {
          let paths = [[from]];
          const seen = new Set([from]);
          while (paths.length > 0 && !paths.some((path) => path.at(-1) === to)) {
            const next = paths.flatMap((path) =>
              [...through.keys()]
                .filter((node) => !seen.has(node) && isLinked(path.at(-1)!, node))
                .map((node) => [...path, node]),
            );
            for (const path of next) seen.add(path.at(-1)!);
            paths = next;
          }
          const shortest = paths.filter((path) => path.at(-1) === to && path.length <= depth + 1);
          for (const path of shortest) {
            for (const node of path.slice(1, -1)) through[node] += 1 / shortest.length;
          }
        }
      }
      // On the scale of the scores, a node that all paths go through has one half.
      const pairs = ((nodes - 1) * (nodes - 2)) / 2;
      return through.map((sum) => (pairs > 0 ? sum / pairs / 2 : 0));
    }

    await check<Graph>({
      name: 'centrality',
      examples: [
        // Leaves on either side of a cycle, two equal shortest paths and a duplicate edge.
        { nodes: 9, edges: [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [4, 6], [5, 6], [6, 7], [6, 8], [7, 6]] },
        { nodes: 7, edges: [[0, 1], [0, 2], [0, 3], [4, 5], [4, 6]] },
      ],
      generate: (rng) => {
        const size = 2 + rng.int(8);
        const edges = Array.from({ length: 1 + rng.int(12) }, (): [number, number] => {
          const from = rng.int(size);
          return [from, (from + 1 + rng.int(size - 1)) % size];
        });
        const named = [...new Set(edges.flat())];
        return {
          nodes: named.length,
          edges: edges.map(([a, b]) => [named.indexOf(a), named.indexOf(b)]),
        };
      },
      *shrink({ edges }) {
        for (let i = 0; i < edges.length; i += 1) {
          const kept = edges.toSpliced(i, 1);
          const named = [...new Set(kept.flat())];
          if (kept.length === 0) continue;
          yield {
            nodes: named.length,
            edges: kept.map(([a, b]) => [named.indexOf(a), named.indexOf(b)]),
          };
        }
      },
      runs: 60,
      async test(graph) {
        const associations = graph.edges.map(([from, to], id) => ({
          ...{ id, source_kind: 'knowledge', source_id: from + 1 },
          ...{ target_kind: 'knowledge', target_id: to + 1 },
          ...{ association_type: 'related_to', confidence: 1 },
        })) as Association[];
        const adapter = createSQLiteAdapter(':memory:');
        try {
          for (const maxDepth of [100, graph.nodes % 4]) {
            const report = await discover(
              adapter,
              scope,
              { maxResults: 100, maxDepth, minSurpriseScore: 0 },
              { knowledge: [], associations },
            );
            const centrality = centralityOf(graph, maxDepth);
            const degree = [...centrality.keys()].map(
              (node) =>
                new Set(graph.edges.flatMap(([a, b]) => (a === node ? [b] : b === node ? [a] : [])))
                  .size,
            );
            const expected = graph.edges.map(([a, b]) => {
              const [fewest, most] = [degree[a], degree[b]].sort((x, y) => x - y);
              return Math.max(centrality[a], centrality[b]) * 0.25 + (1 - fewest / most) * 0.15;
            });
            const scores = report.surprises.map(({ score }) => score);
            for (const [i, score] of expected.sort((a, b) => b - a).entries()) {
              expect(scores[i]).toBeCloseTo(score, 10);
            }
          }
        } finally {
          adapter.close();
        }
      },
    });
  });
});

/**
 * A rejected premise can itself have a sound derivation. A second, weak source keeps
 * the conclusion visible for now, but cannot give it the lifetime of that dead path.
 */
it('only live derivations can give a conclusion the lifetime of its premises', () => {
  const states: Standing[] = [
    'trusted', 'provisional', 'candidate', 'disputed', 'superseded', 'rejected',
  ];
  for (const middle of states) {
    for (const alternative of states) {
      for (const cyclic of [true, false]) {
        const nodes: BeliefNode[] = [states[0], middle, alternative, states[2]].map(
          (standing, i) => ({
            ...normalizeScope(scope),
            ...NO_SOURCE,
            ...NO_KEYS,
            ...NEW,
            kind: 'claim',
            ref_kind: 'fact',
            visibility_class: 'private',
            node_id: i + 1,
            ref_id: i + 1,
            start_offset: -1,
            end_offset: -1,
            event_id: '1',
            standing,
          }),
        );
        const edge = (out: number, input: number): BeliefSupport => ({
          out_node: out,
          inputs: [input],
          role: 'for',
          recipe: 'derive',
          event_id: '1',
          support_id: 10 * out + input,
        });
        const links = [edge(4, 2), edge(4, 3), edge(2, cyclic ? 4 : 1)];
        const answer = (request: StoreRequest): StoreReply => {
          switch (request.op) {
            case 'find': return [nodes[3]];
            case 'nodes': return nodes.filter((node) => request.ids.includes(node.node_id));
            case 'supports': return links.filter((link) => request.out.includes(link.out_node));
            case 'facts': return [];
            default: throw new Error(request.op);
          }
        };
        const livePath = middle === 'trusted' ||
          (!cyclic && (middle === 'candidate' || middle === 'provisional'));
        const keeps = livePath || alternative === 'trusted';
        const why = JSON.stringify({ middle, alternative, cyclic });
        expect(run(foundedAmong([4]), answer), why).toEqual(keeps ? [4] : []);
      }
    }
  }
});
