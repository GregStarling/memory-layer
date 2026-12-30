import { ResourceNotFoundError, ScopeMismatchError } from '../contracts/errors.js';

/** True for an id nobody has and for one of another scope. A caller must not learn which it was. */
export function isNotFound(error: unknown): boolean {
  return error instanceof ResourceNotFoundError || error instanceof ScopeMismatchError;
}

/** For operations that answer an unused id with null: another scope's id gets the same answer. */
export async function missingAsNull<T>(answer: Promise<T | null>): Promise<T | null> {
  try {
    return await answer;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
