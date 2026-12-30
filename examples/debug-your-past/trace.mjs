/**
 * From the wrong decision back to the sentence. Every check compares what memory answers with the
 * plan of the world, or with an earlier reading.
 */
import { count, dateOf, plural } from './report.mjs';
import { decide, PEOPLE } from './world.mjs';

const sorted = (texts) => [...texts].sort();
const quotedAll = (texts) =>
  sorted(texts)
    .map((text) => `"${text}"`)
    .join(' and ');

export async function threeYears({ life, store, report, start }) {
  const { world } = life;
  const { words } = world;
  const talks = world.plan.filter(({ does }) => does === 'talk').length;
  report.say(
    `Five agents look after ${plural(world.halls.length, 'greenhouse hall')}. Until ${dateOf(world.flood)} they hold ` +
      `${plural(talks, 'conversation')} and keep ${plural(start.facts.length, 'fact')}. The clock is simulated. Nothing else is.`,
  );
  report.say(
    `On ${dateOf(world.meeting)} a person says one thing that is not so: "${words.claim}" The planner draws ` +
      `${plural(start.conclusions, 'conclusion')} from it, up to three steps away, and ` +
      `${count(start.trueOnes - world.tested.length)} in the same words about valves that do close.`,
  );
  if (!store.options.adapter) {
    report.say(
      'On this store no bundle can be made, so there is one way less to bring the sentence back.',
    );
  }
  const tables = await store.tables();
  const created = tables
    .get('memory_event_log')
    .filter(({ event_type: type }) => type === 'knowledge.created');
  report.check(
    'every fact has its entry in the log',
    tables.get('knowledge_memory').length,
    created.length,
  );
  report.check('conclusions that rest on the sentence', start.conclusions, world.falls.size);
  report.check('conclusions that are true', start.trueOnes, world.stays.size);
  const { wrong } = await life.memory('night').belief.verify();
  report.check('memory made again from its sources is the same', wrong, []);
}

export async function wrongDecision({ life, twin, report }) {
  const { words, newType } = life.world;
  const [first, , last] = life.decisions;
  report.say(`${dateOf(last.at)}. ${last.question} The night agent is shown:`);
  const lines = last.prompt
    .split('\n')
    .filter((line) => line.startsWith('- ') && line.includes(newType));
  report.quote(lines.slice(0, 6).join('\n'));
  report.say('It decides by this rule and nothing else:');
  report.quote(decide.toString());
  report.say(`Its answer: ${last.answer}. At six the hall is under water.`);
  report.keep('prompt', last.prompt);
  report.check('the sentence was in what it was shown', last.prompt.includes(words.claim), true);
  report.check('it left the hall alone', last.answer, 'leave it');
  report.check('before the sentence, it had sent somebody', first.answer, 'send somebody');
  report.check('so does the twin, where nobody said it', twin.answer, 'send somebody');
}

export async function whichLine({ life, report, start, claim, rule }) {
  const { words, flooded } = life.world;
  const { receipt } = life.decisions.at(-1);
  const { belief } = life.memory('night');
  const found = await belief.smallestChange({ receipt, decide: rule });
  report.keep('smallestChange', found);
  const branch = await belief.branch();
  const beside = { kind: 'fact', id: life.shared.get(words.likeIt) };
  await branch.forget(beside, { reason: 'What if?', reach: 'tenant' });
  const without = await life.answer(branch, flooded);
  const turning = found.sets
    .flat()
    .map(({ id }) => start.facts.find((fact) => fact.id === id)?.fact);
  report.say(
    `Each of the ${receipt.shown.length} things it was shown is left out by itself, and the decision is taken again. ` +
      `This turns it: ${quotedAll(turning)}`,
  );
  report.say(
    `"${words.likeIt}" has the same words, speaker and minute. Without it the answer is: ${without}.`,
  );
  report.say(
    `How sure: "${found.grade}". ${count(found.impact.unseen)} things that rest on the sentence belong to other ` +
      'agents. The night agent is told no more of them, and it could not have been shown any.',
  );
  report.check('the one thing that turns the decision', found.sets, [[claim]]);
  report.check('how sure memory is of that', found.grade, 'demonstrated');
  report.check('the answer without the sentence beside it', without, 'leave it');
}

export async function whereFrom({ life, store, report, start, claim }) {
  const { words, meeting } = life.world;
  const memory = life.memory('rounds');
  const { belief } = memory;
  const isHeard = ({ system_id: agent, fact, id }) =>
    agent === 'rounds' && fact === words.claim && id !== claim.id;
  const heard = { kind: 'fact', id: start.facts.find(isHeard).id };
  const blame = await belief.blame(heard);
  const { voices } = await belief.why(heard);
  const [since] = await belief.when(heard);
  const { origin, occasion, ref, saidAt } = blame.cause;
  const turn = await store.adapter.getTurnById(ref.id);
  const quoted = turn.content.slice(ref.start, ref.end);
  const { turns } = await memory.recall({ start_at: 0, end_at: life.now() });
  const said = turns.filter(({ content }) => content.includes(words.claim)).length;
  report.keep('blame', blame);
  report.say(`${origin} said it on ${dateOf(saidAt)}, in the conversation "${occasion}":`);
  report.quote(quoted);
  report.say(
    `Believed since that conversation was closed, ${dateOf(since.from.time)}. It was said ${count(said)} times, and ` +
      `${plural(voices, 'voice')} stands behind it: an agent that repeats what it was told is no second witness.`,
  );
  const { unseen } = await life.memory('night').belief.blame(claim);
  report.say(
    `The night agent, which asks the same, is told of ${plural(unseen, 'source')} that it may not read.`,
  );
  report.check('the words, read again where they were stored', quoted, words.claim);
  report.check('who said it, and when', [origin, saidAt], [PEOPLE.lead.id, meeting + 60]);
  report.check('voices behind it', voices, 1);
  report.check('sources hidden from the night agent', unseen, 1);
}

export async function whichMoment({ life, report, rule }) {
  const { words, plan } = life.world;
  const [first, , last] = life.decisions;
  const found = await life.memory('night').belief.bisect({
    good: { time: first.at },
    bad: { time: last.at },
    test: async (view) => rule(await view.getContext(last.question)) === 'leave it',
  });
  report.keep('bisect', found);
  report.say(
    `Given the dates of a good and a bad answer, and the rule. After ${count(found.probes)} looks at the past it names ` +
      `${dateOf(found.time)}, when ${found.cause?.origin} let all agents know: "${found.cause?.text}"`,
  );
  report.check(
    'the second in which the answer turned',
    found.time,
    plan.find(({ does }) => does === 'share').at,
  );
  report.check(
    'whose words turned it',
    [found.cause?.origin, found.cause?.text],
    [PEOPLE.lead.id, words.claim],
  );
}

export async function whyOneValve({ life, report, start, valve }) {
  const { words, halls, tested, flooded, newType } = life.world;
  const { belief } = life.memory('planner');
  const reasonsFor = async (number) => {
    const isMeant = ({ system_id: agent, fact }) =>
      agent === 'planner' && fact === words.noVisit(number);
    const { sets } = await belief.why({ kind: 'fact', id: start.facts.find(isMeant).id });
    return sorted(sets.map((set) => quotedAll(set.map(({ text }) => text))));
  };
  const expected = (number) => {
    const { type } = halls.find(({ valves }) => valves.includes(number));
    const drawn = [type === newType ? words.claim : words.likeIt, words.valveType(number, type)];
    const own = tested.includes(number) ? [[words.noVisit(number)]] : [];
    return sorted([drawn, ...own].map(quotedAll));
  };
  for (const number of [valve ?? flooded.valves[2], tested[0]]) {
    const reasons = await reasonsFor(number);
    report.say(`"${words.noVisit(number)}" Why?`);
    reasons.forEach((reason) => report.say(`Because ${reason}`, '     '));
    report.check(`the reasons for valve ${number}`, reasons, expected(number));
  }
  report.say(
    `The second is one of ${count(tested.length)} that got a spring in 2025. ${PEOPLE.tech.id} pulled its plug and said so.`,
  );
}
