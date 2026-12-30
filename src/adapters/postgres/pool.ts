import { ConflictError } from '../../contracts/errors.js';

export interface PgClient {
  query(text: string | { name: string; text: string; values: unknown[] }, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}

export interface PgPool extends PgClient {
  connect(): Promise<PgClient & { release(): void }>;
  end(): Promise<void>;
}

/** A deadlock or a serialization failure: Postgres has undone the transaction, so it can run again. */
function lostToAnotherWriter(error: unknown): boolean {
  return ['40P01', '40001'].includes((error as { code?: string } | null)?.code ?? '');
}

/** Runs the body between BEGIN and COMMIT, or undoes what it did. */
export async function inTransaction<T>(
  client: PgClient,
  body: () => Promise<T>,
  mode = '',
): Promise<T> {
  await client.query(`BEGIN ${mode}`.trim());
  try {
    const result = await body();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Runs the body in a transaction, up to `retries` times more if another writer got in its way. */
export async function runTransaction<T>(
  pool: PgPool,
  body: (client: PgClient) => Promise<T>,
  retries = 3,
  mode?: string,
): Promise<T> {
  const client = await pool.connect();
  try {
    return await inTransaction(client, () => body(client), mode);
  } catch (error) {
    if (!lostToAnotherWriter(error)) throw error;
    if (retries === 0) {
      throw new ConflictError('Another writer got in the way of this transaction; try again', { cause: error });
    }
  } finally {
    client.release();
  }
  return runTransaction(pool, body, retries - 1, mode);
}
