import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';

import * as library from '../../index.js';
import * as claudeAgent from '../../integrations/claude-agent.js';
import * as claudeTools from '../../integrations/claude-tools.js';
import * as langchain from '../../integrations/langchain.js';
import * as mcpAdapter from '../../integrations/mcp.js';
import * as middleware from '../../integrations/middleware.js';
import * as openaiTools from '../../integrations/openai-tools.js';
import * as vercelAi from '../../integrations/vercel-ai.js';
import * as httpServer from '../../server/http-server.js';
import * as mcpServer from '../../server/mcp-server.js';

const { recordSurfaces, encodeRecording, decodeRecording, differences, send } = await import(
  new URL('../../../scripts/record-surfaces.mjs', import.meta.url).href
);

interface Case {
  id: string;
  request: unknown;
  response: { body?: string };
}

const build = { ...library, ...httpServer, ...mcpServer, ...claudeAgent, ...claudeTools, ...langchain, ...mcpAdapter, ...middleware, ...openaiTools, ...vercelAi };
const recorded: Case[] = decodeRecording(readFileSync(new URL('surfaces-5.1.0.jsonl.gz', import.meta.url)));

describe('recorded surfaces', () => {
  it('records one build to the same bytes twice, sending what was sent to 5.1.0', async () => {
    const first = encodeRecording(await recordSurfaces(build));
    const second = encodeRecording(await recordSurfaces(build));

    expect(first.equals(second)).toBe(true);
    const sent = (cases: Case[]) => cases.map(({ id, request }) => ({ id, request }));
    expect(sent(decodeRecording(first))).toEqual(sent(recorded));
  }, 240_000);

  it('records a response that never ends instead of waiting for it', async () => {
    const server = createServer((req, res) => {
      if (req.url !== '/silent') res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const world = { onCrash() {} };
    try {
      expect(await send(port, world, ['GET', '/headers-only'], 200)).toEqual({ status: 200, unfinished: true });
      expect(await send(port, world, ['GET', '/silent'], 200)).toEqual({ status: null, unfinished: true });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 5_000);

  it('holds at least 600 HTTP and MCP requests', () => {
    expect(recorded.filter(({ id }) => /^(http|server|mcp)\//.test(id)).length).toBeGreaterThanOrEqual(600);
  });

  it('reports exactly the response whose body changed', () => {
    const altered = structuredClone(recorded);
    const target = altered.find(({ id }) => id === 'http/learnFact/1')!;
    target.response.body += ' ';

    expect(differences(recorded, recorded)).toEqual([]);
    expect(differences(recorded, altered).map(({ id }: Case) => id)).toEqual(['http/learnFact/1']);
    expect(differences(recorded, recorded.slice(1)).map(({ id }: Case) => id)).toEqual([recorded[0]!.id]);
  });
});
