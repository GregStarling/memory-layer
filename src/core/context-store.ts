import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { NormalizedMemoryScope, ScopeLevel } from '../contracts/identity.js';
import type { RankProgram } from '../contracts/ranking.js';
import { answersFrom } from '../adapters/shared/ranks.js';
import { run } from './belief/program.js';

/** What a context is made of: a store, or a state of the past. */
export type ContextStore = Pick<
  AsyncStorageAdapter,
  | 'getActiveTurns'
  | 'getActiveWorkingMemory'
  | 'getActiveKnowledgeMemory'
  | 'getActiveKnowledgeCrossScope'
  | 'searchKnowledge'
  | 'searchKnowledgeCrossScope'
  | 'getActiveWorkItems'
  | 'getActiveWorkItemsCrossScope'
  | 'getWorkItemsByTimeRange'
  | 'getWorkItemsByTimeRangeCrossScope'
  | 'listWorkClaims'
  | 'listWorkClaimsCrossScope'
  | 'listHandoffs'
  | 'listHandoffsCrossScope'
  | 'searchPlaybooks'
  | 'searchPlaybooksCrossScope'
  | 'getAssociationsFrom'
  | 'getAssociationsTo'
  | 'findTurnsByWords'
  | 'getTurnsBeside'
  | 'findRulings'
  | 'findRetiredWithoutReason'
  | 'readBeliefs'
  | 'runRankProgram'
> &
  Partial<Pick<AsyncStorageAdapter, 'getTurnById'>>;

/** Runs rank programs on the standing facts, which a store without them loads once for all. */
export function factReader(
  store: ContextStore,
  scope: NormalizedMemoryScope,
  level: ScopeLevel,
): <T>(program: RankProgram<T>) => Promise<T> {
  if (store.runRankProgram) return (program) => store.runRankProgram!(scope, level, program);
  const facts =
    level === 'scope'
      ? store.getActiveKnowledgeMemory(scope)
      : store.getActiveKnowledgeCrossScope(scope, level);
  const answers = facts.then(answersFrom);
  return async (program) => run(program(), await answers);
}
