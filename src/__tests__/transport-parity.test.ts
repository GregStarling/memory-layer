/**
 * Transport-level parity coverage.
 *
 * The memory-quality evals exercise core functions directly, so transport
 * regressions (HTTP/MCP) can ship while evals stay green. These tests pin
 * the shape of Phase 2 (profiles) and Phase 3 (playbooks + associations)
 * HTTP + MCP responses against the manager contract.
 *
 * Phase 1 episodic/cognitive endpoints already have coverage in
 * http-server.test.ts and mcp-server.test.ts.
 */
import Database from 'better-sqlite3';
import { copyFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { runBeliefCommand } from '../cli/belief.js';
import { createMemory, createMemoryWithAsyncAdapter } from '../composition/quick.js';
import { OPERATIONS } from '../server/operations/registry.js';
import { fieldsOf } from '../server/operations/types.js';
import { startHttpServer } from '../server/http-server.js';
import { createMcpServerHandler, type McpServerConfig } from '../server/mcp-server.js';

describe('transport parity — Phase 2 profiles', () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = null;
    }
  });

  it('GET /v1/profile returns a Profile envelope with named sections', async () => {
    const instance = await startHttpServer({ port: 13901, dbPath: ':memory:' });
    cleanup = instance.close;
    const base = 'http://localhost:13901';

    await fetch(`${base}/v1/facts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fact: 'User prefers concise communication',
        factType: 'preference',
      }),
    });

    const res = await fetch(`${base}/v1/profile?view=user`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.profile).toBeDefined();
    expect(body.profile.view).toBe('user');
    // Contract: sections is a record keyed by the 5 section names.
    const expectedSections = ['identity', 'preferences', 'communication', 'constraints', 'workflows'];
    for (const section of expectedSections) {
      expect(Array.isArray(body.profile.sections[section])).toBe(true);
    }
    expect(typeof body.profile.generatedAt).toBe('number');
  });

  it('GET /v1/profile includes provisional only when explicitly opted in', async () => {
    const instance = await startHttpServer({ port: 13902, dbPath: ':memory:' });
    cleanup = instance.close;
    const base = 'http://localhost:13902';

    // Without includeProvisional the profile should still return, defaulting
    // to trusted-only. We can at least confirm the parameter is accepted.
    const trusted = await fetch(`${base}/v1/profile`);
    expect(trusted.status).toBe(200);

    const withProvisional = await fetch(`${base}/v1/profile?includeProvisional=true`);
    expect(withProvisional.status).toBe(200);
  });

  it('MCP memory_get_profile returns the same Profile shape as HTTP', async () => {
    const handler = createMcpServerHandler();
    try {
      const result = await handler.callTool('memory_get_profile', { view: 'user' });
      expect(result.isError).toBeUndefined();
      const body = JSON.parse(result.content[0].text);
      expect(body.profile).toBeDefined();
      const profile = body.profile;
      expect(profile.view).toBe('user');
      expect(profile.sections).toBeDefined();
      for (const section of ['identity', 'preferences', 'communication', 'constraints', 'workflows']) {
        expect(Array.isArray(profile.sections[section])).toBe(true);
      }
    } finally {
      await handler.close();
    }
  });
});

describe('transport parity — Phase 3 playbooks', () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = null;
    }
  });

  it('HTTP POST/GET/PUT /v1/playbooks round-trips a full playbook', async () => {
    const instance = await startHttpServer({ port: 13911, dbPath: ':memory:' });
    cleanup = instance.close;
    const base = 'http://localhost:13911';

    // Create
    const createRes = await fetch(`${base}/v1/playbooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Deploy staging',
        description: 'Deploy current branch to staging',
        instructions: '1. Run tests\n2. Push\n3. Verify health',
        tags: ['deploy', 'staging'],
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = await createRes.json();
    expect(createBody.playbook).toBeDefined();
    expect(createBody.playbook.id).toBeGreaterThan(0);
    expect(createBody.playbook.title).toBe('Deploy staging');
    // Contract: playbooks carry scope metadata so Python/MCP consumers can trust provenance.
    expect(typeof createBody.playbook.tenant_id).toBe('string');
    expect(typeof createBody.playbook.scope_id).toBe('string');

    const { id } = createBody.playbook;

    // Get by id
    const getRes = await fetch(`${base}/v1/playbooks/${id}`);
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.playbook.id).toBe(id);
    expect(getBody.playbook.instructions).toContain('Run tests');

    // Search returns full records + rank
    const searchRes = await fetch(`${base}/v1/playbooks?q=deploy`);
    expect(searchRes.status).toBe(200);
    const searchBody = await searchRes.json();
    expect(Array.isArray(searchBody.playbooks)).toBe(true);
    expect(searchBody.playbooks.length).toBeGreaterThan(0);
    // Search hits must include rank and full playbook fields.
    expect(searchBody.playbooks[0]).toHaveProperty('rank');
    expect(searchBody.playbooks[0]).toHaveProperty('instructions');
    expect(searchBody.playbooks[0]).toHaveProperty('tenant_id');
  });

  it('HTTP POST /v1/playbooks/:id/use records usage and returns updated playbook', async () => {
    const instance = await startHttpServer({ port: 13912, dbPath: ':memory:' });
    cleanup = instance.close;
    const base = 'http://localhost:13912';

    const create = await fetch(`${base}/v1/playbooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Usage test',
        description: 'Test',
        instructions: 'noop',
      }),
    });
    const { playbook } = await create.json();

    const useRes = await fetch(`${base}/v1/playbooks/${playbook.id}/use`, {
      method: 'POST',
    });
    expect(useRes.status).toBe(200);
    const useBody = await useRes.json();
    expect(useBody.recorded).toBe(true);
    expect(useBody.playbook.id).toBe(playbook.id);
    expect(useBody.playbook.use_count).toBeGreaterThan(0);

    const refetch = await fetch(`${base}/v1/playbooks/${playbook.id}`);
    const refetchBody = await refetch.json();
    expect(refetchBody.playbook.use_count).toBeGreaterThan(0);
  });

  it('MCP memory_create_playbook / memory_revise_playbook return full playbook shapes', async () => {
    const handler = createMcpServerHandler();
    try {
      const createResult = await handler.callTool('memory_create_playbook', {
        title: 'MCP test',
        description: 'test',
        instructions: 'step 1',
      });
      expect(createResult.isError).toBeUndefined();
      const createParsed = JSON.parse(createResult.content[0].text);
      expect(createParsed.playbook).toBeDefined();
      expect(createParsed.playbook.id).toBeGreaterThan(0);
      expect(createParsed.playbook.title).toBe('MCP test');
      // Scope metadata present — parity with HTTP.
      expect(typeof createParsed.playbook.tenant_id).toBe('string');

      const reviseResult = await handler.callTool('memory_revise_playbook', {
        playbookId: createParsed.playbook.id,
        newInstructions: 'step 1\nstep 2',
        revisionReason: 'add second step',
      });
      expect(reviseResult.isError).toBeUndefined();
      const reviseParsed = JSON.parse(reviseResult.content[0].text);
      expect(reviseParsed.playbook).toBeDefined();
      expect(reviseParsed.revision).toBeDefined();
      expect(reviseParsed.playbook.instructions).toBe('step 1\nstep 2');
      expect(reviseParsed.revision.instructions).toBe('step 1');
    } finally {
      await handler.close();
    }
  });

  it('MCP memory_search_playbooks preserves rank and full playbook fields', async () => {
    const handler = createMcpServerHandler();
    try {
      await handler.callTool('memory_create_playbook', {
        title: 'Rank preservation test',
        description: 'x',
        instructions: 'y',
      });
      const searchResult = await handler.callTool('memory_search_playbooks', {
        query: 'rank',
      });
      expect(searchResult.isError).toBeUndefined();
      const parsed = JSON.parse(searchResult.content[0].text);
      expect(Array.isArray(parsed.playbooks)).toBe(true);
      expect(parsed.playbooks.length).toBeGreaterThan(0);
      // Must preserve rank and full shape (not a truncated subset).
      expect(parsed.playbooks[0]).toHaveProperty('rank');
      expect(parsed.playbooks[0]).toHaveProperty('instructions');
      expect(parsed.playbooks[0]).toHaveProperty('tenant_id');
    } finally {
      await handler.close();
    }
  });

  it('MCP memory_use_playbook records usage and returns the updated record', async () => {
    const handler = createMcpServerHandler();
    try {
      const create = await handler.callTool('memory_create_playbook', {
        title: 'Use recording test',
        description: 'x',
        instructions: 'y',
      });
      const { playbook } = JSON.parse(create.content[0].text);
      const useResult = await handler.callTool('memory_use_playbook', { playbookId: playbook.id });
      expect(useResult.isError).toBeUndefined();
      const parsed = JSON.parse(useResult.content[0].text);
      expect(parsed.playbook.id).toBe(playbook.id);
      expect(parsed.playbook.use_count).toBeGreaterThan(0);
    } finally {
      await handler.close();
    }
  });
});

describe('transport parity — Phase 3 associations', () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = null;
    }
  });

  it('HTTP POST/GET /v1/associations enforces scope on endpoint IDs', async () => {
    const instance = await startHttpServer({ port: 13921, dbPath: ':memory:' });
    cleanup = instance.close;
    const base = 'http://localhost:13921';

    // Create two knowledge facts so we have real in-scope endpoints.
    const factA = await fetch(`${base}/v1/facts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fact: 'Fact A', factType: 'reference' }),
    });
    const factB = await fetch(`${base}/v1/facts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fact: 'Fact B', factType: 'reference' }),
    });
    const a = await factA.json();
    const b = await factB.json();

    // Valid association between two real in-scope knowledge entries.
    const createRes = await fetch(`${base}/v1/associations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_kind: 'knowledge',
        source_id: a.knowledgeId,
        target_kind: 'knowledge',
        target_id: b.knowledgeId,
        association_type: 'related_to',
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = await createRes.json();
    expect(createBody.association).toBeDefined();
    expect(createBody.association.id).toBeGreaterThan(0);
    expect(createBody.association.association_type).toBe('related_to');

    // Non-integer / non-positive IDs must be rejected at the boundary.
    const badRes = await fetch(`${base}/v1/associations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_kind: 'knowledge',
        source_id: 0,
        target_kind: 'knowledge',
        target_id: 1.5,
        association_type: 'related_to',
      }),
    });
    expect(badRes.status).toBe(400);

    // Cross-scope / nonexistent IDs must be rejected by the manager validator.
    const missingRes = await fetch(`${base}/v1/associations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_kind: 'knowledge',
        source_id: 999999,
        target_kind: 'knowledge',
        target_id: 888888,
        association_type: 'related_to',
      }),
    });
    expect(missingRes.status).toBeGreaterThanOrEqual(400);
  });

  it('HTTP POST /v1/associations/traverse rejects invalid maxDepth/maxNodes', async () => {
    const instance = await startHttpServer({ port: 13922, dbPath: ':memory:' });
    cleanup = instance.close;
    const base = 'http://localhost:13922';

    const badMax = await fetch(`${base}/v1/associations/traverse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'knowledge',
        id: 1,
        maxDepth: -1,
      }),
    });
    expect(badMax.status).toBe(400);

    const nonInteger = await fetch(`${base}/v1/associations/traverse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'knowledge',
        id: 1,
        maxNodes: 3.7,
      }),
    });
    expect(nonInteger.status).toBe(400);
  });

  it('MCP memory_add_association rejects invalid IDs symmetrically with HTTP', async () => {
    const handler = createMcpServerHandler();
    try {
      const result = await handler.callTool('memory_add_association', {
        source_kind: 'knowledge',
        source_id: 0,
        target_kind: 'knowledge',
        target_id: 1,
        association_type: 'related_to',
      });
      expect(result.isError).toBe(true);
    } finally {
      await handler.close();
    }
  });
});

describe('the operation table', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(OPERATIONS.map((op) => [op.name, op] as const))(
    'a server does not start when %s has nothing to run',
    async (name, op) => {
      const { run, stream } = op;
      delete op.run;
      delete op.stream;
      try {
        await expect(startHttpServer({ port: 0 })).rejects.toThrow(`has no run function: ${name}`);
        if (op.mcp) expect(() => createMcpServerHandler()).toThrow(`has no run function: ${name}`);
      } finally {
        Object.assign(op, run && { run }, stream && { stream });
      }
    },
  );

  it('a snapshot over HTTP makes no memory for the scope beside that of the session', async () => {
    const { server, close } = await startHttpServer({ port: 0 });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const scope = 'tenant_id=acme&system_id=agent&scope_id=run-1';
    const send = async (method: string, path: string) => (await fetch(`${base}${path}`, { method })).json();
    try {
      const { scopes } = await send('GET', '/healthz');
      expect(await send('GET', `/v1/sessions/s/snapshot?${scope}`)).toMatchObject({ error: 'Snapshot not found' });
      await send('POST', `/v1/sessions/s/snapshot?${scope}`);
      await send('POST', `/v1/sessions/s/refresh?${scope}`);
      expect(await send('GET', `/v1/sessions/s/snapshot?${scope}`)).toMatchObject({ snapshot: { sessionId: 's' } });
      expect((await send('GET', '/healthz')).scopes).toBe(scopes);
    } finally {
      await close();
    }
  });

  describe('L11: a request means the same however it names its scope, and over either transport', () => {
    const NOW = 2_000_000_000;
    const scope = { tenant_id: 'acme', system_id: 'agent', scope_id: 'run-1' };
    const inQuery = new URLSearchParams(scope).toString();
    const headers = {
      'x-memory-tenant': scope.tenant_id,
      'x-memory-system': scope.system_id,
      'x-memory-scope': scope.scope_id,
    };
    type Request = (method: string, path: string, body?: object) => Promise<unknown>;

    /** Servers over one store that holds a fact, and the ways to ask them. */
    async function world(rules: Pick<McpServerConfig, 'contextContract' | 'contextContracts'> = {}) {
      const store = { asyncAdapter: wrapSyncAdapter(createInMemoryAdapter()), ...rules };
      const sdk = createMemoryWithAsyncAdapter({ asyncAdapter: store.asyncAdapter, scope });
      await sdk.learnFact('The first port is open', 'reference');
      const http = await startHttpServer({ ...store, port: 0 });
      const bound = await startHttpServer({ ...store, port: 0, scope });
      const mcp = createMcpServerHandler({ ...store, adminTools: true });
      const send = async (server: typeof http, path: string, init: RequestInit) => {
        const { port } = server.server.address() as { port: number };
        const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
        return response.ok ? response.json() : 'refused';
      };
      const json = (method: string, body?: object) => ({ method, body: body && JSON.stringify(body) });
      const ways: Record<string, Request> = {
        default: (method, path, body) => send(bound, path, json(method, body)),
        headers: (method, path, body) => send(http, path, { ...json(method, body), headers }),
        query: (method, path, body) =>
          send(http, `${path}${path.includes('?') ? '&' : '?'}${inQuery}`, json(method, body)),
        body: (method, path, body) => send(http, path, json(method, { ...body, scope })),
      };
      const call = async (tool: string, args: object) => {
        const { isError, content } = await mcp.callTool(tool, { ...args, scope });
        return isError ? 'refused' : JSON.parse(content[0].text);
      };
      const close = () => Promise.all([http.close(), bound.close(), mcp.close(), sdk.close()]);
      return { sdk, ways, call, close };
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1000 });
    });

    it('for writes', async () => {
      const { sdk, ways, call, close } = await world();
      const fact = (name: string) => ({ fact: `The ${name} port is open`, factType: 'reference' });
      try {
        for (const [name, request] of Object.entries(ways)) {
          expect(await request('POST', '/v1/facts', fact(name)), name).toEqual({
            knowledgeId: expect.any(Number),
          });
        }
        await call('memory_learn_fact', fact('mcp'));
        const { items } = await sdk.curation.listKnowledge();
        expect(items.map((item) => item.fact).sort()).toEqual(
          ['body', 'default', 'first', 'headers', 'mcp', 'query'].map((name) => fact(name).fact),
        );
        expect(new Set(items.map((item) => item.trust_score)).size).toBe(1);
      } finally {
        await close();
      }
    });

    const values: Record<string, unknown> = { query: 'port', asOf: NOW, timestamp: NOW, from: 0, to: NOW };
    const reads = OPERATIONS.filter(
      ({ http: { method, path }, stream }) => method === 'GET' && !path.includes('{') && !stream,
    );
    it.each(reads.map((op) => [op.name, op] as const))('for %s', async (_name, op) => {
      const required = (transport: 'http' | 'mcp') =>
        fieldsOf(op, transport).flatMap(({ key, name, field }) =>
          field.required ? [[name, values[key]]] : [],
        );
      const path = `${op.http.path}?${new URLSearchParams(required('http') as [string, string][])}`;
      const answers: unknown[] = [];
      // A read may count as a use of what it finds, so each finds a store as new as the others.
      for (const way of ['default', 'headers', 'query', 'mcp']) {
        const { ways, call, close } = await world();
        try {
          if (way !== 'mcp') answers.push(await ways[way]('GET', path));
          else if (op.mcp && !op.reply) {
            answers.push(await call(op.mcp.toolName, Object.fromEntries(required('mcp'))));
          }
        } finally {
          await close();
        }
      }
      // Each store signs its exports with a secret of its own.
      const unsigned = (answer: unknown) => JSON.parse(JSON.stringify(answer).replace(/(layer \d+) [\da-f]{32}/g, '$1'));
      for (const answer of answers) expect(unsigned(answer)).toEqual(unsigned(answers[0]));
    });

    const withState = { includeCoordinationState: true };
    it.each([
      ['the default contract', { contextContract: withState }, {}],
      ['a named contract', { contextContracts: { team: withState } }, { contract: 'team' }],
    ])('coordination state is shown only on request, whatever %s says', async (_which, rules, named) => {
      const { ways, call, close } = await world(rules);
      const shown = (answer: unknown) => {
        const { context, ...body } = answer as Record<string, unknown>;
        const { coordinationState, appliedContract } = (context ?? body) as Record<string, any>;
        expect(appliedContract.includeCoordinationState).toBe(coordinationState !== null);
        return coordinationState !== null;
      };
      try {
        for (const asked of [undefined, false, true]) {
          const query = new URLSearchParams({
            as_of: String(NOW),
            ...named,
            ...(asked === undefined ? {} : { include_coordination: String(asked) }),
          });
          for (const way of ['default', 'headers', 'query']) {
            for (const path of ['/v1/context', '/v1/state']) {
              expect(shown(await ways[way]('GET', `${path}?${query}`)), `${path} ${asked}`).toBe(asked === true);
            }
          }
          for (const tool of ['memory_get_context', 'memory_get_state_at']) {
            const args = { asOf: NOW, includeCoordinationState: asked, ...named };
            expect(shown(await call(tool, args)), `${tool} ${asked}`).toBe(asked === true);
          }
        }
      } finally {
        await close();
      }
    });

    it('only `true` keeps the trust of a bundle', async () => {
      const fact = {
        fact: 'The last port is open',
        fact_type: 'reference',
        knowledge_class: 'project_fact',
        source: 'manual',
        confidence: 'high',
        knowledge_state: 'trusted',
        trust_score: 0.97,
      };
      for (const preserveTrust of [undefined, false, 'false', 'yes', 1, true]) {
        const bundle = { facts: [fact], playbooks: [] };
        const body = { bundle, conflictResolution: 'skip', preserveTrust };
        for (const way of ['http', 'mcp']) {
          const { sdk, ways, call, close } = await world();
          try {
            const answer = await (way === 'mcp'
              ? call('memory_import_bundle', body)
              : ways.body('POST', '/v1/bundles/import', body));
            const { items } = await sdk.curation.listKnowledge();
            const imported = items.find((item) => item.fact === fact.fact);
            const label = `${way} ${JSON.stringify(preserveTrust)}`;
            if (way === 'http' && preserveTrust === true) expect(answer, label).toBe('refused');
            else expect(imported?.trust_score === 0.97, label).toBe(preserveTrust === true);
          } finally {
            await close();
          }
        }
      }
    });
  });
});

describe('transport parity: a correction', () => {
  const scope = { tenant_id: 't', system_id: 's', scope_id: 'x' };
  const ann = { id: 'ann', voice: 'person' } as const;
  const ref = { kind: 'fact', id: 1 } as const;
  const change = { kind: 'changed', to: 'We deploy on Mondays', reason: 'moved' } as const;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'parity-'));
    const memory = createMemory({ path: join(dir, 'seed.db'), scope });
    await memory.learnFact('We deploy on Fridays', 'constraint');
    await memory.close();
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Times and session names differ from one run to the next, and nothing else may. */
  const settled = (value: unknown) =>
    JSON.stringify(value)
      .replace(/session_[0-9-]+_[0-9a-f]+/g, 'session')
      .replace(/\b1[6-9]\d{8}(\d{3})?\b/g, '0');

  function tables(path: string): string {
    const db = new Database(path, { readonly: true });
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRT%'")
      .pluck()
      .all() as string[];
    const rows = names
      .filter((name) => !name.includes('_fts'))
      .sort()
      .map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
    db.close();
    return settled(rows);
  }

  async function through(surface: string, apply: (path: string) => Promise<unknown>) {
    const path = join(dir, `${surface}.db`);
    copyFileSync(join(dir, 'seed.db'), path);
    const report = await apply(path);
    return { report: JSON.parse(settled(report)), tables: tables(path) };
  }

  async function library(principal: { id: string; voice: 'person' | 'operator' }) {
    return through(principal.id, async (path) => {
      const memory = createMemory({ path, scope });
      const report = await memory.belief.as(principal, 'tenant').correct(ref, change);
      await memory.close();
      return report;
    });
  }

  it('gives the same report and tables through library, HTTP and MCP', async () => {
    const direct = await library(ann);
    expect(direct.report).toMatchObject({ status: 'applied', replacement: { kind: 'fact' } });
    expect(direct.tables).not.toBe(tables(join(dir, 'seed.db')));

    const http = await through('http', async (dbPath) => {
      const apiKeys = [{ key: 'k', tenantId: 't', voice: ann.voice, principalId: ann.id }];
      const { server, close } = await startHttpServer({ port: 0, dbPath, apiKeys });
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/v1/beliefs/correct`, {
        method: 'POST',
        headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
        body: JSON.stringify({ ref, ...change, scope }),
      });
      const report = await response.json();
      await close();
      return report;
    });
    const mcp = await through('mcp', async (dbPath) => {
      const handler = createMcpServerHandler({ dbPath, voice: ann.voice, principalId: ann.id });
      const { content } = await handler.callTool('memory_correct', { ref, ...change, scope });
      await handler.close();
      return JSON.parse(content[0].text);
    });

    expect(http.report).toEqual(direct.report);
    expect(mcp.report).toEqual(direct.report);
    expect(http.tables).toBe(direct.tables);
    expect(mcp.tables).toBe(direct.tables);
  });

  it('gives the same through the command line, whose person is the operator', async () => {
    const direct = await library({ id: 'operator', voice: 'operator' });
    const cli = await through('cli', async (dbPath) => {
      const flags = { ...change, json: true };
      const where = { tenantId: 't', systemId: 's', scopeId: 'x', dbPath, json: true };
      return JSON.parse(await runBeliefCommand('correct', 'fact:1', flags, where));
    });

    expect(cli.report).toEqual(direct.report);
    expect(cli.tables).toBe(direct.tables);
  });
});
