import { randomUUID } from 'node:crypto';

import type {
  BeliefRead,
  BeliefReads,
  BeliefReceipt,
  BeliefRuling,
  ContextReceipt,
  Ref,
} from '../../contracts/belief.js';
import type { Callback, CallbackReader, Callbacks } from '../../contracts/callbacks.js';
import {
  ResourceNotFoundError,
  SchemaUpgradeRequiredError,
  ValidationError,
} from '../../contracts/errors.js';
import { matchesScopeLevel, normalizeScope } from '../../contracts/identity.js';
import { compareTemporalIds, type TemporalId } from '../../contracts/temporal.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { runBeliefs } from '../../adapters/shared/beliefs.js';
import { cleanText, storable } from '../../adapters/shared/input.js';
import {
  causeOf,
  isReworded,
  nextDate,
  restingOn,
  seenIn,
} from '../compare-answers.js';
import { keepAnswer } from '../belief/receipts.js';
import { ask } from '../belief/program.js';
import type { ContextQueryOptions } from '../manager-types.js';
import type { MemoryContext } from '../memory-context.js';
import { nowSeconds } from '../validation.js';
import type { CapabilityContext } from './context.js';

/** So many kept answers are looked at in one go: for `pending`, and beside a context. */
const PER_CALL = 100;
const PER_CONTEXT = 3;
/** A session without a turn. What is being talked about just now is no part of a kept answer. */
const NO_SESSION = randomUUID();
/** So many rulings are read at once. */
const PAGE = 1000;

/** What came of a look at a kept answer. */
interface Seen {
  /** What was seen when its question was last asked. */
  seen: string | null;
  /** When to ask again, though nothing is written. */
  due: number | null;
  callback: Callback | null;
}

/** What this process knows of a kept answer, ahead of the store. */
interface Look extends Seen {
  /** What the store held of it then. Another process may have written something else since. */
  stored: string;
  /** The last event of the tenant when it was looked at. After that anything may be new. */
  upTo: TemporalId | null;
  /** Which look of this process it was. Whoever waited longest is next, also after a failure. */
  turn: number;
}

export interface CallbacksModule {
  namespace: Callbacks;
  keep(context: MemoryContext, receipt: ContextReceipt, label: string): Promise<void>;
  /** What to say of kept answers beside a context that is given out. */
  lookAgain(options?: ContextQueryOptions): Promise<Callback[]>;
}

/** Tells those apart who may be shown different things. */
const readerOf = ({ view, viewer, contract }: ContextQueryOptions = {}): string =>
  JSON.stringify([view, viewer?.actor_kind, viewer?.actor_id, viewer?.system_id, contract]);

// Older receipt labels identify stored turns. Only an answer, even a null one, can be replaced.
const keptBy = (reader?: CallbackReader) => {
  const key = readerOf(reader);
  return ({ context }: BeliefReceipt) =>
    'said' in context && readerOf(context.options) === key;
};

const storedOf = ({ seen_digest, due_at }: Pick<BeliefReceipt, 'seen_digest' | 'due_at'>): string =>
  JSON.stringify({ seen_digest, due_at });

export function createCallbacksCapability({
  asyncAdapter: adapter,
  config,
  getContextInternal,
}: Pick<CapabilityContext, 'asyncAdapter' | 'config' | 'getContextInternal'>): CallbacksModule {
  const scope = normalizeScope(config.scope);
  const looks = new Map<number, Look>();
  let turns = 0;

  async function answerFrom(context: MemoryContext, question: string): Promise<string | null> {
    if (config.answerFrom) return config.answerFrom(context, question);
    throw new ValidationError('Callbacks: `answerFrom` is not configured');
  }

  async function read<Op extends BeliefRead['op']>(
    request: Extract<BeliefRead, { op: Op }>,
  ): Promise<BeliefReads[Op]> {
    const reply = adapter.readBeliefs
      ? await adapter.readBeliefs(request, scope)
      : await runBeliefs(adapter, () => ask(request as { op: 'head' }), scope);
    return reply as BeliefReads[Op];
  }

  /** The answers that were kept for this reader. */
  async function keptFor(reader?: CallbackReader): Promise<BeliefReceipt[]> {
    try {
      const rows = await read({ op: 'kept', scope });
      return rows.filter(keptBy(reader));
    } catch (error) {
      if (error instanceof SchemaUpgradeRequiredError) return [];
      throw error;
    }
  }

  function lookOf(row: BeliefReceipt): Look {
    const stored = storedOf(row);
    const look = looks.get(row.receipt_id);
    if (look?.stored === stored) return look;
    const { seen_digest: seen = null, due_at: due } = row;
    return { stored, upTo: null, seen, due, callback: null, turn: look?.turn ?? 0 };
  }

  /** The rulings after an event that hold in this scope or are about one of these facts. */
  async function rulingsSince(
    event: TemporalId,
    facts: KnowledgeMemory[],
  ): Promise<BeliefRuling[]> {
    const isNew = (one: BeliefRuling): boolean => compareTemporalIds(one.event_id, event) > 0;
    const { last_ruling_id: last } = await read({ op: 'head' });
    let found: BeliefRuling[] = [];
    for (let id = last; id > 0 && found.every(isNew); id -= PAGE) {
      const keys = Array.from({ length: Math.min(id, PAGE) }, (_, i) => `ruling:${id - i}`);
      found = [...(await read({ op: 'rulings', keys })), ...found];
    }
    const ids = new Set(facts.map(({ id }) => id));
    return found.filter(
      (one) =>
        isNew(one) &&
        (matchesScopeLevel(scope, one.home_scope, one.reach) ||
          (one.ref_kind === 'fact' && ids.has(one.ref_id!))),
    );
  }

  /** What is found for a kept question now. */
  const findFor = (
    question: string,
    options: ContextQueryOptions | undefined,
    told: Ref[],
    now: number,
  ): Promise<MemoryContext> =>
    getContextInternal(question, undefined, options, { now, told, sessionId: NO_SESSION });

  /**
   * An answer is read from a context, so it can only be another one if the context is, or if a
   * date has passed. Until then the reader is not asked.
   */
  async function lookAt(row: BeliefReceipt, look: Seen): Promise<Seen> {
    const at = nowSeconds();
    const { label, question } = row;
    const { options, restsOn = [], said = null, elsewhere = said, cut } = row.context;
    const context = await findFor(question, options, restsOn, at);
    const seen = seenIn(context);
    if (seen === look.seen && (look.due === null || look.due > at)) return look;
    const now = await answerFrom(context, question);
    const due = nextDate(context, at);
    const same = { seen, due, callback: null };
    if (now === said || now === elsewhere || isReworded(row, now, context)) return same;
    const facts = await Promise.all(
      restsOn.flatMap(({ kind, id }) =>
        kind === 'fact' ? adapter.getKnowledgeMemoryById(id) : [],
      ),
    );
    const rested = facts.flatMap((fact) => fact ?? []);
    const rulings = await rulingsSince(cut, rested);
    const because = causeOf(row, now, context, { rested, rulings, at });
    return { ...same, callback: { label: label!, question, said, now, because } };
  }

  async function changed(rows: BeliefReceipt[], most: number): Promise<Callback[]> {
    if (rows.length === 0) return [];
    const { last_event_id: upTo } = await read({ op: 'head' });
    const mayDiffer = ({ upTo: before, due }: Look): boolean =>
      before !== upTo || (due !== null && due <= nowSeconds());
    const waiting = rows
      .filter((row) => mayDiffer(lookOf(row)))
      .sort((a, b) => lookOf(a).turn - lookOf(b).turn)
      .slice(0, most);
    const failures: Array<{ label: string | null; error: unknown }> = [];
    for (const row of waiting) {
      const { receipt_id: id, label } = row;
      const look = { ...lookOf(row), turn: (turns += 1) };
      looks.set(id, look);
      try {
        looks.set(id, { ...look, ...(await lookAt(row, look)), upTo });
      } catch (error) {
        // One that cannot be asked stays due and holds up no other.
        failures.push({ label, error });
        config.logger?.warn('memory.callbacks.failed', { label, error: String(error) });
      }
    }
    const callbacks = rows.flatMap((row) => lookOf(row).callback ?? []);
    if (failures.length > 0 && failures.length === waiting.length && callbacks.length === 0) {
      const [{ error: cause }] = failures;
      const labels = failures.map(({ label }) => `"${label}"`).join(', ');
      throw new Error(`Callbacks: cannot ask again for ${labels}. ${cause}`, { cause });
    }
    return callbacks;
  }

  /** Writes down what was seen. What is different stays due until it is closed or kept again. */
  async function store(rows: BeliefReceipt[]): Promise<void> {
    const groups = new Map<string, number[]>();
    for (const row of rows) {
      const look = lookOf(row);
      const { seen, due, callback } = look;
      const stored = storedOf({ seen_digest: seen, due_at: callback ? 0 : due });
      if (stored === look.stored) continue;
      groups.set(stored, [...(groups.get(stored) ?? []), row.receipt_id]);
      looks.set(row.receipt_id, { ...look, stored });
    }
    if (groups.size === 0) return;
    const program = function* () {
      for (const [now, ids] of groups) yield* ask({ op: 'look', ids, now: JSON.parse(now) });
    };
    await runBeliefs(adapter, program, scope);
  }

  return {
    namespace: {
      async pending(reader) {
        const rows = await keptFor(reader);
        const callbacks = await changed(rows, PER_CALL);
        await store(rows);
        return callbacks;
      },

      async close(label, reader) {
        const rows = (await keptFor(reader)).filter((row) => row.label === label);
        const ids = rows.map((row) => row.receipt_id);
        const now = { closed_at: nowSeconds() };
        if (ids.length > 0)
          await runBeliefs(adapter, () => ask({ op: 'look', ids, now }), scope);
      },

      async recheck(label, reader) {
        const row = (await keptFor(reader)).find((kept) => kept.label === label);
        if (!row) throw new ResourceNotFoundError(`Callbacks: no answer is kept as "${label}"`);
        return (await lookAt(row, { seen: null, due: null, callback: null })).callback;
      },
    },

    async keep(context, receipt, label) {
      cleanText(label, 'keep');
      const { question, askedAt } = receipt;
      const said = await answerFrom(context, question);
      const answer = restingOn(context, question, said, askedAt);
      const later = await findFor(question, receipt.options, answer.restsOn, askedAt);
      const { last_event_id: upTo } = await read({ op: 'head' });
      // What was written meanwhile may be in this context, and is not in the answer.
      const isAsOfThen = upTo === receipt.cut;
      const seen = isAsOfThen ? seenIn(later) : null;
      const isSame = !isAsOfThen || seen === seenIn(context);
      const elsewhere = isSame ? said : await answerFrom(later, question);
      const kept = {
        label,
        answer: storable({ ...answer, elsewhere }),
        seen,
        dueAt: nextDate(later, askedAt),
      };
      const own = keptBy(receipt.options);
      const replaces = (row: BeliefReceipt) => row.label === label && own(row);
      const program = () => keepAnswer(scope, receipt, kept, replaces);
      await runBeliefs(adapter, program, scope);
    },

    async lookAgain(options) {
      if (!config.experimentalAutoRecheck || !config.answerFrom) return [];
      try {
        return await changed(await keptFor(options), PER_CONTEXT);
      } catch (error) {
        config.logger?.warn('memory.callbacks.failed', { error: String(error) });
        return [];
      }
    },
  };
}
