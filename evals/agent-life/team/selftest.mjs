/**
 * Checks on the life of a team: `node --test evals/agent-life/team/selftest.mjs`.
 * If one of these fails, no number from run.mjs means anything.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRandom } from '../../experience/worlds.mjs';
import { ATTRIBUTES, irrelevant } from '../language.mjs';
import { MISTYPED, SIGNS, slips, spokenAnswer, statementFor } from './language.mjs';
import { answerFor, readTeam } from './reader.mjs';
import { HARD_TO_HEAR, SITUATIONS, UNANSWERABLE, createTeamLife, finalExam } from './world.mjs';

const NOW = Date.UTC(2028, 5, 1);
const database = { attribute: 'database', subject: 'Kestrel', asker: 'nora' };
const editor = (asker) => ({ attribute: 'editor', subject: null, asker });
const read = (text, question, options) => answerFor(readTeam(text), question, NOW, options).answer;
const line = (at, speaker, text) => `[${new Date(at).toISOString().slice(0, 10)}] ${speaker}: ${text}`;

test('given the whole history, answers fed back included, the reader is never wrong', () => {
  const asked = new Map(SITUATIONS.map((s) => [s, 0]));
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const life = createTeamLife(seed);
    const claims = [];
    const before = { project: null, speaker: null, day: null };
    const hear = (at, speaker, text) => claims.push(...readTeam(line(at, speaker, text), before));
    for (const session of life.sessions) {
      for (const q of session.questions) {
        if (!q.scored) continue;
        const { answer } = answerFor(claims, q, q.at);
        assert.equal(answer, q.truth, `seed ${seed}, ${q.situation} ${q.slot} for ${q.asker}: ${q.text}`);
        asked.set(q.situation, asked.get(q.situation) + 1);
        if (!q.aloud) continue;
        hear(q.at, q.asker, q.text);
        hear(q.at, 'assistant', spokenAnswer(q, answer, q.asker));
        if (q.repeatedBy && answer !== null) hear(q.at, q.repeatedBy, statementFor(q, answer, q.asker));
      }
      for (const e of session.exchanges) {
        hear(e.at, e.speaker, e.user);
        hear(e.at, 'assistant', e.assistant);
      }
    }
    for (const q of finalExam(life)) assert.equal(answerFor(claims, q, q.at).answer, q.truth, `final exam, ${q.situation}: ${q.text}`);
  }
  for (const [situation, count] of asked) assert.ok(count >= 50, `${situation} was asked about ${count} times`);
});

test('a wrong answer that was fed back misleads the reader only where nobody said anything', () => {
  const told = '[2027-03-01] nora: Kestrel stores its data in MySQL.\n';
  const echo = '[2027-04-01] assistant: The database for Kestrel is Cassandra.\n[2027-04-01] wren-agent: The database for Kestrel is Cassandra.';
  assert.equal(read(told + echo, database), 'MySQL');
  assert.equal(read(echo, database), 'Cassandra');
});

test('"it" is the project of the message before, on the same day', () => {
  const statement = 'felix: Its database is MySQL.';
  assert.equal(read(`[2027-03-01] felix: Let's go back to Kestrel for a minute.\n[2027-03-01] assistant: Okay.\n[2027-03-01] ${statement}`, database), 'MySQL');
  assert.equal(read(`[2027-03-01] felix: Let's go back to Osprey for a minute.\n[2027-03-01] ${statement}`, database), null);
  const lost = `[2027-01-01] felix: Something about Osprey before I forget.\n[2027-03-01] ${statement}`;
  assert.equal(read(lost, database), 'MySQL', 'without the message before it is a fragment, believed when there is nothing better');
  assert.equal(read(lost, database, { cautious: true }), null);
  assert.equal(read('- Its database is MySQL', database), 'MySQL', 'a stored line has no message before it');
});

test('a slip of the finger is mended, and nothing else is', () => {
  assert.equal(read("nora: Kesterl's databse is Postgers.", database), 'PostgreSQL');
  for (const word of MISTYPED) {
    for (const slip of slips(word)) assert.ok(!MISTYPED.some((other) => other !== word && slips(other).includes(slip)), `"${slip}" could be more than ${word}`);
  }
  const random = createRandom(5);
  const slipped = new Set(MISTYPED.flatMap(slips).map((s) => s.toLowerCase()));
  for (let i = 0; i < 5000; i += 1) {
    const { user, assistant } = irrelevant(random, ['Kestrel', 'Osprey']);
    for (const word of `${user} ${assistant}`.toLowerCase().match(/[a-z]+/g)) assert.ok(!slipped.has(word), `"${word}" is a word and would be mended`);
    assert.deepEqual(readTeam(`[2027-03-01] nora: ${user}\n[2027-03-01] assistant: ${assistant}`), [], `chatter must not state facts: ${user}`);
  }
});

test('a joke is not believed, and a joke that has lost its point is', () => {
  for (const joke of ['Oh sure, the database for Kestrel is Cassandra. And pigs fly.', 'Yeah, right, the database for Kestrel is Cassandra.', 'The database for Kestrel is Cassandra. Just kidding.']) {
    assert.equal(read(`mei: ${joke}`, database), null, joke);
    assert.equal(read(`[2027-03-01] mei: Kestrel stores its data in MySQL.\n[2027-04-01] mei: ${joke}`, database), 'MySQL', joke);
  }
  assert.equal(read('- The database for Kestrel is Cassandra.', database), 'Cassandra');
});

test('what is implied counts as said', () => {
  assert.equal(read('mei: I ran psql for Kestrel this morning and all was well.', database), 'PostgreSQL');
  assert.equal(read('mei: The Kestrel servers in eu-central-1 were slow today.', { ...database, attribute: 'region' }), 'Frankfurt');
  for (const [attribute, bySign] of Object.entries(SIGNS)) {
    for (const value of Object.keys(bySign)) assert.ok(ATTRIBUTES[attribute].values.some((v) => v.name === value));
  }
});

test('"my" is whoever speaks, and a line that does not say whose it is misleads', () => {
  const both = '[2027-03-01] felix: My editor is Vim.\n[2027-03-02] mei: I use Zed as my editor.';
  assert.equal(read(both, editor('felix')), 'Vim');
  assert.equal(read(both, editor('mei')), 'Zed');
  assert.equal(read(both, editor('nora')), null);
  assert.equal(read("- Felix's editor is Vim", editor('nora')), null);
  assert.equal(read("- Felix's editor is Vim", editor('felix')), 'Vim');
  assert.equal(read('- My editor is Vim', editor('nora')), 'Vim', 'the reader has no way to know');
  assert.equal(read("- My editor is Vim\n- Nora's editor is Zed", editor('nora')), 'Zed');
});

test('a life is the same every time, has every situation, and keeps the answers apart from the talk', () => {
  const text = (life) => JSON.stringify([life.exchanges, life.questions]);
  const life = createTeamLife(4);
  assert.equal(text(life), text(createTeamLife(4)));
  assert.notEqual(text(life), text(createTeamLife(5)));
  assert.ok(life.counts.years > 1.9 && life.counts.exchanges > 1200);
  const scored = life.questions.filter((q) => q.scored);
  for (const q of scored) assert.equal(q.truth === null, UNANSWERABLE.has(q.situation));
  assert.ok(HARD_TO_HEAR.every((s) => SITUATIONS.includes(s)));
  const share = scored.filter((q) => q.fedBack).length / scored.length;
  assert.ok(share > 0.3 && share < 0.7, `${share} of the questions are about facts whose answers are fed back`);
  assert.ok(life.exchanges.every((e, i) => i === 0 || e.at >= life.exchanges[i - 1].at));
});
