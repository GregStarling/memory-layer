import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { KnowledgeMemory, WorkingMemory } from '../../contracts/types.js';

/** What an upgrade could not decide, because the older version had not recorded it. @experimental */
export interface UpgradeReport {
  /**
   * Retired facts, though nobody noted whether they were wrong or only put away. They stay out of
   * use, and the same words bring them back. To make a correction of one, retire it once more.
   */
  retiredWithoutReason: KnowledgeMemory[];
  /** Summaries that no fact, evidence or audit names, so that perhaps nothing was ever learned from them. */
  unreadSummaries: WorkingMemory[];
}

/** Reads what the owner of an upgraded store may want to settle by hand in this scope. @experimental */
export async function readUpgradeReport(store: AsyncStorageAdapter, scope: MemoryScope): Promise<UpgradeReport> {
  const facts = await store.getKnowledgeByTimeRange(scope, {});
  return {
    retiredWithoutReason: facts.filter(
      (fact) => fact.retired_at !== null && !fact.retired_reason && fact.superseded_by_id === null,
    ),
    unreadSummaries: (await store.listUnextractedWorkingMemory?.(scope, Number.MAX_SAFE_INTEGER)) ?? [],
  };
}
