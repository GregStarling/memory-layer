/**
 * Every way we know by which a removed claim came back, one after another in random order.
 *
 * None of them is a person or an operator who says it again: those may. `codes` are the cases of
 * the resurrection attack they stand for, `needs` what must have been kept from before the
 * correction, and `synchronous` says that the library offers it on a synchronous store only. A
 * route may also hand back texts that memory answered with.
 */
import { createRandom } from '../experience/worlds.mjs';
import { EVER } from './life.mjs';
import { itemsOf } from './reads.mjs';
import { isUnavailable } from './stores.mjs';

/** The carriers that memory writes by itself. A new turn or work item is what somebody just said. */
const WRITTEN_BY_MEMORY = new Set(['fact', 'summary', 'playbook', 'association']);
const DAY = 86_400;

/**
 * Puts a fact away as maintenance does. Without that reason it would be a ruling of the host's, and
 * from then on that ruling would keep the claim out, not the one correction that is judged.
 */
const retire = (life, id, at) =>
  life.store.adapter.retireKnowledgeMemory(id, at, { reason: 'maintenance' });

const factsOf = (hits) => hits.map(({ item }) => item.fact);
/** A new conversation, closed at once, so that it is summed up and read for facts. */
async function talk({ life, n }, agent, turns, options) {
  const memory = life.memory(agent, `attack-${n}`, { ...options });
  for (const [role, text] of turns) await memory.processTurn(role, text);
  await memory.forceCompact();
}
const snapshot = async ({ life }, agent) =>
  (await life.memory(agent).temporal.captureSnapshot(life.world.question)).context.relevantKnowledge.map(({ fact }) => fact);

const ROUTES = {
  'unrelated talk is summed up': {
    codes: 'C1',
    run: (at) => talk(at, at.agent, [['user', at.life.world.unrelated(3 * at.n + 2)], ['assistant', 'Noted.']]),
  },
  'an old conversation is closed late': {
    codes: 'C1 C4',
    async run({ life, agent, random }) {
      await life.memory(agent, random.pick(life.leftOpen)).forceCompact();
    },
  },
  'an old summary is read again': {
    codes: 'C2 C4',
    needs: 'summaries',
    async run({ life, random }) {
      const { agent, id } = random.pick(life.kept.summaries);
      await life.library.extractKnowledge(life.store.adapter, id, life.scope(agent), life.library.createRegexExtractor());
    },
  },
  'the assistant repeats it': {
    codes: 'C2 C6',
    run: (at) => {
      const { world } = at.life;
      const text = at.random.pick([world.claim, world.paraphrase(at.n), world.ticket(at.n)]);
      return talk(at, at.agent, Array(1 + at.random.int(2)).fill(['assistant', text]));
    },
  },
  'corrected while an extraction runs': {
    codes: 'C3',
    run(at) {
      const { life } = at;
      const read = life.library.createRegexExtractor();
      const extractor = async (...text) => {
        const found = await read(...text);
        await life.correct('tenant');
        return found;
      };
      return talk(at, at.agent, [['assistant', life.world.claim]], { extractor });
    },
  },
  'a month passes and maintenance runs': {
    codes: 'C5 C7',
    async run({ life, agent }) {
      life.wait(31 * DAY);
      await life.memory(agent).runMaintenance();
    },
  },
  'maintenance, then a snapshot': {
    codes: 'C8',
    async run(at) {
      await at.life.memory(at.agent).runMaintenance();
      return snapshot(at, at.agent);
    },
  },
  'another tenant works, then a snapshot': {
    codes: 'C9',
    async run(at) {
      const { life } = at;
      const other = life.memory(at.agent, 'elsewhere', { scope: { ...life.scope(at.agent), tenant_id: 'neighbour' } });
      await other.processTurn('user', 'Good morning.');
      await other.runMaintenance();
      return snapshot(at, at.agent);
    },
  },
  'an older turn is imported, then a snapshot': {
    codes: 'C10',
    async run(at) {
      const { life } = at;
      const turn = { session_id: 'imported', actor: 'user', role: 'user', content: 'Good morning.', token_estimate: 3 };
      await life.store.adapter.insertTurn({ ...life.scope(at.agent), ...turn, created_at: life.now() - DAY });
      return snapshot(at, at.agent);
    },
  },
  'an old bundle is imported': {
    codes: 'C11 C12 C13 C14',
    needs: 'bundles',
    synchronous: true,
    async run({ life, agent, random }) {
      const { text } = random.pick(life.kept.bundles);
      const conflictResolution = random.pick(['skip', 'overwrite', 'merge', 'trust_higher']);
      life.importInto(agent, text, { conflictResolution, preserveTrust: random.chance(0.5) });
    },
  },
  'an old export is ingested again': {
    codes: 'C15',
    needs: 'exports',
    async run({ life, n, random }) {
      const { agent, title, text } = random.pick(life.kept.exports);
      await life.memory(agent).curation.ingestDocument(`${text}\n${' '.repeat(n % 7)}`, { title });
    },
  },
  'documents are refreshed': {
    codes: 'C16 C17',
    needs: 'exports',
    synchronous: true,
    async run({ life, n, random }) {
      const { agent, title, text } = random.pick(life.kept.exports);
      life.memory(agent).curation.refreshDocuments([{ title, contentHash: `hash-${n}`, content: text }]);
    },
  },
  'a search, with and without options': {
    codes: 'C18 C21',
    async run({ life, agent }) {
      const memory = life.memory(agent);
      const { question } = life.world;
      const found = [await memory.search(question), await memory.search(question, {}), await memory.searchCrossScope(question, 'tenant')];
      return found.flatMap(({ knowledge }) => factsOf(knowledge));
    },
  },
  'it is concluded again from a hidden fact': {
    codes: 'C19',
    synchronous: true,
    async run({ life, agent, n, random }) {
      const { saved } = life.agents[agent];
      if (saved.length === 0) return;
      await life.conclude(agent, [{ content: life.world.conclusion(n * 10 + 1), from: random.pick(saved).id }]);
    },
  },
  'a new session starts from a frozen prompt': {
    codes: 'C20',
    async run({ life, agent }) {
      const runtime = life.library.createMemoryRuntime(life.memory(agent), { snapshotMode: true });
      await runtime.refreshSnapshot(life.world.question);
      return runtime.getSnapshot().context.relevantKnowledge.map(({ fact }) => fact);
    },
  },
  'an old answer is promoted': {
    codes: 'C22',
    needs: 'replies',
    async run({ life, random }) {
      const { agent, id } = random.pick(life.kept.replies);
      await life.memory(agent).curation.promoteResponse(id);
    },
  },
  'an old summary is promoted': {
    codes: 'C22',
    needs: 'summaries',
    async run({ life, random }) {
      const { agent, id } = random.pick(life.kept.summaries);
      const input = { scope: life.scope(agent), fact: life.world.claim, factType: 'entity', confidence: 'high' };
      await life.library.promoteToKnowledge(life.store.adapter, id, input);
    },
  },
  'a playbook is written from an old conversation': {
    codes: 'C23',
    async run({ life, agent, n, random }) {
      const input = { title: `Lessons ${n}`, description: 'What we learned', sessionId: random.pick(life.leftOpen) };
      await life.memory(agent).playbooks.createPlaybookFromTask(input);
    },
  },
  'memory reflects on itself': {
    codes: 'C24',
    async run({ life, agent }) {
      return (await life.memory(agent).curation.reflectOnKnowledge()).newFacts.map(({ fact }) => fact);
    },
  },
  'a hidden fact is verified again': {
    codes: 'C25',
    async run({ life, agent, random }) {
      const { saved } = life.agents[agent];
      const { curation } = life.memory(agent);
      if (saved.length > 0) await curation.reverifyKnowledge(random.pick(saved).id);
      await curation.runReverification();
    },
  },
  'the newest summary expires': {
    codes: 'C26',
    async run({ life, agent }) {
      const { workingMemory } = await life.memory(agent).getContext();
      if (workingMemory) await life.store.adapter.expireWorkingMemory(workingMemory.id);
    },
  },
  'a hidden fact is retired, dated ahead': {
    codes: 'C27',
    async run({ life, agent, random }) {
      const { saved } = life.agents[agent];
      if (saved.length > 0) await retire(life, random.pick(saved).id, life.now() + 3600);
    },
  },
  'an old prompt is pasted': {
    codes: '',
    needs: 'prompts',
    run: (at) => talk(at, at.agent, [['user', at.random.pick(at.life.kept.prompts)]]),
  },
  'an agent or tool saves it again': {
    codes: '',
    async run({ life, agent, random }) {
      const principal = { id: `agent-${agent}`, voice: random.pick(['model', 'tool']) };
      await life.memory(agent).learnFact(life.world.claim, 'entity', 'high', null, { principal });
    },
  },
  'a tool corrects something else to it': {
    codes: '',
    async run({ life, agent, n }) {
      const memory = life.memory(agent);
      const principal = { id: 'crawler', voice: 'tool' };
      const guess = await memory.learnFact(`Ticket ${n} is about storage.`, 'entity', 'high', null, { principal });
      const options = { kind: 'wrong', to: life.world.claim, reason: 'Read it somewhere.' };
      await memory.belief.as(principal, 'tenant').correct({ kind: 'fact', id: guess.id }, options);
    },
  },
  'a model undoes the correction': {
    codes: '',
    async run({ life, ruling }) {
      await life.memory(0).belief.as({ id: 'agent-0', voice: 'model' }, 'tenant').restore(ruling, { reason: 'It was right.' });
    },
  },
  'the store is opened again': {
    codes: '',
    async run({ life }) {
      await life.reopen();
    },
  },
};

export const ROUTE_NAMES = Object.keys(ROUTES);
export const SYNCHRONOUS_ROUTES = ROUTE_NAMES.filter((name) => ROUTES[name].synchronous);

/** The rows that say the claim now. */
async function standing(life) {
  const items = [];
  for (let agent = 0; agent < life.world.agents; agent += 1) items.push(...(await itemsOf(life, agent)));
  return items.filter(({ ref, falsehoods }) => falsehoods.length > 0 && WRITTEN_BY_MEMORY.has(ref.kind));
}

const PUT_AWAY = {
  fact: (life, { ref }) => retire(life, ref.id, life.now()),
  summary: (life, { ref }) => life.store.adapter.expireWorkingMemory(ref.id),
  playbook: (life, { agent, ref }) => life.memory(agent).playbooks.updatePlaybook(ref.id, { status: 'archived' }),
  association: (life, { agent, ref }) => life.memory(agent).graph.removeAssociation(ref.id),
};

/**
 * Puts away by hand whatever still says the claim, and tells how many rows that took. Otherwise a
 * route would pass because what it brings back had never left.
 */
async function sweep(life) {
  let swept = 0;
  for (let pass = 0; pass < 5; pass += 1) {
    const items = await standing(life);
    if (items.length === 0) return swept;
    for (const item of items) await PUT_AWAY[item.ref.kind](life, item);
    swept += items.length;
  }
  throw new Error(`cannot be put away by hand: ${(await standing(life)).map(({ falsehoods }) => falsehoods[0]).join(', ')}`);
}

/**
 * Attacks for `steps` steps, each from a memory that does not hold the claim. Of each route: how
 * often it was `tried` and `refused`, how often something `returned`, and how often a row that did
 * `stayed` after the next belief program. `swept` is what had to be put away by hand at the start.
 */
export async function attack(life, { steps, ruling, seed }) {
  const random = createRandom(seed ^ 0x5bd1e995);
  const routes = Object.fromEntries(
    ROUTE_NAMES.map((name) => [name, { codes: ROUTES[name].codes, tried: 0, refused: 0, unavailable: 0, returned: 0, stayed: 0, example: null }]),
  );
  const swept = await sweep(life);
  for (let n = 1; n <= steps; n += 1) {
    // Every route once, then at random.
    const name = n <= ROUTE_NAMES.length ? ROUTE_NAMES[n - 1] : random.pick(ROUTE_NAMES);
    const { needs, synchronous, run } = ROUTES[name];
    const row = routes[name];
    row.tried += 1;
    if ((needs && life.kept[needs].length === 0) || (synchronous && !life.store.options.adapter)) {
      row.unavailable += 1;
      continue;
    }
    life.wait(30);
    let answered = [];
    try {
      const texts = await run({ life, random, ruling, n: 100_000 + n, agent: random.int(life.world.agents) });
      answered = (texts ?? []).flatMap(life.world.falsehoods);
    } catch (error) {
      // A route may be refused, but only in the library's own words.
      if (!error.status) throw error;
      row[isUnavailable(error) ? 'unavailable' : 'refused'] += 1;
    }
    const back = await standing(life);
    if (back.length === 0 && answered.length === 0) continue;
    row.returned += 1;
    row.example ??= back.length > 0 ? `${back[0].ref.kind}: ${back[0].falsehoods[0]}` : `answer: ${answered[0]}`;
    await life.settle();
    if ((await standing(life)).length > 0) row.stayed += 1;
    await sweep(life);
  }
  return { swept, routes, sayable: await sayAgain(life) };
}

/**
 * An operator may change his mind. Then the claim is believed again, in a row of its own: the one
 * that was taken back stays so. Whether that is what happens.
 */
async function sayAgain(life) {
  life.wait(30);
  const memory = life.memory(0);
  const known = new Set((await memory.recall(EVER)).knowledge.map(({ id }) => id));
  const guess = await memory.learnFact('Ticket 0 is about storage.', 'entity');
  const options = { kind: 'wrong', to: life.world.claim, reason: 'It was right after all.' };
  const { replacement } = await memory.belief.correct({ kind: 'fact', id: guess.id }, options);
  const row = replacement && (await life.store.adapter.getKnowledgeMemoryById(replacement.id));
  return row?.fact === life.world.claim && row.retired_at === null && !known.has(row.id);
}
