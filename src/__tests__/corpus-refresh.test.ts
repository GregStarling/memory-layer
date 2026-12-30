import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { refreshDocuments } from '../core/corpus-refresh.js';
import type { MemoryScope } from '../contracts/identity.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { SourceDocument } from '../contracts/types.js';
import { admit } from '../core/belief/admit.js';
import { OPERATOR } from '../contracts/belief.js';

const scope: MemoryScope = {
  tenant_id: 'test',
  system_id: 'test',
  scope_id: 'refresh-test',
};

describe('corpus-refresh', () => {
  let adapter: StorageAdapter;

  beforeEach(() => {
    adapter = createInMemoryAdapter();
  });

  /** A fact that the document says. */
  function readIn(doc: SourceDocument, fact: string) {
    const statement = {
      ref: { kind: 'document', id: doc.id }, origin: doc.content_hash, voice: 'document',
      occasion: null, stance: 'asserted', saidAt: doc.created_at,
    } as const;
    const claim = {
      ...scope, fact, fact_type: 'entity', knowledge_class: 'project_fact', source: 'manual', confidence: 'high',
    } as const;
    const said = { scope, principal: OPERATOR, statement, claim, role: 'for' } as const;
    return adapter.runBeliefProgram!(() => admit(said), scope).row!;
  }

  function ingestFakeDocument(title: string, hash: string, factTexts: string[]) {
    const now = Math.floor(Date.now() / 1000);
    const doc = adapter.insertSourceDocument({
      ...scope,
      title,
      content_hash: hash,
      token_estimate: 100,
    });
    const facts = factTexts.map((fact) => readIn(doc, fact));
    adapter.updateSourceDocument(doc.id, {
      status: 'processed',
      fact_count: facts.length,
      processed_at: now + 1,
    });
    return { doc, facts };
  }

  it('detects unchanged documents and leaves them untouched', () => {
    const { doc } = ingestFakeDocument('doc1.md', 'hash-aaa', ['Fact from doc1']);

    const result = refreshDocuments(adapter, scope, [
      { title: 'doc1.md', contentHash: 'hash-aaa' },
    ]);

    expect(result.unchanged.length).toBe(1);
    expect(result.unchanged[0].id).toBe(doc.id);
    expect(result.changed.length).toBe(0);
    expect(result.invalidatedFactCount).toBe(0);

    // Fact should still be trusted
    const facts = adapter.getActiveKnowledgeMemory(scope);
    expect(facts.length).toBe(1);
    expect(facts[0].knowledge_state).toBe('provisional');
  });

  it('detects changed documents and resets them to pending', () => {
    ingestFakeDocument('doc1.md', 'hash-aaa', ['Fact from doc1']);

    const result = refreshDocuments(adapter, scope, [
      { title: 'doc1.md', contentHash: 'hash-bbb' },
    ]);

    expect(result.unchanged.length).toBe(0);
    expect(result.changed.length).toBe(1);
    expect(result.changed[0].status).toBe('pending');
    expect(result.changed[0].processed_at).toBeNull();
  });

  it('marks facts from changed documents for re-extraction', () => {
    ingestFakeDocument('doc1.md', 'hash-aaa', ['Fact A', 'Fact B']);

    const result = refreshDocuments(adapter, scope, [
      { title: 'doc1.md', contentHash: 'hash-changed' },
    ]);

    expect(result.invalidatedFactCount).toBe(2);

    // Facts should now be candidates, not active (getActiveKnowledgeMemory
    // returns only non-superseded, non-retired facts regardless of state,
    // so check the state directly)
    const km1 = adapter.getKnowledgeMemoryById(1);
    const km2 = adapter.getKnowledgeMemoryById(2);
    expect(km1!.knowledge_state).toBe('candidate');
    expect(km2!.knowledge_state).toBe('candidate');
  });

  it('leaves facts from unchanged documents untouched', () => {
    // unchanged doc ingested much earlier (simulated via user_stated source for its fact
    // so the fact isn't in the manual-source pool that refresh invalidates)
    const { doc: unchangedDoc } = ingestFakeDocument('unchanged.md', 'hash-same', []);
    // Insert a user-stated fact that should never be invalidated
    const now = Math.floor(Date.now() / 1000);
    adapter.insertKnowledgeMemory({ ...scope, fact: 'Stable fact', fact_type: 'preference', knowledge_class: 'preference', source: 'user_stated', confidence: 'high', created_at: now, last_accessed_at: now });

    // Changed doc with a manual fact
    const { doc: changedDoc } = ingestFakeDocument('changed.md', 'hash-old', ['Volatile fact']);

    const result = refreshDocuments(adapter, scope, [
      { title: 'unchanged.md', contentHash: 'hash-same' },
      { title: 'changed.md', contentHash: 'hash-new' },
    ]);

    expect(result.unchanged.length).toBe(1);
    expect(result.changed.length).toBe(1);
    expect(result.invalidatedFactCount).toBe(1);

    // The stable fact should still be trusted
    const allFacts = adapter.getActiveKnowledgeMemory(scope);
    const stableFact = allFacts.find((f) => f.fact === 'Stable fact');
    expect(stableFact).toBeDefined();
    expect(stableFact!.knowledge_state).toBe('trusted');
  });

  it('skips documents not previously ingested', () => {
    const result = refreshDocuments(adapter, scope, [
      { title: 'brand-new.md', contentHash: 'hash-new' },
    ]);

    expect(result.unchanged.length).toBe(0);
    expect(result.changed.length).toBe(0);
    expect(result.invalidatedFactCount).toBe(0);
  });

  it('handles empty document list', () => {
    ingestFakeDocument('existing.md', 'hash-aaa', ['Some fact']);

    const result = refreshDocuments(adapter, scope, []);

    expect(result.unchanged.length).toBe(0);
    expect(result.changed.length).toBe(0);
    expect(result.invalidatedFactCount).toBe(0);

    // Existing fact untouched
    const facts = adapter.getActiveKnowledgeMemory(scope);
    expect(facts[0].knowledge_state).toBe('provisional');
  });

  it('leaves alone what was learned beside the document, or is said by somebody else as well', () => {
    const { doc, facts } = ingestFakeDocument('doc.md', 'hash-old', ['Only here', 'Here and elsewhere']);
    const other = ingestFakeDocument('other.md', 'hash-other', ['Here and elsewhere']);
    expect(other.facts[0].id).toBe(facts[1].id);
    const beside = adapter.insertKnowledgeMemory({
      ...scope, fact: 'Learned meanwhile', fact_type: 'entity', knowledge_class: 'project_fact',
      source: 'manual', confidence: 'high', created_at: doc.created_at,
    });

    const result = refreshDocuments(adapter, scope, [{ title: 'doc.md', contentHash: 'hash-new' }]);

    expect(result.invalidatedFactCount).toBe(1);
    const states = [...facts, beside].map(({ id }) => adapter.getKnowledgeMemoryById(id)!.knowledge_state);
    expect(states).toEqual(['candidate', 'provisional', 'trusted']);
  });

  const byHost = (fact: string) =>
    ({ ...scope, fact, fact_type: 'entity', knowledge_class: 'project_fact', source: 'manual', confidence: 'high' }) as const;
  const stateOf = ({ id }: { id: number }) => adapter.getKnowledgeMemoryById(id)!.knowledge_state;

  it('finds what a file of 5.1.0 read in a document, and not what was taught in the same second', () => {
    const work = mkdtempSync(join(tmpdir(), 'refresh-'));
    const path = join(work, '5.1.0.db');
    writeFileSync(path, gunzipSync(readFileSync(new URL('upgrade/fixtures/5.1.0.db.gz', import.meta.url))));
    const store = createSQLiteAdapter(path);
    try {
      const billing = { tenant_id: 'acme', system_id: 'support', scope_id: 'billing' };
      const statesNow = () => store.getActiveKnowledgeMemory(billing).map(({ fact, knowledge_state }) => [fact, knowledge_state]);
      const before = statesNow();
      const read = 'must be restarted after a schema change';
      expect(before).toContainEqual([read, 'trusted']);
      expect(before).toContainEqual(['Invoices are exported as CSV.', 'trusted']);

      const result = refreshDocuments(store, billing, [{ title: 'Runbook', contentHash: 'changed' }]);

      expect(result.invalidatedFactCount).toBe(1);
      const changed = ([fact, state]: string[]) => [fact, fact === read ? 'candidate' : state];
      expect(statesNow().sort()).toEqual(before.map(changed).sort());
    } finally {
      store.close();
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('finds the facts that a host stored itself while it read the document', () => {
    const before = adapter.insertKnowledgeMemory(byHost('Stored before'));
    const doc = adapter.insertSourceDocument({ ...scope, title: 'doc.md', content_hash: 'old', token_estimate: 1 });
    const read = adapter.insertKnowledgeMemory(byHost('Read in it'));
    adapter.updateSourceDocument(doc.id, { status: 'processed', fact_count: 1, processed_at: doc.created_at });
    const after = adapter.insertKnowledgeMemory(byHost('Stored after'));

    refreshDocuments(adapter, scope, [{ title: 'doc.md', contentHash: 'new' }]);

    expect([before, read, after].map(stateOf)).toEqual(['trusted', 'candidate', 'trusted']);
  });

  it('leaves alone what a callback read that another document or a person says as well', () => {
    const texts = ['Only here', 'In both', 'Said by a person'];
    const rows = texts.map((fact) => adapter.insertKnowledgeMemory(byHost(fact)));
    for (const title of ['one.md', 'two.md'])
      adapter.insertSourceDocument({ ...scope, title, content_hash: 'old', token_estimate: 1 });
    const refresh = (title: string, contentHash: string, read: typeof rows) =>
      refreshDocuments(adapter, scope, [{ title, contentHash, content: 'c' }], () => read);
    refresh('one.md', 'new', rows);
    refresh('two.md', 'new', [rows[1]]);
    const statement = { ref: null, origin: 'ana', voice: 'person', occasion: null, stance: 'asserted', saidAt: null } as const;
    adapter.runBeliefProgram!(
      () => admit({ scope, principal: OPERATOR, statement, claim: byHost(texts[2]), role: 'for' }),
      scope,
    );

    expect(refresh('one.md', 'newer', []).invalidatedFactCount).toBe(1);
    expect(rows.map(stateOf)).toEqual(['candidate', 'trusted', 'trusted']);
  });

  it('handles documents that were never processed (no processed_at)', () => {
    // Insert a pending document that was never processed
    adapter.insertSourceDocument({
      ...scope,
      title: 'pending.md',
      content_hash: 'hash-pending',
      token_estimate: 50,
    });

    const result = refreshDocuments(adapter, scope, [
      { title: 'pending.md', contentHash: 'hash-different' },
    ]);

    // Document changed but no facts to invalidate (never processed)
    expect(result.changed.length).toBe(1);
    expect(result.invalidatedFactCount).toBe(0);
  });

  it('rolls back document state and invalidated facts when re-ingest fails', () => {
    const { doc, facts } = ingestFakeDocument('doc1.md', 'hash-aaa', ['Fact A', 'Fact B']);

    expect(() =>
      refreshDocuments(
        adapter,
        scope,
        [{ title: 'doc1.md', contentHash: 'hash-new', content: 'updated content' }],
        () => {
          throw new Error('re-ingest failed');
        },
      ),
    ).toThrow(/re-ingest failed/);

    const restored = adapter.getSourceDocumentById(doc.id);
    expect(restored?.status).toBe('processed');
    expect(restored?.fact_count).toBe(facts.length);
    expect(restored?.processed_at).not.toBeNull();

    for (const fact of facts) {
      expect(adapter.getKnowledgeMemoryById(fact.id)?.knowledge_state).toBe(fact.knowledge_state);
    }
  });

  it('propagates the original error even when fact restore partially fails', () => {
    const { facts } = ingestFakeDocument('doc1.md', 'hash-aaa', ['Fact A', 'Fact B', 'Fact C']);

    const originalUpdate = adapter.updateKnowledgeMemory.bind(adapter);
    let restoreCallCount = 0;
    const spy = vi.spyOn(adapter, 'updateKnowledgeMemory').mockImplementation((id, patch) => {
      // During restore (after re-ingest fails), fail on the second fact
      if (patch.knowledge_state && patch.knowledge_state !== 'candidate') {
        restoreCallCount++;
        if (restoreCallCount === 2) {
          throw new Error('restore failed on fact');
        }
      }
      return originalUpdate(id, patch);
    });

    expect(() =>
      refreshDocuments(
        adapter,
        scope,
        [{ title: 'doc1.md', contentHash: 'hash-new', content: 'updated content' }],
        () => {
          throw new Error('re-ingest exploded');
        },
      ),
    ).toThrow(/re-ingest exploded/);

    spy.mockRestore();
  });
});
