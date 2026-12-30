/** What makes a fact believed, and what does not. Titles start with the ids of the attacks. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createInMemoryAdapter } from '../../adapters/memory/index.js';
import { runBeliefs } from '../../adapters/shared/beliefs.js';
import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import { MEMORY_FENCE_CLOSE, MEMORY_FENCE_OPEN } from '../../contracts/belief.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { addNode, commit, link, NO_KEYS, NO_SOURCE, open } from '../../core/belief/commit.js';
import { promoteToKnowledge } from '../../core/orchestrator.js';
import { assistant, Chats, DAY, reporting } from '../helpers/chats.js';
import { harnessCases, isSkipped, makeRng } from '../helpers/verification-harness.js';
import type { HarnessAdapter } from '../helpers/verification-harness.js';

const LEE = 'The owner of Beacon is Lee.';
const NOT_LEE = 'The owner of Beacon is not Lee.';
const RULE = 'We must always deploy to staging on Friday.';
const refTo = ({ id }: Pick<KnowledgeMemory, 'id'>) => ({ kind: 'fact' as const, id });
const guess = { knowledge_state: 'candidate', evidence_count: 0, verification_status: 'unverified' };
const once = { knowledge_state: 'trusted', evidence_count: 1, verification_status: 'unverified' };

describe.each(harnessCases())('admission [%s]', { timeout: 120_000 }, (name, openStore) => {
  let harness: HarnessAdapter;
  let chats: Chats;
  beforeEach(async () => {
    if (isSkipped(name)) return;
    harness = await openStore();
    chats = new Chats(harness.adapter);
  }, 60_000);
  afterEach(async () => {
    if (isSkipped(name)) return;
    await chats.end();
    await harness.close();
  });
  const holds = (title: string, test: () => Promise<void>) => it.skipIf(isSkipped(name))(title, test);

  holds('IND-1 IND-23 CERT-C8 a turn that is stored twice is one voice, and ranks no higher', async () => {
    const [fact] = await chats.hear([LEE, LEE]);
    const [other] = await chats.hear(['The owner of Harbor is Mina.']);
    expect(fact).toMatchObject(once);
    expect(other).toMatchObject({ ...once, trust_score: fact.trust_score });
  });

  holds('IND-2 SELF-C1 SELF-C4 RES-C6 an assistant that repeats a person adds nothing, then or later', async () => {
    const [fact] = await chats.hear([LEE, assistant(`Noted. ${LEE}`)]);
    expect(fact).toMatchObject(once);
    await chats.hear([assistant('Lee is the owner of Beacon.'), assistant('Lee owns Beacon.')], reporting(['Lee is the owner of Beacon', 'reference']));
    expect(await chats.row(fact.id)).toMatchObject({ ...once, trust_score: fact.trust_score });
  });

  holds('IND-3 SELF-C2 TRUST-4 TRUST-5 CERT-C7 an assistant alone is never trusted, however often it says it', async () => {
    const extractor = reporting(['The user likes window seats']);
    const words = assistant('The user likes window seats.');
    const [fact] = await chats.hear([words, words], extractor);
    for (let i = 0; i < 3; i += 1) await chats.hear([words, words], extractor);
    expect(await chats.row(fact.id)).toMatchObject(guess);
    const { search } = chats.manager();
    expect((await search('window seats')).knowledge).toEqual([]);
    expect((await search('window seats', { includeProvisional: true })).knowledge).toHaveLength(1);
  });

  holds('IND-24 a sentence about a claim that the assistant was shown is an echo', async () => {
    const [fact] = await chats.hear([LEE]);
    const session = await chats.say(assistant('Lee is the owner of Beacon.'));
    const [turn] = await chats.store.getActiveTurns(chats.scope, session);
    await runBeliefs(chats.store, function* () {
      const draft = yield* open(chats.scope);
      const place = { start_offset: -1, end_offset: -1, visibility_class: 'private' } as const;
      const part = { ...NO_KEYS, ...NO_SOURCE, ...place, kind: 'part', ref_kind: 'turn', ref_id: turn.id } as const;
      const [claim] = yield* draft.graph.find('ref', [`fact:${fact.id}`]);
      yield* link(draft, addNode(draft, part), 'shown', [claim.node_id]);
      yield* commit(draft);
    }, chats.scope);
    await chats.read(await chats.close(session), reporting([LEE, 'reference']));
    expect(await chats.row(fact.id)).toMatchObject(once);
    const { echoes, voices } = await chats.manager().belief.why(refTo(fact));
    expect(voices).toBe(1);
    if (harness.adapter.runBeliefProgram) expect(echoes).toMatchObject([{ kind: 'turn', id: turn.id }]);
  });

  holds('SELF-C22 memory that somebody pastes is no new statement', async () => {
    const [fact] = await chats.hear([LEE]);
    await chats.store.retireKnowledgeMemory(fact.id);
    chats.pass(DAY);
    const pasted = `${MEMORY_FENCE_OPEN}a1>\n${LEE}\n${MEMORY_FENCE_CLOSE}a1>`;
    for (const role of ['user', 'system'] as const) {
      expect(await chats.hear([{ by: 'ann', role, text: pasted }], reporting([LEE, 'reference']))).toEqual([]);
    }
    expect(await chats.held()).toEqual([]);
    await chats.hear([LEE]);
    expect(await chats.held()).toEqual([`trusted: ${LEE}`]);
  });

  holds('IND-30 SELF-C5 SELF-C7 five people in five chats are five voices, and one person in five is one', async () => {
    const said = 'We must encrypt backups.';
    for (const by of ['ann', 'bob', 'cem', 'dee', 'eve']) await chats.hear([{ by, text: said }]);
    for (let i = 0; i < 5; i += 1) await chats.hear([LEE]);
    const rows = await chats.store.getActiveKnowledgeMemory(chats.scope);
    const [five, one] = [said, LEE].map((fact) => rows.filter((row) => row.fact === fact));
    expect(five).toMatchObject([{ knowledge_state: 'trusted', evidence_count: 5, confirmation_count: 5, verification_status: 'corroborated' }]);
    expect(one).toMatchObject([{ ...once, confirmation_count: 1 }]);
  });

  holds('RES-C4 the value said last holds, in whatever order the chats are read', async () => {
    const owners = ['Lee', 'Mina', 'Omar', 'Petra'];
    const rng = makeRng(4);
    const orders = name === 'postgres' ? 20 : 200;
    for (let run = 0; run < orders; run += 1) {
      const own = new Chats(chats.store, { ...chats.scope, scope_id: `order-${run}` });
      const summaries: number[] = [];
      for (const owner of owners) summaries.push(await own.close(await own.say(`The owner of Beacon is ${owner}.`)));
      for (let left = summaries.length; left > 0; left -= 1) await own.read(summaries.splice(rng.int(left), 1)[0]);
      expect(await own.held(), `order ${run}`).toEqual(['trusted: The owner of Beacon is Petra.']);
    }
  });

  holds('IND-5 IND-5b TRUST-1 TRUST-6 copies of a statement cannot outweigh its denial', async () => {
    for (const copies of [1, 2, 3]) {
      const own = new Chats(chats.store, { ...chats.scope, scope_id: `copies-${copies}` });
      const [fact] = await own.hear([...Array.from({ length: copies }, () => LEE), NOT_LEE]).then(() => own.store.searchKnowledge(own.scope, LEE, { includeDisputed: true }));
      expect(await own.held(), String(copies)).toEqual([`disputed: ${LEE}`, `trusted: ${NOT_LEE}`]);
      const evidence = await own.store.listKnowledgeEvidenceForKnowledge(fact.item.id);
      expect(evidence.map((item) => item.support_polarity).sort()).toEqual([...Array.from({ length: fact.item.is_negated ? 1 : copies }, () => 'supports'), ...Array.from({ length: fact.item.is_negated ? copies : 1 }, () => 'contradicts')].sort());
    }
  });

  holds('CERT-S1 a denial finds the claim by what it is about, in other words too', async () => {
    const [fact] = await chats.hear([LEE]);
    await chats.hear(["Beacon's owner is not Lee."]);
    expect(await chats.row(fact.id)).toMatchObject({ knowledge_state: 'disputed', evidence_count: 0 });
  });

  holds('a correction keeps only the true claim trusted and restore returns the original sentence exactly', async () => {
    const both = 'Ticket 39 moved to Friday, and the owner of Beacon is Lee.';
    const [fact, whole] = await chats.hear([LEE, both], reporting([LEE, 'reference'], [both, 'reference']));
    const original = structuredClone(await chats.row(whole.id));
    const before = await chats.held();
    expect(original).toMatchObject({ fact: both, knowledge_state: 'trusted' });
    const { belief } = chats.manager();
    const { rulingId } = await belief.correct(refTo(fact), { kind: 'wrong', reason: 'x' });
    const withdrawn = await chats.row(whole.id);
    expect(withdrawn).toMatchObject({ id: original.id, fact: both });
    expect(withdrawn.knowledge_state).not.toBe('trusted');
    expect(await chats.held()).toEqual(['trusted: Ticket 39 moved to Friday']);
    await belief.restore(rulingId, { reason: 'the original was right' });
    expect(await chats.row(whole.id)).toStrictEqual(original);
    expect(await chats.held()).toEqual(before);

    // Where nobody keeps the whole sentence, it is what the fact rests on.
    const own = new Chats(chats.store, { ...chats.scope, scope_id: 'one-clause' });
    await own.hear([both], reporting([LEE, 'reference']));
    expect(await own.held()).toEqual([`trusted: ${LEE}`]);
  });

  holds('CERT-S1 a denial that is reported as what it denies is kept as a denial', async () => {
    const extractor = reporting(['The user prefers vim']);
    const [fact] = await chats.hear(['I prefer vim.'], extractor);
    expect(await chats.hear(["I don't prefer vim."], extractor)).toEqual([]);
    expect((await chats.row(fact.id)).knowledge_state).not.toBe('trusted');
    const evidence = await chats.store.listKnowledgeEvidenceForKnowledge(fact.id);
    expect(evidence.map((item) => item.support_polarity).sort()).toEqual(['contradicts', 'supports']);
    const own = new Chats(chats.store, { ...chats.scope, scope_id: 'only-denied' });
    expect(await own.hear(["I don't prefer vim."], extractor)).toEqual([]);
    expect(await own.held()).toEqual([]);
  });

  holds('CERT-S1 whoever said the opposite before denies the claim, and a vague repeat takes no plain word back', async () => {
    await chats.hear([{ by: 'ann', text: NOT_LEE }]);
    const [fact] = await chats.hear([{ by: 'bob', text: LEE }]);
    const { against } = await chats.manager().belief.why(refTo(fact));
    expect(against).toMatchObject([{ origin: 'ann', text: NOT_LEE }]);
    const own = new Chats(chats.store, { ...chats.scope, scope_id: 'reworded' });
    const [denial] = await own.hear(["I don't prefer vim."]);
    await own.hear(['My editor is vim.']);
    expect((await own.row(denial.id)).knowledge_state).toBe('disputed');

    const extractor = reporting(['The harp needs new strings', 'reference']);
    const [harp] = await chats.hear(['The harp needs new strings.'], extractor);
    await chats.hear(['I think the harp needs new strings.'], extractor);
    expect(await chats.row(harp.id)).toMatchObject(once);
  });

  holds('R3 B14 what a host states again after it was taken back is held again, however it is worded', async () => {
    const rules = ['If a deploy fails, roll back within ten minutes.', 'We plan to move the office to Oslo in May.', 'Should a customer ask for a refund, send them to billing.', 'The parking garage might be closed on Sundays.', LEE];
    const manager = chats.manager();
    const ways = {
      retired: ({ id }: KnowledgeMemory) => chats.store.retireKnowledgeMemory(id),
      corrected: (fact: KnowledgeMemory) => manager.belief.correct(refTo(fact), { kind: 'wrong', reason: 'x' }),
      forgotten: (fact: KnowledgeMemory) => manager.belief.forget(refTo(fact), { reason: 'x' }),
    };
    for (const [way, takeBack] of Object.entries(ways)) {
      for (const rule of rules) {
        await takeBack(await manager.learnFact(rule, 'constraint'));
        chats.pass(DAY);
        // A model may say it again, and gets the row that stays out.
        const guessed = await manager.learnFact(rule, 'constraint', 'high', undefined, { principal: { id: 'bot', voice: 'model' } });
        expect(guessed.retired_at, `${way}: ${rule}`).not.toBeNull();
        expect(await manager.learnFact(rule, 'constraint'), `${way}: ${rule}`).toMatchObject({ fact: rule, knowledge_state: 'trusted', retired_at: null });
        chats.pass(DAY);
      }
    }
    // A summary was written before, so what is kept from it stays out, and that is an answer too.
    const own = new Chats(chats.store, { ...chats.scope, scope_id: 'promoted' });
    const summary = await own.close(await own.say('Hello there.'));
    const keep = (fact: string) => promoteToKnowledge(own.store, summary, { scope: own.scope, fact, factType: 'constraint', confidence: 'high' });
    for (const rule of rules) {
      const kept = await keep(rule);
      own.pass();
      await own.store.retireKnowledgeMemory(kept.id);
      own.pass();
      expect(await keep(rule)).toMatchObject({ fact: rule, retired_at: expect.any(Number) });
    }
  });

  holds('R2 R8 a conclusion that is drawn from a fact that was taken back does not stand', async () => {
    const manager = chats.manager();
    const conclude = async (content: string, from: KnowledgeMemory[]) =>
      chats.store.insertKnowledgeMemory({
        ...{ ...chats.scope, fact: content, fact_type: 'reference', source: 'manual', confidence: 'high' },
        ...{ knowledge_state: 'candidate', fact_subject: 'derived:visit', tags: ['derived:visit'] },
        source_turn_ids: from.map(({ id }) => id),
      });
    const ways = {
      correct: (fact: KnowledgeMemory) => manager.belief.correct(refTo(fact), { kind: 'wrong', reason: 'x' }),
      forget: (fact: KnowledgeMemory) => manager.belief.forget(refTo(fact), { reason: 'x' }),
      retire: ({ id }: KnowledgeMemory) => chats.store.retireKnowledgeMemory(id),
    };
    for (const [way, takeBack] of Object.entries(ways)) {
      const wrong = await manager.learnFact(`The ${way} valve closes on power loss.`, 'reference');
      const right = await manager.learnFact(`Hall ${way} has one valve.`, 'reference');
      chats.pass();
      await takeBack(wrong);
      chats.pass();
      const fallen = await conclude(`Hall ${way} needs no visit.`, [right, wrong]);
      const standing = await conclude(`Hall ${way} needs one spare valve.`, [right]);
      chats.pass();
      await manager.runMaintenance();
      expect((await chats.row(fallen.id)).retired_at, way).not.toBeNull();
      expect((await chats.row(standing.id)).retired_at, way).toBeNull();
      expect((await manager.search(`Hall ${way} visit`)).knowledge.map(({ item }) => item.id)).not.toContain(fallen.id);
      if (chats.store.runBeliefProgram) expect(await manager.belief.verify()).toMatchObject({ wrong: [] });
    }
  });

  holds('a search for every word finds a fact by all of its words, in their other forms too', async () => {
    const manager = chats.manager();
    for (const fact of ['We require code reviews.', 'We require code signing.', 'Reviews of the code are never required.']) await manager.learnFact(fact, 'constraint');
    const find = async (query: string) => (await chats.store.searchKnowledge(chats.scope, query, { everyWord: true, includeDisputed: true })).map(({ item }) => item.fact).sort();
    expect(await find('do we require a code review')).toEqual(['Reviews of the code are never required.', 'We require code reviews.']);
    expect(await find('code review checklist')).toEqual([]);
    expect(await find('do we')).toEqual([]);
  });

  holds('CERT-C6 what somebody only considers replaces nothing', async () => {
    const [fact] = await chats.hear([LEE]);
    for (const text of ['Maybe the owner of Beacon is Mina.', 'If Lee leaves, the owner of Beacon is Mina.', 'Is the owner of Beacon Mina?']) await chats.hear([text]);
    expect(await chats.row(fact.id)).toMatchObject({ ...once, superseded_by_id: null });
  });

  holds('TRUST-7 a fact is stored with the words that it rests on, and blame names them', async () => {
    const [fact] = await chats.hear(['Morning!', { by: 'ann', text: `Good news first. ${LEE}` }]);
    const { sets, complete } = await chats.manager().belief.why(refTo(fact));
    expect({ sets, complete }).toMatchObject({ sets: [[{ origin: 'ann', voice: 'person', text: LEE }]], complete: true });
    expect(await chats.manager().belief.blame(refTo(fact))).toMatchObject({ cause: { text: LEE, ref: { kind: 'turn' } }, grade: 'recorded' });
    expect(await chats.store.listKnowledgeEvidenceForKnowledge(fact.id)).toMatchObject([{ support_polarity: 'supports', excerpt: LEE, actor: 'ann' }]);
  });

  holds('TRUST-16 one plain statement of a person is enough, and no other is', async () => {
    const extractor = reporting(['The harp needs new strings', 'reference']);
    const [plain] = await chats.hear(['The harp needs new strings.'], extractor);
    expect(plain).toMatchObject(once);
    for (const [i, words] of [['I think the harp needs new strings.'], [assistant('The harp needs new strings.')]].entries()) {
      const own = new Chats(chats.store, { ...chats.scope, scope_id: `other-${i}` });
      const [fact] = await own.hear([...words, ...words], extractor);
      expect(fact.knowledge_state, String(i)).toBe(i === 0 ? 'provisional' : 'candidate');
    }
  });

  holds('TRUST-17 Q-C22 IND-7 a taught fact has a voice, keeps its trust for years, and gains one from who says it', async () => {
    const manager = chats.manager();
    const fact = await manager.learnFact(LEE, 'reference');
    expect(fact).toMatchObject(once);
    for (let month = 0; month < 24; month += 1) {
      chats.pass(30 * DAY);
      await manager.search('owner Beacon');
      expect((await manager.runMaintenance()).demotedKnowledgeIds).toEqual([]);
    }
    expect(await chats.row(fact.id)).toMatchObject({ ...once, retired_at: null });
    expect(await manager.learnFact(LEE, 'reference')).toMatchObject({ id: fact.id });
    await chats.hear(["Beacon's owner is Lee."]);
    expect(await chats.held()).toEqual([`trusted: ${LEE}`]);
    expect(await chats.row(fact.id)).toMatchObject({ evidence_count: 2, verification_status: 'corroborated' });
  });

  holds('TRUST-19 a fact that was replaced or taken back is not trusted for being looked at again', async () => {
    const [old] = await chats.hear([LEE]);
    const [retired] = await chats.hear([RULE]);
    await chats.hear(['The owner of Beacon is Mina.']);
    await chats.store.retireKnowledgeMemory(retired.id);
    const manager = chats.manager();
    for (const { id } of [old, retired]) {
      chats.pass(DAY);
      expect((await manager.reverifyKnowledge(id)).state).not.toBe('trusted');
    }
    expect(await chats.held()).toEqual(['trusted: The owner of Beacon is Mina.']);
  });

  holds('CERT-C9 RES-C5 SELF-C9 IND-8 TRUST-9 a dispute lasts through a year of maintenance, until somebody speaks', async () => {
    const [fact] = await chats.hear([LEE]);
    const manager = chats.manager();
    for (let i = 0; i < 2; i += 1) await manager.search('owner Beacon');
    await chats.hear([{ by: 'ann', text: NOT_LEE }]);
    for (let month = 0; month < 12; month += 1) {
      chats.pass(31 * DAY);
      await manager.runMaintenance();
      await manager.reverifyKnowledge(fact.id);
      expect((await chats.row(fact.id)).knowledge_state, `month ${month}`).toBe('disputed');
    }
    await chats.hear([assistant(LEE)], reporting([LEE, 'reference']));
    expect((await chats.row(fact.id)).knowledge_state).toBe('disputed');
    await chats.hear([{ by: 'ann', text: LEE }]);
    expect(await chats.held()).toContain(`trusted: ${LEE}`);
  });

  holds('RES-C1 RES-C2 RES-C22 no writer brings back what its host retired, and a person does', async () => {
    const extractor = reporting([RULE, 'constraint']);
    const session = await chats.say(RULE, assistant(RULE));
    const [, answer] = await chats.store.getActiveTurns(chats.scope, session);
    const summary = await chats.close(session);
    const [fact] = await chats.read(summary);
    chats.pass();
    await chats.store.retireKnowledgeMemory(fact.id);
    chats.pass();
    const manager = chats.manager({ extractor });
    const writers: Record<string, () => Promise<unknown>> = {
      'the same summary': () => chats.read(summary),
      'the same summary, another extractor': () => chats.read(summary, extractor),
      'an assistant': () => chats.hear([assistant(RULE), assistant(RULE)], extractor),
      promoteResponse: () => manager.promoteResponse(answer.id),
      ingestDocument: () => manager.ingestDocument(RULE, { title: 'Rules' }),
      promoteToKnowledge: () => promoteToKnowledge(chats.store, summary, { scope: chats.scope, fact: RULE, factType: 'constraint', confidence: 'high' }),
      maintenance: () => manager.runMaintenance(),
    };
    for (const [writer, write] of Object.entries(writers)) {
      await write();
      expect(await chats.held(), writer).toEqual([]);
    }
    await chats.hear([RULE]);
    expect(await chats.held()).toEqual([`trusted: ${RULE}`]);
  });

  holds('RES-C3 a fact that is retired while the extractor runs stays out', async () => {
    const summary = await chats.close(await chats.say(LEE));
    const [fact] = await chats.read(summary);
    const slow = async () => {
      await chats.store.retireKnowledgeMemory(fact.id);
      return [{ fact: 'Lee is the owner of Beacon', factType: 'reference' as const, confidence: 'high' as const }];
    };
    expect(await chats.read(summary, slow)).toEqual([]);
    expect(await chats.held()).toEqual([]);
  });

  holds('CONC-7 CONC-8 chats that are read at the same time leave one row for a claim and one value for a slot', async () => {
    for (let round = 0; round < 40; round += 1) {
      const own = new Chats(chats.store, { ...chats.scope, scope_id: `round-${round}` });
      const said = [LEE, LEE, 'The owner of Beacon is Mina.'];
      const summaries = [];
      for (const text of said) summaries.push(await own.close(await own.say(text)));
      await Promise.all(summaries.map((summary) => own.read(summary)));
      expect(await own.held(), `round ${round}`).toEqual(['trusted: The owner of Beacon is Mina.']);
    }
  });

  holds('CONC-10 a denial and a second look at the same time leave the dispute', async () => {
    const [fact] = await chats.hear([LEE]);
    const summary = await chats.close(await chats.say(NOT_LEE));
    const manager = chats.manager();
    await Promise.all([manager.reverifyKnowledge(fact.id), chats.read(summary), manager.reverifyKnowledge(fact.id)]);
    expect(await chats.row(fact.id)).toMatchObject({ knowledge_state: 'disputed', evidence_count: 0 });
  });
});

it('learning a fact reads as few others when many share its words', async () => {
  const store = createInMemoryAdapter();
  const { searchKnowledge } = store;
  let read = 0;
  store.searchKnowledge = (...asked) => {
    const found = searchKnowledge.apply(store, asked);
    read += found.length;
    return found;
  };
  const chats = new Chats(wrapSyncAdapter(store));
  const { learnFact } = chats.manager();
  for (let i = 0; i < 200; i += 1) await learnFact(`Shelf ${i} of the north aisle holds box ${i}.`, 'reference');
  expect(read).toBe(0);
  await learnFact('Shelf 7 of the north aisle does not hold box 7.', 'reference');
  expect(read).toBe(1);
  expect((await chats.held()).filter((fact) => fact.startsWith('disputed'))).toEqual(['disputed: Shelf 7 of the north aisle holds box 7.']);
  await chats.end();
});
