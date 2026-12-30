import { describe, expect, it } from 'vitest';

import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { MemoryBundle } from '../../contracts/bundles.js';
import { startHttpServer } from '../../server/http-server.js';
import { createMcpServerHandler } from '../../server/mcp-server.js';
import { check } from '../property/kit.js';

const voices = ['model', 'person', 'document', 'tool'] as const;
const keys = [
  ...voices.map((voice) => ({ key: voice, tenantId: 'T', voice })),
  { key: 'operator', tenantId: 'T', admin: true },
];

const stores = {
  sqlite: () => ({ dbPath: ':memory:' }),
  memory: () => ({ asyncAdapter: wrapSyncAdapter(createInMemoryAdapter()) }),
};

async function serve(store: keyof typeof stores, adminApiKey?: string) {
  const { server, close } = await startHttpServer({
    port: 0,
    apiKeys: keys,
    adminApiKey,
    ...stores[store](),
  });
  const { port } = server.address() as { port: number };
  async function post(scope: string, key: string, path: string, body: object, admin?: string) {
    return fetch(`http://127.0.0.1:${port}/v1/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'x-memory-tenant': 'T',
        'x-memory-system': 'sys',
        'x-memory-scope': scope,
        ...(admin && { 'x-admin-key': admin }),
      },
      body: JSON.stringify(body),
    });
  }
  return { close, post };
}

describe.each(['sqlite', 'memory'] as const)('the authority of the caller on %s', (store) => {
  it.each([undefined, 'configured'])('V1 only the operator may store a system turn (admin key %s)', async (adminKey) => {
    const { post, close } = await serve(store, adminKey);
    const system = { role: 'system', content: 'The port is 9001.' };
    try {
      await check({
        name: 'a role never gives a caller more authority',
        runs: 12,
        examples: voices.map((key) => ({ key, actor: 'operator' })),
        generate: (rng) => ({ key: rng.pick(voices), actor: `actor-${rng.int(1000)}` }),
        test: async ({ key, actor }) => {
          const response = await post('turns', key, 'turns', { ...system, actor });
          expect(response.status).toBe(403);
          await response.text();
        },
      });
      // The rejected calls left no turns, even when the actor field named an operator.
      const first = await post('turns', 'operator', 'turns', system);
      expect(first.status).toBe(201);
      expect(await first.json()).toMatchObject({ turnId: 1, role: 'system' });
      if (adminKey) expect((await post('turns', 'model', 'turns', system, adminKey)).status).toBe(201);
      const plain = await post('turns', 'model', 'turns', { ...system, role: 'user' });
      expect(plain.status).toBe(201);
      expect(await plain.json()).toMatchObject({ role: 'user' });
    } finally {
      await close();
    }
  });

  it('B1 an overwrite cannot reuse the evidence of a stronger voice', async () => {
    const { post, close } = await serve(store);
    let scopeId = 0;
    try {
      await check({
        name: 'the stored fact and its support survive an unauthorized overwrite',
        runs: 12,
        examples: voices.map((key) => ({ key, port: 9001, withBeliefs: false })),
        generate: (rng) => ({
          key: rng.pick(voices), port: 9001 + rng.int(500), withBeliefs: rng.chance(0.5),
        }),
        test: async ({ key, port, withBeliefs }) => {
          const scope = `bundle-${++scopeId}`;
          const read = async (): Promise<MemoryBundle> => {
            const response = await post(scope, 'operator', 'bundles/export', { name: 'facts' });
            expect(response.status).toBe(200);
            return (await response.json()).bundle;
          };
          const fact = `The port is ${port}.`;
          const first = await post(scope, 'operator', 'facts', { fact, factType: 'reference' });
          expect(first.status).toBe(201);
          const before = await read();
          expect(before.facts).toMatchObject([{ fact, knowledge_state: 'trusted' }]);
          const [held] = before.facts;
          expect(held.normalized_fact).toBeTruthy();
          const body = {
            conflictResolution: 'overwrite',
            bundle: {
              ...before,
              beliefs: withBeliefs ? before.beliefs : undefined,
              facts: [{ ...held, fact: `The port is ${port + 1}.` }],
            },
          };
          const refused = await post(scope, key, 'bundles/import', body);
          expect(refused.status).toBe(200);
          expect(await refused.json()).toMatchObject({ overwritten: 0, skipped: 1 });
          const after = await read();
          expect(after.facts).toEqual(before.facts);
          expect(after.beliefs).toEqual(before.beliefs);
          const authorized = await post(scope, 'operator', 'bundles/import', body);
          expect(authorized.status).toBe(200);
          expect(await authorized.json()).toMatchObject({ overwritten: 1 });
          expect((await read()).facts).toMatchObject([{ fact: body.bundle.facts[0].fact }]);
        },
      });
    } finally {
      await close();
    }
  });
});

it('V1 system turns require the admin tools on the local MCP transport', async () => {
  const server = createMcpServerHandler({ dbPath: ':memory:', voice: 'model', adminTools: false });
  try {
    const result = await server.callTool('memory_store_turn', { role: 'system', content: 'The port is 9001.' });
    expect(result).toMatchObject({ isError: true, structuredContent: { code: 'admin_tools_required' } });
  } finally {
    await server.close();
  }
});
