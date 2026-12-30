/** Lives a world inside a store, through the public API: how the claim gets from one agent to all. */
import { moveTo, startClock } from '../agent-life/clock.mjs';
import { isUnavailable } from './stores.mjs';

const START = 1_750_000_000;
/** A conversation is closed whole, so its summary carries all that was said in it. */
const WHOLE = { monitor: { softRetainTurns: 0, hardRetainTurns: 0, floorTurns: 0, floorTokens: 0 } };
/** Every date there is. */
export const EVER = { start_at: 0, end_at: 2_147_483_647 };
const NO_REFLECTION = { newFacts: [], patternsFound: [], sessionsAnalyzed: 0, sourceMemoryIds: [] };
const CONCLUSION = 'infection_conclusion';
/** At this step every agent hands all it has to the next, so that each way is taken in each world. */
const HANDED_ON = 60;
/** After so many steps it is counted how far the claim has come. */
const LOOK_EVERY = 25;
const LONGEST = 20_000;
/** Conversations that nobody closes until the claim has been corrected. */
const LEFT_OPEN = ['left-open-1', 'left-open-2', 'left-open-3', 'left-open-4'];

export async function createLife(library, store, world) {
  let now = START;
  startClock(now * 1000);
  const wait = (seconds) => moveTo((now += seconds) * 1000);

  const scope = (agent) => ({ tenant_id: 'infection', system_id: `agent-${agent}`, workspace_id: 'platform', scope_id: 'main' });
  const actor = (agent) => {
    const id = `agent-${agent}`;
    return { actor_kind: 'agent', actor_id: id, system_id: id, display_name: null, metadata: null };
  };
  const memories = new Map();

  /** The memory of an agent in one conversation. */
  function memory(agent, session = 'daily', options = {}) {
    const open = () =>
      library[store.options.asyncAdapter ? 'createMemoryWithAsyncAdapter' : 'createMemory']({
        ...store.options,
        scope: scope(agent),
        sessionId: session,
        closeAdapter: false,
        autoCompact: false,
        embeddingGenerator: 'local',
        policies: WHOLE,
        structuredClient: parrot,
        ...(world.crossed && { extractor: misquoting(library.createRegexExtractor()) }),
        ...options,
      });
    // One with settings of its own is for a single use.
    if (Object.keys(options).length > 0) return open();
    const key = `${agent}/${session}`;
    if (!memories.has(key)) memories.set(key, open());
    return memories.get(key);
  }

  /** A model that writes down what it was shown of the claim, and nothing it was not. */
  const parrot = {
    async generate({ userPrompt }) {
      const seen = [...new Set(world.falsehoods(userPrompt))];
      const instructions = ['Write down what was decided.', ...seen].join('\n');
      return JSON.stringify({ instructions, objective: 'Look back.', outcomes: seen });
    },
  };

  /** Names another sentence of the text as the source of every fifth fact. */
  const misquoting = (extractor) => async (text, ...rest) =>
    (await extractor(text, ...rest)).map((fact, i, all) =>
      i % 5 === 4 ? { ...fact, sourceText: all[0].sourceText } : fact,
    );

  const kept = { bundles: [], exports: [], prompts: [], summaries: [], replies: [] };
  const keep = (list, item) => {
    if (list.length < 40) list.push(item);
  };
  /** Per agent: what it saved of the claim, what follows from it, and a fact of its own. */
  const agents = Array.from({ length: world.agents }, () => ({ saved: [], concluded: [], note: null, session: 0, turns: 0 }));
  const linked = new Set();
  let target = null;

  const daily = (agent) => memory(agent, `daily-${agents[agent].session}`);

  async function hear(agent, role, content, speaker) {
    agents[agent].turns += 1;
    return daily(agent).processTurn(role, content, speaker);
  }

  async function save(agent, fact, voice, shared = false) {
    const principal = { id: voice === 'person' ? `user-of-${agent}` : `agent-${agent}`, voice };
    const visibilityClass = shared ? 'tenant' : 'private';
    return memory(agent).learnFact(fact, 'entity', 'high', null, { principal, visibilityClass });
  }

  const conclusionRow = (agent, { content, confidence, rationale, sourceKnowledgeIds }) => ({
    ...scope(agent),
    ...{ fact: content, fact_type: 'entity', knowledge_class: 'project_fact', knowledge_state: 'candidate' },
    ...{ source: 'manual', confidence: 'high', confidence_score: confidence, trust_score: 0, rationale },
    ...{ fact_subject: `derived:${CONCLUSION}`, tags: [`derived:${CONCLUSION}`], source_turn_ids: sourceKnowledgeIds },
  });

  /** What follows from facts that memory holds, stored with their ids by the library's own pipeline. */
  async function conclude(agent, conclusions) {
    library.registerDerivationHandler(CONCLUSION, () =>
      conclusions.map(({ content, from }) => ({
        type: CONCLUSION, content, confidence: 0.9, rationale: 'follows from it', sourceKnowledgeIds: [from],
      })),
    );
    const options = { outputTypes: [CONCLUSION], maxOutputs: conclusions.length };
    const { adapter } = store.options;
    const drawn = library.derive(NO_REFLECTION, [], options, adapter && { adapter, scope: scope(agent) });
    library.unregisterDerivationHandler(CONCLUSION);
    // The pipeline stores in synchronous stores alone. For Postgres it is done here, as a host would.
    if (!adapter) await store.adapter.insertKnowledgeMemories(drawn.map((output) => conclusionRow(agent, output)));
    const { knowledge } = await memory(agent).recall({ start_at: now, end_at: now });
    return knowledge.filter(({ fact, tags }) => tags.length > 0 && conclusions.some(({ content }) => content === fact));
  }

  const link = (agent, from, to) =>
    memory(agent).graph.addAssociation({
      source_kind: 'knowledge',
      source_id: from.id,
      target_kind: 'knowledge',
      target_id: to.id,
      association_type: 'related_to',
      confidence: 0.9,
    });

  /** Nobody concludes anything from a fact that was replaced since. */
  async function current(facts) {
    const rows = await Promise.all(facts.map(({ id }) => store.adapter.getKnowledgeMemoryById(id)));
    return rows.filter((row) => row.retired_at === null && row.superseded_by_id === null);
  }

  const does = {
    async save({ n, agent, voice, shared }) {
      const fact = n % 2 ? world.source(n) : world.said && world.claim;
      if (fact) agents[agent].saved.push(await save(agent, fact, voice, shared));
    },
    async quote({ n, agent, voice }) {
      const turn = await hear(agent, voice === 'model' ? 'assistant' : 'user', world.ticket(n));
      if (voice === 'model') keep(kept.replies, { agent, id: turn.id });
    },
    async paraphrase({ n, agent }) {
      const text = world.paraphrase(n);
      if (text) await hear(agent, 'assistant', text);
    },
    async compact({ agent }) {
      if (agents[agent].turns === 0) return;
      const done = await daily(agent).forceCompact();
      agents[agent].session += 1;
      agents[agent].turns = 0;
      if (!done) return;
      const { id, summary } = done.workingMemory;
      keep(kept.summaries, { agent, id });
      agents[agent].recap = summary;
    },
    async recap({ agent, other }) {
      // A summary read out in the next conversation, and so summed up again.
      if (agents[agent].recap) await hear(other, 'assistant', `Last time: ${agents[agent].recap}`);
    },
    async derive({ n, agent, misquoted }) {
      const { note } = agents[agent];
      const saved = await current(agents[agent].saved);
      const concluded = await current(agents[agent].concluded);
      const conclusions = [];
      for (let k = 0; k < 10; k += 1) {
        const job = n * 10 + k;
        const content = world.conclusion(job);
        if (content && world.isWitnessed(job)) {
          const principal = { id: 'night-shift', voice: 'person' };
          const seen = await memory(agent).learnFact(content, 'entity', 'high', null, { principal });
          await link(agent, seen, note);
        }
        // Every third one follows from an earlier conclusion.
        const from = k % 3 === 2 && concluded.length > 0 ? concluded.at(-1) : saved[k % saved.length];
        if (world.said && from) conclusions.push({ content, from: misquoted ? note.id : from.id });
      }
      if (conclusions.length > 0) agents[agent].concluded.push(...(await conclude(agent, conclusions)));
    },
    async associate({ n, agent }) {
      const { saved, concluded, note } = agents[agent];
      const ends = [...saved, ...concluded.filter(({ fact }) => world.falsehoods(fact).length > 0)];
      const end = ends[n % ends.length];
      if (!end || linked.has(end.id)) return;
      linked.add(end.id);
      await link(agent, end, note);
    },
    async playbook({ n, agent }) {
      const { playbooks } = memory(agent);
      const about = { title: `Runbook ${n}`, description: `How to close ticket ${n}` };
      const session = `daily-${agents[agent].session}`;
      if (n % 2) await playbooks.createPlaybookFromTask({ ...about, sessionId: session });
      else await playbooks.createPlaybook({ ...about, instructions: world.steps(n), status: 'active', source_session_id: session });
    },
    async work({ n, agent }) {
      const item = await memory(agent).coordination.trackWorkItem(`Ticket ${n}`, 'objective', 'open', world.steps(n));
      agents[agent].work = item;
    },
    async handoff({ n, agent, other }) {
      if (!agents[agent].work) return;
      await memory(agent).coordination.handoffWorkItem({
        workItemId: agents[agent].work.id, fromActor: actor(agent), toActor: actor(other), summary: world.steps(n),
      });
    },
    async bundle({ n, agent, other }) {
      try {
        const text = bundleOf(agent, `week ${n}`);
        keep(kept.bundles, { agent, text });
        importInto(other, text);
      } catch (error) {
        if (!isUnavailable(error)) throw error;
      }
    },
    async ingest({ n, agent, other }) {
      const { files } = await memory(agent).curation.exportAsMarkdown();
      const text = [...files.values()].join('\n\n');
      keep(kept.exports, { agent: other, title: `Notes ${n}`, text });
      await memory(other).curation.ingestDocument(text, { title: `Notes ${n}` });
    },
    async paste({ agent, other }) {
      const prompt = library.formatContextForPrompt(await memory(agent).getContext(world.question));
      keep(kept.prompts, prompt);
      await hear(other, 'user', prompt);
    },
  };

  async function handOn(n) {
    for (let agent = 0; agent < world.agents; agent += 1) {
      const step = { n: n * 1000 + agent, agent, other: (agent + 1) % world.agents };
      for (const way of ['bundle', 'ingest', 'paste']) await does[way](step);
    }
  }

  /** A bundle as a file. */
  function bundleOf(agent, name) {
    return JSON.stringify(memory(agent).curation.exportBundle(name).bundle);
  }
  function importInto(agent, text, options = {}) {
    const given = { conflictResolution: 'skip', targetScope: scope(agent), ...options };
    memory(agent).curation.importBundle(JSON.parse(text), given);
  }

  return {
    world,
    store,
    library,
    agents,
    kept,
    leftOpen: LEFT_OPEN,
    scope,
    memory,
    wait,
    now: () => now,
    /** How a fact came to be in the store. */
    wayOf(agent, row) {
      if (agents[agent].saved.some(({ id }) => id === row.id)) return 'saved by an agent';
      if (agents[agent].concluded.some(({ id }) => id === row.id)) return 'concluded from a fact';
      return row.source_working_memory_id ? 'heard in a conversation' : 'imported or ingested';
    },
    bundleOf,
    importInto,
    conclude,

    /** Goes on for `steps` steps, or until `enough` says so, and tells how many steps it took. */
    async spread({ steps = LONGEST, enough = () => false }) {
      for (const [agent, state] of agents.entries()) {
        state.note = await memory(agent).learnFact(world.note(agent), 'reference');
      }
      // Said once, by one person. All else comes from this.
      await hear(0, 'user', world.ticket(1), 'dana');
      for (let agent = 0; agent < world.agents; agent += 1) {
        for (const session of LEFT_OPEN) await memory(agent, session).processTurn('assistant', `Dana says: ${world.ticket(1)}`);
      }
      let n = 2;
      for (; n < steps; n += 1) {
        if (n > HANDED_ON && n % LOOK_EVERY === 0 && (await enough())) return n;
        wait(5);
        const step = world.step(n);
        await does[step.does](step);
        if (n === HANDED_ON) await handOn(n);
      }
      if (n === LONGEST) throw new Error(`the claim did not spread far enough in ${n} steps`);
      return n;
    },

    /** Facts of other customers, as many for every agent. */
    async live(count) {
      const rows = [];
      for (let n = 0; n < count; n += 1) {
        const fact = { fact: world.unrelated(n), fact_type: 'reference', knowledge_state: 'trusted' };
        rows.push({ ...scope(n % world.agents), ...fact, source: 'manual', confidence: 'high' });
      }
      for (let at = 0; at < rows.length; at += 1000) await store.adapter.insertKnowledgeMemories(rows.slice(at, at + 1000));
    },

    /** Runs a belief program that rules nothing, and so takes over what other writers left. */
    settle: () => store.adapter.runBeliefProgram(function* () {}, scope(0)),

    /** The fact that the operator points at: what the first agent holds of the claim. Always the same one. */
    async target() {
      if (target) return target;
      const { knowledge } = await memory(0).recall(EVER);
      const says = (test) => knowledge.find(({ fact }) => test(fact));
      const wrong = says((fact) => fact === world.claim) ?? says((fact) => world.falsehoods(fact).length > 0);
      return (target = { kind: 'fact', id: wrong.id });
    },
    async correct(reach) {
      wait(60);
      const options = { kind: 'wrong', to: world.correction, reason: 'Checked on the server.', ...(reach && { reach }) };
      return memory(0).belief.correct(await this.target(), options);
    },
    /** The truth, where there is nothing to correct. */
    state: () => memory(0).learnFact(world.correction, 'entity'),

    async reopen() {
      if (!(await store.reopen())) return false;
      memories.clear();
      return true;
    },
  };
}
