import {
  CONTEXT_REQUEST_REASONS,
  CONTEXT_INVARIANT_SEVERITIES,
} from '../../contracts/context-contract.js';
import { ACTOR_KINDS, CONTEXT_VIEW_POLICIES } from '../../contracts/coordination.js';
import type { ActorRef, ContextViewPolicy } from '../../contracts/coordination.js';
import { TURN_ROLES } from '../../contracts/types.js';
import type { MemoryManager } from '../../core/manager.js';
import {
  isRecord,
  parseActorRef,
  parseContextEscalationPolicy,
  parseContextInvariant,
  SCOPE_LEVELS,
} from '../parsing.js';
import {
  serializeContextGovernance,
  serializeContextResponse,
  serializeTemporalState,
} from '../serialization.js';
import {
  actor,
  anyText,
  contract,
  flag,
  named,
  needed,
  number,
  oneOf,
  orElse,
  pathText,
  queryFlag,
  record,
  requiredOneOf,
  requiredText,
  text,
  timestamp,
  unchecked,
  renamed,
} from './params.js';
import { operation, type Call } from './types.js';

const contextOptions = {
  view: oneOf(CONTEXT_VIEW_POLICIES, 'Optional context visibility/view policy'),
  viewer: { mcp: actor('Optional viewer actor for operator/supervisor coordination views') },
  viewer_actor_kind: { http: unchecked(oneOf(ACTOR_KINDS)) },
  viewer_actor_id: { http: unchecked(text()) },
  viewer_system_id: { http: unchecked(text()) },
  viewer_display_name: { http: unchecked(text()) },
  includeCoordinationState: {
    // Left out, it is false, as over MCP: it does not leave the choice to the contract.
    http: named(
      'include_coordination',
      orElse(queryFlag('Include coordination state in the response'), false),
    ),
    mcp: flag('Include coordination state in the response'),
  },
  contract: {
    http: anyText('Optional named context contract'),
    mcp: text('Optional named context contract'),
  },
};

/** The options of a context. A query names the parts of the viewer one by one. */
function optionsFrom(params: {
  view?: ContextViewPolicy;
  viewer?: ActorRef;
  viewer_actor_kind?: string;
  viewer_actor_id?: string;
  viewer_system_id?: string;
  viewer_display_name?: string;
  includeCoordinationState?: boolean;
  contract?: string;
}) {
  const { view, includeCoordinationState, contract: name } = params;
  const inQuery = params.viewer_actor_id ?? params.viewer_actor_kind;
  const viewer =
    inQuery === undefined
      ? params.viewer
      : parseActorRef(
          {
            actor_kind: params.viewer_actor_kind,
            actor_id: params.viewer_actor_id,
            system_id: params.viewer_system_id,
            display_name: params.viewer_display_name,
          },
          'viewer',
        );
  return { view, viewer, includeCoordinationState, contract: name };
}

/** Changes the rules on every manager of the scope, and answers with the rules in force. */
async function govern(
  memory: MemoryManager,
  { server, scope }: Call,
  change: (governance: MemoryManager['governance']) => Promise<unknown>,
) {
  await server.withScopeManagers(scope, async ({ governance }) => {
    await change(governance);
  });
  return serializeContextGovernance(await memory.governance.getContextGovernance());
}

async function deleteRule(
  { server, scope }: Call,
  remove: (governance: MemoryManager['governance']) => Promise<boolean>,
): Promise<boolean> {
  let deleted = false;
  await server.withScopeManagers(scope, async ({ governance }) => {
    deleted = (await remove(governance)) || deleted;
  });
  return deleted;
}

const ruleName = (description: string) => ({
  http: pathText(),
  mcp: requiredText(description),
});

export const CONTEXT_OPERATIONS = [
  operation({
    name: 'storeTurn',
    http: { method: 'POST', path: '/v1/turns', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_store_turn',
      core: true,
      description: 'Store a single conversation turn in memory.',
    },
    params: {
      role: requiredOneOf(TURN_ROLES, 'Turn role'),
      content: requiredText('Turn content'),
      actor: text('Optional actor name'),
    },
    run: (memory, { role, content, actor }, { requireAdmin }) => {
      if (role === 'system') requireAdmin('System turns');
      return memory.processTurn(role, content, actor);
    },
    reply: {
      http: ({ id, role }) => ({ turnId: id, role }),
      mcp: ({ id }) => ({ stored: true, turnId: id }),
    },
  }),
  operation({
    name: 'storeExchange',
    http: { method: 'POST', path: '/v1/exchanges', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_store_exchange',
      core: true,
      description: 'Store a user+assistant exchange atomically.',
    },
    params: {
      userContent: requiredText('User message content'),
      assistantContent: requiredText('Assistant response content'),
    },
    run: async (memory, { userContent, assistantContent }) => {
      const exchange = await memory.processExchange(userContent, assistantContent);
      return {
        userTurnId: exchange.userTurn.id,
        assistantTurnId: exchange.assistantTurn.id,
        compacted: exchange.compactionResult !== null,
      };
    },
    reply: { mcp: (exchange) => ({ stored: true, ...exchange }) },
  }),
  operation({
    name: 'getContext',
    http: { method: 'GET', path: '/v1/context' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_context',
      core: true,
      description:
        'Retrieve assembled memory context for prompt injection. Returns active turns, working memory, relevant knowledge, objectives, and unresolved work.',
    },
    params: {
      relevanceQuery: renamed('query', anyText('Optional query to rank knowledge by relevance')),
      ...contextOptions,
      includeDebug: {
        http: named('debug', queryFlag('Include selection reasons and debug trace')),
        mcp: flag('Include selection reasons and debug trace'),
      },
    },
    run: async (memory, params) => {
      const context = await memory.getContext(params.relevanceQuery, optionsFrom(params));
      return serializeContextResponse(context, { includeDebug: params.includeDebug });
    },
  }),
  operation({
    name: 'getStateAt',
    http: { method: 'GET', path: '/v1/state' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_get_state_at',
      core: false,
      description: 'Get exact temporal state and assembled context at a specific unix timestamp.',
    },
    params: {
      asOf: {
        http: named(
          'as_of',
          needed(timestamp('Unix timestamp to replay at'), 'Missing or invalid as_of parameter'),
        ),
        mcp: needed(timestamp('Unix timestamp to replay at')),
      },
      relevanceQuery: {
        http: named('query', anyText('Optional query to rank knowledge')),
        mcp: text('Optional query to rank knowledge'),
      },
      ...contextOptions,
      includeDebug: {
        http: named('include_debug', queryFlag('Include debug traces in the context payload')),
        mcp: flag('Include debug traces in the context payload'),
      },
    },
    run: async (memory, params) => {
      const { asOf, relevanceQuery, includeDebug } = params;
      const state = await memory.temporal.getStateAt(asOf, {
        relevanceQuery,
        ...optionsFrom(params),
      });
      return serializeTemporalState(state, { includeDebug });
    },
  }),
  operation({
    name: 'requestContext',
    http: { method: 'POST', path: '/v1/context/request' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_request_context',
      core: false,
      description:
        'Request a broader or different context contract when the current one is insufficient.',
    },
    params: {
      reason: requiredOneOf(CONTEXT_REQUEST_REASONS, 'Why the current context is insufficient'),
      note: text('Optional human-readable explanation of what is missing'),
      currentContract: text('Optional current named contract'),
      contract: contract('Requested contract delta or inline contract'),
    },
    run: (memory, { currentContract, ...request }) =>
      memory.governance.requestContextExpansion(request, { currentContract }),
  }),
  operation({
    name: 'getContextConfig',
    http: { method: 'GET', path: '/v1/context/config' },
    auth: 'admin',
    mcp: {
      toolName: 'memory_get_context_config',
      core: false,
      description:
        'Return the managed default contract, named contracts, invariants, and escalation policy.',
    },
    run: async (memory) =>
      serializeContextGovernance(await memory.governance.getContextGovernance()),
  }),
  operation({
    name: 'setDefaultContract',
    http: { method: 'PUT', path: '/v1/context/config/default-contract' },
    auth: 'admin',
    mcp: {
      toolName: 'memory_set_default_context_contract',
      core: false,
      description:
        'Set or clear the default context contract applied before named or inline overrides.',
    },
    params: { contract: contract('Default contract to store; omit or null to clear it') },
    run: (memory, params, call) =>
      govern(memory, call, (rules) => rules.setDefaultContextContract(params.contract ?? null)),
  }),
  operation({
    name: 'deleteDefaultContract',
    http: { method: 'DELETE', path: '/v1/context/config/default-contract', ignoresBody: true },
    auth: 'admin',
    run: (memory, _params, call) =>
      govern(memory, call, (rules) => rules.setDefaultContextContract(null)),
  }),
  operation({
    name: 'putContract',
    http: { method: 'PUT', path: '/v1/context/config/contracts/{name}' },
    auth: 'admin',
    mcp: {
      toolName: 'memory_put_context_contract',
      core: false,
      description: 'Create or update a named context contract.',
    },
    params: {
      name: ruleName('Contract name'),
      contract: {
        http: needed(contract('Contract definition'), 'Missing contract'),
        mcp: needed(contract('Contract definition')),
      },
    },
    run: (memory, params, call) =>
      govern(memory, call, (rules) => rules.putContextContract(params.name, params.contract)),
  }),
  operation({
    name: 'deleteContract',
    http: { method: 'DELETE', path: '/v1/context/config/contracts/{name}', ignoresBody: true },
    auth: 'admin',
    mcp: {
      toolName: 'memory_delete_context_contract',
      core: false,
      description: 'Delete a named context contract.',
    },
    params: { name: ruleName('Contract name') },
    run: async (_memory, { name }, call) => ({
      deleted: await deleteRule(call, (rules) => rules.deleteContextContract(name)),
      name,
    }),
  }),
  operation({
    name: 'putInvariant',
    http: { method: 'PUT', path: '/v1/context/config/invariants/{id}' },
    auth: 'admin',
    mcp: {
      toolName: 'memory_put_context_invariant',
      core: false,
      description: 'Create or update a managed context invariant.',
    },
    params: {
      id: { http: pathText(), mcp: { ...unchecked(text('Invariant id')), required: true } },
      title: { mcp: { ...unchecked(text('Short invariant title')), required: true } },
      instruction: { mcp: { ...unchecked(text('Invariant instruction text')), required: true } },
      severity: { mcp: unchecked(oneOf(CONTEXT_INVARIANT_SEVERITIES)) },
      scopeLevel: { mcp: unchecked(oneOf(SCOPE_LEVELS)) },
      invariant: {
        http: {
          ...unchecked(
            record(undefined, {
              required: ['title', 'instruction'],
              properties: {
                title: { type: 'string' },
                instruction: { type: 'string' },
                severity: { type: 'string', enum: CONTEXT_INVARIANT_SEVERITIES },
                scopeLevel: { type: 'string', enum: SCOPE_LEVELS },
              },
            }),
          ),
          required: true,
        },
      },
    },
    run: (memory, { id, invariant, ...flat }, call) => {
      const rule = parseContextInvariant({
        ...flat,
        ...(isRecord(invariant) ? invariant : {}),
        id,
      });
      return govern(memory, call, (rules) => rules.putContextInvariant(rule));
    },
  }),
  operation({
    name: 'deleteInvariant',
    http: { method: 'DELETE', path: '/v1/context/config/invariants/{id}', ignoresBody: true },
    auth: 'admin',
    mcp: {
      toolName: 'memory_delete_context_invariant',
      core: false,
      description: 'Delete a managed context invariant.',
    },
    params: { id: ruleName('Invariant id') },
    run: async (_memory, { id }, call) => ({
      deleted: await deleteRule(call, (rules) => rules.deleteContextInvariant(id)),
      id,
    }),
  }),
  operation({
    name: 'setEscalationPolicy',
    http: { method: 'PUT', path: '/v1/context/config/escalation-policy' },
    auth: 'admin',
    mcp: {
      toolName: 'memory_set_context_escalation_policy',
      core: false,
      description:
        'Replace the escalation policy used to approve, review, or deny context expansion requests.',
    },
    params: {
      policy: {
        schema: {
          $ref: '#/components/schemas/ContextEscalationPolicy',
          description: 'Escalation policy definition',
        },
        required: true,
        read: parseContextEscalationPolicy,
      },
    },
    run: (memory, { policy }, call) =>
      govern(memory, call, (rules) => rules.setContextEscalationPolicy(policy)),
  }),
  ...(
    [
      ['inspectContext', 'context'],
      ['inspectSessionState', 'session-state'],
      ['inspectRetrieval', 'retrieval'],
    ] as const
  ).map(([name, part]) =>
    operation({
      name,
      http: { method: 'GET', path: `/v1/inspect/${part}` },
      auth: 'tenant',
      params: {
        relevanceQuery: named('query', anyText()),
        asOf: named('as_of', number('Unix timestamp (seconds) of a past state to inspect')),
      },
      run: async (memory, { asOf, relevanceQuery }) => {
        const context = await (asOf === undefined
          ? memory.getContext(relevanceQuery, { inspectOnly: true })
          : memory.temporal.getContextAt(asOf, relevanceQuery));
        if (part === 'context') return serializeContextResponse(context, { includeDebug: true });
        const { sessionState, knowledgeSelectionReasons, debugTrace } = context;
        return part === 'session-state'
          ? { sessionState }
          : { sessionState, knowledgeSelectionReasons, debugTrace };
      },
    }),
  ),
];
