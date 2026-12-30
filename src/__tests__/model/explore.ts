/**
 * A small model checker. It visits every state that the steps of a model lead to, the nearest
 * first, so what it finds wrong comes with one of the shortest ways there.
 */
import { createHash } from 'node:crypto';

export interface Step<State> {
  /** What happens, as it reads in a counterexample. */
  name: string;
  to: State;
}

export interface Model<State> {
  starts: State[];
  steps(state: State): Step<State>[];
  /** What must never be, in words, or null. */
  wrong(state: State): string | null;
  /** Whether everybody may have finished here. Where nobody can go on otherwise, they are stuck. */
  isEnd(state: State): boolean;
}

export interface Counterexample {
  wrong: string;
  steps: string[];
}

export interface Exploration<State> {
  states: number;
  /** The states after which nothing more happens. */
  ends: State[];
  found: Counterexample | null;
}

/** States are the same when their JSON is. One that is too big to keep is told by its hash. */
const keyOf = (state: unknown): string =>
  createHash('sha256').update(JSON.stringify(state)).digest('base64');

/** Every state is visited, or those up to the first that is wrong. */
export function explore<State>(model: Model<State>): Exploration<State> {
  const seen = new Set<string>();
  /** How each state was reached: the place of the one before it, and the step. */
  const from: { before: number; name: string }[] = [];
  const ends: State[] = [];
  let wave: { state: State; at: number }[] = [];
  let next: typeof wave = [];

  function visit(state: State, before: number, name: string): void {
    const key = keyOf(state);
    if (seen.has(key)) return;
    seen.add(key);
    next.push({ state, at: from.push({ before, name }) - 1 });
  }
  function wayTo(at: number): string[] {
    const steps: string[] = [];
    for (let i = at; from[i].before >= 0; i = from[i].before) steps.unshift(from[i].name);
    return steps;
  }

  for (const start of model.starts) visit(start, -1, 'start');
  while (next.length > 0) {
    [wave, next] = [next, []];
    for (const { state, at } of wave) {
      const steps = model.steps(state);
      const isStuck = steps.length === 0 && !model.isEnd(state);
      const wrong = isStuck ? 'nobody can go on' : model.wrong(state);
      if (wrong) return { states: seen.size, ends, found: { wrong, steps: wayTo(at) } };
      if (steps.length === 0) ends.push(state);
      for (const step of steps) visit(step.to, at, step.name);
    }
  }
  return { states: seen.size, ends, found: null };
}

/** Goes all the way, for half an hour. Not PROPERTY_RUNS, with which others replay a single case. */
export const IS_COMPLETE = process.env.MODEL_COMPLETE === '1';
