import type { MemoryScope } from '../contracts/identity.js';
import type { BeliefSupport } from '../contracts/belief.js';
import { call, type Calls } from '../contracts/native-sync.js';
import type { StorageAdapter } from '../contracts/storage.js';
import { compareTemporalIds } from '../contracts/temporal.js';
import type { MemoryEventEntityKind, MemoryEventRecord } from '../contracts/temporal.js';
import type { SourceDocument, KnowledgeMemory } from '../contracts/types.js';
import { notedAt } from './belief/adopt.js';
import { commit, link, nodesAt, open } from './belief/commit.js';
import { catchUp } from './belief/correct.js';
import { believed, Graph } from './belief/graph.js';
import { ask, type Program } from './belief/program.js';
import { decide } from './belief/rule.js';
import { CALLER, isNamed } from './belief/stand.js';
import { isGivenUp, learningNow } from './learn.js';

/**
 * Descriptor for a document whose content may have changed.
 * Callers provide the current content hash so the refresh engine can
 * compare it against the stored hash from the last ingestion.
 */
export interface DocumentDescriptor {
  /** Title used to match the stored document. */
  title: string;
  /** SHA-256 hash of the document's current content. */
  contentHash: string;
  /** New content to re-ingest when the document has changed. */
  content?: string;
}

/**
 * Callback invoked for each changed document that needs re-ingestion.
 * Receives the document and its new content, returns newly extracted facts.
 */
export type ReIngestCallback = (document: SourceDocument, content: string) => KnowledgeMemory[];

/**
 * Result of a corpus refresh operation.
 */
export interface RefreshResult {
  /** Documents whose content hash has not changed — left untouched. */
  unchanged: SourceDocument[];
  /** Documents whose content hash changed — reset to pending, facts invalidated. */
  changed: SourceDocument[];
  /** Number of knowledge facts marked for re-extraction. */
  invalidatedFactCount: number;
  /** Number of facts created from re-ingestion of changed documents. */
  reIngestedFactCount: number;
}

/**
 * Incrementally refresh a document corpus.
 *
 * Compares current content hashes (from `documents`) against stored
 * hashes from previous ingestion. Documents whose hash has changed are
 * reset to `pending` so the caller can re-ingest them. Knowledge facts that
 * are believed only because of a changed document are marked for re-extraction
 * by setting their `knowledge_state` to `candidate`. Of a document that was read before 6.0 it is
 * not recorded what it said: there it is what the host stored while it processed the document.
 *
 * When a `reIngest` callback is provided and the descriptor includes
 * `content`, changed documents are immediately re-ingested. If that fails, the
 * document and its facts stay as they were.
 *
 * Unchanged documents and their facts are left untouched.
 */
export function refreshDocuments(
  adapter: StorageAdapter,
  scope: MemoryScope,
  documents: DocumentDescriptor[],
  reIngest?: ReIngestCallback,
): RefreshResult {
  const unchanged: SourceDocument[] = [];
  const changed: SourceDocument[] = [];
  let invalidatedFactCount = 0;
  let reIngestedFactCount = 0;

  // Load all stored documents for this scope
  const stored = collectAllDocuments(adapter, scope);
  const storedByTitle = new Map(stored.map((doc) => [doc.title, doc]));

  for (const descriptor of documents) {
    const existing = storedByTitle.get(descriptor.title);
    if (!existing) {
      // New document — not previously ingested, skip (caller should use ingestDocument)
      continue;
    }

    if (existing.content_hash === descriptor.contentHash) {
      unchanged.push(existing);
      continue;
    }

    const done = learningNow(adapter, scope, (store) =>
      refresh(store, scope, existing, descriptor, reIngest),
    );
    changed.push(done.document);
    invalidatedFactCount += done.invalidated;
    reIngestedFactCount += done.reIngested;
  }

  return { unchanged, changed, invalidatedFactCount, reIngestedFactCount };
}

/**
 * Collect all source documents for a scope across pagination.
 */
function collectAllDocuments(adapter: StorageAdapter, scope: MemoryScope): SourceDocument[] {
  const all: SourceDocument[] = [];
  let cursor: number | null | undefined;
  for (;;) {
    const page = adapter.listSourceDocuments(scope, {
      limit: 100,
      ...(cursor != null ? { cursor } : {}),
    });
    all.push(...page.items);
    if (!page.hasMore) break;
    cursor = page.nextCursor ?? undefined;
  }
  return all;
}

function* refresh(
  store: StorageAdapter,
  scope: MemoryScope,
  existing: SourceDocument,
  { content, contentHash }: DocumentDescriptor,
  reIngest?: ReIngestCallback,
): Calls<{ document: SourceDocument; invalidated: number; reIngested: number }> {
  const waiting = { status: 'pending', processed_at: null } as const;
  const document = store.updateSourceDocument(existing.id, waiting) ?? existing;
  const run = <T>(program: () => Program<T>) => call(store.runBeliefProgram!(program, scope));
  const isRecorded = yield* run(() => hasWords(existing.id));
  const old = isRecorded ? [] : storedDuring(store, scope, existing);
  const facts = yield* run(() => factsOnlyIn(scope, existing.id, old));
  for (const id of facts) store.updateKnowledgeMemory(id, { knowledge_state: 'candidate' });
  const done = (reIngested: number) => ({ document, invalidated: facts.length, reIngested });
  if (!reIngest || !content) return done(0);

  const read = reIngest(document, content);
  yield* run(() => note(scope, existing.id, read));
  yield* run(() => dropGivenUp(scope, read));
  store.updateSourceDocument(existing.id, {
    status: 'processed',
    fact_count: read.length,
    processed_at: Math.floor(Date.now() / 1000),
    content_hash: contentHash,
  });
  return done(read.length);
}

function* hasWords(document: number): Program<boolean> {
  const words = yield* new Graph().find('ref', [`document:${document}`]);
  return words.length > 0;
}

/** So many events of one document are looked at. Each time that it is read there are two. */
const MOST_EVENTS = 1000;

/**
 * What the host stored while it read the document. The log says that to the event: after the one
 * before the document was processed. Without a log it is all that was stored in that time.
 */
function storedDuring(
  store: StorageAdapter,
  scope: MemoryScope,
  { id, created_at: from, processed_at: to }: SourceDocument,
): number[] {
  if (!to) return [];
  const eventsOf = (kind: MemoryEventEntityKind, entity: number, limit: number) =>
    store.getMemoryEventsByEntity(scope, kind, String(entity), { limit }).events;
  const own = eventsOf('source_document', id, MOST_EVENTS);
  const isRead = (fact: number): boolean => {
    const [stored] = eventsOf('knowledge_memory', fact, 1);
    if (!stored || own.length === 0) return true;
    const isLater = ({ event_id }: MemoryEventRecord) =>
      compareTemporalIds(event_id, stored.event_id) > 0;
    const next = own.findIndex(isLater);
    const after = own[next]?.payload.after as Partial<SourceDocument> | undefined;
    return next > 0 && after?.status === 'processed';
  };
  return store
    .getActiveKnowledgeMemory(scope)
    .filter(({ source }) => source === 'manual')
    .filter(({ created_at: at }) => at >= from && at <= to)
    .map((row) => row.id)
    .filter(isRead);
}

/** Records where the facts were read. It adds no word for them: how they stand is up to the host. */
function* note(scope: MemoryScope, document: number, facts: KnowledgeMemory[]): Program<void> {
  yield* catchUp(
    scope,
    facts.map((fact) => fact.id),
  );
  const draft = yield* open(scope);
  for (const fact of facts) {
    const nodes = yield* nodesAt(draft.graph, { kind: 'fact', id: fact.id });
    const claim = nodes.find(({ kind }) => kind === 'claim');
    if (!claim) continue;
    const ref = { kind: 'document' as const, id: document };
    const place = yield* notedAt(draft, ref, draft.now, fact);
    yield* link(draft, claim, 'noted', [place.node_id]);
  }
  yield* commit(draft);
}

/** A document that is read again is no new word for what was given up since it was read first. */
function* dropGivenUp(scope: MemoryScope, facts: KnowledgeMemory[]): Program<void> {
  yield* catchUp(
    scope,
    facts.map((fact) => fact.id),
  );
  const draft = yield* open(scope);
  for (const fact of facts) {
    if (!(yield* isGivenUp(scope, fact, fact.id))) continue;
    const target = { kind: 'fact', id: fact.id } as const;
    yield* decide(draft, CALLER, { act: 'withdraw', target, reason: 'given up before' });
  }
  yield* commit(draft);
}

/**
 * The facts that are believed, and for nothing but what the document says. Where the host stored a
 * fact itself, it does not say why. It counts as said by the document if it was read there: `old`
 * names those of which only that is known.
 */
function* factsOnlyIn(scope: MemoryScope, document: number, old: number[]): Program<number[]> {
  yield* catchUp(scope, old);
  const graph = new Graph();
  const words = yield* graph.find('ref', [`document:${document}`]);
  const rows = yield* graph.find(
    'ref',
    old.map((id) => `fact:${id}`),
  );
  const readers = yield* graph.readersOf(words.map((node) => node.node_id));
  const found = new Set(readers);
  for (const { node_id: id } of rows) found.add(id);
  yield* graph.loadSupports([...found]);

  const isIn = (id: number) => words.some((node) => node.node_id === id);
  const isHosts = (id: number): boolean => {
    const node = graph.node(id);
    return node.kind === 'source' && !isNamed(node);
  };
  const isOnlyIn = (id: number): boolean => {
    const inputsAs = (role: BeliefSupport['role']) =>
      graph
        .supportsOf(id)
        .filter((support) => support.role === role)
        .flatMap(({ inputs }) => inputs);
    const readIn = inputsAs('noted').filter((input) => graph.node(input).ref_kind === 'document');
    const isRead = readIn.length > 0 || rows.some((node) => node.node_id === id);
    const isFromIt = (input: number) => isIn(input) || (isRead && isHosts(input));
    return readIn.every(isIn) && inputsAs('for').every(isFromIt);
  };
  const ids = [...found]
    .map((id) => graph.node(id))
    .filter(({ kind, standing }) => kind === 'claim' && believed(standing))
    .filter((node) => isOnlyIn(node.node_id))
    .map((node) => node.ref_id);
  // A host can dispute the stored row without changing the document's evidence.
  const current = ids.length ? yield* ask({ op: 'facts', ids }) : [];
  return current.filter((row) => row.knowledge_state !== 'disputed').map((row) => row.id);
}
