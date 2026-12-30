/** Attacks that succeeded against the reads of 5.1.0. Each title starts with the id of the attack. */
import { expect, it } from 'vitest';

import { createMemory } from '../../composition/quick.js';
import type { MemoryEvent } from '../../contracts/observability.js';
import { makeScope } from '../test-helpers.js';

it('Q-C30 a question of 100,000 words is answered at once, by its rarest words, and it says so', async () => {
  const events: MemoryEvent[] = [];
  const memory = createMemory({
    adapter: 'sqlite',
    path: ':memory:',
    scope: makeScope(),
    sessionId: 's1',
    embeddingGenerator: false,
    onEvent: (event) => events.push(event),
  });
  await memory.learnFact('the office is in Paris', 'reference');
  const words = Array.from({ length: 100_000 }, (_, i) => `w${i}`);
  // Facts that hold hundreds of the words of the question, each of them more common than "office".
  for (let i = 0; i < 3; i += 1)
    await memory.learnFact(`${i} ${words.slice(0, 400).join(' ')}`, 'reference');

  const { knowledge } = await memory.search(`${words.join(' ')} office`);
  expect(knowledge.map(({ item }) => item.fact)).toContain('the office is in Paris');
  // Learning a fact searches as well.
  const [{ meta }] = events
    .filter(({ type, meta }) => type === 'search' && meta.entity === 'knowledge')
    .slice(-1);
  expect(meta.wordsLeftOut).toBe(100_001 - 256);
  await memory.close();
});
