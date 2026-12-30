import { ValidationError } from '../../contracts/errors.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { nowSeconds } from '../../core/validation.js';

/** Check that an id, timestamp or limit is a positive whole number. */
export function boundedLimit(value: number, name = 'limit'): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ValidationError(
      `Memory validation: '${name}' must be a positive whole number, got '${value}'`,
    );
  }
  return value;
}

/** The date that a caller gave a row, or now. Postgres stores whole seconds. */
export function dateOf(createdAt: number | null | undefined): number {
  if (createdAt == null) return nowSeconds();
  if (!Number.isFinite(createdAt)) {
    throw new ValidationError(
      `Memory validation: 'created_at' must be a finite number, got '${createdAt}'`,
    );
  }
  return createdAt;
}

/**
 * What a host's "at most this many", which may be Infinity or a fraction, is as the limit of
 * a query: a whole number that every backend takes.
 */
export function limitFor(atMost: number): number {
  return Math.min(Math.ceil(atMost), 2 ** 31 - 1);
}

/** The text itself when every backend can store it unchanged; anything else is refused. */
export function cleanText(value: string, name = 'text'): string {
  if (!value || value.trim().length === 0) {
    throw new ValidationError(`Memory validation: '${name}' must not be empty`);
  }
  return wholeText(value, name);
}

/** The text itself, which may be empty, unless it has a character that no backend can store. */
export function wholeText(value: string, name = 'text'): string {
  if (/[\0\p{Surrogate}]/u.test(value)) {
    throw new ValidationError(
      `Memory validation: '${name}' must not contain NUL or half of a surrogate pair`,
    );
  }
  return value;
}

/**
 * The text as every backend can store it: without NUL, half a surrogate pair replaced. For
 * text formed from what is already stored; what a caller hands in is refused by `cleanText`.
 */
export function storableText(value: string): string {
  return value.replaceAll('\0', '').replace(/\p{Surrogate}/gu, '\ufffd');
}

/**
 * A copy that every store can hold: without NUL, and half a character replaced, wherever they are.
 * JSON writes both as escapes, and a backslash of the text itself as two.
 */
export function storable<T>(value: T): T {
  const text = JSON.stringify(value).replace(/\\(\\|u0000|ud[89a-f]..)/g, (found, what) =>
    what === '\\' ? found : what === 'u0000' ? '' : '\ufffd',
  );
  return JSON.parse(text);
}

/**
 * The verification note of facts from a file that did not record a state for them. Nobody
 * judged them, so they are provisional, but they are not new guesses that expire in days.
 */
export const NEVER_JUDGED = 'from_before_knowledge_states';

/** The verification note of what was stored on purpose, though no person or operator stated it. */
export const KEPT = 'kept_on_purpose';

/** The notes that tell what was stored on purpose from a guess. */
export const ON_PURPOSE: readonly string[] = [KEPT, NEVER_JUDGED];

/**
 * Nobody confirmed it, and it is still not a guess: somebody stored it on purpose, or it was
 * shown before there were states. It is shown as unconfirmed, and time does not take it away.
 */
export const isKept = ({
  knowledge_state: state,
  verification_notes: note,
}: Pick<KnowledgeMemory, 'knowledge_state' | 'verification_notes'>): boolean =>
  ['provisional', 'candidate'].includes(state) && ON_PURPOSE.includes(note!);
