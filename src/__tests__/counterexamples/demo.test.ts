/** What a life of three years met, which examples/debug-your-past tells. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import { OPERATOR } from '../../contracts/belief.js';
import type { Decide, Ref } from '../../contracts/belief.js';
import { ValidationError } from '../../contracts/errors.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { derive as drawn } from '../../core/belief/admit.js';
import type { Derivation } from '../../core/belief/admit.js';
import type { MemoryContext } from '../../core/context.js';
import {
  derive,
  registerDerivationHandler,
  unregisterDerivationHandler,
} from '../../core/derived.js';
import { formatContextForPrompt } from '../../core/formatter.js';
import {
  claimOf,
  closeStores,
  conclude,
  memoryOn,
  SCOPE,
  STORES,
  tell,
  withStore,
} from '../belief-past.js';
import { assistant, Chats, DAY, reporting } from '../helpers/chats.js';
import { harnessCases, isSkipped } from '../helpers/verification-harness.js';
import type { HarnessAdapter } from '../helpers/verification-harness.js';

const CLAIM = 'The T4 valve closes on power loss.';
const TRUTH = 'The T4 valve stays open on power loss.';
const VISIT = 'Valve 1 needs no visit.';
const SEND = 'Somebody is to be sent to hall 7.';
const LEAD = { id: 'lead', voice: 'person' } as const;
const BOT = { id: 'bot', voice: 'model' } as const;
const wrong = { kind: 'wrong', to: TRUTH, reason: 'the manual says so' } as const;
const refTo = ({ id }: Pick<KnowledgeMemory, 'id'>): Ref => ({ kind: 'fact', id });

describe.each(harnessCases())(
  'what the demo showed [%s]',
  { timeout: 60_000 },
  (name, openStore) => {
    let harness: HarnessAdapter;
    let chats: Chats;
    beforeEach(async () => {
      if (isSkipped(name)) return;
      harness = await openStore();
      chats = new Chats(harness.adapter);
    }, 60_000);
    afterEach(async () => {
      if (isSkipped(name)) return;
      unregisterDerivationHandler('visit');
      await chats.end();
      await harness.close();
    });
    const holds = (title: string, test: () => Promise<void>) =>
      it.skipIf(isSkipped(name))(title, test);
    const teach = (fact: string) =>
      chats.manager().learnFact(fact, 'reference', 'high', undefined, { principal: LEAD });
    /** A guess of a model, which nobody confirms. */
    const suppose = (fact: string) =>
      chats.hear([assistant(`I guess ${fact}`)], reporting([fact, 'reference']));
    /** What a host concludes, stored by `derive`. */
    const draw = async (
      content: string,
      from: number[],
      scope = chats.scope,
    ): Promise<KnowledgeMemory> => {
      const said = { type: 'visit', confidence: 0.9, rationale: 'It follows.' };
      registerDerivationHandler('visit', () => [{ ...said, content, sourceKnowledgeIds: from }]);
      const nothing = { newFacts: [], patternsFound: [], sessionsAnalyzed: 0, sourceMemoryIds: [] };
      const where = { asyncAdapter: chats.store, scope };
      const outputs = await derive(nothing, [], { outputTypes: ['visit'] }, where);
      expect(outputs.map((output) => output.content)).toEqual([content]);
      const rows = await chats.store.getActiveKnowledgeMemory(scope);
      return rows.find(({ fact }) => fact === content)!;
    };
    const isHeld = async (fact: string) => (await chats.held()).some((row) => row.endsWith(fact));

    holds(
      'a conclusion that derive stores says what it rests on, and falls with that',
      async () => {
        const { belief } = chats.manager();
        const claim = await teach(CLAIM);
        const visit = refTo(await draw(VISIT, [claim.id]));
        const { sets, complete } = await belief.why(visit);
        expect([sets.length, complete]).toEqual([1, true]);
        expect(JSON.stringify(sets)).toContain(CLAIM);
        chats.pass();
        await belief.correct(refTo(claim), wrong);
        expect(await isHeld(VISIT)).toBe(false);
        chats.pass();
        expect(await draw(VISIT, [claim.id])).toBeUndefined();
        const tooMany = Array.from({ length: 1001 }, (_, i) => i + 1);
        await expect(draw('All.', tooMany)).rejects.toThrow(ValidationError);
      },
    );

    holds('what a person confirms is their word, and the proposal stays what it was', async () => {
      const { belief } = chats.manager();
      const claim = refTo(await teach(CLAIM));
      chats.pass();
      const { rulingId, replacement: proposed } = await belief.as(BOT).correct(claim, wrong);
      const guess = await belief.why(proposed!);
      expect(JSON.stringify(guess.sets)).toContain('"bot"');
      expect(guess.rulings).toMatchObject([{ id: rulingId, act: 'propose', by: BOT }]);
      chats.pass();
      const { replacement, rulingId: confirmed } = await belief
        .as(LEAD)
        .confirm(rulingId, { reason: 'I looked' });
      const truth = replacement!;
      expect(truth).toEqual(proposed);
      expect((await belief.blame(truth)).cause).toMatchObject({ origin: 'lead' });
      const { sets, rulings, standing } = await belief.why(truth);
      expect(standing).toBe('trusted');
      expect(JSON.stringify(sets)).toContain('"lead"');
      expect(JSON.stringify(sets)).not.toContain('"bot"');
      const proposal = rulings.find(({ id }) => id === rulingId);
      expect(proposal).toMatchObject({ act: 'propose', by: BOT, replacement: truth });
      chats.pass();
      await belief.restore(confirmed, { reason: 'too soon' });
      expect(JSON.stringify((await belief.why(truth)).sets)).not.toContain('"lead"');
    });

    holds('who may read what a proposal is about may read who made it', async () => {
      const other = new Chats(harness.adapter, { ...chats.scope, scope_id: 'beside' });
      const visibilityClass = 'workspace';
      const { id } = await chats
        .manager()
        .learnFact(CLAIM, 'reference', 'high', undefined, { principal: LEAD, visibilityClass });
      const { rulingId, replacement } = await chats
        .manager()
        .belief.as(BOT)
        .correct({ kind: 'fact', id }, wrong);
      const { rulings } = await other.manager().belief.why(replacement!);
      expect(rulings).toMatchObject([{ id: rulingId, by: BOT }]);
      await other.end();
    });

    holds('a name that the context shows was mentioned, however it is written', async () => {
      await teach(CLAIM);
      await teach('The pump HX200 is in hall 9.');
      await chats.hear([assistant('Hall 9: leave it.')]);
      const never = async (question: string) =>
        (await chats.manager().getContext(question)).recall?.neverMentioned;
      expect(
        await never('Hall 4 has lost power. What does the T4 valve do on power loss?'),
      ).toEqual([]);
      for (const name of ['T4s', 'T-4'])
        expect(await never(`Do the valves ${name} close on power loss?`)).toEqual([]);
      for (const name of ['HX200', 'HX-200'])
        expect(await never(`Where is the pump ${name}?`)).toEqual([]);
      await chats.manager().trackWorkItem('Replace the pump ZX300', 'objective');
      expect(await never('Who replaces ZX300?')).toEqual([]);
      expect(await never('Does the T5 valve close on power loss?')).toEqual(['t5']);
      expect(await never('Does the T44 valve close on power loss?')).toEqual(['t44']);
      const context = await chats.manager().getContext('What does Kowalski say of the T4 valve?');
      expect(context.recall?.neverMentioned).toEqual(['kowalski']);
      expect(formatContextForPrompt(context)).toContain('Never mentioned here: kowalski.');
    });

    holds(
      'a conclusion stays as long as what it rests on is no guess, and a guess does not',
      async () => {
        const claim = await teach(CLAIM);
        const [guess] = await suppose('The T9 valve is loud.');
        const visit = await draw(VISIT, [claim.id]);
        await draw('Hall 1 needs no visit.', [visit.id]);
        await draw('Valve 9 needs a visit.', [guess.id]);
        await draw('Valves 1 and 9 differ.', [claim.id, guess.id]);
        await draw('Valves 1 and 8 differ.', [claim.id, 999_999]);
        const { knowledge } = await chats
          .manager()
          .ingestDocument('The owner of Beacon is Lee.', { title: 'Owners' });
        expect(knowledge).toMatchObject([{ knowledge_state: 'provisional' }]);
        await draw('Ask Lee.', [knowledge[0].id]);
        chats.pass(31 * DAY);
        await chats.manager().runMaintenance();
        const held = (await chats.held()).filter((row) => row.startsWith('candidate'));
        const kept = ['candidate: Ask Lee.', 'candidate: Hall 1 needs no visit.'];
        expect(held).toEqual([...kept, `candidate: ${VISIT}`]);
        await chats.manager().belief.correct(refTo(claim), wrong);
        const left = (await chats.held()).filter((row) => row.startsWith('candidate'));
        expect(left).toEqual(['candidate: Ask Lee.']);
      },
    );

    holds('a full memory lets guesses go, and no conclusion from what is trusted', async () => {
      const claim = await teach(CLAIM);
      await draw(VISIT, [claim.id]);
      for (const n of [5, 6, 7, 8]) await suppose(`The T${n} valve is loud.`);
      await chats.manager().runMaintenance({ maxActiveKnowledgeItems: 3 });
      expect(await isHeld(VISIT)).toBe(true);
      expect(await chats.held()).toHaveLength(4);
    });

    holds('conclusions take no room from what people said', async () => {
      const claim = await teach(CLAIM);
      const code = 'The gate code of hall 3 is 7712.';
      await chats.hear([`I think ${code}`], reporting([code, 'reference']));
      for (const n of [1, 2, 3, 4]) await draw(`Hall ${n} needs no visit.`, [claim.id]);
      const before = await chats.held();
      expect(before).toContain(`provisional: ${code}`);
      await chats.manager().runMaintenance({ maxActiveKnowledgeItems: 3 });
      expect(await chats.held()).toEqual(before);
      const found = await chats.manager().getContext('What is the gate code of hall 3?');
      expect(JSON.stringify(found)).toContain(code);
    });

    holds('a conclusion that is read in from an export has no known cause', async () => {
      const visibilityClass = 'workspace';
      const night = chats.manager();
      const say = (fact: string, id: string) =>
        night.learnFact(fact, 'reference', 'high', undefined, {
          principal: { id, voice: 'person' },
          visibilityClass,
        });
      const planner = new Chats(harness.adapter, { ...chats.scope, scope_id: 'planner' });
      const ann = await say(CLAIM, 'ann');
      const bob = await say('Hall 7 floods when it rains.', 'bob');
      // Whether it would have been concluded from what Bob said alone nobody recorded.
      await draw(SEND, [ann.id, bob.id], planner.scope);
      const { files } = await planner.manager().curation.exportAsMarkdown({ groupBy: 'flat' });
      const text = [...files.values()].find((file) => file.includes(SEND))!;
      await night.ingestDocument(text, { title: 'plan' });
      const { receipt } = await night.getContext('Is somebody to be sent to hall 7?');
      const decide: Decide<MemoryContext> = ({ relevantKnowledge }) =>
        relevantKnowledge.some(({ fact }) => fact.includes('sent to hall 7'));
      const least = await night.belief.smallestChange({ receipt: receipt!, decide });
      expect(least.sets).toContainEqual([refTo(ann)]);
      expect(least.grade).toBe('recorded');
      await night.recordDecision({ receipt: receipt!, outcome: 'good' });
      const report = await night.belief.replay({ without: [refTo(ann)], decide });
      expect(report).toMatchObject({ grade: 'recorded', decisions: [{ changed: true }] });
      await planner.end();
    });
  },
);

describe('how sure the smallest change is', () => {
  afterAll(closeStores);
  const elsewhere = { ...SCOPE, scope_id: 'other' };
  const isMysql: Decide<MemoryContext> = ({ relevantKnowledge }) =>
    relevantKnowledge.some(({ fact }) => fact === 'uses mysql');

  type Life = { adapter: AsyncStorageAdapter; from: Ref[]; secret: Ref };
  /** What more there is, of which nobody knows what it would be, and how sure that leaves it. */
  const LIVES: [string, 'demonstrated' | 'recorded', (life: Life) => Promise<unknown>][] = [
    ['nothing that others could be shown', 'demonstrated', async () => undefined],
    [
      'also something that could be shown',
      'recorded',
      ({ adapter, from }) => conclude(adapter, 'mysql runs in dublin', from),
    ],
    [
      'also a line of a text that others may read',
      'recorded',
      ({ adapter, from }) =>
        concludeElsewhere(adapter, from, { part: { kind: 'playbook', id: 1, start: 0, end: 9 } }),
    ],
    [
      'corrected as far as the asker',
      'recorded',
      ({ adapter, secret }) =>
        memoryOn(adapter, { scope: elsewhere }).belief.correct(secret, {
          ...{ kind: 'wrong', reason: 'nobody said so', reach: 'tenant' },
        }),
    ],
  ];
  const concludeElsewhere = (adapter: AsyncStorageAdapter, from: Ref[], out: Derivation['out']) =>
    adapter.runBeliefProgram!(
      () => drawn({ scope: elsewhere, principal: OPERATOR, out, from, recipe: 'model' }),
      elsewhere,
    );
  const cases = STORES.filter(({ enabled }) => enabled).flatMap((driver) =>
    LIVES.map(([what, grade, more]) => ({ name: driver.name, driver, what, grade, more })),
  );

  it.for(cases)(
    'is $grade where what is unknown is $what, on $name',
    { timeout: 60_000 },
    ({ driver, grade, more }) =>
      withStore(driver, async ({ adapter }) => {
        const ann = await tell(adapter, 'ann', 'uses mysql');
        const bob = await tell(adapter, 'bob', 'hosted in dublin');
        const from = [ann.fact, bob.fact];
        const claim = claimOf('a secret of mysql in dublin', elsewhere);
        const { row } = await concludeElsewhere(adapter, from, { claim });
        await more({ adapter, from, secret: refTo(row!) });
        const memory = memoryOn(adapter);
        const { receipt } = await (await memory.belief.branch()).getContext('which database?');
        const found = await memory.belief.smallestChange({ receipt: receipt!, decide: isMysql });
        expect(found).toMatchObject({ claim: 'smallest', grade });
        if (grade === 'demonstrated') expect(found.impact.unseen).toBe(1);
        expect(JSON.stringify(found)).not.toContain('secret');
      }),
  );
});
