import type {
  CurationAction,
  CurationSummary,
  CurationOptions,
  CurationActionType,
  CurationSource,
} from '../contracts/curation.js';
import type { KnowledgeReflectionResult } from '../contracts/reflection.js';
import type { DerivedOutput } from '../contracts/derived.js';
import type { MaintenanceReport } from './maintenance.js';
import { groupBy } from './cluster.js';
import { nowSeconds } from './validation.js';

/**
 * Input sources for the curation summary. All fields are optional so the
 * summary is useful even before reflection, ontology, or derivation are
 * enabled (maintenance-only mode).
 */
export interface CurationInput {
  /** Most recent maintenance report. */
  maintenance?: MaintenanceReport;
  /** Timestamp when maintenance ran (epoch seconds). */
  maintenanceTimestamp?: number;
  /** Most recent reflection result. */
  reflection?: KnowledgeReflectionResult;
  /** Timestamp when reflection ran (epoch seconds). */
  reflectionTimestamp?: number;
  /** Derived outputs produced since last curation. */
  derived?: DerivedOutput[];
  /** Timestamp when derivation ran (epoch seconds). */
  derivedTimestamp?: number;
  /** Ontology merge/alias actions performed since last curation. */
  ontologyActions?: CurationAction[];
}

/** Actions with the same timestamp keep the order of the reports and their entries. */
function collectActions(input: CurationInput, now: number): CurationAction[] {
  const actions: CurationAction[] = [];

  function recorder(source: CurationSource, at?: number) {
    const timestamp = at ?? now;
    return (
      actionType: CurationActionType,
      affectedEntities: string[],
      explanation: string,
    ) => {
      if (affectedEntities.length === 0) return;
      actions.push({
        actionType,
        affectedEntities,
        explanation,
        timestamp,
        source,
      });
    };
  }

  if (input.maintenance) {
    const {
      retiredKnowledgeIds: retired,
      expiredWorkingMemoryIds: expired,
      expiredCandidateIds: candidates,
      demotedKnowledgeIds: demoted,
      deletedWorkItemIds: work,
      deletedAssociationIds: links,
      reverifiedKnowledgeIds: reverified,
    } = input.maintenance;
    const record = recorder('maintenance', input.maintenanceTimestamp);

    function summarize(
      ids: number[],
      kind: string,
      action: CurationActionType,
      verb: string,
      detail: string,
    ) {
      const entities = ids.map((id) => `${kind}:${id}`);
      record(action, entities, `${verb} ${ids.length} ${detail}.`);
    }

    const during = 'knowledge fact(s) during maintenance';
    summarize(retired, 'knowledge', 'retired', 'Retired', during);
    summarize(expired, 'working_memory', 'expired', 'Expired', 'working memory item(s)');
    summarize(candidates, 'candidate', 'expired', 'Expired', 'stale knowledge candidate(s)');
    summarize(demoted, 'knowledge', 'demoted', 'Demoted', 'knowledge fact(s) to provisional');
    summarize(work, 'work_item', 'expired', 'Deleted', 'completed/stale work item(s)');
    summarize(links, 'association', 'expired', 'Deleted', 'orphaned association(s)');
    summarize(reverified, 'knowledge', 'reverified', 'Re-verified', during);
  }

  if (input.reflection) {
    const record = recorder('reflection', input.reflectionTimestamp);
    const { newFacts, sessionsAnalyzed, patternsFound, aliasCandidates } = input.reflection;
    const aliases = aliasCandidates ?? [];
    record(
      'reflected',
      newFacts.map((f) => f.fact),
      `Reflection produced ${newFacts.length} new provisional fact(s) from ${sessionsAnalyzed} session(s).`,
    );
    record(
      'reflected',
      patternsFound.map((p) => p.name),
      `Detected ${patternsFound.length} recurring pattern(s) across knowledge base.`,
    );
    record(
      'merged',
      aliases.map((c) => `${c.entity1} ↔ ${c.entity2}`),
      `Discovered ${aliases.length} potential alias pair(s) for operator confirmation.`,
    );
  }

  if (input.derived) {
    const record = recorder('derived_pipeline', input.derivedTimestamp);
    for (const [type, items] of groupBy(input.derived, (output) => [output.type])) {
      record(
        'derived',
        items.map((o) => o.content.split('\n')[0]),
        `Derived ${items.length} ${type.replace(/_/g, ' ')} candidate(s) for confirmation.`,
      );
    }
  }

  if (input.ontologyActions) actions.push(...input.ontologyActions);
  return actions;
}

/**
 * Aggregate recent curation actions from maintenance, reflection, ontology,
 * and derived pipeline sources into a structured timeline.
 *
 * Does not duplicate MaintenanceReport — converts it into CurationAction
 * entries and references the original via maintenanceRef. Works in
 * maintenance-only mode when other sources are not yet enabled.
 */
export function getCurationSummary(
  input: CurationInput,
  options: CurationOptions = {},
): CurationSummary {
  const now = nowSeconds();
  const since = options.since ?? 0;
  const limit = options.limit ?? 100;
  const typeFilter = options.actionTypes
    ? new Set<CurationActionType>(options.actionTypes)
    : null;

  const allActions = collectActions(input, now);

  // Apply filters
  let filtered = allActions.filter((a) => a.timestamp >= since);
  if (typeFilter) {
    filtered = filtered.filter((a) => typeFilter.has(a.actionType));
  }

  // Sort by timestamp descending (most recent first)
  filtered.sort((a, b) => b.timestamp - a.timestamp);

  // Apply limit
  const actions = filtered.slice(0, limit);

  // Compute period
  const timestamps = actions.map((a) => a.timestamp);
  const period = {
    start: timestamps.length > 0 ? Math.min(...timestamps) : since || now,
    end: timestamps.length > 0 ? Math.max(...timestamps) : now,
  };

  return {
    actions,
    period,
    maintenanceRef: input.maintenance ? 'MaintenanceReport' : undefined,
    reflectionRef: input.reflection ? 'KnowledgeReflectionResult' : undefined,
  };
}
