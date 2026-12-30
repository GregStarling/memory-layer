/** Callers of a store that stop at each call of an adapter or a model, until it is their turn. */
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import { NATIVE_SYNC_ADAPTER, WRAPPERS } from '../../contracts/native-sync.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type { Turn } from './schedules.js';

export interface Gate {
  /** Waits for the next turn. */
  pass(does: string): Promise<void>;
}
export const OPEN: Gate = { pass: async () => undefined };

/** Runs callers together, one at a time, as `pick` says. If it picks nobody, all stop for ever. */
export async function takeTurns(
  callers: readonly ((gate: Gate) => Promise<void>)[],
  pick: (ready: Turn[]) => number | null,
): Promise<void> {
  const gates = callers.map(() => ({ does: '', isDone: false, waiting: [] as (() => void)[] }));
  const failures: unknown[] = [];
  callers.forEach((call, place) => {
    const gate = gates[place];
    const pass = (does: string): Promise<void> => {
      gate.does = does;
      return new Promise((go) => gate.waiting.push(go));
    };
    pass('begins')
      .then(() => call({ pass }))
      .catch((error: unknown) => failures.push(error))
      .finally(() => (gate.isDone = true));
  });
  for (;;) {
    // Nothing but promises lies between two turns, and all of them are settled by then.
    do await new Promise((resolve) => setImmediate(resolve));
    while (gates.some(({ isDone, waiting }) => !isDone && waiting.length === 0));
    if (failures.length > 0) throw failures[0];
    const ready = gates.flatMap(({ isDone, does }, place) => (isDone ? [] : [{ place, does }]));
    const next = ready.length > 0 ? pick(ready) : null;
    if (next === null) return;
    for (const go of gates[next].waiting.splice(0)) go();
  }
}

/** The store as `wrapSyncAdapter` gives it, with a gate behind each call and each transaction. */
export function gated(store: StorageAdapter, gate: Gate): AsyncStorageAdapter {
  const adapter = wrapSyncAdapter(store);
  let hasWritten = false;
  const calls = Object.entries(adapter).map(([name, method]) => {
    const call = method as (...args: unknown[]) => Promise<unknown>;
    if (name === 'transaction') return [name, call];
    return [
      name,
      async (...args: unknown[]) => {
        if (hasWritten) {
          hasWritten = false;
          await gate.pass(`${name}, after a transaction`);
        }
        const [result] = await Promise.allSettled([call(...args)]);
        await gate.pass(`goes on after ${name}`);
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      },
    ];
  });
  // A transaction of a synchronous store cannot stop, so that the gate comes before the next call.
  const native: StorageAdapter = {
    ...store,
    transaction(body) {
      hasWritten = true;
      return store.transaction(body);
    },
  };
  const result = Object.fromEntries(calls);
  Object.defineProperty(result, NATIVE_SYNC_ADAPTER, { value: native });
  WRAPPERS.add(result);
  return result;
}
