import { PLAYBOOK_STATUSES, type Playbook, type SearchResult } from '../../contracts/types.js';
import { parseLimit, RequestError } from '../parsing.js';
import {
  anyText,
  blank,
  integer,
  limit,
  named,
  nonBlank,
  oneOf,
  recordId,
  requiredText,
  text,
  texts,
} from './params.js';
import { operation } from './types.js';

const playbookId = recordId('playbookId', 'ID of the playbook', 'playbookId').http;

const ranked = (results: SearchResult<Playbook>[]) => ({
  playbooks: results.map(({ item, rank }) => ({ ...item, rank })),
});
function found(playbook: Playbook | null) {
  if (!playbook) throw new RequestError(404, 'Playbook not found');
  return { playbook };
}

const parts = {
  references: texts('Referenced files, URLs, or tools'),
  templates: texts('Reusable templates or patterns'),
  scripts: texts('Commands or scripts'),
  assets: texts('Associated assets'),
  tags: texts('Optional tags for categorization'),
};
const status = oneOf(PLAYBOOK_STATUSES, 'Playbook status (default: draft)');

export const PLAYBOOK_OPERATIONS = [
  operation({
    name: 'createPlaybook',
    http: { method: 'POST', path: '/v1/playbooks', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_create_playbook',
      core: true,
      description: 'Create a reusable playbook from a title, description, and instructions.',
    },
    params: {
      title: requiredText('Playbook title'),
      description: requiredText('What this playbook is for'),
      instructions: requiredText('Step-by-step instructions'),
      ...parts,
      status: { http: blank(status), mcp: status },
    },
    run: async (memory, input) => ({ playbook: await memory.playbooks.createPlaybook(input) }),
  }),
  operation({
    name: 'listPlaybooks',
    http: { method: 'GET', path: '/v1/playbooks' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_search_playbooks',
      core: true,
      description: 'Search for relevant playbooks by query. Returns ranked results.',
    },
    params: {
      query: {
        http: named('q', anyText('Search query (omit it to list all active playbooks)')),
        mcp: requiredText('Search query'),
      },
      limit: {
        http: { ...anyText(), schema: limit('Max results of a search (default: 20)').schema },
        mcp: limit('Max results (default: 20)'),
      },
    },
    async run({ playbooks }, { query, limit: most }) {
      // A list without a query has no limit, so a wrong one does not fail it.
      if (query === undefined) return { playbooks: await playbooks.listPlaybooks() };
      return ranked(await playbooks.searchPlaybooks(query, { limit: parseLimit(most) }));
    },
  }),
  operation({
    name: 'revisePlaybook',
    http: { method: 'POST', path: '/v1/playbooks/{playbookId:int}/revise' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_revise_playbook',
      core: false,
      description:
        'Revise a playbook by storing the current instructions as a revision and updating with new instructions.',
    },
    params: {
      playbookId: recordId('playbookId', 'ID of the playbook to revise', 'playbookId'),
      instructions: {
        http: requiredText('Updated instructions'),
        mcp: named('newInstructions', requiredText('Updated instructions')),
      },
      revisionReason: requiredText('Why the playbook is being revised'),
      sourceSessionId: text('Optional session ID that triggered the revision'),
    },
    run: (memory, params) =>
      memory.playbooks.revisePlaybook(
        params.playbookId,
        params.instructions,
        params.revisionReason,
        params.sourceSessionId,
      ),
  }),
  operation({
    name: 'createPlaybookFromTask',
    http: { method: 'POST', path: '/v1/playbooks/from-task', status: 201 },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_create_playbook_from_task',
      core: false,
      description:
        'Create a playbook by summarizing the turns of a completed task session into structured instructions.',
    },
    params: {
      title: requiredText('Playbook title'),
      description: requiredText('What this playbook is for'),
      sessionId: requiredText('Session to derive the playbook from'),
      tags: texts('Optional tags'),
      sourceWorkingMemoryId: integer('Optional working memory id that anchors the source task', {
        min: 1,
      }),
    },
    run: async (memory, input) => ({
      playbook: await memory.playbooks.createPlaybookFromTask(input),
    }),
  }),
  operation({
    name: 'usePlaybook',
    http: { method: 'POST', path: '/v1/playbooks/{playbookId:int}/use', ignoresBody: true },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_use_playbook',
      core: true,
      description: 'Record that a playbook was used and return the full playbook record.',
    },
    params: {
      playbookId: recordId('playbookId', 'ID of the playbook that was used', 'playbookId'),
    },
    run: async ({ playbooks }, params) => {
      await playbooks.recordPlaybookUse(params.playbookId);
      return { playbook: await playbooks.getPlaybook(params.playbookId) };
    },
    reply: { http: (used) => ({ recorded: true, ...used }) },
  }),
  operation({
    name: 'getPlaybook',
    http: { method: 'GET', path: '/v1/playbooks/{playbookId:int}' },
    auth: 'tenant',
    params: { playbookId },
    run: async (memory, params) => found(await memory.playbooks.getPlaybook(params.playbookId)),
  }),
  operation({
    name: 'updatePlaybook',
    http: { method: 'PUT', path: '/v1/playbooks/{playbookId:int}' },
    auth: 'tenant',
    params: {
      playbookId,
      title: nonBlank('Playbook title'),
      description: nonBlank('What this playbook is for'),
      instructions: nonBlank('Step-by-step instructions'),
      ...parts,
      status: oneOf(PLAYBOOK_STATUSES, 'Playbook status'),
    },
    run: async (memory, { playbookId: id, ...patch }) =>
      found(await memory.playbooks.updatePlaybook(id, patch)),
  }),
];
