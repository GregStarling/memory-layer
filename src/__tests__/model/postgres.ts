/** Callers on Postgres, and what their statements have to do with each other. */
import type { Pool } from 'pg';
import { openCallers, type Callers } from '../property/interleave.js';
import type { Store } from './pairs.js';
import type { Pick, Turn } from './schedules.js';

/** Callers whose adapters have written already, and know what each asks once in its life. */
export async function openWriters(pool: Pool, count: number): Promise<Callers> {
  const callers = await openCallers(pool, count);
  const write = {
    ...{ tenant_id: 'first writes', system_id: 's', scope_id: 'x', session_id: 'z' },
    ...{ actor: 'ann', role: 'user' as const, content: 'first', token_estimate: 1 },
  };
  const calls = Array.from({ length: count }, () => async (own: Store) => {
    await own.insertTurn(write);
  });
  await callers.race(calls, (ready) => ready[0].place);
  return callers;
}

const isPlainRead = ({ does }: Turn): boolean =>
  /^\s*(WITH|SELECT)\b/i.test(does) && !/\b(FOR UPDATE|INSERT|UPDATE|DELETE|nextval)\b/i.test(does);
const begins = ({ does }: Turn): boolean => /^\s*BEGIN/i.test(does);
const ends = ({ does }: Turn): boolean => /^\s*(COMMIT|ROLLBACK)/i.test(does);

/**
 * Two of them can come in either order if one only begins, or if one only reads and the other is no
 * end of a transaction: what is written before that, nobody else sees. That holds while nothing is
 * written outside of a transaction, which `withinTransactions` looks after.
 */
export const commute = (one: Turn, other: Turn): boolean =>
  begins(one) ||
  begins(other) ||
  (isPlainRead(one) && !ends(other)) ||
  (isPlainRead(other) && !ends(one));

export function withinTransactions(pick: Pick): Pick {
  const open = new Set<number>();
  return (ready) => {
    const place = pick(ready);
    const turn = ready.find((one) => one.place === place)!;
    if (begins(turn)) open.add(place);
    else if (ends(turn)) open.delete(place);
    else if (!open.has(place) && !isPlainRead(turn)) {
      throw new Error(`Written outside of a transaction: ${turn.does}`);
    }
    return place;
  };
}
