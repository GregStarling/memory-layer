import { MEMORY_VISIBILITY_CLASSES, type HandoffRecord, type WorkClaim } from '../../contracts/coordination.js';
import { WORK_ITEM_KINDS, WORK_ITEM_STATUSES } from '../../contracts/types.js';
import { missingAsNull } from '../not-found.js';
import { serializeHandoffRecord, serializeWorkClaim } from '../serialization.js';
import {
  actor,
  integer,
  named,
  needed,
  nonBlank,
  oneOf,
  orElse,
  recordId,
  requiredText,
  text,
  unchecked,
  renamed,
} from './params.js';
import { operation } from './types.js';

const actingAs = { http: needed(actor(), 'Missing required field: actor'), mcp: needed(actor()) };
const leaseSeconds = integer(undefined, { min: 1 });
const DIRECTIONS = ['inbound', 'outbound', 'all'] as const;

const claimed = async (claim: Promise<WorkClaim | null>) => {
  const found = await missingAsNull(claim);
  return { claim: found && serializeWorkClaim(found) };
};
const handedOff = async (handoff: Promise<HandoffRecord | null>) => {
  const found = await missingAsNull(handoff);
  return { handoff: found && serializeHandoffRecord(found) };
};

export const WORK_OPERATIONS = [
  operation({
    name: 'trackWork',
    http: { method: 'POST', path: '/v1/work', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_track_work',
      core: true,
      description: 'Track an objective, unresolved work item, or constraint.',
    },
    params: {
      title: requiredText('Work item title'),
      kind: orElse(oneOf(WORK_ITEM_KINDS, 'Item kind (default: objective)'), 'objective'),
      status: orElse(oneOf(WORK_ITEM_STATUSES, 'Item status (default: open)'), 'open'),
      detail: text('Additional detail'),
      visibility_class: {
        http: oneOf(MEMORY_VISIBILITY_CLASSES),
        mcp: { ...oneOf(MEMORY_VISIBILITY_CLASSES), unlisted: true },
      },
    },
    run: async (memory, { title, kind, status, detail, visibility_class }) => {
      const { id } = await memory.trackWorkItem(title, kind, status, detail, {
        visibilityClass: visibility_class,
      });
      return { workItemId: id };
    },
    reply: { mcp: (item) => ({ tracked: true, ...item }) },
  }),
  operation({
    name: 'updateWorkItem',
    http: { method: 'POST', path: '/v1/work-items/{id:int}' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_update_work_item',
      core: true,
      description: 'Update an existing work item.',
    },
    params: {
      id: recordId('id'),
      title: nonBlank(),
      detail: text(),
      status: oneOf(WORK_ITEM_STATUSES),
      visibility_class: oneOf(MEMORY_VISIBILITY_CLASSES),
      expectedVersion: integer(undefined, { min: 0 }),
    },
    run: async (memory, { id, expectedVersion, ...patch }) => ({
      workItem: await missingAsNull(memory.coordination.updateWorkItem(id, patch, { expectedVersion })),
    }),
  }),
  operation({
    name: 'claimWorkItem',
    http: { method: 'POST', path: '/v1/work-items/{id:int}/claim' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_claim_work_item',
      core: true,
      description: 'Acquire or renew an exclusive claim on a work item.',
    },
    params: { workItemId: recordId('workItemId'), actor: actingAs, leaseSeconds },
    run: async (memory, input) => ({
      claim: serializeWorkClaim(await memory.coordination.claimWorkItem(input)),
    }),
  }),
  operation({
    name: 'renewWorkClaim',
    http: { method: 'POST', path: '/v1/work-claims/{id:int}/renew' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_renew_work_claim',
      core: false,
      description: 'Renew an exclusive claim on a work item.',
    },
    params: { claimId: recordId('claimId'), actor: actingAs, leaseSeconds },
    run: (memory, params) =>
      claimed(memory.coordination.renewWorkClaim(params.claimId, params.actor, params.leaseSeconds)),
  }),
  operation({
    name: 'releaseWorkClaim',
    http: { method: 'POST', path: '/v1/work-claims/{id:int}/release' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_release_work_claim',
      core: true,
      description: 'Release a claimed work item.',
    },
    params: { claimId: recordId('claimId'), actor: actingAs, reason: text() },
    run: (memory, params) =>
      claimed(memory.coordination.releaseWorkClaim(params.claimId, params.actor, params.reason)),
  }),
  operation({
    name: 'listWorkClaims',
    http: { method: 'GET', path: '/v1/work-claims' },
    auth: 'tenant',
    mcp: { toolName: 'memory_list_work_claims', core: true, description: 'List current work claims.' },
    run: async (memory) => ({
      claims: (await memory.coordination.listWorkClaims()).map(serializeWorkClaim),
    }),
  }),
  operation({
    name: 'handoffWorkItem',
    http: { method: 'POST', path: '/v1/work-items/{id:int}/handoffs', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_handoff_work_item',
      core: true,
      description: 'Create a handoff for a work item.',
    },
    params: {
      workItemId: recordId('workItemId'),
      fromActor: {
        http: named('from_actor', needed(actor(), 'Missing required field: from_actor/to_actor')),
        mcp: needed(actor(), 'Missing or invalid field: fromActor/toActor'),
      },
      toActor: {
        http: named('to_actor', needed(actor(), 'Missing required field: from_actor/to_actor')),
        mcp: needed(actor(), 'Missing or invalid field: fromActor/toActor'),
      },
      summary: requiredText(),
      contextBundleRef: renamed('context_bundle_ref', text()),
      expiresAt: renamed('expires_at', integer(undefined, { min: 0 })),
    },
    run: async (memory, input) => ({
      handoff: serializeHandoffRecord(await memory.coordination.handoffWorkItem(input)),
    }),
  }),
  ...(
    [
      ['acceptHandoff', 'accept', 'Accept', true],
      ['rejectHandoff', 'reject', 'Reject', false],
      ['cancelHandoff', 'cancel', 'Cancel', false],
    ] as const
  ).map(([name, verb, title, core]) =>
    operation({
      name,
      http: { method: 'POST', path: `/v1/handoffs/{id:int}/${verb}` },
      auth: 'tenant',
      mcp: { toolName: `memory_${verb}_handoff`, core, description: `${title} a handoff.` },
      params: { handoffId: recordId('handoffId'), actor: actingAs, reason: text() },
      run: (memory, params) =>
        handedOff(memory.coordination[name](params.handoffId, params.actor, params.reason)),
    }),
  ),
  operation({
    name: 'listPendingHandoffs',
    http: { method: 'GET', path: '/v1/handoffs' },
    auth: 'tenant',
    mcp: { toolName: 'memory_list_pending_handoffs', core: true, description: 'List pending handoffs.' },
    params: { direction: { http: unchecked(oneOf(DIRECTIONS)), mcp: oneOf(DIRECTIONS) } },
    run: async (memory, { direction = 'all' }) => ({
      handoffs: (await memory.coordination.listPendingHandoffs({ direction })).map(serializeHandoffRecord),
    }),
  }),
];
