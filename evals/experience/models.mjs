/**
 * Real models behind one function, every call paid for through the spending guard.
 *
 * Uses `fetch` so the benchmark needs nothing installed. Prices are US dollars
 * per million tokens, read on 2026-12-23 from
 * https://platform.claude.com/docs/en/about-claude/pricing (Anthropic) and
 * https://developers.openai.com/api/docs/pricing (OpenAI). Output prices are
 * applied to reasoning tokens as well. `maxPrompt` is the longest prompt a price
 * is known to hold for: Claude Haiku 5.5 costs five times more beyond it.
 */
export const PRICES = Object.freeze({
  'claude-haiku-5-5': { provider: 'anthropic', input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5, maxPrompt: 100_000 },
  'claude-opus-5-6': { provider: 'anthropic', input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
  'gpt-6-luna': { provider: 'openai', input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
  'gpt-6.3-astra': { provider: 'openai', input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
});

const ENDPOINT = { anthropic: 'https://api.anthropic.com/v1', openai: 'https://api.openai.com/v1' };
/** Refused before any work was done, so certainly not billed. */
const REFUSED = new Set([400, 401, 403, 404, 413, 422, 429]);
const ATTEMPTS = 5;

function headers(provider) {
  const key = provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY;
  if (!key) throw new Error(`No API key set for ${provider}.`);
  return provider === 'anthropic'
    ? { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { 'content-type': 'application/json', authorization: `Bearer ${key}` };
}

/** Sends exactly one request. Errors say whether it may have cost something and whether to try again. */
async function request(provider, path, body) {
  const init = { method: 'POST', headers: headers(provider), body: JSON.stringify(body) };
  let response;
  try {
    response = await fetch(`${ENDPOINT[provider]}${path}`, {
      ...init,
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    throw Object.assign(new Error(`${provider} ${path}: ${error.message}`, { cause: error }), { retry: true });
  }
  if (response.ok) return response.json();
  const detail = (await response.text()).slice(0, 400);
  throw Object.assign(new Error(`${provider} ${path}: ${response.status} ${detail}`), {
    unbilled: REFUSED.has(response.status),
    // An empty account answers 429 as well, and waiting does not fill it.
    retry: response.status >= 500 || (response.status === 429 && !/credit|quota|balance/i.test(detail)),
    wait: Number(response.headers.get('retry-after')) || undefined,
  });
}

/**
 * Ask one question. `system` is marked for caching because it repeats.
 * Returns the reply text, or null if the model declined or ran out of room.
 */
export async function ask(question) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await askOnce(question);
    } catch (error) {
      if (!error.retry || attempt >= ATTEMPTS) throw error;
      const seconds = Math.min(error.wait ?? 2 ** attempt, 60);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }
}

/** One request, one reservation: a failure that may have been billed stays counted. */
async function askOnce({ guard, model, system, user, maxOutput = 4000, run }) {
  const { provider } = PRICES[model];
  // Fails here, before anything is reserved, when there is no key.
  headers(provider);
  // No tokenizer makes more tokens than there are bytes. The rest is for the message format.
  const reservation = guard.reserve({ model, maxInput: Buffer.byteLength(system + user) + 200, maxOutput, run });
  try {
    if (provider === 'anthropic') {
      const reply = await request(provider, '/messages', {
        model,
        max_tokens: maxOutput,
        output_config: { effort: 'low' },
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: user }],
      });
      const { usage } = reply;
      const usd = guard.settle(reservation, {
        input: usage.input_tokens,
        cacheRead: usage.cache_read_input_tokens ?? 0,
        cacheWrite: usage.cache_creation_input_tokens ?? 0,
        output: usage.output_tokens,
      });
      const text = reply.content.filter(({ type }) => type === 'text').map((block) => block.text).join('');
      return { text: reply.stop_reason === 'end_turn' ? text : null, usage, usd };
    }
    const reply = await request(provider, '/responses', {
      model,
      max_output_tokens: maxOutput,
      reasoning: { effort: 'low' },
      store: false,
      input: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    });
    const { usage } = reply;
    const cached = usage.input_tokens_details?.cached_tokens ?? 0;
    // Counted at the dearer cache-write price, so the total never understates.
    const usd = guard.settle(reservation, {
      input: Number.isFinite(usage.input_tokens) ? 0 : undefined,
      cacheWrite: usage.input_tokens - cached,
      cacheRead: cached,
      output: usage.output_tokens,
    });
    const text = (reply.output ?? [])
      .filter(({ type }) => type === 'message')
      .flatMap(({ content }) => content)
      .filter(({ type }) => type === 'output_text')
      .map((block) => block.text)
      .join('');
    return { text: reply.status === 'completed' ? text : null, usage, usd };
  } catch (error) {
    if (error.unbilled) guard.settle(reservation, { input: 0, output: 0 });
    throw error;
  }
}
