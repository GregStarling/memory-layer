import { describe, expect, it } from 'vitest';

import { formatContextForPrompt } from '../core/formatter.js';
import type { MemoryContext } from '../core/context.js';
import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { Chats, DAY } from './helpers/chats.js';

function makeContext(): MemoryContext {
  const trusted = {
    id: 1,
    tenant_id: 'acme',
    system_id: 'assistant',
    workspace_id: 'default',
    collaboration_id: '',
    scope_id: 'thread-1',
    fact: 'The system must stay local-first.',
    fact_type: 'constraint' as const,
    knowledge_state: 'trusted' as const,
    knowledge_class: 'constraint' as const,
    fact_subject: null,
    fact_attribute: null,
    fact_value: null,
    normalized_fact: 'the system must stay local first',
    slot_key: 'system:constraint:local_first',
    is_negated: false,
    source: 'manual' as const,
    confidence: 'high' as const,
    confidence_score: 0.95,
    grounding_strength: 'strong' as const,
    evidence_count: 2,
    trust_score: 0.95,
    verification_status: 'verified' as const,
    verification_notes: null,
    last_verified_at: 1,
    source_working_memory_id: null,
    source_turn_ids: [1],
    successful_use_count: 0,
    failed_use_count: 0,
    disputed_at: null,
    dispute_reason: null,
    contradiction_score: 0,
    superseded_at: null,
    superseded_by_id: null,
    retired_at: null,
    created_at: 1,
    last_accessed_at: 1,
    access_count: 1,
    schema_version: 1,
  };
  const provisional = { ...trusted, id: 2, fact: 'Retry with smaller batches.', knowledge_state: 'provisional' as const, knowledge_class: 'strategy' as const };
  const disputed = { ...trusted, id: 3, fact: 'Always use Docker.', knowledge_state: 'disputed' as const, disputed_at: 2, dispute_reason: 'contradicted', contradiction_score: 1 };
  return {
    mode: 'coding',
    activeTurns: [],
    workingMemory: null,
    trustedCoreMemory: [trusted],
    taskRelevantKnowledge: [],
    provisionalKnowledge: [provisional],
    disputedKnowledge: [disputed],
    relevantKnowledge: [trusted],
    durableKnowledge: [trusted],
    recentSummaries: [],
    currentObjective: 'Ship trust-aware prompts',
    sessionState: {
      currentObjective: 'Ship trust-aware prompts',
      blockers: [],
      assumptions: [],
      pendingDecisions: [],
      activeTools: [],
      recentOutputs: [],
      updatedAt: 1,
    },
    activeObjectives: [],
    activeState: [],
    associatedKnowledge: [],
    unresolvedWork: [],
    knowledgeSelectionReasons: [],
    debugTrace: {
      scope: {
        normalizedScope: {
          tenant_id: 'acme',
          system_id: 'assistant',
          workspace_id: 'default',
          collaboration_id: '',
          scope_id: 'thread-1',
        },
        scopeSource: 'local',
        scopeLevel: 'scope',
        asOf: null,
      },
      selectedKnowledge: [],
      excludedKnowledge: [],
      associationExpansion: {
        seedKnowledgeIds: [],
        candidateKnowledgeIds: [],
        includedKnowledgeIds: [],
        truncatedKnowledgeIds: [],
        maxSeedKnowledgeItems: 8,
        maxAssociatedKnowledgeItems: 12,
      },
      tokenTrimming: {
        initialTokenEstimate: 100,
        finalTokenEstimate: 100,
        droppedInvariantIds: [],
        droppedTurnIds: [],
        droppedSummaryIds: [],
        droppedPlaybookIds: [],
        droppedAssociatedKnowledgeIds: [],
        droppedKnowledgeIds: [],
      },
    },
    tokenEstimate: 100,
  };
}

describe('formatter trust layout', () => {
  it('shows trusted and task-relevant facts by default, and no section without any', () => {
    const context = makeContext();
    const text = formatContextForPrompt(context);
    expect(text).toContain('Trusted Core Memory');
    expect(text).not.toContain('Task Relevant Knowledge');
    const taskRelevantKnowledge = context.trustedCoreMemory.map((fact) => ({ ...fact, id: 99, fact: 'The office is in Oslo.' }));
    expect(formatContextForPrompt({ ...context, taskRelevantKnowledge })).toContain('Task Relevant Knowledge:\n- The office is in Oslo.');
    expect(text).not.toContain('Provisional Knowledge');
    expect(text).not.toContain('Disputed Knowledge');
  });

  it('can include provisional and disputed sections when requested', () => {
    const text = formatContextForPrompt(makeContext(), {
      includeProvisionalKnowledge: true,
      includeDisputedKnowledge: true,
      includeTrustMetadata: true,
      includeEvidenceMarkers: true,
    });
    expect(text).toContain('Provisional Knowledge');
    expect(text).toContain('Disputed Knowledge');
    expect(text).toContain('evidence=2');
    expect(text).toContain('state=trusted');
  });
});

describe('what the prompt leaves out', () => {
  it.each([
    ['The nightly backup runs on server db-1', 'The nightly backup runs on server db-12'],
    ['Smith may sign invoices above 10000', 'Agent Smith may sign invoices above 10000 in March'],
    ['Refunds are limited to 500', 'Refunds are limited to 5000 euros'],
  ])('shows "%s" beside the longer "%s"', async (short, long) => {
    for (const texts of [[short, long], [long, short]]) {
      const chats = new Chats(wrapSyncAdapter(createInMemoryAdapter()));
      const memory = chats.manager();
      for (const text of texts) {
        await memory.learnFact(text, 'constraint');
        chats.pass(DAY);
      }
      for (const question of [undefined, `${short}?`]) {
        const lines = formatContextForPrompt(await memory.getContext(question)).split('\n');
        for (const text of texts)
          expect(lines.filter((line) => line === `- ${text}` || line.startsWith(`- ${text} [`))).toHaveLength(1);
      }
      await chats.end();
    }
  });

  it('shows a fact once, and again if it holds at another time', () => {
    const context = makeContext();
    const [fact] = context.trustedCoreMemory;
    const copies = [
      { ...fact, id: 7, fact: ' The system must stay  local-first' },
      { ...fact, id: 8, valid_until: 86_400 },
    ];
    const text = formatContextForPrompt({ ...context, taskRelevantKnowledge: copies });
    expect(text.match(/must stay/g)).toHaveLength(2);
    expect(text).toContain('[Valid until 1970-01-02]');
  });

  it('leaves out a quote only if a printed text has all its words', () => {
    const context = makeContext();
    const objective = 'Move the nightly backup to server db-12 with git-annex';
    const sessionState = {
      ...context.sessionState,
      blockers: ['the nightly backup to server db-1', 'the nightly backup to server db-12.'],
      activeTools: ['git', 'server'],
    };
    const text = formatContextForPrompt({ ...context, currentObjective: objective, sessionState });
    expect(text).toContain('Blockers: the nightly backup to server db-1\n');
    expect(text).toContain('Active Tools: git | server\n');
  });

  it.each([true, false])('names what is open, whatever is asked (compacted: %s)', async (isCompacted) => {
    const chats = new Chats(wrapSyncAdapter(createInMemoryAdapter()));
    const monitorPolicy = { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 };
    const memory = chats.manager({ monitorPolicy });
    const said = [
      'The harbour hall is booked for the party.',
      'We are blocked on the permit from the port office.',
      'Next we need to order the badges.',
      'The caterer is Two Forks.',
    ];
    for (const text of said) await memory.processTurn('user', text);
    if (isCompacted) await memory.forceCompact();
    for (const question of [undefined, 'Who is the caterer?', 'What is still open?']) {
      const context = await memory.getContext(question);
      expect(context.activeTurns).toHaveLength(isCompacted ? 0 : 4);
      const prompt = formatContextForPrompt(context);
      expect(prompt).toContain('blocked on the permit from the port office');
      // A turn that the host sends beside the prompt is enough for what is not blocked.
      const badges = 'we need to order the badges';
      const all = [prompt, ...context.activeTurns.map(({ content }) => content)].join('\n');
      expect(all).toContain(badges);
      if (!question) expect(prompt).toContain(badges);
      expect(formatContextForPrompt({ ...context, activeTurns: [] })).toContain(badges);
    }
    await chats.end();
  });
});
