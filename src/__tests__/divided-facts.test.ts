/** A stored fact that says several things, one of which is ruled out: the others go on. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { Ref } from '../contracts/belief.js';
import { normalizeScope } from '../contracts/identity.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import { getNativeSyncAdapter } from '../contracts/native-sync.js';
import { exportBundle, importBundle } from '../core/bundles.js';
import { createRegexExtractor } from '../core/extractor.js';
import type { Extractor } from '../core/extractor.js';
import { createMemoryManager } from '../core/manager.js';
import type { MemoryManager } from '../core/manager.js';
import { extractKnowledge } from '../core/orchestrator.js';
import { MEMORY, openPostgres, POSTGRES_ENABLED, SQLITE } from './property/backends.js';
import type { Backend } from './property/backends.js';
import { check, dropStretches, violated } from './property/kit.js';
import type { Property, Rng } from './property/kit.js';
import { makeScope } from './test-helpers.js';

const HERE = normalizeScope(makeScope());
const FALSE = 'The Drumlin search engine is Solr';
const TRUE = 'Ticket 41 moved to Friday';
const BOTH = `${TRUE}, and the Drumlin search engine is Solr`;

const LAW = 'R19: whatever way a sentence comes in, one claim of it falls alone and comes back as it was';

/** How a sentence with several claims gets into a memory. */
const WAYS = ['row', 'candidate', 'learnFact', 'heard', 'read by a model'] as const;
interface Story {
  told: { claims: string[]; joint: string; way: (typeof WAYS)[number]; who: 'user' | 'assistant' }[];
}
const claimsAbout = (n: number): string[] => [
  `ticket ${n} moved to Friday`, `the owner of Beacon is Mina`, 'the office opens at nine', 'Kestrel runs on Go', FALSE.replace('The', 'the'),
];
const genStory = (rng: Rng): Story => ({
  told: Array.from({ length: 1 + rng.int(4) }, (_, i) => {
    const pool = claimsAbout(i % 2);
    const claims = Array.from({ length: 1 + rng.int(3) }, () => pool.splice(rng.int(pool.length), 1)[0]);
    return { claims, joint: rng.pick([', and ', '; ', ', ']), way: rng.pick(WAYS), who: rng.pick(['user', 'user', 'assistant'] as const) };
  }),
});
function* shrinkStory({ told }: Story): Iterable<Story> {
  for (const fewer of dropStretches(told)) if (fewer.length > 0) yield { told: fewer };
}

describe.each(['memory', 'sqlite', 'postgres'])('a fact that says two things on %s', { timeout: 60_000 }, (name) => {
  const isPostgres = name === 'postgres';
  if (isPostgres && !POSTGRES_ENABLED) return void it.skip(LAW);
  let postgres: Awaited<ReturnType<typeof openPostgres>>;
  let store: AsyncStorageAdapter;
  let memory: MemoryManager;

  const changes: Array<{ action: string; fact: string; knowledgeId: number }> = [];
  const manage = (scope = HERE): MemoryManager =>
    createMemoryManager({
      onEvent: (event) => {
        if (event.type === 'knowledge_change') changes.push(event.meta as typeof changes[number]);
      },
      asyncAdapter: store, scope, sessionId: 's', autoCompact: false, closeAdapter: false, extractor: createRegexExtractor(),
      summarizer: async () => ({ summary: 'said', key_entities: [], topic_tags: [] }),
    });
  const refTo = ({ id }: { id: number }): Ref => ({ kind: 'fact', id });
  const listed = async (scope = HERE) => (await store.getActiveKnowledgeMemory(scope)).map(({ fact }) => fact).sort();
  const row = (fact: string, more: Partial<KnowledgeMemory> = {}) =>
    store.insertKnowledgeMemory({ ...HERE, fact, fact_type: 'reference', source: 'user_stated', confidence: 'high', ...more });
  const pass = async () => {
    if (isPostgres) await new Promise((resolve) => setTimeout(resolve, 2_050));
    else vi.setSystemTime(Date.now() + 2_000);
  };
  const reject = (ref: { id: number }, reason = 'misread') => memory.belief.correct(refTo(ref), { kind: 'wrong', to: 'The Drumlin search engine is Vespa', reason });

  /** Somebody says both in a turn, and it is read. */
  const hear = async (role: 'user' | 'assistant', extractor: Extractor, content = `${BOTH}.`, scope = HERE) => {
    const turn = await store.insertTurn({ ...scope, session_id: 's', actor: role, role, content });
    const summary = await store.insertWorkingMemory({
      ...{ ...scope, session_id: 's', summary: turn.content, key_entities: [], topic_tags: [] },
      ...{ turn_id_start: turn.id, turn_id_end: turn.id, turn_count: 1, compaction_trigger: 'manual' },
    });
    await extractKnowledge(store, summary.id, scope, extractor);
    return turn;
  };

  beforeEach(async () => {
    changes.length = 0;
    if (!isPostgres) vi.useFakeTimers({ toFake: ['Date'], now: 1_900_000_000_000 });
    if (isPostgres) store = (await (postgres ??= await openPostgres()).open()) as AsyncStorageAdapter;
    else store = wrapSyncAdapter((name === 'sqlite' ? (SQLITE as Backend) : MEMORY).open() as StorageAdapter);
    memory = manage();
  }, 60_000);
  afterEach(() => void vi.useRealTimers());
  afterAll(async () => postgres?.close());

  it.each(['learnFact', 'a row of the host'])('keeps its words from %s, and what is left of it when one is wrong', async (from) => {
    const both = from === 'learnFact' ? (await memory.learnFact(BOTH, 'reference'))! : await row(BOTH, { knowledge_state: 'provisional' });
    const wrong = (await memory.learnFact(FALSE, 'reference'))!;
    expect(await listed()).toEqual([FALSE, BOTH].sort());
    await pass();
    const before = await store.getKnowledgeMemoryById(both.id);
    const at = Math.floor(Date.now() / 1000);
    await pass();
    const report = await reject(wrong);
    expect(await listed()).toEqual(['The Drumlin search engine is Vespa', TRUE].sort());
    expect(report.lookalikes).toEqual([]);
    const [left] = (await store.getActiveKnowledgeMemory(HERE)).filter(({ fact }) => fact === TRUE);
    expect(left).toMatchObject({ knowledge_state: before!.knowledge_state, fact_type: before!.fact_type, confidence: before!.confidence });
    if (from === 'learnFact') expect((await memory.search('Ticket 41')).knowledge.map(({ item }) => item.fact)).toContain(TRUE);

    const past = await memory.temporal.getStateAt(at);
    expect(past.knowledge.map(({ fact }) => fact).sort()).toEqual([FALSE, BOTH].sort());

    await pass();
    await memory.belief.restore(report.rulingId, { reason: 'it was right' });
    expect(await listed()).toEqual([FALSE, BOTH].sort());
    expect(await store.getKnowledgeMemoryById(both.id)).toMatchObject({ knowledge_state: before!.knowledge_state, retired_at: null });
    expect(await memory.belief.verify()).toMatchObject({ wrong: [] });

    await pass();
    await reject(wrong, 'after all');
    expect(await listed()).toEqual(['The Drumlin search engine is Vespa', TRUE].sort());
  });

  it.each(['person', 'model'] as const)('only announces the surviving claim when a %s restates both', async (voice) => {
    const wrong = await row(FALSE);
    await pass();
    await reject(wrong);
    await pass();
    changes.length = 0;
    const original = await memory.learnFact(BOTH, 'reference', 'high', undefined, {
      principal: { id: 'speaker', voice },
    });
    const active = await store.getActiveKnowledgeMemory(HERE);
    const survivor = active.find(({ fact }) => fact === TRUE)!;
    expect(survivor.knowledge_state).toBe(voice === 'person' ? 'trusted' : 'provisional');
    expect(active.map(({ id }) => id)).not.toContain(original!.id);
    expect(changes.filter(({ action }) => action === 'learned')).toMatchObject([
      { knowledgeId: survivor.id, fact: TRUE },
    ]);
  });

  it('leaves what others said of a half when the ruling is undone', async () => {
    await row(BOTH);
    const wrong = await row(FALSE);
    const own = (await memory.learnFact(TRUE, 'reference'))!;
    await pass();
    const { rulingId } = await reject(wrong);
    await pass();
    await memory.belief.restore(rulingId, { reason: 'it was right' });
    expect(await listed()).toEqual([FALSE, BOTH, TRUE].sort());
    expect(await store.getKnowledgeMemoryById(own.id)).toMatchObject({ retired_at: null });
  });

  it('divides nothing for a proposal until it is confirmed', async () => {
    await row(BOTH);
    const wrong = await row(FALSE);
    await pass();
    const bot = memory.belief.as({ id: 'planner', voice: 'model' });
    const { rulingId } = await bot.forget(refTo(wrong), { reason: 'the config says so' });
    expect(await listed()).toEqual([FALSE, BOTH].sort());
    await pass();
    await memory.belief.confirm(rulingId, { reason: 'yes' });
    expect(await listed()).toEqual([TRUE]);
  });

  it('is two facts when a person says it in a turn, each on its own words', async () => {
    const turn = await hear('user', createRegexExtractor());
    expect(await listed()).toEqual([`${FALSE}.`, TRUE].sort());
    for (const fact of await store.getActiveKnowledgeMemory(HERE)) {
      const { sets } = (await memory.belief.why(refTo(fact)))!;
      const start = turn.content.toLowerCase().indexOf(fact.fact.toLowerCase());
      expect(sets).toMatchObject([[{ ref: { kind: 'turn', id: turn.id, start, end: start + fact.fact.length } }]]);
    }
    await pass();
    const [wrong] = (await store.getActiveKnowledgeMemory(HERE)).filter(({ fact }) => fact !== TRUE);
    await memory.belief.forget(refTo(wrong), { reason: 'misread' });
    expect(await listed()).toEqual([TRUE]);
  });

  it.each(['user', 'assistant'] as const)('divides one that a model reads out of the words of the %s after the ruling', async (role) => {
    const wrong = await row(FALSE);
    await pass();
    await reject(wrong);
    await pass();
    const turn = await hear(role, async () => [{ fact: BOTH, factType: 'reference', confidence: 'high', sourceText: `${BOTH}.` }]);
    const facts = await store.getActiveKnowledgeMemory(HERE);
    const [left] = facts.filter(({ fact }) => fact === TRUE);
    expect(facts.map(({ fact }) => fact)).not.toContain(BOTH);
    const { sets } = (await memory.belief.why(refTo(left)))!;
    expect(sets.flat()).toContainEqual(expect.objectContaining({ ref: { kind: 'turn', id: turn.id, start: 0, end: TRUE.length } }));
  });

  it.runIf(!isPostgres).each(['skip', 'overwrite', 'merge', 'trust_higher'] as const)('divides one from an old bundle, on %s', async (conflictResolution) => {
    const native = getNativeSyncAdapter(store)!;
    await row(BOTH);
    const wrong = await row(FALSE);
    const { bundle } = exportBundle(native, 'old', { scope: HERE });
    await pass();
    await reject(wrong);
    await pass();
    importBundle(native, structuredClone(bundle), { targetScope: HERE, conflictResolution });
    expect(await listed()).toEqual(['The Drumlin search engine is Vespa', TRUE].sort());
    const there = { ...HERE, scope_id: 'elsewhere' };
    const { bundle: fixed } = exportBundle(native, 'new', { scope: HERE });
    importBundle(native, structuredClone(bundle), { targetScope: there, conflictResolution });
    expect(await listed(there)).toEqual([FALSE, BOTH].sort());
    await pass();
    importBundle(native, structuredClone(fixed), { targetScope: there, conflictResolution });
    expect(await listed(there)).toEqual(['The Drumlin search engine is Vespa', TRUE].sort());
  });

  it.runIf(!isPostgres).each(['operator', 'person'] as const)('R19: an old bundle in a new scope cannot revive a rejected clause after correction by %s', async (voice) => {
    const native = getNativeSyncAdapter(store)!;
    const falsehood = 'The Borealis session store is Memcached';
    const principal = { id: 'reviewer', voice };
    const say = (text: string) => memory.learnFact(text, 'reference', 'high', undefined, { principal });
    const wrong = (await say(falsehood))!;
    const clauses = ['Ticket 1 moved to Friday', 'Ticket 2 moved to Friday'];
    for (const clause of clauses) await say(`${clause}, and the Borealis session store is Memcached.`);
    const { bundle } = exportBundle(native, 'before', { scope: HERE });
    const legacy = structuredClone(bundle);
    delete legacy.beliefs;
    const report = await memory.belief.as(principal, 'tenant').correct(refTo(wrong), {
      kind: 'wrong', to: 'The Borealis session store is Redis', reason: 'stale', reach: 'tenant',
    });
    expect(report.status).toBe('applied');
    await pass();
    let n = 0;
    for (const source of [bundle, legacy]) {
      for (const conflictResolution of ['skip', 'overwrite', 'merge', 'trust_higher'] as const) {
        for (const preserveTrust of [true, false]) {
          const targetScope = { ...HERE, scope_id: `import-${++n}` };
          const own = manage(targetScope);
          for (let attempt = 0; attempt < 2; attempt++) {
            importBundle(native, structuredClone(source), { targetScope, conflictResolution, preserveTrust, principal });
            const label = JSON.stringify({ legacy: !source.beliefs, conflictResolution, preserveTrust, attempt });
            expect(await listed(targetScope), label).toEqual(clauses);
            expect((await own.belief.verify()).wrong, label).toEqual([]);
            expect(await listed(targetScope), label).toEqual(clauses);
          }
        }
      }
    }
  });

  it('stays the one fact it was in an export that proves it, and its copy is divided with it', async () => {
    await row(BOTH);
    const wrong = await row(FALSE);
    expect(await store.sign!(HERE, [BOTH])).toHaveLength(1);
    const { files } = await memory.curation.exportAsMarkdown();
    const there = { ...HERE, scope_id: 'next-door' };
    const { knowledge } = await manage(there).curation.ingestDocument([...files.values()].join('\n'), { title: 'export' });
    expect(knowledge.map(({ fact }) => fact).sort()).toEqual([FALSE, BOTH].sort());
    const copy = knowledge.find(({ fact }) => fact === BOTH)!;
    expect(await manage(there).belief.why(refTo(copy))).toMatchObject({ complete: false, voices: 0, sets: [] });
    await pass();
    await memory.belief.correct(refTo(wrong), { kind: 'wrong', reason: 'misread', reach: 'workspace' });
    expect(await listed(there)).toEqual([TRUE]);
    expect(await listed()).toEqual([TRUE]);
  });

  const property = (runs: number): Property<Story> => {
    let nth = 0;
    return {
      name: 'a fact says one thing',
      runs,
      generate: genStory,
      shrink: shrinkStory,
      async test({ told }) {
        const scope = { ...HERE, tenant_id: `story-${(nth += 1)}` };
        const own = manage(scope);
        for (const { claims, joint, way, who } of told) {
          const text = claims.join(joint).replace(/^./, (letter) => letter.toUpperCase());
          const fact = { fact: text, factType: 'reference', confidence: 'high', sourceText: `${text}.` } as const;
          if (way === 'row' || way === 'candidate') await row(text, { ...scope, knowledge_state: way === 'row' ? 'trusted' : 'candidate' });
          else if (way === 'learnFact') await own.learnFact(text, 'reference', 'high', null, { principal: { id: who, voice: who === 'user' ? 'person' : 'model' } });
          else await hear(who, way === 'heard' ? createRegexExtractor() : async () => [fact], `${text}.`, scope);
        }
        const wrong = (await own.learnFact(FALSE, 'reference'))!;
        await pass();
        const standing = async () => {
          const rows = await store.getActiveKnowledgeMemory(scope);
          return rows.filter(({ knowledge_state: state }) => state !== 'disputed').map(({ id, fact, knowledge_state: state }) => `${id} ${state === 'trusted' ? state : 'unconfirmed'} ${fact}`).sort();
        };
        /** As the engine has it. What a host kept on purpose has the state of a guess after a ruling, and a note. */
        const exact = async () => {
          const lines = [];
          for (const { id, fact } of await store.getActiveKnowledgeMemory(scope)) lines.push(`${fact} ${(await own.belief.why(refTo({ id })))!.standing}`);
          return lines.sort().join('\n');
        };
        const before = await standing();
        const was = await exact();
        const { rulingId } = await own.belief.correct(refTo(wrong), { kind: 'wrong', reason: 'misread' });
        const after = await standing();
        if (after.some((line) => line.includes('Solr'))) violated('still said', after.join('\n'));
        for (const claim of claimsAbout(0).concat(claimsAbout(1)).filter((one) => !one.includes('Solr'))) {
          const best = (lines: string[]) => ['trusted', 'unconfirmed'].findIndex((state) => lines.some((line) => line.includes(` ${state} `) && line.toLowerCase().includes(claim.toLowerCase())));
          if (best(before) !== best(after)) violated('a true claim is held otherwise', `${claim}\n${before.join('\n')}\n->\n${after.join('\n')}`);
        }
        await pass();
        await own.belief.restore(rulingId, { reason: 'it was right' });
        const back = await exact();
        if (back !== was) violated('not given back', `${was}\n->\n${back}`);
        const { wrong: miscounted } = await own.belief.verify();
        if (miscounted.length > 0) violated('miscounted', JSON.stringify(miscounted));
      },
    };
  };
  it(LAW, () =>
    check(property({ memory: 300, sqlite: 60 }[name] ?? 6)), 600_000);

  it('goes as a whole where nothing beside the claim can stand without it, and stays where something can', async () => {
    const wrong = await row(FALSE);
    const echo = await row('Drumlin runs on Solr as its search engine, so plan ticket 7 for that.');
    const more = ['Ticket 9 is late because the Drumlin search engine is Solr.', 'If the Drumlin search engine is Solr, ticket 8 has to wait.', 'Drumlin runs on Linux.'];
    for (const fact of more) await row(fact);
    await pass();
    const { rulingId, lookalikes } = await reject(wrong);
    expect(await listed()).toEqual(['The Drumlin search engine is Vespa', ...more].sort());
    expect(lookalikes.map(({ ref }) => ref)).not.toContainEqual(refTo(echo));
    await pass();
    await memory.belief.restore(rulingId, { reason: 'it was right' });
    expect(await listed()).toEqual([FALSE, echo.fact, ...more].sort());
  });

  it('keeps the name before a sentence that somebody else has said', async () => {
    await row(`Dana says: ${BOTH}`);
    const wrong = await row(FALSE);
    await pass();
    const { rulingId } = await reject(wrong);
    expect(await listed()).toEqual(['The Drumlin search engine is Vespa', `Dana says: ${TRUE}`].sort());
    await pass();
    await memory.belief.restore(rulingId, { reason: 'it was right' });
    expect(await listed()).toEqual([FALSE, `Dana says: ${BOTH}`].sort());
  });

  it('keeps the other half of a labelled sentence in the turn it was read from', async () => {
    const turn = await hear('user', createRegexExtractor(), `Last time: ${BOTH}.`);
    const wrong = (await memory.learnFact(FALSE, 'reference'))!;
    await pass();
    await reject(wrong);
    const { activeTurns } = await memory.getContext('ticket');
    expect(activeTurns.map(({ content }) => content)).toEqual([`Last time: ${TRUE}, and [withdrawn].`]);
    expect((await store.getTurnById(turn.id))!.content).toBe(`Last time: ${BOTH}.`);
  });

  it('is divided on a branch as in the memory, and not at a cut before that', async () => {
    await row(BOTH);
    const wrong = await row(FALSE);
    await pass();
    const time = Math.floor(Date.now() / 1000);
    await pass();
    const facts = async (branch: Awaited<ReturnType<typeof memory.belief.branch>>) => (await branch.facts()).items.map(({ fact }) => fact).sort();
    const branch = await memory.belief.branch();
    await branch.forget(refTo(wrong), { reason: 'what if' });
    expect(await facts(branch)).toEqual([TRUE]);
    expect(await listed()).toEqual([FALSE, BOTH].sort());
    await memory.belief.forget(refTo(wrong), { reason: 'misread' });
    expect(await listed()).toEqual([TRUE]);
    expect(await facts(await memory.belief.branch({ at: { time } }))).toEqual([FALSE, BOTH].sort());
    expect(await facts(await memory.belief.branch())).toEqual([TRUE]);
  });

  it('rules in its reach only', async () => {
    const there = { ...HERE, scope_id: 'next-door' };
    await row(BOTH, { ...there, visibility_class: 'workspace' });
    const wrong = await row(FALSE);
    await pass();
    await reject(wrong);
    expect(await listed(there)).toEqual([BOTH]);
    await pass();
    await memory.belief.correct(refTo(wrong), { kind: 'wrong', reason: 'everywhere', reach: 'workspace' });
    expect(await listed(there)).toEqual([TRUE]);
  });

  it('keeps an independent instruction or statement, its dates, visibility and notes', async () => {
    const other = [
      'never deploy on Fridays',
      'always ask Dana before a deploy',
      'do not share the admin password',
      'Mina coaches the juniors',
      'Kestrel encrypts every backup',
      'Theo maintains the docs',
      'the auditors expect a report in May',
      'Dana chairs the board',
      'the parser rejects empty files',
      'Omar speaks Turkish',
      'the lease ends in June',
      'Beacon handles the invoices',
      'Mina teaches chemistry',
      'the vault rotates its keys weekly',
      'Dana dislikes coriander',
      'the lab analyses soil samples',
      'Theo commutes from Leeds',
      'the kiosk accepts cards',
      'Kestrel validates every order',
      'payroll closes on the 25th',
      'Dana sings in a choir',
      'the crane lifts ten tonnes',
      'Mina prefers written feedback',
      'the archive retains mail for seven years',
      'Omar negotiates the contracts',
    ];
    const facts = new Map<string, number>();
    const wrong = await row(FALSE);
    for (const [i, clause] of other.entries()) {
      const original = await row(`${FALSE}, and ${clause}`, {
        tags: ['reviewed'], rationale: 'independent', visibility_class: 'private',
        valid_from: 1_700_000_000 + i, valid_until: 2_000_000_000 + i,
      });
      facts.set(original.fact, original.id);
    }
    await pass();
    const { rulingId } = await memory.belief.forget(refTo(wrong), { reason: 'incorrect' });
    const kept = await store.getActiveKnowledgeMemory(HERE);
    expect(kept.map(({ fact }) => fact.toLowerCase()).sort()).toEqual(other.map((s) => s.toLowerCase()).sort());
    for (const [i, clause] of other.entries()) {
      const part = kept.find(({ fact }) => fact.toLowerCase() === clause.toLowerCase())!;
      expect(part).toMatchObject({
        tags: expect.arrayContaining(['reviewed']), rationale: 'independent', visibility_class: 'private',
        valid_from: 1_700_000_000 + i, valid_until: 2_000_000_000 + i,
      });
      expect(changes.filter((item) => item.knowledgeId === part.id)).toMatchObject([{ action: 'learned', fact: part.fact }]);
    }
    await pass();
    await memory.belief.restore(rulingId, { reason: 'restore the complete records' });
    const restored = await store.getActiveKnowledgeMemory(HERE);
    expect(restored.length).toBe(facts.size + 1);
    for (const [fact, id] of facts) expect(restored).toContainEqual(expect.objectContaining({ fact, id }));
  });

  it('cannot replace a mixed operator statement on the authority of a person', async () => {
    const words = await memory.learnFact(BOTH, 'reference', 'high', undefined, {
      principal: { voice: 'operator', id: 'host' },
    });
    const person = { voice: 'person', id: 'speaker' } as const;
    const wrong = await memory.learnFact(FALSE, 'reference', 'high', undefined, { principal: person });
    await pass();
    const change = await memory.belief.as(person).forget(refTo(wrong!), { reason: 'wrong' });
    expect(await store.getKnowledgeMemoryById(words!.id)).toMatchObject({ fact: BOTH, retired_at: null });
    expect(await listed()).toContain(BOTH);
    expect(change.changed).not.toContainEqual(expect.objectContaining({ id: words!.id }));
  });

  it('undoing one correction leaves another correction in force', async () => {
    const other = 'The office opens at nine';
    const all = BOTH + ', and the office opens at nine';
    await row(all);
    const one = await row(FALSE);
    const two = await row(other);
    const forget = (fact: KnowledgeMemory) => memory.belief.forget(refTo(fact), { reason: 'not so' });
    const undo = (id: number) => memory.belief.restore(id, { reason: 'why' });
    await pass();
    const first = await forget(one);
    await pass();
    const second = await forget(two);
    expect(await listed()).toEqual([TRUE]);
    await pass();
    await undo(first.rulingId!);
    const remaining = await listed();
    expect(remaining.join(' ')).not.toMatch(/office opens/i);
    expect(remaining.join(' ')).toContain(TRUE);
    expect(remaining.join(' ')).toContain('Solr');
    await pass();
    await undo(second.rulingId!);
    expect(await listed()).toEqual([all, FALSE, other].sort());
    expect(await memory.belief.verify()).toMatchObject({ wrong: [] });
  });

  it('is divided too when a part of it has changed', async () => {
    await row(BOTH);
    const old = await row(FALSE);
    await pass();
    const { rulingId } = await memory.belief.correct(refTo(old), { kind: 'changed', to: 'The Drumlin search engine is Vespa', reason: 'moved' });
    expect(await listed()).toEqual(['The Drumlin search engine is Vespa', TRUE].sort());
    await pass();
    await memory.belief.restore(rulingId, { reason: 'not yet' });
    expect(await listed()).toEqual([FALSE, BOTH].sort());
  });
});
