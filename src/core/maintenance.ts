import { evenBeforeUpgrade, runBeliefs } from '../adapters/shared/beliefs.js';
import { byCreatedAtThenId } from '../adapters/shared/ordering.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { MaintenancePolicy } from '../contracts/policy.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { BeliefProgram } from '../contracts/belief.js';
import {
  KNOWLEDGE_CLASSES,
  type Association,
  type KnowledgeMemory,
  type KnowledgeState,
  type PaginatedResult,
} from '../contracts/types.js';
import { settle } from './belief/commit.js';
import { foundedAmong, guessesAmong } from './belief/extract.js';
import { endsOf, groupBy } from './cluster.js';
import { nowSeconds } from './validation.js';
import { cadenceOf, idleKinds, isOver, resolveMaintenancePolicy } from './knowledge-lifecycle.js';
import { createUpkeep, takingTurns } from './upkeep.js';

export interface MaintenanceReport {
  expiredWorkingMemoryIds: number[];
  retiredKnowledgeIds: number[];
  deletedWorkItemIds: number[];
  deletedAssociationIds: number[];
  reverifiedKnowledgeIds: number[];
  demotedKnowledgeIds: number[];
  expiredCandidateIds: number[];
  /** Work claims whose lease expired and were reaped this run (Phase 2.5). */
  expiredWorkClaimIds: number[];
  /** Handoffs whose lease expired and were reaped this run (Phase 2.5, D5). */
  expiredHandoffIds: number[];
}

/** The order in which facts go when there are too many. The others stay. */
const FIRST_TO_GO: KnowledgeState[] = ['disputed', 'candidate', 'provisional'];

const firstToGo = (a: KnowledgeMemory, b: KnowledgeMemory): number => {
  const rank = (fact: KnowledgeMemory) => FIRST_TO_GO.indexOf(fact.knowledge_state);
  return (
    rank(a) - rank(b) || a.access_count - b.access_count || a.last_accessed_at - b.last_accessed_at
  );
};

/** Of the facts that give a value for the same slot all but one: the trusted, or else the latest. */
function duplicatesIn(active: KnowledgeMemory[]): KnowledgeMemory[] {
  const slotOf = ({ slot_key: slot, is_negated: no }: KnowledgeMemory) =>
    slot && !no ? [slot] : [];
  const bySlot = groupBy(active, slotOf);
  const isTrusted = (item: KnowledgeMemory) => Number(item.knowledge_state === 'trusted');
  return [...bySlot.values()].flatMap((group) =>
    group
      .sort((a, b) => isTrusted(b) - isTrusted(a) || b.created_at - a.created_at || b.id - a.id)
      .slice(1),
  );
}

/** What a store calls each kind of thing that an association can lead to. */
const HELD_AS = {
  knowledge: 'KnowledgeMemory',
  work_item: 'WorkItem',
  playbook: 'Playbook',
  working_memory: 'WorkingMemory',
} as const;

/** Those of the associations of which one end is gone. */
async function brokenAmong(
  adapter: AsyncStorageAdapter,
  associations: Association[],
): Promise<Association[]> {
  const ends = [...new Set(associations.flatMap(endsOf))].map((end) => end.split(':'));
  const known = new Set<string>();
  for (const [kind, name] of Object.entries(HELD_AS)) {
    const ids = ends.filter(([held]) => held === kind).map(([, id]) => Number(id));
    if (ids.length === 0) continue;
    const findAll = adapter[`getExisting${name}Ids` as const];
    const found = await findAll?.call(adapter, ids);
    for (const id of found ?? ids) {
      if (found || (await adapter[`get${name}ById` as const](id))) known.add(`${kind}:${id}`);
    }
  }
  return associations.filter((association) => !endsOf(association).every((end) => known.has(end)));
}

/** So many associations are looked at in one go. */
const LINKS_AT_ONCE = 5_000;

async function* brokenIn(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
): AsyncGenerator<Association[]> {
  if (!adapter.listBrokenAssociations) {
    yield brokenAmong(adapter, await adapter.listAssociations(scope));
    return;
  }
  for (let cursor: number | null = 0; cursor !== null; ) {
    const page: PaginatedResult<Association> = await adapter.listBrokenAssociations(scope, {
      cursor,
      limit: LINKS_AT_ONCE,
    });
    yield page.items;
    cursor = page.nextCursor;
  }
}

/**
 * Asks the store for what there is to do, and does it some facts at a time. Whoever else uses the
 * store has a turn in between, so nothing is retired or deleted that is no longer as it was found.
 */
export async function runMaintenance(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  policy: MaintenancePolicy = {},
): Promise<MaintenanceReport> {
  const resolved = resolveMaintenancePolicy(policy);
  const now = nowSeconds();
  const rested = takingTurns();
  const upkeep = createUpkeep(adapter, scope);
  const report: MaintenanceReport = {
    expiredWorkingMemoryIds: [],
    retiredKnowledgeIds: [],
    deletedWorkItemIds: [],
    deletedAssociationIds: [],
    reverifiedKnowledgeIds: [],
    demotedKnowledgeIds: [],
    expiredCandidateIds: [],
    // Reads compute the effective status without writing; this is where it is persisted, with
    // one event for each claim and handoff (Phase 2.5).
    expiredWorkClaimIds: await adapter.expireStaleClaims(scope, now),
    expiredHandoffIds: await adapter.expireStaleHandoffs(scope, now),
  };

  const olderThan = now - resolved.workingMemoryTtlSeconds;
  const summaries = await adapter.getActiveWorkingMemory(scope);
  for (const { id, created_at: createdAt } of summaries.sort(byCreatedAtThenId)) {
    if (createdAt > olderThan) break;
    await adapter.expireWorkingMemory(id);
    report.expiredWorkingMemoryIds.push(id);
    await rested();
  }

  const believe = <T>(program: BeliefProgram<T>) =>
    evenBeforeUpgrade(adapter, (store) => runBeliefs(store, program, scope));
  await believe(() => settle(scope));

  async function retire(facts: KnowledgeMemory[]): Promise<void> {
    if (facts.length > 0) report.retiredKnowledgeIds.push(...(await upkeep.retire(facts, now)));
  }
  /** Those of the facts in one of the states that a program picks. */
  async function among(
    pick: typeof guessesAmong,
    facts: KnowledgeMemory[],
    ...states: KnowledgeState[]
  ): Promise<Set<number>> {
    const ids = facts.filter((item) => states.includes(item.knowledge_state)).map(({ id }) => id);
    return new Set(ids.length > 0 ? await believe(() => pick(ids)) : []);
  }
  /** What follows from facts that stay goes when they fall, not when it is old. */
  const foundedIn = (facts: KnowledgeMemory[]) =>
    among(foundedAmong, facts, 'candidate', 'provisional');

  for await (const facts of upkeep.idle(idleKinds(resolved, now))) {
    const guesses = await among(guessesAmong, facts, 'candidate');
    // Nobody was shown a guess, so it has no more time than what is provisional.
    const held = (item: KnowledgeMemory): KnowledgeMemory =>
      guesses.has(item.id) ? { ...item, knowledge_state: 'provisional' } : item;
    const old = facts.filter((item) => isOver(held(item), resolved, now));
    const founded = await foundedIn(old);
    await retire(old.filter(({ id }) => !founded.has(id)));
  }

  if (resolved.consolidateKnowledge) {
    await retire(duplicatesIn(await adapter.getActiveKnowledgeMemory(scope)));
  }

  const counts = await upkeep.answer('countKnowledge');
  let tooMany =
    counts.reduce((sum, { facts }) => sum + facts, 0) - resolved.maxActiveKnowledgeItems;
  if (tooMany > 0) {
    const kinds = FIRST_TO_GO.flatMap((state) =>
      KNOWLEDGE_CLASSES.map((held) => ({
        knowledge_state: state,
        knowledge_class: held,
        isGuess: state === 'candidate',
        before: Number.MAX_SAFE_INTEGER,
        maxReads: Number.MAX_SAFE_INTEGER,
      })),
    );
    const unsure: KnowledgeMemory[] = [];
    for await (const facts of upkeep.idle(kinds)) {
      const founded = await foundedIn(facts);
      const guesses = await among(guessesAmong, facts, 'candidate');
      const mayGo = ({ id, knowledge_state: state }: KnowledgeMemory): boolean =>
        !founded.has(id) && (state !== 'candidate' || guesses.has(id));
      unsure.push(...facts.filter(mayGo));
      // However many there are of these, they take no room from what people said.
      tooMany -= founded.size;
    }
    const going = unsure.sort(firstToGo).slice(0, Math.max(0, tooMany));
    while (going.length > 0) {
      await retire(going.splice(0, 250));
      await rested();
    }
  }

  // What is due keeps its date until it is looked at.
  await upkeep.date(cadenceOf(resolved), now);

  const finished = await adapter.getWorkItemsByTimeRange(scope, {
    end_at: now - resolved.completedWorkItemTtlSeconds,
    status: 'done',
  });
  for (const { id } of finished) {
    // Somebody may have taken it up again.
    if ((await adapter.getWorkItemById(id))?.status !== 'done') continue;
    await adapter.deleteWorkItem(id);
    report.deletedWorkItemIds.push(id);
    await rested();
  }

  const aMonthAgo = now - 30 * 24 * 60 * 60;
  report.expiredCandidateIds = await adapter.deleteExpiredKnowledgeCandidates(scope, aMonthAgo);

  for await (const associations of brokenIn(adapter, scope)) {
    for (const { id } of associations) {
      await adapter.deleteAssociation(id);
      report.deletedAssociationIds.push(id);
    }
    await rested();
  }
  return report;
}
