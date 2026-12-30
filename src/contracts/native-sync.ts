import type { StorageAdapter } from './storage.js';
import type { AsyncStorageAdapter } from './async-storage.js';
import { UnsupportedAsyncTransactionError } from './errors.js';

/**
 * Well-known capability marker for async adapters that are a Promise-lifted
 * facade over a real synchronous `StorageAdapter` (see
 * `adapters/sync-to-async.ts`). When present, the underlying sync adapter can
 * run a body inside its native `transaction(...)` for true rollback.
 *
 * The marker + accessor live in `contracts/` (not `adapters/`) so that `core`
 * can detect the capability without importing from the adapters layer, and the
 * adapters layer can stamp it — both depend on this contract, neither on the
 * other.
 *
 * This is deliberately a side-channel symbol rather than a member on
 * `AsyncStorageAdapter`: that interface is a homomorphic mapped type derived
 * from `StorageAdapter` (Phase 6.1). `StorageAdapter` has no native-sync
 * concept, so adding a member here would force an ad-hoc intersection onto the
 * mapped type and muddy that single-source-of-truth derivation. A non-enumerable
 * symbol keeps the type mechanical and the capability out of the public shape.
 */
export const NATIVE_SYNC_ADAPTER = Symbol('nativeSyncAdapter');

/**
 * The wrappers themselves. A decorator that passes reads on to one, like a `Proxy`, shows its
 * marker too, but writes past the decorator would not be what the host asked for.
 */
export const WRAPPERS = new WeakSet<object>();

/**
 * Returns the underlying synchronous adapter if `adapter` was produced by
 * `wrapSyncAdapter`, else `null`.
 */
export function getNativeSyncAdapter(adapter: AsyncStorageAdapter): StorageAdapter | null {
  return (
    (adapter as AsyncStorageAdapter & { [NATIVE_SYNC_ADAPTER]?: StorageAdapter })[
      NATIVE_SYNC_ADAPTER
    ] ?? null
  );
}

/**
 * Runs one of this package's own write sequences in the adapter's transaction. A copy or a
 * decorator of the wrapper of a synchronous adapter has no native adapter to turn to, and the
 * wrapper refuses an async body before it starts: the writes then run one by one.
 */
export async function inTransaction<T>(
  adapter: AsyncStorageAdapter,
  body: () => Promise<T>,
): Promise<T> {
  let started = false;
  try {
    return await adapter.transaction(async () => {
      started = true;
      return body();
    });
  } catch (error) {
    if (started || !(error instanceof UnsupportedAsyncTransactionError)) throw error;
    return body();
  }
}

/** Calls of an adapter, one after another. A synchronous adapter has answered each already. */
export type Calls<T> = Generator<unknown, T, unknown>;

/** One of them: `const turn = yield* call(store.insertTurn(input))`. */
export function* call<T>(answer: T | Promise<T>): Calls<T> {
  return (yield answer) as T;
}

/** Makes a call that may fail: then it gives what `onError` makes of the error, or throws what that throws. */
export function attempt(callIt: () => unknown, onError: (error: unknown) => unknown): unknown {
  try {
    const answer = callIt();
    return answer instanceof Promise ? answer.catch(onError) : answer;
  } catch (error) {
    return onError(error);
  }
}

export function now<T>(calls: Calls<T>): T {
  let step = calls.next();
  while (!step.done) step = calls.next(step.value);
  return step.value;
}

export async function later<T>(calls: Calls<T>): Promise<T> {
  let step = calls.next();
  while (!step.done) step = calls.next(await step.value);
  return step.value;
}

/**
 * Runs calls that belong together in one transaction of either kind of adapter. On a decorator of
 * the wrapper of a synchronous one they go through the decorator, one by one.
 */
export async function atomically<T>(
  adapter: AsyncStorageAdapter,
  calls: (store: StorageAdapter | AsyncStorageAdapter) => Calls<T>,
): Promise<T> {
  const native = WRAPPERS.has(adapter) ? getNativeSyncAdapter(adapter) : null;
  return native
    ? native.transaction(() => now(calls(native)))
    : inTransaction(adapter, () => later(calls(adapter)));
}
