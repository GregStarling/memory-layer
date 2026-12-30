import { matchesScope, type MemoryScope } from '../../contracts/identity.js';
import { ProviderUnavailableError } from '../../contracts/errors.js';
import type {
  NewPlaybook,
  Playbook,
  PlaybookRevision,
  SearchOptions,
  SearchResult,
} from '../../contracts/types.js';
import {
  createPlaybookFromTask,
  redactContent,
  requireOwn,
  revisePlaybook,
  type CreatePlaybookFromTaskInput,
} from '../playbook.js';
import { readable } from '../readable.js';
import { workRedactor, type CapabilityContext } from './context.js';

/**
 * Playbooks namespace (Phase 6.2): reusable procedure documents — CRUD,
 * task-synthesis, revision history, and relevance search.
 */
export interface PlaybooksCapability {
  createPlaybook(input: Omit<NewPlaybook, keyof MemoryScope>): Promise<Playbook>;
  createPlaybookFromTask(input: CreatePlaybookFromTaskInput): Promise<Playbook>;
  revisePlaybook(
    playbookId: number,
    newInstructions: string,
    revisionReason: string,
    sourceSessionId?: string | null,
  ): Promise<{ playbook: Playbook; revision: PlaybookRevision | null }>;
  getPlaybook(id: number): Promise<Playbook | null>;
  listPlaybooks(): Promise<Playbook[]>;
  searchPlaybooks(query: string, options?: SearchOptions): Promise<SearchResult<Playbook>[]>;
  updatePlaybook(
    id: number,
    patch: Omit<Parameters<CapabilityContext['asyncAdapter']['updatePlaybook']>[1], 'rationale'>,
  ): Promise<Playbook | null>;
  recordPlaybookUse(id: number): Promise<void>;
}

export type PlaybooksContext = Pick<CapabilityContext, 'asyncAdapter' | 'config'>;

export function createPlaybooksCapability(ctx: PlaybooksContext): PlaybooksCapability {
  const { asyncAdapter: adapter, config } = ctx;
  const { scope, structuredClient: client, voiceOf } = config;
  const reads = readable(adapter, config);
  const redact = workRedactor(config);
  const isOwn = (book: Playbook) => matchesScope(book, scope);

  return {
    async createPlaybook(input) {
      return adapter.insertPlaybook({
        ...redactContent(input, redact),
        ...scope,
      });
    },

    async createPlaybookFromTask(input) {
      if (!client)
        throw new ProviderUnavailableError(
          'createPlaybookFromTask requires a structuredClient in MemoryManagerConfig',
        );
      return createPlaybookFromTask({
        adapter,
        scope,
        client,
        voiceOf,
        redact,
      }, input);
    },

    revisePlaybook(id, instructions, reason, session) {
      return revisePlaybook(
        adapter,
        scope,
        id,
        instructions,
        reason,
        session,
        redact,
      );
    },

    async getPlaybook(id) {
      const playbook = await reads.getPlaybookById(id);
      return playbook && isOwn(playbook) ? playbook : null;
    },

    async listPlaybooks() {
      return reads.getActivePlaybooks(scope);
    },

    async searchPlaybooks(query, options) {
      return reads.searchPlaybooks(scope, query, options);
    },

    async updatePlaybook(id, patch) {
      const playbook = await adapter.getPlaybookById(id);
      if (!playbook || !isOwn(playbook)) return null;
      await adapter.updatePlaybook(id, redactContent(patch, redact));
      return reads.getPlaybookById(id);
    },

    async recordPlaybookUse(id) {
      requireOwn(await adapter.getPlaybookById(id), scope, id);
      return adapter.recordPlaybookUse(id);
    },
  };
}
