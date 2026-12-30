/**
 * The memory systems under comparison, behind one interface:
 *
 *   exchange(e)        an ordinary conversation exchange happened
 *   correct(c, e)      the user corrected something: THE ONE PLACE corrections go
 *   maintain()         once a week
 *   startDay(index)    optional: a new working day begins
 *   recall(question)   { main }: text for the model, at most `budget` tokens;
 *                      null = not feasible. Further keys are other views of the
 *                      same recall, reported next to it and never instead of it.
 *
 * Every system sees the same exchanges at the same simulated times, and the same
 * token counter and budget are applied to whatever text comes back.
 */
import { pathToFileURL } from 'node:url';

import { describeCorrection } from './world.mjs';

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const SCOPE = { tenant_id: 'agent-life', system_id: 'assistant', workspace_id: 'office', scope_id: 'my-agent' };

/** A transcript line as the simple baselines show it. */
const line = (at, speaker, text) => `[${day(at)}] ${speaker}: ${text}`;

/** Cut whole lines from the end until the text fits. */
export function withinBudget(text, budget, countTokens) {
  if (countTokens(text) <= budget) return { text, cut: false };
  const lines = text.split('\n');
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (countTokens(lines.slice(0, middle).join('\n')) <= budget) low = middle;
    else high = middle - 1;
  }
  return { text: lines.slice(0, low).join('\n'), cut: true };
}

/** Items in the order given, up to the first one that no longer fits. */
function takeWhileItFits(items, show, budget, countTokens) {
  const chosen = [];
  let used = 0;
  for (const item of items) {
    used += countTokens(`${show(item)}\n`);
    if (used > budget) break;
    chosen.push(item);
  }
  return chosen;
}

/** The last lines that fit. */
const lastLines = (lines, budget, countTokens) => takeWhileItFits([...lines].reverse(), (x) => x, budget, countTokens).reverse().join('\n');

function transcriptSystem(recall) {
  const turns = [];
  const add = (e) => {
    turns.push({ at: e.at, speaker: e.speaker, text: e.user }, { at: e.at, speaker: 'assistant', text: e.assistant });
  };
  return {
    exchange: async (e) => add(e),
    // A transcript has no correction operation: the correction is one more message.
    correct: async (_correction, e) => add(e),
    maintain: async () => {},
    recall: async (question) => ({ main: await recall(turns, question) }),
    stats: async () => ({ turns: turns.length }),
    close: async () => {},
  };
}

function createNone() {
  return {
    exchange: async () => {},
    correct: async () => {},
    maintain: async () => {},
    recall: async () => ({ main: '' }),
    stats: async () => ({}),
    close: async () => {},
  };
}

function createRecent({ budget, countTokens }) {
  return transcriptSystem(async (turns) => lastLines(turns.map((t) => line(t.at, t.speaker, t.text)), budget, countTokens));
}

/**
 * The words that search engines commonly leave out of English queries: the usual
 * published list, not one made for these questions.
 */
export const STOPWORDS = new Set(
  `i me my myself we our ours ourselves you your yours yourself yourselves he him his himself she her hers herself it its itself
  they them their theirs themselves what which who whom this that these those am is are was were be been being have has had having
  do does did doing a an the and but if or because as until while of at by for with about against between into through during
  before after above below to from up down in out on off over under again further then once here there when where why how all any
  both each few more most other some such no nor not only own same so than too very s t can will just don should now`.split(/\s+/),
);

export const words = (text) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/**
 * Keyword search: the `count` messages that share the most words with the question,
 * rare words counting more, the latest first among equals; shown with dates, oldest
 * first. The agent's own replies are not searched. No model, embedding or summary.
 */
function createKeywords({ budget, countTokens, count }) {
  const messagesWith = new Map();
  let seen = 0;
  return transcriptSystem(async (turns, question) => {
    for (; seen < turns.length; seen += 1) {
      if (turns[seen].speaker === 'assistant') continue;
      for (const word of new Set(words(turns[seen].text))) {
        if (!messagesWith.has(word)) messagesWith.set(word, []);
        messagesWith.get(word).push(seen);
      }
    }
    const score = new Map();
    for (const word of new Set(words(question))) {
      const found = STOPWORDS.has(word) ? [] : (messagesWith.get(word) ?? []);
      for (const i of found) score.set(i, (score.get(i) ?? 0) + Math.log(1 + turns.length / 2 / found.length));
    }
    const show = (i) => line(turns[i].at, turns[i].speaker, turns[i].text);
    const best = [...score].sort((a, b) => b[1] - a[1] || b[0] - a[0]).slice(0, count).map(([i]) => i);
    // Out of room: the weakest match goes, not the latest message.
    const chosen = takeWhileItFits(best, show, budget, countTokens);
    return chosen.sort((a, b) => a - b).map(show).join('\n');
  });
}

/** The whole transcript or nothing. */
function createFull({ window, countTokens }) {
  let used = 0;
  let seen = 0;
  const lines = [];
  return transcriptSystem(async (turns) => {
    for (; seen < turns.length; seen += 1) {
      const text = line(turns[seen].at, turns[seen].speaker, turns[seen].text);
      used += countTokens(`${text}\n`);
      lines.push(text);
    }
    return used <= window ? lines.join('\n') : null;
  });
}

/**
 * Similarity over every turn with memory-layer's own local embedding.
 * `dated: false` is the naive form: the passages in order of similarity, no dates.
 * `dated: true` returns the same passages with their dates, oldest first.
 */
function createVectors({ budget, countTokens, embed, dated }) {
  const vectors = [];
  return transcriptSystem(async (turns, question) => {
    while (vectors.length < turns.length) vectors.push((await embed([turns[vectors.length].text]))[0]);
    const [query] = await embed([question]);
    const scored = vectors.map((vector, i) => {
      let similarity = 0;
      for (let d = 0; d < vector.length; d += 1) similarity += vector[d] * query[d];
      return { i, similarity };
    });
    scored.sort((a, b) => b.similarity - a.similarity || a.i - b.i);
    const show = ({ i }) => (dated ? line(turns[i].at, turns[i].speaker, turns[i].text) : `${turns[i].speaker}: ${turns[i].text}`);
    const chosen = takeWhileItFits(scored, show, budget, countTokens);
    if (dated) chosen.sort((a, b) => a.i - b.i);
    return chosen.map(show).join('\n');
  });
}

/**
 * How a host can apply a correction to memory-layer. 5.1.0 has no such operation,
 * so today's behavior is `conversation`: the user says it, like anything else.
 * `--correction ./my-module.mjs` plugs in another: its default export receives
 * (memory, correction, { exchange, library }) after nothing else has happened.
 */
export const CORRECTIONS = {
  conversation: async (_memory, _correction, { exchange }) => exchange(),
  learn_fact: async (memory, correction, { exchange }) => {
    await exchange();
    await memory.learnFact(correction.rightStatement, correction.subject === null ? 'preference' : 'reference');
  },
};

export async function resolveCorrection(name) {
  if (CORRECTIONS[name]) return CORRECTIONS[name];
  return (await import(pathToFileURL(name).href)).default;
}

/**
 * What a host can hand its model after one `getContext()` call.
 *
 * `getContext()` returns the formatted memory and, in `activeTurns`, the turns that
 * have not been compacted yet, and charges both to the token budget.
 * `formatContextForPrompt()` prints only the first.
 *
 *   main            both, as the LangChain bridge (`history` and `context`) and the
 *                   middleware (live messages and memory) do
 *   memory_text     the formatted memory alone, which is all that
 *                   `runtime.beforeModelCall()` puts in `prompt` and `messages`
 *   returned_turns  the turns alone: a control. What `main` scores above this is what
 *                   the stored facts and summaries add.
 *
 * The turns are written like every other transcript line here. They are kept first
 * when both do not fit, because a host always sends the live conversation.
 */
export function viewsOfContext(memoryText, activeTurns, budget, countTokens) {
  const inOrder = [...activeTurns].sort((a, b) => a.created_at - b.created_at || a.id - b.id);
  const turns = lastLines(inOrder.map((t) => line(t.created_at * 1000, t.role === 'assistant' ? 'assistant' : t.actor, t.content)), budget, countTokens);
  const whole = withinBudget(memoryText, budget, countTokens);
  const both = turns === '' ? whole : withinBudget(`${turns}\n${memoryText}`, budget, countTokens);
  return { views: { main: both.text, memory_text: whole.text, returned_turns: turns }, cut: both.cut };
}

function createMemoryLayer({ library, budget, countTokens, options, show, sessions, correction }) {
  const { createMemory, createMemoryRuntime, formatContextForPrompt, createSQLiteAdapterWithEmbeddings } = library;
  const adapter = createSQLiteAdapterWithEmbeddings(':memory:');
  const policies = { ...options.policies, context: { ...options.policies?.context, tokenBudget: budget } };
  const open = (sessionId) =>
    createMemory({ ...options, policies, adapter, embeddingAdapter: adapter.embeddings, scope: SCOPE, sessionId, closeAdapter: false });
  let memory = open(sessions === 'daily' ? 'session-0' : 'life');
  let compactions = 0;
  let budgetCuts = 0;

  async function exchange(e) {
    // The documented loop: context before the model call, the exchange after it.
    await memory.getContext(e.user);
    const { compactionResult } = await memory.processExchange(e.user, e.assistant, { user: e.speaker });
    if (compactionResult) compactions += 1;
  }

  return {
    /** A process that restarts every day has a new session id before anything is asked. */
    startDay: (index) => {
      if (sessions === 'daily') memory = open(`session-${index}`);
    },
    exchange,
    correct: (c, e) => correction(memory, c, { exchange: () => exchange(e), library }),
    maintain: async () => {
      await memory.runMaintenance();
    },
    recall: async (question) => {
      let context;
      let text;
      if (show.runtime) ({ context, prompt: text } = await createMemoryRuntime(memory, { format: show.format }).beforeModelCall(question));
      else {
        context = await memory.getContext(question);
        text = formatContextForPrompt(context, show.format);
      }
      const { views, cut } = viewsOfContext(text, context.activeTurns, budget, countTokens);
      if (cut) budgetCuts += 1;
      return views;
    },
    compactions: () => compactions,
    stats: async () => {
      const facts = adapter.getActiveKnowledgeMemory(SCOPE);
      return {
        activeFacts: facts.length,
        trustedFacts: facts.filter((f) => f.knowledge_state === 'trusted').length,
        compactions,
        budgetCuts,
      };
    },
    /** Everything stored, to check that no record carries real time. */
    records: () => [...adapter.getActiveKnowledgeMemory(SCOPE), ...adapter.getActiveTurns(SCOPE)],
    close: async () => adapter.close(),
  };
}

const EVERYTHING = { format: { includeProvisionalKnowledge: true, includeDisputedKnowledge: true } };

const VIEWS = { memory_text: 'memory text only', returned_turns: 'returned turns only' };

/**
 * `memory_layer_default`: the README's persistent setup and nothing else.
 * `memory_layer_best`: chosen on development seeds among the documented offline
 * presets and quality modes; see "Choosing the best setting" in the README.
 */
export const SYSTEMS = {
  none: { label: 'no memory', create: createNone },
  recent: { label: 'most recent turns', create: createRecent },
  keywords: { label: 'keyword search, 10 messages', create: (o) => createKeywords({ ...o, count: 10 }) },
  keywords_full: { label: 'keyword search, same budget', create: (o) => createKeywords({ ...o, count: Infinity }) },
  vectors: { label: 'naive vectors', create: (o) => createVectors({ ...o, dated: false }) },
  vectors_dated: { label: 'vectors, dates shown', create: (o) => createVectors({ ...o, dated: true }) },
  full: { label: 'full history, same budget', create: (o) => createFull({ ...o, window: o.budget }) },
  full_200k: { label: 'full history, 200k window', create: (o) => createFull({ ...o, window: 200_000 }), outsideBudget: true },
  memory_layer_default: {
    label: 'memory-layer defaults',
    views: VIEWS,
    create: (o) => createMemoryLayer({ ...o, options: {}, show: {}, sessions: 'thread' }),
  },
  memory_layer_best: {
    label: 'memory-layer best offline',
    views: VIEWS,
    create: (o) => createMemoryLayer({ ...o, options: { preset: 'autonomous_agent', qualityMode: 'high_fidelity_memory' }, show: EVERYTHING, sessions: 'thread' }),
  },
};

/** Any documented combination, for `run.mjs settings`. */
export function createVariant({ preset, qualityMode, sessions, provisional, runtime }, o) {
  return createMemoryLayer({
    ...o,
    options: { ...(preset && { preset }), ...(qualityMode && { qualityMode }) },
    show: { runtime, format: provisional ? EVERYTHING.format : undefined },
    sessions,
  });
}

/** Feed one exchange, sending corrections through the system's one correction function. */
export async function live(system, exchange) {
  if (exchange.event?.kind === 'correct') await system.correct(describeCorrection(exchange), exchange);
  else await system.exchange(exchange);
}
