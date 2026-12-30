import { evenBeforeUpgrade, runBeliefs } from '../adapters/shared/beliefs.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { ReverificationCadence } from '../contracts/storage.js';
import type { KnowledgeEvidence, KnowledgeMemory } from '../contracts/types.js';
import { hear } from './belief/extract.js';
import { computeNextReverificationAt } from './knowledge-lifecycle.js';
import { createUpkeep } from './upkeep.js';
import { nowSeconds } from './validation.js';

/** A way of doing things is a strategy once it has worked, an anti-pattern once it mostly fails. */
function classByUse(
  { knowledge_class: held, knowledge_state: state }: KnowledgeMemory,
  successes: number,
  failures: number,
): KnowledgeMemory['knowledge_class'] {
  if (failures > successes && ['strategy', 'procedure'].includes(held)) return 'anti_pattern';
  return successes > 0 && state === 'trusted' && held === 'procedure' ? 'strategy' : held;
}

/** Hears again what a host recorded for the facts, and gives them as they stand then. */
export async function reverify(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  facts: KnowledgeMemory[],
  cadence: ReverificationCadence,
): Promise<KnowledgeMemory[]> {
  const told: { fact: KnowledgeMemory; evidence: KnowledgeEvidence[] }[] = [];
  for (const fact of facts) {
    told.push({ fact, evidence: await adapter.listKnowledgeEvidenceForKnowledge(fact.id) });
  }
  const heard = await evenBeforeUpgrade(adapter, (store) =>
    runBeliefs(store, () => hear(scope, told), scope),
  );
  const now = nowSeconds();
  const patches = told.map(({ evidence }, i) => {
    const outcomes = (wanted: KnowledgeEvidence['outcome']) =>
      evidence.filter(
        ({ support_polarity, outcome }) => support_polarity === 'supports' && outcome === wanted,
      ).length;
    const [successes, failures] = [outcomes('success'), outcomes('failure')];
    return {
      knowledge_class: classByUse(heard[i], successes, failures),
      last_verified_at: now,
      next_reverification_at: computeNextReverificationAt(
        { ...heard[i], last_verified_at: now },
        cadence,
      ),
      failed_use_count: Math.max(heard[i].failed_use_count, failures),
    };
  });
  await createUpkeep(adapter, scope).update(new Map(heard.map(({ id }, i) => [id, patches[i]])));
  return heard.map((fact, i) => ({ ...fact, ...patches[i] }));
}
