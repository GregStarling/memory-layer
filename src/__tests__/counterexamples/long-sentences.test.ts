import { afterEach, describe, expect, it } from 'vitest';

import { readChange, splitStatements } from '../../core/claims/statements.js';
import { startHttpServer, type HttpServerConfig } from '../../server/http-server.js';
import { check } from '../property/kit.js';

const KEYS = [{ key: 'person', tenantId: 'T' }];
const LEE = 'The owner of Beacon is Lee.';

type Json = any;
type Send = (method: string, path: string, body?: object) => Promise<Json>;

const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/** A server, and who speaks to it from which scope. */
async function serve(config: HttpServerConfig = {}) {
  const { server, close } = await startHttpServer({ port: 0, apiKeys: KEYS, ...config });
  closing.push(close);
  const { port } = server.address() as { port: number };
  const as =
    (key: string, scope = 's1', system = 'sys'): Send =>
    async (method, path, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          'x-memory-tenant': 'T',
          'x-memory-system': system,
          'x-memory-scope': scope,
        },
        body: body && JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return { status: response.status, ...((await response.json()) as object) };
    };
  return { as, port };
}

const teach = (send: Send, fact: string): Promise<Json> =>
  send('POST', '/v1/facts', { fact, factType: 'reference' });
describe('long words and spaces in a sentence', () => {
  it('preserves the source span and reads the same change for every space width', () =>
    check({
      name: 'word spacing in a change',
      runs: 64,
      generate: (rng) => ({
        space: rng.chance(0.5) ? ' ' : '\t',
        width: 1 + rng.int(2048),
        verb: rng.chance(0.5) ? 'moved' : 'switched',
      }),
      test: async ({ space, width, verb }) => {
        const normal = `We ${verb} from Berlin to Oslo.`;
        const sentence = normal.replace(`${verb} `, verb + space.repeat(width));
        const content = 'One. ' + sentence;
        const { start, end, text } = splitStatements(content).at(-1)!;
        expect(content.slice(start, end)).toBe(sentence);
        expect(text).toBe(sentence);
        expect(readChange(text)).toEqual({ subject: 'We', old: 'Berlin', value: 'Oslo', about: null });
        expect(readChange(text.replace('from Berlin to ', ''))).toBeNull();
      },
    }));

  async function processorTime(work: () => Promise<Json>): Promise<number> {
    const before = process.cpuUsage();
    expect((await work()).status).toBeLessThan(300);
    const { user, system } = process.cpuUsage(before);
    return (user + system) / 1000;
  }

  it('is short for a long plain sentence', async () => {
    const send = (await serve()).as('person');
    await teach(send, LEE);
    expect(await processorTime(() => teach(send, 'We moved '.repeat(170)))).toBeLessThan(1000);
  });

  // Eight times as long for twice the spaces: CHANGED in statements.ts has `\s*(.*?)\s*` behind `(.+?) `.
  it('is short for 1,500 spaces inside a sentence', async () => {
    const send = (await serve()).as('person');
    await teach(send, LEE);
    const text = `We moved${' '.repeat(1500)}Berlin`;
    expect(await processorTime(() => teach(send, text))).toBeLessThan(1000);
  }, 60_000);

  // Four times as long for twice the length: `\S*\.{3}$` runs from every letter of a word without a space.
  it('is short for a question beside a fact that is one word of 20,000 signs', async () => {
    const send = (await serve()).as('person');
    await teach(send, '"'.repeat(20_000));
    const time = await processorTime(() => send('GET', '/v1/context?query=lamp'));
    expect(time).toBeLessThan(500);
  }, 60_000);

});
