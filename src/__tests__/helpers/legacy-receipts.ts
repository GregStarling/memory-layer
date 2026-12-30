import { expect } from 'vitest';

import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { BeliefReceipt } from '../../contracts/belief.js';
import { normalizeScope } from '../../contracts/identity.js';
import { ask } from '../../core/belief/program.js';
import { receiptsBetween } from '../../core/belief/receipts.js';
import { makeScope } from '../test-helpers.js';

/** Every notice state, both before and after the corresponding receipt is closed. */
export async function legacyReceipts(
  store: AsyncStorageAdapter,
  notices: () => Promise<unknown[]> | unknown[],
  upgrade: (first: boolean) => Promise<AsyncStorageAdapter> | AsyncStorageAdapter,
): Promise<void> {
  const scope = normalizeScope(makeScope());
  const states = (['pending', 'changed', 'unchanged'] as const).flatMap((state) => [state, state]);
  const rows = states.map((_, i): Omit<BeliefReceipt, 'event_id'> => ({
    receipt_id: -1 - i,
    home_scope: scope,
    turn_id: null,
    label: `plan ${i}`,
    question: `When do we meet for plan ${i}?`,
    asked_at: 1,
    policy_hash: 'policy',
    digest: `digest ${i}`,
    context: { cut: '0', shown: [] },
    due_at: 3,
    seen_digest: null,
    outcome: null,
    closed_at: i % 2 === 0 ? null : 2,
  }));
  const { ids, event } = await store.runBeliefProgram!(() => ask({ op: 'commit', batch: { receipts: rows } }), scope);
  const batch = {
    notices: states.map((state, i) => ({ state, receipt_id: ids.get(rows[i].receipt_id)!, notice_id: -1 - i })),
  };
  await store.runBeliefProgram!(() => ask({ op: 'commit', batch }), scope);
  const before = await notices();
  expect(before).toHaveLength(states.length);
  const history = rows.map((row) => ({ ...row, receipt_id: ids.get(row.receipt_id)!, event_id: event }));
  const open = history.filter((row) => row.closed_at === null);

  for (const first of [true, false]) {
    const current = await upgrade(first);
    expect(await notices()).toEqual(before);
    expect(await current.readBeliefs!({ op: 'kept', scope }, scope)).toEqual(open);
    expect(await current.readBeliefs!({ op: 'receipts', scope, after: '0', to: event }, scope)).toEqual(history);
    const past = await receiptsBetween(current, scope, '0', event);
    expect(past.map((row) => row.label)).toEqual(rows.map((row) => row.label));
    if (first) {
      const now = { seen_digest: 'seen', due_at: 4 };
      await current.runBeliefProgram!(() => ask({ op: 'look', ids: [open[0].receipt_id], now }), scope);
      Object.assign(open[0], now);
    }
  }
}
