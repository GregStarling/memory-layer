import { AsyncLocalStorage } from 'async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { isBaseVisible } from '../adapters/shared/visibility.js';
import type { CreateMemoryOptions } from '../composition/quick.js';
import { OPERATOR, UNLABELLED_HTTP, type Principal } from '../contracts/belief.js';
import type { MemoryVisibilityClass } from '../contracts/coordination.js';
import { isMemoryDomainError } from '../contracts/errors.js';
import {
  matchesScopeLevel,
  normalizeScope,
  oddlySpacedNames,
  type MemoryScope,
  type ScopeLevel,
} from '../contracts/identity.js';
import type { MemoryEvent, MemoryEventType } from '../contracts/observability.js';
import type { MemoryManager } from '../core/manager.js';
import { isNotFound } from './not-found.js';
import { OPERATIONS } from './operations/registry.js';
import {
  assertRunnable,
  createOperationMatcher,
  fieldsOf,
  readParams,
  takesBody,
  type Call,
  type EventStream,
  type OperationMatch,
  type Snapshots,
} from './operations/types.js';
import {
  CALLER_VOICES,
  invalid,
  isRecord,
  optionalString,
  parseScope,
  refuseSpeaker,
  requireString,
  RequestError,
  SCOPE_LEVELS,
  type CallerVoice,
} from './parsing.js';
import { materializeScope, scopeKeyFor, tenantOf } from './scope-propagation.js';
import { resolveDiffEventCaps } from './serialization.js';
import { createHostedContext, type HostedMemoryConfig, type ServerContext } from './server-context.js';
import { TenantCache } from './tenant-cache.js';

export interface HttpServerConfig extends HostedMemoryConfig {
  /** Port to listen on. Defaults to 3100. */
  port?: number;
  /** API key for bearer token auth. If set, all requests require Authorization header. */
  apiKey?: string;
  /**
   * Tenant-bound API key registry. Each entry maps a bearer key to the tenant
   * it may act on (or `'*'` for all tenants), the widest cross-scope level it
   * may request, and whether it may reach admin endpoints. When set, callers
   * whose resolved scope names a different tenant — or who request a wider
   * cross-scope level than the key allows — are rejected with 403.
   *
   * Prefer this over the single `apiKey` for any multi-tenant deployment.
   * Corresponding env var: `MEMORY_API_KEYS` (see parseApiKeyRegistryEnv).
   */
  apiKeys?: ApiKeyRegistryEntry[];
  /** Separate admin API key for compaction and maintenance endpoints. */
  adminApiKey?: string;
  /** Enable CORS headers. Defaults to true. */
  cors?: boolean;
  /**
   * Cross-origin policy for `Access-Control-Allow-Origin` (1.2). When unset (the
   * default), NO CORS origin header is emitted at all — the browser blocks
   * cross-origin reads (same-origin only). Set to a specific origin (or a
   * comma-separated allowlist) to echo `Access-Control-Allow-Origin` only for a
   * matching `Origin`. The literal `'*'` enables the wildcard (insecure with
   * tenant data — a startup warning is logged). Corresponding env var:
   * `MEMORY_CORS_ORIGIN`.
   */
  corsOrigin?: string;
  /** Host to bind to. Defaults to 127.0.0.1. */
  host?: string;
  /** Maximum accepted request body size in bytes. Defaults to 1 MiB. */
  bodyLimitBytes?: number;
  /** Optional redaction hook for stored turns/facts/work items. */
  redactText?: CreateMemoryOptions['redactText'];
  /**
   * Sustained request rate per credential (per API key, or per remote address
   * when keyless). Undefined disables rate limiting entirely (the default, for
   * backward compatibility). Hosted deployments should set this. `/healthz` and
   * `/readyz` are always exempt.
   */
  requestsPerMinute?: number;
  /**
   * Token-bucket burst capacity. Defaults to `requestsPerMinute` when rate
   * limiting is enabled. Ignored when `requestsPerMinute` is undefined.
   */
  burst?: number;
}

/**
 * One entry in the tenant-bound API key registry.
 *
 * `tenantId: '*'` grants access to every tenant (the wildcard/back-compat mode).
 * A concrete `tenantId` binds the key: requests resolving to any other tenant
 * are rejected with 403.
 */
export interface ApiKeyRegistryEntry {
  /** The bearer secret (compared timing-safely). */
  key: string;
  /** Tenant this key may act on, or `'*'` for all tenants. */
  tenantId: string | '*';
  /**
   * Widest cross-scope level this key may request. Requests asking for a wider
   * level are rejected with 403. Defaults to `'tenant'` (no ceiling).
   */
  maxCrossScopeLevel?: ScopeLevel;
  /** Whether this key may reach admin-gated endpoints. Defaults to false. */
  admin?: boolean;
  /**
   * Who speaks through this key. Defaults to `'person'`, or the operator for an admin key.
   * Use `'model'` for an autonomous agent: what it teaches then stays provisional.
   * @experimental
   */
  voice?: CallerVoice;
  /** The speaker's name in rulings and evidence. @experimental */
  principalId?: string;
}

const SESSION_SNAPSHOT_LIMIT = 1000;
const PER_SCOPE_SESSION_SNAPSHOT_LIMIT = 10;

function safeSecretEquals(provided: string | string[] | undefined, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  const providedBuffer = createHash('sha256').update(provided).digest();
  const expectedBuffer = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

/**
 * The authenticated caller for a single request.
 *
 * `tenantId: '*'` is the wildcard principal (legacy single-key mode, or a
 * registry entry bound to all tenants). A concrete `tenantId` binds the
 * principal to exactly one tenant.
 */
interface RequestPrincipal {
  tenantId: string | '*';
  maxCrossScopeLevel: ScopeLevel;
  admin: boolean;
  speaker: Principal;
}

/**
 * Parses the `MEMORY_API_KEYS` env var into registry entries.
 *
 * Encoding: comma-separated entries, each
 * `key:tenant[:maxCrossScopeLevel][:admin][:voice][:id=name]`.
 *   - `key`     the bearer secret (may not contain `:` or `,`)
 *   - `tenant`  a tenant id, or `*` for all tenants
 *   - `maxCrossScopeLevel` (optional) one of scope|workspace|system|tenant
 *   - `admin`   (optional) the literal `admin` to grant admin access
 *   - `voice`   (optional) one of person|tool|document|model, see ApiKeyRegistryEntry
 *   - `id=name` (optional) the speaker's name
 *
 * Examples:
 *   "k1:tenantA:workspace"        → k1 bound to tenantA, may widen up to workspace
 *   "k2:*,k3:tenantB:tenant:admin" → k2 wildcard; k3 bound to tenantB, admin
 *   "k4:tenantA:model:id=planner"  → k4 is an autonomous agent called planner
 */
export function parseApiKeyRegistryEnv(raw: string | undefined): ApiKeyRegistryEntry[] {
  if (!raw || !raw.trim()) return [];
  const entries: ApiKeyRegistryEntry[] = [];
  for (const chunk of raw.split(',')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(':');
    const key = parts[0]?.trim();
    const tenantId = parts[1]?.trim();
    if (!key || !tenantId) {
      throw new Error(
        `Invalid MEMORY_API_KEYS entry "${trimmed}": expected "key:tenant[:level][:admin][:voice][:id=name]"`,
      );
    }
    let maxCrossScopeLevel: ScopeLevel | undefined;
    let admin = false;
    const speaker: Pick<ApiKeyRegistryEntry, 'voice' | 'principalId'> = {};
    for (const extra of parts.slice(2)) {
      const token = extra.trim();
      if (!token) continue;
      if (token === 'admin') {
        admin = true;
      } else if (SCOPE_LEVELS.includes(token as ScopeLevel)) {
        maxCrossScopeLevel = token as ScopeLevel;
      } else if (CALLER_VOICES.includes(token as CallerVoice)) {
        speaker.voice = token as CallerVoice;
      } else if (/^id=./.test(token)) {
        speaker.principalId = token.slice(3);
      } else {
        throw new Error(
          `Invalid MEMORY_API_KEYS token "${token}" in entry "${trimmed}": expected a scope level, "admin", a voice or "id=name"`,
        );
      }
    }
    entries.push({ key, tenantId, maxCrossScopeLevel, admin, ...speaker });
  }
  return entries;
}

function writeJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(
  req: IncomingMessage,
  limitBytes = 1_048_576,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (!tooLarge) {
        chunks.push(chunk);
      }
      totalBytes += chunk.length;
      if (totalBytes > limitBytes) {
        tooLarge = true;
      }
    });
    req.on('end', () => {
      try {
        if (tooLarge) {
          reject(new RequestError(413, 'Request body too large'));
          return;
        }
        const text = Buffer.concat(chunks).toString('utf-8');
        const parsed = text ? JSON.parse(text) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new RequestError(400, 'JSON body must be an object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new RequestError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function parseQuery(url: string): Record<string, string> {
  const idx = url.indexOf('?');
  if (idx === -1) return {};
  const params: Record<string, string> = {};
  const search = url.slice(idx + 1);
  for (const pair of search.split('&')) {
    try {
      const [key, value] = pair.split('=');
      if (key) params[decodeURIComponent(key)] = decodeURIComponent(value ?? '');
    } catch {
      throw new RequestError(400, 'Invalid query string');
    }
  }
  return params;
}

function normalizePath(path: string): string {
  if (path.length > 1 && path.endsWith('/')) {
    return path.slice(0, -1);
  }
  return path;
}

function resolvePartialScope(
  source: Record<string, unknown>,
  labels: [string, string, string],
): MemoryScope | undefined {
  const requiredValues = [source.tenant_id, source.system_id, source.scope_id];
  const provided = requiredValues.filter((value) => value != null && value !== '').length;
  if (provided === 0) {
    return undefined;
  }
  if (provided !== 3) {
    invalid(`Incomplete scope override: ${labels.join(', ')}`);
  }
  const scope: MemoryScope = {
    tenant_id: requireString(source.tenant_id, labels[0]),
    system_id: requireString(source.system_id, labels[1]),
    workspace_id: optionalString(source.workspace_id, 'workspace_id'),
    collaboration_id: optionalString(source.collaboration_id, 'collaboration_id'),
    scope_id: requireString(source.scope_id, labels[2]),
  };
  normalizeScope(scope);
  return scope;
}

/**
 * Rejects a request whose resolved scope names a tenant the authenticated key
 * is not bound to. Wildcard principals ('*') pass unconditionally.
 */
function enforcePrincipalTenant(
  principal: RequestPrincipal | undefined,
  resolved: string | MemoryScope,
): void {
  if (!principal || principal.tenantId === '*') return;
  const tenantId = tenantOf(resolved);
  if (tenantId !== principal.tenantId) {
    throw new RequestError(
      403,
      `API key is bound to tenant '${principal.tenantId}' and may not act on tenant '${tenantId}'`,
    );
  }
}

/** How far the current request may read, unset without keys, and how far it has read. */
const requestReach = new AsyncLocalStorage<{ ceiling?: ScopeLevel; widest: ScopeLevel }>();

function checkLevel(level: ScopeLevel): void {
  const reach = requestReach.getStore();
  if (!reach) return;
  const { ceiling } = reach;
  const rank = SCOPE_LEVELS.indexOf(level);
  if (ceiling && rank > SCOPE_LEVELS.indexOf(ceiling)) {
    throw new RequestError(
      403,
      `API key may not request cross-scope level '${level}' (ceiling: '${ceiling}')`,
    );
  }
  if (rank > SCOPE_LEVELS.indexOf(reach.widest)) reach.widest = level;
}

/**
 * Rejects a request asking for a wider cross-scope level than the authenticated
 * key permits. Inspects the `scope_level` query param and any body-supplied
 * `crossScopeLevel` (top-level or inside a `contract`). A level that comes from a
 * default, a view or a stored contract is checked when storage is read.
 */
function enforcePrincipalCeiling(query: Record<string, string>, body: Record<string, unknown>): void {
  const inContract = isRecord(body.contract) ? body.contract.crossScopeLevel : undefined;
  for (const requested of [query.scope_level, body.crossScopeLevel, inContract]) {
    if (SCOPE_LEVELS.includes(requested as ScopeLevel)) checkLevel(requested as ScopeLevel);
  }
}

/** The scope a request names: in its body, else its headers, else its query. */
function namedScope(
  { headers }: IncomingMessage,
  query: Record<string, string>,
  body: Record<string, unknown>,
): MemoryScope | undefined {
  if (body.scope) return parseScope(body.scope);
  return (
    resolvePartialScope(
      {
        tenant_id: headers['x-memory-tenant'],
        system_id: headers['x-memory-system'],
        workspace_id: headers['x-memory-workspace'],
        collaboration_id: headers['x-memory-collaboration'],
        scope_id: headers['x-memory-scope'],
      },
      ['x-memory-tenant', 'x-memory-system', 'x-memory-scope'],
    ) ?? resolvePartialScope(query, ['tenant_id', 'system_id', 'scope_id'])
  );
}

/** Whether a listener may see an event. One that names no visibility is private to its scope. */
function reachesListener(event: MemoryEvent, scope: MemoryScope, level: ScopeLevel): boolean {
  const visibility = (event.meta.visibilityClass ?? 'private') as MemoryVisibilityClass;
  return (
    matchesScopeLevel(event.scope, scope, level) && isBaseVisible(visibility, event.scope, scope)
  );
}

/** Contexts kept as they were captured, each for the callers that could have read it. */
function createFrozenSnapshots(server: ServerContext): Snapshots {
  const frozen = new TenantCache<{
    scopeKey: string;
    /** The widest level it was read at: a key with a lower ceiling may not see it. */
    level: ScopeLevel;
    snapshot: object;
    options: Parameters<Snapshots['capture']>[2];
    lastRulingId: number;
  }>({ perTenant: SESSION_SNAPSHOT_LIMIT, total: SESSION_SNAPSHOT_LIMIT });

  const capture: Snapshots['capture'] = async (scope, sessionId, options) => {
    const { relevanceQuery, contract } = options;
    const memory = await server.getSessionManager(scope, sessionId);
    const lastRulingId = await memory.temporal.getLastRulingId();
    const { bootstrap, context, frozenAt, watermarkEventId } =
      await memory.temporal.captureSnapshot(relevanceQuery, { contract });
    const snapshotId = `snap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const snapshot = { snapshotId, bootstrap, context, frozenAt, watermarkEventId, sessionId };
    const tenantId = tenantOf(scope);
    const scopeKey = scopeKeyFor(scope);
    frozen.set(tenantId, `${scopeKey}:${sessionId}`, {
      scopeKey,
      level: requestReach.getStore()?.widest ?? 'scope',
      snapshot: structuredClone(snapshot),
      options,
      lastRulingId,
    });
    const ofScope = frozen.entries(tenantId).filter(([, entry]) => entry.scopeKey === scopeKey);
    if (ofScope.length > PER_SCOPE_SESSION_SNAPSHOT_LIMIT) frozen.delete(tenantId, ofScope[0][0]);
    return snapshot;
  };
  return {
    capture,
    refresh: capture,
    async get(scope, sessionId) {
      const entry = frozen.get(tenantOf(scope), `${scopeKeyFor(scope)}:${sessionId}`);
      if (!entry) return null;
      checkLevel(entry.level);
      const memory = await server.getSessionManager(scope, sessionId);
      const isOld = (await memory.temporal.getLastRulingId()) > entry.lastRulingId;
      return isOld ? capture(scope, sessionId, entry.options) : entry.snapshot;
    },
  };
}

/**
 * The status and body that tell a client of an error. The text of an unexpected one may hold
 * internals, so it goes to the log, under the id that the client gets.
 */
function describeError(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof RequestError) {
    return { status: error.status, body: { error: error.message, code: error.code } };
  }
  if (isNotFound(error)) {
    return { status: 404, body: { error: 'Not found', code: 'resource_not_found' } };
  }
  if (isMemoryDomainError(error)) {
    return { status: error.status, body: { error: error.message, code: error.code } };
  }
  const requestId = randomBytes(6).toString('hex');
  console.error(`[memory-layer] internal error (request ${requestId}):`, error);
  return { status: 500, body: { error: 'internal error', requestId } };
}

/**
 * Extracts the raw bearer secret from an Authorization header value, or
 * undefined when absent/malformed. The value itself is compared timing-safely
 * by callers; this only strips the "Bearer " prefix.
 */
function extractBearer(auth: string | string[] | undefined): string | undefined {
  if (typeof auth !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  return match ? match[1] : undefined;
}

/**
 * Resolves the authenticated principal for a request against the key registry.
 *
 * Returns:
 *  - a RequestPrincipal when a registered key matches,
 *  - `null` when auth is configured but the request presents no valid key,
 *  - `undefined` when no auth is configured (keyless mode).
 *
 * Every registered key is compared timing-safely (SHA-256 + timingSafeEqual);
 * we iterate all entries rather than hashing-then-looking-up so a raw-key map
 * lookup can never short-circuit the comparison.
 */
function authenticatePrincipal(
  req: IncomingMessage,
  registry: ApiKeyRegistryEntry[],
  legacyApiKey: string | undefined,
): RequestPrincipal | null | undefined {
  if (registry.length > 0) {
    const presented = extractBearer(req.headers.authorization);
    let matched: ApiKeyRegistryEntry | undefined;
    // Iterate every entry timing-safely; do not early-exit on first match so
    // the comparison cost does not leak which/whether a key matched.
    for (const entry of registry) {
      if (safeSecretEquals(presented, entry.key)) {
        matched = entry;
      }
    }
    if (!matched) return null;
    const unnamed = matched.admin && !matched.voice ? OPERATOR : UNLABELLED_HTTP;
    return {
      tenantId: matched.tenantId.trim(),
      maxCrossScopeLevel: matched.maxCrossScopeLevel ?? 'tenant',
      admin: matched.admin ?? false,
      speaker: {
        id: matched.principalId ?? unnamed.id,
        voice: matched.voice ?? unnamed.voice,
      },
    };
  }
  if (legacyApiKey) {
    const auth = req.headers.authorization;
    if (!safeSecretEquals(auth, `Bearer ${legacyApiKey}`)) return null;
    // Legacy single-key mode: wildcard tenant, no ceiling, no implicit admin.
    return {
      tenantId: '*',
      maxCrossScopeLevel: 'tenant',
      admin: false,
      speaker: UNLABELLED_HTTP,
    };
  }
  return undefined;
}

function isLoopbackHost(host: string): boolean {
  return (
    host === '127.0.0.1' ||
    host === '::1' ||
    host === 'localhost' ||
    host.startsWith('127.')
  );
}

/**
 * Resolved cross-origin policy (1.2).
 *   - `mode: 'none'`     no `Access-Control-Allow-Origin` header ever (default;
 *                        browsers block cross-origin reads / same-origin only).
 *   - `mode: 'wildcard'` echo `*` (explicit `MEMORY_CORS_ORIGIN=*` only).
 *   - `mode: 'allowlist'` echo the request's `Origin` only when it matches one
 *                        of the configured origins.
 */
type CorsPolicy =
  | { mode: 'none' }
  | { mode: 'wildcard' }
  | { mode: 'allowlist'; origins: Set<string> };

/**
 * Parses the `corsOrigin` config / `MEMORY_CORS_ORIGIN` env into a policy.
 * Undefined/empty → same-origin-only (no CORS headers). The literal `'*'` →
 * wildcard. Anything else → a comma-separated allowlist of exact origins.
 */
function resolveCorsPolicy(raw: string | undefined): CorsPolicy {
  if (raw == null) return { mode: 'none' };
  const trimmed = raw.trim();
  if (trimmed === '') return { mode: 'none' };
  if (trimmed === '*') return { mode: 'wildcard' };
  const origins = new Set(
    trimmed
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  if (origins.size === 0) return { mode: 'none' };
  return { mode: 'allowlist', origins };
}

/**
 * Applies the resolved CORS policy to a response for the given request Origin.
 * Sets `Access-Control-Allow-*` only when the policy permits this origin.
 * Returns nothing; the header is simply absent when cross-origin reads are
 * disallowed (the browser then blocks the read).
 */
function applyCors(
  res: ServerResponse,
  policy: CorsPolicy,
  origin: string | string[] | undefined,
): void {
  if (policy.mode === 'none') return;
  let allowOrigin: string | undefined;
  if (policy.mode === 'wildcard') {
    allowOrigin = '*';
  } else {
    const requestOrigin = typeof origin === 'string' ? origin : undefined;
    if (requestOrigin && policy.origins.has(requestOrigin)) {
      allowOrigin = requestOrigin;
      // A specific echoed origin must be paired with Vary: Origin so caches
      // don't serve one origin's allowance to another.
      res.setHeader('Vary', 'Origin');
    }
  }
  if (!allowOrigin) return;
  res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-admin-key, x-memory-tenant, x-memory-system, x-memory-workspace, x-memory-collaboration, x-memory-scope, Last-Event-ID',
  );
}

/**
 * In-process per-credential token-bucket rate limiter (1.4). Buckets are keyed
 * by API key (or remote address when keyless) so distinct keys never share a
 * budget. Disabled entirely when requestsPerMinute is undefined.
 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private readonly refillPerMs: number;
  /**
   * Cap on distinct tracked buckets. Keyless mode keys by remote address, so a
   * rotating set of source IPs would otherwise grow this map without bound
   * (memory DoS). We prune fully-refilled (idle) buckets first, then fall back
   * to evicting the oldest, whenever the map would exceed this cap.
   */
  private readonly maxBuckets: number;

  constructor(
    private readonly requestsPerMinute: number,
    private readonly burst: number,
    maxBuckets = 10_000,
  ) {
    this.refillPerMs = requestsPerMinute / 60_000;
    this.maxBuckets = Math.max(1, maxBuckets);
  }

  /** Distinct tracked buckets (test/introspection hook). */
  get size(): number {
    return this.buckets.size;
  }

  /**
   * Consumes one token for `key`. Returns `{ ok: true }` when allowed, or
   * `{ ok: false, retryAfterSeconds }` when the bucket is empty.
   */
  take(key: string, now: number = Date.now()): { ok: true } | { ok: false; retryAfterSeconds: number } {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) {
        this.evict(now);
      }
      bucket = { tokens: this.burst, updatedAt: now };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = now - bucket.updatedAt;
      if (elapsed > 0) {
        bucket.tokens = Math.min(this.burst, bucket.tokens + elapsed * this.refillPerMs);
        bucket.updatedAt = now;
      }
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { ok: true };
    }
    const deficit = 1 - bucket.tokens;
    const retryAfterSeconds = Math.max(1, Math.ceil(deficit / this.refillPerMs / 1000));
    return { ok: false, retryAfterSeconds };
  }

  /**
   * Lazy, allocation-light eviction. First pass removes idle buckets (fully
   * refilled to `burst` after accounting for elapsed time — an idle bucket is
   * indistinguishable from a fresh one, so dropping it changes nothing). If none
   * are idle, evict the oldest (first-inserted) entry so the map still shrinks.
   */
  private evict(now: number): void {
    for (const [key, bucket] of this.buckets) {
      const refilled = Math.min(
        this.burst,
        bucket.tokens + Math.max(0, now - bucket.updatedAt) * this.refillPerMs,
      );
      if (refilled >= this.burst) {
        this.buckets.delete(key);
      }
    }
    if (this.buckets.size >= this.maxBuckets) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
  }
}

/** Creates and starts an HTTP server that answers the operation table as a REST API. */
export async function startHttpServer(config: HttpServerConfig = {}): Promise<{
  server: ReturnType<typeof createServer>;
  manager: MemoryManager;
  close: () => Promise<void>;
}> {
  assertRunnable(OPERATIONS);
  const port = config.port ?? 3100;
  const host = config.host ?? '127.0.0.1';
  const apiKey = config.apiKey ?? process.env.MEMORY_API_KEY;
  const apiKeyRegistry = config.apiKeys ?? parseApiKeyRegistryEnv(process.env.MEMORY_API_KEYS);
  const adminApiKey = config.adminApiKey ?? process.env.MEMORY_ADMIN_API_KEY;
  const enableCors = config.cors ?? true;
  // CORS policy (1.2): secure-by-default is same-origin only (no ACAO header).
  // Wildcard requires an explicit MEMORY_CORS_ORIGIN=* opt-in. When CORS is
  // disabled entirely via `cors: false`, force the 'none' policy.
  const corsPolicy = enableCors
    ? resolveCorsPolicy(config.corsOrigin ?? process.env.MEMORY_CORS_ORIGIN)
    : ({ mode: 'none' } as CorsPolicy);
  const bodyLimitBytes = config.bodyLimitBytes ?? 1_048_576;

  // Rate limiter (1.4): off unless requestsPerMinute is configured.
  const requestsPerMinute = config.requestsPerMinute;
  const rateLimiter =
    requestsPerMinute != null && requestsPerMinute > 0
      ? new TokenBucketLimiter(requestsPerMinute, config.burst ?? requestsPerMinute)
      : undefined;

  // Startup posture warnings (1.1 back-compat + 1.2 server-side check).
  const hasWildcardRegistryKey = apiKeyRegistry.some((entry) => entry.tenantId === '*');
  if (apiKeyRegistry.length === 0 && apiKey) {
    console.warn(
      '[memory-layer] Using legacy single MEMORY_API_KEY (wildcard, all tenants). ' +
        'Set MEMORY_API_KEYS to bind keys to tenants and enforce cross-tenant isolation.',
    );
  }
  if (!isLoopbackHost(host) && apiKeyRegistry.length === 0 && !apiKey) {
    // 1.2 server-side part: warn (do not hard-fail; Docker entrypoint hard-fails).
    console.warn(
      `[memory-layer] SECURITY: server is binding to non-loopback host '${host}' with NO ` +
        'authentication configured. Set MEMORY_API_KEYS (or MEMORY_API_KEY) before exposing this server.',
    );
  } else if (!isLoopbackHost(host) && hasWildcardRegistryKey) {
    console.warn(
      `[memory-layer] SECURITY: a wildcard ('*') API key is serving non-loopback host '${host}'. ` +
        'Bind keys to specific tenants for cross-tenant isolation.',
    );
  }
  const oddTenants = apiKeyRegistry.flatMap(({ tenantId }) =>
    oddlySpacedNames({ tenant_id: tenantId, system_id: '', scope_id: '' }),
  );
  if (oddTenants.length > 0) {
    console.warn(
      `[memory-layer] API keys name tenants with unusual outer whitespace: ${oddTenants.join(', ')}. ` +
        'It is ignored for now and will be refused from 6.0.',
    );
  }
  if (corsPolicy.mode === 'wildcard') {
    console.warn(
      "[memory-layer] SECURITY: CORS is set to wildcard ('*'). Any web origin can read " +
        'responses from this server; this is insecure with tenant data. Set MEMORY_CORS_ORIGIN ' +
        'to a specific origin (or comma-separated allowlist) instead.',
    );
  }
  const diffLimits = resolveDiffEventCaps(config.defaultDiffMaxEvents, config.maxDiffMaxEvents);

  const listeners = new Set<{
    response: ServerResponse;
    scope: MemoryScope;
    level: ScopeLevel;
    types?: Set<MemoryEventType>;
  }>();

  const context = createHostedContext(config, {
    redactText: config.redactText,
    checkLevel: apiKeyRegistry.some((entry) => (entry.maxCrossScopeLevel ?? 'tenant') !== 'tenant')
      ? checkLevel
      : undefined,
    onEvent: (event) => {
      if (listeners.size === 0) return;
      const data = `data: ${JSON.stringify(event)}\n\n`;
      for (const { response, scope, level, types } of listeners) {
        if (types && !types.has(event.type)) continue;
        if (reachesListener(event, scope, level)) response.write(data);
      }
    },
  });
  const snapshots = createFrozenSnapshots(context);
  const manager = await context.getManager(config.scope ?? 'default');

  function holdsAdminKey(req: IncomingMessage): boolean {
    return adminApiKey ? safeSecretEquals(req.headers['x-admin-key'], adminApiKey) : false;
  }

  function openStream(req: IncomingMessage, res: ServerResponse, scope: MemoryScope): EventStream {
    const leaving = new AbortController();
    req.on('close', () => leaving.abort());
    return {
      signal: leaving.signal,
      send(event) {
        if (leaving.signal.aborted) return;
        if (!res.headersSent) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
        }
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      },
      listen(level, types) {
        const listener = { response: res, scope, level, types };
        listeners.add(listener);
        req.on('close', () => listeners.delete(listener));
      },
    };
  }

  async function answer(
    { spec: op, params: inPath }: OperationMatch,
    req: IncomingMessage,
    res: ServerResponse,
    query: Record<string, string>,
    body: Record<string, unknown>,
    principal: RequestPrincipal | undefined,
  ): Promise<void> {
    const scope = namedScope(req, query, body) ?? config.scope ?? 'default';
    enforcePrincipalTenant(principal, scope);
    enforcePrincipalCeiling(query, body);
    const sent = { path: inPath, query, body };
    const params = readParams(fieldsOf(op, 'http'), ({ from, name }) => sent[from][name], diffLimits);
    const speaker = holdsAdminKey(req) ? OPERATOR : (principal?.speaker ?? UNLABELLED_HTTP);
    const ceiling = principal?.maxCrossScopeLevel ?? 'tenant';
    const call: Call = {
      scope,
      speaker,
      // A ruling has no reach between a workspace and its tenant.
      reach: ceiling === 'system' ? 'workspace' : ceiling,
      keyLevel: ceiling,
      server: context,
      snapshots,
      requireAdmin(what) {
        if (speaker.voice !== 'operator') throw new RequestError(403, `${what} needs the admin key`);
      },
    };
    if (!op.stream) {
      const memory = op.withoutMemory ? undefined : await context.getManager(scope);
      const result = await op.run!(memory as MemoryManager, params, call);
      writeJson(res, op.http.status ?? 200, op.reply?.http ? op.reply.http(result, params) : result);
      return;
    }
    const out = openStream(req, res, materializeScope(scope));
    try {
      await op.stream(params, call, out);
    } catch (error) {
      if (!res.headersSent) throw error;
      if (out.signal.aborted) return;
      const event = { type: 'error', ...describeError(error).body };
      res.end(`event: error\ndata: ${JSON.stringify(event)}\n\n`);
    }
  }

  const matchOperation = createOperationMatcher(OPERATIONS);

  const server = createServer(async (req, res) => {
    // CORS (1.2): apply the resolved policy. Default is same-origin only — no
    // Access-Control-Allow-Origin header at all, so browsers block cross-origin
    // reads. Only an explicit MEMORY_CORS_ORIGIN opens it up. Preflight OPTIONS
    // reflects the same policy (applyCors runs before the OPTIONS short-circuit).
    applyCors(res, corsPolicy, req.headers.origin);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const requestUrl = req.url ?? '/';
    const requestPath = normalizePath(requestUrl.split('?')[0]);
    const isHealthProbe =
      (requestPath === '/healthz' || requestPath === '/readyz') && req.method === 'GET';

    // Liveness/readiness probes must never require auth (1.2): orchestrators
    // (Docker/k8s) probe them without credentials. Handle them before
    // authentication so a keyless probe returns 200 even when keys are
    // configured. They count only scopes that the caller's key may act on, and
    // are also exempt from the rate limiter below.
    if (isHealthProbe) {
      const prober = authenticatePrincipal(req, apiKeyRegistry, apiKey);
      const tenantId = prober?.tenantId === '*' ? undefined : prober?.tenantId;
      const scopes = prober === null ? 0 : context.getCacheSizes(tenantId).managers;
      writeJson(res, 200, { ok: true, scopes });
      return;
    }

    // Auth (1.1): resolve the principal against the tenant-bound registry, or
    // fall back to the legacy single key. A configured-but-unmatched request is
    // 401; keyless mode yields an undefined principal (no enforcement).
    const principal = authenticatePrincipal(req, apiKeyRegistry, apiKey);
    if (principal === null) {
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    // Rate limiting (1.4): per-key token bucket, keyed by the presented key or
    // the remote address when keyless. Health probes are always exempt.
    if (rateLimiter) {
      const bucketKey =
        extractBearer(req.headers.authorization) ??
        req.socket.remoteAddress ??
        'unknown';
      const decision = rateLimiter.take(bucketKey);
      if (!decision.ok) {
        res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        writeJson(res, 429, { error: 'Too Many Requests' });
        return;
      }
    }

    try {
      const query = parseQuery(requestUrl);
      let matched;
      try {
        matched = matchOperation(req.method ?? 'GET', requestPath);
      } catch (error) {
        if (error instanceof URIError) throw new RequestError(400, 'Invalid path parameter');
        throw error;
      }
      if (!matched) {
        // Do not echo the attacker-controlled method/path back into the body.
        writeJson(res, 404, { error: 'Not found' });
        return;
      }
      const { spec: op } = matched;
      if (op.auth === 'admin' && adminApiKey && !holdsAdminKey(req)) {
        throw new RequestError(403, 'Admin key required');
      }
      const body =
        req.method === 'GET'
          ? {}
          : await readBody(req, bodyLimitBytes).catch((error) => {
              if (op.http.ignoresBody) return {};
              throw error;
            });
      refuseSpeaker(body);
      const reach = { ceiling: principal?.maxCrossScopeLevel, widest: 'scope' as const };
      await requestReach.run(reach, () =>
        answer(matched, req, res, query, takesBody(op) ? body : {}, principal),
      );
    } catch (error) {
      if (res.headersSent) {
        // Too late for a status. A second writeHead would throw here and end the process.
        console.error('[memory-layer] error after the response began:', error);
        res.destroy();
        return;
      }
      const { status, body } = describeError(error);
      writeJson(res, status, body);
    }
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      resolve({
        server,
        manager,
        async close() {
          for (const { response } of listeners) response.end();
          listeners.clear();
          await new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          });
          await context.close();
        },
      });
    });
  });
}
