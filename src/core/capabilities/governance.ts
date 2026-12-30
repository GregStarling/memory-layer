import { createHash } from 'crypto';
import { ValidationError } from '../../contracts/errors.js';
import type {
  AppliedContextContract,
  ContextContract,
  ContextContractReference,
  ContextEscalationChange,
  ContextEscalationDecision,
  ContextEscalationPolicy,
  ContextGovernanceSnapshot,
  ContextInvariant,
  ContextRequest,
  ContextRequestResolution,
  ContextWarning,
  PersistedGovernanceState,
} from '../../contracts/context-contract.js';
import type { MemoryEventEntityKind, MemoryEventRecord } from '../../contracts/temporal.js';
import { DEFAULT_CONTEXT_POLICY } from '../../contracts/policy.js';
import { resolveContextScopeLevel } from '../context.js';
import {
  cloneContextContract,
  cloneContextEscalationPolicy,
  cloneContextInvariant,
  mergeContextContract,
  mergeContextInvariants,
  normalizeContextEscalationPolicy,
  scopeLevelRank,
  viewRank,
} from '../manager-support.js';
import { eachEvent, isCounted, type LogCut } from '../temporal.js';
import type { CapabilityContext } from './context.js';
import type { ContextExpansionOptions, ContextRules } from '../manager-types.js';
import { nowSeconds } from '../validation.js';

/**
 * Governance namespace (Phase 6.2): context contracts, invariants, and the
 * escalation policy. This capability OWNS the mutable governance cache
 * (default/named contracts, invariants, escalation policy, and the lazy-load
 * latch) — previously closure state in the manager factory (item 3). The
 * manager's context-assembly helpers reach governance state only through the
 * {@link GovernanceInternal} accessor returned alongside the namespace.
 */
export interface GovernanceCapability {
  getContextGovernance(): Promise<ContextGovernanceSnapshot>;
  setDefaultContextContract(contract: ContextContract | null): Promise<ContextContract | null>;
  putContextContract(name: string, contract: ContextContract): Promise<ContextContract>;
  deleteContextContract(name: string): Promise<boolean>;
  putContextInvariant(invariant: ContextInvariant): Promise<ContextInvariant>;
  deleteContextInvariant(id: string): Promise<boolean>;
  getContextEscalationPolicy(): Promise<ContextGovernanceSnapshot['escalationPolicy']>;
  setContextEscalationPolicy(
    policy: ContextEscalationPolicy,
  ): Promise<ContextGovernanceSnapshot['escalationPolicy']>;
  requestContextExpansion(
    request: ContextRequest,
    options?: ContextExpansionOptions,
  ): Promise<ContextRequestResolution>;
}

/**
 * The subset of governance internals the manager's context-assembly helpers
 * consult while resolving a query's contract/invariants.
 */
export interface GovernanceInternal {
  ensureGovernanceLoaded(): Promise<void>;
  resolveContextContractReference(
    reference?: ContextContractReference,
    rules?: ContextRules,
  ): ContextContract | undefined;
  getManagedInvariants(rules?: ContextRules): ContextInvariant[];
  /** The rules that were in force after that event, whatever they are today. */
  rulesAt(cut: LogCut): Promise<ContextRules>;
}

export interface GovernanceModule {
  namespace: GovernanceCapability;
  internal: GovernanceInternal;
}

export type GovernanceContext = Pick<CapabilityContext, 'asyncAdapter' | 'config'>;

export function createGovernanceCapability(ctx: GovernanceContext): GovernanceModule {
  const { asyncAdapter: adapter, config } = ctx;

  const configuredInvariants = mergeContextInvariants(config.invariants, undefined);
  const configuredRules = (): ContextRules => ({
    defaultContract: cloneContextContract(config.contextContract) ?? null,
    contracts: new Map(
      Object.entries(config.contextContracts ?? {}).map(([name, contract]) => [
        name,
        cloneContextContract({ name: contract.name ?? name, ...contract })!,
      ]),
    ),
    invariants: new Map(
      configuredInvariants.map((invariant) => [invariant.id, cloneContextInvariant(invariant)]),
    ),
  });
  let rules = configuredRules();
  let escalationPolicy = normalizeContextEscalationPolicy(config.escalationPolicy);

  let loading: Promise<void> | undefined;
  const ready = () => (loading ??= load());

  async function load(): Promise<void> {
    const persisted = await adapter.getGovernanceState?.(config.scope);
    if (!persisted) return;
    rules = await overlay(persisted);
    if (persisted.escalationPolicy) {
      escalationPolicy = normalizeContextEscalationPolicy(persisted.escalationPolicy);
    }
  }

  /** Lays the stored rules over the configured ones: those of today, or of an event in the log. */
  async function overlay(persisted: PersistedGovernanceState, cut?: LogCut): Promise<ContextRules> {
    const held = configuredRules();
    /** The rule as the store had it, null if it was deleted and undefined if it was not there yet. */
    const versionOf = async <T>(
      kind: MemoryEventEntityKind,
      id: string,
      today: T | null,
    ): Promise<T | null | undefined> => {
      if (cut === undefined) return today;
      let last: MemoryEventRecord | undefined;
      let hasChangedSince = false;
      const events = eachEvent((query) =>
        adapter.getMemoryEventsByEntity(config.scope, kind, id, query),
      );
      for await (const event of events) {
        if (isCounted(event, cut)) last = event;
        else hasChangedSince = true;
      }
      // If nothing did, it is as it was, or older than its log.
      return hasChangedSince ? last && ((last.payload.after as T | undefined) ?? null) : today;
    };

    const { defaultContract, namedContracts, deletedContractNames } = persisted;
    const chosen = defaultContract &&
      (await versionOf('context_contract', '__default__', defaultContract));
    if (chosen) {
      held.defaultContract = chosen.state === 'set' ? cloneContextContract(chosen.contract)! : null;
    }
    const contracts = new Map<string, ContextContract | null>([
      ...Object.entries(namedContracts),
      ...deletedContractNames.map((name) => [name, null] as const),
    ]);
    for (const [name, today] of contracts) {
      const contract = await versionOf('context_contract', name, today);
      if (contract) {
        held.contracts.set(name, cloneContextContract({ name: contract.name ?? name, ...contract })!);
      } else if (contract === null) held.contracts.delete(name);
    }
    const invariants = new Map<string, ContextInvariant | null>([
      ...persisted.invariants.map((invariant) => [invariant.id, invariant] as const),
      ...persisted.deletedInvariantIds.map((id) => [id, null] as const),
    ]);
    for (const [id, today] of invariants) {
      const invariant = await versionOf('context_invariant', id, today);
      if (invariant) held.invariants.set(id, cloneContextInvariant(invariant));
      else if (invariant === null) held.invariants.delete(id);
    }
    return held;
  }

  async function rulesAt(cut: LogCut): Promise<ContextRules> {
    if (!adapter.getGovernanceState) return rules;
    const persisted = await adapter.getGovernanceState(config.scope);
    return persisted ? overlay(persisted, cut) : configuredRules();
  }

  function resolveContextContractReference(
    reference?: ContextContractReference,
    held: ContextRules = rules,
  ): ContextContract | undefined {
    const base = held.defaultContract ?? undefined;
    if (reference == null) return base;
    if (typeof reference === 'string') {
      // The caller names it today, so one that came later is meant as it is today.
      const named = held.contracts.get(reference) ?? rules.contracts.get(reference);
      if (!named) {
        throw new ValidationError(`Unknown context contract: ${reference}`);
      }
      return mergeContextContract(base, { name: named.name ?? reference, ...named });
    }
    return mergeContextContract(base, reference);
  }

  function getManagedInvariants(held: ContextRules = rules): ContextInvariant[] {
    return [...held.invariants.values()].map(cloneContextInvariant);
  }

  function getGovernanceSnapshot(): ContextGovernanceSnapshot {
    const contracts = [...rules.contracts].map(([name, value]) =>
      [name, cloneContextContract(value)!] as const,
    );
    return {
      defaultContract: cloneContextContract(rules.defaultContract),
      contracts: Object.fromEntries(contracts),
      invariants: getManagedInvariants(),
      escalationPolicy: cloneContextEscalationPolicy(escalationPolicy),
    };
  }

  function applied(contract?: ContextContract): AppliedContextContract {
    const view = contract?.view;
    const level = contract?.crossScopeLevel ?? config.crossScopeLevel;
    const limit = (key: 'tokenBudget' | 'maxKnowledgeItems' | 'maxRecentSummaries') =>
      contract?.[key] ?? config.contextPolicy?.[key] ?? DEFAULT_CONTEXT_POLICY[key];
    return {
      name: contract?.name,
      view,
      crossScopeLevel: resolveContextScopeLevel(level, view),
      tokenBudget: limit('tokenBudget'),
      maxKnowledgeItems: limit('maxKnowledgeItems'),
      maxRecentSummaries: limit('maxRecentSummaries'),
      knowledgeClasses: contract?.knowledgeClasses ? [...contract.knowledgeClasses] : null,
      minimumTrustScore: contract?.minimumTrustScore ?? null,
      includeCoordinationState: contract?.includeCoordinationState ?? false,
    };
  }

  function expansion(
    request: ContextRequest,
    currentContract: ContextContract | undefined,
  ): ContextRequestResolution {
    const mergedContract = mergeContextContract(currentContract, request.contract);
    const current = currentContract ? applied(currentContract) : null;
    const proposed = applied(mergedContract);
    const rationale: string[] = [];
    const changeKinds: ContextEscalationChange[] = [];
    function change(kind: ContextEscalationChange, reason: string) {
      changeKinds.push(kind);
      rationale.push(reason);
    }

    const { view, crossScopeLevel: level, minimumTrustScore: trust, tokenBudget } = proposed;
    if (current?.view && viewRank(view) > viewRank(current.view)) {
      change('broaden_view', 'Requested a broader visibility view.');
    }
    const was = current?.crossScopeLevel;
    if (was && scopeLevelRank(level) > scopeLevelRank(was)) {
      change('widen_scope', 'Requested a wider cross-scope retrieval level.');
    }
    if (current?.minimumTrustScore != null && trust != null && trust < current.minimumTrustScore) {
      change('lower_minimum_trust', 'Requested a lower minimum trust threshold.');
    }
    if (current?.knowledgeClasses) {
      const held = new Set(current.knowledgeClasses);
      const more = proposed.knowledgeClasses?.some((kind) => !held.has(kind)) ?? true;
      if (more) change('broaden_knowledge_classes', 'Requested additional knowledge classes.');
    }
    if (current && !current.includeCoordinationState && proposed.includeCoordinationState) {
      change(
        'include_coordination_state',
        'Requested coordination state that is not currently exposed.',
      );
    }
    if (current && tokenBudget > current.tokenBudget) {
      change('increase_token_budget', 'Requested a larger token budget.');
    }
    if (!changeKinds.length) {
      rationale.push('Request can be satisfied within the current context boundary.');
    }

    // Hard limits take precedence. Collect all reasons before consulting rules for individual changes.
    const { maxView, maxScopeLevel, maxTokenBudget } = escalationPolicy;
    const floor = escalationPolicy.minimumAllowedTrustScore;
    const limits: string[] = [];
    if (maxView && viewRank(view) > viewRank(maxView)) {
      limits.push(`Policy caps visibility at ${maxView}.`);
    }
    if (maxScopeLevel && scopeLevelRank(level) > scopeLevelRank(maxScopeLevel)) {
      limits.push(`Policy caps cross-scope retrieval at ${maxScopeLevel}.`);
    }
    if (maxTokenBudget != null && tokenBudget > maxTokenBudget) {
      limits.push(`Policy caps token budget at ${maxTokenBudget}.`);
    }
    if (floor != null && trust != null && trust < floor) {
      limits.push(`Policy does not allow trust thresholds below ${floor.toFixed(2)}.`);
    }

    let decision: ContextEscalationDecision = 'approved';
    if (limits.length) {
      rationale.push(...limits);
      decision = 'denied';
    } else {
      for (const kind of changeKinds) {
        const rule = escalationPolicy.byChange?.[kind] ?? escalationPolicy.defaultDecision;
        if (rule === 'deny') {
          rationale.push(`Policy denies ${kind}.`);
          decision = 'denied';
          break;
        }
        if (rule === 'review') decision = 'requires_approval';
      }
    }
    const warnings: ContextWarning[] = [];
    if (decision !== 'approved') {
      warnings.push({
        code: 'contract_filtered',
        severity: 'warning',
        message: decision === 'denied'
          ? 'This request exceeds the configured escalation policy and was denied.'
          : 'This request broadens the current contract and requires approval by the orchestrator.',
        metadata: { decision, changeKinds },
      });
    }

    return {
      requestId: createHash('sha1')
        .update(JSON.stringify({ request, mergedContract, scope: config.scope, sessionId: config.sessionId }))
        .digest('hex')
        .slice(0, 16),
      requestedAt: nowSeconds(),
      reason: request.reason,
      note: request.note ?? null,
      currentContract: current,
      proposedContract: proposed,
      proposedContractInput: mergedContract ?? {},
      changeKinds,
      decision,
      requiresEscalation: decision === 'requires_approval',
      rationale,
      warnings,
    };
  }

  const namespace: GovernanceCapability = {
    async getContextGovernance() {
      await ready();
      return getGovernanceSnapshot();
    },

    async setDefaultContextContract(contract) {
      await ready();
      rules.defaultContract = cloneContextContract(contract);
      await adapter.upsertDefaultContextContract?.(config.scope, contract);
      return cloneContextContract(rules.defaultContract);
    },

    async putContextContract(name, contract) {
      await ready();
      if (!name.trim()) {
        throw new ValidationError('Context contract name is required');
      }
      const stored = cloneContextContract({
        ...contract,
        name: contract.name ?? name,
      })!;
      rules.contracts.set(name, stored);
      await adapter.upsertNamedContextContract?.(config.scope, name, stored);
      return cloneContextContract(stored)!;
    },

    async deleteContextContract(name) {
      await ready();
      if (!rules.contracts.delete(name)) return false;
      await adapter.deleteNamedContextContract?.(config.scope, name);
      return true;
    },

    async putContextInvariant(invariant) {
      await ready();
      if (!invariant.id.trim()) {
        throw new ValidationError('Context invariant id is required');
      }
      rules.invariants.set(invariant.id, cloneContextInvariant(invariant));
      await adapter.upsertContextInvariant?.(config.scope, invariant);
      return cloneContextInvariant(rules.invariants.get(invariant.id)!);
    },

    async deleteContextInvariant(id) {
      await ready();
      if (!rules.invariants.delete(id)) return false;
      await adapter.deleteContextInvariant?.(config.scope, id);
      return true;
    },

    async getContextEscalationPolicy() {
      await ready();
      return cloneContextEscalationPolicy(escalationPolicy);
    },

    async setContextEscalationPolicy(policy) {
      await ready();
      escalationPolicy = normalizeContextEscalationPolicy(policy);
      await adapter.upsertContextEscalationPolicy?.(config.scope, policy);
      return cloneContextEscalationPolicy(escalationPolicy);
    },

    async requestContextExpansion(request, options) {
      await ready();
      const currentContract = resolveContextContractReference(options?.currentContract);
      return expansion(request, currentContract);
    },
  };

  return {
    namespace,
    internal: {
      ensureGovernanceLoaded: ready,
      resolveContextContractReference,
      getManagedInvariants,
      rulesAt,
    },
  };
}
