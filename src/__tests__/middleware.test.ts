import { describe, expect, it, vi } from 'vitest';

import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { createMemory } from '../composition/quick.js';
import { wrapWithMemory } from '../integrations/middleware.js';

describe('memory middleware', () => {
  it('records both user and assistant turns and injects context', async () => {
    const memory = createMemory({
      adapter: 'memory',
      autoCompact: false,
    });
    const handler = vi.fn(async (messages: Array<{ role: string; content: string }>) => {
      expect(messages.some((message) => message.role === 'system')).toBe(true);
      return 'stored reply';
    });

    const wrapped = wrapWithMemory(handler, memory);
    const result = await wrapped([{ role: 'user', content: 'Remember local-first behavior.' }]);
    const recall = await memory.recall({ start_at: 0 });

    expect(result).toBe('stored reply');
    expect(recall.turns).toHaveLength(2);
    await memory.close();
  });

  it('stores each of two answers at once with the context it was made of', async () => {
    const adapter = createSQLiteAdapter(':memory:');
    const memory = createMemory({ adapter, scope: 'both', autoCompact: false, closeAdapter: false });
    let bothAsked = () => {};
    const asked = new Promise<void>((resolve) => (bothAsked = resolve));
    let waiting = 0;
    const wrapped = wrapWithMemory(async (messages) => {
      if ((waiting += 1) === 2) bothAsked();
      await asked;
      return `Re: ${messages[0].content}`;
    }, memory);
    await Promise.all(['Which port?', 'Which host?'].map((content) => wrapped([{ role: 'user', content }])));
    const { turns } = await memory.recall({ start_at: 0 });
    const { decisions } = await memory.belief.replay({ samples: 1 });
    expect(turns.filter(({ role }) => role === 'assistant')).toHaveLength(2);
    expect(decisions.map(({ receipt }) => receipt.question).sort()).toEqual(['Which host?', 'Which port?']);
    adapter.close();
  });

  it('says what was said before to a handler that gets the last message alone', async () => {
    const memory = createMemory({ adapter: 'memory', autoCompact: false });
    const prompts: string[] = [];
    const wrapped = wrapWithMemory(async (messages) => {
      prompts.push(messages.find(({ role }) => role === 'system')!.content);
      return 'The badges are printed by Ada.';
    }, memory);
    const first = { role: 'user', content: 'Who prints the badges?' };
    const second = { role: 'user', content: 'Thanks, that helps a lot.' };
    await wrapped([first]);
    await wrapped([second]);
    expect(prompts[1]).toContain('The badges are printed by Ada.');
    await wrapped([first, { role: 'assistant', content: 'The badges are printed by Ada.' }, second]);
    const state = prompts[2].split('What Was Said:')[0];
    expect(state.match(/The badges are printed by Ada\./g) ?? []).toHaveLength(0);
    await memory.close();
  });

  it('does not record an assistant turn if the handler throws', async () => {
    const memory = createMemory({
      adapter: 'memory',
      autoCompact: false,
    });
    const wrapped = wrapWithMemory(async () => {
      throw new Error('boom');
    }, memory);

    await expect(wrapped([{ role: 'user', content: 'Fail this call.' }])).rejects.toThrow('boom');
    expect((await memory.recall({ start_at: 0 })).turns).toHaveLength(1);
    await memory.close();
  });
});
