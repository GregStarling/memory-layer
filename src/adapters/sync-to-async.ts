import type { StorageAdapter } from '../contracts/storage.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { UnsupportedAsyncTransactionError } from '../contracts/errors.js';
import { NATIVE_SYNC_ADAPTER, WRAPPERS } from '../contracts/native-sync.js';

type AnyFn = (...args: unknown[]) => unknown;

/**
 * Wraps a synchronous `StorageAdapter` into an `AsyncStorageAdapter`.
 * Every method call is wrapped in `Promise.resolve()` so sync adapters
 * (SQLite, in-memory) can be used in async-first codepaths without changes.
 *
 * The facade is built by looping over the sync adapter's own function-valued
 * members rather than a hand-written per-method mapping (Phase 6.1): the
 * `AsyncStorageAdapter` shape is derived from `StorageAdapter`, so a new
 * contract method is Promise-ified here automatically. Notes on the loop:
 *
 * - **Spreadability.** The wrapped methods are assigned as own enumerable data
 *   properties, so callers can `{ ...wrapSyncAdapter(x) }` (many tests, and
 *   `createMemoryManager`, do). A `Proxy` would hide the keys from spread, so
 *   an eager loop is used instead.
 * - **Optional-method passthrough.** Only members actually present on the sync
 *   adapter are wrapped; an unimplemented optional method stays absent
 *   (reads as `undefined`) rather than becoming a wrapper over nothing.
 * - **`this`-safety.** Each wrapper invokes `adapter[key](...)` (not a detached
 *   function reference) so the underlying method runs with `this === adapter`;
 *   several sync methods call siblings via `this` (e.g. `insertTurns` →
 *   `this.insertTurn`).
 *
 * A synchronous store cannot hold a transaction open across an `await`, so
 * `transaction` refuses an `async` body before it starts. A body that only returns a
 * promise is refused too, and what it wrote before returning is taken back; what it
 * writes after its first `await` cannot be stopped.
 * The package's own workflows detect the native adapter through `getNativeSyncAdapter()`
 * and write inside its `transaction(...)`; on a copy of the wrapper, which has none,
 * they write one by one (`inTransaction`). Turns are written one by one through a `Proxy` too.
 */
export function wrapSyncAdapter(adapter: StorageAdapter): AsyncStorageAdapter {
  const wrapped: Record<string | symbol, unknown> = {};

  for (const key of Object.keys(adapter) as Array<keyof StorageAdapter>) {
    // `transaction` needs the native rollback path (below), not a naive
    // Promise.resolve of a sync body; everything else is a pure return->Promise
    // lift (including `close(): void` -> `Promise<void>`).
    if (key === 'transaction') continue;
    const member = adapter[key];
    if (typeof member !== 'function') continue;
    wrapped[key] = (...args: unknown[]): Promise<unknown> =>
      Promise.resolve((adapter[key] as AnyFn)(...args));
  }

  const asyncAdapter = wrapped as unknown as AsyncStorageAdapter;

  const refused = (): Error =>
    new UnsupportedAsyncTransactionError(
      'Memory transaction: a synchronous store cannot roll back an async body',
    );
  asyncAdapter.transaction = async function transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    if (fn.constructor.name === 'AsyncFunction') throw refused();
    return adapter.transaction(() => {
      const result = (fn as () => T)();
      if (typeof (result as PromiseLike<unknown> | null)?.then === 'function') {
        // Nobody else will hear of it: the caller gets the refusal.
        (result as PromiseLike<unknown>).then(undefined, () => undefined);
        throw refused();
      }
      return result;
    });
  };

  Object.defineProperty(asyncAdapter, NATIVE_SYNC_ADAPTER, {
    value: adapter,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  WRAPPERS.add(asyncAdapter);

  return asyncAdapter;
}
