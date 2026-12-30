import {
  createMemoryWithAsyncAdapter,
  type CreateMemoryOptions,
} from '../composition/quick.js';
import type { MemoryManager } from '../core/manager.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { EmbeddingAdapter } from '../contracts/embedding.js';
import type { AliasMap } from '../contracts/aliases.js';
import type { OntologyConfig } from '../contracts/ontology.js';
import type { LintOptions, LintReport } from '../contracts/lint.js';
import {
  oddlySpacedNames,
  type MemoryScope,
  type ScopeLevel,
} from '../contracts/identity.js';
import { ValidationError } from '../contracts/errors.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { lintKnowledge as runKnowledgeLint } from '../core/knowledge-lint.js';
import {
  parseAliases,
  parseOntology,
  SCOPE_CONFIG_KEYS,
  serializeAliases,
  serializeOntology,
} from '../core/scope-config.js';
import {
  materializeScope,
  scopeKeyFor,
  tenantOf,
  withScopeManagers,
} from './scope-propagation.js';
import { TenantCache } from './tenant-cache.js';

interface AdapterResources {
  asyncAdapter: AsyncStorageAdapter;
  embeddingAdapter?: EmbeddingAdapter;
  close: () => Promise<void>;
}

export interface ServerContextConfig {
  dbPath?: string;
  databaseUrl?: string;
  asyncAdapter?: AsyncStorageAdapter;
  embeddingAdapter?: EmbeddingAdapter;
  closeAdapterResources?: () => Promise<void>;
  /** Managers kept per tenant; in all, four times as many. Defaults to 256. */
  managerCacheLimit?: number;
  /** Session-bound managers kept per tenant; in all, four times as many. Defaults to 256. */
  sessionManagerCacheLimit?: number;
  /** Called with the level of every cross-scope read before it runs; throws to refuse it. */
  checkLevel?: (level: ScopeLevel) => void;
  buildManagerOptions: (
    scopeInput: string | MemoryScope,
    sessionId?: string,
  ) => Omit<CreateMemoryOptions, 'adapter' | 'path'>;
}

/** The settings that the HTTP and the MCP server share. */
export interface HostedMemoryConfig {
  /** Database path. Defaults to ':memory:'. */
  dbPath?: string;
  /** Default scope for all operations. A request can name another. */
  scope?: string | MemoryScope;
  /** Summarizer: 'extractive' | 'claude' | 'openai'. Defaults to 'extractive'. */
  summarizer?: CreateMemoryOptions['summarizer'];
  /** Extractor: 'regex' | 'claude' | 'openai' | false. Defaults to 'regex'. */
  extractor?: CreateMemoryOptions['extractor'];
  /** Preset: 'ai_ide' | 'chat_agent' | 'autonomous_agent'. */
  preset?: CreateMemoryOptions['preset'];
  /** Optional Postgres connection string for hosted deployments. */
  databaseUrl?: string;
  /** Optional injected async adapter for tests or embedded hosting. */
  asyncAdapter?: AsyncStorageAdapter;
  /** Optional embedding adapter paired with an injected async adapter. */
  embeddingAdapter?: EmbeddingAdapter;
  /** Optional cleanup hook paired with an injected async adapter. */
  closeAdapterResources?: () => Promise<void>;
  /** Quality mode applied to hosted managers. */
  qualityMode?: CreateMemoryOptions['qualityMode'];
  /** Legacy quality tier mapping. */
  qualityTier?: CreateMemoryOptions['qualityTier'];
  /** Cross-scope retrieval level for hosted managers. */
  crossScopeLevel?: ScopeLevel;
  /** Default context contract applied to server-backed managers. */
  contextContract?: CreateMemoryOptions['contextContract'];
  /** Named context contracts available to server-backed managers. */
  contextContracts?: CreateMemoryOptions['contextContracts'];
  /** Invariants injected into assembled contexts. */
  invariants?: CreateMemoryOptions['invariants'];
  /** Policy used to approve, review, or deny context expansion requests. */
  escalationPolicy?: CreateMemoryOptions['escalationPolicy'];
  /** Auto-detect workspace from git remote or cwd when no scope provided. */
  autoDetectWorkspace?: boolean;
  /** Structured generation client for episodic recall, playbooks, and reflect. */
  structuredClient?: CreateMemoryOptions['structuredClient'];
  /** Default event cap for state diffs. Defaults to 5000. */
  defaultDiffMaxEvents?: number;
  /** Hard maximum event cap for state diffs. Defaults to 20000. */
  maxDiffMaxEvents?: number;
}

export interface ServerContext {
  getManager(scopeInput: string | MemoryScope): Promise<MemoryManager>;
  getSessionManager(
    scopeInput: string | MemoryScope,
    sessionId: string,
  ): Promise<MemoryManager>;
  withScopeManagers(
    scopeInput: string | MemoryScope,
    callback: (manager: MemoryManager) => Promise<void>,
  ): Promise<void>;
  refreshScopeConfig(scopeInput: string | MemoryScope): Promise<{
    aliases?: AliasMap;
    ontology?: OntologyConfig;
  }>;
  saveAliases(
    scopeInput: string | MemoryScope,
    aliasMap: AliasMap,
  ): Promise<void>;
  saveOntology(
    scopeInput: string | MemoryScope,
    ontology: OntologyConfig,
  ): Promise<void>;
  /**
   * Lint the knowledge base for a scope. Encapsulated here (rather than reached
   * for in the HTTP layer) so the adapter is never accessed bare: callers pass a
   * scope that has already been through the server's auth + scope-resolution
   * pipeline, and lint runs against the same shared adapter every manager uses.
   * Ontology-violation checks use the scope's persisted ontology.
   */
  lintKnowledge(
    scopeInput: string | MemoryScope,
    options?: LintOptions,
  ): Promise<LintReport>;
  /** How many managers are kept, for one tenant or for all. */
  getCacheSizes(tenantId?: string): {
    managers: number;
    sessionManagers: number;
  };
  close(): Promise<void>;
}

const DEFAULT_MANAGER_CACHE_LIMIT = 256;
const DEFAULT_SESSION_MANAGER_CACHE_LIMIT = 256;

function closeQuietly(manager: MemoryManager): void {
  void manager.close().catch(() => undefined);
}

/** The context of a server with these settings. */
export function createHostedContext(
  config: HostedMemoryConfig,
  more: Pick<CreateMemoryOptions, 'redactText' | 'onEvent'> &
    Pick<ServerContextConfig, 'checkLevel'> = {},
): ServerContext {
  const { checkLevel, ...memoryOptions } = more;
  return createServerContext({
    dbPath: config.dbPath,
    databaseUrl: config.databaseUrl ?? process.env.MEMORY_DATABASE_URL,
    asyncAdapter: config.asyncAdapter,
    embeddingAdapter: config.embeddingAdapter,
    closeAdapterResources: config.closeAdapterResources,
    checkLevel,
    buildManagerOptions: (scope, sessionId) => ({
      scope,
      ...(sessionId ? { sessionId } : {}),
      summarizer: config.summarizer ?? 'extractive',
      extractor: config.extractor ?? 'regex',
      preset: config.preset,
      qualityMode: config.qualityMode,
      qualityTier: config.qualityTier,
      crossScopeLevel: config.crossScopeLevel,
      contextContract: config.contextContract,
      contextContracts: config.contextContracts,
      invariants: config.invariants,
      escalationPolicy: config.escalationPolicy,
      autoDetectWorkspace: config.autoDetectWorkspace,
      structuredClient: config.structuredClient,
      ...memoryOptions,
    }),
  });
}

/** The members of a store that take a level after the scope. */
type TakesLevel<T> = {
  [Name in keyof T]-?: NonNullable<T[Name]> extends (
    scope: MemoryScope,
    level: infer Level,
    ...rest: never[]
  ) => unknown
    ? [Level] extends [ScopeLevel]
      ? Name
      : never
    : never;
}[keyof T];

/** Complete by its type: a new member that takes a level does not compile until it is here. */
const LEVEL_READS: Record<
  TakesLevel<AsyncStorageAdapter> | TakesLevel<EmbeddingAdapter>,
  true
> = {
  findSimilarCrossScope: true,
  getActiveKnowledgeCrossScope: true,
  getActivePlaybooksCrossScope: true,
  getActiveWorkItemsCrossScope: true,
  getKnowledgeSince: true,
  getWorkItemsByTimeRangeCrossScope: true,
  listHandoffsCrossScope: true,
  listMemoryEventsCrossScope: true,
  listWorkClaimsCrossScope: true,
  runRankProgram: true,
  searchKnowledgeCrossScope: true,
  searchPlaybooksCrossScope: true,
};

/**
 * The adapter with `checkLevel` before each cross-scope read. The level is checked where it
 * is used, so it does not matter whether the request, a view, a contract or the server's
 * default chose it.
 */
function guardLevels<T extends object>(
  adapter: T,
  checkLevel: (level: ScopeLevel) => void,
): T {
  return new Proxy(adapter, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      if (!Object.hasOwn(LEVEL_READS, name)) return member.bind(target);
      return async (
        scope: MemoryScope,
        level: ScopeLevel,
        ...rest: unknown[]
      ) => {
        checkLevel(level);
        return member.call(target, scope, level, ...rest);
      };
    },
  });
}

export function createServerContext(
  config: ServerContextConfig,
): ServerContext {
  const managerCache = (perTenant: number) =>
    new TenantCache<MemoryManager>(
      { perTenant, total: 4 * perTenant },
      closeQuietly,
    );
  const managers = managerCache(
    config.managerCacheLimit ?? DEFAULT_MANAGER_CACHE_LIMIT,
  );
  const sessionManagers = managerCache(
    config.sessionManagerCacheLimit ?? DEFAULT_SESSION_MANAGER_CACHE_LIMIT,
  );
  const reportedNames = new TenantCache<true>({ perTenant: 100, total: 1_000 });
  let adapterPromise: Promise<AdapterResources> | null = null;

  async function getAdapterResources(): Promise<AdapterResources> {
    if (!adapterPromise) {
      adapterPromise = (async () => {
        if (config.asyncAdapter) {
          return {
            asyncAdapter: config.asyncAdapter,
            embeddingAdapter: config.embeddingAdapter,
            close: async () => {
              await config.closeAdapterResources?.();
            },
          };
        }
        if (!config.databaseUrl) {
          const { createSQLiteAdapterWithEmbeddings } =
            await import('../adapters/sqlite/index.js');
          const sqlite = createSQLiteAdapterWithEmbeddings(
            config.dbPath ?? ':memory:',
          );
          return {
            asyncAdapter: wrapSyncAdapter(sqlite),
            embeddingAdapter: sqlite.embeddings,
            close: async () => {
              sqlite.close();
            },
          };
        }

        const moduleName = 'pg';
        const pgModule = await import(moduleName).catch(() => {
          throw new Error(
            'memory-layer: hosted Postgres mode requires the "pg" package. Install it with: npm install pg',
          );
        });
        const { createPostgresAdapter, createPostgresEmbeddingAdapter } =
          await import('../adapters/postgres/index.js');
        const Pool = pgModule.Pool ?? pgModule.default?.Pool;
        const pool = new Pool({ connectionString: config.databaseUrl });
        return {
          asyncAdapter: createPostgresAdapter(pool, { ownsPool: false }),
          embeddingAdapter: createPostgresEmbeddingAdapter(pool),
          close: async () => {
            await pool.end();
          },
        };
      })();
    }
    return adapterPromise;
  }

  async function readScopeConfig(scopeInput: string | MemoryScope): Promise<{
    aliases?: AliasMap;
    ontology?: OntologyConfig;
  }> {
    const { asyncAdapter } = await getAdapterResources();
    const scope = materializeScope(scopeInput);
    const [aliasesValue, ontologyValue] = await Promise.all([
      asyncAdapter.getScopeConfig(scope, SCOPE_CONFIG_KEYS.aliases),
      asyncAdapter.getScopeConfig(scope, SCOPE_CONFIG_KEYS.ontology),
    ]);
    return {
      aliases: parseAliases(aliasesValue),
      ontology: parseOntology(ontologyValue),
    };
  }

  async function hydrateManager(
    scopeInput: string | MemoryScope,
    manager: MemoryManager,
  ): Promise<void> {
    const persisted = await readScopeConfig(scopeInput);
    if (persisted.aliases) {
      manager.setAliases(persisted.aliases);
    }
    if (persisted.ontology) {
      manager.setOntology(persisted.ontology);
    }
  }

  async function createManager(
    scopeInput: string | MemoryScope,
    sessionId?: string,
  ): Promise<MemoryManager> {
    const { asyncAdapter, embeddingAdapter } = await getAdapterResources();
    const { checkLevel } = config;
    const manager = createMemoryWithAsyncAdapter({
      ...config.buildManagerOptions(scopeInput, sessionId),
      asyncAdapter: checkLevel
        ? guardLevels(asyncAdapter, checkLevel)
        : asyncAdapter,
      embeddingAdapter:
        checkLevel && embeddingAdapter
          ? guardLevels(embeddingAdapter, checkLevel)
          : embeddingAdapter,
      closeAdapter: false,
    });
    await hydrateManager(scopeInput, manager);
    return manager;
  }

  /**
   * Names are stored without outer whitespace, so `"A\u00a0"` means the tenant `"A"`. That is
   * refused for a tenant without data. One that holds data keeps all its names in 6.0, new
   * scopes included: no store can say which of its names were in use before.
   */
  async function checkNames(scopeInput: string | MemoryScope): Promise<void> {
    const scope = materializeScope(scopeInput);
    const odd = oddlySpacedNames(scope).join(', ');
    if (!odd) return;
    const { asyncAdapter } = await getAdapterResources();
    const last = await asyncAdapter.getTemporalWatermark('temporal', scope);
    if (!last || last.last_event_id === '0') {
      throw new ValidationError(
        `Unusual whitespace around a scope name: ${odd}`,
      );
    }
    const tenantId = tenantOf(scope);
    if (reportedNames.get(tenantId, odd)) return;
    reportedNames.set(tenantId, odd, true);
    console.warn(
      `[memory-layer] Unusual whitespace around a scope name: ${odd}. ` +
        'It is ignored for now and will be refused from 6.0.',
    );
  }

  async function getManager(
    scopeInput: string | MemoryScope,
  ): Promise<MemoryManager> {
    await checkNames(scopeInput);
    const tenantId = tenantOf(scopeInput);
    const key = scopeKeyFor(scopeInput);
    const existing = managers.get(tenantId, key);
    if (existing) return existing;
    const manager = await createManager(scopeInput);
    managers.set(tenantId, key, manager);
    return manager;
  }

  async function getSessionManager(
    scopeInput: string | MemoryScope,
    sessionId: string,
  ): Promise<MemoryManager> {
    await checkNames(scopeInput);
    const tenantId = tenantOf(scopeInput);
    const key = `${scopeKeyFor(scopeInput)}|session:${sessionId}`;
    const existing = sessionManagers.get(tenantId, key);
    if (existing) return existing;
    const manager = await createManager(scopeInput, sessionId);
    sessionManagers.set(tenantId, key, manager);
    return manager;
  }

  async function refreshScopeConfig(scopeInput: string | MemoryScope): Promise<{
    aliases?: AliasMap;
    ontology?: OntologyConfig;
  }> {
    const persisted = await readScopeConfig(scopeInput);
    await withScopeManagers(
      scopeInput,
      sessionManagers,
      getManager,
      async (manager) => {
        if (persisted.aliases) {
          manager.setAliases(persisted.aliases);
        }
        if (persisted.ontology) {
          manager.setOntology(persisted.ontology);
        }
      },
    );
    return persisted;
  }

  async function saveAliases(
    scopeInput: string | MemoryScope,
    aliasMap: AliasMap,
  ): Promise<void> {
    const { asyncAdapter } = await getAdapterResources();
    await asyncAdapter.setScopeConfig(
      materializeScope(scopeInput),
      SCOPE_CONFIG_KEYS.aliases,
      serializeAliases(aliasMap),
    );
    await withScopeManagers(
      scopeInput,
      sessionManagers,
      getManager,
      async (manager) => {
        manager.setAliases(aliasMap);
      },
    );
  }

  async function saveOntology(
    scopeInput: string | MemoryScope,
    ontology: OntologyConfig,
  ): Promise<void> {
    const { asyncAdapter } = await getAdapterResources();
    await asyncAdapter.setScopeConfig(
      materializeScope(scopeInput),
      SCOPE_CONFIG_KEYS.ontology,
      serializeOntology(ontology),
    );
    await withScopeManagers(
      scopeInput,
      sessionManagers,
      getManager,
      async (manager) => {
        manager.setOntology(ontology);
      },
    );
  }

  async function lintKnowledgeForScope(
    scopeInput: string | MemoryScope,
    options?: LintOptions,
  ): Promise<LintReport> {
    const { asyncAdapter } = await getAdapterResources();
    // getManager hydrates persisted aliases/ontology for the scope, so the
    // ontology-violation lint category sees the same config the manager uses.
    const manager = await getManager(scopeInput);
    const ontology = manager.getOntology();
    return runKnowledgeLint(
      asyncAdapter,
      materializeScope(scopeInput),
      options,
      ontology,
    );
  }

  return {
    getManager,
    getSessionManager,
    withScopeManagers(scopeInput, callback) {
      return withScopeManagers(
        scopeInput,
        sessionManagers,
        getManager,
        callback,
      );
    },
    refreshScopeConfig,
    saveAliases,
    saveOntology,
    lintKnowledge: lintKnowledgeForScope,
    getCacheSizes(tenantId) {
      return {
        managers: managers.size(tenantId),
        sessionManagers: sessionManagers.size(tenantId),
      };
    },
    async close() {
      for (const manager of [
        ...managers.values(),
        ...sessionManagers.values(),
      ]) {
        await manager.close().catch(() => undefined);
      }
      managers.clear();
      sessionManagers.clear();
      if (adapterPromise) {
        const adapterResources = await adapterPromise;
        await adapterResources.close();
      }
    },
  };
}
