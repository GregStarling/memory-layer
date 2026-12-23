/**
 * Spending guard for real-model runs.
 *
 * Every request reserves its worst-case cost on disk before it is sent and
 * settles to the real cost once that is known. A crash, a timeout, a server
 * error or a reply without usable token counts leaves the reservation in place,
 * so the total errs high. A provider without a limit, or a model without a
 * price, cannot be called at all.
 *
 * The total covers one ledger file. Commit that file, and make paid runs from
 * one checkout only: a second copy of the repository cannot see this one's calls.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

/** Set by the maintainer. Do not raise without asking them. */
export const APPROVED_LIMITS_USD = Object.freeze({ anthropic: 100, openai: 100 });

/** Stop short of the approved limit to absorb any pricing error. */
const SAFETY_FACTOR = 0.9;

export class SpendLimitError extends Error {}

const isCost = (usd) => Number.isFinite(usd) && usd >= 0;

export function createSpendGuard({ file, prices, limits = APPROVED_LIMITS_USD }) {
  mkdirSync(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  // Two processes would each see only their own reservations.
  closeSync(openSync(lock, 'wx'));
  let held = true;
  // Only ever remove our own lock, never one that another process took since.
  const release = () => {
    if (held) unlinkSync(lock);
    held = false;
  };
  process.once('exit', release);

  const entries = new Map();
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (!isCost(entry.usd)) {
        release();
        throw new SpendLimitError(`${file} has an entry without a cost: ${line}`);
      }
      entries.set(entry.id, entry);
    }
  }
  let sequence = entries.size;

  const spent = (provider) => {
    let total = 0;
    for (const entry of entries.values()) if (entry.provider === provider) total += entry.usd;
    return total;
  };
  const write = (entry) => {
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
    entries.set(entry.id, entry);
  };
  const cost = (model, usage) => {
    const price = prices[model];
    if (!price) throw new SpendLimitError(`No price recorded for ${model}; refusing to call it.`);
    return (
      ((usage.input ?? 0) * price.input +
        (usage.cacheRead ?? 0) * (price.cacheRead ?? price.input) +
        (usage.cacheWrite ?? 0) * (price.cacheWrite ?? price.input) +
        (usage.output ?? 0) * price.output) /
      1_000_000
    );
  };

  return {
    /** Throws before any money moves if the worst case would pass the limit. */
    reserve({ model, maxInput, maxOutput, run }) {
      if (!held) throw new SpendLimitError('This guard was released.');
      const provider = prices[model]?.provider;
      const limit = limits[provider];
      const price = prices[model];
      if (!price || !(limit > 0)) throw new SpendLimitError(`No approved budget for ${model}.`);
      if (maxInput > (price.maxPrompt ?? Infinity)) {
        throw new SpendLimitError(`The price of ${model} is only known for prompts up to ${price.maxPrompt} tokens.`);
      }
      const dearest = Math.max(price.input, price.cacheWrite ?? 0);
      const usd = (maxInput * dearest + maxOutput * price.output) / 1_000_000;
      // Written so that a cost which is not a number is refused too.
      if (!(spent(provider) + usd <= limit * SAFETY_FACTOR)) {
        throw new SpendLimitError(
          `${provider}: $${spent(provider).toFixed(2)} used; this call could pass the $${limit} limit.`,
        );
      }
      sequence += 1;
      const entry = { id: `${Date.now()}-${sequence}`, provider, model, run, state: 'reserved', usd };
      write(entry);
      return entry;
    },
    /** Unusable token counts keep the reserved worst case. */
    settle(entry, usage) {
      const known = Number.isFinite(usage.output) && Number.isFinite(usage.input);
      const usd = known ? cost(entry.model, usage) : NaN;
      if (!isCost(usd)) return entry.usd;
      const settled = { ...entry, state: 'settled', usage, usd };
      write(settled);
      return settled.usd;
    },
    spent,
    summary() {
      return Object.fromEntries(
        Object.keys(limits).map((provider) => [
          provider,
          { spentUsd: Number(spent(provider).toFixed(4)), limitUsd: limits[provider] },
        ]),
      );
    },
    release,
  };
}
