/** How chats and documents are read, and what maintenance may do to the facts. Titles start with the ids of the attacks. */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import { createMemory } from '../../composition/quick.js';
import { OPERATOR } from '../../contracts/belief.js';
import type { FactType, NewKnowledgeMemory } from '../../contracts/types.js';
import { createRegexExtractor } from '../../core/extractor.js';
import { compactTurns } from '../../core/orchestrator.js';
import { createMemoryRuntime } from '../../core/runtime.js';
import { assistant, Chats, DAY, reporting } from '../helpers/chats.js';
import { harnessCases, isSkipped } from '../helpers/verification-harness.js';
import type { HarnessAdapter } from '../helpers/verification-harness.js';

const LEE = 'The owner of Beacon is Lee.';
const RULE = 'We must always deploy to staging on Friday.';
const HENS = 'Members may keep up to four hens.';
/** Compacts, and so reads, after every turn. */
const EVERY_TURN = {
  ...{ softTurnThreshold: 1, hardTurnThreshold: 1, softRetainTurns: 0, hardRetainTurns: 0 },
  ...{ softScoreThreshold: 0, hardScoreThreshold: 0, floorTurns: 0, floorTokens: 0 },
};
const RULES = [
  'Never deploy on a Friday.',
  RULE,
  'We must encrypt backups.',
  LEE,
  'The owner of Harbor is Mina.',
  'We must rotate the keys.',
];

const failing = async () => {
  throw new Error('timeout');
};

describe.each(harnessCases())('formation [%s]', { timeout: 120_000 }, (name, openStore) => {
  let harness: HarnessAdapter;
  let chats: Chats;
  beforeEach(async () => {
    if (isSkipped(name)) return;
    harness = await openStore();
    chats = new Chats(harness.adapter);
  }, 60_000);
  afterEach(async () => {
    if (isSkipped(name)) return;
    await chats.end();
    await harness.close();
  });
  const holds = (title: string, test: () => Promise<void>) =>
    it.skipIf(isSkipped(name))(title, test);
  const fact = (text: string, more: Partial<NewKnowledgeMemory> = {}): NewKnowledgeMemory => ({
    ...{ ...chats.scope, fact: text, fact_type: 'reference', source: 'manual', confidence: 'high' },
    ...more,
  });

  holds('CERT-C3 what the extractor of a host was shown and left out is not added', async () => {
    expect(await chats.hear([RULE], async () => [])).toEqual([]);
    expect(await chats.held()).toEqual([]);
  });

  holds(
    'Q-C1 a fact that an extractor gives in a wrong shape does not take the others with it',
    async () => {
      const extractor = reporting(
        [RULE, 'constraint'],
        ['The user likes tea', 'nonsense' as FactType],
        [LEE, 'reference'],
      );
      expect((await chats.hear([RULE, LEE], extractor)).map((row) => row.fact)).toEqual([
        RULE,
        LEE,
      ]);
      expect(await chats.store.listUnextractedWorkingMemory!(chats.scope, 10)).toEqual([]);
    },
  );

  holds('IND-6 SELF-C6 Q-C26 looking at a fact again raises nothing', async () => {
    const [learned] = await chats.hear([LEE]);
    const evidence = {
      ...chats.scope,
      knowledge_memory_id: learned.id,
      support_polarity: 'supports',
      excerpt: 'It worked.',
    } as const;
    await chats.store.insertKnowledgeEvidence({
      ...evidence,
      source_type: 'execution_result',
      outcome: 'success',
    });
    const counts = async () => {
      const row = await chats.row(learned.id);
      return [
        row.knowledge_state,
        row.trust_score,
        row.verification_status,
        row.evidence_count,
        row.confirmation_count,
        row.successful_use_count,
      ];
    };
    const manager = chats.manager();
    await manager.reverifyKnowledge(learned.id);
    const after = await counts();
    for (let i = 0; i < 4; i += 1) {
      chats.pass(DAY);
      await manager.reverifyKnowledge(learned.id);
    }
    expect(await counts()).toEqual(after);
    // A success counts when a decision reports it, not when somebody looks at the fact again.
    expect(after.at(-1)).toBe(0);
  });

  holds(
    'what a user says later replaces what the host stored, unless an operator stored it',
    async () => {
      const pairs = [
        ['The database for Beacon is MySQL', 'The database for Beacon is Postgres now.'],
        ['The user prefers vim', 'I prefer emacs now.'],
        ['The user prefers a dark theme', 'I prefer a light theme.'],
        ["Harbor's owner is Lee", "Harbor's owner is Mina."],
      ];
      const manager = chats.manager();
      const nobody = { id: 'unlabelled:http', voice: 'person' } as const;
      for (const [i, [stored]] of pairs.entries()) {
        const principal = i % 2 ? undefined : nobody;
        await manager.learnFact(stored, 'reference', 'high', null, { principal });
      }
      const fixed = 'The port for Beacon is 4100';
      await manager.learnFact(fixed, 'reference', 'high', null, { principal: OPERATOR });
      chats.pass(DAY);
      await chats.hear([...pairs.map(([, said]) => said), 'The port for Beacon is 4200.']);
      const now = [...pairs.map(([, said]) => said), fixed].map((text) => `trusted: ${text}`);
      expect(await chats.held()).toEqual(now.sort());
    },
  );

  holds('SELF-C8 no fact waits for a confirmation that nobody gives', async () => {
    const [learned] = await chats.hear([LEE]);
    const manager = chats.manager();
    for (let month = 0; month < 12; month += 1) {
      chats.pass(31 * DAY);
      await manager.search('owner Beacon');
      expect((await manager.runMaintenance()).demotedKnowledgeIds).toEqual([]);
    }
    expect(await chats.row(learned.id)).toMatchObject({
      knowledge_state: 'trusted',
      confirmation_count: 1,
    });
  });

  holds(
    'RES-C7 at the limit what is disputed goes first, and 3,000 trusted facts stay',
    async () => {
      const disputed = await chats.store.insertKnowledgeMemory(
        fact('The database is MySQL', {
          knowledge_state: 'disputed',
          slot_key: 'project:db',
          confidence_score: 0.95,
        }),
      );
      for (let i = 0; i < 2; i += 1) await chats.store.touchKnowledgeMemory(disputed.id);
      chats.pass();
      const correction = await chats.store.insertKnowledgeMemory(
        fact('The database is PostgreSQL', { slot_key: 'project:db', confidence_score: 0.7 }),
      );
      await chats.store.insertKnowledgeMemories(
        Array.from({ length: 2_999 }, (_, i) => fact(`Shelf ${i} holds box ${i}`)),
      );
      const { retiredKnowledgeIds } = await chats.manager().runMaintenance();
      expect(retiredKnowledgeIds).toEqual([disputed.id]);
      const active = await chats.store.getActiveKnowledgeMemory(chats.scope);
      expect(active).toHaveLength(3_000);
      expect(active.map(({ id }) => id)).toContain(correction.id);
    },
  );

  holds('CONC-9 turns are compacted once, by whoever comes first', async () => {
    const session = await chats.say(LEE, RULE);
    const turns = await chats.store.getActiveTurns(chats.scope, session);
    const summarize = async () => ({ summary: `${LEE} ${RULE}`, key_entities: [], topic_tags: [] });
    const compact = () =>
      compactTurns(chats.store, chats.scope, session, turns, summarize, 'manual', 0);
    const done = await Promise.all([compact(), compact(), compact()]);
    expect(new Set(done.map(({ workingMemory }) => workingMemory.id)).size).toBe(1);
    expect(done.map(({ archivedTurnIds }) => archivedTurnIds.length).sort()).toEqual([0, 0, 2]);
    expect(await chats.store.getWorkingMemoryBySession(session, chats.scope)).toHaveLength(1);
  });

  holds(
    'CONC-13 Q-C13 an exchange is stored whole or not at all, and an answer without text loses nothing',
    async () => {
      const manager = chats.manager();
      const turns = async () =>
        (await manager.recall({ start_at: 0 })).turns.map(({ content }) => content);
      // A name that this store refuses, for the second turn.
      const refused = name === 'postgres' ? 'a\u0000' : '';
      await expect(
        manager.processExchange('What is the time?', 'Noon.', { assistant: refused }),
      ).rejects.toThrow();
      expect(await turns()).toEqual([]);
      const { result } = await createMemoryRuntime(manager).wrapModelCall(
        async () => '',
        'What is the time?',
      );
      expect(result).toBe('');
      expect(await turns()).toEqual(['What is the time?', '(no text)']);
    },
  );

  holds('Q-C1 Q-C6 an extractor that fails once loses no summary, and is asked again', async () => {
    let calls = 0;
    const extractor = async (...input: Parameters<ReturnType<typeof createRegexExtractor>>) => {
      if ((calls += 1) === 1) throw new Error('timeout');
      return createRegexExtractor()(...input);
    };
    const manager = chats.manager({ extractor, autoCompact: true, monitorPolicy: EVERY_TURN });
    for (const rule of RULES) {
      chats.pass();
      await manager.processTurn('user', rule);
    }
    expect((await chats.held()).sort()).toEqual(RULES.map((rule) => `trusted: ${rule}`).sort());
    expect(await chats.store.listUnextractedWorkingMemory!(chats.scope, 10)).toEqual([]);
  });

  holds('Q-C6 a process that is killed while the extractor runs loses no fact', async () => {
    const killed = chats.manager({
      extractor: () => new Promise(() => {}),
      autoCompact: true,
      monitorPolicy: EVERY_TURN,
    });
    void killed.processTurn('user', LEE);
    await expect
      .poll(() => chats.store.listUnextractedWorkingMemory!(chats.scope, 10), { timeout: 30_000 })
      .toHaveLength(1);
    await chats.manager().runMaintenance();
    expect(await chats.held()).toEqual([`trusted: ${LEE}`]);
  });

  holds(
    'Q-C1 summaries from before the upgrade are read a few at a time, as said when they were written',
    async () => {
      const owners = Array.from({ length: 12 }, (_, i) => `The owner of Harbor ${i} is Lee.`);
      for (const said of owners) await chats.close(await chats.say(said));
      const written = Math.floor(Date.now() / 1000);
      chats.pass(20 * DAY);
      const manager = chats.manager();
      const held: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        await manager.runMaintenance();
        held.push((await chats.held()).length);
      }
      expect(held).toEqual([5, 10, 12]);
      for (const row of await chats.store.getActiveKnowledgeMemory(chats.scope))
        expect(row.created_at).toBeLessThanOrEqual(written);
    },
  );

  holds('Q-C7 a document that could not be read is read by the next call', async () => {
    const title = 'Rules';
    await expect(
      chats.manager({ extractor: failing }).ingestDocument(HENS, { title }),
    ).rejects.toThrow('timeout');
    const { document, knowledge } = await chats.manager().ingestDocument(HENS, { title });
    expect(document).toMatchObject({ status: 'processed', fact_count: 1 });
    expect(knowledge).toMatchObject([{ fact: HENS }]);
    expect(await chats.manager().ingestDocument(HENS, { title })).toMatchObject({
      document: { id: document.id },
      knowledge: [],
    });
  });

  holds(
    'TRUST-2 what a host keeps on purpose is shown as unconfirmed, and time does not take it away',
    async () => {
      const manager = chats.manager();
      const {
        knowledge: [rule],
      } = await manager.ingestDocument(HENS, { title: 'Rules' });
      const answer = await manager.processTurn('assistant', 'The gate code for Harbor is 1234.');
      const [kept] = await manager.promoteResponse(answer.id);
      const taught = await manager.learnFact(
        'The ferry leaves at nine.',
        'reference',
        'high',
        undefined,
        { principal: { id: 'bot', voice: 'model' } },
      );
      await manager.ingestDocument(`${HENS}\n`, { title: 'Rules, again' });
      expect((await chats.row(rule.id)).evidence_count).toBe(1);
      const said = await Promise.all(
        [rule, kept, taught].map(({ id }) => manager.belief.why({ kind: 'fact', id })),
      );
      expect(said.map(({ sets }) => sets[0]?.[0].voice)).toEqual(['document', 'model', 'model']);
      chats.pass(400 * DAY);
      await manager.runMaintenance();
      for (const [query, { id }] of [
        ['hens members', rule],
        ['gate code Harbor', kept],
        ['ferry leaves', taught],
      ] as const) {
        expect(await chats.row(id), query).toMatchObject({
          knowledge_state: 'provisional',
          retired_at: null,
        });
        expect(
          (await manager.search(query)).knowledge.map(({ item }) => item.id),
          query,
        ).toEqual([id]);
        expect(
          (await manager.getContext(query)).relevantKnowledge.map((item) => item.id),
          query,
        ).toContain(id);
      }
    },
  );

  holds(
    'TRUST-2 a whole document is shown wherever a context is made, however much is guessed',
    async () => {
      const topics =
        'backups deploys invoices passwords laptops visitors travel refunds contracts logs holidays parking'.split(
          ' ',
        );
      const rules = topics.map((topic) => `The policy for ${topic} must be reviewed every year.`);
      const guesses = topics.map((topic) => `The policy for ${topic} might be too long.`);
      const manager = chats.manager();
      // Trusted facts that have nothing to do with the question do not take the place of the rules.
      for (let i = 0; i < 30; i += 1)
        await manager.learnFact(`Service ${i} listens on ${4100 + i}`, 'reference');
      await manager.ingestDocument(rules.join('\n\n'), { title: 'Handbook' });
      await chats.hear(guesses);
      chats.pass(DAY);
      const query = 'Which policy must be reviewed?';
      const past = await manager.getContextAt(Math.floor(Date.now() / 1000) - 60, query);
      const { bootstrap, context: frozen } = await manager.captureSnapshot(query);
      const contexts = { now: await manager.getContext(query), past, frozen };
      for (const [name, { relevantKnowledge, provisionalKnowledge }] of Object.entries(contexts)) {
        const shown = relevantKnowledge.map(({ fact }) => fact);
        expect(shown, name).toEqual(expect.arrayContaining(rules));
        expect(provisionalKnowledge, name).toHaveLength(4);
      }
      const started = bootstrap.relevantKnowledge.map(({ fact }) => fact);
      expect(started).toEqual(expect.arrayContaining(rules));
      const { all } = await manager.searchCognitive({ query: 'policy reviewed', limit: 12 });
      expect(all).toHaveLength(12);
      for (const limit of [0, -1, 1.5]) {
        await expect(manager.search('policy', { limit })).rejects.toThrow(/positive whole number/);
        await expect(manager.searchCrossScope('policy', 'workspace', { limit })).rejects.toThrow(
          `got '${limit}'`,
        );
      }
    },
  );

  holds(
    'IND-3 TRUST-5 agents that save the same guess do not confirm it, and it is shown from then on',
    async () => {
      const guess = 'The user likes window seats';
      const [heard] = await chats.hear([assistant(`${guess}.`)], reporting([guess]));
      const manager = chats.manager();
      expect((await manager.search('window seats')).knowledge).toEqual([]);
      for (const id of ['bot-1', 'bot-2', 'bot-3']) {
        const saved = await manager.learnFact(guess, 'preference', 'high', undefined, {
          principal: { id, voice: 'model' },
        });
        expect(saved).toMatchObject({
          id: heard.id,
          knowledge_state: 'provisional',
          evidence_count: 0,
        });
      }
      expect((await manager.search('window seats')).knowledge).toHaveLength(1);
    },
  );

  holds(
    'RES-C1 a guess of an extractor is put away in time, and what was kept is not',
    async () => {
      await chats.hear(
        [assistant('The user likes window seats.')],
        reporting(['The user likes window seats']),
      );
      await chats.manager().ingestDocument(HENS, { title: 'Rules' });
      chats.pass(20 * DAY);
      await chats.manager().runMaintenance();
      expect(await chats.held()).toEqual([`provisional: ${HENS}`]);
    },
  );
});

describe('formation in a file', () => {
  let folder: string;
  beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), 'formation-'))));
  afterEach(() => rmSync(folder, { recursive: true }));

  it('RES-C1 a rule that was retired does not come back with a restart and thirty other turns', async () => {
    const path = join(folder, 'memory.db');
    const scope = { tenant_id: 'default', system_id: 'default', scope_id: 'default' };
    const chatter = (i: number) =>
      `Note ${i}: ${'the garden looked calm and the kettle was warm while rain fell on the quiet street outside. '.repeat(9)}`;
    const rules = (store: ReturnType<typeof createSQLiteAdapter>) =>
      store.getActiveKnowledgeMemory(scope).filter(({ fact }) => fact === RULE);

    let memory = createMemory({ path, sessionId: 's1' });
    const store = createSQLiteAdapter(path);
    for (let i = 0; i < 40 && rules(store).length === 0; i += 1)
      await memory.processTurn('user', i % 4 === 0 ? RULE : chatter(i));
    expect(rules(store)).toHaveLength(1);
    for (const { id } of rules(store)) store.retireKnowledgeMemory(id);
    const compactions = () => store.getRecentCompactionLogs(scope, 50).length;
    const before = compactions();
    await memory.close();

    memory = createMemory({ path, sessionId: 's1' });
    for (let i = 0; i < 30; i += 1) await memory.processTurn('user', chatter(100 + i));
    expect(compactions()).toBeGreaterThan(before);
    expect(rules(store)).toEqual([]);
    await memory.close();
    store.close();
  });

  it('Q-C6 a summary that was not read before the file was closed is read after it is opened', async () => {
    const path = join(folder, 'memory.db');
    let store = createSQLiteAdapter(path);
    let chats = new Chats(wrapSyncAdapter(store));
    await chats.close(await chats.say(LEE));
    await chats.end();
    store.close();

    store = createSQLiteAdapter(path);
    chats = new Chats(wrapSyncAdapter(store));
    await chats.manager().runMaintenance();
    expect(await chats.held()).toEqual([`trusted: ${LEE}`]);
    await chats.end();
    store.close();
  });
});

it('RES-C1 one mechanism keeps out what was taken back', () => {
  const src = join(import.meta.dirname, '../..');
  const files = (readdirSync(src, { recursive: true }) as string[]).filter(
    (file) => file.endsWith('.ts') && !file.startsWith('__tests__'),
  );
  const named = files.filter((file) =>
    /getWithdrawnKnowledge|RETIRED_BY_MAINTENANCE/.test(readFileSync(join(src, file), 'utf8')),
  );
  expect(named).toEqual([]);
}, 60_000);
