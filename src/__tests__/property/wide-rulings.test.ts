import { expect, it } from 'vitest';
import type { BeliefNode, BeliefRuling } from '../../contracts/belief.js';
import { normalizeScope } from '../../contracts/identity.js';
import { Graph } from '../../core/belief/graph.js';
import { run } from '../../core/belief/program.js';

const scope = normalizeScope({ tenant_id: 'test', system_id: 'agent', scope_id: 'room' });
const rejection: BeliefRuling = {
  ruling_id: 1, event_id: '2', act: 'reject', reach: 'tenant', home_scope: scope,
  ref_kind: null, ref_id: null, node_id: null, start_offset: null, end_offset: null,
  claim_key: 'ticket', slot_key: null, value_key: null, ruled_at: 2, by_principal: 'owner',
  by_voice: 'operator', reason: 'incorrect', refers_to: null, proposes: null,
  replacement: null, settled: false,
};
const claim: BeliefNode = {
  ...scope, node_id: 1, ref_kind: 'fact', ref_id: 1, kind: 'claim', visibility_class: 'private',
  start_offset: -1, end_offset: -1, origin: null, voice: 'person', occasion: null,
  stance: null, said_at: 1, carried_state: null, claim_key: rejection.claim_key,
  slot_key: null, value_key: null, event_id: '1', standing: 'trusted', level: 1,
  voices: 1, authority: 1, witness: 1,
};

// A million-memory import can put more rows under one ruling than fit in a JS argument list.
it('rejects every matching claim regardless of batch size or storage order', { timeout: 120_000 }, () => {
  for (const size of [0, 1, 31, 1024, 160_000]) {
    const matches = Array.from({ length: size }, (_, i) => {
      const id = size - i;
      return { ...claim, node_id: id, ref_id: id, witness: id };
    });
    const changed = run(new Graph().recompute([rejection]), (request) => {
      if (request.op === 'find' && request.by === 'claim') return matches;
      if (request.op === 'rulings') return [rejection];
      return [];
    });
    expect(changed.size).toBe(size);
    expect(matches.every(({ node_id }) => changed.get(node_id)?.standing === 'rejected')).toBe(true);
  }
});

// A summary or imported conclusion may have more premises than fit in a call to Math.min.
it('uses the weakest voice and the deepest level across every input', { timeout: 120_000 }, () => {
  for (const size of [1, 31, 1024, 160_000]) {
    const inputs = Array.from({ length: size }, (_, i) => i + 2);
    const graph = new Graph();
    graph.addSupport({
      support_id: -1, role: 'for', inputs, out_node: 1, recipe: 'combined', event_id: '2',
    });
    const result = run(graph.recompute(), (request) => {
      if (request.op !== 'nodes') return [];
      return request.ids.map((id): BeliefNode => id === 1 ? { ...claim, voice: null, standing: 'rejected', witness: null } : {
        ...claim, node_id: id, ref_id: id, level: id === size + 1 ? 5 : 1,
        voice: id === Math.floor(size / 2) + 2 ? 'model' : 'person',
      });
    });
    expect(result.get(1)).toMatchObject({ voice: 'model', standing: 'candidate', level: 6, witness: -1 });
  }
});
