import { setImmediate as nextTurn } from 'node:timers/promises';
import { isKept, NEVER_JUDGED } from '../adapters/shared/input.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { MemoryScope } from '../contracts/identity.js';
import type {
  IdleKind,
  KnowledgeCount,
  KnowledgePatch,
  ReverificationCadence,
  StorageAdapter,
} from '../contracts/storage.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import {
  computeNextReverificationAt,
  getLifecycleReferenceTime as usedAt,
  isAsRead,
} from './knowledge-lifecycle.js';

/** So many facts are read and changed in one go. */
const AT_ONCE = 250;
/** For so many milliseconds others wait, and then get their turn. */
const LONGEST_TURN = 20;

/** Lets others have their turn whenever the work that asks has taken a while. */
export function takingTurns(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < LONGEST_TURN) return;
    await nextTurn();
    since = performance.now();
  };
}

const dueAt = (fact: KnowledgeMemory, cadence: ReverificationCadence): number =>
  fact.next_reverification_at ?? computeNextReverificationAt(fact, cadence) ?? Infinity;
const byUse = (a: KnowledgeMemory, b: KnowledgeMemory): number =>
  usedAt(a) - usedAt(b) || a.id - b.id;

type Query = 'listDueKnowledge' | 'listMisdatedKnowledge' | 'listIdleKnowledge' | 'countKnowledge';
type Queries = Required<Pick<StorageAdapter, Query>>;
type Rest<T> = T extends (scope: MemoryScope, ...rest: infer R) => unknown ? R : never;

/** What a store answers that can look for such facts, from a list of all that stand. */
export const answersOf = (facts: KnowledgeMemory[]) =>
  ({
    listDueKnowledge: (cadence, now, limit) =>
      facts
        .filter((fact) => fact.verification_notes !== NEVER_JUDGED && dueAt(fact, cadence) <= now)
        .sort(
          (a, b) =>
            dueAt(a, cadence) - dueAt(b, cadence) || a.created_at - b.created_at || a.id - b.id,
        )
        .slice(0, limit),

    listMisdatedKnowledge: (cadence, now, limit) =>
      facts
        .filter(
          (fact) =>
            dueAt(fact, cadence) > now &&
            fact.next_reverification_at !== computeNextReverificationAt(fact, cadence),
        )
        .slice(0, limit),

    listIdleKnowledge: (kind, after, limit) =>
      facts
        .filter(
          (fact) =>
            fact.knowledge_state === kind.knowledge_state &&
            fact.knowledge_class === kind.knowledge_class &&
            fact.access_count <= kind.maxReads &&
            usedAt(fact) < kind.before &&
            !isKept(fact) &&
            (!after || byUse(fact, after) > 0),
        )
        .sort(byUse)
        .slice(0, limit),

    countKnowledge() {
      const counts = new Map<string, KnowledgeCount>();
      for (const { knowledge_state, knowledge_class, trust_score, evidence_count } of facts) {
        const key = `${knowledge_state} ${knowledge_class}`;
        const none = { knowledge_state, knowledge_class, facts: 0, trust: 0, evidence: 0 };
        const count = counts.get(key) ?? none;
        counts.set(key, count);
        count.facts += 1;
        count.trust += trust_score;
        count.evidence += evidence_count;
      }
      return [...counts.values()];
    },
  }) satisfies { [Name in Query]: (...rest: Rest<Queries[Name]>) => ReturnType<Queries[Name]> };

/**
 * The standing facts of a scope for one round of upkeep. A store that cannot look for them is
 * asked once for all that it has.
 */
export function createUpkeep(adapter: AsyncStorageAdapter, scope: MemoryScope) {
  let standing: Map<number, KnowledgeMemory> | undefined;
  async function all(): Promise<KnowledgeMemory[]> {
    standing ??= new Map(
      (await adapter.getActiveKnowledgeMemory(scope)).map((fact) => [fact.id, fact]),
    );
    return [...standing.values()];
  }

  async function answer<Name extends Query>(
    name: Name,
    ...rest: Rest<Queries[Name]>
  ): Promise<ReturnType<Queries[Name]>> {
    const ask = adapter[name] as ((...args: unknown[]) => Promise<never>) | undefined;
    if (ask) return ask.call(adapter, scope, ...rest);
    return (answersOf(await all())[name] as (...args: unknown[]) => never)(...rest);
  }

  const rested = takingTurns();
  /**
   * Gives what a query finds, some facts at a time, and lets others in between. The list of a
   * store that cannot look for them is gone through once. No fact comes twice, so this ends even
   * if what is done with one does not take it out of what is found.
   */
  async function* inTurns(
    query: Query,
    ask: (size: number, after: KnowledgeMemory | null) => Promise<KnowledgeMemory[]>,
  ): AsyncGenerator<KnowledgeMemory[]> {
    const size = adapter[query] ? AT_ONCE : Infinity;
    const seen = new Set<number>();
    for (let after: KnowledgeMemory | null = null; ; ) {
      const page = await ask(size, after);
      const found = page.filter(({ id }) => !seen.has(id));
      for (let i = 0; i < found.length; i += AT_ONCE) {
        const facts = found.slice(i, i + AT_ONCE);
        for (const { id } of facts) seen.add(id);
        yield facts;
        await rested();
      }
      if (page.length < size || found.length === 0) return;
      after = page.at(-1)!;
    }
  }

  return {
    answer,

    async *idle(kinds: IdleKind[]): AsyncGenerator<KnowledgeMemory[]> {
      const query = 'listIdleKnowledge';
      // One lookup of the evidence for a page, even for many small classes of facts.
      const pending = new Map<number, KnowledgeMemory>();
      for (const kind of kinds) {
        const pages = inTurns(query, (size, after) => answer(query, kind, after, size));
        for await (const page of pages) {
          for (const row of page) {
            pending.set(row.id, row);
            if (pending.size < AT_ONCE) continue;
            yield [...pending.values()];
            pending.clear();
          }
        }
      }
      if (pending.size) yield [...pending.values()];
    },

    /** Gives the facts that are not due the day of their next look, by what they are now. */
    async date(cadence: ReverificationCadence, now: number): Promise<void> {
      const query = 'listMisdatedKnowledge';
      const dateOf = (fact: KnowledgeMemory) => ({
        next_reverification_at: computeNextReverificationAt(fact, cadence),
      });
      for await (const facts of inTurns(query, (size) => answer(query, cadence, now, size))) {
        await this.update(new Map(facts.map((fact) => [fact.id, dateOf(fact)])));
      }
    },

    async update(patches: ReadonlyMap<number, KnowledgePatch>): Promise<void> {
      if (patches.size === 0) return;
      if (adapter.updateKnowledgeMemories) await adapter.updateKnowledgeMemories(patches);
      else for (const [id, patch] of patches) await adapter.updateKnowledgeMemory(id, patch);
    },

    /** Retires those of the facts that are still as they were read, and gives their ids. */
    async retire(facts: KnowledgeMemory[], now: number): Promise<number[]> {
      if (adapter.retireKnowledgeMemories) return adapter.retireKnowledgeMemories(facts, now);
      const gone: number[] = [];
      for (const fact of facts) {
        if (isAsRead(fact, await adapter.getKnowledgeMemoryById(fact.id))) {
          await adapter.retireKnowledgeMemory(fact.id, now, { reason: 'maintenance' });
          gone.push(fact.id);
        }
        // Gone, or not as it was listed.
        standing?.delete(fact.id);
      }
      return gone;
    },
  };
}
