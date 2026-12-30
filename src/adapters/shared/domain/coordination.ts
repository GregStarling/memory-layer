import type {
  ActorRef,
  HandoffQuery,
  HandoffRecord,
  NewHandoffInput,
  NewWorkClaimInput,
  WorkClaim,
  WorkClaimQuery,
  WorkItemPatch,
} from '../../../contracts/coordination.js';
import { ConflictError } from '../../../contracts/errors.js';
import {
  normalizeScope,
  type MemoryScope,
  type ScopeLevel,
} from '../../../contracts/identity.js';
import type {
  NewWorkItem,
  TimeRange,
  WorkItem,
  WorkItemRange,
} from '../../../contracts/types.js';
import { normalizeHandoffAt, normalizeWorkClaimAt } from '../../../core/temporal.js';
import {
  assertActorRef,
  assertMemoryVisibilityClass,
  nowSeconds,
  validateNewWorkItem,
  validateTimeRange,
} from '../../../core/validation.js';
import { boundedLimit, wholeText, dateOf } from '../input.js';
import { add, change, existing, SCOPE_COLUMNS } from './rows.js';
import { find, insert, record, remove, select } from './port.js';
import type { Operation, Table, Test, Where } from './port.js';

export const WORK_ITEMS: Table<WorkItem> = {
  name: 'work_items',
  order: 'created_at',
  columns: {
    id: 'number',
    session_id: 'text',
    ...SCOPE_COLUMNS,
    kind: 'text',
    title: 'text',
    detail: 'text',
    status: 'text',
    visibility_class: 'text',
    source_working_memory_id: 'number',
    version: 'number',
    created_at: 'number',
    updated_at: 'number',
  },
};

/** For each work item the claim that holds it, or held it last. */
const CLAIMS: Table<WorkClaim> = {
  name: 'work_claims_current',
  order: 'claimed_at',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    work_item_id: 'number',
    actor: 'actor',
    session_id: 'text',
    claim_token: 'text',
    status: 'text',
    claimed_at: 'number',
    expires_at: 'number',
    released_at: 'number',
    release_reason: 'text',
    source_event_id: 'text',
    visibility_class: 'text',
    version: 'number',
  },
};

/** The claims before those. */
export const PAST_CLAIMS: Table<WorkClaim> = { ...CLAIMS, name: 'work_claims_history' };

export const HANDOFFS: Table<HandoffRecord> = {
  name: 'handoff_records',
  order: 'created_at',
  columns: {
    id: 'number',
    ...SCOPE_COLUMNS,
    work_item_id: 'number',
    from_actor: 'actor',
    to_actor: 'actor',
    session_id: 'text',
    summary: 'text',
    context_bundle_ref: 'text',
    status: 'text',
    created_at: 'number',
    accepted_at: 'number',
    rejected_at: 'number',
    canceled_at: 'number',
    expires_at: 'number',
    decision_reason: 'text',
    source_event_id: 'text',
    visibility_class: 'text',
    version: 'number',
  },
};

type Actor = Pick<ActorRef, 'actor_kind' | 'actor_id'>;

const DEFAULT_LEASE = 300;

const isSameActor = (left: Actor, right: Actor): boolean =>
  left.actor_kind === right.actor_kind && left.actor_id === right.actor_id;

const isOpen: Test = ['status', '<>', 'done'];
const isActive: Test = ['status', '=', 'active'];
const isPending: Test = ['status', '=', 'pending'];

export function createdIn(range: WorkItemRange): Test[] {
  validateTimeRange(range);
  const { start_at: start, end_at: end, status } = range;
  return [
    ...(status ? [['status', '=', status] as const] : []),
    ...(start == null ? [] : [['created_at', '>=', start] as const]),
    ...(end == null ? [] : [['created_at', '<=', end] as const]),
  ];
}

const atMost = <T>(rows: T[], limit?: number): T[] =>
  limit === undefined ? rows : rows.slice(0, boundedLimit(limit));

function* listClaims(where: Where, query: WorkClaimQuery = {}): Operation<WorkClaim[]> {
  const { includeExpired, includeReleased, sessionId, visibilityClass, actor, limit } = query;
  const current = yield* select(CLAIMS, where);
  const past = includeExpired || includeReleased ? yield* select(PAST_CLAIMS, where) : [];
  // One that is displaced between the two reads is in both.
  const claims = [...new Map([...past, ...current].map((claim) => [claim.id, claim])).values()];
  const now = nowSeconds();
  const found = claims
    .map((claim) => normalizeWorkClaimAt(claim, now))
    .filter(
      (claim) =>
        (includeExpired || claim.status !== 'expired') &&
        (includeReleased || claim.status !== 'released') &&
        (!sessionId || claim.session_id === sessionId) &&
        (!visibilityClass || claim.visibility_class === visibilityClass) &&
        (!actor || isSameActor(claim.actor, actor)),
    )
    .sort((a, b) => b.claimed_at - a.claimed_at || b.id - a.id);
  return atMost(found, limit);
}

function* listHandoffs(where: Where, query: HandoffQuery = {}): Operation<HandoffRecord[]> {
  const { sessionId, statuses, actor, direction = 'all', limit } = query;
  const now = nowSeconds();
  const found = (yield* select(HANDOFFS, where, { newest: true }))
    .map((handoff) => normalizeHandoffAt(handoff, now))
    .filter(
      (handoff) =>
        (!sessionId || handoff.session_id === sessionId) &&
        (!statuses || statuses.includes(handoff.status)) &&
        (!actor ||
          (direction !== 'outbound' && isSameActor(handoff.to_actor, actor)) ||
          (direction !== 'inbound' && isSameActor(handoff.from_actor, actor))),
    );
  return atMost(found, limit);
}

/** The claims, handoffs and work items as they are now. A lapsed one reads as expired, which writes nothing. */
export const coordinationReads = {
  getWorkItemById: (id: number) => find(WORK_ITEMS, { id }),
  getExistingWorkItemIds: (ids: number[]) => existing(WORK_ITEMS, ids),

  getActiveWorkItems: (scope: MemoryScope) => select(WORK_ITEMS, { scope, tests: [isOpen] }),

  getActiveWorkItemsCrossScope: (scope: MemoryScope, level: ScopeLevel) =>
    select(WORK_ITEMS, { scope, level, tests: [isOpen] }),

  getWorkItemsByTimeRange: (scope: MemoryScope, range: WorkItemRange) =>
    select(WORK_ITEMS, { scope, tests: createdIn(range) }),

  getWorkItemsByTimeRangeCrossScope: (scope: MemoryScope, level: ScopeLevel, range: TimeRange) =>
    select(WORK_ITEMS, { scope, level, tests: createdIn(range) }),

  *getWorkClaimById(id: number): Operation<WorkClaim | null> {
    const claim = (yield* find(CLAIMS, { id })) ?? (yield* find(PAST_CLAIMS, { id }));
    return claim && normalizeWorkClaimAt(claim, nowSeconds());
  },

  getActiveWorkClaim,

  listWorkClaims: (scope: MemoryScope, query?: WorkClaimQuery) => listClaims({ scope }, query),

  listWorkClaimsCrossScope: (scope: MemoryScope, level: ScopeLevel, query?: WorkClaimQuery) =>
    listClaims({ scope, level }, query),

  *getHandoffById(id: number): Operation<HandoffRecord | null> {
    const handoff = yield* find(HANDOFFS, { id });
    return handoff && normalizeHandoffAt(handoff, nowSeconds());
  },

  listHandoffs: (scope: MemoryScope, query?: HandoffQuery) => listHandoffs({ scope }, query),

  listHandoffsCrossScope: (scope: MemoryScope, level: ScopeLevel, query?: HandoffQuery) =>
    listHandoffs({ scope, level }, query),
};

function getActiveWorkClaim(workItemId: number): Operation<WorkClaim | null> {
  const isLive: Test = ['expires_at', '>', nowSeconds()];
  return find(CLAIMS, { tests: [['work_item_id', '=', workItemId], isActive, isLive] });
}

const expireClaim = (claim: WorkClaim, at: number): Operation<WorkClaim> =>
  change(
    CLAIMS,
    claim,
    { status: 'expired', released_at: claim.expires_at, release_reason: 'expired' },
    { type: 'work_claim.expired', at },
  );

const releaseClaim = (
  claim: WorkClaim,
  reason: string | null,
  at: number,
): Operation<WorkClaim> =>
  change(
    CLAIMS,
    claim,
    { status: 'released', released_at: at, release_reason: reason },
    { type: 'work_claim.released', at },
  );

const extendClaim = (claim: WorkClaim, seconds: number, at: number): Operation<WorkClaim> =>
  change(
    CLAIMS,
    claim,
    { expires_at: claim.expires_at + seconds },
    { type: 'work_claim.renewed', at },
  );

/**
 * Lets the actor do something with a claim it holds. One that has lapsed is expired instead, and
 * one that another has displaced is gone, which gives null.
 */
function* withClaim(
  id: number,
  actor: ActorRef,
  act: (claim: WorkClaim, now: number) => Operation<WorkClaim>,
): Operation<WorkClaim | null> {
  assertActorRef(actor);
  const claim = yield* find(CLAIMS, { id }, { lock: true });
  if (!claim) return null;
  if (!isSameActor(claim.actor, actor)) {
    throw new ConflictError(`Claim ${id} is owned by another actor`);
  }
  if (claim.status !== 'active') throw new ConflictError(`Claim ${id} is no longer active`);
  const now = nowSeconds();
  return yield* claim.expires_at > now ? act(claim, now) : expireClaim(claim, now);
}

function* claimWorkItem(input: NewWorkClaimInput): Operation<WorkClaim> {
  const { work_item_id: workItemId, actor, lease_seconds: lease = DEFAULT_LEASE } = input;
  assertActorRef(actor);
  const item = yield* find(WORK_ITEMS, { id: workItemId }, { lock: true });
  if (!item) throw new ConflictError(`Work item ${workItemId} does not exist`);
  if (item.status === 'done') throw new ConflictError(`Work item ${workItemId} is done`);
  const now = input.claimed_at ?? nowSeconds();
  const refuse = (): never => {
    throw new ConflictError(`Work item ${workItemId} is already claimed`);
  };
  let last = yield* find(CLAIMS, { tests: [['work_item_id', '=', workItemId]] }, { lock: true });
  if (last?.status === 'active') {
    if (last.expires_at > now) {
      if (!isSameActor(last.actor, actor)) refuse();
      return yield* extendClaim(last, lease, now);
    }
    last = yield* expireClaim(last, now);
  }
  if (last) {
    yield* insert(PAST_CLAIMS, last);
    yield* remove(CLAIMS, { id: last.id });
  }
  const claim = yield* add(
    CLAIMS,
    {
      ...normalizeScope(input),
      work_item_id: workItemId,
      actor,
      session_id: input.session_id ?? null,
      claim_token: `claim-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      status: 'active',
      claimed_at: now,
      expires_at: now + lease,
      released_at: null,
      release_reason: null,
      source_event_id: null,
      visibility_class: input.visibility_class,
      version: 1,
    },
    { type: 'work_claim.claimed', at: now },
  );
  return claim ?? refuse();
}

const expireHandoff = (
  handoff: HandoffRecord,
  by: ActorRef,
  at: number,
): Operation<HandoffRecord> =>
  change(
    HANDOFFS,
    handoff,
    { status: 'expired', decision_reason: 'expired' },
    { type: 'handoff.expired', at, by },
  );

/** Decides on a pending handoff. One that has lapsed is expired instead, which gives null. */
function* decide(
  id: number,
  actor: ActorRef,
  decision: 'accepted' | 'rejected' | 'canceled',
  reason: string | undefined,
  before?: (handoff: HandoffRecord) => Operation<unknown>,
): Operation<HandoffRecord | null> {
  assertActorRef(actor);
  const handoff = yield* find(HANDOFFS, { id }, { lock: true });
  if (!handoff) return null;
  if (decision === 'canceled' && !isSameActor(handoff.from_actor, actor)) {
    throw new ConflictError(`Handoff ${id} was created by another actor`);
  }
  if (decision !== 'canceled' && !isSameActor(handoff.to_actor, actor)) {
    throw new ConflictError(`Handoff ${id} is assigned to another actor`);
  }
  if (handoff.status !== 'pending')
    throw new ConflictError(`Handoff ${id} is no longer pending`);
  const now = nowSeconds();
  if (handoff.expires_at !== null && handoff.expires_at <= now) {
    yield* expireHandoff(handoff, actor, now);
    return null;
  }
  if (before) yield* before(handoff);
  return yield* change(
    HANDOFFS,
    handoff,
    { status: decision, [`${decision}_at`]: now, decision_reason: reason ?? null },
    { type: `handoff.${decision}`, at: now, by: actor },
  );
}

/** Gives the work item of a handoff from the one who holds it, if anybody does, to this actor. */
function* passOn(handoff: HandoffRecord, to: ActorRef): Operation<void> {
  const { work_item_id: workItemId, from_actor: from } = handoff;
  const held = yield* getActiveWorkClaim(workItemId);
  if (held) {
    if (!isSameActor(held.actor, from)) {
      throw new ConflictError(`Work item ${workItemId} has another active owner`);
    }
    yield* releaseClaim(held, 'handoff_accepted', nowSeconds());
  }
  yield* claimWorkItem({
    ...normalizeScope(handoff),
    work_item_id: workItemId,
    actor: to,
    session_id: handoff.session_id,
    visibility_class: handoff.visibility_class,
  });
}

/** Each of these is one transaction. */
export const coordinationWrites = {
  *insertWorkItem(input: NewWorkItem): Operation<WorkItem> {
    const kind = input.kind ?? 'objective';
    const scope = validateNewWorkItem({ ...input, kind });
    wholeText(input.title, 'title');
    const at = dateOf(input.created_at);
    const item = yield* add(
      WORK_ITEMS,
      {
        ...scope,
        kind,
        session_id: input.session_id ?? null,
        title: input.title,
        detail: input.detail ?? null,
        status: input.status ?? 'open',
        visibility_class: input.visibility_class ?? 'private',
        source_working_memory_id: input.source_working_memory_id ?? null,
        version: 1,
        created_at: at,
        updated_at: at,
      },
      { type: 'work_item.created', at },
    );
    return item!;
  },

  *updateWorkItemStatus(id: number, status: WorkItem['status']): Operation<void> {
    const item = yield* find(WORK_ITEMS, { id }, { lock: true });
    if (!item) return;
    const at = nowSeconds();
    const patch = { status, updated_at: at };
    yield* change(WORK_ITEMS, item, patch, {
      type: 'work_item.status_changed',
      patch,
      at,
    });
  },

  *updateWorkItem(
    id: number,
    patch: WorkItemPatch,
    options?: { expectedVersion?: number },
  ): Operation<WorkItem | null> {
    if (patch.title != null) wholeText(patch.title, 'title');
    if (patch.visibility_class != null) assertMemoryVisibilityClass(patch.visibility_class);
    const item = yield* find(WORK_ITEMS, { id }, { lock: true });
    if (!item) return null;
    const expectedVersion = options?.expectedVersion ?? item.version;
    if (item.version !== expectedVersion) {
      throw new ConflictError(
        `Work item ${id} version mismatch (expected version ${expectedVersion}; the item was modified concurrently)`,
      );
    }
    const { title, detail, status, visibility_class: visibility } = patch;
    const isOnlyShown = [title, detail, status].every((value) => value === undefined);
    const at = nowSeconds();
    return yield* change(
      WORK_ITEMS,
      item,
      {
        title: title ?? item.title,
        detail: detail === undefined ? item.detail : detail,
        status: status ?? item.status,
        visibility_class: visibility ?? item.visibility_class,
        updated_at: at,
      },
      {
        type:
          visibility !== undefined && isOnlyShown
            ? 'work_item.visibility_changed'
            : 'work_item.updated',
        patch,
        at,
      },
    );
  },

  *deleteWorkItem(id: number): Operation<void> {
    const item = yield* find(WORK_ITEMS, { id }, { lock: true });
    if (!item) return;
    const at = nowSeconds();
    const ofItem: Where = { tests: [['work_item_id', '=', id]] };
    for (const before of yield* select(CLAIMS, ofItem)) {
      yield* remove(CLAIMS, { id: before.id });
      yield* record({ type: 'work_claim.deleted', before, at });
    }
    for (const before of yield* select(HANDOFFS, ofItem)) {
      yield* remove(HANDOFFS, { id: before.id });
      yield* record({ type: 'handoff.deleted', before, at });
    }
    yield* remove(WORK_ITEMS, { id });
    yield* record({ type: 'work_item.deleted', before: item, at });
  },

  claimWorkItem,

  /** Null if it has lapsed. */
  *renewWorkClaim(
    id: number,
    actor: ActorRef,
    leaseSeconds = DEFAULT_LEASE,
  ): Operation<WorkClaim | null> {
    const claim = yield* withClaim(id, actor, (held, now) =>
      extendClaim(held, leaseSeconds, now),
    );
    return claim?.status === 'active' ? claim : null;
  },

  /** One that has lapsed comes back as expired: a claim that has ended stays as it ended. */
  releaseWorkClaim: (id: number, actor: ActorRef, reason?: string) =>
    withClaim(id, actor, (claim, now) => releaseClaim(claim, reason ?? null, now)),

  *expireStaleClaims(scope: MemoryScope, now: number): Operation<number[]> {
    const hasLapsed: Test = ['expires_at', '<=', now];
    const lapsed = yield* select(
      CLAIMS,
      { scope, tests: [isActive, hasLapsed] },
      { lock: true },
    );
    for (const claim of lapsed) yield* expireClaim(claim, now);
    return lapsed.map(({ id }) => id);
  },

  *createHandoff(input: NewHandoffInput): Operation<HandoffRecord> {
    const { from_actor: from, to_actor: to } = input;
    assertActorRef(from, 'from_actor');
    assertActorRef(to, 'to_actor');
    const at = dateOf(input.created_at);
    const handoff = yield* add(
      HANDOFFS,
      {
        ...normalizeScope(input),
        work_item_id: input.work_item_id,
        from_actor: from,
        to_actor: to,
        session_id: input.session_id ?? null,
        summary: input.summary,
        context_bundle_ref: input.context_bundle_ref ?? null,
        status: 'pending',
        created_at: at,
        accepted_at: null,
        rejected_at: null,
        canceled_at: null,
        expires_at: input.expires_at ?? null,
        decision_reason: null,
        source_event_id: null,
        visibility_class: input.visibility_class,
        version: 1,
      },
      { type: 'handoff.created', at, by: from },
    );
    return handoff!;
  },

  acceptHandoff: (id: number, actor: ActorRef, reason?: string) =>
    decide(id, actor, 'accepted', reason, (handoff) => passOn(handoff, actor)),

  rejectHandoff: (id: number, actor: ActorRef, reason?: string) =>
    decide(id, actor, 'rejected', reason),

  cancelHandoff: (id: number, actor: ActorRef, reason?: string) =>
    decide(id, actor, 'canceled', reason),

  *expireStaleHandoffs(scope: MemoryScope, now: number): Operation<number[]> {
    const hasLapsed: Test = ['expires_at', '<=', now];
    const lapsed = yield* select(
      HANDOFFS,
      { scope, tests: [isPending, hasLapsed] },
      { lock: true },
    );
    for (const handoff of lapsed) yield* expireHandoff(handoff, handoff.to_actor, now);
    return lapsed.map(({ id }) => id);
  },
};
