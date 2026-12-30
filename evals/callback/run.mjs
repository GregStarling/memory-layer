/**
 * Does memory say so when an answer it gave has changed, and is what it says worth hearing?
 *
 *   npm run build && node evals/callback/run.mjs --seeds 1,2,3 [--size quick] [--out file.json]
 *
 * An agent lives one of the lives of evals/agent-life with this package's build as its memory. It
 * keeps every answer it is given. After each session it asks memory what has changed, takes that
 * over, and keeps the answer anew. A referee knows the truth, and asks every kept question again.
 * The rivals choose as many kept answers to ask again as memory did, each in its own way. They
 * speak under the same condition: when the answer is another one, with what was told then in view.
 *
 * The reader of evals/agent-life stands in for the host's model. No key, no network.
 */
import { writeFileSync } from 'node:fs';

import { contentStems } from '../../dist/adapters/shared/index.js';
import { createMemory, createSQLiteAdapterWithEmbeddings, formatContextForPrompt } from '../../dist/index.js';
import { moveTo, realNow, startClock, stopClock } from '../agent-life/clock.mjs';
import { answer, readText } from '../agent-life/reader.mjs';
import { createLife } from '../agent-life/world.mjs';
import { argument, interval, mean } from '../experience/runner.mjs';

const SCOPE = {
  tenant_id: 'callback',
  system_id: 'assistant',
  workspace_id: 'office',
  scope_id: 'my-agent',
};
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WEEK = 7 * 24 * HOUR;
/** What a fixed threshold on the similarity of question and statement would be, the best of 0.5, 0.35, 0.25 and 0.18 on seeds 1 to 4. */
const SIMILAR = 0.18;

const day = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
const shared = (a, b) => [...a].filter((stem) => b.has(stem)).length;
const cosine = (a, b) => shared(a, b) / Math.sqrt(Math.max(1, a.size * b.size));

/** How each rival chooses. `news` are the statements of a session, `kept` is newest first. */
const RIVALS = {
  'newest answers': (kept) => kept,
  'two shared words': (kept, news) =>
    kept.filter(({ stems, told }) => news.some((said) => shared(new Set([...stems, ...contentStems(told ?? '')]), said) >= 2)),
  'fixed similarity': (kept, news) => kept.filter(({ stems }) => news.some((said) => cosine(stems, said) >= SIMILAR)),
  /** At its best: it knows which statement corrects which, and hears only of what it was told. */
  'correction lineage': (kept, _, corrected) => kept.filter(({ slot, told }) => told !== null && corrected.has(slot)),
};

async function live(seed, size) {
  const life = createLife(seed, size);
  startClock(life.sessions[0].at - HOUR);
  const started = realNow();
  const adapter = createSQLiteAdapterWithEmbeddings(':memory:');
  const questions = new Map();
  let asks = 0;
  let totalReaderCalls = 0;
  const read = (text, question) => answer(readText(text), questions.get(question), Date.now()).answer;
  const memory = createMemory({
    adapter,
    embeddingAdapter: adapter.embeddings,
    scope: SCOPE,
    sessionId: 'life',
    closeAdapter: false,
    policies: { context: { tokenBudget: 4000 } },
    experimentalAutoRecheck: true,
    answerFrom: (context, question) => {
      totalReaderCalls += 1;
      asks += 1;
      return read(formatContextForPrompt(context), question);
    },
  });
  const truthOf = ({ slotIndex }, session) => life.slots[slotIndex].eras.findLast((era) => era.session <= session)?.value ?? null;

  /** What each of them believes of a question, and the statements that was read from. */
  const believers = Object.fromEntries(['memory', ...Object.keys(RIVALS)].map((name) => [name, { kept: new Map(), notices: [], found: 0, asks: 0 }]));
  const missed = Object.fromEntries(Object.keys(believers).map((name) => [name, new Map()]));
  let useful = 0;
  let every = 0;
  let maintained = life.sessions[0].at;

  /** One call looks at 100 kept answers and the next goes on from there. */
  async function allPending(kept) {
    let pending = [];
    for (let looked = 0; looked < kept; looked += 100) pending = await memory.callbacks.pending();
    return pending;
  }

  const statementsOf = (context) =>
    (context.recall?.statements ?? []).map(({ turnId: id, saidAt: at, speaker, text }) => ({
      id,
      at,
      speaker,
      text,
    }));
  /** The answer that is read from what is found now and from what was told then. */
  function readBoth(told, found, question) {
    const all = new Map([...told, ...found].map((said) => [`${said.id} ${said.text}`, said]));
    const statements = [...all.values()].sort((a, b) => a.at - b.at || a.id - b.id);
    return {
      said: read(statements.map(({ at, speaker, text }) => `- [${day(at)}] ${speaker}: ${text}`).join('\n'), question),
      statements,
    };
  }

  for (const session of life.sessions) {
    moveTo(session.at - 2 * MINUTE);
    if (session.at - maintained >= WEEK) {
      await memory.runMaintenance();
      maintained = session.at;
    }
    moveTo(session.at - MINUTE);
    for (const question of session.questions) {
      questions.set(question.text, question);
      const context = await memory.getContext(question.text, {
        keep: question.text,
      });
      const said = read(formatContextForPrompt(context), question.text);
      for (const { kept } of Object.values(believers)) {
        kept.delete(question.text);
        kept.set(question.text, {
          question,
          said,
          statements: statementsOf(context),
        });
      }
      await memory.processExchange(question.text, said === null ? "I don't know." : `${said}.`, {}, context.receipt);
    }
    for (const exchange of session.exchanges) {
      moveTo(exchange.at);
      await memory.processExchange(exchange.user, exchange.assistant, {
        user: exchange.speaker,
      });
    }
    moveTo(Math.max(Date.now(), session.at + 11 * HOUR));

    const kept = [...questions.values()];
    every += kept.length;
    const before = Object.fromEntries(Object.entries(believers).map(([name, one]) => [name, new Map([...one.kept].map(([text, { said }]) => [text, said]))]));
    const contexts = new Map();
    const askNow = async (text) => {
      if (!contexts.has(text)) contexts.set(text, await memory.getContext(text, { inspectOnly: true }));
      return contexts.get(text);
    };
    const note = (name, question, now) =>
      believers[name].notices.push({
        of: `${question.slot}@${session.index}`,
        isUseful: now === truthOf(question, session.index),
      });

    asks = 0;
    // Whatever is still pending is all there is, so only the last list counts.
    for (const { question: text, now } of await allPending(believers.memory.kept.size)) {
      const { question } = believers.memory.kept.get(text);
      note('memory', question, now);
      const again = await memory.getContext(text, { keep: text });
      believers.memory.kept.set(text, {
        question,
        said: now,
        statements: statementsOf(again),
      });
    }
    believers.memory.asks += asks;

    const news = session.exchanges.map(({ user }) => contentStems(user));
    const corrected = new Set(session.exchanges.flatMap(({ event }) => event?.slot.id ?? []));
    for (const [name, choose] of Object.entries(RIVALS)) {
      const believer = believers[name];
      const newestFirst = [...believer.kept].reverse().map(([text, { said, question }]) => ({
        text,
        told: said,
        slot: question.slot,
        stems: contentStems(text),
      }));
      const chosen = choose(newestFirst, news, corrected).slice(0, asks);
      believer.asks += chosen.length;
      for (const { text } of chosen) {
        const held = believer.kept.get(text);
        const { said, statements } = readBoth(held.statements, statementsOf(await askNow(text)), text);
        if (said === held.said) continue;
        note(name, held.question, said);
        believer.kept.set(text, { ...held, said, statements });
      }
    }

    // Of an answer that is right nothing useful can be said, so the referee need not ask for it.
    for (const question of kept) {
      const { text } = question;
      const truth = truthOf(question, session.index);
      const wrong = Object.keys(believers).filter((name) => before[name].get(text) !== truth);
      for (const name of Object.keys(believers)) if (!wrong.includes(name)) missed[name].delete(text);
      if (wrong.length === 0) continue;
      const context = await askNow(text);
      if (read(formatContextForPrompt(context), text) !== truth) continue;
      for (const name of wrong) {
        if (missed[name].get(text) === truth) continue;
        missed[name].set(text, truth);
        const believer = believers[name];
        believer.useful = (believer.useful ?? 0) + 1;
        if (believer.kept.get(text).said === truth) believer.found += 1;
      }
    }
    useful = believers.memory.useful ?? 0;
  }
  adapter.close();
  stopClock();
  const summary = Object.fromEntries(
    Object.entries(believers).map(([name, { notices, found, useful: all = 0, asks: made }]) => {
      const events = new Map();
      for (const { of, isUseful } of notices) events.set(of, (events.get(of) ?? false) || isUseful);
      return [
        name,
        {
          notices: notices.length,
          usefulNotices: notices.filter(({ isUseful }) => isUseful).length,
          events: events.size,
          usefulEvents: [...events.values()].filter(Boolean).length,
          found,
          useful: all,
          asks: made,
        },
      ];
    }),
  );
  return {
    seed,
    size,
    useful,
    every,
    totalReaderCalls,
    seconds: Math.round((realNow() - started) / 1000),
    believers: summary,
  };
}

const share = (part, whole) => (whole === 0 ? 1 : part / whole);
const sum = (lives, pick) => lives.reduce((total, one) => total + pick(one), 0);

export function report(lives) {
  const of = (name, top, bottom) => (some) =>
    share(
      sum(some, (one) => one.believers[name][top]),
      sum(some, (one) => one.believers[name][bottom]),
    );
  const rows = Object.keys(lives[0].believers).map((name) => ({
    name,
    usefulNotices: interval(lives, of(name, 'usefulNotices', 'notices')),
    usefulEvents: interval(lives, of(name, 'usefulEvents', 'events')),
    found: interval(lives, of(name, 'found', 'useful')),
    work: interval(lives, (some) =>
      share(
        sum(some, (one) => one.believers[name].asks),
        sum(some, (one) => one.every),
      ),
    ),
  }));
  const gain = interval(lives, (some) => of('memory', 'found', 'useful')(some) - of('two shared words', 'found', 'useful')(some));
  return {
    rows,
    gainOverTwoSharedWords: gain,
    secondsPerLife: Math.round(mean(lives.map(({ seconds }) => seconds))),
  };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const seeds = argument('seeds', '1,2,3,4').split(',').map(Number);
  const size = argument('size', 'quick');
  const lives = [];
  for (const seed of seeds) {
    lives.push(await live(seed, size));
    console.error(JSON.stringify(lives.at(-1)));
  }
  const result = { ...report(lives), lives };
  const percent = ({ estimate, low, high }) => `${(100 * estimate).toFixed(1)}% [${(100 * low).toFixed(1)}, ${(100 * high).toFixed(1)}]`;
  for (const { name, usefulNotices, found, work } of result.rows) {
    console.log(`${name.padEnd(20)} useful notices ${percent(usefulNotices)}  changes found ${percent(found)}  work ${percent(work)}`);
  }
  console.log(`better than two shared words by ${percent(result.gainOverTwoSharedWords)}`);
  console.log('All reader calls including keeps and in-session rechecks:', sum(lives, (life) => life.totalReaderCalls));
  const out = argument('out', null);
  if (out) writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
}
