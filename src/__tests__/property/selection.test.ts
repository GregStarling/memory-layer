/**
 * What a context chooses is what scoring every fact would choose: the same facts in the same
 * order, with the same scores to the last bit. The oracle below scores them all. The selector
 * reads from the indexes of SQLite and of Postgres, and from the list that a store without one gives.
 *
 * PROPERTY_RUNS=5000 looks as hard as the plan asks.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { NEVER_JUDGED } from '../../adapters/shared/input.js';
import { answersFrom } from '../../adapters/shared/ranks.js';
import { createSQLiteAdapter } from '../../adapters/sqlite/index.js';
import { normalizeScope } from '../../contracts/identity.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { NormalizedMemoryScope, ScopeLevel } from '../../contracts/identity.js';
import { DEFAULT_CONTEXT_POLICY } from '../../contracts/policy.js';
import type { ContextPolicy } from '../../contracts/policy.js';
import type { LinkedFacts, RankEntry, RankReply, RankRequest } from '../../contracts/ranking.js';
import { KNOWLEDGE_CLASSES } from '../../contracts/types.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type { KnowledgeMemory, KnowledgeState } from '../../contracts/types.js';
import { run } from '../../core/belief/program.js';
import type { KnowledgeSelectionReason } from '../../core/context.js';
import { rankKnowledge, relevantWords } from '../../core/retrieval.js';
import { normalizeFactText } from '../../core/extractor.js';
import { selectKnowledge } from '../../core/select.js';
import type { KnowledgeSelection, RankQuestion } from '../../core/select.js';
import { POSTGRES_ENABLED, openPostgres } from './backends.js';
import { check, createRng, violated } from './kit.js';
import type { Property, Rng } from './kit.js';

const NOW = 1_800_000_000;
const DAY = 86_400;
const WORDS = 'alpha bravo delta kilo tango zulu'.split(' ');
/** Words of one letter, and what a search takes apart in another way than ranking does. */
const ODD_WORDS = ['a', '7', 'café', 'naïve', '東京db', 'to-do', 'Bravo'];
const ASKED = [...WORDS, 'a', 'caf', 'cafe', 'na', 've', 'db', 'do'];
const STATES: KnowledgeState[] = ['trusted', 'trusted', 'trusted', 'provisional', 'disputed'];
/** Tenths, what lies between them, and the numbers next to a tenth. */
const TRUSTS = [
  0, 0.05, 0.3, 0.30000000000000004, 0.55, 0.7, 0.7999999999999999, 0.8, 0.8000000000000002, 0.93,
  1,
];

interface Fact {
  place: number;
  words: string[];
  state: KnowledgeState;
  /** What the store notes about how it was judged. */
  note: string | null;
  class: KnowledgeMemory['knowledge_class'];
  type: KnowledgeMemory['fact_type'];
  visibility: KnowledgeMemory['visibility_class'];
  slot: string | null;
  retired: boolean;
  trust: number;
  evidence: number;
  uses: number;
  contradiction: number;
  /** Seconds before now. */
  usedAgo: number;
  madeAgo: number;
}
interface Case {
  facts: Fact[];
  asked: string[];
  /** Which facts are hits of the words and of the vectors, and how well they fit. */
  lexical: Array<[fact: number, rank: number]>;
  semantic: Array<[fact: number, rank: number]>;
  policy: ContextPolicy;
  level: ScopeLevel;
  least: number;
  asOf: number | null;
  /** The slots that are left out where the store is asked for links, and how many facts it may name. */
  without: string[];
  limit: number;
}

const numbers = (rng: Rng): number => rng.pick([0, 0.05, 0.1, 0.25, 0.5, 1, 3]);

function generate(rng: Rng): Case {
  // One or few values in most stores, so that scores are often equal.
  const kinds = rng.pick([1, 1, 2, 2, Infinity]);
  const some = <T>(values: readonly T[]): T =>
    values[rng.int(Math.min(kinds, values.length)) % values.length];
  const isLarge = rng.chance(0.04);
  const count = isLarge ? 1_200 : rng.pick([0, 1, 5, 20, 60, 60, 300]);
  // If most facts are such as a look for links may not name, it ends early.
  const passed = isLarge ? rng.pick(['retired', 'slot', null] as const) : null;
  const longest = rng.pick([2, 4, 12]);
  // Words that no other fact has: without them, most facts share more than one word with a question.
  const own = rng.pick([0, 4]);
  // Some words are in most of the facts and some in one or two.
  const skew = rng.pick(isLarge ? [3, 6] : [1, 3, 6]);
  const word = (): string =>
    rng.chance(0.1) ? rng.pick(ODD_WORDS) : WORDS[Math.floor(rng.next() ** skew * WORDS.length)];
  const facts = Array.from({ length: count }, (_, i): Fact => {
    const words = Array.from({ length: 1 + rng.int(longest) }, word);
    const more = rng.chance(0.1) ? 2 * own : own;
    for (let j = 0; j < more; j += 1) words.push(`own${i}x${j}`);
    const isPassed = rng.chance(0.97) ? passed : null;
    return {
      place: rng.chance(0.7) ? 0 : rng.int(4),
      words,
      state: some(STATES),
      note: rng.chance(0.3) ? rng.pick(['kept_on_purpose', NEVER_JUDGED, 'looked at']) : null,
      class: some(KNOWLEDGE_CLASSES),
      type: some(['preference', 'decision', 'entity', 'constraint'] as const),
      visibility: rng.pick(['private', 'workspace', 'tenant'] as const),
      slot: isPassed === 'slot' ? 'db' : rng.chance(0.3) ? rng.pick(['db', 'os']) : null,
      retired: isPassed === 'retired',
      trust: kinds > 1 && rng.chance(0.2) ? rng.next() : some(TRUSTS),
      evidence: some([1, 2, 3, 9, 0]),
      uses: some([0, 3, 10, 40]),
      contradiction: some([0, 0.2, 0.25, 0.6, 1]),
      usedAgo: some([0, 60, DAY, 400 * DAY, -60]),
      madeAgo: some([DAY, 0, 400 * DAY]),
    };
  });
  const hits = (): Array<[number, number]> =>
    count === 0
      ? []
      : Array.from({ length: rng.int(6) }, () => [rng.int(count), rng.pick([1, 0.5, 0.01])]);
  const policy: ContextPolicy = {
    maxKnowledgeItems: rng.pick([1, 4, 12]),
    trustedCoreLimit: rng.pick([1, 8]),
  };
  for (const weight of [
    'lexicalWeight',
    'semanticWeight',
    'recencyWeight',
    'importanceWeight',
    'trustWeight',
    'evidenceWeight',
    'objectiveLinkWeight',
    'contradictionPenalty',
    'localTrustedBonus',
    'diversityPenalty',
  ] as const) {
    if (rng.chance(0.3)) policy[weight] = rng.chance(0.15) ? -numbers(rng) : numbers(rng);
  }
  if (rng.chance(0.3)) policy.evidenceSaturationCount = rng.pick([1, 5, 12]);
  if (rng.chance(0.3)) policy.maxPerFactType = rng.pick([1, 2, 5]);
  return {
    facts,
    asked: rng.chance(0.2)
      ? []
      : Array.from({ length: 1 + rng.int(passed ? 2 : 6) }, () =>
          rng.pick(passed ? WORDS.slice(0, 2) : ASKED),
        ),
    lexical: hits(),
    semantic: hits(),
    policy,
    level: rng.pick(['scope', 'scope', 'workspace', 'system', 'tenant'] as const),
    least: rng.pick([0, 0, 0.3, 0.8]),
    asOf: rng.chance(0.2) ? NOW - 60 : null,
    without: rng.pick([[], [], ['db'], ['db', 'os']]),
    limit: rng.pick(passed ? [16, 32] : [16, 32, 64, 200, 2_000]),
  };
}

/** The share of the words of a fact that are among the relevant ones. */
function linkOf(fact: string, relevant: ReadonlySet<string>): number {
  const words = new Set(
    fact
      .toLowerCase()
      .split(/[^a-z0-9]+/g)
      .filter((word) => word.length > 1),
  );
  return words.size > 0 ? [...words].filter((word) => relevant.has(word)).length / words.size : 0;
}

/** Every fact scored, and each time the best of those left: strictly by score, last use and id. */
function exhaustive(question: RankQuestion, facts: KnowledgeMemory[]) {
  const { policy } = question;
  const admitted = facts
    .filter((fact) => question.admits(fact) && fact.created_at <= (question.asOf ?? Infinity))
    .sort((a, b) => b.last_accessed_at - a.last_accessed_at || b.id - a.id);
  const candidates = admitted.map((item) => {
    const signals = {
      lexicalScore: question.lexicalRanks.get(item.id) ?? 0,
      semanticScore: question.semanticRanks.get(item.id) ?? 0,
      recencyScore:
        item.last_accessed_at > 0
          ? 1 / (1 + Math.max(0, question.now - item.last_accessed_at) / DAY)
          : 0,
      importanceScore: Math.min(1, item.access_count / 10),
    };
    const { trustScore, classImportanceScore, finalScore } = rankKnowledge({
      knowledge: item,
      ...signals,
      policy,
      scope: question.scope,
      objectiveLinkScore: linkOf(item.fact, question.relevant),
      preferLocalTrusted: true,
      preferLineageMemory: question.isWide,
    });
    return { item, base: finalScore, scores: { ...signals, trustScore, classImportanceScore } };
  });
  const left = new Set(candidates);
  /** What the chosen facts say. In a wide context another scope's copy takes no place. */
  const said = new Set<string>();

  const choose = (
    bucket: KnowledgeSelectionReason['bucket'],
    limit: number,
    belongs: (fact: KnowledgeMemory) => boolean,
    /** What the choice that this one goes on with has taken. */
    before: KnowledgeMemory[] = [],
  ) => {
    const chosen: KnowledgeMemory[] = [];
    const reasons: KnowledgeSelectionReason[] = [];
    while (chosen.length < limit) {
      let best: { of: (typeof candidates)[number]; penalty: number; score: number } | null = null;
      for (const of of left) {
        if (!belongs(of.item)) continue;
        if (question.isWide && said.has(normalizeFactText(of.item.fact))) continue;
        const taken = [...before, ...chosen];
        const alike = taken.filter((other) => other.fact_type === of.item.fact_type).length;
        if (alike >= policy.maxPerFactType) continue;
        const slot = taken.reduce(
          (sum, other) =>
            other.slot_key && other.slot_key === of.item.slot_key
              ? sum + policy.diversityPenalty
              : sum,
          0,
        );
        const penalty = alike * policy.diversityPenalty + slot;
        const score = of.base - penalty;
        if (!best || score > best.score) best = { of, penalty, score };
      }
      if (!best) break;
      left.delete(best.of);
      said.add(normalizeFactText(best.of.item.fact));
      const { item, scores } = best.of;
      chosen.push(item);
      reasons.push({
        knowledgeMemoryId: item.id,
        bucket,
        ...scores,
        diversityPenalty: best.penalty,
        finalScore: best.score,
        explanation: `${bucket}:${item.knowledge_state}:${item.knowledge_class}`,
      });
    }
    return { facts: chosen, reasons };
  };

  const isTrusted = (fact: KnowledgeMemory): boolean => fact.knowledge_state === 'trusted';
  // One place at least is for what the question finds.
  const hasHits = question.lexicalRanks.size + question.semanticRanks.size > 0;
  const most = Math.min(
    policy.trustedCoreLimit,
    Math.max(3, Math.floor(policy.maxKnowledgeItems / 2)),
    policy.maxKnowledgeItems - (hasHits ? 1 : 0),
  );
  const trustedCore = choose(
    'trusted_core',
    most,
    (fact) =>
      isTrusted(fact) && ['identity', 'constraint', 'preference'].includes(fact.knowledge_class),
  );
  const isKept = ({ knowledge_state: state, verification_notes: note }: KnowledgeMemory): boolean =>
    state === 'provisional' && ['kept_on_purpose', NEVER_JUDGED].includes(note!);
  const isStated = (fact: KnowledgeMemory): boolean => isTrusted(fact) || isKept(fact);
  const isHit = ({ id }: KnowledgeMemory): boolean =>
    question.lexicalRanks.has(id) || question.semanticRanks.has(id);
  const places = most - trustedCore.facts.length;
  const kept = choose(
    'provisional',
    places,
    (fact) =>
      isKept(fact) && ['identity', 'constraint', 'preference'].includes(fact.knowledge_class),
  );
  const free = policy.maxKnowledgeItems - trustedCore.facts.length - kept.facts.length;
  const room = Math.min(policy.taskRelevantLimit, Math.max(0, free));
  const hits = choose('task_relevant', room, (fact) => isStated(fact) && isHit(fact));
  const others = choose('task_relevant', room - hits.facts.length, isStated, hits.facts);
  const count = [kept, hits, others].flatMap(({ facts }) => facts).filter(isKept).length;
  const parts = [kept, hits, others, choose('provisional', 4 - count, isKept)];
  return {
    trustedCore,
    taskRelevant: {
      facts: parts.flatMap(({ facts }) => facts),
      reasons: parts.flatMap(({ reasons }) => reasons),
    },
    provisional: choose(
      'provisional',
      4,
      (fact) => fact.knowledge_state === 'provisional' && !isKept(fact),
    ),
    disputed: choose('disputed', 4, (fact) => fact.knowledge_state === 'disputed'),
  };
}

type Answer = (request: RankRequest) => RankReply;
type Fault = (answer: Answer) => Answer;

interface Used {
  id: number;
  at: number;
  uses: number;
  retired: number | null;
}

interface Backend {
  adapter: StorageAdapter | AsyncStorageAdapter;
  /** Sets when and how often facts were used or retired, which the contract has no call for. */
  use(facts: Used[]): Promise<void> | void;
  close(): Promise<void> | void;
}

function openSQLite() {
  const directory = mkdtempSync(join(tmpdir(), 'selection-'));
  const file = join(directory, 'memory.db');
  const adapter = createSQLiteAdapter(file);
  const raw = new Database(file);
  raw.pragma('synchronous = OFF');
  const update = raw.prepare(
    `UPDATE knowledge_memory SET last_accessed_at = @at, access_count = @uses, retired_at = @retired
     WHERE id = @id`,
  );
  return {
    adapter,
    raw,
    use: raw.transaction((facts: Used[]) => facts.forEach((fact) => update.run(fact))),
    close() {
      raw.close();
      adapter.close();
      rmSync(directory, { recursive: true });
    },
  };
}

async function openPostgresIndex(): Promise<Backend> {
  const { pool, open, close } = await openPostgres();
  return {
    adapter: await open(),
    async use(facts) {
      await pool.query(
        `UPDATE knowledge_memory SET last_accessed_at = at, access_count = uses, retired_at = retired
         FROM json_to_recordset($1) AS given (id BIGINT, at BIGINT, uses INTEGER, retired BIGINT)
         WHERE given.id = knowledge_memory.id`,
        [JSON.stringify(facts)],
      );
    },
    close,
  };
}

let stores = 0;

async function store(
  { adapter, use }: Backend,
  { facts }: Case,
): Promise<{ scope: NormalizedMemoryScope; ids: number[] }> {
  stores += 1;
  const scope = normalizeScope({
    tenant_id: `t${stores}`,
    system_id: 's',
    workspace_id: 'w',
    scope_id: 'a/b',
  });
  const places = [
    scope,
    { ...scope, scope_id: 'a/c' },
    { ...scope, system_id: 'other' },
    { ...scope, workspace_id: 'other' },
  ];
  const held = await adapter.insertKnowledgeMemories(
    facts.map((fact) => ({
      ...places[fact.place],
      fact: fact.words.join(' '),
      fact_type: fact.type,
      knowledge_state: fact.state,
      verification_notes: fact.note,
      knowledge_class: fact.class,
      visibility_class: fact.visibility,
      slot_key: fact.slot,
      source: 'user_stated',
      confidence: 'high',
      trust_score: fact.trust,
      evidence_count: fact.evidence,
      contradiction_score: fact.contradiction,
      created_at: NOW - fact.madeAgo,
    })),
  );
  const ids = held.map(({ id }) => id);
  await use(
    facts.map(({ usedAgo, uses, retired }, i) => ({
      id: ids[i],
      at: NOW - usedAgo,
      uses,
      retired: retired ? NOW : null,
    })),
  );
  return { scope, ids };
}

const shown = ({
  trustedCore,
  taskRelevant,
  provisional,
  disputed,
}: Pick<KnowledgeSelection, 'trustedCore' | 'taskRelevant' | 'provisional' | 'disputed'>): string =>
  JSON.stringify({ trustedCore, taskRelevant, provisional, disputed });

function questionOf(value: Case, scope: NormalizedMemoryScope, ids: number[]): RankQuestion {
  // A search does not find what is retired.
  const ranks = (hits: Case['lexical']): Map<number, number> =>
    new Map(
      hits
        .filter(([fact]) => value.facts[fact]?.retired === false)
        .map(([fact, rank]) => [ids[fact], rank]),
    );
  return {
    scope,
    policy: { ...DEFAULT_CONTEXT_POLICY, ...value.policy },
    relevant: relevantWords([value.asked.join(' ')]),
    lexicalRanks: ranks(value.lexical),
    semanticRanks: ranks(value.semantic),
    now: NOW,
    isWide: value.level !== 'scope',
    admits: (fact) => fact.trust_score >= value.least,
    asOf: value.asOf ?? undefined,
  };
}

const sameAsAll =
  (backend: Backend, fault: Fault = (answer) => answer) =>
  async (value: Case): Promise<void> => {
    const { adapter } = backend;
    const { scope, ids } = await store(backend, value);
    const question = questionOf(value, scope, ids);
    const facts = await (value.level === 'scope'
      ? adapter.getActiveKnowledgeMemory(scope)
      : adapter.getActiveKnowledgeCrossScope(scope, value.level));
    const wanted = shown(exhaustive(question, facts));
    const listed = run(selectKnowledge(question), fault(answersFrom(facts)));
    if (shown(listed) !== wanted) violated('list', `${shown(listed)}\nis not\n${wanted}`);
    const indexed = await adapter.runRankProgram!(scope, value.level, function* () {
      const program = selectKnowledge(question);
      let step = program.next();
      while (!step.done) {
        const request = step.value;
        const reply = yield request;
        step = program.next(fault(() => reply)(request));
      }
      return step.value;
    });
    if (shown(indexed) !== wanted) violated('index', `${shown(indexed)}\nis not\n${wanted}`);

    const { without, limit } = value;
    const words = [...question.relevant];
    const { ids: named, most } = await adapter.runRankProgram!(scope, value.level, function* () {
      const request: RankRequest = { op: 'linked', words, without, limit };
      const reply = yield request;
      return fault(() => reply)(request) as LinkedFacts;
    });
    const other = facts.find(
      ({ id, fact, slot_key: slot }) =>
        !named.includes(id) &&
        !(slot && without.includes(slot)) &&
        linkOf(fact, question.relevant) > most,
    );
    if (other) violated('link', `${other.fact} is linked more than ${most} by ${words.join(' ')}`);
  };

const property = (test: Property<Case>['test'], runs: number): Property<Case> => ({
  name: 'selection is exhaustive',
  runs,
  generate,
  test,
});

const patch =
  (change: (reply: RankReply, request: RankRequest) => RankReply): Fault =>
  (answer) =>
  (request) =>
    change(answer(request), request);

/** Fixed seeds: PROPERTY_RUNS does not decide how long a planted fault is looked for. */
const seeds = async (test: Property<Case>['test']): Promise<void> => {
  for (let seed = 0; seed < 400; seed += 1) await test(generate(createRng(seed)));
};

describe.each([
  { name: 'SQLite', open: openSQLite, enabled: true, runs: 400 },
  { name: 'Postgres', open: openPostgresIndex, enabled: POSTGRES_ENABLED, runs: 150 },
])('the facts of a context, by the index of $name', ({ open, enabled, runs }) => {
  let backend: Backend;
  beforeAll(async () => {
    if (enabled) backend = await open();
  }, 60_000);
  afterAll(async () => {
    await backend?.close();
  }, 60_000);

  it.skipIf(!enabled)(
    'are those that scoring every fact would choose',
    { timeout: 3_600_000 },
    () => check(property(sameAsAll(backend), runs)),
  );

  it.skipIf(!enabled).each<[string, Fault]>([
    [
      'a cell that is said to hold less trust than it does',
      patch((reply, { op }) =>
        op === 'cells'
          ? ((reply as Array<{ trust_score: number }>).map((cell) => ({
              ...cell,
              trust_score: cell.trust_score / 2,
            })) as RankReply)
          : reply,
      ),
    ],
    [
      'a cell that is said to have been used long ago',
      patch((reply, { op }) =>
        op === 'cells'
          ? ((reply as object[]).map((cell) => ({ ...cell, last_accessed_at: 1 })) as RankReply)
          : reply,
      ),
    ],
    [
      'a page without its last fact',
      patch((reply, { op }) =>
        op === 'entries' && (reply as RankEntry[]).length > 1
          ? [...(reply as RankEntry[]).slice(0, -2), (reply as RankEntry[]).at(-1)!]
          : reply,
      ),
    ],
    [
      'a missing cell',
      patch((reply, { op }) =>
        op === 'cells' ? ((reply as object[]).slice(1) as RankReply) : reply,
      ),
    ],
  ])('notices %s', { timeout: 60_000 }, async (_, fault) => {
    await expect(seeds(sameAsAll(backend, fault))).rejects.toThrow(/^\[(list|index|link)\]/);
  });
});

describe('the most linked facts, by the word index of SQLite', () => {
  let backend: ReturnType<typeof openSQLite>;
  beforeAll(() => {
    backend = openSQLite();
  });
  afterAll(() => backend.close());

  it.each<[string, Fault]>([
    [
      'a link that is said to be lower than it is',
      patch((reply, { op }) =>
        op === 'linked'
          ? { ...(reply as LinkedFacts), most: (reply as LinkedFacts).most * 0.9 }
          : reply,
      ),
    ],
    [
      'the most linked fact left out',
      patch((reply, { op }) =>
        op === 'linked'
          ? { ...(reply as LinkedFacts), ids: (reply as LinkedFacts).ids.slice(1) }
          : reply,
      ),
    ],
  ])('notices %s', { timeout: 60_000 }, async (_, fault) => {
    await expect(seeds(sameAsAll(backend, fault))).rejects.toThrow(/^\[(index|link)\]/);
  });

  /** Seventy facts share one word in five. The last shares three in twelve, more than any of them. */
  it('include a long fact that shares more words than it was looked for with', async () => {
    const like = { ...generate(createRng(0)), facts: [], lexical: [], semantic: [] };
    const fact = (words: string[], length: number, i: number): Fact => ({
      place: 0,
      words: [...words, ...Array.from({ length: length - words.length }, (_, j) => `own${i}x${j}`)],
      state: 'trusted',
      note: null,
      class: 'constraint',
      type: 'constraint',
      visibility: 'private',
      slot: null,
      retired: false,
      trust: 0.8,
      evidence: 1,
      uses: 0,
      contradiction: 0,
      usedAgo: 0,
      madeAgo: 0,
    });
    const facts = Array.from({ length: 70 }, (_, i) => fact(['alpha'], 5, i));
    const asked = ['alpha', 'bravo', 'delta'];
    const all = [...facts, fact(asked, 12, 70)];
    await sameAsAll(backend)({
      ...like,
      facts: all,
      asked,
      policy: {},
      level: 'scope',
      least: 0,
      asOf: null,
      without: [],
      limit: 64,
    });
  });

  const CUT_SHORT = 'notices a look for links that was cut short and is taken for a whole one';
  it(CUT_SHORT, { timeout: 60_000 }, async () => {
    const statements = Object.getPrototypeOf(backend.raw.prepare('SELECT 1')) as Database.Statement;
    const { all } = statements;
    const spy = vi.spyOn(statements, 'all').mockImplementation(function (
      this: Database.Statement,
      ...params: unknown[]
    ) {
      const rows = all.apply(this, params);
      // The number of the last fact that was passed tells that there are more.
      if (!this.source.includes('row_number()')) return rows;
      return rows.map((row) => ({ ...(row as object), nr: 0 }));
    });
    try {
      await expect(seeds(sameAsAll(backend))).rejects.toThrow(/^\[(index|link)\]/);
    } finally {
      spy.mockRestore();
    }
  });

  /**
   * What the scale benchmark stores: one second, one trust, and words that all of them have. Some
   * are for the scope alone and some for the workspace, so the index has each word in two places.
   */
  it('are found with as few reads in a large store as in a small one', { timeout: 600_000 }, () => {
    const { adapter } = backend;
    const projects = 'atlas billing search ingest mobile gateway auth ledger'.split(' ');
    const subjects = ['database', 'deploy schedule', 'timeout setting', 'review rule'];
    const questions = [
      'ref 717 ref 950',
      'is the project option',
      'Which option is ref 717 of the project?',
    ];
    const cases = questions.flatMap((question) =>
      (['scope', 'workspace'] as const).map((level) => ({ question, level })),
    );
    const noLinks = patch((reply, { op }) => (op === 'linked' ? { ids: [], most: 1 } : reply));
    const scopeOf = (count: number) =>
      normalizeScope({ tenant_id: `t${count}`, system_id: 's', workspace_id: 'w', scope_id: 'x' });
    const fill = (count: number): void => {
      adapter.insertKnowledgeMemories(
        Array.from({ length: count }, (_, i) => {
          const [project, subject] = [projects[i % 8], subjects[(i >> 3) % 4]];
          return {
            ...scopeOf(count),
            fact: `Project ${project} ${subject} is option ${i % 7} (ref ${i}).`,
            fact_type: (['decision', 'entity', 'reference'] as const)[i % 3],
            knowledge_class: (['project_fact', 'constraint', 'preference', 'identity'] as const)[
              (i >> 5) % 4
            ],
            visibility_class: (['private', 'workspace'] as const)[(i * 7919) % 10 < 5 ? 0 : 1],
            knowledge_state: 'trusted',
            source: 'manual',
            confidence: 'high',
            trust_score: 0.8,
            created_at: NOW,
          };
        }),
      );
    };
    const readsIn = (count: number, fault: Fault = (answer) => answer) =>
      cases.map(({ question, level }) => {
        const scope = scopeOf(count);
        const hits = adapter.searchKnowledgeCrossScope(scope, level, question, { limit: 40 });
        let reads = 0;
        let looks = 0;
        adapter.runRankProgram!(scope, level, function* () {
          const program = selectKnowledge({
            scope,
            policy: DEFAULT_CONTEXT_POLICY,
            relevant: relevantWords([question]),
            lexicalRanks: new Map(hits.map(({ item, rank }) => [item.id, rank])),
            semanticRanks: new Map(),
            now: NOW,
            isWide: level !== 'scope',
            admits: () => true,
          });
          let step = program.next();
          while (!step.done) {
            const request = step.value;
            const reply = yield request;
            if (request.op === 'entries' || request.op === 'facts')
              reads += (reply as RankEntry[]).length;
            if (request.op === 'linked') looks += 1;
            step = program.next(fault(() => reply)(request));
          }
          return step.value;
        });
        return { reads, looks };
      });

    const [few, many] = [1_000, process.env.PROPERTY_RUNS ? 100_000 : 10_000];
    fill(few);
    fill(many);
    const small = readsIn(few);
    const without = readsIn(many, noLinks);
    for (const [i, { reads, looks }] of readsIn(many).entries()) {
      const name = `${cases[i].question}, ${cases[i].level}`;
      expect(looks, name).toBeGreaterThan(0);
      expect(reads, name).toBeLessThanOrEqual(1.5 * small[i].reads);
      expect(without[i].reads, `${name}, without links`).toBeGreaterThan(5 * small[i].reads);
    }
  });
});
