/** How a sentence is meant. Only `asserted` can make a claim trusted. @experimental */
export type Stance =
  | 'asserted'
  | 'denied'
  | 'hedged'
  | 'conditional'
  | 'planned'
  | 'asked'
  | 'quoted'
  | 'attributed'
  | 'joking'
  | 'withdrawn';

/** Every way to mean a sentence. @experimental */
export const STANCES: readonly Stance[] = [
  'asserted',
  'denied',
  'hedged',
  'conditional',
  'planned',
  'asked',
  'quoted',
  'attributed',
  'joking',
  'withdrawn',
];

/**
 * Who is speaking. It comes from the caller's credentials, never from a request body, and
 * `person` is what a caller without a configured voice gets. `model` is the recommended
 * setting for the key or MCP server of an autonomous agent: a model can propose a
 * correction but not make one, and what it says alone is never trusted.
 * @experimental
 */
export type Voice = 'operator' | 'person' | 'tool' | 'document' | 'model';

/** Every voice, highest first. @experimental */
export const VOICES: readonly Voice[] = ['operator', 'person', 'tool', 'document', 'model'];

/** One claim in one sentence of a turn. @experimental */
export interface Statement {
  turnId: number;
  /** The whole sentence: `text === turn.content.slice(start, end)`. */
  text: string;
  start: number;
  end: number;
  /** The part that carries this claim, inside `start..end`; the whole sentence if it cannot be narrowed. */
  claimStart: number;
  claimEnd: number;
  /** Other claims in the same stretch. Withdrawing this one withdraws them too. */
  alsoSays: string[];
  stance: Stance;
  speaker: string;
  voice: Voice;
  /** The session in which it was said. */
  occasion: string;
  /** Unix seconds. */
  saidAt: number;
  subject: string | null;
  slotKey: string | null;
  valueKey: string | null;
}
