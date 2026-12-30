#!/usr/bin/env node
/**
 * Records what a build answers to the requests in src/__tests__/recorded/corpus.mjs:
 * HTTP, MCP and the tools under src/integrations.
 *
 *   node scripts/record-surfaces.mjs --dist <built library> --out <file>
 *   node scripts/record-surfaces.mjs --dist <built library> --compare src/__tests__/recorded/surfaces-5.1.0.jsonl.gz
 *
 * Time, randomness and the environment are fixed, so one build records the same bytes every time.
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

import { EARLIER_TURNS, GENERATED, HTTP, MCP, SEED, SERVERS, TOOL_CALLS } from '../src/__tests__/recorded/corpus.mjs';

const START = 2_000_000_000_000;
const RealDate = globalThis.Date;
const OTHER_TENANT = { tenant_id: 'acme', system_id: 'default', scope_id: 'default' };
const OTHER_TENANT_HEADERS = { 'x-memory-tenant': 'acme', 'x-memory-system': 'default', 'x-memory-scope': 'default' };
const MISTYPED = { string: ['', 42], number: ['x', -1], boolean: ['x'], array: ['x', [42]], object: ['x', {}] };
const KEPT_HEADERS = ['content-type', 'access-control-allow-origin', 'access-control-allow-methods', 'retry-after', 'vary'];

async function loadBuild(dist) {
  const modules = [
    'index.js',
    'server/http-server.js',
    'server/mcp-server.js',
    ...['claude-agent', 'claude-tools', 'langchain', 'mcp', 'middleware', 'openai-tools', 'vercel-ai'].map((name) => `integrations/${name}.js`),
  ];
  return Object.assign({}, ...(await Promise.all(modules.map((path) => import(pathToFileURL(resolve(dist, path)).href)))));
}

/** `value` with one field, or one field of a nested object, dropped or given a value of the wrong kind. */
function* broken(value) {
  for (const [key, field] of Object.entries(value)) {
    const { [key]: _dropped, ...rest } = value;
    yield rest;
    const kind = Array.isArray(field) ? 'array' : typeof field;
    for (const wrong of MISTYPED[kind]) yield { ...value, [key]: wrong };
    if (kind === 'object') for (const inner of broken(field)) yield { ...value, [key]: inner };
  }
}

function* httpVariants([method, path, options = {}]) {
  const { query, body } = options;
  yield [method, path, options];
  for (const key of Object.keys(query ?? {})) {
    const { [key]: _dropped, ...rest } = query;
    yield [method, path, { ...options, query: rest }];
    for (const wrong of ['', 'x', '-1']) yield [method, path, { ...options, query: { ...query, [key]: wrong } }];
  }
  if (body) {
    for (const wrong of [...broken(body), '[]', 'not json']) yield [method, path, { ...options, body: wrong }];
  }
  if (/\/\d+/.test(path)) yield [method, path.replace(/\/\d+/, '/999999'), options];
  yield [method, path, { ...options, headers: OTHER_TENANT_HEADERS }];
}

/**
 * The response, or `status: null` when the handler rejected first: a real server dies there.
 * One that has not ended after `limit` ms is recorded as unfinished, so a silent build shows as a difference.
 */
export function send(port, world, [method, path, { query = {}, body, headers = {} } = {}], limit = 30_000) {
  const search = Object.entries(query).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
  const payload = body === undefined || typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((done, fail) => {
    let status = null;
    const settle = (response) => {
      clearTimeout(deadline);
      done(response);
      req.destroy();
    };
    const deadline = setTimeout(() => settle({ status, unfinished: true }), limit);
    const req = httpRequest({ host: '127.0.0.1', port, method, path: search ? `${path}?${search}` : path, headers, agent: false }, (res) => {
      const stream = res.headers['content-type'] === 'text/event-stream';
      let text = '';
      let idle;
      status = res.statusCode;
      const finish = () => {
        clearTimeout(idle);
        const kept = Object.fromEntries(KEPT_HEADERS.flatMap((name) => (res.headers[name] ? [[name, res.headers[name]]] : [])));
        settle({ status, headers: kept, body: normalize(text) });
      };
      res.on('data', (chunk) => {
        text += chunk;
        if (!stream) return;
        clearTimeout(idle);
        idle = setTimeout(finish, 300);
      });
      res.on('end', finish);
    });
    req.on('error', (error) => {
      clearTimeout(deadline);
      fail(error);
    });
    req.end(payload);
    world.onCrash((crash) => settle({ status: null, crash }));
  });
}

/** Replace what comes from the system's random source, which the seed does not reach: ids, and the proofs of an export. */
function normalize(text) {
  return text
    .replace(/session_\d{4}-\d{2}-\d{2}_[0-9a-f]{8}/g, 'session_<random>')
    .replace(/("requestId":\s*")[0-9a-f-]+/g, '$1<random>')
    .replace(/(<!-- memory-layer \d+ )[0-9a-f]{32}/g, '$1<random>');
}

function seeded(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function inFixedWorld(run) {
  const { random } = Math;
  const { warn, error } = console;
  const env = process.env;
  let now = START;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }

    static now() {
      return now;
    }
  };
  process.env = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(MEMORY|OPENAI|ANTHROPIC|VOYAGE)_/.test(name)));
  console.warn = console.error = () => {};
  let onCrash = () => {};
  const listeners = process.listeners('unhandledRejection');
  const crashed = (reason) => onCrash(reason.code ?? reason.message);
  process.removeAllListeners('unhandledRejection').on('unhandledRejection', crashed);
  try {
    return await run({
      onCrash(callback) {
        onCrash = callback;
      },
      /** Every group starts from the same moment and seed, so a change in one does not move another. */
      restart(offset) {
        now = START + offset;
        Math.random = seeded(1);
      },
      tick() {
        now += 1000;
      },
    });
  } finally {
    globalThis.Date = RealDate;
    Math.random = random;
    process.env = env;
    Object.assign(console, { warn, error });
    process.off('unhandledRejection', crashed);
    for (const listener of listeners) process.on('unhandledRejection', listener);
  }
}

export function recordSurfaces(build) {
  return inFixedWorld(async (world) => {
    const dir = mkdtempSync(join(tmpdir(), 'surfaces-'));
    const seedPath = join(dir, 'seed.db');
    const cases = [];
    const sizes = new Map();
    let databases = 0;
    const freshDatabase = () => {
      const path = join(dir, `${++databases}.db`);
      copyFileSync(seedPath, path);
      return path;
    };
    const add = (group, request, response) => {
      const n = (sizes.get(group) ?? 0) + 1;
      sizes.set(group, n);
      cases.push({ id: `${group}/${n}`, request, response });
    };
    const structuredClient = { generate: async () => JSON.stringify(GENERATED) };
    const serve = async (group, config, requests) => {
      const server = await build.startHttpServer({ structuredClient, ...config, dbPath: config.dbPath ?? freshDatabase(), port: 0 });
      try {
        for (const request of requests) {
          world.tick();
          add(group, request, await send(server.server.address().port, world, request));
        }
      } finally {
        await server.close();
      }
    };

    try {
      world.restart(0);
      const monitor = { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 };
      const earlier = build.createMemory({ path: seedPath, scope: 'default', sessionId: 'earlier', autoCompact: false, policies: { monitor } });
      for (const [role, content] of EARLIER_TURNS) await earlier.processTurn(role, content);
      await earlier.forceCompact();
      await earlier.close();
      const seeding = SEED.map(([method, path, body]) => [method, path, { body }]);
      await serve('seed', { dbPath: seedPath }, seeding);

      for (const [operation, { setup = [], valid }] of Object.entries(HTTP)) {
        world.restart(100_000);
        await serve(`http/${operation}`, {}, [...setup, ...httpVariants(valid)]);
      }
      for (const [name, { config, requests }] of Object.entries(SERVERS)) {
        world.restart(100_000);
        await serve(`server/${name}`, config, requests);
      }

      for (const [tool, args] of Object.entries(MCP)) {
        world.restart(100_000);
        const handler = build.createMcpServerHandler({ dbPath: freshDatabase(), structuredClient });
        for (const variant of [args, ...broken(args), { ...args, scope: OTHER_TENANT }]) {
          world.tick();
          const result = await handler.callTool(tool, variant);
          add(`mcp/${tool}`, { tool, arguments: variant }, { isError: result.isError ?? false, text: normalize(result.content[0].text) });
        }
        await handler.close();
      }
      for (const adminTools of [false, true]) {
        const handler = build.createMcpServerHandler({ adminTools });
        add('mcp-tools', { adminTools }, handler.tools);
        await handler.close();
      }
      const handler = build.createMcpServerHandler({ dbPath: freshDatabase() });
      add('mcp-unknown', { tool: 'memory_unknown' }, await handler.callTool('memory_unknown', {}));
      await handler.close();

      await recordIntegrations(build, world, () => build.createMemory({ path: freshDatabase(), scope: 'default', sessionId: 'recorded', structuredClient }), add);
      return cases;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

async function recordIntegrations(build, world, createManager, add) {
  const open = () => {
    world.restart(100_000);
    const manager = createManager();
    return { manager, runtime: build.createMemoryRuntime(manager) };
  };
  const attempt = async (integration, call, args, run) => {
    world.tick();
    let response;
    try {
      response = { result: await run() };
    } catch (error) {
      response = { error: error.name, message: error.message };
    }
    const text = JSON.stringify(response, (_key, value) => (value instanceof Map ? Object.fromEntries(value) : value));
    add(`integrations/${integration}`, { call, args }, normalize(text));
  };

  const toolSets = {
    'claude-tools': ({ runtime, manager }) => build.createClaudeMemoryTools(runtime, manager),
    'claude-tools-runtime-only': ({ runtime }) => build.createClaudeMemoryTools(runtime),
    'openai-tools': ({ runtime, manager }) => build.createOpenAIMemoryTools(runtime, manager),
    'openai-tools-runtime-only': ({ runtime }) => build.createOpenAIMemoryTools(runtime),
    mcp: ({ runtime }) => build.createMemoryMcpAdapter(runtime),
  };
  for (const [name, create] of Object.entries(toolSets)) {
    const memory = open();
    const set = create(memory);
    add(`integrations/${name}`, { call: 'tools' }, set.tools);
    for (const [tool, args] of TOOL_CALLS) await attempt(name, tool, args, () => (set.invokeTool ?? set.callTool)(tool, args));
    await memory.manager.close();
  }

  const question = 'Which database does billing use?';
  const langchain = open();
  const bridge = build.createLangChainMemoryBridge(langchain.manager);
  for (const [call, ...args] of [
    ['loadMemoryVariables', { input: question }],
    ['saveContext', { input: 'We ship on Thursdays.' }, { output: 'Noted.' }],
    ['addMessages', [{ type: 'human', content: 'I prefer tabs.' }, { type: 'ai', content: 'Fine.' }, { type: 'system', content: 'Be brief.' }]],
    ['loadMemoryVariables', {}],
    ['clear'],
    ['loadMemoryVariables', {}],
  ]) {
    await attempt('langchain', call, args, () => bridge[call](...args));
  }
  await langchain.manager.close();

  for (const options of [{}, { contextPosition: 'prepend', includeProvisionalKnowledge: true, includeDisputedKnowledge: true }, { injectContext: false }, { snapshotMode: true }]) {
    const memory = open();
    const wrapped = build.wrapWithMemory(async (messages) => JSON.stringify(messages), memory.manager, options);
    for (const content of [question, 'Who leads billing?']) {
      await attempt('middleware', 'wrapped', { options, content }, () => wrapped([{ role: 'system', content: 'Help.' }, { role: 'user', content }]));
    }
    await memory.manager.close();
  }

  for (const [name, prepare, wrap] of [
    ['vercel-ai', build.prepareVercelAIInput, build.wrapVercelAIModel],
    ['claude-agent', build.prepareClaudeAgentInput, build.wrapClaudeAgentModel],
  ]) {
    const memory = open();
    await attempt(name, 'prepare', question, () => prepare(memory.runtime, question));
    const model = wrap(memory.runtime, async (prepared) => ({ text: `${prepared.messages.length} messages` }), { includeCoreMemory: true, snapshotMode: false });
    await attempt(name, 'wrap', question, () => model(question));
    await attempt(name, 'prepare', 'after', () => prepare(memory.runtime, 'after'));
    await memory.manager.close();
  }
}

export function encodeRecording(cases) {
  return gzipSync(cases.map((entry) => `${JSON.stringify(entry)}\n`).join(''), { level: 9 });
}

export function decodeRecording(bytes) {
  return gunzipSync(bytes).toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
}

/** The cases that are missing on one side or differ, in the order of the first recording. */
export function differences(before, after) {
  const others = new Map(after.map((entry) => [entry.id, entry]));
  const changed = before.flatMap((entry) => {
    const other = others.get(entry.id);
    others.delete(entry.id);
    return isDeepStrictEqual(entry, other) ? [] : [{ id: entry.id, before: entry, after: other }];
  });
  return [...changed, ...[...others.values()].map((entry) => ({ id: entry.id, before: undefined, after: entry }))];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { dist: { type: 'string', default: 'dist' }, out: { type: 'string' }, compare: { type: 'string' } } });
  const encoded = encodeRecording(await recordSurfaces(await loadBuild(values.dist)));
  const cases = decodeRecording(encoded);
  console.log(`${cases.length} cases, ${cases.filter((entry) => /^(http|server|mcp)\//.test(entry.id)).length} of them HTTP or MCP requests`);
  if (values.out) writeFileSync(values.out, encoded);
  if (values.compare) {
    const found = differences(decodeRecording(readFileSync(values.compare)), cases);
    for (const { id, before, after } of found.slice(0, 20)) {
      console.log(`\n${id} ${JSON.stringify((before ?? after).request).slice(0, 200)}`);
      console.log(`  recorded: ${JSON.stringify(before?.response)?.slice(0, 300)}`);
      console.log(`  now:      ${JSON.stringify(after?.response)?.slice(0, 300)}`);
    }
    console.log(`\n${found.length} cases differ from ${values.compare}`);
    process.exitCode = found.length ? 1 : 0;
  }
}
