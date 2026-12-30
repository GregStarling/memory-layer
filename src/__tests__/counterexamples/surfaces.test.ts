/**
 * What a caller of the servers may do to what is believed. Titles that start with a
 * counterexample id keep it closed.
 */
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';

import { startHttpServer } from '../../server/http-server.js';
import { createMcpServerHandler } from '../../server/mcp-server.js';
import { assertMatchesOpenApi } from '../helpers/openapi-validator.js';

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

const ref = { kind: 'fact', id: 1 };
const wrong = { ref, kind: 'wrong', to: 'We deploy on Mondays', reason: 'r' };

const apiKeys = [
  { key: 'agent', tenantId: 'A', voice: 'model' as const, principalId: 'bot' },
  { key: 'ann', tenantId: 'A', voice: 'person' as const, principalId: 'ann' },
  { key: 'narrow', tenantId: 'A', maxCrossScopeLevel: 'scope' as const },
  { key: 'team', tenantId: 'A', maxCrossScopeLevel: 'workspace' as const },
  { key: 'fleet', tenantId: 'A', maxCrossScopeLevel: 'system' as const },
  { key: 'other', tenantId: 'B' },
];

async function serve() {
  const { server, close } = await startHttpServer({
    port: 0,
    dbPath: ':memory:',
    apiKeys,
    adminApiKey: 'root',
  });
  closing.push(close);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** Every answer of a belief route has to be what the specification says. */
  return async function call(
    key: string,
    path: string,
    body?: object,
    tenant = 'A',
    scope: Record<string, string> = {},
  ) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-memory-tenant': tenant,
      'x-memory-system': 's',
      'x-memory-scope': 'x',
      ...scope,
      ...(key === 'root' ? { 'x-admin-key': 'root' } : {}),
      authorization: `Bearer ${key === 'root' ? 'ann' : key}`,
    };
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body && JSON.stringify(body),
    });
    const json = await response.json();
    if (path.startsWith('/v1/beliefs/')) {
      const spec = path
        .split('?')[0]
        .replace(/fact\/\d+/, '{kind}/{id}')
        .replace(/rulings\/\d+/, 'rulings/{id}');
      assertMatchesOpenApi(spec, body ? 'post' : 'get', String(response.status), json);
    }
    return { status: response.status, json };
  };
}

async function seeded() {
  const call = await serve();
  await call('ann', '/v1/facts', { fact: 'We deploy on Fridays', factType: 'constraint' });
  const standing = async () => (await call('ann', '/v1/beliefs/fact/1/why')).json.standing;
  return { call, standing };
}

describe('TRUST-3 the principal is the evidence', () => {
  it('TRUST-3 what a model principal teaches over the wire is not trusted for it', async () => {
    const call = await serve();
    await call('agent', '/v1/facts', { fact: 'We deploy on Sundays', factType: 'constraint' });
    const why = await call('agent', '/v1/beliefs/fact/1/why');
    expect(why.json.standing).toBe('candidate');
  });

  it('TRUST-3 a model principal only proposes, and a person decides', async () => {
    const { call, standing } = await seeded();
    const proposed = await call('agent', '/v1/beliefs/correct', wrong);
    expect(proposed.json.status).toBe('proposed');
    expect(await standing()).toBe('trusted');

    const rulingId = proposed.json.rulingId;
    for (const path of [
      '/v1/beliefs/forget',
      `/v1/beliefs/rulings/${rulingId}/confirm`,
      `/v1/beliefs/rulings/${rulingId}/restore`,
    ]) {
      expect((await call('agent', path, { ref, reason: 'r' })).status).toBe(403);
    }
    expect((await call('ann', '/v1/beliefs/proposals')).json.items).toHaveLength(1);
    const confirmed = await call('ann', `/v1/beliefs/rulings/${rulingId}/confirm`, { reason: 'y' });
    expect(confirmed.json.status).toBe('applied');
    expect(await standing()).toBe('rejected');
    const made = confirmed.json.rulingId;
    const restored = await call('ann', `/v1/beliefs/rulings/${made}/restore`, { reason: 'n' });
    expect(restored.status).toBe(200);
    expect(await standing()).toBe('trusted');
  });

  it('TRUST-3 a model may not overrule even what only a model said', async () => {
    const { call } = await seeded();
    // What the model proposes instead has nothing but the model behind it.
    await call('agent', '/v1/beliefs/correct', wrong);
    const row = { kind: 'fact', id: 2 };
    const standing = async () => (await call('ann', '/v1/beliefs/fact/2/why')).json.standing;
    expect(await standing()).toBe('candidate');
    const against = { ref: row, kind: 'wrong', reason: 'r' };
    const branch = await call('agent', '/v1/beliefs/branch', { changes: [against] });
    expect(branch.json.reports[0].status).toBe('proposed');
    expect(branch.json.diff).toEqual([]);
    expect((await call('agent', '/v1/beliefs/correct', against)).json.status).toBe('proposed');
    expect(await standing()).toBe('candidate');
  });

  it('TRUST-3 a body cannot claim to be a person', async () => {
    const { call } = await seeded();
    for (const claim of [{ voice: 'person' }, { principal: 'ann' }, { by: 'ann' }]) {
      const refused = await call('agent', '/v1/beliefs/correct', { ...wrong, ...claim });
      expect(refused.status).toBe(400);
      const inBranch = { changes: [{ ...wrong, ...claim }] };
      expect((await call('agent', '/v1/beliefs/branch', inBranch)).status).toBe(400);
    }
  });

  it('TRUST-3 memory_correct from an MCP client of voice model changes nothing', async () => {
    const handler = createMcpServerHandler({ voice: 'model' });
    closing.push(handler.close);
    expect(handler.tools.map((tool) => tool.name)).toContain('memory_correct');
    const run = async (name: string, args: Record<string, unknown>) => {
      const { content, isError } = await handler.callTool(name, args);
      return isError ? { error: content[0].text } : JSON.parse(content[0].text);
    };
    await run('memory_learn_fact', { fact: 'We deploy on Sundays', factType: 'constraint' });
    const before = await run('memory_why', ref);
    const report = await run('memory_correct', wrong);
    expect(report).toMatchObject({ status: 'proposed', note: expect.stringContaining('confirms') });
    expect((await run('memory_why', ref)).standing).toBe(before.standing);
    for (const name of ['memory_forget', 'memory_confirm', 'memory_restore']) {
      const args = { ref, rulingId: report.rulingId, reason: 'r' };
      expect((await run(name, args)).error).toContain('admin tools');
    }
    expect((await run('memory_correct', { ...wrong, voice: 'person' })).error).toContain('voice');
    expect((await run('memory_verify', {})).error).toContain('admin tools');
  });

  it('TRUST-3 a model with the admin tools is told who confirms', async () => {
    const handler = createMcpServerHandler({ voice: 'model', adminTools: true });
    closing.push(handler.close);
    await handler.callTool('memory_learn_fact', { fact: 'We deploy', factType: 'constraint' });
    await handler.callTool('memory_correct', wrong);
    const refused = await handler.callTool('memory_confirm', { rulingId: 1, reason: 'r' });
    expect(refused.content[0].text).toContain('person or an operator');
  });
});

/** Where the statements of another scope are made and read. */
const there = { 'x-memory-scope': 'y' };

/** A fact of scope y that all of its workspace may see, and the same words in scope x. */
async function twoScopes() {
  const call = await serve();
  const fact = { fact: 'The merger closes in March', factType: 'reference' };
  await call('ann', '/v1/facts', { ...fact, visibility_class: 'workspace' }, 'A', there);
  await call('ann', '/v1/facts', fact);
  return call;
}

const elsewhere = { kind: 'fact', id: 1 };
const moved = { ref: elsewhere, kind: 'wrong', to: 'The merger closes in May', reason: 'r' };

describe('what lies beyond the reach of a key is not found', () => {
  it('neither reads nor writes it for a key that may ask for its scope only', async () => {
    const call = await twoScopes();
    const statusOf = async (key: string, path: string, body?: object) =>
      (await call(key, `/v1/beliefs/${path}`, body)).status;
    const asked: [string, object?][] = [
      ['fact/1/why'],
      ['fact/1/when'],
      ['fact/1/blame'],
      ['dependents?kind=fact&id=1'],
      ['correct', moved],
      ['correct', { ...moved, dryRun: true }],
      ['forget', { ref: elsewhere, reason: 'r' }],
      ['branch', { changes: [moved] }],
      ['replay', { without: [elsewhere] }],
      ['smallest-change', { ref: elsewhere }],
    ];
    for (const [path, body] of asked) {
      expect([path, await statusOf('narrow', path, body)]).toEqual([path, 404]);
    }
    // Nothing was written over there.
    expect((await call('ann', '/v1/beliefs/proposals', undefined, 'A', there)).json.items).toEqual(
      [],
    );
    expect((await call('ann', '/v1/beliefs/fact/3/why', undefined, 'A', there)).status).toBe(404);
    for (const key of ['team', 'fleet', 'ann']) {
      expect([key, await statusOf(key, 'fact/1/why')]).toEqual([key, 200]);
    }
  });

  it('gives a key for a system both its system and its workspace', async () => {
    const call = await serve();
    const places = [
      { 'x-memory-system': 't' },
      { 'x-memory-system': 's', 'x-memory-workspace': 'w2' },
    ];
    for (const [index, place] of places.entries()) {
      const fact = { fact: `Note ${index}`, factType: 'reference', visibility_class: 'tenant' };
      await call('ann', '/v1/facts', fact, 'A', place);
    }
    for (const [key, statuses] of [
      ['fleet', [200, 200]],
      ['team', [200, 404]],
      ['narrow', [404, 404]],
    ] as const) {
      const seen = [];
      for (const id of [1, 2]) seen.push((await call(key, `/v1/beliefs/fact/${id}/why`)).status);
      expect([key, seen]).toEqual([key, statuses]);
    }
  });

  it('counts it and does not name it', async () => {
    const call = await twoScopes();
    const own = { ref: { kind: 'fact', id: 2 }, kind: 'wrong', reason: 'r', dryRun: true };
    const reportFor = async (key: string) =>
      (await call(key, '/v1/beliefs/correct', own)).json as {
        lookalikes: { ref: object }[];
        unseen: { lookalikes: number };
      };
    const wide = await reportFor('team');
    expect(wide.lookalikes.map(({ ref }) => ref)).toEqual([elsewhere]);
    const narrow = await reportFor('narrow');
    expect(narrow.lookalikes).toEqual([]);
    expect(narrow.unseen.lookalikes).toBe(1);

    const origin = '/v1/beliefs/dependents?origin=ann';
    expect((await call('team', origin)).json.unseen).toBe(0);
    expect((await call('narrow', origin)).json.unseen).toBe(1);
  });

  it('shows no ruling on it, and lets none be decided', async () => {
    const call = await twoScopes();
    const proposed = await call('agent', '/v1/beliefs/correct', moved, 'A', there);
    expect(proposed.json.status).toBe('proposed');
    // From scope x, where the workspace key reads it and the narrow one does not.
    expect((await call('team', '/v1/beliefs/proposals')).json.items).toHaveLength(1);
    expect((await call('narrow', '/v1/beliefs/proposals')).json.items).toEqual([]);
    for (const act of ['confirm', 'restore']) {
      const path = `/v1/beliefs/rulings/${proposed.json.rulingId}/${act}`;
      expect([act, (await call('narrow', path, { reason: 'r' })).status]).toEqual([act, 404]);
    }
  });
});

describe('beliefs over HTTP', () => {
  it('answers each read and report as the specification says', async () => {
    const { call, standing } = await seeded();
    const why = '/v1/beliefs/fact/1';
    expect((await call('ann', `${why}/when`)).json.intervals).toHaveLength(1);
    expect((await call('ann', `${why}/blame?at_time=9999999999`)).json.grade).toBe('recorded');
    expect((await call('ann', '/v1/beliefs/dependents?kind=fact&id=1')).status).toBe(200);
    expect((await call('ann', '/v1/beliefs/dependents?origin=ann')).status).toBe(200);
    expect((await call('ann', '/v1/beliefs/dependents?kind=fact')).status).toBe(400);

    const branch = await call('ann', '/v1/beliefs/branch', { changes: [wrong], question: 'when?' });
    expect(branch.json.diff).toContainEqual({ ref, before: 'trusted', after: 'rejected' });
    expect(branch.json.before.relevantKnowledge).toHaveLength(1);
    const replay = await call('ann', '/v1/beliefs/replay', { without: [ref] });
    expect(replay.json.standings).toContainEqual({ ref, before: 'trusted', after: null });
    const least = await call('ann', '/v1/beliefs/smallest-change', { ref });
    expect(least.json).toMatchObject({ sets: [[ref]], claim: 'smallest', grade: 'demonstrated' });
    const tried = await call('ann', '/v1/beliefs/correct', { ...wrong, dryRun: true });
    expect(tried.json.status).toBe('applied');
    expect(await standing()).toBe('trusted');

    expect((await call('root', '/v1/beliefs/verify')).json.wrong).toEqual([]);
    expect((await call('ann', '/v1/beliefs/verify')).status).toBe(403);
    const forgotten = await call('ann', '/v1/beliefs/forget', { ref, reason: 'r' });
    expect(forgotten.json.status).toBe('applied');
  });

  it('finds what changed what a context shows', async () => {
    const { call } = await seeded();
    const asked = { question: 'When do we deploy?', shows: 'on fridays' };
    const found = await call('ann', '/v1/beliefs/bisect', asked);
    expect(found.json).toMatchObject({ turnedBy: 'event', before: false, after: true });
    expect(found.json.cause.text).toBe('We deploy on Fridays');
    await call('ann', '/v1/beliefs/correct', wrong);
    const good = { event: found.json.event };
    const gone = await call('ann', '/v1/beliefs/bisect', { ...asked, good });
    expect(gone.json).toMatchObject({ before: true, after: false });
    expect(gone.json.cause.text).toBe('We deploy on Mondays');
    const never = await call('ann', '/v1/beliefs/bisect', { ...asked, shows: 'Sundays' });
    expect(never.status).toBe(400);
    expect(never.json.error).toContain('at every cut');
  });

  it('proposes what goes further than the key reaches', async () => {
    const { call, standing } = await seeded();
    const wide = await call('narrow', '/v1/beliefs/correct', { ...wrong, reach: 'tenant' });
    expect(wide.json.status).toBe('proposed');
    expect(await standing()).toBe('trusted');
  });

  it('lets a key for a system rule over its workspace and no further', async () => {
    const { call } = await seeded();
    for (const [reach, status] of [
      ['workspace', 'applied'],
      ['tenant', 'proposed'],
    ]) {
      const tried = { ...wrong, reach, dryRun: true };
      const report = await call('fleet', '/v1/beliefs/correct', tried);
      expect([reach, report.json.status]).toEqual([reach, status]);
    }
  });

  it('keeps another tenant out, whatever the body names', async () => {
    const { call } = await seeded();
    const scope = { tenant_id: 'A', system_id: 's', scope_id: 'x' };
    const named = await call('other', '/v1/beliefs/correct', { ...wrong, scope }, 'B');
    expect(named.status).toBe(403);
    expect((await call('other', '/v1/beliefs/correct', wrong, 'B')).status).toBe(404);
    expect((await call('other', '/v1/beliefs/fact/1/why', undefined, 'B')).status).toBe(404);
  });

  it('refuses what is too much or not what it says', async () => {
    const { call, standing } = await seeded();
    const refused = [
      ['/v1/beliefs/branch', { changes: Array(21).fill(wrong) }],
      ['/v1/beliefs/branch', { at: {}, changes: [] }],
      ['/v1/beliefs/branch', {}],
      ['/v1/beliefs/replay', { without: Array(101).fill(ref) }],
      ['/v1/beliefs/bisect', { question: 'when?' }],
      ['/v1/beliefs/smallest-change', { ref, maxTests: 51 }],
      ['/v1/beliefs/correct', { ...wrong, dryRun: 'true' }],
      ['/v1/beliefs/correct', { ...wrong, reach: 'system' }],
      ['/v1/beliefs/correct', { ...wrong, ref: { kind: 'fact', id: -1 } }],
      ['/v1/beliefs/correct', { ...wrong, reason: undefined }],
    ] as const;
    for (const [path, body] of refused) expect((await call('ann', path, body)).status).toBe(400);
    expect((await call('ann', '/v1/beliefs/proposals?limit=101')).status).toBe(400);
    expect(await standing()).toBe('trusted');
  });
});
