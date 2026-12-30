import type { Batch, BeliefEvent } from '../../contracts/belief.js';
import type { ActorRef } from '../../contracts/coordination.js';
import { normalizeScope, type MemoryScope } from '../../contracts/identity.js';
import type {
  MemoryEventEntityKind,
  MemoryEventRecord,
  MemoryEventType,
  NewMemoryEventRecord,
  ResolvedCut,
  TemporalId,
} from '../../contracts/temporal.js';

/** The kinds whose past is rebuilt from their events. Events of the others are only an audit. */
export const REPLAYED_KINDS = [
  'turn',
  'working_memory',
  'knowledge_memory',
  'work_item',
  'work_claim',
  'handoff',
  'association',
  'playbook',
  'session_state',
] as const satisfies readonly MemoryEventEntityKind[];

/** The fields of a stored row that its events repeat. */
interface Recorded extends MemoryScope {
  id?: number | string;
  session_id?: string | null;
  source_session_id?: string | null;
  actor?: string | ActorRef;
}

/** One change of one thing. */
export interface Change {
  type: MemoryEventType;
  /** The thing before the change, unless the change made it. */
  before?: object;
  /** The thing after the change, unless the change removed it. */
  after?: object;
  at: number;
  /** Who did it, when that is not the actor of the thing itself. */
  by?: ActorRef;
  /** Whose and which thing it is, when the thing does not say so itself. */
  owner?: { scope: MemoryScope; id: string };
  patch?: object;
  refs?: object;
}

function kindOf(type: MemoryEventType): MemoryEventEntityKind {
  if (type === 'playbook.revised') return 'playbook_revision';
  const noun = type.slice(0, type.indexOf('.'));
  return noun === 'knowledge' ? 'knowledge_memory' : (noun as MemoryEventEntityKind);
}

/** The `causation_id` of every event of a change, by the last event before it. */
export const madeAfter = (last: TemporalId | number): string => `after:${last}`;

type Cause = Pick<NewMemoryEventRecord, 'causation_id'>;

/** That event, or null for an event that no store marked. */
export function changeAfter({ causation_id: mark }: Cause): number | null {
  return mark != null && /^after:[0-9]+$/.test(mark) ? Number(mark.slice(6)) : null;
}

/** The cause that a host gives. A mark is not one: only the store knows what it writes at once. */
export const givenCause = (event: Cause): string | null =>
  changeAfter(event) === null ? (event.causation_id ?? null) : null;

/**
 * SQL for the id of the last event of a tenant up to an event of anybody's. It reads nothing that
 * others wrote, so it looks for the time of it by halves: the events of a tenant have their times
 * in the order of their ids. Those of versions that kept no time are looked up by themselves.
 */
export function lastUpTo(tenant: string, event: string): string {
  const lastOf = (when: string) => `(
    SELECT event_id FROM memory_event_log
    WHERE tenant_id = ${tenant} AND recorded_at ${when} AND event_id <= ${event}
    ORDER BY recorded_at DESC, event_id DESC LIMIT 1
  )`;
  return `(
    WITH RECURSIVE span (low, step) AS (
      SELECT CAST(0 AS BIGINT), CAST(1099511627776 AS BIGINT)
      UNION ALL
      SELECT CASE WHEN (
        SELECT event_id FROM memory_event_log
        WHERE tenant_id = ${tenant} AND recorded_at >= low + step
        ORDER BY recorded_at, event_id LIMIT 1
      ) <= ${event} THEN low + step ELSE low END, step / 2 FROM span WHERE step > 0
    )
    SELECT MAX(id) FROM (
      SELECT ${lastOf('IS NULL')} AS id UNION ALL SELECT ${lastOf('= (SELECT MAX(low) FROM span)')}
    ) AS found
  )`;
}

/** What tells in which change an event lies. */
export interface PlacedEvent extends Pick<MemoryEventRecord, 'causation_id' | 'entity_kind'> {
  event_id: TemporalId | number;
}

/** The cut after the change that the first of these events of a tenant, in order, is part of. */
export function wholeChange(events: Iterable<PlacedEvent>): ResolvedCut {
  let first: PlacedEvent | undefined;
  let end: PlacedEvent | undefined;
  let isSplit = false;
  for (const event of events) {
    const before = changeAfter(event);
    if (!first) first = end = event;
    else if (first.causation_id === null || event.causation_id === null) {
      // Before events were marked, a commit of beliefs came right before its facts.
      const isOld = first.causation_id === event.causation_id;
      isSplit = isOld && first.entity_kind === 'belief' && event.entity_kind === 'knowledge_memory';
      break;
    } else if (before !== null) {
      if (before >= Number(first.event_id)) break;
      // One with a cause of its own may have been written in the midst of the change.
      end = event;
    }
  }
  return {
    eventId: end ? String(end.event_id) : null,
    closed: true,
    exact: !isSplit,
    ...(isSplit && { reason: 'the version that wrote here did not mark its changes' }),
  };
}

/** The event that tells of a change. */
export function record(change: Change): NewMemoryEventRecord {
  const { type, before, after, at, owner, patch, refs } = change;
  const thing = (owner ? normalizeScope(owner.scope) : (after ?? before)) as Recorded;
  // Who removed a thing is not known from the thing.
  const actor = change.by ?? (after && thing.actor);
  const parts = Object.entries({ before, after, patch, refs }).filter(([, part]) => part);
  return {
    ...normalizeScope(thing),
    session_id: thing.session_id ?? thing.source_session_id ?? null,
    ...(typeof actor === 'object'
      ? {
          actor_id: actor.actor_id,
          actor_kind: actor.actor_kind,
          actor_system_id: actor.system_id,
          actor_display_name: actor.display_name,
          actor_metadata: actor.metadata,
        }
      : { actor_id: actor }),
    entity_kind: kindOf(type),
    entity_id: owner?.id ?? String(thing.id ?? thing.session_id),
    event_type: type,
    payload: Object.fromEntries(parts),
    created_at: at,
  };
}

/** Copy a batch row, translating only its temporary references to the ids assigned by the store. */
export const withIds = <K extends string>(ids: ReadonlyMap<number, number>, keys: K[], fields?: object) =>
  <T extends Record<K, number | null>>(row: T): T => {
    const copy = { ...row, ...fields };
    for (const key of keys) {
      const id = row[key];
      if (id !== null) copy[key] = (ids.get(id) ?? id) as T[K];
    }
    return copy;
  };

/** The one event of a commit of belief rows, written before those of its facts. */
export function beliefRecord(
  scope: MemoryScope,
  batch: Batch,
  ids: ReadonlyMap<number, number>,
  at: number,
): NewMemoryEventRecord {
  const stored = (id: number): number => ids.get(id) ?? id;
  const rulings = (batch.rulings ?? []).map((row) => stored(row.ruling_id));
  const { before = [], settled = [] } = batch;
  const standings = (batch.standings ?? []).map(withIds(ids, ['witness']));
  const first =
    rulings[0] ??
    batch.supports?.[0]?.support_id ??
    batch.nodes?.[0]?.node_id ??
    batch.receipts?.[0]?.receipt_id ??
    settled[0] ??
    standings[0]?.node_id ??
    0;
  return {
    ...normalizeScope(scope),
    entity_kind: 'belief',
    entity_id: String(stored(first)),
    event_type: rulings.length > 0 ? 'belief.ruled' : 'belief.recorded',
    payload: { rulings, standings, before, settled } satisfies BeliefEvent['payload'],
    created_at: at,
  };
}

/** Things by entity id, each as the last event that showed it left it. */
export type Images = Map<string, Record<string, unknown>>;

const isRemoval = (type: string): boolean =>
  type.endsWith('.deleted') || type === 'knowledge_candidate.expired';

/**
 * Brings the images up to date with the next event. One that neither shows the thing after
 * it nor removes it changes nothing: a host may write events with any payload, even none.
 */
export function applyEvent(images: Images, event: MemoryEventRecord): void {
  const after = event.payload?.after;
  if (after) images.set(event.entity_id, after as Record<string, unknown>);
  else if (isRemoval(event.event_type)) images.delete(event.entity_id);
}

/** The images in the order of `listEntitiesAt`: by entity id as text. */
export function inIdOrder(images: Images): Record<string, unknown>[] {
  return [...images].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, image]) => image);
}
