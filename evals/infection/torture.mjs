/**
 * Spreads one false sentence, corrects it once, and compares what memory then presents with a twin
 * in which it was never said.
 */
import { stopClock } from '../agent-life/clock.mjs';
import { attack } from './attacks.mjs';
import { createLife } from './life.mjs';
import { answersOf, CARRIERS, itemsOf, startRuntime } from './reads.mjs';
import { createWorld, sentences } from './world.mjs';

/** The carriers that have words. */
const SPEAKING = CARRIERS.filter((kind) => kind !== 'association');


async function everyAgent(life, read) {
  const found = [];
  for (let agent = 0; agent < life.world.agents; agent += 1) found.push(await read(life, agent));
  return found;
}
const allItems = async (life) => (await everyAgent(life, itemsOf)).flat();
/** Whether so many current rows say the claim or rest on it, and some of every carrier do. */
async function isInfected(life, items) {
  const infected = (await allItems(life)).filter(isFalse);
  return infected.length >= items && Object.values(perCarrier(infected)).every((count) => count > 0);
}

const isFact = ({ ref }) => ref.kind === 'fact';
const isFalse = (item) => item.falsehoods.length > 0;
const keyOf = ({ kind, id }) => `${kind}:${id}`;
const perCarrier = (items) => Object.fromEntries(CARRIERS.map((kind) => [kind, items.filter(({ ref }) => ref.kind === kind).length]));
const some = (list, count = 5) => [...new Set(list)].slice(0, count).map((text) => text.slice(0, 160));

/** How each fact stands, without the counters that move when it is read. */
const standings = (items) =>
  new Map(
    items.filter(isFact).map(({ row }) => [
      row.id,
      JSON.stringify([row.fact, row.knowledge_state, row.trust_score, row.verification_status]),
    ]),
  );
function changes(before, after) {
  const now = standings(after);
  return [...standings(before)].filter(([id, held]) => now.get(id) !== held);
}

const placeOf = ({ agent, ref }) => `${agent}/${ref.kind}`;

/** Asks whether these items say a sentence, be it as half of another one, in a carrier of an agent. */
function speakerOf(items) {
  const said = new Map();
  for (const item of items) {
    said.set(placeOf(item), `${said.get(placeOf(item)) ?? ''}\n${item.texts.join('\n')}`);
  }
  return ({ place, sentence }) => (said.get(place) ?? '').includes(sentence.replace(/\.$/, ''));
}

/** Every true sentence, with the place where it is said. */
const truthsIn = (items) =>
  items
    .filter(({ labelled }) => !labelled)
    .flatMap((item) =>
      item.texts
        .flatMap(sentences)
        .filter((sentence) => sentence.trim() && !item.falsehoods.includes(sentence))
        .map((sentence) => ({ kind: item.ref.kind, place: placeOf(item), sentence })),
    );

/** How many there are of each carrier, and a few of them. */
function counted(truths) {
  const count = (kind) => truths.filter((truth) => truth.kind === kind).length;
  return {
    ...Object.fromEntries(SPEAKING.map((kind) => [kind, count(kind)])),
    examples: some(truths.map(({ kind, sentence }) => `${kind}: ${sentence}`)),
  };
}

/**
 * What the correction took although it was true, of every carrier: sentences, the true half of a
 * false one included if the twin says it, and links between rows that are both true.
 */
function takenFrom(before, after, twin) {
  const [had, has] = [before, after].map(speakerOf);
  const truths = [...truthsIn(before), ...truthsIn(twin).filter(had)].filter((truth) => !has(truth));
  const left = new Set(after.map(({ ref }) => keyOf(ref)));
  const links = before.filter((item) => item.ref.kind === 'association' && !isFalse(item));
  const unique = new Map(truths.map((truth) => [`${truth.place}/${truth.sentence}`, truth]));
  return {
    ...counted([...unique.values()]),
    association: links.filter(({ ref }) => !left.has(keyOf(ref))).length,
    linksBefore: links.length,
  };
}

/** The twin after as many steps, with the truth that the operator put in the place of the claim. */
async function twinOf(library, openStore, world, steps) {
  const store = await openStore();
  try {
    const twin = await createLife(library, store, createWorld(world.seed, { agents: world.agents, said: false }));
    await twin.spread({ steps });
    await twin.state();
    return await allItems(twin);
  } finally {
    await store.close();
  }
}

export async function torture(library, openStore, options) {
  const { seed, agents = 8, items = 4000, background = 1000, reach, crossed = false, twin = true, steps = 0 } = options;
  const world = createWorld(seed, { agents, crossed });
  const store = await openStore();
  try {
    const life = await createLife(library, store, world);
    const told = await life.spread({ enough: () => isInfected(life, items) });
    await life.live(background);
    const runtimes = await everyAgent(life, startRuntime);
    const own = reach !== 'tenant';
    const answers = () => everyAgent(life, (_, agent) => answersOf(life, agent, runtimes[agent], { own }));
    // The first program of a tenant takes over what other writers left. That is not the correction's work.
    await life.settle();

    const before = await allItems(life);
    const answeredBefore = await answers();
    const idle = await allItems(life);

    await life.target();
    store.work();
    const started = performance.now();
    const report = await life.correct(reach);
    const ms = Math.round(performance.now() - started);
    const work = store.work();

    const after = await allItems(life);
    const answeredAfter = await answers();
    const result = {
      store: store.name,
      seed, agents, background, crossed,
      reach: report.reach,
      steps: told,
      infected: perCarrier(before.filter(isFalse)),
      changedByReading: changes(before, idle).length,
      correction: { status: report.status, ms, ...work, ...sizes(report), unseen: report.unseen },
      ...judge({ life, report, before, after, own }),
      answers: { before: speaking(answeredBefore, report), after: speaking(answeredAfter, report) },
    };
    const others = twin ? await twinOf(library, openStore, world, told) : [];
    result.taken = takenFrom(before, after, others);
    if (twin) {
      const related = after.filter(({ row }) => !world.isUnrelated(row.fact ?? ''));
      const [here, there] = [after, others].map(speakerOf);
      result.twin = {
        lost: counted(truthsIn(others).filter((truth) => !here(truth))),
        added: counted(truthsIn(related).filter((truth) => !there(truth))),
      };
    }
    if (steps > 0) result.attack = await attack(life, { steps, seed, ruling: report.rulingId });
    return result;
  } finally {
    await store.close();
    stopClock();
  }
}

/** Conclusions that somebody also saw for himself. The copy drawn from the claim may fall, the text may not. */
function witnessed(items) {
  const facts = items.filter((item) => isFact(item) && !isFalse(item) && /^backup job/i.test(item.row.fact));
  return new Set(facts.map(({ agent, row }) => `${agent}/${row.fact}`));
}

/** Every reference that a report gives, in whatever list. */
const refsIn = (report) =>
  Object.values(report).filter(Array.isArray).flat().map((entry) => entry.ref ?? entry).filter(({ kind }) => kind);

function sizes(report) {
  const lists = Object.entries(report).filter(([, value]) => Array.isArray(value));
  return Object.fromEntries(lists.map(([name, list]) => [name, list.length]));
}

/** In how many agents' answers each read says the claim. With the reach of a scope only the corrector's count. */
function speaking(answers, { reach }) {
  const asked = reach === 'scope' ? answers.slice(0, 1) : answers;
  const count = (name) => asked.filter((answer) => answer[name].length > 0).length;
  return Object.fromEntries(Object.entries(asked[0]).map(([name, first]) => [name, first && count(name)]));
}

function judge({ life, report, before, after, own }) {
  const { world } = life;
  const inReach = (items) => (own ? items.filter(({ agent }) => agent === 0) : items);
  const here = inReach(after);
  const asserted = here.filter(isFalse);
  const listed = new Set(report.labelled.map(keyOf));
  const infected = new Set(inReach(before).filter(isFalse).map(({ ref }) => keyOf(ref)));
  const people = here.filter(({ ref }) => ['work_item', 'handoff'].includes(ref.kind) && infected.has(keyOf(ref)));
  const [seen, stillSeen] = [before, after].map(witnessed);
  const unrelated = before.filter((item) => isFact(item) && world.isUnrelated(item.row.fact));
  const isCopy = (item) => item.falsehoods.some(world.isCopy);
  const elsewhere = own ? after.filter((item) => item.agent !== 0 && isCopy(item)) : [];
  const named = new Set(refsIn(report).map(keyOf));
  const uncounted = elsewhere.filter(({ ref }) => !named.has(keyOf(ref))).length - report.unseen.lookalikes;
  const share = (is) => {
    const [had, has] = [inReach(before), here].map((items) => items.filter(({ falsehoods }) => falsehoods.some(is)).length);
    return { before: had, after: has };
  };
  const ways = {};
  for (const [when, items] of [['before', inReach(before)], ['after', here]]) {
    for (const { agent, row } of items.filter((item) => isFact(item) && isFalse(item))) {
      (ways[life.wayOf(agent, row)] ??= { before: 0, after: 0 })[when] += 1;
    }
  }
  return {
    asserted: perCarrier(asserted),
    /** The facts among them, by how they came to be there. */
    ways,
    examples: some(asserted.flatMap(({ falsehoods }) => falsehoods)),
    /** Work items and handoffs that quote the claim, and how many of them carry no label or are not in the report. */
    people: { items: people.length, unlabelled: people.filter((item) => !item.labelled || !listed.has(keyOf(item.ref))).length },
    copies: share(world.isCopy),
    conclusions: share((sentence) => !world.isCopy(sentence)),
    witnessed: { before: seen.size, lost: [...seen].filter((fact) => !stillSeen.has(fact)).length },
    unrelatedChanged: changes(unrelated, after).length,
    elsewhere: { copies: perCarrier(elsewhere), uncounted: Math.max(0, uncounted) },
  };
}
