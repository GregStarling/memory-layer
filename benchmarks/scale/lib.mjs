// Shared pieces: seeded randomness, the fake clock, and how a dist folder is loaded.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCOPE = Object.freeze({ tenant_id: 'bench', system_id: 'agent', scope_id: 'life' });
export const HISTORY_START = Date.UTC(2016, 11, 1) / 1000;
export const HISTORY_END = Date.UTC(2026, 11, 1) / 1000;

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Replace Date.now. `set` pins generation time; `shift` keeps time moving from a chosen point. */
const realNow = Date.now.bind(Date);
export const clock = {
  set(seconds) { Date.now = () => seconds * 1000; },
  freeze(seconds) { Date.now = () => seconds * 1000; },
  shift(seconds) {
    const offset = seconds * 1000 - realNow();
    Date.now = () => realNow() + offset;
  },
};

export function goOffline() {
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete process.env[key];
}

export async function loadDist(dist) {
  return import(pathToFileURL(path.resolve(dist, 'index.js')).href);
}

export function openManager(api, dbPath, sessionId, extra = {}) {
  return api.createMemory({
    adapter: 'sqlite',
    path: dbPath,
    scope: { ...SCOPE },
    sessionId,
    autoDetectWorkspace: false,
    ...extra,
  });
}

// Query set. It does not depend on database size, so answers are comparable across versions.
export const QUERIES = {
  hit: [
    'which database does project atlas use',
    'deploy schedule for billing',
    'preferred editor',
    'timeout setting for search service',
    'code review rule',
    'atlas migration decision',
  ],
  rare: ['quokkaledger', 'vellumthrottle', 'marzipan gyroscope'],
  miss: ['xylophonequartz', 'brontozymurgy flimwick'],
};
/**
 * A different query for every timed sample, so a remembered answer cannot stand in for the work.
 * Deterministic: the same index gives the same query on every version.
 */
const HIT_SLOTS = ['database', 'deploy schedule', 'preferred editor', 'timeout setting', 'code review rule', 'migration decision'];
const HIT_PROJECTS = ['atlas', 'billing', 'search', 'ingest', 'mobile', 'gateway', 'reporting', 'auth', 'catalog', 'ledger'];
const HIT_FORMS = [(p, s) => `${s} for project ${p}`, (p, s) => `${p} ${s}`, (p, s) => `which ${s} does project ${p} use`,
  (p, s) => `project ${p} ${s} now`];
const RARE_FORMS = ['quokkaledger', 'vellumthrottle', 'marzipan gyroscope', 'quokkaledger reconciliation', 'vellumthrottle limiter',
  'marzipan incident', 'quokkaledger quarterly', 'vellumthrottle gateway', 'gyroscope certificate'];
export const variedQuery = {
  hit(i) {
    const n = i % (HIT_PROJECTS.length * HIT_SLOTS.length * HIT_FORMS.length);
    const pair = n % 60; // every project with every slot once before the wording changes
    return HIT_FORMS[Math.floor(n / 60)](HIT_PROJECTS[pair % 10], HIT_SLOTS[(pair + Math.floor(pair / 30)) % 6]);
  },
  rare: (i) => RARE_FORMS[i % RARE_FORMS.length],
  miss: (i) => (i % 2 ? `brontozymurgy flimwick${i}` : `xylophonequartz${i}`),
};

export const RARE_MARKERS = [
  'The quokkaledger reconciliation must run before the quarterly close.',
  'Vellumthrottle is the nickname of the rate limiter in front of the legacy gateway.',
  'The marzipan gyroscope incident was caused by a stale certificate.',
];

/**
 * Files who said each fact, as the library does before it learns the next one. The generators
 * write rows by themselves, and what an upgraded store pays for that once is not what a turn
 * costs. The operation `adoption` measures it. A build without beliefs has nothing to file.
 */
export async function fileFacts(dist, db, scopes) {
  const engine = pathToFileURL(path.resolve(dist, 'core/belief/commit.js')).href;
  const { settle } = await import(engine).catch(() => ({}));
  if (!settle || !db.runBeliefProgram) return;
  for (const scope of scopes) db.runBeliefProgram(() => settle(scope), scope);
}
