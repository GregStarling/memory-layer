import { createHash } from 'crypto';
import { boundedLimit, KEPT } from '../../adapters/shared/input.js';
import { MEMORY_EXPORT_MARKER } from '../../contracts/belief.js';
import type { Principal, Ref, SourceInput } from '../../contracts/belief.js';
import { call, type Calls } from '../../contracts/native-sync.js';
import { normalizeScope, type ScopeLevel } from '../../contracts/identity.js';
import {
  ProviderUnavailableError,
  ResourceNotFoundError,
  ScopeMismatchError,
  ValidationError,
} from '../../contracts/errors.js';
import type {
  EpisodeSearchOptions,
  EpisodeSummary,
  FactConfidence,
  FactType,
  KnowledgeDecision,
  KnowledgeEvidence,
  KnowledgeMemory,
  KnowledgeMemoryAudit,
  KnowledgeState,
  KnowledgeTrustAssessment,
  PaginatedResult,
  PaginationOptions,
  SourceDocument,
} from '../../contracts/types.js';
import type { MarkdownExportOptions, MarkdownExportResult } from '../../contracts/export.js';
import type { CognitiveSearchOptions, CognitiveSearchResult } from '../../contracts/cognitive.js';
import type {
  ReflectOnKnowledgeOptions,
  KnowledgeReflectionResult,
} from '../../contracts/reflection.js';
import type { DeriveOptions, DerivedOutput } from '../../contracts/derived.js';
import type { CurationOptions, CurationSummary } from '../../contracts/curation.js';
import type { CoreMemoryOptions, CoreMemoryBundle } from '../../contracts/core-memory.js';
import type { AliasCandidate, AliasMap } from '../../contracts/aliases.js';
import type { OntologyConfig } from '../../contracts/ontology.js';
import type {
  BundleExportOptions,
  BundleImportOptions,
  MemoryBundle,
} from '../../contracts/bundles.js';
import { groupBy } from '../cluster.js';
import { extractFacts, normalizeExtractedFact } from '../extractor.js';
import type { ExtractedFact } from '../extractor.js';
import { learnExported, learning, learnLines, rowFor, type Stated, type Store } from '../learn.js';
import { cadenceOf, resolveMaintenancePolicy } from '../knowledge-lifecycle.js';
import { reverify } from '../reverify.js';
import { createUpkeep, takingTurns } from '../upkeep.js';
import { searchEpisodes, summarizeEpisode } from '../episodic.js';
import { searchCognitive } from '../cognitive.js';
import { reflectOnKnowledge } from '../reflection.js';
import { derive } from '../derived.js';
import { getCurationSummary, type CurationInput } from '../curation.js';
import { getCoreMemory } from '../core-memory.js';
import { discoverAliasCandidates, type DiscoverAliasCandidatesOptions } from '../aliases.js';
import { exportAsMarkdown } from '../markdown-export.js';
import { provenIn } from '../proofs.js';
import { OWN_COMMENT } from '../claims/statements.js';
import {
  exportBundle,
  importBundle,
  type ExportBundleResult,
  type ImportBundleResult,
} from '../bundles.js';
import {
  refreshDocuments,
  type DocumentDescriptor,
  type RefreshResult,
} from '../corpus-refresh.js';
import {
  parseAliases,
  parseOntology,
  SCOPE_CONFIG_KEYS,
  serializeAliases,
  serializeOntology,
} from '../scope-config.js';
import { emitMemoryEvent } from '../telemetry.js';
import { estimateTokens } from '../tokens.js';
import {
  entityMatchesScope,
  knowledgeMatchesScope,
  resolveSyncAdapter,
  sessionHistory,
} from '../manager-support.js';
import type { MaintenanceReport } from '../maintenance.js';
import { lastRulingId, readable, withoutMarks } from '../readable.js';
import type { CapabilityContext } from './context.js';
import { nowSeconds } from '../validation.js';

/**
 * Curation namespace (Phase 6.2): knowledge lifecycle and higher-order
 * knowledge operations — reverification, candidate/evidence inspection,
 * reflection/derivation, curation summaries, document ingestion/export,
 * bundles, aliases/ontology config, and episodic/cognitive analysis. This
 * capability OWNS the mutable curation caches (last maintenance/reflection/
 * derived results + timestamps) that feed {@link getCurationSummary} — these
 * were previously closure state in the manager factory (item 3).
 */
export interface CurationCapability {
  inspectKnowledge(id: number): Promise<{
    knowledge: KnowledgeMemory | null;
    evidence: KnowledgeEvidence[];
    audits: KnowledgeMemoryAudit[];
  }>;
  listKnowledge(options?: PaginationOptions): Promise<PaginatedResult<KnowledgeMemory>>;
  getKnowledgeAudits(options?: {
    knowledgeId?: number;
    limit?: number;
  }): Promise<KnowledgeMemoryAudit[]>;
  getDueReverification(options?: { limit?: number }): Promise<KnowledgeMemory[]>;
  reverifyKnowledge(id: number): Promise<KnowledgeTrustAssessment>;
  runReverification(options?: { limit?: number }): Promise<{
    reverifiedKnowledgeIds: number[];
    demotedKnowledgeIds: number[];
  }>;
  reembedKnowledge(options?: { batchSize?: number }): Promise<{ reembeddedIds: number[] }>;
  searchEpisodes(options: EpisodeSearchOptions): Promise<EpisodeSummary[]>;
  summarizeEpisode(
    sessionId: string,
    options?: { detailLevel?: EpisodeSummary['detailLevel'] },
  ): Promise<EpisodeSummary>;
  searchCognitive(options: CognitiveSearchOptions): Promise<CognitiveSearchResult>;
  reflectOnKnowledge(options?: ReflectOnKnowledgeOptions): Promise<KnowledgeReflectionResult>;
  derive(options?: DeriveOptions): Promise<DerivedOutput[]>;
  getCurationSummary(
    input?: Partial<CurationInput>,
    options?: CurationOptions,
  ): Promise<CurationSummary>;
  getCoreMemory(options?: CoreMemoryOptions): Promise<CoreMemoryBundle>;
  ingestDocument(
    content: string,
    options: {
      title: string;
      url?: string;
      mimeType?: string;
      metadata?: Record<string, string>;
      /** Who hands it in. What a model hands in is what a model says. @experimental */
      principal?: Principal;
      /** The widest level that they may read, if it is not the tenant. @experimental */
      keyLevel?: ScopeLevel;
    },
  ): Promise<{
    document: SourceDocument;
    knowledge: KnowledgeMemory[];
  }>;
  getSourceDocument(id: number): Promise<SourceDocument | null>;
  listSourceDocuments(options?: PaginationOptions): Promise<PaginatedResult<SourceDocument>>;
  exportAsMarkdown(options?: MarkdownExportOptions): Promise<MarkdownExportResult>;
  promoteResponse(
    turnId: number,
    options?: {
      factTypes?: FactType[];
      minConfidence?: FactConfidence;
      /** The widest level that the caller may read, if it is not the tenant. @experimental */
      keyLevel?: ScopeLevel;
    },
  ): Promise<KnowledgeMemory[]>;
  setAliases(aliasMap: AliasMap): void;
  getAliases(): AliasMap | undefined;
  saveAliases(aliasMap: AliasMap): Promise<void>;
  loadAliases(): Promise<AliasMap | undefined>;
  getAliasCandidates(options?: DiscoverAliasCandidatesOptions): Promise<AliasCandidate[]>;
  setOntology(ontology: OntologyConfig): void;
  getOntology(): OntologyConfig | undefined;
  saveOntology(ontology: OntologyConfig): Promise<void>;
  loadOntology(): Promise<OntologyConfig | undefined>;
  exportBundle(name: string, options?: Partial<BundleExportOptions>): ExportBundleResult;
  importBundle(bundle: MemoryBundle, options: BundleImportOptions): ImportBundleResult;
  refreshDocuments(documents: DocumentDescriptor[]): RefreshResult;
}

export interface CurationModule {
  namespace: CurationCapability;
  /**
   * Record the latest maintenance report into the curation cache. Called by
   * the top-level `runMaintenance` daily driver so a later
   * {@link CurationCapability.getCurationSummary} auto-populates without args.
   */
  recordMaintenance(report: MaintenanceReport, timestamp: number): void;
}

const DECISIONS: Partial<Record<KnowledgeState, KnowledgeDecision>> = {
  trusted: 'promote_candidate',
  provisional: 'keep_provisional',
  disputed: 'mark_disputed',
};

const isDemoted = (before: KnowledgeMemory, after: KnowledgeMemory): boolean =>
  before.knowledge_state === 'trusted' && after.knowledge_state !== 'trusted';

/** So many facts are looked for in one go, and about so many heard. */
const FOUND_AT_ONCE = 10_000;
const HEARD_AT_ONCE = 25;

/** A fact is judged with all that share its slot, so these stay together. */
function bySlots(facts: KnowledgeMemory[]): KnowledgeMemory[][] {
  let batch: KnowledgeMemory[] = [];
  const batches = [batch];
  for (const sharing of groupBy(facts, (fact) => [fact.slot_key ?? fact.id]).values()) {
    const isFull = batch.length > 0 && batch.length + sharing.length > HEARD_AT_ONCE;
    if (isFull) batches.push((batch = []));
    batch.push(...sharing);
  }
  return batches;
}

const withoutComments = (text: string) => text.replace(OWN_COMMENT, '');

export function createCurationCapability(ctx: CapabilityContext): CurationModule {
  const {
    asyncAdapter: adapter,
    config,
    onEvent,
    circuitBreakers,
    activeEmbeddingModel: model,
    emitKnowledgeChange,
    emitDegradation,
    maybeEmbedKnowledge,
  } = ctx;
  const reads = readable(adapter, config);

  // Curation caches (item 3): auto-populate the curation summary from the most
  // recent maintenance/reflection/derivation the manager has run.
  const cache: CurationInput = {};
  let rulingId = 0;

  /** What was reflected or derived before a ruling may repeat what it took back. */
  async function dropOld(): Promise<void> {
    const last = await lastRulingId(adapter, config.scope);
    if (last > rulingId) {
      cache.reflection = cache.reflectionTimestamp = undefined;
      cache.derived = cache.derivedTimestamp = undefined;
    }
    rulingId = last;
  }

  const cadence = cadenceOf(resolveMaintenancePolicy(config.maintenancePolicy));

  async function dueNow(limit = Number.MAX_SAFE_INTEGER): Promise<KnowledgeMemory[]> {
    const upkeep = createUpkeep(adapter, config.scope);
    return upkeep.answer('listDueKnowledge', cadence, nowSeconds(), boundedLimit(limit));
  }

  async function reverifyAll(facts: KnowledgeMemory[]): Promise<KnowledgeMemory[]> {
    const reverified = await reverify(adapter, config.scope, facts, cadence);
    facts.forEach((fact, i) => {
      emitKnowledgeChange(isDemoted(fact, reverified[i]) ? 'demoted' : 'reverified', reverified[i]);
    });
    return reverified;
  }

  function episodeReader(method: string) {
    const { structuredClient: client, scope, logger } = config;
    if (!client) {
      throw new ProviderUnavailableError(
        `${method} requires a structuredClient in MemoryManagerConfig`,
      );
    }
    return { adapter: reads, scope, client, telemetry: { logger, onEvent } };
  }

  const sync = (method: string) => resolveSyncAdapter(config, adapter, method);

  const namespace: CurationCapability = {
    async inspectKnowledge(id) {
      const knowledge = await adapter.getKnowledgeMemoryById(id);
      if (!knowledge || !knowledgeMatchesScope(knowledge, config.scope)) {
        return { knowledge: null, evidence: [], audits: [] };
      }
      const evidence = await adapter.listKnowledgeEvidenceForKnowledge(id);
      const audits = await adapter.getKnowledgeMemoryAuditsForKnowledge(config.scope, id, 50);
      return { knowledge, evidence, audits };
    },

    listKnowledge: async (options) =>
      adapter.getActiveKnowledgeMemoryPaginated(config.scope, options),

    async getKnowledgeAudits(options) {
      const { knowledgeId, limit } = options ?? {};
      return knowledgeId == null
        ? adapter.getRecentKnowledgeMemoryAudits(config.scope, limit ?? 20)
        : adapter.getKnowledgeMemoryAuditsForKnowledge(config.scope, knowledgeId, limit ?? 20);
    },

    getDueReverification: (options) => dueNow(options?.limit),

    async reverifyKnowledge(id) {
      const knowledge = await adapter.getKnowledgeMemoryById(id);
      if (!knowledge) {
        throw new ResourceNotFoundError(`Memory validation: knowledge memory ${id} was not found`);
      }
      if (!knowledgeMatchesScope(knowledge, config.scope)) {
        throw new ScopeMismatchError(
          `Memory validation: knowledge memory ${id} does not belong to the requested scope`,
        );
      }
      const [heard] = await reverifyAll([knowledge]);
      return {
        trust_score: heard.trust_score,
        state: heard.knowledge_state,
        decision: DECISIONS[heard.knowledge_state] ?? 'reject_candidate',
        reasons: [heard.dispute_reason ?? `voices:${heard.evidence_count}`],
      };
    },

    async runReverification(options) {
      const rested = takingTurns();
      const reverified = new Set<number>();
      const demoted = new Set<number>();
      let left = boundedLimit(options?.limit ?? Number.MAX_SAFE_INTEGER);
      while (left > 0) {
        const found = await dueNow(Math.min(left, FOUND_AT_ONCE));
        // With a cadence of no time at all a fact is due again at once.
        const due = found.filter(({ id }) => !reverified.has(id));
        if (due.length === 0) break;
        left -= due.length;
        for (const { id } of due) reverified.add(id);
        for (const facts of bySlots(due)) {
          const heard = await reverifyAll(facts);
          facts.forEach((fact, i) => isDemoted(fact, heard[i]) && demoted.add(fact.id));
          await rested();
        }
      }
      return { reverifiedKnowledgeIds: [...reverified], demotedKnowledgeIds: [...demoted] };
    },

    async reembedKnowledge(options) {
      // Phase 2.4: batch re-embed active knowledge whose stored (model,
      // dimensions) mismatch the active provider (or has no stored vector).
      // No-op without a provider; TODO(plan 6.3) transport routes deferred.
      const reembeddedIds: number[] = [];
      const { embeddingAdapter: embeddings } = config;
      if (!embeddings || !config.embeddingGenerator) return { reembeddedIds };
      const generate = (texts: string[]) =>
        circuitBreakers.embeddings.execute(() => config.embeddingGenerator!(texts));
      const batchSize = Math.max(1, options?.batchSize ?? 50);
      const activeKnowledge = await adapter.getActiveKnowledgeMemory(config.scope);

      // Probe the active provider's dimensionality once.
      let activeDims: number | undefined;
      try {
        const [probe] = await generate(['__reembed_probe__']);
        activeDims = probe?.length;
      } catch {
        activeDims = undefined;
      }

      // D3: staleness is metadata-aware. A stored embedding is stale when
      // dimensions differ from the active provider OR (the active model is known
      // AND the stored model differs) — the same-dimension model swap that a
      // length-only check misses. getEmbeddingMetadata exposes the stored model;
      // adapters that predate it fall back to a length-only check.
      const stale: KnowledgeMemory[] = [];
      for (const item of activeKnowledge) {
        if (embeddings.getEmbeddingMetadata) {
          const meta = await embeddings.getEmbeddingMetadata(item.id);
          if (
            meta &&
            (activeDims == null || meta.dimensions === activeDims) &&
            (model === 'unknown' || meta.model === model)
          ) continue;
        } else {
          const stored = await embeddings.getEmbedding(item.id);
          if (stored && (activeDims == null || stored.length === activeDims)) continue;
        }
        stale.push(item);
      }

      for (let i = 0; i < stale.length; i += batchSize) {
        const batch = stale.slice(i, i + batchSize);
        try {
          const vectors = await generate(batch.map((item) => item.fact));
          for (const [index, item] of batch.entries()) {
            const vector = vectors[index];
            if (!vector) continue;
            await embeddings.storeEmbedding(item.id, vector, {
              model,
              dimensions: vector.length,
            });
            reembeddedIds.push(item.id);
          }
        } catch (error) {
          const failure = { error: String(error), batchStart: i };
          config.logger?.warn('memory.embeddings.reembed_failed', {
            ...failure,
            batchSize: batch.length,
          });
          emitDegradation('embeddings', { stage: 'reembed', ...failure });
        }
      }

      emitMemoryEvent('manager', config.scope, { logger: config.logger, onEvent }, 0, {
        action: 'reembed_knowledge',
        activeModel: model,
        activeDimensions: activeDims ?? null,
        candidateCount: stale.length,
        reembeddedCount: reembeddedIds.length,
      });

      return { reembeddedIds };
    },

    searchEpisodes: async (options) => searchEpisodes(episodeReader('searchEpisodes'), options),

    async summarizeEpisode(sessionId, options) {
      const deps = episodeReader('summarizeEpisode');
      const history = await sessionHistory(reads, deps.scope, sessionId);
      return summarizeEpisode(deps, {
        ...history,
        sessionId,
        detailLevel: options?.detailLevel ?? 'overview',
        client: deps.client,
      });
    },

    searchCognitive: async (options) => searchCognitive(reads, config.scope, options),

    async reflectOnKnowledge(options) {
      await dropOld();
      const result = await reflectOnKnowledge(
        reads,
        config.scope,
        {
          ...options,
          scope: options?.scope ?? normalizeScope(config.scope),
          existingAliases: options?.existingAliases ?? config.aliasMap,
        },
        config.extractor,
      );
      cache.reflection = result;
      cache.reflectionTimestamp = nowSeconds();
      return result;
    },

    async derive(options) {
      await dropOld();
      const deriveScope = options?.scope ?? config.scope;
      const reflection = await reflectOnKnowledge(
        reads,
        deriveScope,
        {
          existingAliases: config.aliasMap,
        },
        config.extractor,
      );
      const activeKnowledge = await adapter.getActiveKnowledgeMemory(deriveScope);
      const outputs = derive(reflection, activeKnowledge, options);
      cache.derived = outputs;
      cache.derivedTimestamp = nowSeconds();
      return outputs;
    },

    async getCurationSummary(input, options) {
      await dropOld();
      // Auto-populate from cached manager state when caller provides no input
      return getCurationSummary({
        maintenance: input?.maintenance ?? cache.maintenance,
        maintenanceTimestamp: input?.maintenanceTimestamp ?? cache.maintenanceTimestamp,
        reflection: input?.reflection ?? cache.reflection,
        reflectionTimestamp: input?.reflectionTimestamp ?? cache.reflectionTimestamp,
        derived: input?.derived ?? cache.derived,
        derivedTimestamp: input?.derivedTimestamp ?? cache.derivedTimestamp,
        ontologyActions: input?.ontologyActions,
      }, options);
    },

    getCoreMemory: async (options) => getCoreMemory(reads, config.scope, options),

    async ingestDocument(content, options) {
      if (!config.extractor) {
        throw new ValidationError('An extractor is required for document ingestion');
      }
      const contentHash = createHash('sha256').update(content).digest('hex');
      const existing = await adapter.getSourceDocumentByHash(contentHash, config.scope);
      if (existing?.status === 'processed') return { document: existing, knowledge: [] };
      const text = withoutComments(content);
      const facts = await extractFacts(config.extractor, text, [], []);
      const { knowledge, news, document } = await learning(
        adapter,
        config.scope,
        function* (store) {
          // The tenant is held from here on, so nobody else can be reading the same document.
          const held = yield* call(store.getSourceDocumentByHash(contentHash, config.scope));
          if (held?.status === 'processed')
            return {
              knowledge: [],
              news: [],
              document: held,
            };
          const doc =
            held ??
            (yield* call(
              store.insertSourceDocument({
                ...config.scope,
                title: options.title,
                content_hash: contentHash,
                mime_type: options.mimeType ?? 'text/plain',
                url: options.url ?? null,
                metadata: options.metadata ?? {},
                token_estimate: estimateTokens(content),
              }),
            ));
          const isModel = options.principal?.voice === 'model';
          const kept = yield* keep(store, facts, {
            content,
            voice: isModel ? 'model' : 'document',
            ref: { kind: 'document', id: doc.id },
            // A copy that differs in its spaces is the same document.
            origin: createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex'),
            saidAt: doc.created_at,
            keyLevel: options.keyLevel,
          });
          const processed = {
            status: 'processed' as const,
            fact_count: kept.knowledge.length,
            processed_at: nowSeconds(),
          };
          const done = yield* call(store.updateSourceDocument(doc.id, processed));
          return { ...kept, document: done ?? { ...doc, ...processed } };
        },
      );
      await maybeEmbedKnowledge(news);
      return { document, knowledge };
    },

    async getSourceDocument(id) {
      const doc = await adapter.getSourceDocumentById(id);
      if (!doc) return null;
      if (!entityMatchesScope(doc, config.scope)) return null;
      return doc;
    },

    listSourceDocuments: async (options) => adapter.listSourceDocuments(config.scope, options),

    exportAsMarkdown: async (options) => exportAsMarkdown(reads, config.scope, options),

    async promoteResponse(turnId, options) {
      if (!config.extractor) {
        throw new ValidationError('An extractor is required for response promotion');
      }
      const turn = await adapter.getTurnById(turnId);
      if (!turn) {
        throw new ResourceNotFoundError(`Turn ${turnId} not found`);
      }
      if (!entityMatchesScope(turn, config.scope)) {
        throw new ScopeMismatchError(`Turn ${turnId} does not belong to the current scope`);
      }
      if (turn.role !== 'assistant') {
        throw new ValidationError('promoteResponse supports only assistant turns');
      }
      const shown = await reads.getTurnById(turnId);
      const text = withoutComments(withoutMarks(shown?.content ?? ''));
      const facts = await extractFacts(config.extractor, text, [], []);
      const levels: Record<string, number> = { low: 0, medium: 1, high: 2 };
      const wanted = facts.filter(
        ({ factType, confidence }) =>
          (!options?.factTypes || options.factTypes.includes(factType)) &&
          (!options?.minConfidence ||
            (levels[confidence] ?? 0) >= (levels[options.minConfidence] ?? 0)),
      );
      const { knowledge, news } = await learning(adapter, config.scope, (store) =>
        keep(store, wanted, {
          voice: 'model',
          content: turn.content,
          ref: { kind: 'turn', id: turnId },
          origin: turn.actor,
          saidAt: turn.created_at,
          keyLevel: options?.keyLevel,
        }),
      );
      await maybeEmbedKnowledge(news);
      return knowledge;
    },

    setAliases(aliasMap) {
      config.aliasMap = aliasMap;
    },

    getAliases: () => config.aliasMap,

    async saveAliases(aliasMap) {
      config.aliasMap = aliasMap;
      const value = serializeAliases(aliasMap);
      await adapter.setScopeConfig(config.scope, SCOPE_CONFIG_KEYS.aliases, value);
    },

    async loadAliases() {
      const stored = await adapter.getScopeConfig(config.scope, SCOPE_CONFIG_KEYS.aliases);
      const loaded = parseAliases(stored);
      if (loaded) config.aliasMap = loaded;
      return loaded;
    },

    async getAliasCandidates(options) {
      const knowledge = await adapter.getActiveKnowledgeMemory(config.scope);
      return discoverAliasCandidates(knowledge, {
        ...options,
        existingAliases: options?.existingAliases ?? config.aliasMap,
      });
    },

    setOntology(ontology) {
      config.ontology = ontology;
    },

    getOntology: () => config.ontology,

    async saveOntology(ontology) {
      config.ontology = ontology;
      const value = serializeOntology(ontology);
      await adapter.setScopeConfig(config.scope, SCOPE_CONFIG_KEYS.ontology, value);
    },

    async loadOntology() {
      const stored = await adapter.getScopeConfig(config.scope, SCOPE_CONFIG_KEYS.ontology);
      const loaded = parseOntology(stored);
      if (loaded) config.ontology = loaded;
      return loaded;
    },

    exportBundle(name, options) {
      return exportBundle(readable(sync('exportBundle()'), config), name, {
        ...options,
        scope: config.scope, // Always enforce manager's scope
      });
    },

    importBundle(bundle, options) {
      return importBundle(sync('importBundle()'), bundle, options);
    },

    refreshDocuments(documents) {
      return refreshDocuments(sync('refreshDocuments()'), config.scope, documents);
    },
  };

  /** Stores facts that a host wants kept from a text. No person or operator has stated them. */
  function* keep(
    store: Store,
    facts: ExtractedFact[],
    text: Pick<SourceInput, 'origin' | 'voice' | 'saidAt'> & {
      content: string;
      ref: Ref;
      keyLevel?: ScopeLevel;
    },
  ): Calls<{ knowledge: KnowledgeMemory[]; news: KnowledgeMemory[] }> {
    const { content, ref, origin, voice, saidAt, keyLevel } = text;
    const isMarked = content.includes(MEMORY_EXPORT_MARKER);
    const lines = yield* provenIn(store, config.scope, content, facts);
    const reader = { ...config.scope, keyLevel };
    const learned: Stated[] = [];
    for (const { fact, known } of lines) {
      const said = known?.row.fact ?? fact.fact;
      const shown = config.redactText?.({ kind: 'fact', text: said }) ?? said;
      const read = normalizeExtractedFact({ ...fact, fact: shown, sourceText: null });
      const words = fact.sourceText ?? fact.fact;
      const start = content.indexOf(words);
      const stated = {
        read,
        claim: rowFor(config.scope, read, {
          source: 'manual',
          verification_notes: KEPT,
          valid_from: known?.row.valid_from,
          valid_until: known?.row.valid_until,
        }),
        statement: {
          ref: start < 0 ? ref : { ...ref, start, end: start + words.length },
          origin,
          voice,
          occasion: null,
          stance: read.stance,
          saidAt,
        },
      };
      learned.push(
        ...(yield* isMarked || known
          ? learnExported(store, reader, stated, known)
          : learnLines(store, config.scope, [stated])),
      );
    }
    const rowsOf = (...outcomes: Stated['outcome'][]) =>
      learned.flatMap(({ row, outcome, left = [] }) => (outcomes.includes(outcome) ? row : left));
    return { knowledge: rowsOf('learned', 'supported'), news: rowsOf('learned') };
  }

  return {
    namespace,
    recordMaintenance(report, timestamp) {
      cache.maintenance = report;
      cache.maintenanceTimestamp = timestamp;
    },
  };
}
