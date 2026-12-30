/** Chats that are said, compacted and read one by one, on any adapter and under a clock of their own. */
import { vi } from 'vitest';

import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { FactType, KnowledgeMemory, Turn, TurnRole } from '../../contracts/types.js';
import { createRegexExtractor } from '../../core/extractor.js';
import type { Extractor } from '../../core/extractor.js';
import { createMemoryManager } from '../../core/manager.js';
import type { MemoryManager } from '../../core/manager.js';
import type { MemoryManagerConfig } from '../../core/manager-config.js';
import { compactTurns, extractKnowledge } from '../../core/orchestrator.js';
import { verifyScope } from './verification-harness.js';

export const DAY = 86_400;

/** Some words of the user, or of somebody else. */
export type Words = string | { by: string; role?: TurnRole; text: string };

export const assistant = (text: string): Words => ({ by: 'assistant', role: 'assistant', text });

/** An extractor of a host that reports these facts, whatever it reads. */
export const reporting =
  (...facts: [fact: string, factType?: FactType][]): Extractor =>
  async () =>
    facts.map(([fact, factType = 'preference']) => ({ fact, factType, confidence: 'high' }));

const summarizer = async (turns: Turn[]) => ({
  summary: turns.map(({ content }) => content).join(' '),
  key_entities: [],
  topic_tags: [],
});

export class Chats {
  private chats = 0;
  private managers: MemoryManager[] = [];

  constructor(
    readonly store: AsyncStorageAdapter,
    readonly scope: MemoryScope = verifyScope(),
  ) {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
  }

  pass(seconds = 60): void {
    vi.setSystemTime(Date.now() + seconds * 1000);
  }

  /** A chat that is over, and not read yet. */
  async say(...words: Words[]): Promise<string> {
    const session = `chat-${(this.chats += 1)}`;
    this.pass();
    for (const said of words) {
      const { by, role = 'user', text } = typeof said === 'string' ? { by: 'user', text: said } : said;
      await this.store.insertTurn({
        ...{ ...this.scope, session_id: session },
        ...{ actor: by, role, content: text },
        created_at: Math.floor(Date.now() / 1000),
      });
    }
    return session;
  }

  /** Compacts a chat, and answers which summary it has. */
  async close(session: string): Promise<number> {
    const turns = await this.store.getActiveTurns(this.scope, session);
    const { store, scope } = this;
    const done = await compactTurns(store, scope, session, turns, summarizer, 'manual', 0);
    return done.workingMemory.id;
  }

  read(summary: number, extractor: Extractor = createRegexExtractor()): Promise<KnowledgeMemory[]> {
    return extractKnowledge(this.store, summary, this.scope, extractor);
  }

  async hear(words: Words[], extractor?: Extractor): Promise<KnowledgeMemory[]> {
    return this.read(await this.close(await this.say(...words)), extractor);
  }

  manager(options: Partial<MemoryManagerConfig> = {}): MemoryManager {
    const manager = createMemoryManager({
      ...{ asyncAdapter: this.store, scope: this.scope, sessionId: 'host', summarizer },
      ...{ extractor: createRegexExtractor(), autoCompact: false, closeAdapter: false },
      ...options,
    });
    this.managers.push(manager);
    return manager;
  }

  async row(id: number): Promise<KnowledgeMemory> {
    return (await this.store.getKnowledgeMemoryById(id))!;
  }

  /** What is held now, as `trusted: The owner of Beacon is Lee.` */
  async held(): Promise<string[]> {
    const rows = await this.store.getActiveKnowledgeMemory(this.scope);
    return rows.map((row) => `${row.knowledge_state}: ${row.fact}`).sort();
  }

  async end(): Promise<void> {
    for (const manager of this.managers) await manager.close();
    vi.useRealTimers();
  }
}
