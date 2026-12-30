/**
 * The systems of ../systems.mjs as a team uses them.
 *
 * A plain transcript has one kind of user, so each message there starts with the name of whoever
 * wrote it, and a search can find the name. memory-layer gets the name as the `user` of
 * `processExchange()`, as documented. All of them are asked "nora: What is my editor?".
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { SCOPE, openManager } from '../../../benchmarks/scale/lib.mjs';
import { SYSTEMS, createVariant, viewsOfContext } from '../systems.mjs';

const BASELINES = ['none', 'recent', 'keywords', 'keywords_full', 'vectors', 'vectors_dated', 'full', 'full_200k'];
const { views } = SYSTEMS.memory_layer_default;

function withNames(system) {
  const named = (e) => (e.speaker === 'user' ? e : { ...e, speaker: 'user', user: `${e.speaker}: ${e.user}` });
  return { ...system, exchange: (e) => system.exchange(named(e)), correct: (c, e) => system.correct(c, named(e)) };
}

export const TEAM_SYSTEMS = {
  ...Object.fromEntries(BASELINES.map((name) => [name, { ...SYSTEMS[name], create: (o) => withNames(SYSTEMS[name].create(o)) }])),
  memory_layer_daily: { label: 'memory-layer defaults, a session a day', views, create: (o) => createVariant({ sessions: 'daily' }, o) },
  memory_layer_default: { label: 'memory-layer defaults, one session', views, create: (o) => createVariant({ sessions: 'thread' }, o) },
  memory_layer_best: { ...SYSTEMS.memory_layer_best, label: 'memory-layer best offline, one session' },
};

/** memory-layer defaults on a database file that already holds years of something else. */
export function createOnFile({ library, budget, countTokens }, path, daily) {
  const open = (session) => openManager(library, path, session, { policies: { context: { tokenBudget: budget } } });
  let memory = open('team-0');
  return {
    startDay: async (index) => {
      if (!daily) return;
      await memory.close();
      memory = open(`team-${index}`);
    },
    exchange: (e) => memory.processExchange(e.user, e.assistant, { user: e.speaker }),
    recall: async (question) => {
      const context = await memory.getContext(question);
      return viewsOfContext(library.formatContextForPrompt(context), context.activeTurns, budget, countTokens).views;
    },
    close: () => memory.close(),
  };
}

/** What was said in such a file, for the systems that keep a transcript. */
export async function hearFile(system, path, dist) {
  const Database = createRequire(join(dist, 'index.js'))('better-sqlite3');
  const db = new Database(path, { readonly: true });
  const turns = db.prepare('SELECT content, created_at FROM turns WHERE scope_id = ? ORDER BY id').iterate(SCOPE.scope_id);
  let question = null;
  // The generator lets the user and the agent speak in turn.
  for (const { content, created_at } of turns) {
    if (question === null) question = content;
    else {
      await system.exchange({ at: created_at * 1000, speaker: 'user', user: question, assistant: content });
      question = null;
    }
  }
  db.close();
}
