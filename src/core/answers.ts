import { ProviderUnavailableError } from '../contracts/errors.js';

export const isObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Where the object or list ends that begins at `start`, or -1 if it is not whole. */
function endOf(text: string, start: number): number {
  const parts = /"(?:\\.|[^"\\])*"|[{}[\]]/g;
  parts.lastIndex = start;
  let depth = 0;
  for (let part = parts.exec(text); part; part = parts.exec(text)) {
    if (part[0].startsWith('"')) continue;
    depth += '{['.includes(part[0]) ? 1 : -1;
    if (depth === 0) return parts.lastIndex;
  }
  return -1;
}

/** What a model answered as JSON: the first value that is of the wanted kind, whatever is written around it. */
export function jsonIn(text: string, by: string, isWanted = isObject): any {
  const opening = /[{[]/g;
  for (let found = opening.exec(text); found; found = opening.exec(text)) {
    const end = endOf(text, found.index);
    if (end < 0) {
      // Of an answer that was cut off no part is taken for the whole.
      if (/^(?:\{|\[\s*\{)/.test(text.slice(found.index))) break;
      continue;
    }
    opening.lastIndex = end;
    try {
      const value: unknown = JSON.parse(text.slice(found.index, end));
      if (isWanted(value)) return value;
    } catch {
      // These were brackets in the words around it.
    }
  }
  throw new ProviderUnavailableError(`${by}: response did not contain JSON`);
}
