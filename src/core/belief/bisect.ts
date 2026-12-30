import type {
  BeliefCapability,
  BeliefReads,
  BisectResult,
  Cut,
  MemoryView,
  Ref,
  Witness,
} from '../../contracts/belief.js';
import { ValidationError } from '../../contracts/errors.js';
import { compareTemporalIds } from '../../contracts/temporal.js';
import type { MemoryEventQuery, MemoryEventRecord, TemporalId } from '../../contracts/temporal.js';
import type { Turn } from '../../contracts/types.js';
import type { MemoryContext } from '../context.js';
import { voiceOfRole } from '../claims/statements.js';
import { eventsUpTo } from '../temporal.js';
import { BranchStore, openStore } from './branch-store.js';
import { branchAt, pointAt, readerOf } from './branch.js';
import type { BranchContext, Point } from './branch.js';
import { isOpenTo } from './report.js';
import { broughtAt } from './why.js';

export interface BisectContext extends BranchContext {
  beliefs: Pick<BeliefCapability<MemoryContext>, 'blame'>;
  /** The witness with the words of the turn or document that it names. */
  quote(witness: Witness): Promise<Witness>;
}
type BisectOptions = Parameters<BeliefCapability<MemoryContext>['bisect']>[0];

/** Asks the caller. An error tells where in the past it was thrown. */
export async function asked<T>(cut: TemporalId, question: () => T | Promise<T>): Promise<T> {
  try {
    return await question();
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    const message = `Belief: what was asked of memory at event ${cut} threw: ${why}`;
    throw new ValidationError(message, { cause, details: { event: cut } });
  }
}

/** One commit or turn within a change, by its first event, and what it is about. */
interface Part {
  event: MemoryEventRecord;
  ref: Ref;
}

/** What a change was made of. The facts of a commit are written right after it. */
function partsOf(events: MemoryEventRecord[]): Part[] {
  const parts: Part[] = [];
  let commit: MemoryEventRecord | undefined;
  for (const event of events) {
    const { entity_kind: kind, entity_id: id } = event;
    if (kind === 'belief') commit = event;
    else if (event.event_type === 'turn.created')
      parts.push({ event, ref: { kind: 'turn', id: Number(id) } });
    else if (kind === 'knowledge_memory' && (!commit || parts.at(-1)?.event !== commit))
      parts.push({ event: commit ?? event, ref: { kind: 'fact', id: Number(id) } });
  }
  return parts;
}

/** Whose words a part of a change came from, or null when it was not by words. */
async function causeOf(
  ctx: BisectContext,
  { event, ref }: Part,
  { cut, at }: Point,
  time: number,
): Promise<Witness | null> {
  const { asyncAdapter, config } = ctx;
  const reader = readerOf(ctx);
  if (ref.kind === 'turn') {
    const turn = event.payload.after as Turn;
    if (!isOpenTo('private', turn, reader)) return null;
    return {
      origin: turn.actor,
      voice: (config.voiceOf ?? voiceOfRole)(turn),
      ref,
      saidAt: turn.created_at,
      occasion: turn.session_id,
      text: turn.content,
    };
  }
  const store = openStore(asyncAdapter, config.scope, cut);
  const [fact] = await store.factsAt([ref.id]);
  if (!fact || !isOpenTo(fact.visibility_class, fact, reader)) return null;
  const beliefs = new BranchStore(store, at);
  const brought = await beliefs.run(() => broughtAt(reader, ref, time));
  if (brought) return ctx.quote(brought);
  return event.event_type === 'knowledge.created' ? (await ctx.beliefs.blame(ref)).cause : null;
}

/**
 * Finds an event at which the answer of a test on the past changes, by halving what lies between
 * two cuts. Either of them may be the earlier one, and either answer may be the one before.
 * @experimental
 */
export async function bisect(
  ctx: BisectContext,
  { good, bad, test }: BisectOptions,
): Promise<BisectResult> {
  const { asyncAdapter, config } = ctx;
  const { scope, crossScopeLevel = 'scope' } = config;
  const list = (page: MemoryEventQuery) =>
    asyncAdapter.listMemoryEventsCrossScope(scope, crossScopeLevel, page);
  const nextAfter = async (cursor: TemporalId): Promise<MemoryEventRecord | undefined> =>
    (await list({ cursor, limit: 1 })).events[0];
  /** The changes that were tried: the last event of each, and the first. */
  const tried = new Map<TemporalId, TemporalId>();
  const answer = async (view: MemoryView<MemoryContext>): Promise<boolean> =>
    Boolean(await asked(view.cut, () => test(view)));
  const viewAt = async (at: Cut) => {
    const point = await pointAt(asyncAdapter, scope, at);
    const view = await branchAt(ctx, point);
    const moments = await asyncAdapter.readBeliefs!({ op: 'moments', events: [view.cut] }, scope);
    const [change] = moments as BeliefReads['moments'];
    return { point, view, began: change?.at ?? { event: view.cut, time: point.at } };
  };
  const ask = ({ view, began }: Awaited<ReturnType<typeof viewAt>>): Promise<boolean> => {
    tried.set(view.cut, began.event);
    return answer(view);
  };
  const [start, end] = [await viewAt(good), await viewAt(bad)].sort(
    (a, b) => compareTemporalIds(a.view.cut, b.view.cut) || a.point.at - b.point.at,
  );

  const before = await ask(start);
  let [low, high] = [start, end];
  // The events between these two have not been tried.
  let [from, to] = [BigInt(low.view.cut), BigInt(high.view.cut) + 1n];
  while (to - from > 1n) {
    const middle = from + (to - from) / 2n;
    const event = await nextAfter(String(middle - 1n));
    if (!event || BigInt(event.event_id) >= to) {
      to = middle;
      continue;
    }
    const probe = await viewAt({ event: event.event_id });
    if ((await ask(probe)) === before) [low, from] = [probe, BigInt(probe.view.cut)];
    else [high, to] = [probe, BigInt(probe.began.event)];
  }

  const isFound = high !== end;
  // The state from before the event at the time of the event: if that answers otherwise already,
  // something ran out or came into force, and whoever spoke next had no part in it.
  const waited = await branchAt(ctx, { ...low.point, at: high.point.at });
  const isByTime = (await answer(waited)) !== before;
  if ((isByTime && (await answer(low.view)) !== before) || (await answer(high.view)) === before) {
    throw new ValidationError(
      isFound || isByTime
        ? `Belief: at events ${low.view.cut} and ${high.view.cut} the test does not always answer the same`
        : `Belief: the test answers ${before} at every cut that was tried`,
    );
  }

  /**
   * The words that turned it. What learned several things at once is gone through by halves. No
   * memory ever held a part of it, so the test may refuse that: then nobody is named.
   */
  async function cause(): Promise<Witness | null> {
    const events: MemoryEventRecord[] = [];
    const query = { cursor: String(BigInt(high.began.event) - 1n) };
    for await (const event of eventsUpTo(list, high.point.cut, query)) events.push(event);
    let parts = partsOf(events);
    while (parts.length > 1) {
      const half = Math.ceil(parts.length / 2);
      const cut = { eventId: String(BigInt(parts[half].event.event_id) - 1n) };
      const part = await branchAt(ctx, { ...high.point, cut, exact: false });
      const found = await answer(part).catch(() => null);
      if (found === null) return null;
      parts = found === before ? parts.slice(half) : parts.slice(0, half);
    }
    return parts.length === 1 ? causeOf(ctx, parts[0], high.point, high.began.time) : null;
  }

  /** Whether every change between the ends was tried. */
  async function isAllTried(): Promise<boolean> {
    const isUpTo = (a: TemporalId, b: TemporalId) => compareTemporalIds(a, b) <= 0;
    let last: TemporalId | undefined = start.view.cut;
    while (last) {
      const next = await nextAfter(last);
      if (!next || !isUpTo(next.event_id, end.view.cut)) return true;
      const { event_id: event } = next;
      last = [...tried].find(([cut, first]) => isUpTo(first, event) && isUpTo(event, cut))?.[0];
    }
    return false;
  }

  return {
    ...(isFound ? high.began : { event: high.view.cut, time: high.point.at }),
    turnedBy: isByTime ? 'time' : 'event',
    cause: isFound && !isByTime ? await cause() : null,
    before,
    after: !before,
    probes: tried.size,
    onlyFlip: !isByTime && (await isAllTried()) ? true : 'unknown',
  };
}
