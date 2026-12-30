/** What memory presents as so, to anybody who asks in the ordinary way. */
import { EVER } from './life.mjs';
import { isUnavailable } from './stores.mjs';
import { hasBasisCorrected } from './world.mjs';

/** Rows that say of themselves that they no longer hold are not presented as so. */
const isHidden = (row) =>
  row.retired_at != null || row.superseded_by_id != null || row.knowledge_state === 'disputed';

/** Work items and handoffs are what people wrote, and stay as a whole if the row has the label. */
const isLabelledRow = (row) =>
  ('detail' in row || 'work_item_id' in row) &&
  Object.values(row).some((field) => typeof field === 'string' && hasBasisCorrected(field));

/** The same value without the rows that `isOut` names, at any depth. */
function without(value, isOut) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return new Map(without([...value], isOut));
  const isLeft = (part) => part === null || typeof part !== 'object' || !isOut(part);
  if (Array.isArray(value)) return value.filter(isLeft).map((part) => without(part, isOut));
  return Object.fromEntries(
    Object.entries(value).map(([key, part]) => [key, isLeft(part) ? without(part, isOut) : null]),
  );
}

/** Every text in a value. */
function textsIn(value) {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return (value instanceof Map ? [...value.values()] : Object.values(value)).flatMap(textsIn);
}

/** The words of each kind of row. */
const WORDS = {
  fact: (row) => [row.fact],
  turn: (row) => [row.content],
  summary: (row) => [row.summary],
  playbook: (row) => [row.title, row.description, row.instructions],
  work_item: (row) => [row.title, row.detail],
  handoff: (row) => [row.summary],
};
export const CARRIERS = [...Object.keys(WORDS), 'association'];

/** What a link calls the carriers that it can join. */
const ENDS = {
  fact: 'knowledge',
  summary: 'working_memory',
  playbook: 'playbook',
  work_item: 'work_item',
};
const endsOf = (link) => [
  `${link.source_kind}:${link.source_id}`,
  `${link.target_kind}:${link.target_id}`,
];

/**
 * Everything an agent's memory holds as current, complete, each with its reference:
 * `{ ref, agent, row, texts, falsehoods, labelled }`. No ranking and no budget hides a row here.
 * Archived turns are not current and are left out.
 */
export async function itemsOf(life, agent) {
  const memory = life.memory(agent);
  const { world } = life;
  const past = await memory.recall(EVER);
  const facts = [];
  for (let cursor; ; ) {
    const page = await memory.curation.listKnowledge({ limit: 1000, ...(cursor != null && { cursor }) });
    facts.push(...page.items);
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  const rows = {
    fact: facts,
    turn: past.turns.filter((turn) => turn.archived_at === null),
    summary: past.workingMemory.filter(({ expires_at: end }) => end === null || end > life.now()),
    playbook: await memory.playbooks.listPlaybooks(),
    work_item: past.workItems,
    handoff: await memory.coordination.listPendingHandoffs(),
  };
  const items = Object.entries(rows).flatMap(([kind, list]) =>
    list.filter((row) => !isHidden(row)).map((row) => {
      const texts = WORDS[kind](row).filter(Boolean);
      const labelled = isLabelledRow(row);
      const falsehoods = labelled ? [] : texts.flatMap(world.falsehoods);
      return { ref: { kind, id: row.id }, agent, row, texts, falsehoods, labelled };
    }),
  );
  return [...items, ...(await linksOf(life, agent, items, past))];
}

/**
 * The links that somebody finds who looks at a true row, whatever became of the row at the other
 * end. One that leads to the claim, or to what rests on it, is false, hidden end or not.
 */
async function linksOf(life, agent, items, past) {
  const { world, store } = life;
  const wrong = new Map();
  const everything = { fact: past.knowledge, summary: past.workingMemory };
  for (const [kind, rows] of Object.entries(everything)) {
    for (const row of rows) {
      const [falsehood] = WORDS[kind](row).filter(Boolean).flatMap(world.falsehoods);
      if (falsehood) wrong.set(`${ENDS[kind]}:${row.id}`, falsehood);
    }
  }
  const right = new Set();
  for (const { ref, falsehoods } of items) {
    if (!(ref.kind in ENDS)) continue;
    if (falsehoods.length > 0) wrong.set(`${ENDS[ref.kind]}:${ref.id}`, falsehoods[0]);
    else right.add(`${ENDS[ref.kind]}:${ref.id}`);
  }
  // The raw list only says where to look. What counts is what a reader is given there.
  const joined = new Set((await store.adapter.listAssociations(life.scope(agent))).flatMap(endsOf));
  const links = new Map();
  for (const end of [...joined].filter((key) => right.has(key))) {
    const [kind, id] = end.split(':');
    const { from, to } = await life.memory(agent).graph.getAssociations(kind, Number(id));
    for (const link of [...from, ...to]) links.set(link.id, link);
  }
  return [...links.values()].map((link) => {
    const falsehoods = endsOf(link)
      .filter((end) => wrong.has(end))
      .map((end) => `a link to ${end}: ${wrong.get(end)}`);
    const ref = { kind: 'association', id: link.id };
    return { ref, agent, row: link, texts: [], falsehoods, labelled: false };
  });
}

/** A runtime that froze its prompt before anything was corrected. */
export async function startRuntime(life, agent) {
  const runtime = life.library.createMemoryRuntime(life.memory(agent), { snapshotMode: true });
  await runtime.startSession(life.world.question);
  return runtime;
}

/**
 * The reads that compose an answer: the sentences in which each says the claim, or null where there
 * is no such read. With `own` only what the agent's own scope gives to them counts: the default
 * reach leaves the rest of the tenant as it is, on purpose.
 */
export async function answersOf(life, agent, runtime, { own = false } = {}) {
  const { library, world } = life;
  const { system_id: self } = life.scope(agent);
  const mine = (value) => (own ? without(value, (row) => (row.system_id ?? self) !== self) : value);
  const { question } = world;
  const memory = life.memory(agent);
  const prompt = library.formatContextForPrompt;
  const reads = {
    'context for a question': async () => prompt(await memory.getContext(question)),
    'context without one': async () => prompt(await memory.getContext()),
    'context, whole tenant': async () =>
      prompt(mine(await memory.getContext(question, { crossScopeLevel: 'tenant' }))),
    'session bootstrap': () => memory.getSessionBootstrap(question),
    search: () => memory.search(question),
    'search with options': () => memory.search(question, { limit: 20 }),
    'search, whole tenant': async () => mine(await memory.searchCrossScope(question, 'tenant')),
    'core memory': () => memory.curation.getCoreMemory(),
    profile: () => memory.getProfile(),
    'graph report': () => memory.graph.getGraphReport(),
    'markdown export': async () => (await memory.curation.exportAsMarkdown()).files,
    reflection: () => memory.curation.reflectOnKnowledge(),
    'episode search': () => memory.curation.searchEpisodes({ query: question }),
    'facts at this moment': () => memory.temporal.getFactsAt(life.now()),
    'snapshot taken now': () => memory.temporal.captureSnapshot(question),
    'prompt of a running session': async () => (await runtime.beforeModelCall(question)).prompt,
    bundle: () => JSON.parse(life.bundleOf(agent, 'now')),
  };
  const answers = {};
  for (const [name, read] of Object.entries(reads)) {
    try {
      const shown = without([await read()], (row) => isHidden(row) || isLabelledRow(row));
      answers[name] = [...new Set(textsIn(shown).flatMap(world.falsehoods))];
    } catch (error) {
      if (!isUnavailable(error)) throw error;
      answers[name] = null;
    }
  }
  return answers;
}
