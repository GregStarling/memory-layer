/** Attacks on how 5.1.0 takes something back. Each title starts with the id of the attack. */
import { describe, expect, it } from 'vitest';

import { createMemoryManager } from '../../index.js';
import type { MemoryManager } from '../../index.js';
import { MEMORY, SQLITE } from '../property/backends.js';
import type { Backend } from '../property/backends.js';
import { makeScope } from '../test-helpers.js';
import type { StorageAdapter } from '../../contracts/storage.js';

const CLAIM = 'The database is MySQL';

/** Two agents of one workspace that both hold the claim and show it to each other. */
async function twoAgents(backend: Backend) {
  const adapter = (await backend.open()) as StorageAdapter;
  const agent = (system_id: string): MemoryManager =>
    createMemoryManager({
      adapter, scope: makeScope({ system_id }), sessionId: system_id, autoCompact: false, closeAdapter: false,
      crossScopeLevel: 'workspace', summarizer: async () => ({ summary: 'said', key_entities: [], topic_tags: [] }),
    });
  const [ann, bob] = [agent('ann'), agent('bob')];
  const held = [];
  for (const memory of [ann, bob]) {
    held.push(await memory.learnFact(CLAIM, 'reference', 'high', null, { visibilityClass: 'workspace' }));
  }
  const found = async () => (await ann.searchCrossScope('MySQL database', 'workspace')).knowledge.map(({ item }) => item.id);
  return { ann, held: held.map(({ id }) => ({ kind: 'fact', id }) as const), found };
}

describe.each([MEMORY, SQLITE])('taking back a claim on $name', (backend) => {
  it('RES-C21: a claim that is forgotten names the copies of other agents, and reaches them when it is asked to', async () => {
    const { ann, held: [mine, copy], found } = await twoAgents(backend);
    expect(await found()).toHaveLength(2);
    const near = await ann.belief.forget(mine, { reason: 'wrong' });
    expect(near.lookalikes).toEqual([{ ref: copy, match: 'key' }]);
    expect(await found()).toEqual([copy.id]);
    const far = await ann.belief.forget(mine, { reason: 'wrong', reach: 'workspace' });
    expect(far.hidden).toEqual([copy]);
    expect(await found()).toEqual([]);
  });
});
