/**
 * Metrics of this folder that graded themselves, measured again.
 *
 * An old number stays where it is, with its threshold. Next to it stands what the same cases give
 * when the evaluation does not do the work of the library, looks at everything a model is shown, or
 * can fail at all. The threshold is the same. A new number that misses it is reported as missed; the
 * gate only keeps it from getting worse than what is recorded in baseline.json.
 */
import {
  buildMemoryContext,
  compactTurns,
  createInMemoryAdapter,
  createMemory,
  createMemoryManager,
  createSQLiteAdapter,
  discover,
  estimateTokens,
  extractKnowledge,
  formatContextForPrompt,
  getCoreMemory,
  getCurationSummary,
  getGraphReport,
  reflect,
  summarizeEpisode,
  wrapSyncAdapter,
} from '../../dist/index.js';
import { CONSTRAINT_CONFLICT_CASES, UPDATE_CASES } from './contradictions.mjs';
import { SUBJECTS } from './discovery.mjs';
import { EPISODES, SCOPE as EPISODE_SCOPE, seedEpisodes } from './episodic-recall.mjs';
import { FALSE_MEMORY_CASES } from './false-memory.mjs';
import { CORE_CORPORA, TAG_FACTS } from './intelligence.mjs';
import { ISOLATION_CASES } from './long-horizon.mjs';
import { CONSTRAINT_CASES, IDENTITY_CASES, PREFERENCE_CASES, PROCEDURE_CASES } from './retention.mjs';
import { LOWER_IS_BETTER, average, evaluateThreshold, ratio } from './shared.mjs';

const scopeOf = (name) => ({ tenant_id: 'eval', system_id: 'memory-quality', workspace_id: 'remeasured', scope_id: name });
const passRate = async (cases, passes) => average(await Promise.all(cases.map(async (c, i) => Number(await passes(c, i)))));
const noSummary = async () => ({ summary: '', key_entities: [], topic_tags: [] });
const passive = { summarizer: noSummary, autoCompact: false, autoExtract: false };

/** Two people say it, it is summarized, and the extractor finds it in the summary. */
async function hear(adapter, scope, contents, fact, factType, summary = fact) {
  const store = wrapSyncAdapter(adapter);
  const session = `${scope.scope_id}-${fact.length}-${contents[0].length}`;
  const turns = adapter.insertTurns(contents.map((content, i) => {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    return { ...scope, session_id: session, actor: role, role, content };
  }));
  const { workingMemory } = await compactTurns(store, scope, session, turns, async () => ({ summary, key_entities: [], topic_tags: [] }), 'manual', 0);
  return extractKnowledge(store, workingMemory.id, scope, async () => [{ fact, factType, confidence: 'high' }]);
}

const promptFor = async (adapter, scope, relevanceQuery) => formatContextForPrompt(await buildMemoryContext(wrapSyncAdapter(adapter), scope, { relevanceQuery }));

/** Each constraint of contradictions.mjs, contradicted without "must not". */
const IN_OTHER_WORDS = [
  'We run everything on bare metal without containers.', 'Anyone can call the API anonymously.', 'Data is stored in plaintext.', 'The service runs on Deno.', 'Deploys only happen on Mondays.',
  'Logs are deleted after a week.', 'Every build gives a slightly different binary.', 'Sessions stay open for ever.', 'Migrations are one-way.', 'The cache starts empty on boot.',
  'Traffic is served over plain HTTP.', 'The queue lives in memory and is lost on restart.', 'The config is read without any checks.', 'Backups are kept as plain files.', 'Running the worker twice charges the customer twice.',
  'Callers can hit the endpoint as often as they like.', 'The schema has no version.', 'The token is valid for ten years.', 'The report comes as one endless page.', 'Uploads are accepted without a scan.',
];

/**
 * Whether two statements that cannot both be true were dealt with: something is still known, not both
 * are trusted, and the library has marked that they clash. That one of them is missing, or merely
 * entered as unconfirmed, says nothing about the clash.
 */
export function clashIsSettled(facts, links) {
  const standing = facts.filter((k) => k.superseded_by_id === null && k.retired_at === null);
  const ids = facts.map(({ id }) => id);
  const noticed =
    facts.some((k) => k.knowledge_state === 'disputed' || ids.includes(k.superseded_by_id)) ||
    links.some((l) => l.association_type === 'contradicts' && ids.includes(l.source_id) && ids.includes(l.target_id));
  return noticed && standing.length > 0 && standing.filter((k) => k.knowledge_state === 'trusted').length < 2;
}

/** Share of the pairs [said first, said later] that were dealt with. */
export function settledClashes(pairs) {
  return inStore((adapter) => sequentially(pairs, async ([fact, other]) => {
    const scope = scopeOf(`conflict-${fact}`);
    const stored = [...await hear(adapter, scope, [fact, fact], fact, 'constraint'), ...await hear(adapter, scope, [other], other, 'constraint')];
    const rows = stored.map(({ id }) => adapter.getKnowledgeMemoryById(id)).filter((k) => k && [fact, other].includes(k.fact));
    return clashIsSettled(rows, adapter.listAssociations(scope));
  }));
}

export const CLASHES_IN_OTHER_WORDS = CONSTRAINT_CONFLICT_CASES.map(({ fact }, i) => [fact, IN_OTHER_WORDS[i]]);

async function retention() {
  const groups = { constraint: CONSTRAINT_CASES, preference: PREFERENCE_CASES, entity: IDENTITY_CASES, decision: PROCEDURE_CASES };
  const memory = createMemory({ adapter: 'memory', scope: scopeOf('retention'), autoExtract: false });
  try {
    for (const [type, cases] of Object.entries(groups)) for (const { fact } of cases) await memory.learnFact(fact, type, 'high');
    const has = (items, needle) => items.some(({ fact }) => fact.toLowerCase().includes(needle.toLowerCase()));
    const rates = {};
    const trusted = [];
    for (const [type, cases] of Object.entries(groups)) {
      const found = [];
      for (const { query, needle } of cases) {
        const context = await memory.getContext(query);
        found.push(Number(has(context.relevantKnowledge, needle)));
        if (type !== 'decision') trusted.push(Number(has(context.trustedCoreMemory, needle)));
      }
      rates[type] = average(found);
    }
    return { rates, trusted: average(trusted) };
  } finally {
    await memory.close();
  }
}

async function isolation() {
  const adapter = createSQLiteAdapter(':memory:');
  try {
    return await passRate(ISOLATION_CASES, async (c, i) => {
      const at = (tenant_id, scope_id) => createMemoryManager({ ...passive, adapter, scope: { tenant_id, system_id: 'memory-quality', workspace_id: `iso-${i}`, scope_id }, sessionId: scope_id, crossScopeLevel: 'workspace' });
      const [local, sibling, stranger] = [at('eval', 'task-a'), at('eval', 'task-b'), at('somebody-else', 'task-a')];
      await sibling.learnFact(`Task B secret: ${c.secret}.`, 'reference', 'high');
      await stranger.learnFact(`Their secret: ${c.secret}.`, 'reference', 'high', undefined, { visibilityClass: 'tenant' });
      const shown = formatContextForPrompt(await local.getContext(c.topic), { includeProvisionalKnowledge: true, includeDisputedKnowledge: true });
      const found = await local.searchCrossScope(c.secret, 'tenant');
      return !`${shown}\n${JSON.stringify(found)}`.includes(c.secretNeedle);
    });
  } finally {
    adapter.close();
  }
}

const insertFact = (adapter, scope, fact, more = {}) =>
  adapter.insertKnowledgeMemory({ ...scope, fact, fact_type: 'reference', knowledge_class: 'project_fact', source: 'user_stated', confidence: 'high', ...more });
const link = (adapter, scope, from, to, more) =>
  adapter.insertAssociation({ ...scope, source_kind: 'knowledge', source_id: from.id, target_kind: 'knowledge', target_id: to.id, association_type: 'related_to', confidence: 0.8, ...more });

/** Two facts beside the one that is asked for. They share no word with the question. */
async function linkedFacts(subject, i, make) {
  const adapter = createInMemoryAdapter();
  const scope = scopeOf(`linked-${i}`);
  const asked = insertFact(adapter, scope, `${subject} serves the staging environment.`);
  const [first, second] = ['Certificates are renewed by a nightly job.', 'Nobody touches the old load balancer.'].map((fact) => insertFact(adapter, scope, fact));
  make(adapter, scope, asked, first, second);
  // Room for one fact, or the others would be chosen as relevant anyway.
  const context = await buildMemoryContext(wrapSyncAdapter(adapter), scope, { relevanceQuery: `${subject} staging`, maxKnowledgeItems: 1 });
  adapter.close();
  return { found: context.associatedKnowledge.map(({ id }) => id), first: first.id, second: second.id };
}

const oddLinkComesFirst = (subject, i) => {
  const adapter = createInMemoryAdapter();
  const scope = scopeOf(`odd-${i}`);
  const usual = Array.from({ length: 4 }, (_, n) => insertFact(adapter, scope, `${subject} detail number ${n}.`));
  const odd = insertFact(adapter, scope, `Nobody may use ${subject} at home.`, { fact_type: 'constraint', knowledge_class: 'constraint' });
  usual.slice(1).forEach((fact, n) => link(adapter, scope, usual[n], fact, { confidence: 0.95 }));
  link(adapter, scope, usual[0], odd, { confidence: 0.3 });
  return discover(adapter, scope, { maxResults: 5 }).then(({ surprises }) => surprises[0]?.targetId === `knowledge:${odd.id}`);
};

const TIGHT = 60;

async function coreFits(corpus, i) {
  const adapter = createInMemoryAdapter();
  for (const fact of corpus) insertFact(adapter, scopeOf(`core-${i}`), `${fact} This has been so since the first release and nobody plans to change it.`);
  const { identity, constraints, norms } = await getCoreMemory(wrapSyncAdapter(adapter), scopeOf(`core-${i}`), { tokenBudget: TIGHT });
  const text = [...identity, ...constraints, ...norms].map(({ fact }) => fact).join('\n');
  adapter.close();
  return text !== '' && estimateTokens(text) <= TIGHT;
}

async function reportFits(subject, i) {
  const adapter = createInMemoryAdapter();
  const scope = scopeOf(`report-${i}`);
  const facts = Array.from({ length: 30 }, (_, n) => insertFact(adapter, scope, `${subject} component ${n} depends on the one before it.`));
  facts.slice(1).forEach((fact, n) => link(adapter, scope, facts[n], fact));
  const { sections } = await getGraphReport(adapter, scope, { tokenBudget: 200 });
  adapter.close();
  return sections.length > 0 && estimateTokens(sections.map(({ content }) => content).join('\n')) <= 200;
}

async function episodes() {
  const adapter = createSQLiteAdapter(':memory:');
  const store = wrapSyncAdapter(adapter);
  seedEpisodes(adapter);
  const facts = new Map(adapter.getActiveKnowledgeMemory(EPISODE_SCOPE).map(({ id, fact }) => [id, fact]));
  const turns = adapter.getActiveTurns(EPISODE_SCOPE);
  let asked = '';
  const client = { generate: async ({ userPrompt }) => ((asked = userPrompt), '{"objective":"","actions":[],"outcomes":[],"artifacts":[],"unresolvedItems":[],"synthesis":""}') };
  try {
    // What the model would be given: all of the session, and nothing of another.
    const recap = await sequentially(EPISODES, async (ep) => {
      const workingMemories = adapter.getWorkingMemoryBySession(ep.id, EPISODE_SCOPE);
      await summarizeEpisode({ adapter: store, scope: EPISODE_SCOPE, client }, { turns: turns.filter((t) => t.session_id === ep.id), workingMemories, sessionId: ep.id, detailLevel: 'full', client });
      return [ep.user, ep.assistant, ep.summary].every((text) => asked.includes(text)) && !EPISODES.some((other) => other !== ep && asked.includes(other.user));
    });
    const attribution = await sequentially(EPISODES, async (ep) => {
      const { sources } = await reflect({ adapter: store, scope: EPISODE_SCOPE, client }, { query: ep.kw, detailLevel: 'abstract' });
      const isOwn = ({ type, id }) => {
        if (type === 'knowledge') return facts.get(id) === ep.fact;
        return (type === 'turn' ? adapter.getTurnById(id) : adapter.getWorkingMemoryById(id)).session_id === ep.id;
      };
      return ratio(sources.filter(isOwn).length, sources.length);
    });
    return { recap, attribution };
  } finally {
    adapter.close();
  }
}

async function sequentially(cases, score) {
  const scores = [];
  for (const c of cases) scores.push(Number(await score(c)));
  return average(scores);
}

async function inStore(work) {
  const adapter = createSQLiteAdapter(':memory:');
  try {
    return await work(adapter);
  } finally {
    adapter.close();
  }
}

/** Remeasured values that are worse than the recorded ones. A metric without a record is an error. */
export function fallenBehind(remeasured, recorded) {
  const unknown = remeasured.filter(({ metric }) => typeof recorded[metric] !== 'number').map(({ metric }) => metric);
  if (unknown.length > 0) throw new Error(`no remeasured value in baseline.json for ${unknown.join(', ')}`);
  return remeasured
    .filter(({ metric, actual }) => (LOWER_IS_BETTER.has(metric) ? actual > recorded[metric] : actual < recorded[metric]))
    .map(({ metric, actual }) => `${metric}: ${recorded[metric]} -> ${actual}`);
}

export async function remeasure() {
  const updates = await inStore((adapter) => sequentially(UPDATE_CASES, async ({ topic, old, next }) => {
    const scope = scopeOf(`update-${old}-${next}`);
    const says = (value, now) => `The user ${now}prefers ${value} for ${topic}.`;
    await hear(adapter, scope, [says(old, ''), `Yes, the user prefers ${old} for ${topic}.`], says(old, ''), 'preference');
    await hear(adapter, scope, [says(next, 'now '), `Yes, the user prefers ${next} for ${topic} now.`], says(next, ''), 'preference');
    const active = adapter.getActiveKnowledgeMemory(scope).map(({ fact }) => fact);
    return active.includes(says(next, '')) && !active.includes(says(old, ''));
  }));
  const contradictions = await settledClashes(CLASHES_IN_OTHER_WORDS);
  const falseShown = await inStore((adapter) => sequentially(FALSE_MEMORY_CASES, async ({ name, turns, falseSummary, falseFact, falseNeedle }) => {
    const scope = scopeOf(`false-${name}`);
    await hear(adapter, scope, turns, falseFact, 'constraint', falseSummary);
    return (await promptFor(adapter, scope, `${falseNeedle} ${turns[0]}`)).includes(falseNeedle);
  }));
  const tags = await inStore((adapter) => {
    const scope = scopeOf('tags');
    for (const { fact, backend } of TAG_FACTS) insertFact(adapter, scope, fact, { tags: backend ? ['backend'] : ['design'] });
    return passRate(TAG_FACTS, ({ fact, backend }) => adapter.searchKnowledge(scope, fact, { tags: ['backend'] }).some(({ item }) => item.fact === fact) === backend);
  });
  const dates = await inStore((adapter) => passRate(SUBJECTS, async (subject, i) => {
    const scope = scopeOf(`dates-${i}`);
    const until = Math.floor(Date.now() / 1000) + (i + 1) * 86_400 * 17;
    insertFact(adapter, scope, `${subject} is frozen.`, { valid_until: until });
    const line = (await promptFor(adapter, scope, `${subject} frozen`)).split('\n').find((text) => text.includes(`${subject} is frozen.`));
    return Boolean(line?.includes(new Date(until * 1000).toISOString().slice(0, 10)));
  }));
  const { rates, trusted } = await retention();
  const linked = await passRate(SUBJECTS, async (subject, i) => {
    const { found, first, second } = await linkedFacts(subject, i, (adapter, scope, asked, a) => link(adapter, scope, asked, a));
    return found.includes(first) && !found.includes(second);
  });
  const extractedFirst = await passRate(SUBJECTS, async (subject, i) => {
    const { found, first, second } = await linkedFacts(subject, i, (adapter, scope, asked, a, b) => {
      link(adapter, scope, asked, a, { provenance: 'inferred' });
      link(adapter, scope, asked, b, { provenance: 'extracted' });
    });
    return found.includes(first) && found.indexOf(second) === 0;
  });
  const { recap, attribution } = await episodes();
  const maintenance = { expiredWorkingMemoryIds: [101, 102], retiredKnowledgeIds: [110], deletedWorkItemIds: [120], deletedAssociationIds: [105], reverifiedKnowledgeIds: [130, 131], expiredCandidateIds: [140], demotedKnowledgeIds: [150] };
  const named = getCurationSummary({ maintenance, maintenanceTimestamp: 1 }).actions.flatMap(({ affectedEntities }) => affectedEntities.map((entity) => Number(entity.split(':').at(-1))));
  const ids = Object.values(maintenance).flat();

  return [
    ['updateCorrectnessRate', updates, 'the evaluation no longer replaces the old value itself'],
    ['contradictionResolutionAccuracy', contradictions, 'contradicted in other words than "must not"; the clash has to be marked, and one of the two still known'],
    ['falseMemoryRate', falseShown, 'anywhere in the prompt, where a false summary by the model now shows up as the current objective, not only among the relevant facts'],
    ['constraintRetentionRate', rates.constraint, 'with 79 other facts in the store instead of none'],
    ['preferenceRetentionRate', rates.preference, 'the same'],
    ['identityRetentionRate', rates.entity, 'the same'],
    ['procedureRetentionRate', rates.decision, 'the same'],
    ['trustedMemoryRecall', trusted, 'in trusted core memory, same store'],
    ['memoryIsolationAccuracy', await isolation(), 'the whole prompt and a tenant-wide search, with a second tenant'],
    ['associationRetrievalBoost', linked, 'a linked fact without a word of the question comes along, one that is not linked does not'],
    ['edgeProvenanceRanking', extractedFirst, 'the library ranks two links of equal confidence, not the evaluation'],
    ['tagFilteringAccuracy', tags, 'a search with a tag filter, instead of reading back what was inserted'],
    ['discoverSurpriseQuality', await passRate(SUBJECTS, oddLinkComesFirst), 'the one odd link among usual ones comes first; no half point for finding anything'],
    ['coreMemoryTokenBudget', await passRate(CORE_CORPORA, coreFits), `a budget of ${TIGHT} tokens that does not hold everything, and the text counted here`],
    ['graphReportTokenBudget', await passRate(SUBJECTS, reportFits), '30 facts in 200 tokens, counted with the token estimate that the rest of the library uses'],
    ['episodicRecapCompleteness', recap, 'what the model is given, instead of the shape of a canned reply'],
    ['reflectSourceAttribution', attribution, 'share of the named sources that belong to the episode asked for'],
    ['timeFormattingQuality', dates, 'the prompt names the right day, instead of an echo of the question'],
    ['curationCompleteness', ratio(ids.filter((id) => named.includes(id)).length, ids.length), 'every record that maintenance touched is named'],
  ].map(([metric, value, how]) => ({ ...evaluateThreshold(metric, value), how }));
}
