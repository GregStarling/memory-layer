import { describe, expect, it } from 'vitest';

import type { TimelineResult } from '../contracts/temporal.js';
import { eachEvent } from '../core/temporal.js';

describe('temporal pagination safety', () => {
  it('throws when an event cursor does not advance', async () => {
    const page = async () => ({ events: [{ event_id: '1' }], nextCursor: '1' }) as TimelineResult;
    const read = async (): Promise<void> => {
      for await (const _event of eachEvent(page, { cursor: '1' }));
    };
    await expect(read()).rejects.toThrow('cursor did not advance');
  });
});
