// One operation in one process. Reports every sample on stdout so the parent keeps partial
// results when it has to kill the process.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { countWork } from './count.mjs';
import { clock, goOffline, loadDist, openManager, QUERIES, variedQuery, HISTORY_START, HISTORY_END } from './lib.mjs';

const started = performance.now();
const config = JSON.parse(process.argv[2]);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const NOW = HISTORY_END + 60 + (config.idleDays ?? 0) * 86400;

goOffline();
// Counted work has to repeat exactly, so its clock stands still.
clock[config.counter ? 'freeze' : 'shift'](NOW);
const api = await loadDist(config.dist);
const imported = performance.now();
const work = config.counter ? countWork(config.dist, config.counter, config.dbPath) : null;
const Database = createRequire(path.resolve(config.dist, 'index.js'))('better-sqlite3');

const open = (extra) => openManager(api, config.dbPath, config.sessionId, { ...(config.meta.scope && { scope: config.meta.scope }), ...extra });

/** One value from the database file, read beside the library. */
function stored(sql) {
  const db = new Database(config.dbPath, { readonly: true });
  const value = db.prepare(sql).pluck().get();
  db.close();
  return value;
}
const lastFactId = () => stored('SELECT max(id) FROM knowledge_memory');

const TURN_TEXT = 'We looked at project atlas again and the deploy schedule should stay as agreed, because the rollback step ' +
  'still needs a manual check of the runbook, fresh credentials, and a second pair of eyes before anyone touches production. ';

const size = (context) => {
  const text = api.formatContextForPrompt(context);
  const sections = {};
  for (const block of text.split(/\n\n(?=[A-Z][^\n]*:\n)/)) {
    const name = block.slice(0, block.indexOf(':'));
    sections[name] = (sections[name] ?? 0) + block.length / 4;
  }
  return { chars: text.length, tokens: Math.ceil(text.length / 4), sections };
};

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** What a caller reads in an item, not only which row it came from. */
const TEXT_FIELDS = ['fact', 'content', 'summary', 'title', 'detail', 'description', 'instructions', 'status', 'knowledge_state', 'knowledge_class'];
const textOf = (item) => TEXT_FIELDS.map((field) => item?.[field] ?? null);

/** ids, in order, plus a digest of the text of everything a context returned, keyed by section. */
function contextAnswer(context) {
  const ids = {};
  const texts = {};
  for (const [key, value] of Object.entries(context ?? {})) {
    const items = Array.isArray(value) ? value : value && typeof value === 'object' && value.id !== undefined ? [value] : [];
    const found = items.filter((item) => item?.id !== undefined);
    if (!found.length) continue;
    ids[key] = found.map((item) => item.id);
    texts[key] = found.map(textOf);
  }
  return { ids, text: digest([texts, api.formatContextForPrompt(context)]) };
}
const searchAnswer = (result) => ({
  ids: { knowledge: result.knowledge.map((r) => r.item.id), turns: result.turns.map((r) => r.item.id) },
  text: digest([result.knowledge.map((r) => textOf(r.item)), result.turns.map((r) => textOf(r.item))]),
});
const factsAnswer = (result) => ({ ids: result.facts.map((f) => f.id), text: digest(result.facts.map(textOf)) });

const MID = (HISTORY_START + HISTORY_END) / 2;

/** One read of each kind the fingerprints use. */
async function ask(manager, kind, query) {
  if (kind === 'search') return searchAnswer(await manager.search(query));
  if (kind === 'context') {
    const context = await manager.getContext(query);
    return { ...contextAnswer(context), tokens: size(context).tokens };
  }
  if (kind === 'context_mid') {
    const context = await manager.temporal.getContextAt(MID, query);
    return { ...contextAnswer(context), tokens: size(context).tokens };
  }
  if (kind === 'snapshot') {
    const { context } = await manager.temporal.captureSnapshot(query);
    return { ...contextAnswer(context), tokens: size(context).tokens };
  }
  const at = kind === 'facts_early' ? config.meta.timeAtEvents3000 : kind === 'facts_mid' ? MID : NOW + 5;
  return factsAnswer(await manager.getFactsAt(at));
}

const reportCounts = (report) => Object.fromEntries(Object.entries(report).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));

async function writeTurns(manager, label) {
  for (let t = 0; t < 40; t += 1) {
    await manager.processTurn(t % 2 ? 'assistant' : 'user', `We decided the project must use tool${label}x${t}. This is a hard requirement. ${TURN_TEXT.repeat(3)}`);
  }
}

/** The writes a read-after-write fingerprint makes between its two reads. */
async function write(manager, step) {
  if (step.learn) await manager.learnFact(step.learn, 'decision');
  if (step.turn) await manager.processTurn('user', step.turn);
  if (step.maintain) return { report: reportCounts(await manager.runMaintenance()) };
  if (step.compact) {
    await writeTurns(manager, 'fp');
    if (!(await manager.forceCompact())) throw new Error('forceCompact returned null: nothing was compacted');
  }
  return {};
}

const NOTE_TOPICS = ['atlas', 'billing', 'search service', 'ingest', 'mobile', 'gateway'];
const NOTE_SLOTS = ['database', 'deploy schedule', 'preferred editor', 'timeout setting', 'code review rule', 'migration decision'];

/** `run` is timed; `setup` and `prepare` are not. With `reads`, a fact is written before every timed read. */
async function sampleLoop(prepare, run, { reads = false, setup, after, samples = Infinity } = {}) {
  const manager = open(config.managerOptions);
  send({ type: 'begin' });
  await setup?.(manager);
  const loopStart = performance.now();
  let failures = 0;
  for (let i = 0; i < Math.min(samples, config.maxSamples); i += 1) {
    if (i > 0 && performance.now() - loopStart > config.budgetMs) break;
    send({ type: 'begin' });
    try {
      if (reads) {
        // A logical clock, so the same store and the same writes give the same answers on a rerun.
        clock.freeze(NOW + i);
        await manager.learnFact(`Project ${NOTE_TOPICS[i % 6]} ${NOTE_SLOTS[(i + Math.floor(i / 6)) % 6]} is under review (bench note ${i}).`, 'decision');
      }
      await prepare?.(manager, i);
      send({ type: 'begin' });
      work?.();
      const t0 = performance.now();
      const extra = await run(manager, i);
      const ms = performance.now() - t0;
      const counted = work?.();
      send({ type: 'sample', ms, ...counted, ...(extra ?? {}), ...((await after?.(manager, i)) ?? {}) });
      failures = 0;
    } catch (error) {
      send({ type: 'error', message: String(error?.message ?? error).slice(0, 300) });
      if (++failures >= 3) break;
    }
  }
  send({ type: 'begin' });
  await manager.close();
}

class Unavailable extends Error {}

/** A build without the operation says so instead of failing. */
function need(manager, method) {
  if (typeof manager.belief?.[method] !== 'function') throw new Unavailable(`memory.belief.${method} does not exist in this build`);
}

const factRef = (id) => ({ kind: 'fact', id });
const RULING = { kind: 'wrong', reason: 'benchmark' };

/** A tenant's upgrade finishes before its first correction, so one correction of a bystander waits for all of it. */
async function adopt(manager) {
  if (typeof manager.belief.correct !== 'function') return;
  const bystander = factRef(stored('SELECT min(id) FROM knowledge_memory WHERE retired_at IS NULL AND superseded_by_id IS NULL'));
  for (let batch = 0; batch < 100_000; batch += 1) {
    try {
      await manager.belief.correct(bystander, RULING);
      return;
    } catch (error) {
      if (!/AdoptionInProgress/.test(error.name)) throw error;
      send({ type: 'begin' });
      await manager.runMaintenance();
    }
  }
  throw new Error('adoption did not finish');
}

/** For a belief operation: check the build has it, then finish the upgrade untimed. */
const adopted = (method) => async (manager) => {
  need(manager, method);
  await adopt(manager);
};

const search = (kind) => () => sampleLoop(null, async (m, i) => {
  const result = await m.search(variedQuery[kind](i));
  return { results: result.knowledge.length };
}, { reads: true });

const OPS = {
  async cold_start() {
    send({ type: 'begin' });
    const manager = open();
    const opened = performance.now();
    const context = await manager.getContext(variedQuery.hit(config.index));
    const done = performance.now();
    send({ type: 'ready', importMs: imported - started, openMs: opened - imported, firstContextMs: done - opened, ...work?.(), ...size(context) });
    await manager.close();
  },
  get_context: () => sampleLoop(null, async (m, i) => size(await m.getContext(variedQuery.hit(i))), { reads: true }),
  search_hit: search('hit'),
  search_rare: search('rare'),
  search_miss: search('miss'),
  learn_fact: () => sampleLoop(null, async (m, i) => {
    await m.learnFact(`Benchmark fact ${i}: project atlas timeout setting is ${i} seconds.`, 'decision');
  }),
  process_turn: () => sampleLoop(null, async (m, i) => {
    await m.processTurn(i % 2 ? 'assistant' : 'user', `${TURN_TEXT}(turn ${i})`);
  }),
  async compaction() {
    // Refill with 40 turns (not timed), then time the forced compaction and its extraction.
    let before = 0;
    config.managerOptions = { autoCompact: false };
    await sampleLoop(
      async (m, i) => {
        await writeTurns(m, i);
        before = lastFactId();
      },
      async (m) => {
        const result = await m.forceCompact();
        if (!result) throw new Error('forceCompact returned null: nothing was compacted');
      },
      { after: () => ({ extracted: lastFactId() - before }) },
    );
  },
  maintenance: () => sampleLoop(null, async (m) => ({ report: reportCounts(await m.runMaintenance()) }), { samples: 1 }),
  // A different time for every sample, a second apart, so the work is the same but the question is not.
  facts_at_mid: () => sampleLoop(null, async (m, i) => ({ results: (await m.getFactsAt(MID - i)).facts.length }), { reads: true }),
  facts_at_early: () => sampleLoop(null, async (m, i) => ({ results: (await m.getFactsAt(config.meta.timeAtEvents3000 - i)).facts.length }), { reads: true }),
  context_at_mid: () => sampleLoop(null, async (m, i) => size(await m.temporal.getContextAt(MID - i, variedQuery.hit(i))), { reads: true }),
  snapshot: () => sampleLoop(null, async (m, i) => size((await m.temporal.captureSnapshot(variedQuery.hit(i))).context), { reads: true }),
  /** The forty turns that wait make the timed turn the one that compacts and extracts. */
  async turn_with_extraction() {
    const writer = open({ autoCompact: false });
    let before = 0;
    await sampleLoop(
      async (_, i) => {
        await writeTurns(writer, i);
        before = lastFactId();
      },
      async (m, i) => {
        await m.processTurn('user', `We decided the project must use timed${i}. This is a hard requirement.`);
      },
      {
        samples: 25,
        after: () => {
          const extracted = lastFactId() - before;
          if (!extracted) throw new Error('the turn extracted nothing');
          return { extracted };
        },
      },
    );
    await writer.close();
  },
  async adoption() {
    const version = () => stored('SELECT schema_version FROM schema_meta');
    const written = version();
    send({ type: 'begin' });
    work?.();
    const t0 = performance.now();
    const manager = open();
    need(manager, 'correct');
    if (version() === written) throw new Unavailable('the data already has this build\'s schema; pass --data-dist with an older build');
    await adopt(manager);
    const ms = performance.now() - t0;
    send({ type: 'sample', ms, ...work?.(), results: stored('SELECT count(*) FROM belief_node') });
    await manager.close();
  },
  why: () => sampleLoop(null, async (m, i) => {
    const explanation = await m.belief.why(factRef(1 + ((i * 7919) % config.meta.counts.facts)));
    return { results: explanation.sets.length };
  }, { setup: adopted('why') }),
  /** When did a fact from the middle of the history start to be believed? */
  bisect: () => sampleLoop(null, async (m) => {
    const ref = factRef(Math.ceil(config.meta.counts.facts / 2));
    const found = await m.belief.bisect({ good: { time: HISTORY_START }, bad: { time: NOW }, test: async (view) => (await view.standing(ref)) === null });
    return { results: found.probes };
  }, { setup: adopted('bisect') }),
  branch: () => sampleLoop(null, async (m) => {
    const view = await m.belief.branch();
    return { report: reportCounts(await view.correct(factRef(config.meta.rootId), RULING)) };
  }, { setup: adopted('branch') }),
  correct_dependents: () => sampleLoop(null, async (m) => ({
    report: reportCounts(await m.belief.correct(factRef(config.meta.rootId), RULING)),
  }), { setup: adopted('correct'), samples: 1 }),
  /** Read; or read, write and read again in the same process with the same arguments. */
  async fingerprint() {
    clock.freeze(NOW);
    const { id, kind, query, step } = config.query;
    const manager = open(step?.compact ? { autoCompact: false } : {});
    send({ type: 'begin' });
    try {
      let value = await ask(manager, kind, query);
      if (step) {
        send({ type: 'begin' });
        clock.freeze(NOW + 1);
        const wrote = await write(manager, step);
        send({ type: 'begin' });
        const after = await ask(manager, kind, query);
        value = { ids: { before: value.ids, after: after.ids }, text: digest([value.text, after.text, wrote]), tokens: after.tokens, ...wrote };
      }
      send({ type: 'sample', id, ok: true, value });
    } catch (error) {
      send({ type: 'sample', id, ok: false, error: String(error?.message ?? error).slice(0, 300) });
    }
    send({ type: 'begin' });
    await manager.close();
  },
};

try {
  await OPS[config.op]();
} catch (error) {
  send({ type: error instanceof Unavailable ? 'unavailable' : 'error', message: String(error?.message ?? error).slice(0, 300) });
}
send({ type: 'done', maxRssBytes: process.resourceUsage().maxRSS * 1024, rssBytes: process.memoryUsage().rss });
