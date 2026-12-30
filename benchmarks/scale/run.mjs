#!/usr/bin/env node
// Scale benchmark. See README.md.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileCounter } from './count.mjs';
import { generate, GENERATOR_VERSION } from './generate.mjs';
import { QUERIES, goOffline } from './lib.mjs';
import { verify } from './verify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** `data` names the store (datasets.mjs), `as` the worker operation when it is not the name. */
const OPS = {
  cold_start: {},
  get_context: {},
  search_hit: {},
  search_rare: {},
  search_miss: {},
  learn_fact: {},
  process_turn: {},
  turn_with_extraction: {},
  compaction: {},
  maintenance: {},
  facts_at_early: {},
  facts_at_mid: {},
  context_at_mid: {},
  snapshot: {},
  get_context_idle_120d: { as: 'get_context', idleDays: 120 },
  get_context_idle_365d: { as: 'get_context', idleDays: 365 },
  get_context_equal_trust: { as: 'get_context', data: 'equal' },
  search_equal_trust: { as: 'search_hit', data: 'equal' },
  get_context_10_tenants: { as: 'get_context', data: 'tenants' },
  search_10_tenants: { as: 'search_hit', data: 'tenants' },
  why: {},
  bisect: {},
  branch: { data: 'dependents' },
  correct_dependents: { data: 'dependents' },
  adoption: {},
};
/** Operations that take one sample per process, because it changes what a second one would measure. */
const REPEATS = { cold_start: 30, maintenance: 5, correct_dependents: 5, adoption: 5 };

const { values: args } = (await import('node:util')).parseArgs({
  options: {
    dist: { type: 'string', default: path.join(HERE, '../../dist') },
    'data-dist': { type: 'string' },
    sizes: { type: 'string', default: '1000,100000' },
    out: { type: 'string', default: 'scale-result.json' },
    seed: { type: 'string', default: '1' },
    ops: { type: 'string', default: [...Object.keys(OPS), 'fingerprint'].join(',') },
    samples: { type: 'string' },
    counts: { type: 'boolean', default: false },
    'no-fingerprint': { type: 'boolean', default: false },
    'op-budget': { type: 'string', default: '30' },
    'sample-limit': { type: 'string', default: '120' },
    deadline: { type: 'string' },
    cache: { type: 'string', default: path.join(os.tmpdir(), 'memory-layer-scale') },
    label: { type: 'string' },
  },
});

goOffline();
const dist = path.resolve(args.dist);
const dataDist = path.resolve(args['data-dist'] ?? args.dist);
const sizes = args.sizes.split(',').map(Number);
const ops = args.ops.split(',');
// Counted work must not depend on how fast the machine is, so it takes a fixed number of samples.
const budgetMs = args.counts ? Number.MAX_SAFE_INTEGER : Number(args['op-budget']) * 1000;
const maxSamples = Number(args.samples ?? (args.counts ? 5 : 200));
const sampleLimitMs = Number(args['sample-limit']) * 1000;
// Not Date.now: verify() moves that clock to where the generated history ends.
const deadlineAt = args.deadline ? performance.now() + Number(args.deadline) * 1000 : Infinity;
const out = path.resolve(args.out);

const result = {
  format: 1,
  label: args.label ?? path.basename(dist),
  mode: args.counts ? 'counts' : 'timings',
  dist,
  dataDist,
  seed: Number(args.seed),
  generatorVersion: GENERATOR_VERSION,
  startedAt: new Date().toISOString(),
  node: process.version,
  machine: { cpus: os.cpus().length, model: os.cpus()[0]?.model, memoryBytes: os.totalmem(), loadAtStart: os.loadavg() },
  limits: { sampleLimitSeconds: sampleLimitMs / 1000, opBudgetSeconds: args.counts ? null : budgetMs / 1000, maxSamples, deadlineSeconds: args.deadline ? Number(args.deadline) : null },
  sizes: {},
};
const save = () => fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
const log = (text) => process.stderr.write(`[${new Date().toISOString().slice(11, 19)}] ${text}\n`);

const temps = new Set();
process.on('exit', () => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true }); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

function workDir() {
  const dir = fs.mkdtempSync(path.join(args.cache, 'work-'));
  temps.add(dir);
  return dir;
}

const bytesOnDisk = (dbPath) => [dbPath, `${dbPath}-wal`].reduce((sum, file) => sum + (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);

/** Copy-on-write copy where the filesystem supports it, so each operation starts from the same bytes. */
function clone(template) {
  const dir = workDir();
  const dbPath = path.join(dir, 'db.sqlite');
  fs.copyFileSync(template, dbPath, fs.constants.COPYFILE_FICLONE);
  return { dbPath, remove: () => { fs.rmSync(dir, { recursive: true, force: true }); temps.delete(dir); } };
}

/**
 * Run a worker. The watchdog restarts on every message; silence longer than the sample limit
 * (or past the deadline) kills the process and is reported as a timeout.
 */
function runWorker(config, onMessage) {
  return new Promise((resolve) => {
    const spawnedAt = performance.now();
    const child = spawn(process.execPath, [path.join(HERE, 'worker.mjs'), JSON.stringify(config)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = null;
    let timer;
    let buffer = '';
    let stderr = '';
    const arm = () => {
      clearTimeout(timer);
      const untilDeadline = deadlineAt - performance.now();
      const limit = Math.max(1, Math.min(sampleLimitMs, untilDeadline));
      timer = setTimeout(() => { timedOut = untilDeadline < sampleLimitMs ? 'run deadline' : 'sample limit'; child.kill('SIGKILL'); }, limit);
    };
    arm();
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('{')) continue;
        arm();
        onMessage(JSON.parse(line), performance.now() - spawnedAt);
      }
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const crashed = !timedOut && code !== 0 ? (stderr.match(/^.*(Error|heap).*$/m)?.[0] ?? `exit ${code}`) : null;
      resolve({ timedOut, crashed });
    });
  });
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
const round = (n) => Math.round(n * 1000) / 1000;

function timings(samples) {
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  // A percentile is reported only with enough samples to tell it apart from the maximum.
  return {
    p50: round(quantile(sorted, 0.5)),
    p95: sorted.length >= 20 ? round(quantile(sorted, 0.95)) : null,
    p99: sorted.length >= 100 ? round(quantile(sorted, 0.99)) : null,
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
  };
}

function summarize(samples) {
  if (!samples.length) return { n: 0 };
  // Time taken under instrumentation is not the library's time, so counting runs report none.
  const stats = { n: samples.length, ...(args.counts ? {} : timings(samples)) };
  for (const key of ['tokens', 'chars', 'results', 'extracted', 'statements', 'steps', 'scanned', 'rows', 'bytesWritten']) {
    const present = samples.map((s) => s[key]).filter((v) => v !== undefined);
    if (present.length) stats[`mean_${key}`] = Math.round(present.reduce((a, b) => a + b, 0) / present.length);
  }
  // Per sample, in order: two runs ask the same questions, so their common prefix must agree.
  for (const key of ['tokens', 'results', 'extracted']) {
    if (samples[0][key] !== undefined) (stats.series ??= {})[key] = samples.map((s) => s[key]).join(',');
  }
  const sectioned = samples.filter((s) => s.sections);
  if (sectioned.length) {
    const totals = {};
    for (const s of sectioned) for (const [name, tokens] of Object.entries(s.sections)) totals[name] = (totals[name] ?? 0) + tokens;
    stats.sectionTokens = Object.fromEntries(Object.entries(totals).map(([name, sum]) => [name, Math.round(sum / sectioned.length)]));
  }
  const last = samples[samples.length - 1];
  if (last.report) stats.report = last.report;
  return stats;
}

function status(samples, errors, outcome, unavailable) {
  if (unavailable) return 'not_available';
  if (outcome.timedOut) return 'timeout';
  if (outcome.crashed) return 'crashed';
  if (errors.length) return samples.length ? 'partial_errors' : 'error';
  return samples.length ? 'ok' : 'no_samples';
}

async function measure(op, template, base) {
  const samples = [];
  const errors = [];
  let maxRssBytes = null;
  let outcome = { timedOut: null, crashed: null };
  const { as = op, idleDays } = OPS[op];
  const repeats = args.counts ? 1 : (REPEATS[op] ?? 1);
  let unavailable = null;
  let diskBytes = 0;
  // Each compaction sample grows the database, so a faster version must not get more of them.
  if (op === 'compaction') base = { ...base, maxSamples: Math.min(base.maxSamples, 25) };
  const loadAtStart = round(os.loadavg()[0]);
  const started = performance.now();
  for (let index = 0; index < repeats; index += 1) {
    if (index > 0 && performance.now() - started > budgetMs) break;
    const copy = clone(template);
    let ready = null;
    outcome = await runWorker({ ...base, op: as, idleDays, index, dbPath: copy.dbPath }, (message, elapsed) => {
      if (message.type === 'sample') samples.push(message);
      else if (message.type === 'ready') ready = { ...message, ms: elapsed };
      else if (message.type === 'error') errors.push(message.message);
      else if (message.type === 'unavailable') unavailable = message.message;
      else if (message.type === 'done') maxRssBytes = Math.max(maxRssBytes ?? 0, message.maxRssBytes);
    });
    if (ready) samples.push(ready);
    diskBytes = bytesOnDisk(copy.dbPath);
    copy.remove();
    if (unavailable || outcome.timedOut || outcome.crashed || errors.length >= (op === 'cold_start' ? 3 : 1)) break;
  }
  const entry = {
    status: status(samples, errors, outcome, unavailable), ...summarize(samples), maxRssBytes, diskBytes,
    // Of the whole run, its untimed writes included.
    diskGrowthBytes: diskBytes - bytesOnDisk(template),
    load: [loadAtStart, round(os.loadavg()[0])],
  };
  if (unavailable) entry.reason = unavailable;
  if (op === 'cold_start' && samples.length && !args.counts) {
    for (const key of ['importMs', 'openMs', 'firstContextMs']) {
      entry[`${key}_p50`] = round(quantile(samples.map((s) => s[key]).sort((a, b) => a - b), 0.5));
    }
  }
  if (errors.length) entry.errors = { count: errors.length, first: errors[0] };
  if (outcome.timedOut) entry.timeout = { reason: outcome.timedOut, sampleLimitSeconds: sampleLimitMs / 1000 };
  if (outcome.crashed) entry.crash = outcome.crashed;
  return entry;
}

/** Reads followed by a write and the same read again: a remembered answer shows as unchanged. */
const AFTER_WRITE = [
  { id: 'after_learn.search', kind: 'search', query: 'zebra', step: { learn: 'The zebra launch is on Monday.' } },
  { id: 'after_learn.context', kind: 'context', query: QUERIES.hit[0], step: { learn: 'Project atlas database is FoundationDB.' } },
  { id: 'after_learn.context_rare', kind: 'context', query: QUERIES.rare[0], step: { learn: 'The quokkaledger export moved to Thursdays.' } },
  { id: 'after_learn.snapshot', kind: 'snapshot', query: 'zebra launch', step: { learn: 'The zebra launch is on Monday.' } },
  { id: 'after_learn.facts_now', kind: 'facts_now', step: { learn: 'The zebra launch is on Monday.' } },
  { id: 'after_learn.facts_early', kind: 'facts_early', step: { learn: 'The zebra launch is on Monday.' } },
  { id: 'after_turn.search', kind: 'search', query: 'heliotrope', step: { turn: 'The heliotrope cutover is scheduled for Friday.' } },
  { id: 'after_turn.context', kind: 'context', query: 'heliotrope cutover', step: { turn: 'The heliotrope cutover is scheduled for Friday.' } },
  { id: 'after_compaction.search', kind: 'search', query: 'toolfpx3', step: { compact: true } },
  { id: 'after_compaction.context', kind: 'context', query: 'toolfpx3', step: { compact: true } },
  { id: 'after_maintenance.search', kind: 'search', query: QUERIES.hit[0], step: { maintain: true } },
  { id: 'after_maintenance.context', kind: 'context', query: QUERIES.hit[0], step: { maintain: true } },
];

function fingerprintQueries() {
  const queries = [];
  for (const [group, list] of Object.entries(QUERIES)) list.forEach((query, i) => queries.push({ id: `search.${group}.${i}`, kind: 'search', query }));
  QUERIES.hit.slice(0, 3).forEach((query, i) => queries.push({ id: `context.hit.${i}`, kind: 'context', query }));
  queries.push({ id: 'context.rare.0', kind: 'context', query: QUERIES.rare[0] });
  queries.push({ id: 'context.miss.0', kind: 'context', query: QUERIES.miss[0] });
  queries.push({ id: 'context_at.mid', kind: 'context_mid', query: QUERIES.hit[0] });
  queries.push({ id: 'snapshot.hit.0', kind: 'snapshot', query: QUERIES.hit[0] });
  queries.push({ id: 'facts_at.early', kind: 'facts_early' });
  queries.push({ id: 'facts_at.mid', kind: 'facts_mid' });
  return [...queries, ...AFTER_WRITE];
}

async function fingerprints(template, base) {
  const answers = {};
  const deadKinds = new Map();
  for (const query of fingerprintQueries()) {
    const family = query.step?.maintain ? 'maintenance' : query.kind;
    if (deadKinds.has(family)) { answers[query.id] = { ok: false, status: 'not_run', error: `not run: ${deadKinds.get(family)}` }; continue; }
    if (performance.now() >= deadlineAt) { answers[query.id] = { ok: false, status: 'not_run', error: 'not run: run deadline' }; continue; }
    const copy = clone(template);
    let answer = null;
    const outcome = await runWorker({ ...base, op: 'fingerprint', query, dbPath: copy.dbPath }, (message) => {
      if (message.type === 'sample') answer = message;
    });
    copy.remove();
    if (outcome.timedOut) deadKinds.set(family, `earlier ${family} query hit the ${outcome.timedOut}`);
    if (!answer) answer = { ok: false, error: outcome.timedOut ? `timeout: ${outcome.timedOut}` : (outcome.crashed ?? 'no answer') };
    const failed = outcome.timedOut ? 'timeout' : outcome.crashed ? 'crashed' : 'error';
    if (answer.ok) {
      const { ids, text, tokens, report } = answer.value;
      answers[query.id] = {
        ok: true, hash: createHash('sha256').update(JSON.stringify([ids, text])).digest('hex').slice(0, 16), text, ids: trim(ids),
        ...(tokens === undefined ? {} : { tokens }), ...(report ? { report } : {}),
      };
    } else answers[query.id] = { ok: false, status: failed, error: answer.error };
  }
  return answers;
}

/** Long id lists keep their first 30 entries and length; the hash covers the whole list. */
function trim(value) {
  if (Array.isArray(value)) return value.length > 30 ? { count: value.length, first: value.slice(0, 30) } : value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v)]));
}

/** Every file that can change what generation writes: the whole build, its SQLite driver, and the generator. */
function cacheKey(kind) {
  const hash = createHash('sha256');
  const files = fs.readdirSync(dataDist, { recursive: true }).filter((f) => f.endsWith('.js') && !f.split(path.sep).includes('node_modules')).sort();
  for (const file of files) hash.update(file).update(fs.readFileSync(path.join(dataDist, file)));
  hash.update(createRequire(path.join(dataDist, 'index.js'))('better-sqlite3/package.json').version);
  for (const file of ['generate.mjs', 'lib.mjs', ...(kind === 'life' ? [] : ['datasets.mjs'])]) hash.update(fs.readFileSync(path.join(HERE, file)));
  return hash.digest('hex').slice(0, 12);
}

/** The cached store of one kind: the agent life, or one that datasets.mjs builds. */
async function database(kind, size, life) {
  const prefix = kind === 'life' ? `v${GENERATOR_VERSION}` : kind;
  const dir = path.join(args.cache, `${prefix}-seed${args.seed}-${size}-${cacheKey(kind)}`);
  const dbPath = path.join(dir, 'db.sqlite');
  const metaPath = path.join(dir, 'meta.json');
  if (fs.existsSync(metaPath)) return { dbPath, meta: JSON.parse(fs.readFileSync(metaPath, 'utf8')), cached: true };

  // Roughly 8 KB per fact, plus room for copies and the write-ahead log.
  const needBytes = size * 8192 * 3 + 500e6;
  const stat = fs.statfsSync(args.cache);
  const freeBytes = stat.bavail * stat.bsize;
  if (freeBytes < needBytes) throw new Error(`not enough disk for ${size} facts: need about ${Math.ceil(needBytes / 1e9)} GB, have ${Math.floor(freeBytes / 1e9)} GB`);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (kind === 'dependents') fs.copyFileSync(life.dbPath, dbPath, fs.constants.COPYFILE_FICLONE);
  const t0 = performance.now();
  let lastLog = 0;
  // A child process keeps the generator's memory out of the parent and lets the deadline stop it.
  const meta = await new Promise((resolve, reject) => {
    const [module, build] = kind === 'life' ? ['generate.mjs', 'generate'] : ['datasets.mjs', 'build'];
    const options = { kind, dist: dataDist, dbPath, size, seed: Number(args.seed), base: life?.meta };
    const code = `import {${build}} from ${JSON.stringify(pathToFileURL(path.join(HERE, module)).href)};
      const meta = await ${build}({ ...${JSON.stringify(options)},
        onProgress: (n) => process.stdout.write('P ' + n + '\\n') });
      process.stdout.write('M ' + JSON.stringify(meta) + '\\n');`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    const timer = deadlineAt === Infinity ? null : setTimeout(() => child.kill('SIGKILL'), Math.max(1, deadlineAt - performance.now()));
    let buffer = '';
    let found = null;
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('M ')) found = JSON.parse(line.slice(2));
        else if (performance.now() - lastLog > 30000) { lastLog = performance.now(); log(`generating ${kind} ${size}: ${line.slice(2)} facts`); }
      }
    });
    child.on('close', (code2) => {
      clearTimeout(timer);
      if (found) resolve(found);
      else reject(new Error(`generation stopped (exit ${code2}${performance.now() >= deadlineAt ? ', run deadline' : ''})`));
    });
  });
  meta.generationSeconds = round((performance.now() - t0) / 1000);
  if (fs.existsSync(`${dbPath}-wal`) && fs.statSync(`${dbPath}-wal`).size > 0) throw new Error('write-ahead log was not checkpointed on close');
  fs.writeFileSync(metaPath, JSON.stringify(meta));
  return { dbPath, meta, cached: false };
}

fs.mkdirSync(args.cache, { recursive: true });
const counter = args.counts ? compileCounter(dist, workDir()) : null;
for (const size of sizes) {
  const entry = { ops: {}, fingerprints: {}, datasets: {} };
  result.sizes[size] = entry;
  let db;
  try {
    db = await database('life', size);
  } catch (error) {
    entry.failed = String(error.message);
    log(`${size}: ${entry.failed}`);
    save();
    continue;
  }
  const bytes = fs.statSync(db.dbPath).size;
  Object.assign(entry, {
    databaseBytes: bytes,
    bytesPerFact: Math.round(bytes / size),
    generationSeconds: db.meta.generationSeconds,
    fromCache: db.cached,
    counts: db.meta.counts,
    dataDigest: db.meta.dataDigest,
  });
  if (size <= 1000) {
    const copy = clone(db.dbPath);
    entry.verification = await verify({ dist: dataDist, dbPath: copy.dbPath, meta: db.meta, size });
    copy.remove();
    log(`${size}: verification ${entry.verification.ok ? 'passed' : `FAILED ${entry.verification.problems.join('; ')}`}`);
  }
  save();
  const baseFor = ({ meta }) => ({ dist, counter, sessionId: meta.sessionId, meta, budgetMs, maxSamples });
  const stores = { life: db };
  for (const op of Object.keys(OPS).filter((name) => ops.includes(name))) {
    if (performance.now() >= deadlineAt) { entry.ops[op] = { status: 'not_run', reason: 'run deadline' }; continue; }
    const kind = OPS[op].data ?? 'life';
    try {
      if (!stores[kind]) {
        stores[kind] = await database(kind, size, db);
        const { dbPath, meta } = stores[kind];
        entry.datasets[kind] = { facts: meta.counts.facts, dataDigest: meta.dataDigest, databaseBytes: fs.statSync(dbPath).size };
      }
    } catch (error) {
      entry.ops[op] = { status: 'not_run', reason: String(error.message) };
      continue;
    }
    entry.ops[op] = await measure(op, stores[kind].dbPath, baseFor(stores[kind]));
    const s = entry.ops[op];
    log(`${size} ${op}: ${s.status} n=${s.n ?? 0} ${args.counts ? `steps=${s.mean_steps ?? '-'}` : `p50=${s.p50 ?? '-'}`} ${s.errors?.first ?? s.reason ?? ''}`);
    save();
  }
  if (ops.includes('fingerprint') && !args['no-fingerprint']) {
    entry.fingerprints = await fingerprints(db.dbPath, { ...baseFor(db), counter: null });
    log(`${size}: ${Object.values(entry.fingerprints).filter((f) => f.ok).length}/${Object.keys(entry.fingerprints).length} fingerprints answered`);
  }
  save();
}
result.finishedAt = new Date().toISOString();
result.machine.loadAtEnd = os.loadavg();
save();
log(`wrote ${out}`);
