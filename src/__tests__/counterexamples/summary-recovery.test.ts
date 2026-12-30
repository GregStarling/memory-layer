import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { check } from '../property/kit.js';

import { migratePostgres } from '../../adapters/postgres/migrations.js';
import {
  createSQLiteAdapter,
  createSQLiteAdapterWithEmbeddings,
} from '../../adapters/sqlite/index.js';
import { createInMemoryAdapterWithEmbeddings } from '../../adapters/memory/index.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import { createRegexExtractor } from '../../core/extractor.js';
import { formatContextForPrompt } from '../../core/formatter.js';
import { createMemoryManager } from '../../core/manager.js';
import type { MemoryManager } from '../../core/manager.js';
import { backTo510 } from '../helpers/postgres-5.1.0.js';
import { openPostgres, POSTGRES_ENABLED } from '../property/backends.js';
import { turnInto510 } from '../sqlite-old-files.js';
import { makeScope } from '../test-helpers.js';

const HERE = makeScope();
const SAID = 'We decided to use MySQL for billing.';
/** What a model makes of it: the same in other words. */
const SUMMARY = 'The team runs billing on the MySQL engine. The pier was painted.';

interface Place {
  store(): Promise<AsyncStorageAdapter>;
  /** Makes what is stored so far a store of 5.1.0, and upgrades it. */
  upgrade(): Promise<AsyncStorageAdapter>;
}

const directory = mkdtempSync(join(tmpdir(), 'summary-recovery-'));
const closing: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

let files = 0;
function sqlite(): Place {
  const path = join(directory, `${(files += 1)}.db`);
  let held: AsyncStorageAdapter | undefined;
  const open = async () => {
    held = wrapSyncAdapter(createSQLiteAdapter(path));
    return held;
  };
  closing.push(async () => held?.close());
  return {
    store: open,
    async upgrade() {
      await held?.close();
      turnInto510(path);
      return open();
    },
  };
}

let database: Awaited<ReturnType<typeof openPostgres>> | undefined;
const postgres = (): Place => ({
  store: async () => (await database!.open()) as AsyncStorageAdapter,
  async upgrade() {
    await backTo510(database!.pool);
    await migratePostgres(database!.pool);
    const { createPostgresAdapter } = await import('../../adapters/postgres/index.js');
    return createPostgresAdapter(database!.pool);
  },
});

function managerOf(asyncAdapter: AsyncStorageAdapter): MemoryManager {
  return createMemoryManager({
    asyncAdapter,
    ...{ scope: HERE, sessionId: 's1', autoCompact: false, closeAdapter: false },
    summarizer: async () => ({ summary: SUMMARY, key_entities: [], topic_tags: [] }),
    extractor: createRegexExtractor(),
    monitorPolicy: { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 },
  });
}

/** Whether the prompt still says it once the fact is corrected, and whether the report names the summary. */
async function afterCorrection(store: AsyncStorageAdapter) {
  const memory = managerOf(store);
  // Whatever a break left undone may be made up for here.
  await memory.runMaintenance();
  const prompt = async () => formatContextForPrompt(await memory.getContext('billing engine?'));
  expect(await prompt()).toContain('MySQL engine');
  const facts = await store.getActiveKnowledgeMemory(HERE);
  const { id } = facts.find(({ fact }) => fact.includes('MySQL'))!;
  const report = await memory.belief.correct(
    { kind: 'fact', id },
    { kind: 'wrong', to: 'We decided to use PostgreSQL for billing.', reason: 'it never was' },
  );
  const named = [...report.hidden, ...report.labelled, ...report.review];
  return {
    isShown: (await prompt()).includes('MySQL engine'),
    isNamed: named.some(({ kind }) => kind === 'summary'),
  };
}
const HIDDEN = { isShown: false, isNamed: true };

describe.each([
  ['sqlite', sqlite],
  ...(POSTGRES_ENABLED ? [['postgres', postgres] as const] : []),
] as Array<[string, () => Place]>)('on %s, a correction', { timeout: 120_000 }, (name, place) => {
  if (name === 'postgres') {
    beforeAll(async () => {
      database = await openPostgres();
    }, 120_000);
    afterAll(async () => database?.close());
  }

  /** Two turns, and their compaction. The process is gone at the first write that `isLast` picks. */
  async function compact(store: AsyncStorageAdapter): Promise<void> {
    const memory = managerOf(store);
    for (const text of [SAID, 'The pier was painted.', 'Good night.']) {
      await memory.processTurn('user', text);
    }
    await memory.forceCompact();
  }

  it('hides the line of a summary that says it in other words', async () => {
    const store = await place().store();
    await compact(store);
    expect(await afterCorrection(store)).toEqual(HIDDEN);
  });

  // The summary is committed first, and `noteLines` writes in a second transaction what each line
  // rests on. If the process ends between the two, or the second one fails, nobody makes up for it:
  // maintenance reads the summary for facts and leaves its lines without a source. The corrected
  // claim then stays in the prompt, and the report does not name the summary.
  it('hides it too when the process ended right after the summary was stored', async () => {
    const store = await place().store();
    let isGone = false;
    const dying = new Proxy(store, {
      get(target, key: keyof AsyncStorageAdapter) {
        const member = target[key] as unknown;
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]) => {
          // The first program after the summary is the one that notes its lines.
          const summaries = await target.getActiveWorkingMemory(HERE);
          if (summaries.length > 0 && key === 'runBeliefProgram') isGone = true;
          if (isGone) throw new Error('killed');
          return (member as (...given: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    await expect(compact(dying)).rejects.toThrow('killed');
    expect(await afterCorrection(store)).toEqual(HIDDEN);
  });

  // The upgrade gives facts their nodes and summaries none, though a summary names its turns. So a
  // correction reaches an old summary only where it repeats the claim word for word, and says nothing
  // of the others.
  it('hides or names the line of a summary that 5.1.0 wrote', async () => {
    const at = place();
    const old = await at.store();
    const turns = [];
    for (const content of [SAID, 'The pier was painted.']) {
      const turn = { session_id: 's1', actor: 'author', role: 'user', content } as const;
      turns.push(await old.insertTurn({ ...HERE, ...turn }));
    }
    const summary = await old.insertWorkingMemory({
      ...{ ...HERE, session_id: 's1', summary: SUMMARY, key_entities: [], topic_tags: [] },
      ...{ turn_id_start: turns[0].id, turn_id_end: turns[1].id, turn_count: 2 },
      compaction_trigger: 'manual',
    });
    await old.insertKnowledgeMemory({
      ...{ ...HERE, fact: SAID, fact_type: 'decision', source: 'promoted_from_working' },
      ...{ confidence: 'high', knowledge_state: 'trusted', source_turn_ids: [turns[0].id] },
      source_working_memory_id: summary.id,
    });
    const { isShown, isNamed } = await afterCorrection(await at.upgrade());
    expect(isShown && !isNamed).toBe(false);
  });
});

describe.each([
  ['sqlite', () => createSQLiteAdapterWithEmbeddings(':memory:')],
  ['memory', () => createInMemoryAdapterWithEmbeddings()],
] as const)('on %s, a fact whose vector could not be made', (_name, open) => {
  /** Teaches a fact while the provider is down, does the next thing when it is up, and looks for its vector. */
  async function vectorAfter(next: (memory: MemoryManager, fact: string) => Promise<unknown>) {
    const adapter = open();
    let isDown = true;
    const memory = createMemoryManager({
      ...{ adapter, embeddingAdapter: adapter.embeddings, scope: HERE, sessionId: 's1' },
      summarizer: async () => ({ summary: SUMMARY, key_entities: [], topic_tags: [] }),
      embeddingGenerator: async (texts) => {
        if (isDown) throw new Error('no provider');
        return texts.map(() => Float32Array.of(1, 0));
      },
    });
    await memory.learnFact(SAID, 'decision');
    isDown = false;
    await next(memory, SAID);
    const found = await adapter.embeddings.findSimilar(HERE, Float32Array.of(1, 0));
    await memory.close();
    return found.length;
  }

  it('gets it from reembedKnowledge', async () => {
    expect(await vectorAfter((memory) => memory.reembedKnowledge())).toBe(1);
  });

  it('gets it when it is taught again', async () => {
    expect(await vectorAfter((memory, fact) => memory.learnFact(fact, 'decision'))).toBe(1);
  });

  it('retries a missing vector until stored, then reuses it', () =>
    check({
      name: 'embedding recovery is idempotent',
      runs: 12,
      examples: [{ failures: 0, repeats: 3 }, { failures: 1, repeats: 4 }],
      generate: (rng) => ({ failures: rng.int(3), repeats: 1 + rng.int(5) }),
      test: async ({ failures, repeats }) => {
        const adapter = open();
        let calls = 0;
        const memory = createMemoryManager({
          adapter,
          embeddingAdapter: adapter.embeddings,
          scope: HERE,
          sessionId: 'retry',
          summarizer: async () => ({ summary: SUMMARY, key_entities: [], topic_tags: [] }),
          embeddingGenerator: async () => {
            if (++calls <= failures) throw new Error('offline');
            return [Float32Array.of(1, 0)];
          },
        });
        try {
          const ids = new Set<number>();
          for (let i = 0; i <= failures + repeats; i++) {
            const { id } = await memory.learnFact(SAID, 'decision');
            ids.add(id);
            expect(Boolean(await adapter.embeddings.getEmbedding(id))).toBe(i >= failures);
          }
          expect(ids.size).toBe(1);
          expect(calls).toBe(failures + 1);
        } finally {
          await memory.close();
        }
      },
    }));
});
