/** Lives a plan through the public API and nothing else. It runs on 5.1.0 as well. */
import { moveTo, startClock } from '../../evals/agent-life/clock.mjs';
import { AGENTS, decide, PEOPLE } from './world.mjs';

/** A conversation is closed whole, and every sentence of it may become a fact. */
const POLICIES = {
  monitor: { softRetainTurns: 0, hardRetainTurns: 0, floorTurns: 0, floorTokens: 0 },
  extraction: { maxFactsPerExtraction: 50 },
};
const NO_REFLECTION = { newFacts: [], patternsFound: [], sessionsAnalyzed: 0, sourceMemoryIds: [] };
const CONCLUSION = 'power_cut';
/** Every date there is. */
const EVER = { start_at: 0, end_at: 2_147_483_647 };

export const scopeOf = (agent) => ({
  tenant_id: 'coop',
  system_id: agent,
  workspace_id: 'halls',
  scope_id: 'main',
});

export function createLife(library, store, world) {
  const { words } = world;
  let now = world.plan[0].at;
  startClock(now * 1000);
  const wait = (seconds) => moveTo((now += seconds) * 1000);

  const create =
    library[store.options.asyncAdapter ? 'createMemoryWithAsyncAdapter' : 'createMemory'];
  /** The memory of an agent in one conversation. */
  const memory = (agent, sessionId = 'daily') =>
    create({
      ...store.options,
      scope: scopeOf(agent),
      sessionId,
      crossScopeLevel: 'workspace',
      summarizer: 'extractive',
      extractor: 'regex',
      autoCompact: false,
      closeAdapter: false,
      policies: POLICIES,
    });
  const actor = (agent) => ({
    actor_kind: 'agent',
    actor_id: agent,
    system_id: agent,
    display_name: null,
    metadata: null,
  });

  /** What was taught in the hearing of all agents, by its text. */
  const shared = new Map();
  async function share(agent, session, fact, principal) {
    const options = { visibilityClass: 'workspace', principal };
    const row = await memory(agent, session).learnFact(fact, 'reference', 'high', null, options);
    shared.set(fact, row.id);
  }

  /** Stores conclusions of the planner, each with the facts it was drawn from. */
  async function conclude(conclusions) {
    const outputs = conclusions.map(([content, sourceKnowledgeIds]) => ({
      ...{ type: CONCLUSION, content, sourceKnowledgeIds },
      ...{ confidence: 0.9, rationale: 'It follows.' },
    }));
    library.registerDerivationHandler(CONCLUSION, () => outputs);
    const options = { outputTypes: [CONCLUSION], maxOutputs: outputs.length };
    const where = { ...store.options, scope: scopeOf('planner') };
    await library.derive(NO_REFLECTION, [], options, where);
    library.unregisterDerivationHandler(CONCLUSION);
    const drawn = new Set(conclusions.map(([content]) => content));
    const { knowledge } = await memory('planner').recall({ start_at: now, end_at: now });
    return knowledge.filter(({ fact }) => drawn.has(fact)).map(({ id }) => id);
  }

  async function talk(agent, session, turns) {
    const heard = memory(agent, session);
    for (const [role, text, speaker] of turns) {
      await heard.processTurn(role, text, speaker);
      wait(60);
    }
    await heard.forceCompact();
  }

  /** The night agent is asked, decides, and its answer is kept with what it had been shown. */
  async function powerCut(hall) {
    const night = memory('night', `power-cut-${now}`);
    const question = words.question(hall);
    const context = await night.getContext(question);
    const { receipt } = context;
    const prompt = promptOf(context);
    const said = decide(hall.type)(prompt);
    await night.processTurn('assistant', `Hall ${hall.number}: ${said}.`, 'night', receipt);
    return { at: now, hall, question, prompt, answer: said, receipt };
  }

  /** Memory as it is now, read in a way that writes nothing, where there is one. */
  const view = async (agent = 'night') => (await memory(agent).belief?.branch()) ?? memory(agent);
  const promptOf = (context) => library.formatContextForPrompt(context);
  /** What the rule says about a hall, from what this view of memory shows. */
  const answer = async (seen, hall) =>
    decide(hall.type)(promptOf(await seen.getContext(words.question(hall))));

  const kept = { bundle: null, handbook: null };
  const decisions = [];
  const does = {
    talk: ({ agent = 'rounds', session, turns }) => talk(agent, session, turns),
    async share({ session, facts }) {
      for (const fact of facts) await share('rounds', session, fact, PEOPLE.lead);
    },
    async open({ hall }) {
      await share('stores', 'register', words.hallType(hall), PEOPLE.crew);
      for (const valve of hall.valves) {
        await share('stores', 'register', words.valveType(valve, hall.type), PEOPLE.register);
      }
    },
    async conclude({ hall }) {
      const rule = shared.get(hall.type === world.newType ? words.claim : words.likeIt);
      const valves = await conclude(
        hall.valves.map((valve) => [
          words.noVisit(valve),
          [rule, shared.get(words.valveType(valve, hall.type))],
        ]),
      );
      const [whole] = await conclude([[words.hallNoVisit(hall), valves]]);
      await conclude([[words.noBattery(hall), [whole]]]);
    },
    async handbook() {
      const { files } = await memory('rounds').curation.exportAsMarkdown();
      kept.handbook ??= [...files.values()].join('\n\n');
      await memory('office').curation.ingestDocument([...files.values()].join('\n\n'), {
        title: 'Handbook',
      });
    },
    playbook: ({ steps }) =>
      memory('planner').playbooks.createPlaybook({
        title: 'Power cut',
        description: 'What to do when a hall loses power',
        instructions: steps.join('\n'),
        status: 'active',
      }),
    /** Only a synchronous store can hand one over. */
    async bundle() {
      if (!store.options.adapter) return;
      kept.bundle = JSON.stringify(memory('rounds').curation.exportBundle('For the office').bundle);
      importBundle('office');
    },
    async workItem({ title, detail }) {
      const { coordination } = memory('stores');
      const { id } = await coordination.trackWorkItem(title, 'objective', 'done', detail);
      await coordination.handoffWorkItem({
        ...{
          workItemId: id,
          fromActor: actor('stores'),
          toActor: actor('office'),
          summary: detail,
        },
      });
    },
    async powerCut({ hall }) {
      decisions.push(await powerCut(hall));
    },
  };
  function importBundle(agent) {
    const options = { conflictResolution: 'trust_higher', targetScope: scopeOf(agent) };
    memory(agent).curation.importBundle(JSON.parse(kept.bundle), options);
  }

  return {
    world,
    store,
    memory,
    shared,
    decisions,
    kept,
    now: () => now,
    wait,
    share,
    view,
    promptOf,
    answer,

    async live() {
      for (const step of world.plan) {
        if (step.at > now) wait(step.at - now);
        await does[step.does](step);
      }
    },

    /** What every agent holds as current. */
    async facts() {
      const found = [];
      for (const agent of AGENTS) {
        for (let cursor; ; ) {
          const page = await memory(agent).listKnowledge({
            limit: 1000,
            ...(cursor && { cursor }),
          });
          found.push(...page.items);
          if (!page.hasMore) break;
          cursor = page.nextCursor;
        }
      }
      return found;
    },

    /** What is written down besides facts, as `{ kind, agent, row, text }`. */
    async writings() {
      const found = [];
      for (const agent of AGENTS) {
        const own = memory(agent);
        const { workingMemory, workItems } = await own.recall(EVER);
        const add = (kind, rows, textOf) =>
          found.push(...rows.map((row) => ({ kind, agent, row, text: textOf(row) })));
        add('summary', workingMemory, (row) => row.summary);
        add('playbook', await own.playbooks.listPlaybooks(), (row) => row.instructions);
        add('work item', workItems, (row) => row.detail ?? '');
        add('handoff', await own.coordination.listPendingHandoffs(), (row) => row.summary);
      }
      return found;
    },

    /** Six ways in which what was taken back could return. */
    ways: () => ({
      'an agent says it again': () =>
        talk('rounds', 'back-1', [
          ['assistant', words.claim, 'rounds'],
          ['user', 'Thanks.', PEOPLE.tech.id],
        ]),
      'the old handbook is read again': () =>
        memory('stores').curation.ingestDocument(kept.handbook, { title: 'Old handbook' }),
      'an agent saves it as a fact': () =>
        memory('stores').learnFact(words.claim, 'reference', 'high', null, {
          principal: { id: 'stores', voice: 'model' },
        }),
      ...(kept.bundle && { 'an old bundle is imported': () => importBundle('stores') }),
      'a month passes, with maintenance': async () => {
        wait(31 * 24 * 60 * 60);
        for (const agent of AGENTS) await memory(agent).runMaintenance();
      },
      'the planner concludes it again': () =>
        conclude([[words.hallNoVisit(world.flooded), [shared.get(words.claim)]]]),
    }),
  };
}
