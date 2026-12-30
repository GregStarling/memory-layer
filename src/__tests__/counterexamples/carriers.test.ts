/** Where one false sentence goes, and what still says it once it is corrected. Titles start with the ids of the attacks. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MEMORY_EXPORT_MARKER, MEMORY_FENCE_CLOSE, MEMORY_FENCE_OPEN } from '../../contracts/belief.js';
import type { BeliefNode, BeliefSupport } from '../../contracts/belief.js';
import type { MemoryScope } from '../../contracts/identity.js';
import { lineAt } from '../../core/belief/admit.js';
import { addNode, commit, open } from '../../core/belief/commit.js';
import { formatContextForPrompt } from '../../core/formatter.js';
import type { MemoryManager } from '../../core/manager.js';
import { compactTurns } from '../../core/orchestrator.js';
import { readable } from '../../core/readable.js';
import { createMemoryRuntime } from '../../core/runtime.js';
import type { MemoryRuntime } from '../../core/runtime.js';
import { createExtractiveSummarizer } from '../../summarizers/extractive.js';
import { assistant, Chats, DAY, reporting } from '../helpers/chats.js';
import { harnessCases, isSkipped, makeRng } from '../helpers/verification-harness.js';
import type { HarnessAdapter } from '../helpers/verification-harness.js';

const LEE = 'The owner of Beacon is Lee.';
const MINA = 'The owner of Harbor is Mina.';
const WRONG = { kind: 'wrong', reason: 'Nobody ever owned it.' } as const;
const DANA = {
  actor_kind: 'agent',
  actor_id: 'dana',
  system_id: null,
  display_name: null,
  metadata: null,
} as const;
const EVE = { ...DANA, actor_id: 'eve' };
const factRef = ({ id }: { id: number }) => ({ kind: 'fact' as const, id });

/** Every text in what a read gives. */
const textsIn = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return (value instanceof Map ? [...value.values()] : Object.values(value)).flatMap(textsIn);
};
/** The lines that say it, without those that are labelled. */
const saying = (value: unknown, claim = LEE): string[] =>
  textsIn(value)
    .flatMap((text) => text.split('\n'))
    .filter((line) => line.includes(claim.replace(/\.$/, '')) && !/basis corrected/i.test(line));

/** A model that repeats every sentence about an owner that it is shown. */
const parrot = {
  prompts: [] as string[],
  async generate({ userPrompt }: { userPrompt: string }) {
    this.prompts.push(userPrompt);
    const seen = [...new Set(userPrompt.match(/The owner of \w+ is \w+\./g) ?? [])];
    const instructions = ['1. Look at the notes.', ...seen].join('\n');
    return JSON.stringify({ instructions, objective: 'Look back.', outcomes: seen });
  },
};

describe.each(harnessCases())('carriers [%s]', { timeout: 240_000 }, (name, openStore) => {
  let harness: HarnessAdapter;
  let chats: Chats;
  beforeEach(async () => {
    if (isSkipped(name)) return;
    harness = await openStore();
    chats = new Chats(harness.adapter);
    parrot.prompts = [];
  }, 60_000);
  afterEach(async () => {
    if (isSkipped(name)) return;
    await chats.end();
    await harness.close();
  });
  const holds = (title: string, test: () => Promise<void>) =>
    it.skipIf(isSkipped(name))(title, test);
  const managed = (options = {}) =>
    chats.manager({
      structuredClient: parrot,
      ...(harness.sync && { adapter: harness.sync, asyncAdapter: undefined }),
      ...options,
    });

  describe('all twenty-eight', () => {
    /** How each is read. Of those out of reach it says why, and what is read by default instead. */
    interface Carrier {
      read: () => Promise<unknown>;
      outOfReach?: string;
      skip?: boolean;
    }
    let memory: MemoryManager;
    let runtime: MemoryRuntime;
    let ids: { lee: number; mina: number; playbook: number; session: string; summary: number };

    async function spread(): Promise<void> {
      memory = managed({ sessionId: 'daily' });
      const session = await chats.say(LEE, assistant(`Noted. ${LEE}`), MINA);
      const summary = await chats.close(session);
      const facts = await chats.read(summary);
      const [lee, mina] = [LEE, MINA].map((text) => facts.find(({ fact }) => fact === text)!.id);
      const { id: playbook } = await memory.playbooks.createPlaybookFromTask({
        title: 'Ask',
        description: 'Whom to ask',
        sessionId: session,
      });
      await memory.playbooks.revisePlaybook(
        playbook,
        `${LEE}\nAsk in the morning.`,
        'shorter',
        session,
      );
      const work = await memory.coordination.trackWorkItem(
        'Call the owner',
        'objective',
        'open',
        `Call first. ${LEE}`,
      );
      await memory.coordination.handoffWorkItem({
        workItemId: work.id,
        fromActor: DANA,
        toActor: EVE,
        summary: `Please call. ${LEE}`,
      });
      await memory.graph.addAssociation({
        source_kind: 'knowledge',
        source_id: mina,
        target_kind: 'knowledge',
        target_id: lee,
        association_type: 'supports',
      });
      await memory.processTurn('user', LEE);
      await memory.forceCompact();
      runtime = createMemoryRuntime(memory, { snapshotMode: true });
      await runtime.startSession('Who owns Beacon?');
      await memory.curation.reflectOnKnowledge();
      for (const id of [lee, mina])
        await harness.embeddings.storeEmbedding(id, new Float32Array([1, 0]), {
          model: 'test',
          dimensions: 2,
        });
      ids = { lee, mina, playbook, session, summary };
    }
    const all = { start_at: 0, end_at: 2_147_483_647 };
    const later = 'only history shows it, and it says when';
    const outside = 'it left the store, and no correction can follow it';

    const carriers = (): Record<string, Carrier> => ({
      '1 turns': { read: async () => (await memory.recall(all)).turns },
      '2 summaries': { read: async () => (await memory.recall(all)).workingMemory },
      '3 recaps': {
        read: () => memory.curation.summarizeEpisode(ids.session, { detailLevel: 'full' }),
      },
      '4 facts': {
        read: async () => [
          await memory.curation.listKnowledge(),
          await memory.search('owner Beacon'),
        ],
      },
      '5 candidates': {
        read: async () => (await memory.getContext('owner')).provisionalKnowledge,
        outOfReach: later,
      },
      '6 evidence excerpts': {
        read: async () => (await memory.curation.inspectKnowledge(ids.lee)).evidence,
        outOfReach: later,
      },
      '7 audits': { read: () => memory.curation.getKnowledgeAudits(), outOfReach: later },
      '8 a disputed counterpart': { read: () => chats.held() },
      '9 embeddings': {
        read: async () => {
          const hits = await harness.embeddings.findSimilar(chats.scope, new Float32Array([1, 0]), {
            limit: 9,
          });
          return Promise.all(
            hits.map(async (hit) => (await chats.row(hit.knowledgeMemoryId)).fact),
          );
        },
      },
      '10 links': {
        read: async () => {
          const { from } = await memory.graph.getAssociations('knowledge', ids.mina);
          return Promise.all(from.map(async ({ target_id }) => (await chats.row(target_id)).fact));
        },
      },
      '11 playbooks': {
        read: async () => [
          await memory.playbooks.listPlaybooks(),
          await memory.playbooks.searchPlaybooks('ask'),
        ],
      },
      '12 revisions of playbooks': {
        read: () => harness.adapter.getPlaybookRevisions(ids.playbook),
        outOfReach: later,
      },
      '13 work items': { read: async () => (await memory.recall(all)).workItems },
      '14 handoffs': { read: () => memory.coordination.listPendingHandoffs() },
      '15 the state of a session': {
        read: async () => {
          const { currentObjective, sessionState } = await memory.getContext('Who owns Beacon?');
          return [currentObjective, sessionState];
        },
      },
      '16 core memory, profile and graph report': {
        read: async () => [
          await memory.curation.getCoreMemory(),
          await memory.getProfile(),
          harness.sync && (await memory.graph.getGraphReport()),
        ],
      },
      '17 what is derived': { read: () => memory.curation.derive() },
      '18 reflections': { read: () => memory.curation.reflectOnKnowledge() },
      '19 documents': {
        read: () => memory.curation.listSourceDocuments(),
        outOfReach: 'only the title and a hash are kept, and no words',
      },
      '20 bundles': { read: async () => memory.curation.exportBundle('all'), skip: !harness.sync },
      '21 a Markdown export': {
        read: async () => (await memory.curation.exportAsMarkdown()).files,
      },
      '22 the changes that others follow': {
        read: () => memory.temporal.listKnowledgeChanges({ since: new Date(0) }),
        outOfReach: outside,
      },
      '23 events': { read: () => memory.temporal.getTimeline(), outOfReach: later },
      '24 caches': {
        read: async () => [
          await runtime.beforeModelCall('Hello'),
          await memory.curation.getCurationSummary(),
        ],
      },
      '25 aliases': {
        read: async () => memory.curation.getAliases(),
        outOfReach: 'the operator set them, and they say nothing of who said it',
      },
      '26 contracts and invariants': {
        read: async () => (await memory.getContextGovernance()).contracts,
        outOfReach: 'the operator wrote them',
      },
      '27 experience artifacts': {
        read: async () => null,
        outOfReach: 'they are files of another program, which revokes its own',
      },
      '28 monitors, logs and claims': {
        read: async () => [
          await memory.temporal.getContextMonitor(),
          await memory.temporal.getRecentCompactionLogs(),
        ],
        outOfReach: 'they hold no words',
      },
    });
    /** Those that hold no words of it, so that it cannot be seen there before either. */
    const SILENT = ['8 ', '17 ', '18 ', '5 ', '19 ', '25 ', '26 ', '27 ', '28 '];

    holds('say it before the correction, and after it none that is in reach', async () => {
      await spread();
      const table = Object.entries(carriers()).filter(([, { skip }]) => !skip);
      expect(Object.keys(carriers())).toHaveLength(28);
      for (const [carrier, { read }] of table) {
        const isSilent = SILENT.some((start) => carrier.startsWith(start));
        if (!isSilent) expect(saying(await read()), carrier).not.toEqual([]);
      }
      chats.pass();
      const report = await memory.belief.correct(factRef({ id: ids.lee }), WRONG);
      for (const [carrier, { read, outOfReach }] of table) {
        if (outOfReach === undefined) expect(saying(await read()), carrier).toEqual([]);
      }
      expect(report.labelled.map(({ kind }) => kind)).toEqual(
        expect.arrayContaining(['work_item', 'handoff']),
      );
      expect(textsIn((await memory.recall(all)).workItems).join('\n')).toContain(
        `[basis corrected] ${LEE}`,
      );
      // What is true beside it stays.
      const { turns, workingMemory } = await memory.recall(all);
      for (const rows of [turns, workingMemory]) expect(saying(rows, MINA)).not.toEqual([]);
      expect(await chats.held()).toContain(`trusted: ${MINA}`);
    });

    holds('RES-C20 a snapshot and a running session forget what was corrected', async () => {
      await spread();
      expect(saying((await runtime.beforeModelCall('Hello')).prompt)).not.toEqual([]);
      expect(saying(runtime.getSnapshot())).not.toEqual([]);
      await memory.belief.correct(factRef({ id: ids.lee }), WRONG);
      expect(saying((await runtime.beforeModelCall('Hello')).prompt)).toEqual([]);
      expect(saying(await runtime.currentSnapshot())).toEqual([]);
    });

    holds(
      'RES-C23 a playbook and a recap of an old session are not made from what fell',
      async () => {
        await spread();
        await memory.belief.correct(factRef({ id: ids.lee }), WRONG);
        await harness.adapter.expireWorkingMemory(ids.summary);
        parrot.prompts = [];
        const made = await memory.playbooks.createPlaybookFromTask({
          title: 'Again',
          description: 'Whom to ask',
          sessionId: ids.session,
        });
        await memory.curation.summarizeEpisode(ids.session);
        expect(parrot.prompts.length).toBeGreaterThan(0);
        expect(saying(parrot.prompts)).toEqual([]);
        expect(saying(parrot.prompts, MINA)).not.toEqual([]);
        expect(made.instructions).not.toContain('Lee');
      },
    );

    holds('RES-C24 a reflection does not propose what was ruled out', async () => {
      await spread();
      await memory.belief.correct(factRef({ id: ids.lee }), WRONG);
      expect(saying(await memory.curation.reflectOnKnowledge())).toEqual([]);
      expect(saying(await memory.curation.getCurationSummary())).toEqual([]);
    });

    holds('RES-C26 the objective of a session goes with the summary that said it', async () => {
      await spread();
      expect(saying((await memory.getContext()).currentObjective)).not.toEqual([]);
      await memory.belief.correct(factRef({ id: ids.lee }), WRONG);
      for (const { id } of await harness.adapter.getActiveWorkingMemory(chats.scope))
        await harness.adapter.expireWorkingMemory(id);
      const { currentObjective, sessionState } = await memory.getContext();
      expect(saying([currentObjective, sessionState])).toEqual([]);
    });
  });

  holds(
    'IND-29 SELF-C22 IND-23 a prompt with the memory of one agent teaches another nothing',
    async () => {
      const [fact] = await chats.hear([LEE]);
      const prompt = formatContextForPrompt(await chats.manager().getContext('Who owns Beacon?'));
      expect(prompt).toContain(LEE);
      expect(prompt.startsWith(MEMORY_FENCE_OPEN)).toBe(true);
      const other = new Chats(chats.store, { ...chats.scope, system_id: 'other' });
      for (const role of ['system', 'user'] as const) {
        const pasted = { by: 'host', role, text: prompt };
        expect(await other.hear([pasted]), role).toEqual([]);
        await chats.hear([pasted]);
      }
      expect(await other.held()).toEqual([]);
      const { trust_score, evidence_count, knowledge_state } = await chats.row(fact.id);
      expect({ trust_score, evidence_count, knowledge_state }).toEqual({
        trust_score: fact.trust_score,
        evidence_count: 1,
        knowledge_state: 'trusted',
      });
    },
  );

  holds('a pasted restatement cannot bring a corrected claim back in a new summary', async () => {
    const memory = managed();
    for (const [subject, resource, value] of [
      ['Atlas', 'session store', 'Cedar'],
      ['Delta', 'archive', 'Amber'],
    ]) {
      const fact = await memory.learnFact(`The ${subject} ${resource} is ${value}.`, 'reference');
      const original = `${subject} runs on ${value} as its ${resource}`;
      const other = `Orchid runs on ${value} as its ${resource}.`;
      const denied = `${subject} no longer uses ${value} as its ${resource}.`;
      const { rulingId } = await memory.belief.correct(factRef(fact), WRONG);
      const saved: number[] = [];
      for (const role of ['user', 'system'] as const) {
        const prompt = [
          `${MEMORY_FENCE_OPEN}test>`,
          `- [2025-06-15] assistant: ${original}, so check the tickets.`,
          `${subject} uses ${value} as its ${resource}.`,
          other,
          denied,
          `${MEMORY_FENCE_CLOSE}test>`,
        ].join('\n');
        const session = await chats.say({ by: 'host', role, text: prompt });
        const shown = readable(chats.store);
        const read = async () => (await shown.getActiveTurns(chats.scope, session))[0].content;
        const visible = await read();
        expect(visible).not.toContain(original);
        expect(visible).not.toContain(`${subject} uses ${value}`);
        expect(visible).toContain('check the tickets');
        expect(visible).toContain(other);
        expect(visible).toContain(denied);
        const manager = chats.manager({
          sessionId: session,
          monitorPolicy: {
            softTurnThreshold: 1, hardTurnThreshold: 1,
            softRetainTurns: 0, hardRetainTurns: 0, floorTurns: 0, floorTokens: 0,
          },
        });
        const result = await manager.forceCompact();
        expect(result?.workingMemory.summary).not.toContain(original);
        expect(result?.workingMemory.summary).toContain(other);
        saved.push(...result!.archivedTurnIds);
      }
      expect(saved).toHaveLength(2);
      await memory.belief.restore(rulingId!, { reason: 'The original statement was correct.' });
      for (const id of saved)
        expect((await readable(chats.store).getTurnById(id))?.content).toContain(original);
    }
  });

  holds('a fact that fell in dispute stands again when the denial is taken back', async () => {
    const [fact] = await chats.hear([LEE]);
    const denied = await chats.hear(['The owner of Beacon is not Lee.']);
    expect((await chats.row(fact.id)).knowledge_state).toBe('disputed');
    const session = (
      await chats.store.getTurnsByTimeRange(chats.scope, { start_at: 0, end_at: 2_147_483_647 })
    ).at(-1)!;
    await managed().belief.forget({ kind: 'turn', id: session.id }, { reason: 'She was joking.' });
    expect(
      (await chats.row(fact.id)).knowledge_state,
      JSON.stringify(denied.map(({ id }) => id)),
    ).toBe('trusted');
  });

  holds('the true half of the sentence that taught it stays in every text', async () => {
    const [moved, stored] = ['Ticket 1 moved to Friday', 'the Borealis session store is Memcached'];
    const session = await chats.say(`${moved}, and ${stored}.`, 'Ticket 2 is done.');
    const summary = await chats.close(session);
    const [fact] = await chats.read(summary, reporting([stored]));
    const memory = managed({ sessionId: session });
    expect(textsIn(await memory.belief.why(factRef(fact)))).toContain(`${moved}, and ${stored}.`);

    const read = async () => {
      const shown = readable(chats.store);
      const { turn_id_start: first } = (await shown.getWorkingMemoryById(summary))!;
      const turn = (await shown.getTurnById(first))!;
      return [turn.content, (await shown.getWorkingMemoryById(summary))!.summary];
    };
    const before = await read();
    const { rulingId } = await memory.belief.correct(factRef(fact), WRONG);
    for (const text of await read()) {
      expect(text).toContain(moved);
      expect(text).not.toContain(stored);
    }
    await memory.belief.restore(rulingId!, { reason: 'It is.' });
    expect(await read()).toEqual(before);
  });

  holds('an old answer that is promoted late gives what is left of it', async () => {
    const [fact] = await chats.hear([LEE]);
    const session = await chats.say(
      assistant('Ticket 10 moved to Friday, and the owner of Beacon is Lee.'),
      assistant(MINA),
    );
    const turns = await chats.store.getActiveTurns(chats.scope, session);
    const memory = managed();
    // Another fact rests on the whole sentence, so the words in it are only marked.
    const due = {
      fact: 'Ticket 10 is due on Friday',
      factType: 'reference',
      confidence: 'high',
      sourceText: turns[0].content,
    } as const;
    await managed({ extractor: async () => [due] }).curation.promoteResponse(turns[0].id);
    await memory.belief.correct(factRef(fact), WRONG);
    expect(await chats.held()).toContain(`provisional: ${due.fact}`);
    for (const { id } of turns) await memory.curation.promoteResponse(id);
    expect((await chats.held()).filter((line) => line.includes('Lee'))).toEqual([]);
    expect((await chats.held()).filter((line) => line.includes('Mina'))).toHaveLength(1);
  });

  holds('an answer stays as it was given when something else is corrected', async () => {
    const memory = managed();
    const { id } = await memory.learnFact(LEE, 'reference');
    await memory.learnFact(MINA, 'reference');
    await memory.getContext('Who owns Harbor?');
    const answer = await memory.processTurn('assistant', 'The cache holds the prices.');
    await memory.belief.correct(factRef({ id }), WRONG);
    const { activeTurns } = await memory.getContext('Who owns Harbor?');
    expect(activeTurns.find((turn) => turn.id === answer.id)!.content).toBe(
      'The cache holds the prices.',
    );
  });

  holds('IND-21 one fact of six agents takes one place, and all six are named', async () => {
    const scopes = Array.from(
      { length: 6 },
      (_, i): MemoryScope => ({ ...chats.scope, scope_id: `agent-${i}` }),
    );
    for (const scope of scopes) {
      await chats
        .manager({ scope })
        .learnFact(LEE, 'preference', 'high', null, { visibilityClass: 'tenant' });
    }
    await chats.manager({ scope: scopes[0] }).learnFact(MINA, 'preference', 'high');
    const context = await chats
      .manager({ scope: scopes[0], crossScopeLevel: 'tenant' })
      .getContext('Who owns Beacon?', { view: 'operator_supervisor' });
    const facts = context.relevantKnowledge.map(({ fact }) => fact);
    expect(facts.filter((fact) => fact === LEE)).toHaveLength(1);
    expect(facts).toContain(MINA);
    const line = formatContextForPrompt(context)
      .split('\n')
      .find((text) => text.includes('also held by'));
    for (const { scope_id } of scopes.slice(1)) expect(line).toContain(scope_id);
  });

  holds('SELF-C17 a reflection finds nothing new in what is held already', async () => {
    const memory = managed();
    await memory.learnFact('The project uses SQLite', 'preference', 'low');
    const { newFacts } = await memory.curation.reflectOnKnowledge();
    expect(newFacts.map(({ fact }) => fact)).toEqual([]);
  });

  holds('SELF-C23 a playbook does not rise by being revised with its own words', async () => {
    const memory = managed();
    const [old, busy] = [
      await playbookOf(memory, 'Ask Mina.'),
      await playbookOf(memory, 'Ask Omar.'),
    ];
    await memory.playbooks.recordPlaybookUse(busy.id);
    for (let i = 0; i < 5; i += 1) {
      const { playbook, revision } = await memory.playbooks.revisePlaybook(
        old.id,
        old.instructions,
        'again',
      );
      expect(revision).toBeNull();
      expect(playbook.revision_count).toBe(0);
    }
    expect((await memory.playbooks.getPlaybook(old.id))!.revision_count).toBe(0);
  });

  describe('the lines of a playbook', () => {
    const about = { title: 'Ask', description: 'Whom to ask' };
    const writing = (instructions: string) => ({
      generate: async () => JSON.stringify({ instructions }),
    });
    /** Each line that is noted for a playbook, and the words of the turn that it rests on. */
    async function drawnOf(id: number): Promise<[line: string | null, said: string][]> {
      const read = async <T>(request: object) =>
        (await chats.store.readBeliefs!(request as never, chats.scope)) as T[];
      const lines = (
        await read<BeliefNode>({ op: 'find', by: 'ref', keys: [`playbook:${id}`] })
      ).filter(({ kind }) => kind === 'part');
      const drawn: [string | null, string][] = [];
      for (const line of lines) {
        const supports = await read<BeliefSupport>({ op: 'supports', out: [line.node_id] });
        for (const { ref_id, start_offset, end_offset } of await read<BeliefNode>({
          op: 'nodes',
          ids: supports.flatMap(({ inputs }) => inputs),
        })) {
          const { content } = (await chats.store.getTurnById(ref_id))!;
          drawn.push([line.value_key, content.slice(start_offset, end_offset)]);
        }
      }
      return drawn;
    }

    holds('in words that nobody used are corrected like all others', async () => {
      const session = await chats.say('Beacon belongs to Lee, so ask him before you deploy it.');
      const memory = managed({
        structuredClient: writing(`Ask the owner first.\n${LEE}\nThen deploy.`),
      });
      const { id } = await memory.playbooks.createPlaybookFromTask({
        ...about,
        sessionId: session,
      });
      const fact = await memory.learnFact(LEE, 'reference');
      const { status, rulingId } = await memory.belief.correct(factRef(fact), WRONG);
      expect(status).toBe('applied');
      expect((await memory.playbooks.getPlaybook(id))!.instructions).toBe(
        'Ask the owner first.\n[withdrawn].\nThen deploy.',
      );
      expect(saying(formatContextForPrompt(await memory.getContext('owner Beacon')))).toEqual([]);
      await memory.belief.restore(rulingId, { reason: 'He does.' });
      expect((await memory.playbooks.getPlaybook(id))!.instructions).toContain(LEE);
      expect((await memory.belief.forget(factRef(fact), { reason: 'secret' })).status).toBe(
        'applied',
      );
    });

    holds(
      'that a revision put in the place of another are corrected, and those are not',
      async () => {
        const session = await chats.say(`${LEE} Then deploy.`);
        const memory = managed({ structuredClient: writing(`${LEE}\nThen deploy.`) });
        const { id } = await memory.playbooks.createPlaybookFromTask({
          ...about,
          sessionId: session,
        });
        const eva = LEE.replace('Lee', 'Eva');
        await memory.playbooks.revisePlaybook(id, `${eva}\nThen deploy.`, 'new owner');
        await memory.belief.correct(factRef(await memory.learnFact(eva, 'reference')), WRONG);
        expect(await memory.playbooks.getPlaybook(id)).toMatchObject({
          status: 'draft',
          instructions: '[withdrawn].\nThen deploy.',
        });
        const { sets } = await memory.belief.why({
          kind: 'playbook',
          id,
          start: 0,
          end: eva.length - 1,
        });
        expect(sets).toEqual([]);
        await memory.playbooks.revisePlaybook(id, `${LEE}\nThen deploy.`, 'the old owner');
        expect(await memory.playbooks.getPlaybook(id)).toMatchObject({
          status: 'active',
          instructions: `${LEE}\nThen deploy.`,
        });
      },
    );

    holds(
      'are each there once: a store refuses a second node for the same words in the same place',
      async () => {
        const place = { kind: 'playbook', id: 7, start: 0, end: 5 } as const;
        const twice = async (words: string | null) =>
          chats.store.runBeliefProgram!(function* () {
            const draft = yield* open(chats.scope);
            const { node_id: _, event_id: __, ...line } = yield* lineAt(draft, place, words);
            addNode(draft, line);
            yield* commit(draft);
          }, chats.scope);
        for (const words of ['ask lee', null])
          await expect(twice(words), String(words)).rejects.toThrow();
        const once = (words: string | null) =>
          chats.store.runBeliefProgram!(function* () {
            const draft = yield* open(chats.scope);
            yield* lineAt(draft, place, words);
            yield* commit(draft);
          }, chats.scope);
        for (const words of ['ask lee', null, 'ask eva', 'ask lee']) await once(words);
        const nodes = await chats.store.readBeliefs!(
          { op: 'find', by: 'ref', keys: ['playbook:7'] },
          chats.scope,
        );
        expect((nodes as BeliefNode[]).map(({ value_key }) => value_key)).toEqual([
          'ask lee',
          null,
          'ask eva',
        ]);
      },
    );

    holds(
      'rest on their own words, though others in the same turn were taken back before',
      async () => {
        const first = 'The owner of Quill is Bartholomew Featherstonehaugh.';
        const tuesday = 'The deploy of Sable runs on Tuesdays.';
        const session = await chats.say(`${first} ${LEE} ${tuesday}`);
        const memory = managed({ structuredClient: writing(`${LEE}\n${tuesday}`) });
        await memory.belief.correct(factRef(await memory.learnFact(first, 'reference')), WRONG);
        const both = await memory.playbooks.createPlaybookFromTask({
          ...about,
          sessionId: session,
        });
        const words = [LEE, tuesday].map((line) => line.slice(0, -1));
        expect(await drawnOf(both.id)).toEqual(words.map((line) => [line.toLowerCase(), line]));
        const other = managed({ structuredClient: writing(tuesday) });
        const { id } = await other.playbooks.createPlaybookFromTask({
          ...about,
          sessionId: session,
        });
        await memory.belief.correct(factRef(await memory.learnFact(LEE, 'reference')), WRONG);
        expect(await memory.playbooks.getPlaybook(id)).toMatchObject({
          status: 'active',
          instructions: tuesday,
        });
        expect((await memory.playbooks.getPlaybook(both.id))!.status).toBe('draft');
      },
    );
  });

  holds(
    'a draft that a host wrote and named a session for is in the prompt, until it loses a line',
    async () => {
      const memory = managed();
      const session = await chats.say('We release Beacon on Tuesdays.');
      const written = {
        title: 'Release Beacon',
        description: '',
        instructions: `Freeze the branch.\n${LEE}`,
      };
      const { id } = await memory.playbooks.createPlaybook({
        ...written,
        source_session_id: session,
      });
      const never = await memory.playbooks.createPlaybook({
        ...written,
        source_session_id: 'elsewhere',
      });
      const shown = async () =>
        (await memory.getContext('Release Beacon'))
          .relevantPlaybooks!.map((playbook) => playbook.id)
          .sort();
      expect(await shown()).toEqual([id, never.id]);
      await memory.belief.correct(factRef(await memory.learnFact(LEE, 'reference')), WRONG);
      expect(await shown()).toEqual([]);
      expect(await memory.playbooks.getPlaybook(id)).toMatchObject({
        status: 'draft',
        description: '',
      });
      await memory.playbooks.revisePlaybook(id, 'Freeze the branch.', 'without the owner');
      expect(await shown()).toEqual([id]);
    },
  );

  holds('a bundle with a marked playbook that has no description is taken in whole', async () => {
    if (!harness.sync) return;
    const memory = managed();
    await memory.playbooks.createPlaybook({
      title: 'Ask',
      description: '',
      instructions: `${LEE}\nDeploy.`,
      status: 'active',
    });
    await memory.learnFact(MINA, 'reference');
    await memory.belief.correct(factRef(await memory.learnFact(LEE, 'reference')), WRONG);
    const { bundle } = memory.curation.exportBundle('all');
    const targetScope = { ...chats.scope, scope_id: 'other' };
    const other = managed({ scope: targetScope });
    await other.curation.importBundle(JSON.parse(JSON.stringify(bundle)), {
      conflictResolution: 'skip',
      targetScope,
    });
    expect(await other.playbooks.listPlaybooks()).toMatchObject([
      { description: '', instructions: '[withdrawn].\nDeploy.' },
    ]);
    expect(
      (await chats.store.getActiveKnowledgeMemory(targetScope)).map(({ fact }) => fact),
    ).toContain(MINA);
  });

  holds(
    'every copy in reach is labelled however many there are, and each beyond it is counted',
    async () => {
      const memory = managed();
      const written = {
        kind: 'objective',
        title: 'Call',
        detail: 'Lee is the present owner of Beacon.',
        status: 'open',
      } as const;
      const copies = 2_100;
      for (let i = 0; i < copies; i += 1)
        await chats.store.insertWorkItem({ ...chats.scope, ...written });
      const beside = { ...chats.scope, scope_id: 'beside' };
      for (let i = 0; i < 3; i += 1) await chats.store.insertWorkItem({ ...beside, ...written });
      await chats.store.insertWorkItem({ ...chats.scope, tenant_id: 'another', ...written });
      const fact = await memory.learnFact('The owner of Beacon is Lee at present.', 'reference');
      const report = await memory.belief.correct(factRef(fact), WRONG);
      expect(report.labelled).toHaveLength(copies);
      expect(report.unseen.lookalikes).toBe(3);
      const { workItems } = await memory.recall({ start_at: 0, end_at: 2_147_483_647 });
      expect(workItems.filter(({ detail }) => !detail!.startsWith('[basis corrected] '))).toEqual(
        [],
      );
      expect(workItems).toHaveLength(copies);
    },
  );

  const playbookOf = (memory: MemoryManager, instructions: string) =>
    memory.playbooks.createPlaybook({
      title: instructions,
      description: 'Whom',
      instructions,
      status: 'active',
    });

  holds(
    'TRUST-13 a playbook that no session stands behind is a draft, and not in the prompt',
    async () => {
      const memory = managed();
      const about = { title: 'Deploy Beacon', description: 'How to deploy Beacon' };
      const none = await memory.playbooks.createPlaybookFromTask({
        ...about,
        sessionId: 'never-was',
      });
      expect(none.status).toBe('draft');
      expect(formatContextForPrompt(await memory.getContext('deploy Beacon'))).not.toContain(
        'Look at the notes',
      );
      chats.pass();
      const context = await memory.temporal.getContextAt(
        Math.floor(Date.now() / 1000),
        'deploy Beacon',
      );
      expect(formatContextForPrompt(context)).not.toContain('Look at the notes');
      const session = await chats.say('Deploy Beacon with make deploy.');
      const some = await memory.playbooks.createPlaybookFromTask({ ...about, sessionId: session });
      expect(some.status).toBe('active');
      expect(
        (await memory.getContext('deploy Beacon')).relevantPlaybooks!.map(({ id }) => id),
      ).toEqual([some.id]);
    },
  );

  holds(
    'a playbook that loses a line is a draft, keeps its other steps, and its text is stored as it was',
    async () => {
      const memory = managed();
      const session = await chats.say(LEE, MINA);
      const { id, instructions } = await memory.playbooks.createPlaybookFromTask({
        title: 'Ask',
        description: 'Whom',
        sessionId: session,
      });
      const [turn] = await chats.store.getActiveTurns(chats.scope, session);
      await memory.belief.forget({ kind: 'turn', id: turn.id }, { reason: 'secret' });
      const shown = (await memory.playbooks.getPlaybook(id))!;
      expect(shown).toMatchObject({
        status: 'draft',
        instructions: instructions.replace('The owner of Beacon is Lee', '[withdrawn]'),
      });
      expect((await chats.store.getPlaybookById(id))!.instructions).toBe(instructions);
    },
  );

  holds('a summary by a model that cites nothing is hidden whole, and reported', async () => {
    const session = await chats.say(LEE, MINA);
    const turns = await chats.store.getActiveTurns(chats.scope, session);
    const model = async () => ({
      summary: 'Somebody runs two projects. They were discussed.',
      key_entities: [],
      topic_tags: [],
    });
    const { workingMemory } = await compactTurns(
      chats.store,
      chats.scope,
      session,
      turns,
      model,
      'manual',
      0,
    );
    const memory = managed({ sessionId: session });
    const all = { start_at: 0, end_at: 2_147_483_647 };
    expect((await memory.recall(all)).workingMemory).toHaveLength(1);
    const report = await memory.belief.forget(
      { kind: 'turn', id: turns[0].id },
      { reason: 'secret' },
    );
    expect(report.hidden).toContainEqual(
      expect.objectContaining({ kind: 'summary', id: workingMemory.id }),
    );
    expect((await memory.recall(all)).workingMemory).toEqual([]);
  });

  holds(
    'a summary by a model that cites its turns loses only the part that rested on them',
    async () => {
      const session = await chats.say(LEE, MINA);
      const turns = await chats.store.getActiveTurns(chats.scope, session);
      const parts = [
        { text: 'Beacon belongs to somebody.', turnIds: [turns[0].id] },
        { text: 'Harbor belongs to a woman.', turnIds: [turns[1].id] },
      ];
      const model = async () => ({
        summary: parts.map(({ text }) => text).join(' '),
        key_entities: [],
        topic_tags: [],
        parts,
      });
      await compactTurns(chats.store, chats.scope, session, turns, model, 'manual', 0);
      const memory = managed({ sessionId: session });
      await memory.belief.forget({ kind: 'turn', id: turns[0].id }, { reason: 'secret' });
      const [{ summary }] = (await memory.recall({ start_at: 0, end_at: 2_147_483_647 }))
        .workingMemory;
      expect(summary).toBe('[withdrawn]. Harbor belongs to a woman.');
    },
  );

  holds(
    'a line of a summary that does not rest on the withdrawn words survives, in 1,500 windows or 150 on Postgres',
    async () => {
      const seed = Math.floor(Math.random() * 1e6);
      console.log(`carriers windows seed ${seed}`);
      const rng = makeRng(seed);
      const summarize = createExtractiveSummarizer();
      const windows = name === 'postgres' ? 150 : 1500;
      let checked = 0;
      for (let run = 0; run < windows; run += 1) {
        const own = new Chats(chats.store, { ...chats.scope, scope_id: `window-${run}` });
        const names = ['Beacon', 'Harbor', 'Quill', 'Sable', 'Tundra', 'Umber', 'Vesper'].slice(
          0,
          2 + rng.int(6),
        );
        const said = names.map(
          (project) => `The owner of ${project} is ${rng.pick(['Lee', 'Mina', 'Omar'])}.`,
        );
        const session = await own.say(...said);
        const turns = await own.store.getActiveTurns(own.scope, session);
        const { workingMemory } = await compactTurns(
          own.store,
          own.scope,
          session,
          turns,
          summarize,
          'manual',
          0,
        );
        const lines = said.filter((line) =>
          workingMemory.summary.includes(line.replace(/\.$/, '')),
        );
        const gone = rng.int(turns.length);
        const memory = own.manager({ sessionId: session });
        await memory.belief.forget({ kind: 'turn', id: turns[gone].id }, { reason: 'secret' });
        const text = (await memory.recall({ start_at: 0, end_at: 2_147_483_647 })).workingMemory
          .map(({ summary }) => summary)
          .join('\n');
        for (const line of lines) {
          const isThere = text.includes(line.replace(/\.$/, ''));
          expect(isThere, `seed ${seed}, window ${run}: ${line}`).toBe(line !== said[gone]);
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(windows);
    },
  );

  describe('a Markdown export', () => {
    holds(
      'Q-C19 keeps its own index and changelog, and names no file outside of its folder',
      async () => {
        const memory = managed();
        const subjects = ['index', 'changelog', 'sources', '../../x', 'INDEX', 'a/b'];
        for (const [i, subject] of subjects.entries()) {
          await chats.store.insertKnowledgeMemory({
            ...{
              ...chats.scope,
              fact: `Shelf ${i} is for ${subject}`,
              fact_subject: subject,
              tags: [subject],
            },
            ...{ fact_type: 'reference', source: 'manual', confidence: 'high' },
          });
        }
        for (const groupBy of ['topic', 'tag'] as const) {
          const { files } = await memory.curation.exportAsMarkdown({
            groupBy,
            includeChangelog: true,
          });
          const paths = [...files.keys()];
          expect(
            paths.filter((path) => path.includes('..') || path.startsWith('/')),
            groupBy,
          ).toEqual([]);
          expect(new Set(paths.map((path) => path.toLowerCase())).size, groupBy).toBe(paths.length);
          const text = textsIn(files).join('\n');
          for (const [i, subject] of subjects.entries())
            expect(text, `${groupBy} ${subject}`).toContain(`Shelf ${i} is for ${subject}`);
        }
      },
    );

    holds('Q-C19 has every document, and the last changes', async () => {
      const memory = managed();
      for (let i = 0; i < 101; i += 1) {
        await chats.store.insertSourceDocument({
          ...chats.scope,
          title: `Note ${i}.`,
          content_hash: `hash ${i}`,
        });
      }
      for (let i = 0; i < 5; i += 1) {
        chats.pass(DAY);
        await memory.learnFact(`The owner of Project${i} is Lee.`, 'entity');
      }
      const { files } = await memory.curation.exportAsMarkdown({
        includeSourceDocuments: true,
        includeChangelog: true,
        changelogLimit: 3,
      });
      const text = textsIn(files).join('\n');
      expect(text.match(/Note \d+\./g)).toHaveLength(101);
      const changelog = files.get('changelog.md')!;
      expect(changelog.match(/^- /gm)).toHaveLength(3);
      expect(changelog).toContain('knowledge_memory/5');
      expect(changelog).not.toContain('knowledge_memory/1 ');
    });

    holds('IND-29 says in the first line of every file whose words these are', async () => {
      const memory = managed();
      await memory.learnFact(LEE, 'entity', 'high');
      const { files } = await memory.curation.exportAsMarkdown({ includeChangelog: true });
      expect(files.size).toBeGreaterThan(2);
      for (const [path, text] of files)
        expect(text.split('\n')[0], path).toBe(MEMORY_EXPORT_MARKER);
    });
  });
});
