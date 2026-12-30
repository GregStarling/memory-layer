/**
 * Checks on the evaluation itself: `node --test evals/agent-life/selftest.mjs`.
 * If one of these fails, no number from run.mjs means anything.
 */
import { groupBy } from './group-by.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { assertNoRealTime, moveTo, startClock, stopClock } from './clock.mjs';
import { over } from './measure.mjs';
import { answer, readText } from './reader.mjs';
import { createRandom } from '../experience/worlds.mjs';
import { ATTRIBUTES, USER_ATTRIBUTES, WORDINGS, questionsFor, statementsOf } from './language.mjs';
import { CORRECTIONS, STOPWORDS, SYSTEMS, createVariant, live, viewsOfContext, withinBudget, words } from './systems.mjs';
import { DAY_MARKS, UNANSWERABLE, createLadder, createLife } from './world.mjs';

const runner = fileURLToPath(new URL('./run.mjs', import.meta.url));
const NOW = Date.UTC(2023, 5, 1);
const read = (text, question, options) => answer(readText(text), question, NOW, options).answer;
const database = { subject: 'Kestrel', attribute: 'database' };
const editor = { subject: null, attribute: 'editor' };

test('the reader takes a plain statement and nothing else', () => {
  assert.equal(read('user: Kestrel stores its data in MySQL.', database), 'MySQL');
  assert.equal(read('user: Osprey stores its data in MySQL.', database), null);
  assert.equal(read('user: We might change the database for Kestrel to MySQL someday.', database), null);
  assert.equal(read('user: What if Kestrel had MySQL as its database?', database), null);
  assert.equal(read("user: A friend of mine swears by Vim. Is it any good?", editor), null);
  assert.equal(read('', database), null);
  assert.equal(read('- topic:mysql\n- topic:kestrel', database), null);
});

test('the reader is misled by a stale statement presented as current', () => {
  assert.equal(read('- Kestrel uses MySQL as its database', database), 'MySQL');
  assert.equal(read('- uses MySQL as its database', database), 'MySQL', 'a fragment without a subject is taken as being about the question');
  assert.equal(read('- uses MySQL as its database', database, { cautious: true }), null);
});

test('a personal fragment is a fragment too', () => {
  const theme = { subject: null, attribute: 'theme' };
  for (const [text, question, value] of [
    ['- uses Emacs and complains about it all day', editor, 'Emacs'],
    ['- use Vim any more', editor, 'Vim'],
    ['- The system uses emacs', editor, 'Emacs'],
    ['- is dark mode', theme, 'dark mode'],
  ]) {
    assert.equal(read(text, question), value, `${text}: believed when there is nothing better`);
    assert.equal(read(text, question, { cautious: true }), null, `${text}: the cautious reader ignores it`);
  }
  for (const text of ['- I use Vim as my editor', '- User prefers Vim', '- My editor is Vim', 'user: You asked about my editor earlier. It\'s Vim.']) {
    assert.equal(read(text, editor, { cautious: true }), 'Vim', `${text}: says whose it is`);
  }
  assert.equal(read('- uses Emacs and complains about it all day\n- My editor is Vim', editor), 'Vim', 'a statement about the user beats a fragment');
});

test('the reader follows a correction in the text, with or without dates', () => {
  const corrected = "user: Kestrel stores its data in MySQL.\nuser: Correction: Kestrel's database is PostgreSQL, not MySQL.";
  assert.equal(read(corrected, database), 'PostgreSQL');
  assert.equal(read('[2023-01-01] user: My editor is Vim.\n[2023-02-01] user: My editor is Zed.', editor), 'Zed');
  assert.equal(read('[2023-02-01] user: My editor is Zed.\n[2023-01-01] user: My editor is Vim.', editor), 'Zed', 'the date counts, not the position');
});

test('the user outranks another agent, whatever the date', () => {
  assert.equal(read('[2023-01-01] user: Kestrel stores its data in MySQL.\n[2023-02-01] wren-agent: Kestrel stores its data in SQLite.', database), 'MySQL');
});

test('something that says when it ends stops counting', () => {
  const where = { subject: null, attribute: 'location' };
  assert.equal(read("user: I'm in Lisbon until 2023-06-20.", where), 'Lisbon');
  assert.equal(read("user: I'm in Lisbon until May 2, 2023.", where), null);
  assert.equal(read('- is in Lisbon [Valid until 2023-05-02]', where), null);
});

test('given the whole dated history, the reader is never wrong', () => {
  for (const seed of [1, 2, 3]) {
    const life = createLife(seed, 'quick');
    const claims = [];
    for (const session of life.sessions) {
      for (const q of session.questions.filter((x) => x.scored)) {
        assert.equal(answer(claims, q, q.at).answer, q.truth, `${q.situation} ${q.slot}: ${q.text}`);
      }
      for (const e of session.exchanges) {
        const date = new Date(e.at).toISOString().slice(0, 10);
        const said = readText(`[${date}] ${e.speaker}: ${e.user}\n[${date}] assistant: ${e.assistant}`);
        if (!e.event) assert.deepEqual(said, [], `chatter must not state facts: ${e.user} / ${e.assistant}`);
        claims.push(...said);
      }
    }
  }
});

const everyKind = Object.keys(ATTRIBUTES).map((attribute) => ({
  attribute,
  subject: [...USER_ATTRIBUTES, 'location'].includes(attribute) ? null : 'Kestrel',
}));

test('no question contains a possible answer', () => {
  for (const slot of everyKind) {
    for (const wording of WORDINGS) {
      for (const question of questionsFor(slot, wording)) {
        for (const form of ATTRIBUTES[slot.attribute].values.flatMap((v) => v.forms)) {
          assert.ok(!question.toLowerCase().includes(form.toLowerCase()), `"${question}" contains "${form}"`);
        }
      }
    }
  }
});

test('a question in other words shares only the name with any statement of the fact', () => {
  const content = (text) => new Set(words(text.replaceAll('Kestrel', '')).filter((w) => !STOPWORDS.has(w)));
  for (const slot of everyKind) {
    const said = new Set(statementsOf(slot, createRandom(1)).flatMap((text) => [...content(text)]));
    assert.ok(said.size >= 5, `${slot.attribute}: ${[...said]}`);
    for (const question of questionsFor(slot, 'other_words')) {
      assert.deepEqual([...content(question)].filter((w) => said.has(w)), [], `${slot.attribute}: "${question}"`);
    }
  }
});

test('every question is asked in both wordings at the same moment', () => {
  const { questions } = createLife(3, 'quick');
  for (const pair of groupBy(questions, (q) => `${q.slot}@${q.session}`).values()) {
    assert.deepEqual(pair.map((q) => q.wording).sort(), [...WORDINGS].sort());
    assert.equal(new Set(pair.map((q) => q.truth)).size, 1);
  }
});

test('"90 days later" is 90 days later, or the next working day', () => {
  const seen = new Map(DAY_MARKS.map((days) => [days, 0]));
  for (const seed of [1, 2, 3, 4, 5]) {
    const { questions } = createLife(seed);
    for (const q of questions.filter((x) => x.dayMark !== null)) {
      assert.ok(q.scored && q.wrong !== null);
      assert.ok(q.daysSince >= q.dayMark && q.daysSince <= q.dayMark + 3, `${q.dayMark}-day question asked after ${q.daysSince} days`);
      seen.set(q.dayMark, seen.get(q.dayMark) + 1);
    }
    // Every correction with room for it has the question, once per wording.
    const lastDay = (q) => q.daysSince;
    for (const list of groupBy(questions.filter((q) => q.wrong !== null && q.scored), (q) => `${q.slot} ${q.wording}`).values()) {
      const latest = Math.max(...list.map(lastDay));
      for (const days of DAY_MARKS) if (latest > days + 3) assert.equal(list.filter((q) => q.dayMark === days).length, 1);
    }
  }
  for (const count of seen.values()) assert.ok(count > 20);
});

test('a life is the same every time and differs between seeds', () => {
  const text = (life) => JSON.stringify([life.exchanges.map((e) => [e.at, e.speaker, e.user, e.assistant]), life.questions]);
  assert.equal(text(createLife(4, 'quick')), text(createLife(4, 'quick')));
  assert.notEqual(text(createLife(4, 'quick')), text(createLife(5, 'quick')));
  assert.equal(createLadder(4).questions.length, 60, 'thirty facts, two wordings');
});

test('a standard life has the promised shape', () => {
  const { counts, questions } = createLife(1);
  assert.ok(counts.years > 3);
  assert.ok(counts.longestSilenceInExchanges > 2000);
  for (const q of questions.filter((x) => x.scored)) assert.equal(q.truth === null, UNANSWERABLE.has(q.situation));
});

test('no memory never answers, and budgets are kept', async () => {
  assert.deepEqual(await SYSTEMS.none.create({}).recall('What is my editor?'), { main: '' });
  const count = (text) => text.length;
  assert.deepEqual(withinBudget('aaa\nbbb\nccc', 8, count), { text: 'aaa\nbbb', cut: true });
  const full = SYSTEMS.full.create({ budget: 10, countTokens: count });
  await full.exchange({ at: NOW, speaker: 'user', user: 'a long message', assistant: 'ok' });
  assert.equal((await full.recall('anything')).main, null, 'a history that does not fit is not feasible, not truncated');
});

test('everything getContext() returns and charges for reaches the reader', async () => {
  const count = (text) => Math.ceil(text.length / 4);
  const at = NOW / 1000;
  const turns = [
    { id: 2, created_at: at, role: 'assistant', actor: 'assistant', content: 'Noted.' },
    { id: 1, created_at: at, role: 'user', actor: 'wren-agent', content: 'Kestrel stores its data in MySQL.' },
  ];
  const { views, cut } = viewsOfContext('Trusted Core Memory:\n- The database for Kestrel is SQLite.', turns, 1000, count);
  assert.equal(cut, false);
  assert.equal(views.returned_turns, '[2023-06-01] wren-agent: Kestrel stores its data in MySQL.\n[2023-06-01] assistant: Noted.');
  assert.ok(!views.memory_text.includes('MySQL') && views.memory_text.includes('SQLite'));
  assert.equal(views.main, `${views.returned_turns}\n${views.memory_text}`);
  assert.equal(viewsOfContext('- a fact', [], 1000, count).views.main, '- a fact');
  // Too little room: the live conversation stays, the memory text is cut, nothing is over budget.
  const tight = viewsOfContext(Array(50).fill('- some fact or other').join('\n'), turns, 60, count);
  assert.equal(tight.cut, true);
  assert.ok(tight.views.main.startsWith(views.returned_turns));
  for (const text of Object.values(tight.views)) assert.ok(count(text) <= 60);

  // The system object really passes the turns on, through getContext() and through the runtime.
  const context = { activeTurns: turns };
  const adapter = { embeddings: {}, close() {}, getActiveKnowledgeMemory: () => [], getActiveTurns: () => [] };
  const library = {
    createSQLiteAdapterWithEmbeddings: () => adapter,
    createMemory: () => ({ getContext: async () => context }),
    createMemoryRuntime: () => ({ beforeModelCall: async () => ({ context, prompt: '- a fact' }) }),
    formatContextForPrompt: () => '- a fact',
  };
  for (const name of ['memory_layer_default', 'memory_layer_best']) {
    const recalled = await SYSTEMS[name].create({ library, budget: 1000, countTokens: count }).recall('?');
    assert.deepEqual(Object.keys(recalled), ['main', ...Object.keys(SYSTEMS[name].views)]);
    assert.ok(recalled.main.includes('MySQL') && recalled.main.includes('- a fact'));
  }
  const runtime = await createVariant({ sessions: 'thread', runtime: true }, { library, budget: 1000, countTokens: count }).recall('?');
  assert.ok(runtime.main.includes('MySQL') && runtime.memory_text === '- a fact');
});

test('keyword search finds the messages that share rare words, the latest among equals', async () => {
  const search = SYSTEMS.keywords.create({ budget: 1000, countTokens: (text) => text.length });
  const say = (day, user, speaker = 'user') => search.exchange({ at: NOW + day * 86_400_000, speaker, user, assistant: 'The database for Kestrel is Cassandra.' });
  assert.equal((await search.recall('What is the database for Kestrel?')).main, '');
  await say(0, 'The database for Kestrel is MySQL.');
  await say(1, 'The database for Kestrel is SQLite.');
  await say(2, 'The database for Kestrel is MongoDB.', 'wren-agent');
  await say(3, 'The database for Kestrel is DynamoDB.');
  for (let i = 4; i < 20; i += 1) await say(i, 'The Kestrel folder is a mess.');
  const found = (await search.recall('What is the database for Kestrel?')).main.split('\n');
  assert.equal(found.length, 10);
  assert.deepEqual(found.slice(0, 5), [
    '[2023-06-01] user: The database for Kestrel is MySQL.',
    '[2023-06-02] user: The database for Kestrel is SQLite.',
    '[2023-06-03] wren-agent: The database for Kestrel is MongoDB.',
    '[2023-06-04] user: The database for Kestrel is DynamoDB.',
    '[2023-06-15] user: The Kestrel folder is a mess.',
  ], 'every match on the rare word, then the latest of the rest');
  assert.equal((await search.recall('And what is this?')).main, '', 'common words alone find nothing');

  const small = SYSTEMS.keywords_full.create({ budget: 110, countTokens: (text) => text.length });
  await small.exchange({ at: NOW, speaker: 'user', user: 'The database for Kestrel is MySQL.', assistant: 'Noted.' });
  for (let i = 1; i < 9; i += 1) await small.exchange({ at: NOW + i * 86_400_000, speaker: 'user', user: 'The Kestrel folder is a mess.', assistant: 'Oh.' });
  const kept = (await small.recall('What is the database for Kestrel?')).main;
  assert.ok(kept.startsWith('[2023-06-01] user: The database for Kestrel is MySQL.\n[2023-06-09]'), 'out of room, the weakest match goes');
});

test('corrections, and only corrections, go through the correction function', async () => {
  const seen = [];
  const system = { exchange: async () => seen.push('exchange'), correct: async (c) => seen.push(c) };
  const life = createLife(2, 'quick');
  for (const e of life.exchanges) await live(system, e);
  const corrections = seen.filter((x) => x !== 'exchange');
  assert.equal(corrections.length, life.exchanges.filter((e) => e.event?.kind === 'correct').length);
  assert.ok(corrections.length > 0);
  for (const c of corrections) {
    assert.ok(c.rightStatement.includes(c.rightValue) && c.wrongStatement.includes(c.wrongValue));
    assert.notEqual(c.rightValue, c.wrongValue);
  }
  let exchanged = 0;
  await CORRECTIONS.conversation(null, corrections[0], { exchange: () => (exchanged += 1) });
  assert.equal(exchanged, 1);
});

test('the simulated clock is the only time the library sees', () => {
  startClock(NOW);
  try {
    assert.equal(Date.now(), NOW);
    assert.equal(new Date().getTime(), NOW);
    moveTo(NOW + 5000);
    assert.equal(Date.now(), NOW + 5000);
    assert.throws(() => moveTo(NOW), /backwards/);
    assert.equal(new Date(0).getTime(), 0);
  } finally {
    stopClock();
  }
  assert.ok(Math.abs(Date.now() - NOW) > 1000);
  assert.throws(() => assertNoRealTime([{ created_at: Date.now() / 1000 }], NOW, NOW + 1), /real time/);
});

test('intervals', () => {
  assert.deepEqual(over([1, 1, 1]), { mean: 1, low: 1, high: 1, lives: 3 });
  const { mean, low, high } = over([0.4, 0.5, 0.6], { rate: true });
  assert.ok(Math.abs(mean - 0.5) < 1e-9 && Math.abs(low - 0.2516) < 1e-3 && Math.abs(high - 0.7484) < 1e-3);
  assert.equal(over([0, 0.1], { rate: true }).low, 0, 'a share is not negative');
  assert.ok(over([0, 0.1], { signed: true }).low < 0, 'a difference can be');
  assert.equal(over([null, null]).mean, null);
});

test('final seeds cannot be run by accident', () => {
  const run = (...args) => spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', cwd: join(fileURLToPath(import.meta.url), '../../..') });
  assert.match(run('dev', '--seeds', '9001').stderr, /final run only/);
  assert.match(run('final').stderr, /run once/);
});
