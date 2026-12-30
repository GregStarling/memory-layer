/** Reading is not writing: whatever is asked of a manager, no table is another one afterwards. */
import { afterAll, describe, expect, it } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { EmbeddingGenerator } from '../contracts/embedding.js';
import { normalizeScope } from '../contracts/identity.js';
import { getNativeSyncAdapter } from '../contracts/native-sync.js';
import { createMemoryManager, type MemoryManager } from '../core/manager.js';
import { closeStores, STORES, type Stored } from './belief-past.js';
import { createRng } from './property/kit.js';

const SCOPE = normalizeScope({ tenant_id: 't', system_id: 'a', workspace_id: 'w', scope_id: 's' });
const NEIGHBOUR = { ...SCOPE, system_id: 'b' };
const ANN = { actor_kind: 'human', actor_id: 'ann', system_id: null, display_name: null, metadata: null } as const;
const BOB = { ...ANN, actor_id: 'bob' };

const embed: EmbeddingGenerator = async (texts) => texts.map((text) => Float32Array.from([text.length % 7, text.length % 5, 1]));

function manage(adapter: AsyncStorageAdapter, scope = SCOPE): MemoryManager {
  return createMemoryManager({
    asyncAdapter: adapter, scope, sessionId: 's1', closeAdapter: false, embeddingGenerator: embed,
    contextContracts: { short: { tokenBudget: 500 } },
    monitorPolicy: { floorTurns: 1, floorTokens: 1, softRetainTurns: 1, hardRetainTurns: 1 },
    summarizer: async (turns) => ({ summary: turns.map(({ content }) => content).join(' '), key_entities: ['MySQL'], topic_tags: ['db'] }),
    extractor: async (summary) => (summary.includes('MySQL') ? [{ fact: 'The backups of MySQL run nightly', factType: 'reference', confidence: 'high', sourceText: summary }] : []),
    structuredClient: { generate: async () => '{}' },
  });
}

/** Something of every kind, and an answer that was given facts. */
async function populate(adapter: AsyncStorageAdapter) {
  const [memory, neighbour] = [manage(adapter), manage(adapter, NEIGHBOUR)];
  await memory.processTurn('user', 'We decided that the backups of MySQL run nightly. What is blocked?');
  await memory.processExchange('Where is the runbook of MySQL?', 'In the docs, next to the plan.');
  await memory.forceCompact();
  const wrong = await memory.learnFact('The database is MySQL', 'reference');
  const other = await memory.learnFact('The team prefers short reviews', 'preference', 'low');
  await neighbour.learnFact('The staging database is MySQL too', 'reference', 'high', null, { visibilityClass: 'tenant' });
  const ruled = await memory.belief.correct({ kind: 'fact', id: other.id }, { kind: 'wrong', to: 'The team prefers long reviews', reason: 'misheard' });
  await memory.belief.as({ id: 'planner', voice: 'model' }).correct({ kind: 'fact', id: wrong.id }, { kind: 'wrong', reason: 'a guess' });
  const playbook = await memory.createPlaybook({ title: 'Restore MySQL', description: 'from a dump', instructions: 'Load the dump.', status: 'active' });
  const item = await memory.trackWorkItem('Move MySQL to a new host', 'objective', 'open', 'by May', { visibilityClass: 'tenant' });
  await memory.claimWorkItem({ workItemId: item.id, actor: ANN });
  await memory.handoffWorkItem({ workItemId: item.id, fromActor: ANN, toActor: BOB, summary: 'yours now' });
  await memory.addAssociation({ source_kind: 'knowledge', source_id: wrong.id, target_kind: 'playbook', target_id: playbook.id, association_type: 'supports' });
  const { document } = await memory.ingestDocument('The database is MySQL 8.', { title: 'Notes' });
  await memory.getContext('Which database is it?');
  const answer = await memory.processTurn('assistant', 'It is MySQL.');
  return { memory, wrong, answer, playbook, item, document, ruling: ruled.rulingId };
}
type World = Awaited<ReturnType<typeof populate>>;

/** Every read method of the manager by its name, as a caller would use it. */
function readsOf({ memory, wrong, playbook, item, document }: World): Record<string, () => unknown> {
  const fact = { kind: 'fact', id: wrong.id } as const;
  const now = Math.floor(Date.now() / 1000);
  const wide = { view: 'workspace_shared', viewer: ANN, includeCoordinationState: true, contract: 'short' } as const;
  return {
    getContext: async () => [await memory.getContext(), await memory.getContext('Which database is it?'), await memory.getContext('MySQL', wide)],
    getSessionBootstrap: () => memory.getSessionBootstrap('MySQL', wide),
    getRuntimeDiagnostics: () => memory.getRuntimeDiagnostics(),
    recall: () => memory.recall({ start_at: 0, end_at: now }),
    search: () => memory.search('MySQL', { includeProvisional: true, includeDisputed: true }),
    searchCrossScope: () => memory.searchCrossScope('MySQL', 'tenant'),
    reflect: () => memory.reflect({ query: 'MySQL' }),
    getProfile: () => memory.getProfile(),
    getContextGovernance: () => memory.getContextGovernance(),
    getContextEscalationPolicy: () => memory.getContextEscalationPolicy(),
    requestContextExpansion: () => memory.requestContextExpansion({ reason: 'more', requested: { tokenBudget: 900 } } as never),
    getContextAt: () => memory.getContextAt(now, 'MySQL'),
    getStateAt: () => memory.getStateAt(now),
    getTimeline: () => memory.getTimeline(),
    diffState: () => memory.diffState(now - 5, now),
    listMemoryEvents: () => memory.listMemoryEvents(),
    getSessionBootstrapAt: () => memory.getSessionBootstrapAt(now),
    captureSnapshot: () => memory.captureSnapshot('MySQL'),
    streamChanges: () => memory.streamChanges({ cursor: '0' })[Symbol.asyncIterator]().next(),
    resolveChangeStreamCursor: () => memory.resolveChangeStreamCursor(),
    listKnowledgeChanges: () => memory.listKnowledgeChanges(),
    pollForChanges: () => memory.pollForChanges(new Date(0)),
    getFactsAt: () => memory.getFactsAt(now),
    getLastRulingId: () => memory.temporal.getLastRulingId(),
    getContextMonitor: () => memory.getContextMonitor(),
    getRecentCompactionLogs: () => memory.getRecentCompactionLogs(),
    listWorkClaims: () => memory.listWorkClaims(),
    listPendingHandoffs: () => memory.listPendingHandoffs({ actor: BOB }),
    getPlaybook: () => memory.getPlaybook(playbook.id),
    listPlaybooks: () => memory.listPlaybooks(),
    searchPlaybooks: () => memory.searchPlaybooks('MySQL'),
    getAssociations: () => memory.getAssociations('knowledge', wrong.id),
    traverseAssociations: () => memory.traverseAssociations('knowledge', wrong.id),
    getGraphReport: () => memory.getGraphReport(),
    discover: () => memory.discover(),
    inspectKnowledge: () => memory.inspectKnowledge(wrong.id),
    listKnowledge: () => memory.listKnowledge(),
    getKnowledgeAudits: () => memory.getKnowledgeAudits({ knowledgeId: wrong.id }),
    getDueReverification: () => memory.getDueReverification(),
    searchEpisodes: () => memory.searchEpisodes({ query: 'MySQL' } as never),
    summarizeEpisode: () => memory.summarizeEpisode('s1'),
    searchCognitive: () => memory.searchCognitive({ query: 'MySQL' } as never),
    reflectOnKnowledge: () => memory.reflectOnKnowledge(),
    derive: () => memory.derive(),
    getCurationSummary: () => memory.getCurationSummary(),
    getCoreMemory: () => memory.getCoreMemory(),
    getSourceDocument: () => memory.getSourceDocument(document.id),
    listSourceDocuments: () => memory.listSourceDocuments(),
    exportAsMarkdown: () => memory.exportAsMarkdown(),
    getAliases: () => memory.getAliases(),
    loadAliases: () => memory.loadAliases(),
    getAliasCandidates: () => memory.getAliasCandidates(),
    getOntology: () => memory.getOntology(),
    loadOntology: () => memory.loadOntology(),
    exportBundle: () => memory.exportBundle('all'),
    'belief.as': () => memory.belief.as({ id: 'ann', voice: 'person' }),
    'belief.why': () => memory.belief.why(fact),
    'belief.when': () => memory.belief.when(fact),
    'belief.blame': () => memory.belief.blame(fact),
    'belief.dependents': () => memory.belief.dependents(fact),
    'belief.verify': () => memory.belief.verify(),
    'belief.proposals': () => memory.belief.proposals(),
    'belief.branch': async () => {
      const branch = await memory.belief.branch();
      await branch.correct(fact, { kind: 'wrong', reason: 'to see what falls' });
      return [await branch.diff(), await branch.getContext('MySQL')];
    },
    'belief.replay': () => memory.belief.replay({ without: [fact], samples: 1 }),
    'belief.bisect': () => memory.belief.bisect({ good: { event: '0' }, bad: { time: now }, test: async (view) => (await view.standing(fact)) !== null }),
    'belief.smallestChange': () => memory.belief.smallestChange({ ref: fact }, { maxTests: 5 }),
    'coordination.listWorkClaims': () => memory.coordination.listWorkClaims({ actor: ANN }),
    'work items of a branch': async () => (await memory.belief.branch()).standing({ kind: 'work_item', id: item.id }),
  };
}

const WRITES = [
  'processTurn', 'processExchange', 'recordDecision', 'forceCompact', 'learnFact', 'trackWorkItem', 'runMaintenance', 'close',
  'setDefaultContextContract', 'putContextContract', 'deleteContextContract', 'putContextInvariant', 'deleteContextInvariant',
  'setContextEscalationPolicy', 'updateWorkItem', 'claimWorkItem', 'renewWorkClaim', 'releaseWorkClaim', 'handoffWorkItem', 'acceptHandoff',
  'rejectHandoff', 'cancelHandoff', 'createPlaybook', 'createPlaybookFromTask', 'revisePlaybook', 'updatePlaybook', 'recordPlaybookUse',
  'addAssociation', 'removeAssociation', 'reverifyKnowledge', 'runReverification', 'reembedKnowledge', 'ingestDocument', 'promoteResponse',
  'setAliases', 'saveAliases', 'setOntology', 'saveOntology', 'importBundle', 'refreshDocuments',
  'belief.correct', 'belief.forget', 'belief.confirm', 'belief.restore',
];
/** They read through a synchronous adapter only. */
const SYNCHRONOUS = ['exportBundle', 'getGraphReport', 'discover'];

/** Asks everything twice in some order. Gives the names of what changed a table. */
async function writersAmong(store: Stored, reads: Record<string, () => unknown>, seed: number): Promise<string[]> {
  const rng = createRng(seed);
  const order = [...Object.keys(reads), ...Object.keys(reads)].map((name) => ({ name, at: rng.next() })).sort((a, b) => a.at - b.at);
  const isSync = getNativeSyncAdapter(store.adapter) !== null;
  const writers = new Set<string>();
  let before = await store.digest();
  for (const { name } of order) {
    if (!isSync && SYNCHRONOUS.includes(name)) continue;
    await reads[name]();
    const after = await store.digest();
    if (after !== before) writers.add(name);
    before = after;
  }
  return [...writers];
}

describe.each(STORES)('reading from $name', { timeout: 120_000 }, ({ enabled, open }) => {
  const maybe = it.skipIf(!enabled);
  afterAll(closeStores);
  const seed = Math.floor(Math.random() * 1e9);

  maybe('changes no table, whatever is asked and in whatever order', async () => {
    const store = await open();
    try {
      const reads = readsOf(await populate(store.adapter));
      expect(await writersAmong(store, reads, seed), `seed ${seed}`).toEqual([]);
    } finally {
      await store.close();
    }
  });

  maybe('changes no table before any program has run either, where no origin is asked for', async () => {
    const store = await open();
    try {
      await store.adapter.insertKnowledgeMemory({ ...SCOPE, fact: 'The database is MySQL', fact_type: 'reference', source: 'manual', confidence: 'high' });
      const memory = manage(store.adapter);
      const reads = {
        getContext: () => memory.getContext('MySQL'), getSessionBootstrap: () => memory.getSessionBootstrap('MySQL'),
        search: () => memory.search('MySQL'), searchCrossScope: () => memory.searchCrossScope('MySQL', 'tenant'),
        proposals: () => memory.belief.proposals(), branch: async () => (await memory.belief.branch()).getContext('MySQL'), replay: () => memory.belief.replay(),
      };
      expect(await writersAmong(store, reads, seed), `seed ${seed}`).toEqual([]);
    } finally {
      await store.close();
    }
  });

  maybe('would be noticed if it counted as use', async () => {
    const store = await open();
    try {
      const { adapter } = store;
      const { id } = await adapter.insertKnowledgeMemory({ ...SCOPE, fact: 'The database is MySQL', fact_type: 'reference', source: 'manual', confidence: 'high' });
      const reads = {
        search: async () => {
          await manage(adapter).search('MySQL');
          await adapter.touchKnowledgeMemories([id]);
        },
      };
      expect(await writersAmong(store, reads, seed)).toEqual(['search']);
    } finally {
      await store.close();
    }
  });
});

it('leaves no method of the manager out', async () => {
  const store = await STORES[0].open();
  const world = await populate(store.adapter);
  const { memory } = world;
  const names = Object.entries(memory).flatMap(([name, member]) => (typeof member === 'function' ? name : []));
  const known = new Set([...Object.keys(readsOf(world)), ...WRITES]);
  const missing = [...names, ...Object.keys(memory.belief).map((name) => `belief.${name}`)].filter((name) => !known.has(name));
  const namespaces = [memory.coordination, memory.governance, memory.temporal, memory.playbooks, memory.curation, memory.graph];
  // What a namespace has, the manager has under the same name.
  missing.push(...namespaces.flatMap((namespace) => Object.keys(namespace)).filter((name) => !known.has(name)));
  expect(missing).toEqual([]);
  await store.close();
});
