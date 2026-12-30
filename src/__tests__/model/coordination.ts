/**
 * Who works on what: agents, a job, and two offers of it. The model of the claims and handoffs of
 * adapters/shared/domain/coordination.ts, whose code it runs.
 */
import {
  coordinationReads,
  coordinationWrites,
} from '../../adapters/shared/domain/coordination.js';
import type { Operation } from '../../adapters/shared/domain/port.js';
import type { ActorRef } from '../../contracts/coordination.js';
import { T0 } from '../property/kit.js';
import type { Model, Step } from './explore.js';
import { advance, callerWith, CLAIMS, HANDOFFS, stop, TODAY } from './store.js';
import type { Call, Row, Rules, StoreState } from './store.js';

const actor = (actor_id: string): ActorRef => ({
  actor_kind: 'agent',
  actor_id,
  system_id: null,
  display_name: null,
  metadata: null,
});
const ACTORS = { ann: actor('ann'), bob: actor('bob'), cat: actor('cat') };
export type Agent = keyof typeof ACTORS;
type Other = Exclude<Agent, 'ann'>;

const VISIBLE = { visibility_class: 'private' } as const;
const LEASE = 10;

const OPERATIONS = { ...coordinationReads, ...coordinationWrites };
type Method = keyof typeof OPERATIONS;
type Scope = Parameters<typeof coordinationWrites.expireStaleClaims>[0];

/** What a call is about: the scope, and the ids of the job, its offers and a claim on it. */
export interface Things {
  scope: Scope;
  job: number;
  offers: Record<Other, number>;
  claim: number;
}

/** A call of a store, as one of the agents makes it. */
export interface Act {
  name: string;
  by: Agent;
  method: Method;
  args(things: Things): unknown[];
}
const act = (by: Agent, does: string, method: Method, args: Act['args']): Act => ({
  name: `${by} ${does}`,
  by,
  method,
  args,
});

const claims = (by: Agent, more: { claimed_at?: number } = {}): Act =>
  act(by, 'claims', 'claimWorkItem', ({ scope, job }) => [
    { ...scope, ...VISIBLE, work_item_id: job, actor: ACTORS[by], lease_seconds: LEASE, ...more },
  ]);
const renews = (by: Agent): Act =>
  act(by, 'renews', 'renewWorkClaim', ({ claim }) => [claim, ACTORS[by], LEASE]);
const releases = (by: Agent): Act =>
  act(by, 'releases', 'releaseWorkClaim', ({ claim }) => [claim, ACTORS[by], 'finished']);
const accepts = (by: Other): Act =>
  act(by, 'accepts', 'acceptHandoff', ({ offers }) => [offers[by], ACTORS[by]]);
const rejects = (by: Other): Act =>
  act(by, 'rejects', 'rejectHandoff', ({ offers }) => [offers[by], ACTORS[by]]);
const cancels = (to: Other): Act =>
  act('ann', `takes back the offer to ${to}`, 'cancelHandoff', ({ offers }) => [
    offers[to],
    ACTORS.ann,
  ]);
const now = (): number => Math.floor(Date.now() / 1000);
const reapsClaims = act('ann', 'expires lapsed claims', 'expireStaleClaims', ({ scope }) => [
  scope,
  now(),
]);
const reapsOffers = act('bob', 'expires lapsed offers', 'expireStaleHandoffs', ({ scope }) => [
  scope,
  now(),
]);

/** All that each of them can do about the job. */
export const REPERTOIRE: Record<Agent, Act[]> = {
  ann: [claims('ann'), renews('ann'), releases('ann'), cancels('bob'), cancels('cat'), reapsClaims],
  bob: [claims('bob'), renews('bob'), releases('bob'), accepts('bob'), rejects('bob'), reapsOffers],
  cat: [claims('cat'), renews('cat'), releases('cat'), accepts('cat'), rejects('cat')],
};
/** And what else happens to a job. */
export const EDITS: Act[] = [
  act('ann', 'renames the job', 'updateWorkItem', ({ job }) => [job, { title: 'work' }]),
  act('bob', 'notes something, if nobody else has', 'updateWorkItem', ({ job }) => [
    job,
    { detail: 'half done' },
    { expectedVersion: 1 },
  ]),
  act('ann', 'finishes the job', 'updateWorkItemStatus', ({ job }) => [job, 'done']),
  act('ann', 'deletes the job', 'deleteWorkItem', ({ job }) => [job]),
  act('cat', 'lists all claims', 'listWorkClaims', ({ scope }) => [
    scope,
    { includeExpired: true, includeReleased: true },
  ]),
];

/** Nobody has the job, ann has it, or she had it and that has lapsed, as the offer to bob has. */
export type Start = 'free' | 'held' | 'lapsed';
export const STARTS: Start[] = ['free', 'held', 'lapsed'];

/** Makes the job, the offers and the claim, by the methods of a store. */
export function beginning(scope: Scope, start: Start): Omit<Act, 'by'>[] {
  const isLate = start === 'lapsed';
  const offer = (to: Other, expires_at: number | null): Omit<Act, 'by'> => ({
    name: `the offer to ${to}`,
    method: 'createHandoff',
    args: ({ job }) => [
      {
        ...{ ...scope, ...VISIBLE, work_item_id: job, summary: 'yours', created_at: T0 - LEASE },
        ...{ from_actor: ACTORS.ann, to_actor: ACTORS[to], expires_at },
      },
    ],
  });
  return [
    {
      name: 'the job',
      method: 'insertWorkItem',
      args: () => [{ ...scope, title: 'job', created_at: T0 - LEASE }],
    },
    offer('bob', isLate ? T0 : T0 + 2 * LEASE),
    offer('cat', null),
    ...(start === 'free' ? [] : [claims('ann', { claimed_at: isLate ? T0 - LEASE : T0 })]),
  ];
}

export const SCOPE = {
  tenant_id: 't',
  system_id: 's',
  workspace_id: '',
  collaboration_id: '',
  scope_id: 'x',
};
/** What the model makes of these gets the ids 1, 2 and 3. */
export const THINGS = { scope: SCOPE, job: 1, offers: { bob: 2, cat: 3 } };

const callOf = ({ name, method, args }: Omit<Act, 'by'>): Call => ({
  name,
  run(claim) {
    const operation = OPERATIONS[method] as (...given: unknown[]) => Operation<unknown>;
    return operation(...args({ ...THINGS, claim }));
  },
});

export interface JobState extends StoreState {
  /** Until when each agent may take the job for theirs, by what they were told. */
  holds: Partial<Record<Agent, number>>;
  /** The types of all events, where the end of the state is compared with that of a store. */
  log: readonly string[];
  fault: string | null;
}

export interface Job {
  start: Start;
  /** Who each caller is, and what it may do, a list for each of its calls. */
  callers: { by: Agent; plan: Act[][] }[];
  rules?: Rules;
  /** Whether a caller may stop in the midst of a call. */
  mayStop?: boolean;
  /** Whether time stands still and the state keeps all that ever was, as a store does. */
  isRecorded?: boolean;
}

function begin({ callers, start }: Job): JobState {
  const first = beginning(SCOPE, start).map((made) => [callOf(made)]);
  let state: StoreState = {
    now: T0,
    tables: {},
    holder: null,
    callers: [callerWith(first)],
    nextId: 1,
    news: [],
  };
  while (state.callers[0].plan.length > 0) {
    state = advance(state, 0, state.callers[0].plan[0][0], TODAY)!;
  }
  const { claim } = state.callers[0];
  return {
    ...state,
    news: [],
    callers: callers.map(({ by, plan }) =>
      callerWith(plan.map((acts) => acts.map(callOf)), by === 'ann' ? claim : 0),
    ),
    holds: start === 'held' ? { ann: T0 + LEASE } : {},
    log: [],
    fault: null,
  };
}

const isOpen = (row: Row | undefined): boolean =>
  row?.status === 'active' || row?.status === 'pending';

/** What the agents may believe after one of them was given an answer. */
function believed(holds: JobState['holds'], by: Agent, answer: unknown, claimed?: Row) {
  const { status, claim_token: token, expires_at: until } = (answer ?? {}) as Partial<Row>;
  const { [by]: _own, ...others } = holds;
  if (token !== undefined) {
    return status === 'active' ? { ...others, [by]: until as number } : others;
  }
  if (status !== 'accepted') return holds;
  const { ann: _given, ...rest }: JobState['holds'] = others;
  return { ...rest, [by]: claimed!.expires_at as number };
}

function faultIn({ news, tables, holds, now: time }: JobState, answer: unknown): string | null {
  if (typeof answer === 'string' && answer.includes(': ')) return `a call fails with ${answer}`;
  const again = news.find(({ type, was }) => was && /claim|handoff/.test(type) && !isOpen(was));
  if (again) return `${again.type} of one that was ${again.was!.status}`;
  const { actor: holder, status, expires_at: end } = (tables[CLAIMS]?.at(-1) ?? {}) as Partial<Row>;
  for (const [agent, until] of Object.entries(holds)) {
    const isTheirs = (holder as ActorRef | undefined)?.actor_id === agent && status === 'active';
    if (until > time && (!isTheirs || (end as number) < until)) {
      return `${agent} was told that the job is theirs, and it is not`;
    }
  }
  return null;
}

/** When something lapses next. */
function nextLapse({ now: time, tables }: StoreState): number | null {
  const rows = [...(tables[CLAIMS] ?? []), ...(tables[HANDOFFS] ?? [])].filter(isOpen);
  const ends = rows.map(({ expires_at: end }) => end as number | null);
  const later = ends.filter((end) => end !== null && end > time) as number[];
  return later.length > 0 ? Math.min(...later) : null;
}

/**
 * The same state without what makes no difference to any later call: how late it is, how often a
 * row was written, and claims that have ended. Not while somebody is in the midst of a call.
 */
function plain(state: JobState): JobState {
  if (state.callers.some(({ doing }) => doing)) return state;
  const { now: time, tables, callers, holds } = state;
  const later = (at: number): number => T0 + Math.max(0, at - time);
  const simple = (row: Row): Row => ({
    id: row.id,
    work_item_id: row.work_item_id,
    status: row.status,
    expires_at: isOpen(row) && row.expires_at !== null ? later(row.expires_at as number) : null,
    version: 1,
  });
  const claimed = tables[CLAIMS]?.at(-1);
  const id = THINGS.offers.cat + 1;
  return {
    ...state,
    now: T0,
    nextId: id + 1,
    news: [],
    tables: {
      work_items: tables.work_items,
      [HANDOFFS]: tables[HANDOFFS].map((row) => ({
        ...{ ...SCOPE, ...simple(row) },
        ...{ from_actor: row.from_actor, to_actor: row.to_actor },
      })),
      [CLAIMS]: claimed
        ? [{ ...SCOPE, ...simple(claimed), id, actor: claimed.actor, claim_token: '' }]
        : [],
    },
    callers: callers.map((one) => ({
      ...one,
      told: [],
      claim: isOpen(claimed) && one.claim === claimed!.id ? id : 0,
    })),
    holds: Object.fromEntries(
      Object.entries(holds)
        .filter(([, until]) => until > time)
        .map(([agent, until]) => [agent, later(until)]),
    ),
  };
}

export function jobModel(job: Job): Model<JobState> {
  const { rules = TODAY, mayStop = false, isRecorded = false } = job;
  const simplified = isRecorded ? (state: JobState) => state : plain;

  function steps(state: JobState): Step<JobState>[] {
    const found: Step<JobState>[] = [];
    function add(name: string, next: StoreState, place?: number): void {
      let { holds } = state;
      let answer: unknown = null;
      if (place !== undefined && next.callers[place].plan !== state.callers[place].plan) {
        answer = next.callers[place].told.at(-1);
        holds = believed(holds, job.callers[place].by, answer, next.tables[CLAIMS]?.at(-1));
      }
      const log = isRecorded ? [...state.log, ...next.news.map(({ type }) => type)] : [];
      const reached = { ...next, holds, log, fault: null };
      const fault = isRecorded ? null : faultIn(reached, answer);
      found.push({ name, to: { ...simplified(reached), fault } });
    }
    state.callers.forEach(({ plan, doing }, place) => {
      for (const call of doing ? [doing.call] : (plan[0] ?? [])) {
        const next = advance(state, place, call, rules);
        if (next) add(doing ? `${call.name}, next` : call.name, next, place);
      }
      if (doing && mayStop) add(`${doing.call.name}, but stops`, stop(state, place), place);
    });
    const lapse = isRecorded ? null : nextLapse(state);
    if (lapse !== null) add('time passes', { ...state, news: [], now: lapse });
    return found;
  }

  return {
    starts: [simplified(begin(job))],
    steps,
    wrong: ({ fault }) => fault,
    isEnd: ({ callers }) => callers.every(({ plan }) => plan.length === 0),
  };
}
