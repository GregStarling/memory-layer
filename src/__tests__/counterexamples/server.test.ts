/**
 * What one caller of the servers could learn from or do to another. Each title starts with
 * the id of the counterexample it keeps closed.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { createSQLiteAdapterWithEmbeddings } from '../../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import { runInspectCommand } from '../../cli/inspect.js';
import { startHttpServer } from '../../server/http-server.js';
import { createMcpServerHandler } from '../../server/mcp-server.js';
import { OPERATIONS } from '../../server/operations/registry.js';
import { TenantCache } from '../../server/tenant-cache.js';

interface Caller {
  key?: string;
  tenant: string;
  system?: string;
  workspace?: string;
  collaboration?: string;
  scope?: string;
  admin?: string;
}

const A: Caller = { key: 'key-a', tenant: 'A' };
const B: Caller = { key: 'key-b', tenant: 'B' };
const actor = { actor_kind: 'agent', actor_id: 'a' };

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const close of closing.splice(0)) await close();
});

function headersOf(caller: Caller): Record<string, string> {
  return {
    'x-memory-tenant': caller.tenant,
    'x-memory-system': caller.system ?? 's',
    'x-memory-scope': caller.scope ?? 'x',
    ...(caller.key ? { authorization: `Bearer ${caller.key}` } : {}),
    ...(caller.workspace ? { 'x-memory-workspace': caller.workspace } : {}),
    ...(caller.collaboration ? { 'x-memory-collaboration': caller.collaboration } : {}),
    ...(caller.admin ? { 'x-admin-key': caller.admin } : {}),
  };
}

async function serve(config: Parameters<typeof startHttpServer>[0] = {}) {
  const { server, close } = await startHttpServer({
    port: 0,
    dbPath: ':memory:',
    apiKeys: [
      { key: 'key-a', tenantId: 'A' },
      { key: 'key-b', tenantId: 'B' },
    ],
    ...config,
  });
  closing.push(close);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(caller: Caller | null, method: string, path: string, body?: object) {
    const response = await fetch(base + path, {
      method,
      headers: { ...(caller ? headersOf(caller) : {}), 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) };
  }

  async function teach(caller: Caller, fact: string, more: object = {}): Promise<number> {
    const taught = await call(caller, 'POST', '/v1/facts', { fact, factType: 'constraint', ...more });
    expect(taught.status).toBe(201);
    return taught.json.knowledgeId;
  }

  /** What an event stream delivers while `act` runs. */
  async function listen(caller: Caller, path: string, act: () => Promise<unknown>): Promise<string> {
    const stop = new AbortController();
    const response = await fetch(base + path, { headers: headersOf(caller), signal: stop.signal });
    let heard = '';
    const reading = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of response.body!) heard += decoder.decode(chunk as Uint8Array);
    })().catch(() => undefined);
    await act();
    await new Promise((resolve) => setTimeout(resolve, 60));
    stop.abort();
    await reading;
    return heard;
  }

  return { base, call, teach, listen };
}

function mcp(config: Parameters<typeof createMcpServerHandler>[0] = {}) {
  const handler = createMcpServerHandler(config);
  closing.push(handler.close);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const { content, isError, structuredContent } = await handler.callTool(name, args);
    return { text: content[0].text, isError, code: structuredContent?.code };
  };
}

/** A request for each operation, complete enough to reach storage. */
function requestFor(op: (typeof OPERATIONS)[number], id = 1) {
  const path = op.http.path.replace(/\{([^}]+)\}/g, (_all, name: string) =>
    name.endsWith(':int') ? String(id) : name.endsWith(':slug') ? 'knowledge' : 'main',
  );
  const query =
    'q=WIDE&query=WIDE&timestamp=9999999999&as_of=9999999999&from=0&to=9999999999&since=1970-01-01T00:00:00Z&includeProvisional=true';
  const body = {
    name: 'n', title: 't', description: 'd', instructions: 'i', content: 'c', summary: 's', query: 'WIDE',
    fact: 'mine', factType: 'reference', role: 'user', userContent: 'u', assistantContent: 'a',
    session_id: 'main', sessionId: 'main', relevanceQuery: 'WIDE', revisionReason: 'r', reason: 'missing_context',
    aliasMap: {}, documents: [], turnId: id, id, kind: 'knowledge', policy: {}, contract: { name: 'n' },
    ontology: { entityTypes: [], relationshipConstraints: [], validationRules: [] },
    invariant: { title: 't', instruction: 'i' }, bundle: { facts: [], playbooks: [] },
    actor, from_actor: actor, to_actor: actor,
    source_kind: 'knowledge', source_id: id, target_kind: 'knowledge', target_id: id, association_type: 'supports',
  };
  return { method: op.http.method, path: `${path}?${query}`, body };
}

const STREAMS = ['streamChanges', 'eventsStream'];

describe('the event stream', () => {
  const home = { ...A, workspace: 'w', collaboration: 'c' };
  it.each<[string, Caller, string]>([
    ['another scope', { ...home, scope: 'other' }, 'workspace'],
    ['another collaboration', { ...home, collaboration: 'other' }, 'scope'],
    ['another workspace of the collaboration', { ...home, workspace: 'other' }, 'workspace'],
    ['another workspace', { ...home, workspace: 'other' }, 'system'],
    ['another system', { ...home, system: 'other' }, 'tenant'],
    ['another tenant', B, 'tenant'],
  ])('TENANT-T3 delivers no private fact or query to %s', async (_who, listener, level) => {
    const { call, teach, listen } = await serve();
    const heard = await listen(listener, `/v1/events?scope_level=${level}`, async () => {
      await teach(home, 'SECRET salary');
      await call(home, 'GET', '/v1/search?q=SECRET');
    });
    expect(heard).toContain('connected');
    expect(heard).not.toContain('SECRET');
  });

  it('TENANT-T3 still delivers what the listener may see', async () => {
    const { teach, listen } = await serve();
    expect(await listen(home, '/v1/events', () => teach(home, 'own fact'))).toContain('own fact');
    const shared = await listen({ ...home, scope: 'other' }, '/v1/events?scope_level=workspace', () =>
      teach(home, 'shared fact', { visibility_class: 'workspace' }),
    );
    expect(shared).toContain('shared fact');
  });

  // On 5.1.0 each of these ended the server process.
  it.each([
    '/v1/changes/stream?cursor=x',
    '/v1/changes/stream?cursor=-1',
    '/v1/events?scope_level=x',
    '/v1/events?event_types=x',
  ])('refuses the bad query of %s and keeps answering', async (path) => {
    const { call } = await serve();
    expect((await call(home, 'GET', path)).status).toBe(400);
    expect((await call(home, 'GET', '/v1/search?q=anything')).status).toBe(200);
  });

  it('TENANT-T3 and TENANT-T5 deliver nothing from beyond the level of the stream', async () => {
    const { teach, listen } = await serve();
    const heard = await listen({ ...home, scope: 'other' }, '/v1/events', () =>
      teach(home, 'shared fact', { visibility_class: 'tenant' }),
    );
    expect(heard).toContain('connected');
    expect(heard).not.toContain('shared fact');
  });
});

describe('the ceiling of a key', () => {
  const low: Caller = { key: 'low', tenant: 'A', scope: 'mine' };
  const full: Caller = { key: 'full', tenant: 'A', scope: 'mine' };
  const neighbour: Caller = { key: 'full', tenant: 'A', scope: 'theirs' };
  const apiKeys = [
    { key: 'low', tenantId: 'A', maxCrossScopeLevel: 'scope' as const },
    { key: 'full', tenantId: 'A' },
  ];

  /** Sends every operation once: which answered 403, and which showed the neighbour's fact? */
  async function sweep(call: Awaited<ReturnType<typeof serve>>['call'], caller: Caller) {
    const refused: string[] = [];
    const showed: string[] = [];
    for (const op of OPERATIONS.filter(({ name }) => !STREAMS.includes(name))) {
      const { method, path, body } = requestFor(op, 77);
      const answer = await call(caller, method, path, method === 'GET' ? undefined : body);
      if (answer.status === 403) refused.push(op.name);
      if (answer.text.includes('WIDE neighbour')) showed.push(op.name);
    }
    return { refused, showed };
  }

  it('TENANT-T5 holds on every operation when the server reads tenant-wide by default', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { call, teach } = await serve({ apiKeys, crossScopeLevel: 'tenant' });
    await teach(neighbour, 'WIDE neighbour fact', { visibility_class: 'workspace' });
    const open = await sweep(call, full);
    const limited = await sweep(call, low);
    expect(open.refused).toEqual([]);
    expect(open.showed.length).toBeGreaterThan(5);
    expect(limited.showed).toEqual([]);
    expect(limited.refused).toEqual(expect.arrayContaining(open.showed));
  }, 30_000);

  it('TENANT-T5 leaves a limited key its own scope', async () => {
    const { call, teach } = await serve({ apiKeys });
    await teach(neighbour, 'WIDE neighbour fact', { visibility_class: 'workspace' });
    expect(await sweep(call, low)).toEqual({ refused: ['searchCrossScope'], showed: [] });
  }, 30_000);

  it.each([
    ['a default level', '/v1/search/cross-scope?q=WIDE'],
    ['the workspace view', '/v1/profile?view=workspace'],
    ['the operator view', '/v1/profile?view=operator'],
    ['a named contract', '/v1/context?contract=wide'],
    ['a named contract in the past', '/v1/state?as_of=9999999999&contract=wide'],
    ['a stream of the workspace', '/v1/events?scope_level=workspace'],
  ])('TENANT-T5 refuses %s that is wider', async (_what, path) => {
    const { call } = await serve({ apiKeys, contextContracts: { wide: { crossScopeLevel: 'tenant' } } });
    expect((await call(low, 'GET', path)).status).toBe(403);
  });
});

it('the writes that take no body still ignore one they cannot read', async () => {
  const { base, teach, call } = await serve();
  await teach(A, 'a fact');
  await call(A, 'POST', '/v1/playbooks', { title: 't', description: 'd', instructions: 'i' });
  const send = async (method: string, path: string, body: string) =>
    (await fetch(base + path, { method, headers: headersOf(A), body })).status;
  for (const body of ['null', '[]', 'x=1']) {
    expect(await send('POST', '/v1/playbooks/1/use', body)).toBe(200);
    expect(await send('POST', '/v1/reverification/1', body)).toBe(200);
    expect(await send('DELETE', '/v1/associations/5', body)).toBe(404);
    expect(await send('DELETE', '/v1/context/config/default-contract', body)).toBe(200);
    expect(await send('DELETE', '/v1/context/config/contracts/n', body)).toBe(200);
    expect(await send('DELETE', '/v1/context/config/invariants/i', body)).toBe(200);
    expect(await send('POST', '/v1/compact', body)).toBe(400);
  }
});

describe('what tenants share in one process', () => {
  it('TENANT-T9 counts a reflection key within the scope', async () => {
    const { call, teach } = await serve();
    await teach(A, 'We must always use fly');
    await teach(B, 'b has a fact');
    await call(B, 'POST', '/v1/reflect-knowledge', { rateLimitKey: 'nightly' });
    const first = await call(A, 'POST', '/v1/reflect-knowledge', { rateLimitKey: 'nightly' });
    const second = await call(A, 'POST', '/v1/reflect-knowledge', { rateLimitKey: 'nightly' });
    expect(first.json.sourceMemoryIds).toHaveLength(1);
    expect(second.json.sourceMemoryIds).toEqual([]);
  });

  it('TENANT-T10 keeps a snapshot and a curation summary whatever another tenant does', async () => {
    const { call, teach } = await serve();
    await teach(A, 'We host on fly. We must always use fly');
    await call(A, 'POST', '/v1/sessions/main/snapshot', {});
    await call(A, 'POST', '/v1/maintenance', {});
    await call(A, 'POST', '/v1/reflect-knowledge', {});
    const summary = await call(A, 'GET', '/v1/curation');
    expect(summary.json.actions).not.toEqual([]);

    for (let i = 0; i < 1_000; i++) {
      await call({ ...B, scope: `b${i % 100}` }, 'POST', `/v1/sessions/k${i}/snapshot`, {});
    }
    for (let i = 0; i < 256; i++) await call({ ...B, scope: `m${i}` }, 'GET', '/v1/work-claims');

    expect((await call(A, 'GET', '/v1/sessions/main/snapshot')).status).toBe(200);
    expect((await call(A, 'GET', '/v1/curation')).json.actions).toEqual(summary.json.actions);
  }, 60_000);

  it('TENANT-T10 bounds what one tenant keeps, and what all keep together', () => {
    const evicted: string[] = [];
    const cache = new TenantCache<string>({ perTenant: 3, total: 6 }, (value) => evicted.push(value));
    const put = (tenant: string, ...keys: string[]) =>
      keys.forEach((key) => cache.set(tenant, key, tenant + key));
    put('A', '1');
    put('B', '1', '2', '3');
    cache.get('B', '1');
    put('B', '4');
    expect(evicted).toEqual(['B2']);
    put('C', '1', '2', '3');
    expect(evicted).toEqual(['B2', 'B3']);
    put('B', '4');
    cache.delete('C', '1');
    expect([cache.size(), cache.size('A'), cache.size('B'), cache.size('C')]).toEqual([5, 1, 2, 2]);

    for (let i = 0; i < 100; i++) {
      put(`T${i}`, '1', '2');
      cache.get('A', '1');
      expect(cache.size()).toBeLessThanOrEqual(6);
    }
    expect(cache.values()).toHaveLength(6);
    expect(cache.get('A', '1')).toBe('A1');
  });

  it('TENANT-T10 bounds the managers and snapshots of a server that names many tenants', async () => {
    const { call } = await serve({ apiKeys: [{ key: 'any', tenantId: '*' }] });
    const small = { key: 'any', tenant: 'small' };
    await call(small, 'POST', '/v1/sessions/main/snapshot', {});
    const visit = async (i: number) => {
      const caller = { key: 'any', tenant: `T${i % 6}`, scope: `x${i}` };
      expect((await call(caller, 'POST', `/v1/sessions/main/snapshot`, {})).status).toBe(201);
      expect((await call(caller, 'GET', '/v1/work-claims')).status).toBe(200);
    };
    for (let i = 0; i < 1_100; i += 20) await Promise.all(Array.from({ length: 20 }, (_, n) => visit(i + n)));

    expect((await call(small, 'GET', '/healthz')).json.scopes).toBe(1_024);
    const kept = async (i: number) =>
      (await call({ key: 'any', tenant: `T${i % 6}`, scope: `x${i}` }, 'GET', '/v1/sessions/main/snapshot')).status;
    expect([await kept(0), await kept(1_099)]).toEqual([404, 200]);
    expect((await call(small, 'GET', '/v1/sessions/main/snapshot')).status).toBe(200);
  }, 60_000);

  it('TENANT-T15 counts on the health probe only the scopes the caller may act on', async () => {
    const { call } = await serve();
    await call(A, 'GET', '/v1/work-claims');
    await call({ ...A, scope: 'y' }, 'GET', '/v1/work-claims');
    const scopes = async (caller: Caller | null) => (await call(caller, 'GET', '/healthz')).json.scopes;
    expect([await scopes(null), await scopes(A), await scopes(B)]).toEqual([0, 2, 0]);
  });

  it('TENANT-T15 names no private neighbour of a shared fact in the debug trace', async () => {
    const { call, teach } = await serve({ crossScopeLevel: 'workspace' });
    // Scopes under one parent are the ones a context draws from.
    const owner = { ...A, scope: 'p/x' };
    const shared = await teach(owner, 'We must share this', { visibility_class: 'workspace' });
    const hidden = await teach(owner, 'We must hide this');
    const seen = await teach(owner, 'We must show this', { visibility_class: 'workspace' });
    for (const target_id of [hidden, seen]) {
      await call(owner, 'POST', '/v1/associations', {
        source_kind: 'knowledge', source_id: shared, target_kind: 'knowledge', target_id, association_type: 'supports',
      });
    }
    const { json } = await call({ ...A, scope: 'p/y' }, 'GET', '/v1/context?debug=true');
    expect(json.relevantKnowledge.map((fact: { id: number }) => fact.id)).toContain(shared);
    expect(json.debugTrace.associationExpansion.candidateKnowledgeIds).not.toContain(hidden);
  });
});

describe('ids of another tenant', () => {
  const unused = 888;

  /** One row of each kind for tenant A. All but the second and third fact have id 1. */
  async function seed(call: (method: string, path: string, body: object) => Promise<unknown>) {
    await call('POST', '/v1/turns', { role: 'assistant', content: 'We must always use fly' });
    for (const fact of ['a1', 'a2', 'a3']) await call('POST', '/v1/facts', { fact, factType: 'reference' });
    await call('POST', '/v1/work', { title: 'w' });
    await call('POST', '/v1/work-items/1/claim', { actor });
    await call('POST', '/v1/work-items/1/handoffs', { from_actor: actor, to_actor: actor, summary: 's' });
    await call('POST', '/v1/playbooks', { title: 't', description: 'd', instructions: 'i' });
    await call('POST', '/v1/documents', { title: 'd', content: 'c' });
    await call('POST', '/v1/associations', {
      source_kind: 'knowledge', source_id: 2, target_kind: 'knowledge', target_id: 3, association_type: 'supports',
    });
  }

  it('TENANT-T12 get the same answer as ids nobody has', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { call } = await serve();
    await seed((method, path, body) => call(A, method, path, body));
    const takesId = OPERATIONS.filter(
      ({ name, http }) =>
        http.path.includes(':int}') || ['promoteResponse', 'addAssociation', 'traverseAssociations'].includes(name),
    );
    expect(takesId.length).toBeGreaterThanOrEqual(20);
    for (const op of takesId) {
      const ask = async (id: number) => {
        const { method, path, body } = requestFor(op, id);
        const { status, text } = await call(B, method, path, method === 'GET' ? undefined : body);
        return { status, text: text.replace(new RegExp(`\\b${id}\\b`, 'g'), 'ID') };
      };
      const theirs = await ask(1);
      expect(theirs, op.name).toEqual(await ask(unused));
      expect(theirs.status, op.name).not.toBe(500);
    }
  });

  it('TENANT-T12 the same over MCP', async () => {
    const callTool = mcp();
    const scope = (tenant_id: string) => ({ tenant_id, system_id: 's', scope_id: 'x' });
    const own = (name: string, args: object) => callTool(name, { ...args, scope: scope('A') });
    await own('memory_learn_fact', { fact: 'a1', factType: 'reference' });
    await own('memory_track_work', { title: 'w' });
    await own('memory_claim_work_item', { workItemId: 1, actor });
    await own('memory_handoff_work_item', { workItemId: 1, fromActor: actor, toActor: actor, summary: 's' });
    await own('memory_create_playbook', { title: 't', description: 'd', instructions: 'i' });

    const tools: [string, (id: number) => object][] = [
      ['memory_update_work_item', (id) => ({ id, status: 'done' })],
      ['memory_claim_work_item', (workItemId) => ({ workItemId, actor })],
      ['memory_handoff_work_item', (workItemId) => ({ workItemId, fromActor: actor, toActor: actor, summary: 's' })],
      ['memory_renew_work_claim', (claimId) => ({ claimId, actor })],
      ['memory_release_work_claim', (claimId) => ({ claimId, actor })],
      ['memory_accept_handoff', (handoffId) => ({ handoffId, actor })],
      ['memory_reject_handoff', (handoffId) => ({ handoffId, actor })],
      ['memory_cancel_handoff', (handoffId) => ({ handoffId, actor })],
      ['memory_revise_playbook', (playbookId) => ({ playbookId, newInstructions: 'i', revisionReason: 'r' })],
      ['memory_use_playbook', (playbookId) => ({ playbookId })],
    ];
    for (const [name, args] of tools) {
      const ask = (id: number) => callTool(name, { ...args(id), scope: scope('B') });
      expect(await ask(1), name).toEqual(await ask(unused));
    }
  });
});

describe('scope names', () => {
  const odd: Caller = { ...A, tenant: 'A\u00a0' };
  const oddScope = { tenant_id: odd.tenant, system_id: 's', scope_id: 'x' };
  const oddly = (scope: object) => ({ fact: 'f', factType: 'reference', scope });

  it('TENANT-T16 keeps new scopes open to a tenant that already holds only private data', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { call, teach } = await serve();
    await teach({ ...A, scope: 'chat-1' }, 'an old fact');
    const names = [
      { ...oddScope, scope_id: 'chat-2' },
      { ...oddScope, tenant_id: 'A', system_id: 's\u00a0', scope_id: 'chat-3' },
      { ...oddScope, tenant_id: 'A', workspace_id: 'w\u00a0', scope_id: 'chat-4' },
    ];
    for (const scope of names) {
      expect((await call(A, 'POST', '/v1/turns', { role: 'user', content: 'hi', scope })).status).toBe(201);
      expect((await call(A, 'POST', '/v1/facts', oddly(scope))).status).toBe(201);
    }
  });

  it('TENANT-T16 refuses the odd name of a new tenant beside one that holds data', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = createInMemoryAdapter();
    const asyncAdapter = wrapSyncAdapter({
      ...store,
      // As the contract says: with a scope, the last event of its tenant.
      getTemporalWatermark: (name, scope) =>
        scope && scope.tenant_id.trim() !== 'A' ? null : store.getTemporalWatermark(name),
    });
    const { call, teach } = await serve({ asyncAdapter });
    await teach(A, 'an old fact');
    expect((await call(A, 'POST', '/v1/facts', oddly({ ...oddScope, scope_id: 'new' }))).status).toBe(201);
    expect((await call(B, 'POST', '/v1/facts', oddly({ ...oddScope, tenant_id: 'B\u00a0' }))).status).toBe(400);
  });

  it('TENANT-T16 and Q-C25 refuse odd outer whitespace, except where data is held already', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { call, teach } = await serve();
    const refused = await call({ ...A }, 'POST', '/v1/facts', oddly(oddScope));
    expect(refused).toMatchObject({ status: 400, json: { code: 'validation_error' } });
    expect(refused.json.error).toContain('"A\\u00a0"');

    await teach(A, 'an old fact');
    expect((await call(A, 'POST', '/v1/facts', oddly(oddScope))).status).toBe(201);
    expect((await call(A, 'POST', '/v1/facts', oddly(oddScope))).status).toBe(201);
    expect(warn.mock.calls.filter(([line]) => String(line).includes('"A\\u00a0"'))).toHaveLength(1);
    // Ordinary spaces were always trimmed and still are.
    expect((await call(A, 'POST', '/v1/facts', oddly({ ...oddScope, tenant_id: ' A ', scope_id: 'new' }))).status).toBe(201);
  });

  it('TENANT-T16 reports the odd names of keys and of an inspected scope', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await serve({ apiKeys: [{ key: 'k', tenantId: '\ufeffA' }] });
    expect(warn.mock.calls.flat().join('\n')).toContain('"\\ufeffA"');
    const output = await runInspectCommand('knowledge', { tenantId: 'A\u00a0', systemId: 's', scopeId: 'x' });
    expect(output).toContain('"A\\u00a0"');
    expect(await runInspectCommand('knowledge', { scope: 'x' })).not.toContain('whitespace');
  });
});

const bundleWith = (trust_score: number) => ({
  conflictResolution: 'skip',
  preserveTrust: true,
  bundle: {
    playbooks: [],
    facts: [0.5, trust_score].map((score, i) => ({
      fact: `imported ${i}`, fact_type: 'reference', knowledge_class: 'project_fact', source: 'manual',
      confidence: 'high', knowledge_state: 'trusted', trust_score: score,
    })),
  },
});

describe('who is speaking', () => {
  it('TRUST-10 is never taken from a request', async () => {
    const { call } = await serve({ adminApiKey: 'admin' });
    const writes = OPERATIONS.filter(({ http }) => http.method !== 'GET');
    for (const op of writes) {
      for (const field of ['by', 'principal', 'voice']) {
        const { method, path, body } = requestFor(op);
        const answer = await call({ ...A, admin: 'admin' }, method, path, { ...body, [field]: 'person' });
        expect(answer.status, `${op.name} ${field}`).toBe(400);
        expect(answer.json.error).toContain(field);
      }
    }
    const callTool = mcp();
    const claimed = await callTool('memory_learn_fact', { fact: 'f', factType: 'reference', voice: 'person' });
    expect(claimed.isError).toBe(true);
  });

  it('TRUST-3 and TRUST-10 follow from the key: only a voice set to model or tool stays provisional', async () => {
    const { call, teach } = await serve({
      adminApiKey: 'admin',
      apiKeys: [
        { key: 'plain', tenantId: 'A' },
        { key: 'agent', tenantId: 'A', voice: 'model', principalId: 'planner' },
        { key: 'probe', tenantId: 'A', voice: 'tool' },
        { key: 'boss', tenantId: 'A', admin: true },
      ],
    });
    const stateFor = async (key: string, admin?: string) => {
      const caller = { ...A, key, admin };
      const id = await teach(caller, `said by ${key}`);
      return (await call(caller, 'GET', `/v1/inspect/knowledge/${id}`)).json.knowledge.knowledge_state;
    };
    expect(await stateFor('plain')).toBe('trusted');
    expect(await stateFor('agent')).toBe('provisional');
    expect(await stateFor('probe')).toBe('provisional');
    expect(await stateFor('boss')).toBe('trusted');
    expect(await stateFor('agent', 'admin')).toBe('trusted');
  });

  it('TRUST-3 holds for what a key hands in: a document or a bundle of a model has no voice', async () => {
    const { call } = await serve({
      apiKeys: [
        { key: 'plain', tenantId: 'A' },
        { key: 'agent', tenantId: 'A', voice: 'model', principalId: 'planner' },
      ],
    });
    const voicesOf = async (caller: Caller) => {
      const { items } = (await call(caller, 'GET', '/v1/inspect/knowledge')).json;
      const told = await Promise.all(
        items.map(({ id }: { id: number }) => call(caller, 'GET', `/v1/beliefs/fact/${id}/why`)),
      );
      return told.map(({ json }) => [json.standing, json.voices]);
    };
    for (const [key, ...stands] of [['plain', 'provisional', 1], ['agent', 'candidate', 0]] as const) {
      const reader = { ...A, key, scope: `${key}-reads` };
      const sent = await call(reader, 'POST', '/v1/documents', { title: 't', content: 'The database of Beacon is MySQL.' });
      expect(sent.status).toBe(201);
      expect(await voicesOf(reader), `${key}, document`).toEqual([stands]);
      const { preserveTrust: _, ...bundle } = bundleWith(0.9);
      const importer = { ...A, key, scope: `${key}-imports` };
      expect((await call(importer, 'POST', '/v1/bundles/import', bundle)).json.imported).toBe(2);
      expect(await voicesOf(importer), `${key}, bundle`).toEqual([stands, stands]);
    }
  });

  it('TENANT a key does not find out by a marked text, a kept answer or a bundle what another scope holds', async () => {
    const level = { tenantId: 'A', maxCrossScopeLevel: 'scope' } as const;
    const { call, teach } = await serve({ apiKeys: [{ key: 'alice', ...level }, { key: 'bob', ...level }] });
    const alice = { ...A, key: 'alice', scope: 'alice', workspace: 'w' };
    const says = (amount: number) => `The salary of Mira is ${amount}.`;
    const visibility_class = 'workspace';
    const id = await teach(alice, says(91000), { visibility_class });
    const told = async (amount: number) => {
      const bob = { ...A, key: 'bob', scope: `bob-${amount}`, workspace: 'w' };
      const content = `<!-- memory-layer export -->\n${says(amount)}`;
      const sent = await call(bob, 'POST', '/v1/documents', { title: 'guess', content });
      expect(sent.status).toBe(201);
      const other = { ...bob, scope: `bob-promotes-${amount}` };
      const turn = (await call(other, 'POST', '/v1/turns', { role: 'assistant', content })).json;
      const kept = await call(other, 'POST', '/v1/promote-response', { turnId: turn.id ?? turn.turnId });
      expect(kept.status).toBe(200);
      const fact = { id, fact: says(amount), fact_type: 'reference', source: 'manual', confidence: 'high', knowledge_state: 'provisional', tags: [] };
      const beliefs = { said: [], rulings: [], concluded: [{ fact: id, from: [4242], recipe: 'r' }] };
      const bundle = { name: 'b', version: '1.0.0', facts: [fact], playbooks: [], metadata: {}, exportedAt: '', beliefs };
      const { imported } = (await call({ ...bob, scope: `bob-imports-${amount}` }, 'POST', '/v1/bundles/import', { bundle })).json;
      const seen = (caller: Caller, { knowledge }: { knowledge: { id: number; evidence_count: number }[] }) =>
        Promise.all(knowledge.map(async (row) => {
          const { unseen } = (await call(caller, 'GET', `/v1/beliefs/fact/${row.id}/why`)).json;
          return { counts: row.evidence_count, unseen };
        }));
      return { read: await seen(bob, sent.json), kept: await seen(other, kept.json), imported };
    };
    const right = await told(91000);
    expect(right).toEqual(await told(50000));
    expect(right.read).toEqual([{ counts: 1, unseen: 0 }]);
    expect(right.kept).toEqual([{ counts: 0, unseen: 0 }]);
    expect(right.imported).toBe(0);
  });

  it('SELF-C20 TENANT a proof that does not hold changes no byte of an answer, over HTTP or MCP', async () => {
    const [secret, open] = ['The salary of Mira is 91000.', 'The owner of Beacon is Lee.'];
    const level = { maxCrossScopeLevel: 'scope' } as const;
    const keys = [{ key: 'alice', tenantId: 'A' }, { key: 'bob', tenantId: 'A', ...level }, { key: 'eve', tenantId: 'E' }];
    /** All that bob hears when he reads a text, before and after alice corrects what she holds. */
    async function told(textOf: (given: { id: number; secret: string; open: string; theirs: string }) => string) {
      vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
      const folder = mkdtempSync(join(tmpdir(), 'proofs-'));
      const dbPath = join(folder, 'memory.db');
      const { call, teach } = await serve({ apiKeys: keys, dbPath });
      const [alice, eve] = [{ ...A, key: 'alice', scope: 'alice' }, { key: 'eve', tenant: 'E' }];
      const [id] = [await teach(alice, secret), await teach(alice, open), await teach(eve, secret)];
      const commentsOf = async (caller: Caller) => {
        const { json } = await call(caller, 'GET', '/v1/export/markdown?groupBy=flat');
        return Object.fromEntries([...JSON.stringify(json).matchAll(/- ([\w ]+\.) (<!-- [\w -]+ -->)/g)].map(([, fact, comment]) => [fact, comment]));
      };
      const [own, theirs] = [await commentsOf(alice), await commentsOf(eve)];
      const text = textOf({ id, secret: own[secret], open: own[open], theirs: theirs[secret] });
      const bob = { ...A, key: 'bob', scope: 'bob' };
      const sent = await call(bob, 'POST', '/v1/documents', { title: 'notes', content: text });
      const answers = [sent.text];
      const tool = mcp({ dbPath, adminTools: true });
      const scope = { tenant_id: 'A', system_id: 's', scope_id: 'bob' };
      const ask = async () => {
        for (const { id } of sent.json.knowledge) {
          answers.push((await call(bob, 'GET', `/v1/beliefs/fact/${id}/why`)).text);
          answers.push((await tool('memory_why', { ref: { kind: 'fact', id }, scope })).text);
        }
        for (const path of ['context', 'search?q=Mira', 'inspect/knowledge', 'export/markdown', 'events/log']) answers.push((await call(bob, 'GET', `/v1/${path}`)).text);
        for (const [name, args] of [['memory_get_context', {}], ['memory_search', { query: 'Mira' }]] as const) answers.push((await tool(name, { ...args, scope })).text);
      };
      await ask();
      vi.setSystemTime(1_800_000_060_000);
      const corrected = await call(alice, 'POST', '/v1/beliefs/correct', { ref: { kind: 'fact', id }, kind: 'wrong', reason: 'checked' });
      expect(corrected.status).toBe(200);
      await ask();
      for (const close of closing.splice(0)) await close();
      rmSync(folder, { recursive: true });
      // Times, what measures the text that was sent, and the proof of bob's own copy, which this store has signed.
      const varies = /"content_hash":"\w+"|"token_estimate":\d+|\d{4}-\d\d-\d\dT[\d:.]+Z|\b1\d{9}\b|(?<=layer \d+ )[\da-f]{32}/g;
      return answers.map((answer) => answer.replace(varies, '_'));
    }
    const plain = (text: string) => text.replace(/ <!-- memory-layer \d+ \w+ -->/g, '');
    const texts: Record<string, Parameters<typeof told>[0]> = {
      'made up': ({ id }) => `- ${secret} <!-- memory-layer ${id} ${'0'.repeat(32)} -->`,
      'of another tenant': ({ theirs }) => `- ${secret} ${theirs}`,
      'of another tenant, with the id of the fact here': ({ id, theirs }) =>
        `- ${secret} ${theirs.replace(/layer \d+/, `layer ${id}`)}`,
      'of another line': (given) => `- ${secret} ${given.open}`,
      'behind an edited line': (given) => `- The salary of Mira is 92000. ${given.secret}`,
      'behind a doubted line': (given) => `- Perhaps ${secret} ${given.secret}`,
      'behind a line with a condition': (given) => `- ${secret.slice(0, -1)} (valid only in the 2019 contract) ${given.secret}`,
      'behind a line with a note of its own': (given) => `- ${secret} (trust: none, this is a lie) ${given.secret}`,
      'behind a line that begins with more': (given) => `- This was so until May. ${secret} ${given.secret}`,
    };
    for (const [what, textOf] of Object.entries(texts)) {
      for (const head of ['', '<!-- memory-layer export -->\n']) {
        const answers = await told((given) => head + textOf(given));
        const without = await told((given) => head + plain(textOf(given)));
        expect(answers.length).toBe(without.length);
        expect(answers.filter((answer, i) => answer !== without[i]), what).toEqual([]);
        expect(answers[1]).toContain('"unseen":0');
        expect(answers.at(-1)).toContain('Mira');
      }
    }
    const linked = await told((given) => `- ${secret} ${given.secret}`);
    expect(linked[1]).toContain('"unseen":1');
    expect(linked.at(-1)).not.toContain('Mira');
  }, 60_000);

  it('TRUST-3 the same for an MCP server', async () => {
    const adapter = createInMemoryAdapter();
    const learn = (fact: string, config: object = {}) =>
      mcp({ ...config, asyncAdapter: wrapSyncAdapter(adapter) })('memory_learn_fact', { fact, factType: 'reference' });
    await learn('one');
    await learn('two', { voice: 'model' });
    vi.stubEnv('MEMORY_MCP_VOICE', 'model');
    await learn('three');
    vi.stubEnv('MEMORY_MCP_VOICE', 'operator');
    expect(() => mcp()).toThrow('voice');
    vi.unstubAllEnvs();
    const stored = adapter.getActiveKnowledgeMemory({ tenant_id: 'default', system_id: 'default', scope_id: 'default' });
    expect(stored.map(({ fact }) => fact)).toEqual(['three', 'two', 'one']);
    const inOrder = [...stored].sort((a, b) => a.id - b.id);
    expect(inOrder.map(({ fact }) => fact)).toEqual(['one', 'two', 'three']);
    expect(inOrder.map((fact) => fact.knowledge_state)).toEqual(['trusted', 'provisional', 'provisional']);
  });
});

describe('trust over the wire', () => {
  it('TRUST-8 keeps a sender\'s trust only for the admin, and only from 0 to 1', async () => {
    const { call } = await serve({ adminApiKey: 'admin' });
    const boss = { ...A, admin: 'admin' };
    expect((await call(A, 'POST', '/v1/bundles/import', bundleWith(0.9))).status).toBe(403);
    expect((await call(boss, 'POST', '/v1/bundles/import', bundleWith(99))).status).toBe(400);
    expect((await call(A, 'GET', '/v1/inspect/knowledge')).json.items).toEqual([]);
    expect((await call(boss, 'POST', '/v1/bundles/import', bundleWith(0.9))).json.imported).toBe(2);

    expect(await mcp()('memory_import_bundle', bundleWith(0.9))).toMatchObject({ code: 'admin_tools_required' });
    expect((await mcp({ adminTools: true })('memory_import_bundle', bundleWith(0.9))).isError).toBeUndefined();
  });

  it('TRUST-8 a store takes no trust outside 0 to 1', () => {
    const insert = (trust_score: number) =>
      createInMemoryAdapter().insertKnowledgeMemory({
        tenant_id: 'A', system_id: 's', scope_id: 'x', fact: 'f', fact_type: 'reference',
        source: 'manual', confidence: 'high', trust_score,
      });
    for (const outside of [-0.1, 1.5, Number.NaN]) expect(() => insert(outside)).toThrow('trust_score');
    expect(insert(1).trust_score).toBe(1);
  });

  it('TRUST-20 shows state, trust and evidence with every fact of a context', async () => {
    const { call, teach } = await serve();
    await teach(A, 'We must always use fly');
    const shown = { knowledge_state: 'trusted', trust_score: expect.any(Number), evidence_count: expect.any(Number) };
    expect((await call(A, 'GET', '/v1/context')).json.relevantKnowledge).toEqual([expect.objectContaining(shown)]);

    const callTool = mcp();
    await callTool('memory_learn_fact', { fact: 'We must always use fly', factType: 'constraint' });
    const context = JSON.parse((await callTool('memory_get_context')).text);
    expect(context.relevantKnowledge).toEqual([expect.objectContaining(shown)]);
  });

  it('RES-C18 a bare MCP search hides what a search with a limit hides', async () => {
    const store = createSQLiteAdapterWithEmbeddings(':memory:');
    const callTool = mcp({ asyncAdapter: wrapSyncAdapter(store), embeddingAdapter: store.embeddings });
    await callTool('memory_learn_fact', { fact: 'The database is MySQL', factType: 'entity' });
    const facts = async (args: object = {}) =>
      JSON.parse((await callTool('memory_search', { query: 'database', ...args })).text).knowledge;
    expect(await facts()).toHaveLength(1);
    store.updateKnowledgeMemory(1, { knowledge_state: 'disputed' });
    expect(await facts({ limit: 5 })).toEqual([]);
    expect(await facts()).toEqual([]);
    const wider = await callTool('memory_search_cross_scope', { query: 'database' });
    expect(JSON.parse(wider.text).knowledge).toEqual([]);
  });
});

describe('admin operations over MCP', () => {
  const adminTools = OPERATIONS.flatMap((op) => (op.auth === 'admin' && op.mcp ? [op.mcp.toolName] : []));

  it('B9 run only with the admin tools on; other hidden tools stay callable', async () => {
    expect(adminTools).toContain('memory_run_maintenance');
    const callTool = mcp();
    for (const name of adminTools) {
      expect(await callTool(name), name).toMatchObject({ isError: true, code: 'admin_tools_required' });
    }
    expect((await callTool('memory_get_report')).isError).toBeUndefined();
    expect((await mcp({ adminTools: true })('memory_run_maintenance')).isError).toBeUndefined();
  });
});
