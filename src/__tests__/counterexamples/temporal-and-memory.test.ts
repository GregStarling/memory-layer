/** Faults that 5.1.0 had in its answers about the past and in the in-memory adapter. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import { exportAsMarkdown } from '../../core/markdown-export.js';
import { cutText } from '../../core/tokens.js';
import {
  createExtractiveSummarizer,
  createInMemoryAdapter,
  createMemory,
  createSQLiteAdapter,
  type MemoryManager,
  type NewKnowledgeMemory,
  type StorageAdapter,
} from '../../index.js';
import { makeScope } from '../test-helpers.js';

const T0 = 1_800_000_000;
const scope = makeScope();
const fact = (text: string, more: Partial<NewKnowledgeMemory> = {}): NewKnowledgeMemory => ({
  ...scope,
  fact: text,
  fact_type: 'reference',
  source: 'user_stated',
  confidence: 'high',
  ...more,
});
const tick = (seconds: number): void => {
  vi.setSystemTime(Date.now() + seconds * 1000);
};
const now = (): number => Math.floor(Date.now() / 1000);
const manage = (adapter: StorageAdapter): MemoryManager =>
  createMemory({ adapter, scope, sessionId: 's1', embeddingGenerator: false });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 * 1000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  ['in-memory', () => createInMemoryAdapter()],
  ['SQLite', () => createSQLiteAdapter(':memory:')],
] as const)('%s', (_name, open) => {
  let adapter: StorageAdapter;
  let manager: MemoryManager;
  beforeEach(() => {
    adapter = open();
    manager = manage(adapter);
  });
  const heldAt = async (at: number): Promise<string[]> =>
    (await manager.temporal.getFactsAt(at)).facts.map((held) => held.fact);

  it('FL-2: the facts at T stay the same when one of them is retired later', async () => {
    const plain = adapter.insertKnowledgeMemory(fact('plain'));
    const dated = adapter.insertKnowledgeMemory(fact('dated', { valid_from: 1 }));
    const at = now();
    tick(5);
    adapter.retireKnowledgeMemory(plain.id);
    expect(await heldAt(at)).toEqual(['plain', 'dated']);
    adapter.retireKnowledgeMemory(dated.id);
    expect(await heldAt(at)).toEqual(['plain', 'dated']);
    await manager.learnFact('unrelated', 'reference');
    expect(await heldAt(at)).toEqual(['plain', 'dated']);
    expect((await manager.getStateAt(at)).knowledge).toHaveLength(2);
  });

  it('FL-2: every fact held at T is listed, and only once', async () => {
    adapter.insertKnowledgeMemories(
      Array.from({ length: 300 }, (_, i) => fact(`fact ${i}`, i % 2 ? { valid_from: 1 } : {})),
    );
    const at = now();
    tick(5);
    const { facts } = await manager.temporal.getFactsAt(at);
    expect(facts).toHaveLength(300);
    expect(new Set(facts.map(({ id }) => id)).size).toBe(300);
    adapter.retireKnowledgeMemory(facts[7].id);
    expect((await manager.temporal.getFactsAt(at)).facts).toEqual(facts);
  });

  it('FL-3: a fact at T shows nothing that happened to it later', async () => {
    const { id } = adapter.insertKnowledgeMemory(fact('believed', { valid_from: 1 }));
    const at = now();
    tick(5);
    const facts = structuredClone((await manager.temporal.getFactsAt(at)).facts);
    adapter.updateKnowledgeMemory(id, { knowledge_state: 'disputed', trust_score: 0.1 });
    adapter.touchKnowledgeMemory(id);
    expect((await manager.temporal.getFactsAt(at)).facts).toEqual(facts);
  });

  it('Q-C27: a limit that is not a positive whole number is a ValidationError', async () => {
    adapter.insertTurn({ ...scope, session_id: 's1', actor: 'ann', role: 'user', content: 'office' });
    adapter.insertKnowledgeMemory(fact('office'));
    for (const limit of [Infinity, 2.5, -1]) {
      const refusal = expect.objectContaining({
        name: 'ValidationError',
        message: `Memory validation: 'limit' must be a positive whole number, got '${limit}'`,
      });
      await expect(manager.search('office', { limit })).rejects.toEqual(refusal);
      await expect(manager.listKnowledge({ limit })).rejects.toEqual(refusal);
      expect(() => adapter.getActiveTurnsPaginated(scope, { limit })).toThrow(refusal);
    }
  });

  it('Q-C27: a context policy is no such limit, and may be Infinity, a fraction or 0', async () => {
    adapter.insertKnowledgeMemories([fact('the office is in Oslo'), fact('the office has a garden')]);
    for (const [maxKnowledgeItems, found] of [[Infinity, 2], [Number.MAX_SAFE_INTEGER, 2], [7.3, 2], [0.3, 1], [0, 0]]) {
      const context = await createMemory({
        adapter, scope, sessionId: 's1', policies: { context: { maxKnowledgeItems } },
      }).getContext('office');
      expect(context.relevantKnowledge, String(maxKnowledgeItems)).toHaveLength(found);
    }
    const changelog = async (changelogLimit: number): Promise<string> =>
      (await exportAsMarkdown(wrapSyncAdapter(adapter), scope, { includeChangelog: true, changelogLimit })).files.get('changelog.md')!;
    expect(await changelog(Infinity)).toContain('knowledge.created');
    expect(await changelog(0)).toContain('No events recorded.');
  });

  it('Q-C28: the package never cuts a character in half, wherever an emoji is', async () => {
    const warnings: string[] = [];
    const logger = { debug() {}, info() {}, warn: (text: string) => warnings.push(text), error: (text: string) => warnings.push(text) };
    const extractor = async () => [
      { fact: 'The team prefers PostgreSQL', factType: 'preference', confidence: 'high', sourceText: 'team prefers PostgreSQL databases' } as const,
      { fact: 'The team prefers tea', factType: 'preference', confidence: 'high', sourceText: 'prefers tea' } as const,
    ];
    for (let length = 70; length <= 164; length += 1) {
      const here = { ...scope, scope_id: `cut-${length}` };
      const memory = createMemory({
        adapter, scope: here, sessionId: 's1', extractor, logger, embeddingGenerator: false,
        policies: { monitor: { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 } },
      });
      const text = `${'The team prefers PostgreSQL. The team prefers tea. '.padEnd(length, 'b')}${'🚀 we run a tool'.repeat(12)}`;
      await memory.processTurn('user', text);
      await memory.processTurn('assistant', text);
      const { recentOutputs, activeTools } = (await memory.getContext()).sessionState;
      await memory.forceCompact();
      const facts = adapter.getActiveKnowledgeMemory(here);
      expect(facts.map((held) => held.fact), `at ${length}`).toEqual(
        expect.arrayContaining(['The team prefers PostgreSQL', 'The team prefers tea']),
      );
      const excerpts = facts.flatMap(({ id }) => adapter.listKnowledgeEvidenceForKnowledge(id)).map(({ excerpt }) => excerpt);
      expect([recentOutputs.length, activeTools.length, excerpts.length > 1], `at ${length}`).toEqual([1, 1, true]);
      expect([...recentOutputs, ...activeTools, ...excerpts].join('\n')).not.toMatch(/[\p{Surrogate}\ufffd]/u);
    }
    expect(warnings).toEqual([]);
  });
});

it('Q-C28: a cut leaves out the half that would remain, at either end', async () => {
  expect(['🚀🚀', 'a🚀b'].map((text) => cutText(text, 1, 3))).toEqual(['', '🚀']);
  expect(cutText('🚀🚀', 0, 3)).toBe('🚀');
  expect(cutText('plain', 1, 99)).toBe('lain');
  const turn = createInMemoryAdapter().insertTurn({
    ...scope, session_id: 's1', actor: 'ann', role: 'user', content: `${'a'.repeat(399)}🚀 and more`,
  });
  const { summary } = await createExtractiveSummarizer({ maxSentences: 0 })([turn]);
  expect(summary).toBe('a'.repeat(399));
});

describe('in-memory', () => {
  let adapter: StorageAdapter;
  beforeEach(() => {
    adapter = createInMemoryAdapter();
  });

  it('FL-21: editing a state of the past does not rewrite the log', async () => {
    const manager = manage(adapter);
    adapter.insertKnowledgeMemory(fact('true history'));
    const at = now();
    tick(5);
    const [held] = (await manager.getStateAt(at)).knowledge;
    Reflect.set(held, 'fact', 'rewritten by a reader');
    expect((await manager.getStateAt(at)).knowledge[0].fact).toBe('true history');
  });

  it('FL-21: a context that the caller kept does not change with the store', async () => {
    const manager = manage(adapter);
    const { id } = await manager.learnFact('known', 'reference');
    const [kept] = (await manager.getContext('known')).relevantKnowledge;
    const before = kept.knowledge_state;
    adapter.updateKnowledgeMemory(id, { knowledge_state: 'disputed' });
    expect(kept.knowledge_state).toBe(before);
  });

  it.each([
    ['Russian', 'Офис находится в Москве', 'Москве'],
    ['Greek', 'Το γραφείο είναι στην Αθήνα', 'Αθήνα'],
    ['Arabic', 'المكتب في القاهرة', 'القاهرة'],
    ['Hebrew', 'המשרד בתל אביב', 'אביב'],
    ['Hindi', 'कार्यालय दिल्ली में है', 'दिल्ली'],
    ['Thai', 'สำนักงานอยู่ที่กรุงเทพ', 'กรุงเทพ'],
    ['Chinese', '办公室在北京', '北京'],
    ['Japanese', 'オフィスは東京です', '東京'],
    ['Korean', '사무실은 서울 에 있다', '서울'],
  ])('Q-C4: a fact in %s is found by one of its words', (_language, text, word) => {
    adapter.insertKnowledgeMemory(fact(text));
    adapter.insertKnowledgeMemory(fact('The office is in Paris'));
    expect(adapter.searchKnowledge(scope, word).map(({ item }) => item.fact)).toEqual([text]);
  });

  it('Q-C4: a word is found with and without its accents, and never as a part of another', () => {
    adapter.insertKnowledgeMemory(fact('Le café est fermé'));
    adapter.insertKnowledgeMemory(fact('The caf file is corrupt'));
    for (const word of ['café', 'cafe', 'CAFE\u0301']) {
      expect(adapter.searchKnowledge(scope, word).map(({ item }) => item.fact)).toEqual([
        'Le café est fermé',
      ]);
    }
  });

  it('Q-C16: neither a returned object nor the input still leads into the store', () => {
    const ann = { actor_kind: 'agent', actor_id: 'ann', system_id: null, display_name: null, metadata: { team: 'red' } } as const;
    const tags = ['a'];
    const { id } = adapter.insertKnowledgeMemory(fact('door 1234', { tags }));
    const turn = adapter.insertTurn({ ...scope, session_id: 's1', actor: 'ann', role: 'user', content: 'door' });
    const summary = adapter.insertWorkingMemory({
      ...scope, session_id: 's1', summary: 'door', key_entities: ['door'], topic_tags: [],
      turn_id_start: turn.id, turn_id_end: turn.id, turn_count: 1, compaction_trigger: 'manual',
    });
    const work = adapter.insertWorkItem({ ...scope, kind: 'objective', title: 'paint' });
    const claim = adapter.claimWorkItem({ ...scope, work_item_id: work.id, actor: ann, visibility_class: 'private' });
    const handoff = adapter.createHandoff({
      ...scope, work_item_id: work.id, from_actor: ann, to_actor: { ...ann, actor_id: 'bob' }, summary: 's', visibility_class: 'private',
    });
    const playbook = adapter.insertPlaybook({ ...scope, title: 't', description: 'd', instructions: 'i', tags });
    const link = adapter.insertAssociation({
      ...scope, source_kind: 'knowledge', source_id: id, target_kind: 'playbook', target_id: playbook.id, association_type: 'supports',
    });
    adapter.insertSourceDocument({ ...scope, title: 't', content_hash: 'h', metadata: { from: 'x' } });

    const reads: Record<string, () => object> = {
      knowledge: () => adapter.getActiveKnowledgeMemory(scope)[0],
      turn: () => adapter.getActiveTurns(scope)[0],
      summary: () => adapter.getWorkingMemoryById(summary.id)!,
      'work item': () => adapter.getActiveWorkItems(scope)[0],
      claim: () => adapter.getWorkClaimById(claim.id)!,
      handoff: () => adapter.getHandoffById(handoff.id)!,
      playbook: () => adapter.getPlaybookById(playbook.id)!,
      association: () => adapter.getAssociationById(link.id)!,
      document: () => adapter.listSourceDocuments(scope).items[0],
      event: () => adapter.listMemoryEvents(scope).events[0],
      'a search result': () => adapter.searchKnowledge(scope, 'door')[0].item,
    };
    const spoil = (held: object): void => {
      for (const [key, value] of Object.entries(held)) {
        if (value !== null && typeof value === 'object') spoil(value);
        Reflect.set(held, key, 'changed');
      }
      Reflect.set(held, 'added', true);
    };
    const before = Object.entries(reads).map(([kind, read]) => [kind, structuredClone(read())]);
    for (const read of Object.values(reads)) spoil(read());
    tags.push('b');
    expect(Object.entries(reads).map(([kind, read]) => [kind, read()])).toEqual(before);
  });

  it('Q-C16: what is not plain data is kept as its JSON, as in SQLite, and cannot be changed either', () => {
    const when = new Date(0);
    const metadata = { when, list: [when], link: new URL('https://a.test/'), map: new Map([['k', 1]]), run: () => 1 };
    const kept = [adapter, createSQLiteAdapter(':memory:')].map((store) => {
      const { id } = store.insertSourceDocument({ ...scope, title: 't', content_hash: 'h', metadata });
      when.setFullYear(1999);
      const read = (): unknown[] => [
        store.getSourceDocumentById(id)!.metadata,
        (store.listMemoryEvents(scope).events[0].payload.after as { metadata: unknown }).metadata,
      ];
      const before = structuredClone(read());
      Reflect.set(store.getSourceDocumentById(id)!.metadata.list as object, 0, 'changed');
      expect(read()).toEqual(before);
      when.setTime(0);
      return before;
    });
    expect(kept[0]).toEqual(kept[1]);
    expect(kept[0][0]).toEqual({
      when: '1970-01-01T00:00:00.000Z', list: ['1970-01-01T00:00:00.000Z'], link: 'https://a.test/', map: {},
    });
  });

  it('Q-C16: a value that contains itself is a ValidationError, one that is used twice is not', () => {
    const shared = { team: 'red' };
    const loop: Record<string, unknown> = { a: shared, b: shared };
    const insert = () => adapter.insertSourceDocument({ ...scope, title: 't', content_hash: 'h', metadata: loop });
    expect(insert().metadata).toEqual({ a: shared, b: shared });
    loop.deep = [{ loop }];
    expect(insert).toThrow(expect.objectContaining({ name: 'ValidationError' }));
  });

  it('Q-C25: two broken names never become one tenant, because neither is stored', () => {
    for (const tenant_id of ['a\ud800', 'a\ud801']) {
      expect(() => adapter.insertKnowledgeMemory(fact('secret', { tenant_id }))).toThrow(
        expect.objectContaining({ name: 'ValidationError' }),
      );
      expect(adapter.getActiveKnowledgeMemory({ ...scope, tenant_id })).toEqual([]);
    }
  });

  it('Q-C28: text that another backend could not keep is refused, wherever it is', () => {
    const work = adapter.insertWorkItem({ ...scope, kind: 'objective', title: 'paint' });
    const events = adapter.listMemoryEvents(scope).events;
    for (const broken of ['before\0after', 'cut \ud83d here']) {
      const refusal = expect.objectContaining({ name: 'ValidationError' });
      expect(() => adapter.insertKnowledgeMemory(fact(broken))).toThrow(refusal);
      expect(() => adapter.insertKnowledgeMemory(fact('a', { tags: [broken] }))).toThrow(refusal);
      expect(() => adapter.updateWorkItem(work.id, { title: broken })).toThrow(refusal);
      expect(() =>
        adapter.insertSourceDocument({ ...scope, title: 't', content_hash: 'h', metadata: { [broken]: 'x' } }),
      ).toThrow(refusal);
    }
    expect(adapter.listMemoryEvents(scope).events).toEqual(events);
    expect(adapter.insertKnowledgeMemory(fact('family 👩‍👩‍👧')).fact).toBe('family 👩‍👩‍👧');
  });
});
