import { normalizeScope, type ScopeLevel } from '../../contracts/identity.js';
import { ValidationError } from '../../contracts/errors.js';
import { DEFAULT_CONTEXT_POLICY } from '../../contracts/policy.js';
import type { MemoryContext } from '../context.js';
import type { SessionBootstrap } from '../formatter.js';
import type { Profile } from '../../contracts/profile.js';
import type { CompactionLog, ContextMonitor, KnowledgeMemory } from '../../contracts/types.js';
import type {
  MemoryEventEntityKind,
  MemoryEventQuery,
  MemoryEventRecord,
  TemporalId,
  TemporalIdInput,
  TemporalStateDiff,
  TemporalStateSnapshot,
  TimelineResult,
} from '../../contracts/temporal.js';
import type { TemporalQueryOptions, FactsAtResult } from '../../contracts/temporal-query.js';
import { buildProfileFromKnowledge } from '../profile.js';
import { isNearby } from '../retrieval.js';
import { eventsUpTo, factsAt, isCounted, isStanding, resolvePast } from '../temporal.js';
import { delay } from '../manager-support.js';
import { lastRulingId } from '../readable.js';
import type { CapabilityContext, ReplayedContextResult } from './context.js';
import type { ContextQueryOptions, KnowledgeChangeResult } from '../manager-types.js';
import { nowSeconds } from '../validation.js';

type EventFilter = Pick<MemoryEventQuery, 'sessionId' | 'entityKind' | 'entityId'>;

function eventFilter(options?: EventFilter): EventFilter {
  return {
    sessionId: options?.sessionId,
    entityKind: options?.entityKind,
    entityId: options?.entityId,
  };
}

/**
 * Temporal namespace (Phase 6.2): point-in-time state reconstruction, the
 * event timeline, diffs, change feeds, snapshots, and monitor/compaction
 * observability reads.
 */
export interface TemporalCapability {
  getContextAt(
    asOf: number,
    relevanceQuery?: string,
    options?: ContextQueryOptions,
  ): Promise<MemoryContext>;
  getStateAt(
    asOf: number,
    options?: ContextQueryOptions & { relevanceQuery?: string },
  ): Promise<TemporalStateSnapshot<MemoryContext>>;
  getTimeline(options?: MemoryEventQuery): Promise<TimelineResult>;
  diffState(
    from: number,
    to: number,
    options?: EventFilter & { maxEvents?: number },
  ): Promise<TemporalStateDiff>;
  listMemoryEvents(options?: MemoryEventQuery): Promise<TimelineResult>;
  getSessionBootstrapAt(
    asOf: number,
    relevanceQuery?: string,
    options?: ContextQueryOptions,
  ): Promise<SessionBootstrap>;
  captureSnapshot(
    relevanceQuery?: string,
    options?: ContextQueryOptions,
  ): Promise<{
    bootstrap: SessionBootstrap;
    context: MemoryContext;
    frozenAt: number;
    watermarkEventId: string | null;
    profile: Profile | null;
  }>;
  streamChanges(options?: EventFilter & {
    cursor?: TemporalIdInput;
    pollIntervalMs?: number;
    signal?: AbortSignal;
  }): AsyncIterable<MemoryEventRecord>;
  resolveChangeStreamCursor(cursor?: TemporalIdInput): Promise<TemporalId>;
  listKnowledgeChanges(
    options?: Parameters<CapabilityContext['listKnowledgeChangesInternal']>[0],
  ): Promise<KnowledgeChangeResult>;
  pollForChanges(since: Date, options?: { scopeLevel?: ScopeLevel }): Promise<KnowledgeMemory[]>;
  getFactsAt(
    timestamp: number,
    options?: Partial<Omit<TemporalQueryOptions, 'timestamp' | 'scope'>>,
  ): Promise<FactsAtResult>;
  /** The last ruling in the store. A snapshot from before it may show what was taken back. @experimental */
  getLastRulingId(): Promise<number>;
  getContextMonitor(): Promise<ContextMonitor | null>;
  getRecentCompactionLogs(limit?: number): Promise<CompactionLog[]>;
}

export function createTemporalCapability(ctx: CapabilityContext): TemporalCapability {
  const {
    asyncAdapter: adapter,
    config,
    buildReplayedContext: replay,
    getContextInternal,
    collectKnowledgeForProfile,
    buildSessionBootstrapPayload: bootstrap,
    resolveChangeStreamCursorInternal: resolveCursor,
    listKnowledgeChangesInternal: listChanges,
  } = ctx;

  const timeline = (query?: MemoryEventQuery) => adapter.listMemoryEvents(config.scope, query);

  function bootstrapOf({ context, state }: ReplayedContextResult, at: number) {
    const profile = {
      ...buildProfileFromKnowledge(state.knowledge.filter(isStanding)),
      generatedAt: at,
    };
    return { bootstrap: bootstrap(context, profile), profile };
  }

  return {
    async getContextAt(asOf, relevanceQuery, options) {
      return (await replay(asOf, relevanceQuery, options)).context;
    },

    getLastRulingId: () => lastRulingId(adapter, config.scope),

    async getStateAt(asOf, options) {
      const { context, state, ...past } = await replay(
        asOf,
        options?.relevanceQuery,
        options,
      );
      return {
        asOf,
        ...past,
        context,
        sessionState: context.sessionState,
        coordinationState: context.coordinationState,
        ...state,
      };
    },

    getTimeline: async (options) => timeline(options),

    async diffState(from, to, options) {
      const start = await resolvePast(adapter, config.scope, from);
      const end = await resolvePast(adapter, config.scope, to);
      const maxEvents = options?.maxEvents ?? Infinity;
      const events: MemoryEventRecord[] = [];
      const later = eventsUpTo(timeline, end, {
        ...eventFilter(options),
        cursor: start.eventId,
      });
      for await (const event of later) {
        if (isCounted(event, start)) continue;
        if (events.push(event) > maxEvents) {
          throw new ValidationError(
            `Memory validation: event range exceeds maximum of ${maxEvents}`,
          );
        }
      }
      const byEntityKind: Partial<Record<MemoryEventEntityKind, number>> = {};
      const byEventType: Partial<Record<MemoryEventRecord['event_type'], number>> = {};
      for (const event of events) {
        byEntityKind[event.entity_kind] = (byEntityKind[event.entity_kind] ?? 0) + 1;
        byEventType[event.event_type] = (byEventType[event.event_type] ?? 0) + 1;
      }
      return {
        from,
        to,
        exact: start.exact && end.exact,
        reason: start.reason ?? end.reason,
        cutoverAt: end.cutoverAt,
        watermarkRange: {
          fromEventId: events[0]?.event_id ?? null,
          toEventId: events[events.length - 1]?.event_id ?? null,
        },
        events,
        summary: {
          totalEvents: events.length,
          byEntityKind,
          byEventType,
        },
      };
    },

    async listMemoryEvents(options) {
      const { events, nextCursor } = await timeline(options);
      return { events: [...events].reverse(), nextCursor };
    },

    async getSessionBootstrapAt(asOf, relevanceQuery, options) {
      return bootstrapOf(await replay(asOf, relevanceQuery, options), asOf).bootstrap;
    },

    async captureSnapshot(relevanceQuery, options) {
      const frozenAt = nowSeconds();
      const watermark = await adapter.getTemporalWatermark('temporal', config.scope);
      if (watermark?.cutover_at == null || watermark.last_event_id === '0') {
        const [context, profile] = await Promise.all([
          getContextInternal(relevanceQuery, undefined, options),
          collectKnowledgeForProfile(options).then((knowledge) =>
            buildProfileFromKnowledge(knowledge),
          ),
        ]);
        return {
          bootstrap: bootstrap(context, profile),
          context,
          frozenAt,
          watermarkEventId: null,
          profile,
        };
      }

      const past = await replay(
        frozenAt,
        relevanceQuery,
        options,
        watermark.last_event_id,
      );
      return {
        ...bootstrapOf(past, frozenAt),
        context: past.context,
        frozenAt,
        watermarkEventId: past.watermarkEventId,
      };
    },

    async *streamChanges(options) {
      let cursor = await resolveCursor(options?.cursor);
      while (!options?.signal?.aborted) {
        const page = await timeline({
          cursor,
          ...eventFilter(options),
          limit: 100,
        });
        for (const event of page.events) {
          cursor = event.event_id;
          yield event;
        }
        if (options?.signal?.aborted) break;
        await delay(options?.pollIntervalMs ?? 250);
      }
    },

    resolveChangeStreamCursor: resolveCursor,

    async listKnowledgeChanges(options) {
      // Only pages have a limit. Who names a time gets all since then, as ever.
      const limit = options?.cursor == null ? undefined : options.limit;
      return listChanges({ ...options, limit });
    },

    async pollForChanges(since, options) {
      const latest = new Map<number, KnowledgeMemory>();
      for (let cursor: TemporalId | undefined; ; ) {
        const page = { ...options, since, cursor, limit: 500 };
        const { changes, nextCursor } = await listChanges(page);
        for (const { knowledge } of changes) {
          latest.delete(knowledge.id);
          latest.set(knowledge.id, knowledge);
        }
        if (nextCursor === cursor) return [...latest.values()];
        cursor = nextCursor;
      }
    },

    async getFactsAt(timestamp, options) {
      const result = await factsAt(adapter, {
        timestamp,
        scope: config.scope,
        knowledgeClass: options?.knowledgeClass,
        fallbackToReplay: options?.fallbackToReplay ?? true,
        level: options?.level ?? config.crossScopeLevel,
      });
      if (options?.level) return result;
      // Unless asked for a level, it shows of other scopes what `getContextAt` does.
      const { minimumLineageScore } = { ...DEFAULT_CONTEXT_POLICY, ...config.contextPolicy };
      const scope = normalizeScope(config.scope);
      return {
        ...result,
        facts: result.facts.filter((fact) => isNearby(fact, scope, minimumLineageScore)),
      };
    },

    async getContextMonitor() {
      return adapter.getContextMonitor(config.scope);
    },

    async getRecentCompactionLogs(limit) {
      return adapter.getRecentCompactionLogs(config.scope, limit ?? 10);
    },
  };
}
