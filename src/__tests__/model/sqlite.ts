/** Lets a call on one connection to a SQLite file in amid a call on another, in one thread. */
import Database from 'better-sqlite3';

interface Statement {
  readonly database: Database.Database;
  readonly source: string;
  readonly readonly: boolean;
}
type Hook = (statement: Statement) => void;

const METHODS = ['run', 'get', 'all', 'iterate'] as const;

/** Calls the hook before every statement of any connection while the body runs. */
export async function beforeStatements<T>(hook: Hook, body: () => Promise<T>): Promise<T> {
  const probe = new Database(':memory:');
  const proto = Object.getPrototypeOf(probe.prepare('SELECT 1')) as Record<string, unknown>;
  probe.close();
  const own = METHODS.map(
    (method) => [method, Object.getOwnPropertyDescriptor(proto, method)!] as const,
  );
  for (const [method, { value }] of own) {
    proto[method] = function hooked(this: Statement, ...args: unknown[]): unknown {
      hook(this);
      return (value as (...given: unknown[]) => unknown).apply(this, args);
    };
  }
  try {
    return await body();
  } finally {
    for (const [method, descriptor] of own) Object.defineProperty(proto, method, descriptor);
  }
}

const isBusy = (error: unknown): boolean =>
  /^SQLITE_BUSY/.test((error as { code?: string }).code ?? '');

/**
 * Runs one call, and all of the other before one of its statements, on a connection of its own. If
 * the file is locked then, the other comes after it, as a process that waits would. Gives what the
 * calls ended in, or null when the first has fewer statements than that.
 */
export async function letIn(
  first: () => unknown,
  other: () => unknown,
  before: number,
): Promise<PromiseSettledResult<unknown>[] | null> {
  let statements = 0;
  let isIn = false;
  let ended: PromiseSettledResult<unknown> | null = null;
  const run = (call: () => unknown): PromiseSettledResult<unknown> => {
    try {
      return { status: 'fulfilled', value: call() };
    } catch (reason) {
      return { status: 'rejected', reason };
    }
  };
  return beforeStatements(
    ({ database, source }) => {
      if (source.startsWith('PRAGMA')) return;
      // The first call waits in this very thread, so that patience would not help.
      if (isIn) return void database.pragma('busy_timeout = 0');
      statements += 1;
      if (statements !== before) return;
      isIn = true;
      ended = run(other);
      isIn = false;
      if (ended.status === 'rejected' && isBusy(ended.reason)) ended = null;
    },
    async () => {
      const own = run(first);
      if (statements < before) return null;
      return [own, ended ?? run(other)];
    },
  );
}
