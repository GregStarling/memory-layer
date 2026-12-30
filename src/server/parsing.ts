import type {
  ContextContract,
  ContextInvariant,
  ContextEscalationPolicy,
} from '../contracts/context-contract.js';
import {
  CONTEXT_ESCALATION_CHANGE_KINDS,
  CONTEXT_ESCALATION_RULE_DECISIONS,
  CONTEXT_INVARIANT_SEVERITIES,
} from '../contracts/context-contract.js';
import type { ActorRef } from '../contracts/coordination.js';
import { ACTOR_KINDS, CONTEXT_VIEW_POLICIES } from '../contracts/coordination.js';
import { normalizeScope, type MemoryScope, type ScopeLevel } from '../contracts/identity.js';
import { VOICES, type Voice } from '../contracts/statement.js';

/** A request that is refused as sent. `status` is what the HTTP server answers. */
export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function invalid(message: string): never {
  throw new RequestError(400, message);
}

export const SCOPE_LEVELS: readonly ScopeLevel[] = ['scope', 'workspace', 'system', 'tenant'];
const MAX_LIST_LIMIT = 100;

export interface NumberRange {
  min?: number;
  max?: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid(`Missing or invalid field: ${name}`);
  }
  return value;
}

export function optionalString(value: unknown, name: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) invalid(`Invalid field: ${name}`);
  return value;
}

export function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string,
): T {
  if (!allowed.includes(value as T)) invalid(`Invalid field: ${name}`);
  return value as T;
}

export function optionalEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string,
): T | undefined {
  return value == null ? undefined : requireEnum(value, allowed, name);
}

/** A number, or text that spells one. */
export function optionalNumber(
  value: unknown,
  name: string,
  { min = -Infinity, max = Infinity }: NumberRange = {},
): number | undefined {
  if (value == null || value === '') return undefined;
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) invalid(`Invalid field: ${name}`);
  return parsed;
}

export function optionalInteger(
  value: unknown,
  name: string,
  range?: NumberRange,
): number | undefined {
  const parsed = optionalNumber(value, name, range);
  if (parsed !== undefined && !Number.isInteger(parsed)) invalid(`Invalid field: ${name}`);
  return parsed;
}

export function optionalCount(value: unknown, name: string): number | undefined {
  if (value == null) return undefined;
  if (!Number.isInteger(value) || (value as number) < 0) {
    invalid(`Invalid field: ${name} (must be a non-negative integer)`);
  }
  return value as number;
}

/** How many results to return. */
export function parseLimit(value: unknown): number | undefined {
  if (value == null) return undefined;
  const parsed = typeof value === 'string' ? Number(value.trim()) : value;
  if (!Number.isInteger(parsed)) invalid('Invalid field: limit');
  if ((parsed as number) > MAX_LIST_LIMIT)
    invalid(`Invalid field: limit (maximum ${MAX_LIST_LIMIT})`);
  return parsed as number;
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(`Invalid field: ${name}`);
  return value;
}

export function parseScope(value: unknown): MemoryScope {
  if (!isRecord(value)) invalid('Invalid scope override');
  const scope: MemoryScope = {
    tenant_id: requireString(value.tenant_id, 'scope.tenant_id'),
    system_id: requireString(value.system_id, 'scope.system_id'),
    scope_id: requireString(value.scope_id, 'scope.scope_id'),
    workspace_id: optionalString(value.workspace_id, 'scope.workspace_id'),
    collaboration_id: optionalString(value.collaboration_id, 'scope.collaboration_id'),
  };
  normalizeScope(scope);
  return scope;
}

export function parseContextContract(input: unknown, name: string): ContextContract | undefined {
  if (input == null) return undefined;
  const value = requireRecord(input, name);
  const { knowledgeClasses } = value;
  if (
    knowledgeClasses != null &&
    !(
      Array.isArray(knowledgeClasses) &&
      knowledgeClasses.every((item) => typeof item === 'string' && item.trim())
    )
  ) {
    invalid(`Invalid field: ${name}.knowledgeClasses`);
  }
  return {
    name: optionalString(value.name, `${name}.name`),
    view:
      typeof value.view === 'string'
        ? requireEnum(value.view, CONTEXT_VIEW_POLICIES, `${name}.view`)
        : undefined,
    crossScopeLevel:
      typeof value.crossScopeLevel === 'string'
        ? requireEnum(value.crossScopeLevel, SCOPE_LEVELS, `${name}.crossScopeLevel`)
        : undefined,
    tokenBudget: optionalInteger(value.tokenBudget, `${name}.tokenBudget`, { min: 0 }),
    maxKnowledgeItems: optionalInteger(value.maxKnowledgeItems, `${name}.maxKnowledgeItems`, {
      min: 0,
    }),
    maxRecentSummaries: optionalInteger(value.maxRecentSummaries, `${name}.maxRecentSummaries`, {
      min: 0,
    }),
    knowledgeClasses: (knowledgeClasses as string[] | null | undefined)?.map((item) =>
      item.trim(),
    ) as ContextContract['knowledgeClasses'],
    minimumTrustScore: optionalNumber(value.minimumTrustScore, `${name}.minimumTrustScore`),
    includeCoordinationState:
      value.includeCoordinationState == null ? undefined : Boolean(value.includeCoordinationState),
  };
}

export function parseContextInvariant(value: Record<string, unknown>): ContextInvariant {
  return {
    id: requireString(value.id, 'invariant.id'),
    title: requireString(value.title, 'invariant.title'),
    instruction: requireString(value.instruction, 'invariant.instruction'),
    severity: optionalEnum(value.severity, CONTEXT_INVARIANT_SEVERITIES, 'invariant.severity'),
    scopeLevel: optionalEnum(value.scopeLevel, SCOPE_LEVELS, 'invariant.scopeLevel'),
  };
}

export function parseContextEscalationPolicy(
  input: unknown,
  name: string,
): ContextEscalationPolicy {
  const value = requireRecord(input, name);
  const decision = (given: unknown, field: string) =>
    requireEnum(given, CONTEXT_ESCALATION_RULE_DECISIONS, field);
  const byChange =
    value.byChange == null
      ? undefined
      : Object.fromEntries(
          Object.entries(requireRecord(value.byChange, `${name}.byChange`)).map(
            ([change, given]) => {
              const field = `${name}.byChange.${change}`;
              return [
                requireEnum(change, CONTEXT_ESCALATION_CHANGE_KINDS, field),
                decision(given, field),
              ];
            },
          ),
        );
  return {
    defaultDecision:
      value.defaultDecision == null
        ? undefined
        : decision(value.defaultDecision, `${name}.defaultDecision`),
    byChange,
    maxView: optionalEnum(value.maxView, CONTEXT_VIEW_POLICIES, `${name}.maxView`),
    maxScopeLevel: optionalEnum(value.maxScopeLevel, SCOPE_LEVELS, `${name}.maxScopeLevel`),
    maxTokenBudget: optionalInteger(value.maxTokenBudget, `${name}.maxTokenBudget`, { min: 0 }),
    minimumAllowedTrustScore: optionalNumber(
      value.minimumAllowedTrustScore,
      `${name}.minimumAllowedTrustScore`,
    ),
  };
}

export function parseActorRef(input: unknown, name: string): ActorRef | undefined {
  if (input == null) return undefined;
  const value = requireRecord(input, name);
  return {
    actor_kind: requireEnum(value.actor_kind, ACTOR_KINDS, `${name}.actor_kind`),
    actor_id: requireString(value.actor_id, `${name}.actor_id`),
    system_id: value.system_id == null ? null : requireString(value.system_id, `${name}.system_id`),
    display_name:
      value.display_name == null ? null : requireString(value.display_name, `${name}.display_name`),
    metadata: isRecord(value.metadata) ? value.metadata : null,
  };
}

/** What a key or an MCP server may be configured to speak as. Only an admin key is the operator. */
export type CallerVoice = Exclude<Voice, 'operator'>;
export const CALLER_VOICES = VOICES.filter((voice): voice is CallerVoice => voice !== 'operator');

const SPEAKER_FIELDS = ['by', 'principal', 'principal_id', 'principalId', 'voice'];

/** Who speaks follows from the credentials. A request that tries to say so itself is refused. */
export function refuseSpeaker(input: Record<string, unknown>): void {
  const field = SPEAKER_FIELDS.find((name) => name in input);
  if (field) invalid(`Field not allowed: ${field} (the speaker comes from the credentials)`);
}
