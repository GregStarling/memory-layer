import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error plain JavaScript evaluation helper
import { APPROVED_LIMITS_USD, SpendLimitError, createSpendGuard } from '../../evals/experience/spend.mjs';

// @ts-expect-error plain JavaScript evaluation helper
import { PRICES, ask } from '../../evals/experience/models.mjs';

const prices = {
  small: { provider: 'anthropic', input: 1, output: 10 },
  other: { provider: 'openai', input: 1, output: 10 },
  short: { provider: 'anthropic', input: 1, output: 10, maxPrompt: 1000 },
  stray: { provider: 'elsewhere', input: 1, output: 10 },
};

describe('spending guard', () => {
  let directory: string;
  let file: string;
  const open = (limits = { anthropic: 10, openai: 10 }) => createSpendGuard({ file, prices, limits });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'spend-'));
    file = join(directory, 'spend.jsonl');
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('is set to what the maintainer approved', () => {
    expect(APPROVED_LIMITS_USD).toEqual({ anthropic: 100, openai: 100 });
  });

  it('refuses the call that could pass the limit, before it is made', () => {
    const guard = open();
    guard.reserve({ model: 'small', maxInput: 8_000_000, maxOutput: 0 });
    expect(() => guard.reserve({ model: 'small', maxInput: 2_000_000, maxOutput: 0 })).toThrow(SpendLimitError);
    expect(guard.spent('anthropic')).toBe(8);
    // The other provider has its own budget.
    guard.reserve({ model: 'other', maxInput: 2_000_000, maxOutput: 0 });
    guard.release();
  });

  it('settles to the real cost and remembers it across runs', () => {
    const first = open();
    const entry = first.reserve({ model: 'small', maxInput: 1_000_000, maxOutput: 100_000 });
    expect(first.spent('anthropic')).toBe(2);
    expect(first.settle(entry, { input: 500_000, output: 10_000 })).toBeCloseTo(0.6);
    // Never settled, as after a crash: the worst case stays counted.
    first.reserve({ model: 'small', maxInput: 1_000_000, maxOutput: 0 });
    first.release();
    const second = open();
    expect(second.spent('anthropic')).toBeCloseTo(1.6);
    second.release();
  });

  it('refuses a prompt longer than the recorded price covers', () => {
    const guard = open();
    guard.reserve({ model: 'short', maxInput: 1000, maxOutput: 0 });
    expect(() => guard.reserve({ model: 'short', maxInput: 1001, maxOutput: 0 })).toThrow(SpendLimitError);
    guard.release();
  });

  it('refuses unknown models, providers without a budget, and a second process', () => {
    const guard = open();
    expect(() => guard.reserve({ model: 'mystery', maxInput: 1, maxOutput: 1 })).toThrow(SpendLimitError);
    expect(() => guard.reserve({ model: 'stray', maxInput: 1, maxOutput: 1 })).toThrow(SpendLimitError);
    expect(() => open()).toThrow(/EEXIST/);
    guard.release();
  });

  it('never removes a lock that another process has taken since', () => {
    const first = open();
    first.release();
    const second = open();
    first.release();
    expect(existsSync(`${file}.lock`)).toBe(true);
    expect(() => first.reserve({ model: 'small', maxInput: 1, maxOutput: 1 })).toThrow(/released/);
    second.release();
  });

  it('keeps the worst case when a reply does not say what it used', () => {
    const guard = open();
    const entry = guard.reserve({ model: 'small', maxInput: 2_000_000, maxOutput: 0 });
    for (const usage of [{}, { input: 5 }, { output: 5 }, { input: 5, output: Number.NaN }, { output: 5, cacheWrite: 0 }, { input: null, output: 5 }]) expect(guard.settle(entry, usage)).toBe(2);
    expect(guard.spent('anthropic')).toBe(2);
    guard.release();
    writeFileSync(file, '{"id":"1","provider":"anthropic","usd":null}\n');
    expect(() => open()).toThrow(/without a cost/);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});

describe('paid calls', () => {
  let directory: string;
  let guard: ReturnType<typeof createSpendGuard>;
  const model = 'claude-haiku-5-5';
  const question = { model, system: 's', user: 'u', maxOutput: 1000, run: 'test' };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'retry-after': '0.001' } });
  const answered = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'wait' }], usage: { input_tokens: 10, output_tokens: 10 } };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'spend-'));
    guard = createSpendGuard({ file: join(directory, 'spend.jsonl'), prices: PRICES });
    vi.stubEnv('ANTHROPIC_API_KEY', 'not-a-key');
  });
  afterEach(() => {
    guard.release();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it('counts every attempt that may have been billed', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply(504, {})).mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValueOnce(reply(200, answered));
    vi.stubGlobal('fetch', fetch);
    // The lost connection names no waiting time, so do not wait for real.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((done: () => void) => (queueMicrotask(done), 0)) as never);
    const { text, usd } = await ask({ guard, ...question });
    vi.restoreAllMocks();
    expect(text).toBe('wait');
    expect(fetch).toHaveBeenCalledTimes(3);
    const worstCase = (202 * 0.125 + 1000 * 0.5) / 1e6; // two bytes of text and 200 for the format
    expect(guard.spent('anthropic')).toBeGreaterThanOrEqual(2 * worstCase - 1e-9);
    expect(guard.spent('anthropic')).toBeLessThan(2 * worstCase + usd + 1e-6);
  });

  it('charges nothing for a refusal and does not repeat it', async () => {
    for (const [status, message] of [[401, 'invalid x-api-key'], [429, 'credit_balance_exhausted']] as const) {
      const fetch = vi.fn().mockImplementation(async () => reply(status, { error: message }));
      vi.stubGlobal('fetch', fetch);
      await expect(ask({ guard, ...question })).rejects.toThrow(message);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(guard.spent('anthropic')).toBe(0);
  });

  it('reserves enough for text that takes many tokens, and nothing without a key', async () => {
    const fetch = vi.fn().mockImplementation(async () => reply(200, { ...answered, usage: { output_tokens: 1 } }));
    vi.stubGlobal('fetch', fetch);
    await ask({ guard, ...question, user: '\u{1F9EA}'.repeat(1000) });
    // The reply did not say what it read, so the worst case stays: four bytes for each character.
    expect(guard.spent('anthropic')).toBeCloseTo((4201 * 0.125 + 1000 * 0.5) / 1e6, 9);
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    await expect(ask({ guard, ...question })).rejects.toThrow(/No API key/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(guard.spent('anthropic')).toBeCloseTo((4201 * 0.125 + 1000 * 0.5) / 1e6, 9);
  });

  it('keeps the worst case for OpenAI too when the input is unknown', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'not-a-key');
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => reply(200, { status: 'completed', output: [], usage: { input_tokens: null, output_tokens: 1 } })));
    await ask({ guard, ...question, model: 'gpt-6-luna' });
    expect(guard.spent('openai')).toBeCloseTo((202 * 0.125 + 1000 * 0.5) / 1e6, 9);
  });
});
