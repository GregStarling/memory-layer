import { OPERATOR } from '../../contracts/belief.js';
import type { Ref } from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import { aboutNode, addRuling, nodesAt, open, placeAt, stretchesOf } from './commit.js';
import { ask } from './program.js';
import type { Program } from './program.js';
import { CALLER } from './stand.js';

/**
 * What a host means that retires a fact itself: the claim is wrong, and so are the words that
 * say it. The store retires the row. The rulings are left unsettled, so that what was drawn from
 * the claim falls with the tenant's next commit. A row without a node gets none. `heard` are the
 * places where the claim was found that no source stands for: evidence of the extraction.
 */
export function* retirement(
  row: MemoryScope & { id: number },
  heard: Ref[] = [],
  now?: number,
): Program<void> {
  const draft = yield* open(row, now);
  const { graph } = draft;
  const claim = (yield* nodesAt(graph, { kind: 'fact', id: row.id })).find(
    ({ kind }) => kind === 'claim',
  );
  if (!claim) return;
  yield* graph.loadSupports([claim.node_id]);
  const sources = graph
    .supportsOf(claim.node_id)
    .filter(({ role, recipe }) => role === 'for' && recipe === null)
    .flatMap(({ inputs }) => inputs.map(graph.node))
    .filter(({ kind }) => kind === 'source');
  // Only an operator rules over an operator's words.
  const by = sources.some(({ voice }) => voice === 'operator') ? OPERATOR : CALLER;
  const about = { reason: 'caller', home_scope: draft.scope };
  addRuling(draft, by, { ...aboutNode(claim, row), ...about, act: 'reject' });
  // A taught fact has no words but the claim's own.
  const spoken = sources.filter(({ ref_kind }) => ref_kind !== 'fact');
  const found = heard
    // The whole of a turn says less than a stretch of it that is known.
    .filter(({ start }) => start !== undefined || spoken.length === 0)
    .map(placeAt);
  for (const stretch of stretchesOf([...spoken, ...found])) {
    addRuling(draft, by, { ...stretch, ...about, act: 'withdraw' });
  }
  const rulings = graph.change.rulings.map(({ event_id: _, ...ruling }) => ({
    ...ruling,
    settled: false,
  }));
  yield* ask({ op: 'commit', batch: { rulings } });
}
