/** The state that a list of events leaves behind: a second way to read the past, to compare with. */
import { byCreatedAtThenId } from '../../adapters/shared/index.js';
import { applyEvent, REPLAYED_KINDS, type Images } from '../../adapters/shared/recorder.js';
import { compareTemporalIds, type MemoryEventRecord, type SessionStateProjection, type TemporalId } from '../../contracts/temporal.js';
import { normalizeHandoffAt, normalizeWorkClaimAt, type PastState } from '../../core/temporal.js';

export interface FoldedState extends PastState {
  /** What hosts stored, or a version before 6.0.0. */
  sessionStates: SessionStateProjection[];
  watermarkEventId: TemporalId | null;
}

const byUpdatedAtThenId = (
  a: { updated_at: number; id: number },
  b: { updated_at: number; id: number },
): number => a.updated_at - b.updated_at || a.id - b.id;

export function foldTemporalState(
  events: MemoryEventRecord[],
  { sessionId }: { sessionId?: string } = {},
): FoldedState {
  const images = new Map<string, Images>(REPLAYED_KINDS.map((kind) => [kind, new Map()]));
  for (const event of [...events].sort((a, b) => compareTemporalIds(a.event_id, b.event_id))) {
    const ofKind = images.get(event.entity_kind);
    if (ofKind) applyEvent(ofKind, event);
  }
  const all = <K extends keyof FoldedState>(kind: (typeof REPLAYED_KINDS)[number]): FoldedState[K] =>
    [...images.get(kind)!.values()] as unknown as FoldedState[K];
  const ofSession = (item: { session_id: string | null }): boolean => !sessionId || item.session_id === sessionId;
  return {
    turns: all<'turns'>('turn').filter(ofSession).sort(byCreatedAtThenId),
    workingMemory: all<'workingMemory'>('working_memory').filter(ofSession).sort(byCreatedAtThenId),
    knowledge: all<'knowledge'>('knowledge_memory').sort(byCreatedAtThenId),
    workItems: all<'workItems'>('work_item')
      .filter((item) => item.session_id == null || ofSession(item))
      .sort(byUpdatedAtThenId),
    workClaims: all<'workClaims'>('work_claim').sort((a, b) => a.claimed_at - b.claimed_at || a.id - b.id),
    handoffs: all<'handoffs'>('handoff').sort(byCreatedAtThenId),
    associations: all<'associations'>('association').sort(byCreatedAtThenId),
    playbooks: all<'playbooks'>('playbook')
      .map((playbook) => ({ ...playbook, revision_count: playbook.revision_count ?? 0 }))
      .sort(byUpdatedAtThenId),
    sessionStates: all<'sessionStates'>('session_state')
      .filter(ofSession)
      .sort((a, b) => a.updatedAt - b.updatedAt),
    watermarkEventId: events.at(-1)?.event_id ?? null,
  };
}

export function normalizeReplayedTemporalState(state: FoldedState, asOf: number): FoldedState {
  return {
    ...state,
    workClaims: state.workClaims.map((claim) => normalizeWorkClaimAt(claim, asOf)),
    handoffs: state.handoffs.map((handoff) => normalizeHandoffAt(handoff, asOf)),
  };
}
