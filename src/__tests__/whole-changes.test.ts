/** A cut of the log is a state that somebody could have read: never the midst of a change. */
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { createMemoryWithAsyncAdapter } from '../composition/quick.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { BeliefInterval, BeliefReads, Cut, MemoryView, Ref, Standing } from '../contracts/belief.js';
import { isMemoryDomainError, ValidationError } from '../contracts/errors.js';
import { normalizeScope } from '../contracts/identity.js';
import { atomically, call } from '../contracts/native-sync.js';
import type { MemoryEventRecord, ResolvedCut } from '../contracts/temporal.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { isShown } from '../core/belief/shown.js';
import type { MemoryManager } from '../core/manager.js';
import { startHttpServer } from '../server/http-server.js';
import { beliefRows, claimOf, closeStores, SCOPE, STORES, withStore } from './belief-past.js';
import type { StoredDriver } from './belief-past.js';
import { openPostgres, POSTGRES_ENABLED } from './property/backends.js';
import { check, dropStretches, findFailure, violated } from './property/kit.js';
import type { Property, Rng } from './property/kit.js';

const TIMEOUT = 3_600_000;
afterAll(closeStores);
afterEach(() => void vi.useRealTimers());

const factRef = (id: number): Ref => ({ kind: 'fact', id });
const isUp = (standing: Standing | null) =>
  standing !== null && !['rejected', 'superseded'].includes(standing);

const NOTHING_KEPT = {
  softTurnThreshold: 1,
  hardTurnThreshold: 1,
  softRetainTurns: 0,
  hardRetainTurns: 0,
  floorTurns: 0,
  floorTokens: 0,
};
const remember = (asyncAdapter: AsyncStorageAdapter): MemoryManager =>
  createMemoryWithAsyncAdapter({
    asyncAdapter,
    scope: SCOPE,
    sessionId: 's',
    summarizer: 'extractive',
    extractor: 'regex',
    embeddingGenerator: false,
    autoCompact: false,
    closeAdapter: false,
    policies: { monitor: NOTHING_KEPT },
  });

const eventsOf = async (adapter: AsyncStorageAdapter): Promise<MemoryEventRecord[]> =>
  (await adapter.listMemoryEvents(SCOPE, { limit: 5_000 })).events;
const headOf = async (adapter: AsyncStorageAdapter): Promise<string> =>
  (await adapter.getTemporalWatermark('temporal', SCOPE))?.last_event_id ?? '0';
const before = (event: string) => ({ event: String(BigInt(event) - 1n) });

// ── Histories ───────────────────────────────────────────────────────────────

const OPS = [
  ...['teach', 'teach', 'hear', 'exchange', 'correct', 'change', 'forget', 'restore'],
  ...['retire', 'insert', 'import', 'promote', 'maintain', 'together'],
] as const;
interface Step {
  op: (typeof OPS)[number];
  /** Which of the things, what is said of it, and which of the facts or rulings so far is meant. */
  thing: number;
  value: number;
  pick: number;
}
const THINGS = ['database', 'office', 'gate code', 'mascot'];
const VALUES = ['Oslo', 'Paris', 'Quito'];
const sentence = ({ thing, value }: Pick<Step, 'thing' | 'value'>): string =>
  `The ${THINGS[thing]} is ${VALUES[value]}`;

const genSteps = (rng: Rng, most: number): Step[] =>
  Array.from({ length: 1 + rng.int(most) }, () => ({
    op: rng.pick(OPS),
    thing: rng.int(THINGS.length),
    value: rng.int(VALUES.length),
    pick: rng.int(1_000),
  }));

/** What the steps act through: the package itself, or its HTTP server. */
interface Hand {
  teach(text: string): Promise<unknown>;
  exchange(user: string, assistant: string): Promise<number>;
  compact(): Promise<unknown>;
  correct(ref: Ref, kind: 'wrong' | 'changed', to?: string): Promise<number>;
  restore(ruling: number): Promise<unknown>;
  promote(turn: number): Promise<unknown>;
  maintain(): Promise<unknown>;
}

const handOf = (memory: MemoryManager): Hand => ({
  teach: (text) => memory.learnFact(text, 'reference'),
  exchange: async (user, assistant) =>
    (await memory.processExchange(user, assistant)).assistantTurn.id,
  compact: () => memory.forceCompact(),
  correct: async (ref, kind, to) =>
    (await memory.belief.correct(ref, { kind, to, reason: 'no' })).rulingId,
  restore: (ruling) => memory.belief.restore(ruling, { reason: 'yes' }),
  promote: (turn) => memory.curation.promoteResponse(turn),
  maintain: () => memory.runMaintenance({ consolidateKnowledge: true }),
});

/** Takes the steps one by one and hands over the store after each. */
async function live(
  adapter: AsyncStorageAdapter,
  hand: Hand,
  steps: Step[],
  look: () => Promise<void> = async () => undefined,
): Promise<void> {
  const rulings: number[] = [];
  const take = async (step: Step): Promise<void> => {
    const { op, pick } = step;
    const text = sentence(step);
    const facts = await adapter.getKnowledgeByTimeRange(SCOPE, {});
    const fact = facts[pick % facts.length];
    const rule = async (kind: 'wrong' | 'changed', to?: string) => {
      if (fact && fact.fact !== to) rulings.push(await hand.correct(factRef(fact.id), kind, to));
    };
    if (op === 'teach') await hand.teach(text);
    else if (op === 'hear') {
      await hand.exchange(`${text}.`, 'Noted.');
      await hand.exchange(`${sentence({ thing: pick % THINGS.length, value: 0 })}.`, 'Fine.');
      await hand.compact();
    } else if (op === 'exchange') await hand.exchange('Good morning.', 'Hello.');
    else if (op === 'correct') await rule('wrong', text);
    else if (op === 'change') await rule('changed', text);
    else if (op === 'forget') await rule('wrong');
    else if (op === 'restore' && rulings.length > 0)
      await hand.restore(rulings.splice(pick % rulings.length, 1)[0]);
    else if (op === 'retire' && fact) await adapter.retireKnowledgeMemory(fact.id);
    else if (op === 'insert') await adapter.insertKnowledgeMemory(claimOf(text));
    else if (op === 'import') {
      const more = sentence({ thing: pick % THINGS.length, value: 1 });
      await adapter.insertKnowledgeMemories([claimOf(text), claimOf(more)]);
    } else if (op === 'promote') await hand.promote(await hand.exchange('What do we use?', `${text}.`));
    else if (op === 'maintain') await hand.maintain();
    else if (op === 'together')
      await atomically(adapter, function* (store) {
        const turn = { ...SCOPE, session_id: 's', actor: 'ann', role: 'user', content: text } as const;
        yield* call(store.insertTurn(turn));
        const { id } = yield* call(store.insertKnowledgeMemory(claimOf(text)));
        if (fact) yield* call(store.retireKnowledgeMemory(fact.id));
        if (pick % 2 === 0) yield* call(store.retireKnowledgeMemory(id));
      });
  };
  for (const step of steps) {
    await take(step).catch((error: unknown) => {
      // Some corrections say nothing else than the claim.
      if (!isMemoryDomainError(error)) throw error;
    });
    await look();
  }
}

// ── The law ─────────────────────────────────────────────────────────────────

/** What memory shows, and how all that it ever held stands. */
interface Answer {
  shown: number[];
  standings: Record<number, Standing | null>;
}
const text = (value: unknown): string => JSON.stringify(value);

/**
 * What is shown is believed or doubted, and what is not shown is neither, unless it was put away.
 */
function agree({ shown, standings }: Answer, rows: KnowledgeMemory[], where: string): void {
  const held = new Map(rows.map((row) => [row.id, row]));
  for (const [key, standing] of Object.entries(standings)) {
    const row = held.get(Number(key));
    const isShown = shown.includes(Number(key));
    const isAway = row?.retired_reason === 'maintenance';
    const isRight = row ? isShown === (isUp(standing) && !isAway) : standing === null && !isShown;
    if (!isRight) violated('at odds', `${where}: fact ${key} stands as ${standing}, shown: ${text(shown)}`);
  }
}

interface Kept {
  adapter: AsyncStorageAdapter;
  memory: MemoryManager;
  ids: number[];
}

async function answerAt(
  { memory, ids }: Kept,
  at: Cut,
): Promise<Answer & { cut: string; exact: boolean }> {
  const branch = await memory.belief.branch({ at });
  const { items } = await branch.facts({ limit: 1_000 });
  const standings: Answer['standings'] = {};
  for (const id of ids) standings[id] = await branch.standing(factRef(id));
  return { cut: branch.cut, exact: branch.exact, shown: items.map(({ id }) => id), standings };
}

const rowsAt = async (adapter: AsyncStorageAdapter, cut: string): Promise<KnowledgeMemory[]> =>
  (await adapter.listEntitiesAt!(SCOPE, 'knowledge_memory', cut, { limit: 1_000 }))
    .items as unknown as KnowledgeMemory[];

/** Each time in which a fact was believed begins and ends with an event that did it. */
async function dated(kept: Kept, id: number, intervals: BeliefInterval[]): Promise<void> {
  const standingAt = async (at: Cut) => (await answerAt({ ...kept, ids: [id] }, at)).standings[id];
  for (const { standing, from, to } of intervals) {
    const found = [
      [await standingAt({ event: from.event }), await standingAt(before(from.event))],
      to ? [await standingAt(before(to.event)), await standingAt({ event: to.event })] : [standing, null],
    ];
    if (found.some(([within, without]) => within !== standing || without === standing))
      violated('when', `fact ${id} is ${standing} from ${from.event} to ${to?.event}: ${text(found)}`);
  }
}

/** What a host's retirement does to other facts is left to the next program, in the store as well. */
async function waitingIn(adapter: AsyncStorageAdapter): Promise<(cut: string) => boolean> {
  const { rulings } = await beliefRows(adapter, SCOPE);
  const commits = (await adapter.readBeliefs!(
    { op: 'commits', after: '0', limit: 1_000 },
    SCOPE,
  )) as BeliefReads['commits'];
  const settling = new Map(
    commits.flatMap(({ event_id: event, settled }) => settled.map((id) => [id, event])),
  );
  return (cut) =>
    rulings.some(
      ({ ruling_id: id, event_id: event, settled }) =>
        Number(event) <= Number(cut) && (!settled || Number(settling.get(id) ?? 0) > Number(cut)),
    );
}

async function holds(kept: Kept, looks: { event: string; answer: Answer }[]): Promise<void> {
  const { adapter, memory, ids } = kept;
  const events = await eventsOf(adapter);
  const isWaiting = await waitingIn(adapter);
  const answers = new Map<string, Answer>();
  const isExpected = async (at: Cut) => {
    const { cut, ...answer } = await answerAt(kept, at);
    if (!answers.has(cut) && !isWaiting(cut)) agree(answer, await rowsAt(adapter, cut), `at ${text(at)}`);
    answers.set(cut, answer);
    const last = events.find(({ event_id: event }) => event === cut);
    const next = events.find(({ event_id: event }) => Number(event) > Number(cut));
    if (last && next?.causation_id === last.causation_id)
      violated('inside', `${text(at)} ends at ${cut}`);
    if ('event' in at && last && !answer.exact) violated('not exact', text(at));
    return answer;
  };
  for (const { event_id: event } of events) await isExpected({ event });
  for (const time of new Set(events.map((event) => event.recorded_at!))) await isExpected({ time });
  for (const { event, answer } of looks) {
    const { shown, standings } = await isExpected({ event });
    const then = Object.fromEntries(Object.keys(answer.standings).map((id) => [id, standings[Number(id)]]));
    if (text([shown, then]) !== text([answer.shown, answer.standings]))
      violated('not what it answered', `at ${event}: ${text([shown, then])}, not ${text(answer)}`);
  }
  for (const id of ids) await dated(kept, id, await memory.belief.when(factRef(id)));
  const bad = { event: await headOf(adapter) };
  const { shown } = await isExpected(bad);
  for (const id of shown) {
    const isHeld = async (at: Cut) => (await isExpected(at)).shown.includes(id);
    const seen: Pick<MemoryView, 'cut' | 'exact'>[] = [];
    const { event } = await memory.belief.bisect({
      good: { event: '0' },
      bad,
      test: async (view) => {
        seen.push(view);
        return (await view.facts({ limit: 1_000 })).items.some((row) => row.id === id);
      },
    });
    // Only of the change that was found is it shown a part, and told so.
    const end = (await adapter.resolveCut!(SCOPE, { event })).eventId;
    for (const { cut, exact } of seen) {
      const whole = cut === '0' ? cut : (await adapter.resolveCut!(SCOPE, { event: cut })).eventId;
      if (exact ? whole !== cut : whole !== end || whole === cut)
        violated('a part', `fact ${id}: the test saw event ${cut} of ${whole}, exact: ${exact}, found ${event}`);
    }
    if (!(await isHeld({ event })) || (await isHeld(before(event))))
      violated('bisect', `fact ${id} at ${event}`);
  }
}

const wholeChanges = (
  driver: StoredDriver,
  runs: number,
  broken = (adapter: AsyncStorageAdapter) => adapter,
): Property<Step[]> => ({
  name: `every cut is a state that memory was in, on ${driver.name}`,
  runs,
  generate: (rng) => genSteps(rng, 8),
  shrink: dropStretches,
  test: (steps) =>
    withStore(driver, async ({ adapter }) => {
      const memory = remember(adapter);
      if (driver.name !== 'postgres') {
        // Each look at the clock finds it a little later, so that changes take seconds.
        let now = 1_800_000_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => (now += 130));
      }
      try {
        const looks: { event: string; answer: Answer }[] = [];
        await live(adapter, handOf(memory), steps, async () => {
          const standings: Answer['standings'] = {};
          for (const { id } of await adapter.getKnowledgeByTimeRange(SCOPE, {}))
            standings[id] = (await memory.belief.why(factRef(id))).standing;
          const facts = await adapter.getActiveKnowledgeMemory(SCOPE);
          const shown = facts.map(({ id }) => id).sort((a, b) => a - b);
          looks.push({ event: await headOf(adapter), answer: { shown, standings } });
        });
        const ids = (await adapter.getKnowledgeByTimeRange(SCOPE, {})).map(({ id }) => id);
        const seen = broken(adapter);
        await holds({ adapter: seen, memory: remember(seen), ids }, looks);
      } finally {
        vi.restoreAllMocks();
      }
    }),
});

// ── Beside other tenants ────────────────────────────────────────────────────

/** Tenants write in turn, and the clock of the machine jumps. */
interface Write {
  tenant: number;
  events: number;
  jump: number;
}
const neighbours = (driver: StoredDriver): Property<Write[]> => ({
  name: `a cut is found by any event of any tenant, on ${driver.name}`,
  runs: driver.name === 'memory' ? 200 : 60,
  shrink: dropStretches,
  generate: (rng) =>
    Array.from({ length: 1 + rng.int(12) }, () => ({
      tenant: rng.int(3),
      events: 1 + rng.int(3),
      jump: rng.pick([0, 0, 1, 1, 90, -40]),
    })),
  test: (writes) =>
    withStore(driver, async ({ adapter }) => {
      let now = 1_800_000_000_000;
      if (driver.name !== 'postgres') vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const made: { tenant: number; first: number; last: number }[] = [];
        for (const { tenant, events, jump } of writes) {
          now += jump * 1_000;
          const ids: number[] = [];
          await atomically(adapter, function* (store) {
            for (let i = 0; i < events; i += 1)
              ids.push(Number((yield* call(store.insertMemoryEvent(eventOf(tenant)))).event_id));
          });
          made.push({ tenant, first: ids[0], last: ids.at(-1)! });
        }
        for (const tenant of [0, 1, 2]) {
          const own = made.filter((change) => change.tenant === tenant);
          const scope = scopeOf(tenant);
          for (let event = 0; event <= made.at(-1)!.last; event += 1) {
            const wanted = own.findLast(({ first }) => first <= event)?.last;
            const { eventId } = await adapter.resolveCut!(scope, { event: String(event) });
            if (eventId !== (wanted ? String(wanted) : null))
              violated('another cut', `${event} for ${tenant}: ${eventId}, not ${wanted}`);
          }
          const events = own.flatMap(({ first, last }) => [String(first), String(last)]);
          const moments = (await adapter.readBeliefs!(
            { op: 'moments', events: [...new Set(events)] },
            scope,
          )) as BeliefReads['moments'];
          for (const { of, at } of moments) {
            const { first } = own.find((change) => change.first <= Number(of) && Number(of) <= change.last)!;
            if (at.event !== String(first)) violated('another change', `${of}: ${at.event}, not ${first}`);
          }
          if (moments.length !== new Set(events).size) violated('lost', text([moments, events]));
        }
      } finally {
        vi.restoreAllMocks();
      }
    }),
});
const scopeOf = (tenant: number) => ({ ...SCOPE, tenant_id: `tenant ${tenant}` });
const eventOf = (tenant: number) =>
  ({
    ...normalizeScope(scopeOf(tenant)),
    ...{ entity_kind: 'work_item', entity_id: '1', event_type: 'work_item.updated', payload: {} },
  }) as const;

// ── Over HTTP ───────────────────────────────────────────────────────────────

const HEADERS = {
  'content-type': 'application/json',
  'x-memory-tenant': SCOPE.tenant_id,
  'x-memory-system': SCOPE.system_id,
  'x-memory-workspace': SCOPE.workspace_id!,
  'x-memory-scope': SCOPE.scope_id,
};

const overHttp = (driver: StoredDriver): Property<Step[]> => ({
  name: `every cut is a state that memory was in, over HTTP on ${driver.name}`,
  runs: 10,
  generate: (rng) => genSteps(rng, 5),
  shrink: dropStretches,
  test: (steps) =>
    withStore(driver, async ({ adapter }) => {
      const { server, close } = await startHttpServer({
        port: 0,
        asyncAdapter: adapter,
        closeAdapterResources: async () => undefined,
      });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      async function ask(method: string, path: string, body?: object) {
        const response = await fetch(base + path, {
          method,
          headers: HEADERS,
          body: body && JSON.stringify(body),
        });
        const answer = await response.json();
        if (response.status === 400) throw new ValidationError(text(answer));
        if (response.status === 404) return null;
        if (!response.ok) violated('refused', `${path}: ${text(answer)}`);
        return answer;
      }
      const hand: Hand = {
        teach: (fact) => ask('POST', '/v1/facts', { fact, factType: 'reference' }),
        exchange: async (userContent, assistantContent) =>
          (await ask('POST', '/v1/exchanges', { userContent, assistantContent })).assistantTurnId,
        compact: () => ask('POST', '/v1/compact', {}),
        correct: async ({ id }, kind, to) =>
          (await ask('POST', '/v1/beliefs/correct', { ref: factRef(id), kind, to, reason: 'no' })).rulingId,
        restore: (ruling) => ask('POST', `/v1/beliefs/rulings/${ruling}/restore`, { reason: 'yes' }),
        promote: async () => undefined,
        maintain: () => ask('POST', '/v1/maintenance', {}),
      };
      try {
        await live(adapter, hand, steps);
        const ids = (await adapter.getKnowledgeByTimeRange(SCOPE, {})).map(({ id }) => id);
        const isWaiting = await waitingIn(adapter);
        const shownAt = async (event: string): Promise<number[]> => {
          const { before: then } = await ask('POST', '/v1/beliefs/branch', { at: { event }, changes: [] });
          const shown = [...then.relevantKnowledge, ...then.disputedKnowledge];
          return shown.map((row: { id: number }) => row.id);
        };
        const standingAt = async (id: number, event: string): Promise<Standing | null> =>
          (await ask('GET', `/v1/beliefs/fact/${id}/why?at_event=${event}`))?.standing ?? null;
        for (const id of ids) {
          const { intervals } = await ask('GET', `/v1/beliefs/fact/${id}/when`);
          for (const [i, { standing, from, to }] of (intervals as BeliefInterval[]).entries()) {
            const isAt = async (event: string) => {
              const isThere = isUp(await standingAt(id, event));
              const { eventId } = await adapter.resolveCut!(SCOPE, { event });
              if (!isWaiting(eventId ?? '0') && isThere !== (await shownAt(event)).includes(id))
                violated('at odds', `fact ${id} at ${event}`);
              return isThere;
            };
            if ((await standingAt(id, from.event)) !== standing || !(await isAt(from.event)))
              violated('when', `fact ${id} at ${from.event}`);
            if (i === 0 && (await isAt(before(from.event).event)))
              violated('early', `fact ${id} before ${from.event}`);
            if (to) await isAt(to.event);
          }
        }
        const [row] = await adapter.getActiveKnowledgeMemory(SCOPE);
        if (!row) return;
        const { event } = await ask('POST', '/v1/beliefs/bisect', { question: row.fact, shows: row.fact });
        const { belief } = createMemoryWithAsyncAdapter({
          ...{ asyncAdapter: adapter, scope: SCOPE, closeAdapter: false },
        });
        const isThere = async (at: Cut) =>
          isShown(await (await belief.branch({ at })).getContext(row.fact), row.fact);
        if (!(await isThere({ event })) || (await isThere(before(event))))
          violated('bisect', `${row.fact} at ${event}`);
      } finally {
        await close();
      }
    }),
});

type ResolveCut = NonNullable<AsyncStorageAdapter['resolveCut']>;
/** Stores that take a cut inside a change for something else than the end of it. */
const FAULTS: Record<
  string,
  (adapter: AsyncStorageAdapter, whole: ResolvedCut, at: string) => Promise<string>
> = {
  'as it is asked for': async (_adapter, _whole, at) => at,
  'for the state before the change': async (adapter, { eventId }, at) => {
    if ((eventId ?? '0') === at) return at;
    const read = await adapter.readBeliefs!({ op: 'moments', events: [at] }, SCOPE);
    return before((read as BeliefReads['moments'])[0].at.event).event;
  },
};
const breaking =
  (fault: (typeof FAULTS)[string]) =>
  (adapter: AsyncStorageAdapter): AsyncStorageAdapter => {
    const resolveCut: ResolveCut = async (scope, at) => {
      const whole = await adapter.resolveCut!(scope, at);
      if (typeof at === 'number') return whole;
      return { ...whole, eventId: await fault(adapter, whole, at.event) };
    };
    return new Proxy(adapter, {
      get: (target, member) => (member === 'resolveCut' ? resolveCut : Reflect.get(target, member, target)),
    });
  };

for (const driver of STORES) {
  describe.runIf(driver.enabled)(`a change on ${driver.name}`, { timeout: 60_000 }, () => {
    const taught = async (adapter: AsyncStorageAdapter) => {
      const memory = remember(adapter);
      const wrong = await memory.learnFact('The database is MySQL', 'reference');
      const good = await headOf(adapter);
      return { memory, wrong: factRef(wrong.id), good };
    };
    const factsAt = async (memory: MemoryManager, at: Cut) =>
      (await (await memory.belief.branch({ at })).facts()).items.map(({ fact }) => fact);

    it('is there as a whole at every event of it, and not at all before', { timeout: TIMEOUT }, () =>
      check(wholeChanges(driver, driver.name === 'memory' ? 150 : 40)),
    );

    it('a correction: the event that `when` names has the new fact and not the old one', () =>
      withStore(driver, async ({ adapter }) => {
        const { memory, wrong } = await taught(adapter);
        const { from: learned } = (await memory.belief.when(wrong))[0];
        expect(await factsAt(memory, { event: learned.event })).toEqual(['The database is MySQL']);
        expect(await factsAt(memory, before(learned.event))).toEqual([]);
        const { replacement } = await memory.belief.correct(wrong, {
          ...{ kind: 'wrong', to: 'The database is PostgreSQL', reason: 'a slip' },
        });
        const [{ from }] = await memory.belief.when(replacement!);
        const [{ to }] = await memory.belief.when(wrong);
        expect(to).toEqual(from);
        const [changed, ...rest] = (await eventsOf(adapter)).filter(
          ({ causation_id: mark }, _, all) =>
            mark === all.find(({ event_id: event }) => event === from.event)!.causation_id,
        );
        expect(changed.event_id).toBe(from.event);
        expect(rest).toHaveLength(2);
        for (const { event_id: event } of [changed, ...rest]) {
          expect(await factsAt(memory, { event })).toEqual(['The database is PostgreSQL']);
          expect(await memory.belief.why(wrong, { at: { event } })).toMatchObject({ standing: 'rejected' });
        }
        expect(await factsAt(memory, before(from.event))).toEqual(['The database is MySQL']);
      }));

    it('a retirement by the host: its ruling comes with it, although it is written after it', () =>
      withStore(driver, async ({ adapter }) => {
        const { memory, wrong } = await taught(adapter);
        await adapter.retireKnowledgeMemory(wrong.id);
        const [{ to }] = await memory.belief.when(wrong);
        const retired = (await eventsOf(adapter)).find(({ event_type: type }) => type === 'knowledge.retired')!;
        expect(to!.event).toBe(retired.event_id);
        const branch = await memory.belief.branch({ at: to! });
        expect(await branch.standing(wrong)).toBe('rejected');
        const last = await memory.belief.branch({ at: before(to!.event) });
        expect(await last.standing(wrong)).toBe('trusted');
      }));

    it('a retirement next door: the ruling that is not shown to others takes effect for them too', () =>
      withStore(driver, async ({ adapter }) => {
        const next = { ...SCOPE, scope_id: 'next' };
        const { id } = await adapter.insertKnowledgeMemory({
          ...claimOf('the office is in paris', next),
          visibility_class: 'workspace',
        });
        const { belief } = createMemoryWithAsyncAdapter({
          ...{ asyncAdapter: adapter, scope: SCOPE, crossScopeLevel: 'workspace' },
          ...{ embeddingGenerator: false, closeAdapter: false },
        });
        await belief.why(factRef(id));
        await adapter.retireKnowledgeMemory(id);
        const [{ to }] = await belief.when(factRef(id));
        const branch = await belief.branch({ at: { event: to!.event } });
        expect((await branch.facts()).items).toEqual([]);
        expect(await branch.standing(factRef(id))).toBe('rejected');
      }));

    it('of several facts at once: bisect names the words of the one that was asked about', () =>
      withStore(driver, async ({ adapter }) => {
        const memory = remember(adapter);
        await memory.processTurn('user', 'The mascot is a heron.');
        await memory.processTurn('user', 'The gardener is called Ilse.');
        await memory.processTurn('user', 'The code for the garden gate is 4471.');
        const good: Cut = { event: await headOf(adapter) };
        await memory.forceCompact();
        const bad: Cut = { event: await headOf(adapter) };
        for (const word of ['heron', 'Ilse', '4471']) {
          const { cause, event } = await memory.belief.bisect({
            ...{ good, bad },
            test: async (view) => (await view.facts()).items.some(({ fact }) => fact.includes(word)),
          });
          expect(cause!.text).toContain(word);
          expect(await factsAt(memory, { event })).toHaveLength(3);
          expect(await factsAt(memory, before(event))).toEqual([]);
        }
      }));

    it('of several facts at once: a test that refuses a part of it still learns when', () =>
      withStore(driver, async ({ adapter }) => {
        const memory = remember(adapter);
        for (const text of ['The mascot is a heron.', 'The gardener is called Ilse.', 'The gate code is 4471.'])
          await memory.processTurn('user', text);
        const good: Cut = { event: await headOf(adapter) };
        await memory.forceCompact();
        const refused: MemoryView[] = [];
        const found = await memory.belief.bisect({
          ...{ good, bad: { event: await headOf(adapter) } },
          test: async (view) => {
            const { items } = await view.facts();
            if (![0, 3].includes(items.length)) {
              refused.push(view);
              throw new Error(`${items.length} facts, which memory never had`);
            }
            return items.length === 3;
          },
        });
        expect(found).toMatchObject({ turnedBy: 'event', cause: null, before: false, after: true });
        expect(await factsAt(memory, { event: found.event })).toHaveLength(3);
        expect(await factsAt(memory, before(found.event))).toEqual([]);
        expect(refused.map(({ exact }) => exact)).toEqual([false]);
      }));

    it('an exchange: bisect names the turn that said it', () =>
      withStore(driver, async ({ adapter }) => {
        const memory = remember(adapter);
        await memory.processExchange('Which build is red?', 'The nightly one.');
        for (const word of ['build', 'nightly']) {
          const { cause } = await memory.belief.bisect({
            ...{ good: { event: '0' }, bad: { event: await headOf(adapter) } },
            test: async (view) =>
              (await view.getContext()).activeTurns.some(({ content }) => content.includes(word)),
          });
          expect(cause).toMatchObject({ ref: { kind: 'turn' }, text: expect.stringContaining(word) });
        }
      }));

    it('that takes seconds: a cut by time does not split it', () =>
      withStore(driver, async ({ adapter }) => {
        const { good } = await taught(adapter);
        if (driver.name !== 'postgres') vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5_000 });
        const wait = () =>
          driver.name === 'postgres'
            ? new Promise<unknown>((resolve) => setTimeout(resolve, 1_100))
            : vi.advanceTimersByTime(1_100);
        await wait();
        await atomically(adapter, function* (store) {
          yield* call(store.insertKnowledgeMemory(claimOf('the office is in paris')));
          yield* call(wait());
          yield* call(store.insertKnowledgeMemory(claimOf('the mascot is a heron')));
        });
        await wait();
        const [first, last] = (await eventsOf(adapter)).filter(({ event_id: event }) => Number(event) > Number(good));
        expect(last.recorded_at).toBeGreaterThan(first.recorded_at!);
        expect(await adapter.resolveCut!(SCOPE, first.recorded_at!)).toMatchObject({ eventId: last.event_id, exact: true });
        expect((await adapter.resolveCut!(SCOPE, first.recorded_at! - 1)).eventId).toBe(good);
      }));

    it('is told apart from what a host writes with a cause of its own', () =>
      withStore(driver, async ({ adapter }) => {
        const event = { ...normalizeScope(SCOPE), entity_kind: 'work_item', entity_id: '1', event_type: 'work_item.updated', payload: {} } as const;
        const { event_id: cause } = await adapter.insertMemoryEvent(event);
        const { event_id: effect } = await adapter.insertMemoryEvent({ ...event, causation_id: cause });
        const cutAt = async (at: string) => (await adapter.resolveCut!(SCOPE, { event: at })).eventId;
        expect(await cutAt(cause)).toBe(cause);
        expect(await cutAt(effect)).toBe(effect);
      }));

    it('is marked by the store alone: a log that is copied into another keeps none of its marks', () =>
      withStore(driver, async ({ adapter }) => {
        const event = { ...normalizeScope(SCOPE), entity_kind: 'work_item', entity_id: '1', event_type: 'work_item.updated', payload: {} } as const;
        await adapter.insertMemoryEvent({ ...event, tenant_id: 'other' });
        const given = ['after:0', 'after:1', 'after:99', 'after:3 apples', 'after:', 'after:2\n'];
        for (const causation_id of given) await adapter.insertMemoryEvent({ ...event, causation_id });
        const events = await eventsOf(adapter);
        const isGiven = (mark: string) => !/^after:\d+$/.test(mark) || mark.endsWith('\n');
        let last = '0';
        for (const [i, { event_id: id, causation_id: mark }] of events.entries()) {
          expect(mark).toBe(isGiven(given[i]) ? given[i] : `after:${last}`);
          expect((await adapter.resolveCut!(SCOPE, { event: id })).eventId).toBe(id);
          expect(await adapter.readBeliefs!({ op: 'moments', events: [id] }, SCOPE)).toMatchObject([
            { of: id, at: { event: id } },
          ]);
          last = id;
        }
      }));

    it('is one for each thing that a host does: a claim is not part of what came before it', () =>
      withStore(driver, async ({ adapter }) => {
        const { id } = await adapter.insertWorkItem({ ...SCOPE, session_id: 's', title: 'job', kind: 'objective', status: 'open' });
        const actor = { actor_kind: 'agent', actor_id: 'a', system_id: null, display_name: null, metadata: null } as const;
        const claim = await adapter.claimWorkItem({ ...SCOPE, work_item_id: id, session_id: 's', visibility_class: 'private', actor });
        await adapter.renewWorkClaim(claim.id, actor);
        await adapter.releaseWorkClaim(claim.id, actor);
        const events = await eventsOf(adapter);
        expect(events.length).toBeGreaterThanOrEqual(4);
        expect(events.map(({ causation_id: mark }) => mark)).toEqual(
          events.map((_, i) => `after:${events[i - 1]?.event_id ?? 0}`),
        );
      }));

    it('is found beside other tenants, whatever their clocks say', { timeout: TIMEOUT }, () =>
      check(neighbours(driver)),
    );

    it('is not mixed with others that are made at once', () =>
      withStore(driver, async ({ adapter }) => {
        const memory = remember(adapter);
        const facts = Array.from({ length: 12 }, (_, i) => `the office of team ${i} is in oslo`);
        await Promise.all(
          facts.map((fact, i) =>
            i % 2 === 0
              ? memory.learnFact(fact, 'reference')
              : adapter.insertKnowledgeMemories([claimOf(fact), claimOf(`${fact} too`)]),
          ),
        );
        const events = await eventsOf(adapter);
        const marks = events.map(({ causation_id: mark }) => mark!);
        const firsts = events.filter((_, i) => marks[i] !== marks[i - 1]);
        expect(new Set(marks).size).toBe(firsts.length);
        expect(firsts.length).toBeGreaterThanOrEqual(12);
        for (const { event_id: event, causation_id: mark } of firsts) {
          const last = events.filter((other) => Number(other.event_id) < Number(event)).at(-1);
          expect(mark).toBe(`after:${last?.event_id ?? 0}`);
        }
      }));

    it('is the same over HTTP: what `when` names is where the thing is shown', { timeout: TIMEOUT }, () =>
      check(overHttp(driver)),
    );
  });
}

it('what a tenant asks of the past reads nothing that others wrote', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'whole-changes-'));
  const prepared = vi.spyOn(Database.prototype, 'prepare');
  const store = createSQLiteAdapter(join(folder, 'store.db'));
  const db = new Database(join(folder, 'store.db'));
  try {
    const adapter = wrapSyncAdapter(store);
    const memory = remember(adapter);
    const { id } = await memory.learnFact('The database is MySQL', 'reference');
    await adapter.insertMemoryEvent(eventOf(1));
    await memory.learnFact('The office is in Oslo', 'reference');
    prepared.mockClear();
    await memory.belief.when(factRef(id));
    await memory.belief.blame(factRef(id));
    await memory.belief.branch({ at: { event: '1' } });
    await adapter.resolveCut!(SCOPE, 1_800_000_000);
    // What it was asked before is prepared already.
    const statements = new Set(prepared.mock.calls.map(([sql]) => sql));
    const plans = [...statements]
      .filter((sql) => /^\s*(SELECT|WITH)/.test(sql) && sql.includes('memory_event_log'))
      .map((sql) => {
        const steps = db.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/\?|@\w+/g, '1')}`).all();
        return { sql, steps: steps as { detail: string }[] };
      });
    expect(plans.length).toBeGreaterThanOrEqual(3);
    const walks = plans.filter(({ steps }) =>
      steps.some(({ detail }) => /SCAN (memory_event_log|event|first|last)\b|rowid[<>]/.test(detail)),
    );
    expect(walks).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    db.close();
    store.close();
    rmSync(folder, { recursive: true });
  }
});

/** What the versions before this one wrote: events that do not say which belong together. */
const UNMARKED = 'causation_id = NULL';
/** Those before version 23 did not say when, either. */
const UNDATED = `${UNMARKED}, recorded_at = NULL`;
async function openUnmarked(isPostgres: boolean) {
  if (isPostgres) {
    const store = await openPostgres();
    const adapter = (await store.open()) as AsyncStorageAdapter;
    const strip = (what = UNMARKED) =>
      store.pool.query(`
        ALTER TABLE memory_event_log DISABLE TRIGGER trg_memory_event_log_append_only;
        UPDATE memory_event_log SET ${what};
        ALTER TABLE memory_event_log ENABLE TRIGGER trg_memory_event_log_append_only;
      `);
    return { adapter, strip, close: store.close };
  }
  const folder = mkdtempSync(join(tmpdir(), 'whole-changes-'));
  const file = join(folder, 'store.db');
  const adapter = wrapSyncAdapter(createSQLiteAdapter(file));
  const strip = (what = UNMARKED) => {
    const db = new Database(file);
    db.exec(`DROP TRIGGER memory_event_log_no_update; UPDATE memory_event_log SET ${what}`);
    db.close();
  };
  const close = async () => {
    await adapter.close();
    rmSync(folder, { recursive: true });
  };
  return { adapter, strip, close };
}

it.each([false, ...(POSTGRES_ENABLED ? [true] : [])])(
  'a log without marks still answers, and is not exact between a commit and its facts (postgres: %s)',
  async (isPostgres) => {
    const { adapter, strip, close } = await openUnmarked(isPostgres);
    try {
      const memory = remember(adapter);
      await adapter.insertKnowledgeMemories([claimOf('the office is in oslo'), claimOf('the mascot is a heron')]);
      const { id } = await memory.learnFact('The database is MySQL', 'reference');
      await strip();
      const before = await eventsOf(adapter);
      await memory.belief.correct(factRef(id), { kind: 'wrong', reason: 'a slip' });
      const events = await eventsOf(adapter);
      for (const [i, { event_id: event, entity_kind: kind }] of events.entries()) {
        const { cut, exact } = await memory.belief.branch({ at: { event } });
        const isOld = i < before.length;
        const whole = events.filter((other) => other.causation_id === events[i].causation_id);
        const isSplit = isOld && kind === 'belief' && before[i + 1]?.entity_kind === 'knowledge_memory';
        expect({ cut, exact }).toEqual({ cut: (isOld ? events[i] : whole.at(-1)!).event_id, exact: !isSplit });
      }
      expect(before.filter(({ entity_kind: kind }) => kind === 'belief')).not.toEqual([]);
      const [{ standing, to }] = await memory.belief.when(factRef(id));
      expect([standing, to!.event]).toEqual(['trusted', events[before.length].event_id]);
    } finally {
      await close();
    }
  },
);

it.each([false, ...(POSTGRES_ENABLED ? [true] : [])])(
  'a log whose beginning has no times is cut in it and after it (postgres: %s)',
  async (isPostgres) => {
    const { adapter, strip, close } = await openUnmarked(isPostgres);
    try {
      const write = async (tenant: number) => (await adapter.insertMemoryEvent(eventOf(tenant))).event_id;
      const old = [await write(0), await write(1), await write(0)];
      await strip(UNDATED);
      const others = await write(1);
      const later = [await write(0), await write(1), await write(0)];
      const cutAt = async (event: string) => (await adapter.resolveCut!(scopeOf(0), { event })).eventId;
      const cuts: (string | null)[] = [];
      for (const event of [...old, others, ...later]) cuts.push(await cutAt(event));
      expect(cuts).toEqual([old[0], old[0], old[2], old[2], later[0], later[0], later[2]]);
      const events = [old[0], old[2], later[0], later[2]];
      const read = await adapter.readBeliefs!({ op: 'moments', events }, scopeOf(0));
      expect((read as BeliefReads['moments']).map(({ of, at }) => [of, at.event])).toEqual(
        events.map((event) => [event, event]),
      );
    } finally {
      await close();
    }
  },
);

it.each(Object.entries(FAULTS))(
  'a store that takes a cut %s is found out',
  { timeout: TIMEOUT },
  async (_name, fault) => {
    const failure = await findFailure(wholeChanges(STORES[0], 50, breaking(fault)));
    expect(failure).toMatchObject({ minimal: true });
    expect(failure!.shrunk).toHaveLength(1);
  },
);
