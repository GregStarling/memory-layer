#!/usr/bin/env node
/**
 * Scores a build on every known-truth conversation under both laws.
 *
 *   node evals/known-truth/run.mjs [--dist <built library>] [--sqlite] [--out <file>]
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { conversations, FRAMES } from './conversations.mjs';
import { d1Breach, oldLawBreach } from './laws.mjs';

/** A short session must compact, or the extractor never runs. */
const monitor = { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 };

/** The trusted rows a build keeps after one conversation, each with the turns it lists as support. */
async function converse(build, turns, sqlite, n) {
  const adapter = sqlite ? build.createSQLiteAdapterWithEmbeddings(':memory:') : build.createInMemoryAdapterWithEmbeddings();
  const scope = { tenant_id: 't', system_id: 's', scope_id: `x${n}` };
  const memory = build.createMemory({
    adapter,
    embeddingAdapter: adapter.embeddings,
    scope,
    sessionId: `session-${n}`,
    closeAdapter: false,
    autoCompact: false,
    policies: { monitor },
  });
  const said = new Map();
  for (const turn of turns) said.set((await memory.processTurn(turn.role, turn.text)).id, turn);
  await memory.forceCompact();
  const rows = [];
  for (const row of await adapter.getActiveKnowledgeMemory(scope)) {
    if (row.knowledge_state !== 'trusted') continue;
    const evidence = await adapter.listKnowledgeEvidenceForKnowledge(row.id);
    const support = evidence.filter((e) => e.support_polarity === 'supports').flatMap((e) => said.get(e.turn_id) ?? []);
    rows.push({ ...row, support });
  }
  await memory.close();
  adapter.close?.();
  return rows;
}

export async function score(build, { sqlite = false, maxTurns, cases = conversations(maxTurns) } = {}) {
  const totals = {
    conversations: 0,
    trustedRows: 0,
    trustedRowsNotAboutOneValue: 0,
    listingAnotherStatement: 0,
    listingTheOpposite: 0,
    oldLaw: { tooLittleSupport: 0, deniedAsOftenAsSaid: 0 },
    d1Law: { noPersonSaidIt: 0, deniedLater: 0, replacedLater: 0, claimsOwedTrust: 0, claimsMissing: 0 },
  };
  for (const { frame, turns } of cases) {
    const rows = await converse(build, turns, sqlite, ++totals.conversations);
    const { values } = FRAMES[frame];
    const held = new Set();
    for (const row of rows) {
      const named = values.filter((value) => row.fact.toLowerCase().includes(value));
      if (named.length !== 1) {
        totals.trustedRowsNotAboutOneValue += 1;
        continue;
      }
      const claim = { value: named[0], polarity: /\b(not|never)\b/i.test(row.fact) ? 'no' : 'yes' };
      held.add(`${claim.value} ${claim.polarity}`);
      totals.trustedRows += 1;
      if (row.support.some((turn) => turn.value !== claim.value || turn.polarity !== claim.polarity)) totals.listingAnotherStatement += 1;
      if (row.support.some((turn) => turn.value === claim.value && turn.polarity !== claim.polarity)) totals.listingTheOpposite += 1;
      const old = oldLawBreach(turns, claim, row.knowledge_class);
      if (old) totals.oldLaw[old] += 1;
      const d1 = d1Breach(turns, claim);
      if (d1) totals.d1Law[d1] += 1;
    }
    for (const value of values) {
      for (const polarity of ['yes', 'no']) {
        if (d1Breach(turns, { value, polarity })) continue;
        totals.d1Law.claimsOwedTrust += 1;
        if (!held.has(`${value} ${polarity}`)) totals.d1Law.claimsMissing += 1;
      }
    }
  }
  return totals;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { dist: { type: 'string', default: 'dist' }, sqlite: { type: 'boolean' }, out: { type: 'string' } } });
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete process.env[key];
  const totals = await score(await import(pathToFileURL(resolve(values.dist, 'index.js')).href), values);
  console.log(JSON.stringify(totals, null, 2));
  if (values.out) writeFileSync(values.out, `${JSON.stringify(totals, null, 2)}\n`);
}
