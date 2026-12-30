/** From the correction to the proof that nothing else changed and nothing comes back. */
import { createRandom } from '../../evals/experience/worlds.mjs';
import { difference, lookAt, tryWaysBack } from './look.mjs';
import { count, dateOf, plural } from './report.mjs';
import { digestOf, digestOfTables } from './stores.mjs';
import { AGENTS, PEOPLE } from './world.mjs';

/** So many halls of either type are asked about at most. */
const ASKED = 5;
const correctionOf = ({ words }) => ({
  kind: 'wrong',
  to: words.truth,
  reason: 'It has no spring.',
  reach: 'tenant',
});
const rowsById = (tables) =>
  new Map(
    tables
      .get('knowledge_memory')
      .map((row) => [Number(row.id), { row, text: JSON.stringify(row) }]),
  );
const totalOf = (perKind) => Object.values(perKind).reduce((total, n) => total + n, 0);
/** How many things a ruling changed, those included that its speaker may not see. */
const changedBy = ({ changed, unseen }) => changed.length + unseen.changed;

export async function onABranch({ life, store, report, start, claim }) {
  const { world } = life;
  const correction = correctionOf(world);
  const before = digestOfTables(await store.tables());
  const dryRun = await life.memory('night').belief.correct(claim, { ...correction, dryRun: true });
  const [forNight, forPlanner] = [await life.view('night'), await life.view('planner')];
  for (const branch of [forNight, forPlanner]) await branch.correct(claim, correction);
  const answer = await life.answer(forNight, world.flooded);
  const textOf = new Map(start.facts.map(({ id, fact }) => [id, fact]));
  const fell = (await forPlanner.diff()).filter(
    ({ before: was, after: is }) => was && (!is || is === 'rejected'),
  );
  const after = digestOfTables(await store.tables());
  report.say(
    `On a branch of memory the sentence becomes "${world.words.truth}" There ${plural(fell.length, 'belief')} ` +
      `of the planner fall, and the answer is: ${answer}. For all agents it would be ${count(changedBy(dryRun))} changes.`,
  );
  report.put(`   Digest of all rows of all tables before:  ${before}`);
  report.put(`                                 and after:  ${after}`);
  report.check('the real memory did not change', after, before);
  report.check('the answer on the branch', answer, 'send somebody');
  const texts = [...new Set(fell.map(({ ref }) => textOf.get(ref.id)))].sort();
  report.check(
    'what falls there is what rests on the sentence',
    texts,
    [...world.falls, world.words.claim].sort(),
  );
}

export async function correctOnce(story) {
  const { life, store, report, start, claim, sabotage } = story;
  const { words, falls } = life.world;
  const { belief } = life.memory('night');
  const tables = [await store.tables()];
  const proposal = await belief
    .as({ id: 'night', voice: 'model' }, 'tenant')
    .correct(claim, correctionOf(life.world));
  tables.push(await store.tables());
  const started = performance.now();
  const ruling = await belief
    .as(PEOPLE.lead, 'tenant')
    .confirm(proposal.rulingId, { reason: 'Seen at the bench.' });
  story.milliseconds = performance.now() - started;
  tables.push(await store.tables());
  story.ruling = ruling;

  const [before, proposed, after] = tables.map(rowsById);
  const changedIn = (rows) =>
    [...before].filter(([id, { text }]) => rows.get(id)?.text !== text).map(([id]) => id);
  const changed = changedIn(after);
  const isMeant = ({ row }) =>
    row.retired_at === null && (falls.has(row.fact) || row.fact === words.claim);
  const meant = [...before].filter(([, entry]) => isMeant(entry)).map(([id]) => id);
  const fell = changed.filter((id) => after.get(id)?.row.retired_at !== null);
  report.keep('fell', fell);
  report.say(
    `The agent may only propose it: ${proposal.status}. ${PEOPLE.lead.id} confirms: ${ruling.status}.`,
  );
  report.say(
    `${count(fell.length)} of ${count(before.size)} facts were judged again and fell. ` +
      `${count(before.size - changed.length)} were not touched, not by one byte.`,
  );
  report.check('facts that the proposal changed', changedIn(proposed), []);
  report.check('facts that changed are those that rest on the sentence', changed, meant);
  report.check('all of them fell', fell.length, meant.length);
  const quoting = totalOf(start.stillSaid) - totalOf((await lookAt(life)).stillSaid);
  report.check(
    'the ruling counts them, the new sentence, and what no longer quotes the old one',
    changedBy(ruling),
    meant.length + 1 + quoting,
  );
  // Those of the search index are not records.
  const records = [...tables[0]].filter(([name]) => !name.startsWith('word_'));
  const shrunk = records.filter(([name, rows]) => tables[2].get(name).length < rows.length);
  report.check(
    'tables that lost a row',
    shrunk.map(([name]) => name),
    [],
  );
  if (sabotage) {
    await store.spoil(fell.at(-1));
    report.say(`SABOTAGE: "${before.get(fell.at(-1)).row.fact}" stands again, written by hand.`);
  }
}

export async function correctedDecision(story) {
  const { life, report, hall, question, rule } = story;
  const { world } = life;
  const { newType, oldType, flooded } = world;
  const some = (type) => world.halls.filter((one) => one.type === type).slice(0, ASKED);
  const asked = [...new Set([flooded, ...some(newType), ...some(oldType)])];
  const right = { [newType]: 'send somebody', [oldType]: 'leave it' };
  const wrong = { [newType]: [], [oldType]: [] };
  for (const agent of AGENTS) {
    const view = await life.view(agent);
    for (const one of asked) {
      if ((await life.answer(view, one)) !== right[one.type])
        wrong[one.type].push(`${agent}: hall ${one.number}`);
    }
  }
  story.answer = await life.answer(await life.view(), flooded);
  report.say(`Hall ${flooded.number} now: ${story.answer}.`);
  report.say(
    `${plural(asked.length, 'hall')} asked about in the memory of each of ${AGENTS.length} agents.`,
  );
  report.check('halls whose valves stay open, and nobody is sent', wrong[newType], []);
  report.check('halls whose valves do close, and somebody is sent', wrong[oldType], []);
  if (hall) {
    const one = world.halls.find(({ number }) => number === hall);
    report.say(
      `Your hall ${hall}, with ${one.type} valves: ${await life.answer(await life.view(), one)}.`,
    );
  }
  if (question) {
    const past = await life.memory('night').belief.branch({ at: { time: world.flood } });
    const [then, now] = [
      await past.getContext(question),
      await (await life.view()).getContext(question),
    ].map(rule);
    report.say(`Your question "${question}": ${then} on the night of the flood, ${now} today.`);
  }
}

export async function asIfNeverSaid(story) {
  const { life, store, twin, report, keep } = story;
  if (keep) await store.copyAs?.('corrected');
  const now = await lookAt(life);
  story.corrected = now;
  const facts = difference(now.lines, twin.lines);
  const sentences = difference(now.sentences, twin.sentences);
  report.keep('difference', { facts, sentences, stillSaid: now.stillSaid });
  report.say('The twin lived the same three years, step for step, and nobody said the sentence.');
  report.put(`   Digest of the current facts, without the new sentence:  ${digestOf(now.lines)}`);
  report.put(`   Digest of the current facts of the twin:                ${digestOf(twin.lines)}`);
  report.check('facts that only this memory has', facts.added, []);
  report.check('true facts that the correction took', facts.lost, []);
  report.check('other sentences that only this memory has', sentences.added, []);
  report.check('other true sentences that it took', sentences.lost, []);
  report.check('summaries, playbooks, work items, handoffs that still say it', now.stillSaid, {});
}

export async function comesBack(story) {
  const { life, report } = story;
  const tries = await tryWaysBack(life);
  report.keep('tries', tries);
  story.returned = `${tries.filter(({ back }) => back > 0).length} of ${tries.length}`;
  report.say(
    'Facts that say the sentence or rest on it, after each try, and what is decided then:',
  );
  for (const { way, back, answer } of tries) {
    const came = Math.max(0, back);
    report.check(`${way}: ${came}, ${answer}`, [came, answer], [0, 'send somebody']);
  }
  const taking = tries.filter(({ lost }) => lost > 0).map(({ way, lost }) => [way, lost]);
  report.check('tries after which true conclusions are gone', taking, []);
}

export async function evidenceTrail({ life, report, claim, ruling, rule }) {
  const last = life.decisions.at(-1);
  const { belief } = life.memory('night');
  const { standing, rulings } = await belief.why(claim);
  const [believed] = await belief.when(claim);
  const { by, reason, at } = rulings.at(-1);
  const past = await belief.branch({ at: { time: last.at } });
  const then = rule(await past.getContext(last.question));
  const replay = await belief.replay({
    from: { time: last.at - 1 },
    without: [claim],
    decide: rule,
  });
  report.keep('rulings', rulings);
  report.keep('replay', replay);
  report.say(
    `The old sentence is kept, as ${standing}: believed from ${dateOf(believed.from.time)} to ${dateOf(believed.to.time)}. ` +
      `Ended by ${by.id} (${by.voice}), ${dateOf(at.time)}: "${reason}"`,
  );
  report.say(`Asked as of the night of the flood, memory answers: ${then}.`);
  report.say(
    `That decision, replayed with nothing changed: ${replay.control}. Replayed without the sentence: ` +
      `${replay.decisions.at(-1)?.after}.`,
  );
  report.check('who ended it', [by.id, believed.to.time], [PEOPLE.lead.id, at.time]);
  report.check('the past as it was, exactly', [then, past.exact], [last.answer, true]);
  report.check(
    'the replayed decision',
    replay.decisions.map(({ before, after }) => [before, after]),
    [['leave it', 'send somebody']],
  );
  report.check(
    'answers that were given it, listed by the ruling',
    ruling.leftTheStore.length > 0,
    true,
  );
}

export async function notReproducible({ life, report, claim, rule }) {
  const last = life.decisions.at(-1);
  const random = createRandom(life.world.seed);
  const withACoin = (context) => (random.chance(0.5) ? 'leave it' : rule(context));
  const { control, grade, limits } = await life.memory('night').belief.replay({
    from: { time: last.at - 1 },
    without: [claim],
    decide: withACoin,
  });
  report.keep('replay', { control, grade, limits });
  report.say(
    `Another rule first tosses a coin. Replayed with nothing changed: ${control}. So whatever changes without the ` +
      `sentence, memory calls it "${grade}" and names no cause.`,
  );
  report.say(`It also says what no replay can know: ${limits[1]} ${limits[0]}`);
  report.check('no cause is claimed for a coin', [control, grade], ['failed', 'coincident']);
}

export async function onTheOldVersion({ life, store, old, report, returned, corrected, answer }) {
  if (!old) {
    report.say(
      'No life on 5.1.0 is recorded for this seed and size. README.md says how to live one beside this one with --old.',
    );
    return;
  }
  const when = old.recorded ? `Recorded on ${old.recorded}` : 'Lived beside this one';
  const calls = store.options.adapter
    ? 'through the same calls'
    : 'but with a bundle, which is left out here';
  report.say(
    `${when}, on the ${old.store} store: the same plan, ${calls}. There a host has to find each row that says the ` +
      'sentence and take it out by hand. What came of it:',
  );
  const { before, after, waysBack } = old;
  const row = (title, theirs, ours) =>
    report.put(`   ${title.padEnd(47)}${theirs.padStart(15)}${ours.padStart(15)}`);
  row('', '5.1.0', 'now');
  row('the decision after the correction', after.answer, answer);
  row(
    `false conclusions left, of ${count(before.conclusions)}`,
    count(after.conclusions),
    count(corrected.conclusions),
  );
  row(
    'true conclusions lost',
    count(before.trueOnes - after.trueOnes),
    count(life.world.stays.size - corrected.trueOnes),
  );
  row(
    'ways that brought it back',
    `${waysBack.filter(({ back }) => back > 0).length} of ${waysBack.length}`,
    returned,
  );
  row(
    'who said it, since when, and what rests on it',
    old.explains ? 'yes' : 'no answer',
    'steps 3 to 6',
  );
  if (waysBack.some(({ lost }) => lost > 0)) {
    report.say('There a month of maintenance puts away what nobody confirmed, false or true.');
  }
  report.check('5.1.0 makes the same wrong decision', old.answer, life.decisions.at(-1).answer);
}
