/**
 * What is stored as a fact must be what was said. The laws are checked over sentences
 * put together from a grammar (seeded, so a failure repeats), and on every adapter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type { Stance } from '../contracts/statement.js';
import type { Turn, TurnRole } from '../contracts/types.js';
import { createRegexExtractor, normalizeExtractedFact } from '../core/extractor.js';
import { extractKnowledge } from '../core/orchestrator.js';
import { formStatements, isFirm, readStatement, readTurns, splitSentences, type VoiceOf } from '../core/claims/statements.js';
import { createExtractiveSummarizer } from '../summarizers/extractive.js';
import { harnessCases, isSkipped, makeRng, verifyScope, type HarnessAdapter } from './helpers/verification-harness.js';

const RUNS = 300;
const THINGS = ['Beacon', 'Harbor', 'the billing service', 'Lantern', 'the staging cluster'] as const;
const ATTRIBUTES = ['message queue', 'owner', 'release day', 'time zone'] as const;
const VALUES = ['NATS', 'Kafka', 'Mina', 'Tuesday', 'Lisbon', 'Redis'] as const;

type Rng = ReturnType<typeof makeRng>;

const capital = (text: string): string => text[0].toUpperCase() + text.slice(1);
const clause = (rng: Rng): string => `the ${rng.pick(ATTRIBUTES)} for ${rng.pick(THINGS)} is ${rng.pick(VALUES)}`;
const denial = (rng: Rng): string => clause(rng).replace(' is ', ' is not ');

const QUALIFIED: Array<[Stance, (c: string) => string]> = [
  ['hedged', (c) => `Maybe ${c}.`],
  ['hedged', (c) => `I am not sure, but I think ${c}.`],
  ['conditional', (c) => `If the audit fails, ${c}.`],
  ['conditional', (c) => `${capital(c)}, unless legal objects.`],
  ['asked', (c) => `Do you know whether ${c}?`],
  ['asked', (c) => `${capital(c)}?`],
  ['attributed', (c) => `Hugo says ${c}.`],
  ['attributed', (c) => `According to the vendor, ${c}.`],
  ['quoted', (c) => `The slide reads "${c}".`],
  ['joking', (c) => `${capital(c)}, just kidding.`],
];

const user = (content: string, i = 0) => ({ id: i + 1, role: 'user' as const, actor: 'user', content, created_at: 1_700_000_000 + i });
const told = (fact: string) => ({ fact, factType: 'reference' as const, confidence: 'high' as const });
const form = (...contents: string[]) => formStatements(readTurns(contents.map(user)));
const stancesOf = (turns: Parameters<typeof readTurns>[0], voiceOf?: VoiceOf) => formStatements(readTurns(turns), voiceOf).map(({ stance }) => stance);

function forAll(law: (rng: Rng) => void): void {
  for (let seed = 1; seed <= RUNS; seed += 1) law(makeRng(seed));
}

describe('reading a sentence', () => {
  it('never flips polarity', () => {
    forAll((rng) => {
      const [said, denied] = [clause(rng), denial(rng)].map((c) => form(`${capital(c)}.`));
      expect(said.map(({ claim, stance }) => [claim?.negated, stance])).toEqual([[false, 'asserted']]);
      expect(denied.map(({ claim, stance }) => [claim?.negated, stance])).toEqual([[true, 'denied']]);
    });
  });

  it('never drops a condition, a doubt, a question or a source', () => {
    forAll((rng) => {
      const [stance, qualify] = rng.pick(QUALIFIED);
      const sentence = qualify(clause(rng));
      expect(isFirm(stance)).toBe(false);
      expect(readStatement(sentence).stance, sentence).toBe(stance);
      expect(form(sentence)).toMatchObject(stance === 'asked' ? [] : [{ text: sentence, stance }]);
    });
  });

  it('says where in the turn each statement stands', () => {
    forAll((rng) => {
      const content = Array.from({ length: 1 + rng.int(4) }, () => rng.pick(QUALIFIED)[1](clause(rng))).join(rng.pick([' ', '\n', '  ']));
      for (const { text, start, end } of splitSentences(content)) expect(content.slice(start, end)).toBe(text);
      for (const { statements } of readTurns([user(content)])) {
        for (const { text, start, end } of statements) expect(content.slice(start, end)).toBe(text);
      }
    });
  });

  it('reads what it stored as it read what was said', () => {
    forAll((rng) => {
      const pronoun = `${capital(rng.pick(THINGS))} is slow today. It runs on ${rng.pick(VALUES)}.`;
      const answer = `What is ${clause(rng)} for? ${rng.pick(VALUES)}.`;
      for (const content of [`${capital(clause(rng))}.`, `${capital(denial(rng))}.`, pronoun, answer]) {
        for (const { text, claim, stance } of form(content)) {
          const again = readStatement(text);
          expect(again.stance).toBe(stance);
          expect(again.claim && [again.claim.subject, again.claim.attribute, again.claim.value, again.claim.negated]).toEqual(
            claim && [claim.subject, claim.attribute, claim.value, claim.negated],
          );
        }
      }
    });
  });

  it('forms one statement from the same sentence said twice', () => {
    forAll((rng) => {
      const sentence = `${capital(clause(rng))}.`;
      const formed = form(sentence, sentence);
      expect(formed).toHaveLength(1);
      expect(formed[0].turns).toHaveLength(2);
    });
  });

  it.each([
    ["We don't require code review.", true],
    ["Beacon doesn't depend on Redis any more.", true],
    ['The rollout must not start on a Friday.', true],
    ['I just realized that Harbor runs on NATS.', false],
  ])('%s is firm and keeps its polarity', (sentence, negative) => {
    expect(readStatement(sentence)).toMatchObject({ negative, stance: negative ? 'denied' : 'asserted' });
  });

  it.each([
    'It would be nice to have Redis.',
    'Does Beacon still run on Fly',
    'Should the audit fail, Beacon runs on Fly.',
    'Per Hugo, Beacon runs on Fly.',
    'We may well end up on Terraform.',
    'We will move Beacon to Fly in June.',
  ])('%s is not firm', (sentence) => {
    expect(isFirm(readStatement(sentence).stance)).toBe(false);
  });

  it.each([
    ["Kestrel's database is MySQL.", { subject: 'kestrel', attribute: 'database', value: 'mysql', exclusive: true }],
    ['Our database for Kestrel is MySQL.', { subject: 'kestrel', attribute: 'database', value: 'mysql' }],
    ['Mina is the owner of Beacon.', { subject: 'beacon', attribute: 'owner', value: 'mina', exclusive: true }],
    ['The owner of Beacon is now Mina.', { subject: 'beacon', value: 'mina', exclusive: true }],
    ['The owner of Beacon is now on holiday.', { subject: 'beacon', exclusive: false }],
    ['My dentist is Dr. Osei.', { subject: 'user', attribute: 'dentist', value: 'dr. osei', exclusive: true }],
    ['The database for Kestrel is also Redis.', { subject: 'kestrel', value: 'also redis', exclusive: false }],
    ['The owner of Beacon is Mina until Friday.', { subject: 'beacon', exclusive: false }],
    ["Heron's safety net is smoke tests.", { subject: 'heron', attribute: 'safety net' }],
    ['Heron uses unit tests.', null],
    ['Water the ferns every day.', null],
    ['Critics say the system must be rebuilt.', null],
  ])('reads %s', (sentence, claim) => {
    const read = readStatement(sentence).claim;
    if (claim) expect(read).toMatchObject(claim);
    else expect(read).toBeNull();
  });

  it.each([
    ['We replaced Lee with Mina as the owner of Beacon.', 'lee'],
    ['We switched from Jenkins to Buildkite.', 'jenkins'],
    ["Beacon's owner is Mina.", null],
  ])('%s says that %s no longer holds', (sentence, old) => {
    expect(readStatement(sentence).replaces).toBe(old);
  });

  it.each([
    ['Where is the spare key? In the blue tin.', 'asserted'],
    ['Which day do the bins go out? Every Thursday, since the new contract started.', 'asserted'],
    ['Do we still rent the Oslo flat? No.', 'denied'],
    ['Is Omar allergic to nuts? Maybe.', 'hedged'],
    ['The gate code is 4471. Sorry, 4417.', 'asserted'],
    ['The owner of Beacon is Lee. Just kidding.', 'joking'],
    ['The owner of Beacon is Lee. Scratch that.', 'withdrawn'],
  ])('%s is one statement, and %s', (content, stance) => {
    const [{ statements }] = readTurns([user(content)]);
    expect(statements.map(({ text, stance }) => [text, stance])).toEqual([[content, stance]]);
  });

  it.each([
    'Pretty sure the piano is a Bechstein.',
    'As far as I know the pool closes at nine.',
    'The pool closes at nine, as far as I know.',
    'Tell me the bakery opens at five.',
    'Write a story where the king is a frog.',
    'In my dream the lighthouse was painted pink.',
    'Legend has it that the well is bottomless.',
    'I bet the vineyard floods again.',
    'I am fairly confident the tenor is ill.',
    'The dog is a genius. Not.',
    'The dog is a genius, NOT!',
    'The mason is reliable. Yeah, right.',
    'The clinic opens at eight. Or was it nine?',
    'The roof should hold another winter.',
    'The violin was made in 1780 (citation needed).',
    'Trainer: the horse is lame.',
    'Old rule: always lock the shed.',
    'Proposed policy: the pool closes at nine.',
    'Rule: maybe the pool closes at nine.',
    'The keeper of the lighthouse is Olaf in the film.',
    'Chances are the bridge stays shut.',
  ])('%s is not read whole', (sentence) => {
    const { stance, whole, claim } = readStatement(sentence);
    expect(isFirm(stance) && whole).toBe(false);
    expect(claim?.exclusive ?? false).toBe(false);
  });

  it.each([
    'Our bakery opens at five.',
    'By the way, the code for the gate is 4471.',
    'Since March, the office is in Lisbon.',
    'The budget is 12,000 euros because the roof leaks.',
    'We stock tea, coffee and milk.',
    'Kestrel runs on NATS.',
    'Invoices are sent by email.',
    'Grandma no longer eats shellfish.',
    'Always lock the shed.',
    'Critical constraint: the system must run offline and avoid regressions by default.',
    'Decision: we use Postgres for the ledger.',
    'The owner of the barge is Ines, not Lee.',
    'Where is the spare key? In the blue tin.',
  ])('%s is read whole', (sentence) => {
    expect(readStatement(sentence)).toMatchObject({ whole: true, stance: expect.stringMatching(/asserted|denied/) });
  });

  it('knows a claim again however it is wrapped, and only then', () => {
    const { normalizedFact: claim } = normalizeExtractedFact(told('The search queue is Kafka.'));
    const isClaim = (text: string) => normalizeExtractedFact(told(text)).normalizedFact === claim;
    const wrapped = [
      'As of this sprint the search queue is Kafka.',
      'The search queue is Kafka, the platform team confirmed.',
      'The search queue is Kafka, confirmed by Ann.',
      'FYI, as of today the search queue is Kafka, thanks!',
    ];
    const another = [
      'The search queue is Kafka, nobody confirmed it.',
      'The search queue is Kafka, confirmed by nobody.',
      'The search queue is Kafka, not confirmed by anyone.',
      'The search queue is Kafka, once Ann has confirmed.',
      'The search queue is Kafka, if Ann confirmed.',
      'Maybe the search queue is Kafka, the platform team confirmed.',
      'As of last week the search queue is Kafka.',
      'As of this sprint the search queue is not Kafka.',
    ];
    expect(wrapped.filter((text) => !isClaim(text) || !readStatement(text).whole)).toEqual([]);
    expect(another.filter(isClaim)).toEqual([]);
    expect(readStatement('The search queue is Kafka, not confirmed by anyone.').whole).toBe(false);
  });

  it.each(['The user prefers vim and', 'We must not use tabs or', 'Send it to'])(
    'has not understood what breaks off: %s',
    (said) => expect(readStatement(said).whole).toBe(false),
  );

  it('keeps apart what stands on its own', () => {
    const contents = ['Can you check the mail? The parcel from Lisbon is late.', 'The parcel is late. Mina paid for the parcel already.'];
    for (const content of contents) expect(readTurns([user(content)])[0].statements).toHaveLength(2);
  });

  it('does not end a sentence at an abbreviation', () => {
    expect(form('Beacon needs a queue, e.g. NATS. Ask Dr. Lee about it.').map(({ text }) => text)[0]).toBe('Beacon needs a queue, e.g. NATS.');
  });

  it('keeps a sentence that it cannot read whole and claims nothing', () => {
    const [statement] = form('Ines took over from Hugo as manager of Beacon.');
    expect(statement).toMatchObject({ text: 'Ines took over from Hugo as manager of Beacon.', claim: null });
  });

  it('takes back what the speaker takes back', () => {
    expect(form('The owner of Beacon is Lee.', 'Scratch that.')).toEqual([]);
    expect(form('The owner of Beacon is Lee.', 'Sorry, make that Mina.').map(({ text }) => text)).not.toContain('The owner of Beacon is Lee.');
    expect(form('The owner of Beacon is Lee. Forget what I said about Mina.')[0].stance).toBe('asserted');
  });

  it('hears a person, a model or an operator by the role, and never by a name', () => {
    const said = (actor: string, role: TurnRole) => ({ ...user('The owner of Beacon is Lee.'), actor, role });
    for (const actor of ['alice', 'bot-7', 'user']) {
      expect(stancesOf([said(actor, 'user')])).toEqual(['asserted']);
      expect(stancesOf([said(actor, 'assistant')])).toEqual([]);
      expect(stancesOf([said(actor, 'user')], () => 'model')).toEqual(['attributed']);
    }
  });
});

describe('the extractive summary', () => {
  it('keeps a claim and its denial', async () => {
    const said = 'The billing service must store customer invoices in Lisbon.';
    const { summary } = await createExtractiveSummarizer()([said, said.replace('must', 'must not')].map((content, i) => ({ ...user(content, i), priority: 1 }) as unknown as Turn));
    expect(summary).toContain('must store');
    expect(summary).toContain('must not store');
  });
});

describe.each(harnessCases())('formation on %s', (name, factory) => {
  if (isSkipped(name)) {
    it.skip('needs POSTGRES_TEST_URL', () => {});
    return;
  }

  let harness: HarnessAdapter;
  let adapter: AsyncStorageAdapter;
  let session = 0;

  beforeEach(async () => {
    harness = await factory();
    adapter = harness.adapter;
  });

  afterEach(async () => {
    await harness.close();
  });

  type Said = string | { content: string; actor?: string; role?: TurnRole };

  /** Store the turns of one session, said at `at`, without compacting them yet. */
  async function say(scope: ReturnType<typeof verifyScope>, at: number, said: Said[]) {
    const session_id = `s${(session += 1)}`;
    const turns = await adapter.insertTurns(
      said.map((item) => (typeof item === 'string' ? { content: item } : item)).map(({ content, actor = 'user', role = 'user' as const }, i) => ({ ...scope, session_id, actor, role, content, created_at: 1_700_000_000 + at * 1000 + i })),
    );
    return { session_id, turns };
  }

  async function compact(
    scope: ReturnType<typeof verifyScope>,
    { session_id, turns }: Awaited<ReturnType<typeof say>>,
    extractor = createRegexExtractor(),
    summary?: string,
    voiceOf?: VoiceOf,
  ) {
    const workingMemory = await adapter.insertWorkingMemory({
      ...scope,
      session_id,
      summary: summary ?? turns.map(({ content }) => content).join(' '),
      key_entities: [],
      topic_tags: [],
      turn_id_start: turns[0].id,
      turn_id_end: turns.at(-1)!.id,
      turn_count: turns.length,
      compaction_trigger: 'manual',
    });
    return extractKnowledge(adapter, workingMemory.id, scope, extractor, { voiceOf });
  }

  const active = async (scope: ReturnType<typeof verifyScope>): Promise<string[]> =>
    (await adapter.getActiveKnowledgeMemory(scope)).map(({ fact, knowledge_state }) => `${knowledge_state}: ${fact}`).sort();

  it('trusts a plain statement and links it to its place, speaker and session', async () => {
    const scope = verifyScope();
    const said = await say(scope, 1, ['Morning. The owner of Beacon is Mina. Thanks!']);
    const [fact] = await compact(scope, said);
    expect(fact).toMatchObject({ fact: 'The owner of Beacon is Mina.', knowledge_state: 'trusted', tags: expect.arrayContaining(['stance:asserted']) });
    const [evidence] = await adapter.listKnowledgeEvidenceForKnowledge(fact.id);
    expect(evidence).toMatchObject({ turn_id: said.turns[0].id, actor: 'user', speaker_role: 'user', excerpt: fact.fact });
    expect(said.turns[0].content.slice(evidence.start_offset!, evidence.end_offset!)).toBe(fact.fact);
  });

  it('trusts nothing that was not plainly asserted, however often it is said', async () => {
    const rng = makeRng(7);
    for (const [i, [stance, qualify]] of QUALIFIED.entries()) {
      const scope = verifyScope({ scope_id: `qualified-${i}` });
      const sentence = qualify(clause(rng));
      for (const at of [1, 2, 3]) await compact(scope, await say(scope, at, [sentence]));
      // A question says nothing. Its turn stays, and recall finds it.
      expect(await active(scope)).toEqual(stance === 'asked' ? [] : [`provisional: ${sentence}`]);
    }
  });

  it('stores the same facts in whatever order the sessions are compacted', async () => {
    const orders = [[0, 1, 2, 3], [3, 2, 1, 0], [2, 0, 3, 1], [1, 3, 0, 2]];
    for (let seed = 1; seed <= 4; seed += 1) {
      const rng = makeRng(seed);
      const [thing, other] = ['Beacon', 'Harbor'];
      const [first, second, third] = [rng.int(2), 2 + rng.int(2), 4 + rng.int(2)].map((i) => VALUES[i]);
      const sessions = [
        [`The owner of ${thing} is ${first}.`, `Maybe the owner of ${other} is ${first}.`],
        [`The owner of ${thing} is ${second} now.`],
        [`The owner of ${thing} is ${third} now.`, `The owner of ${other} is ${second}.`],
        [`If the audit fails, the owner of ${thing} is ${first}.`],
      ];
      const results: string[][] = [];
      for (const [i, order] of orders.entries()) {
        const scope = verifyScope({ scope_id: `order-${seed}-${i}` });
        const said = [];
        for (const [at, contents] of sessions.entries()) said.push(await say(scope, at, contents));
        for (const at of order) await compact(scope, said[at]);
        results.push(await active(scope));
      }
      expect(results[0]).toContain(`trusted: The owner of ${thing} is ${third} now.`);
      expect(results[0]).toHaveLength(4);
      for (const result of results) expect(result).toEqual(results[0]);
    }
  }, 60_000);

  it('forms nothing new when a compaction is read again', async () => {
    const scope = verifyScope();
    const said = await say(scope, 1, ['The owner of Beacon is Mina.', 'Maybe Beacon uses NATS.', 'Never deploy on a Friday.']);
    await compact(scope, said);
    const before = await active(scope);
    expect(await compact(scope, said)).toEqual([]);
    expect(await active(scope)).toEqual(before);
  });

  it('keeps the earlier value as history', async () => {
    const scope = verifyScope();
    const [old] = await compact(scope, await say(scope, 1, ['The owner of Beacon is Lee.']));
    const [current] = await compact(scope, await say(scope, 2, ['We replaced Lee with Mina as the owner of Beacon.']));
    expect((await adapter.getKnowledgeMemoryById(old.id))?.superseded_by_id).toBe(current.id);
  });

  it.each([
    ["Heron's safety net is smoke tests.", 'Heron uses unit tests.'],
    ['The ferns must be watered every day.', 'The cacti must be watered every month.'],
    ['We use Postgres for billing.', 'We use Redis for the queue.'],
    ['Omar takes the train to work.', 'Omar takes the bus to the airport.'],
    ['The owner of Beacon is Mina.', 'The owner of Beacon is also Lee.'],
  ])('%s does not give way to: %s', async (one, other) => {
    const scope = verifyScope();
    await compact(scope, await say(scope, 1, [one]));
    await compact(scope, await say(scope, 2, [other]));
    expect(await active(scope)).toEqual([`trusted: ${one}`, `trusted: ${other}`].sort());
  });

  it('keeps two orders side by side, and trusts neither before it is more than an order', async () => {
    const scope = verifyScope();
    const orders = ['Water the ferns every day.', 'Water the cacti every month.'];
    for (const [at, order] of orders.entries()) await compact(scope, await say(scope, at, [order]));
    expect(await active(scope)).toEqual(orders.map((order) => `provisional: ${order}`).sort());
  });

  it.each([
    ['The owner of Beacon is Lee.', "Beacon's owner is Mina."],
    ['The caterer for the wedding is Alba.', 'We replaced Alba with Nico as the caterer for the wedding.'],
  ])('%s gives way to: %s', async (one, other) => {
    const scope = verifyScope();
    await compact(scope, await say(scope, 1, [one]));
    await compact(scope, await say(scope, 2, [other]));
    expect(await active(scope)).toEqual([`trusted: ${other}`]);
  });

  it.each([
    ['My son is allergic to walnuts.', 'My son is seven.'],
    ['Our landlord is Petra Nilsen.', 'Our landlord is annoyed about the bins.'],
    ['The owner of Beacon is Lee.', 'The owner of Beacon is on holiday.'],
    ['The owner of Beacon is Lee.', 'The owner of Beacon is Dutch.'],
    ['The price of the ticket is 40 euros.', 'The price of the ticket is outrageous.'],
    ["Anna's birthday is May 3.", "Anna's birthday is a public holiday."],
    ['My son is seven.', 'My son is Leo.'],
    ['I prefer dark chocolate.', 'I prefer light mode.'],
  ])('%s is another matter than: %s', async (one, other) => {
    const scope = verifyScope();
    await compact(scope, await say(scope, 1, [one]));
    await compact(scope, await say(scope, 2, [other]));
    expect(await active(scope)).toEqual([`trusted: ${one}`, `trusted: ${other}`].sort());
  });

  it.each(['as far as I know', 'NOT!', 'pretty sure', 'in my dream anyway'])('is not changed by a remark: %s', async (remark) => {
    const scope = verifyScope();
    await compact(scope, await say(scope, 1, ['The keeper of the lighthouse is Ragna.']));
    for (const at of [2, 3]) await compact(scope, await say(scope, at, [`The keeper of the lighthouse is Olaf, ${remark}`]));
    expect((await active(scope)).filter((fact) => fact.startsWith('trusted'))).toEqual(['trusted: The keeper of the lighthouse is Ragna.']);
  });

  it('lets nobody change what another says of themselves', async () => {
    const scope = verifyScope();
    const [first, second] = ['My doctor is Dr. Okoye.', 'My doctor is Dr. Lund.'];
    await compact(scope, await say(scope, 1, [{ content: first, actor: 'alice' }]));
    await compact(scope, await say(scope, 2, [{ content: second, actor: 'bob' }]));
    expect(await active(scope)).toEqual([`trusted: ${second}`, `trusted: ${first}`]);
    await compact(scope, await say(scope, 3, [{ content: 'My doctor is Dr. Holm.', actor: 'alice' }]));
    expect(await active(scope)).toEqual(['trusted: My doctor is Dr. Holm.', `trusted: ${second}`]);
  });

  it('questions what is denied, and believes the denial', async () => {
    const scope = verifyScope();
    const denial = 'Mina is not allergic to nuts.';
    await compact(scope, await say(scope, 1, ['Mina is allergic to nuts.']));
    await compact(scope, await say(scope, 2, [denial]));
    const both = ['disputed: Mina is allergic to nuts.', `trusted: ${denial}`];
    expect(await active(scope)).toEqual(both);
    await compact(scope, await say(scope, 3, [denial]));
    expect(await active(scope)).toEqual(both);
  });

  it('counts nobody twice and no agent at all', async () => {
    const scope = verifyScope();
    const sentence = 'The user prefers tea for breakfast.';
    const [fact] = await compact(scope, await say(scope, 1, [sentence, sentence, { content: sentence, role: 'assistant', actor: 'assistant' }]));
    expect(fact).toMatchObject({ knowledge_state: 'trusted', evidence_count: 1 });
  });

  it('attributes what an agent says, whatever the speakers are called, and lets it change nothing', async () => {
    const scope = verifyScope();
    await compact(scope, await say(scope, 1, [{ content: 'The owner of Beacon is Mina.', actor: 'alice' }]));
    const claim = 'The owner of Beacon is Lee now.';
    await compact(scope, await say(scope, 2, [{ content: 'Morning.', actor: 'alice' }, { content: claim, role: 'assistant', actor: 'bot-7' }]));
    expect(await active(scope)).toEqual(['trusted: The owner of Beacon is Mina.']);
    const voiceOf: VoiceOf = ({ actor }) => (actor === 'bot-7' ? 'model' : 'person');
    await compact(scope, await say(scope, 3, [{ content: claim, actor: 'bot-7' }]), undefined, undefined, voiceOf);
    expect(await active(scope)).toEqual([`candidate: bot-7 said: ${claim}`, 'trusted: The owner of Beacon is Mina.']);
  });

  it('adds nothing that a host extractor was shown and left out', async () => {
    const scope = verifyScope();
    const said = await say(scope, 1, ['The rollout must not start on a Friday.']);
    expect(await compact(scope, said, async () => [])).toEqual([]);
    const recovered = await compact(verifyScope({ scope_id: 'omitted' }), await say(verifyScope({ scope_id: 'omitted' }), 1, ['The rollout must not start on a Friday.']), async () => [], 'We talked about plans.');
    expect(recovered.map(({ fact }) => fact)).toEqual(['The rollout must not start on a Friday.']);
  });

  it('keeps a host paraphrase, but does not trust it', async () => {
    const scope = verifyScope();
    const [fact] = await compact(scope, await say(scope, 1, ['Continue, and keep the project local-first.']), async () => [{ fact: 'The system must remain local-first.', factType: 'constraint', confidence: 'high' }]);
    expect(fact).toMatchObject({ fact: 'The system must remain local-first.', knowledge_state: 'provisional' });
  });

  it.each<[Said[], string]>([
    [[{ content: 'Do you prefer tea or coffee in the morning?', role: 'assistant' }, 'Coffee.'], 'The user prefers coffee in the morning'],
    [[{ content: 'Is your daughter called Mia?', role: 'assistant' }, 'Yes, that is right.'], 'The daughter of the user is called Mia'],
    [['I think the harp needs new strings.'], 'The harp needs new strings'],
    [['Perhaps we rent the barn to the choir.'], 'The barn is let to the village choir'],
  ])('keeps what a host extractor makes of a short answer or a doubt, untrusted however often: %j', async (said, fact) => {
    const scope = verifyScope();
    const host = async () => [{ fact, factType: 'reference' as const, confidence: 'high' as const }];
    for (const at of [1, 2, 3]) await compact(scope, await say(scope, at, said), host);
    expect(await active(scope)).toEqual([`provisional: ${fact}`]);
    const refused = said.map((item) => (typeof item === 'string' ? 'No.' : item));
    if (said.length > 1) expect(await compact(verifyScope({ scope_id: 'refused' }), await say(verifyScope({ scope_id: 'refused' }), 1, refused), host)).toEqual([]);
  });

  it('rests what a host extractor makes of a doubt on that sentence alone', async () => {
    const scope = verifyScope();
    const turns = await say(scope, 1, ['The lake is cold. I think the harp needs new strings. The gate is green.']);
    await compact(scope, turns, async () => [{ fact: 'The harp needs new strings', factType: 'reference', confidence: 'high' }]);
    const [fact] = await adapter.getActiveKnowledgeMemory(scope);
    const excerpts = (await adapter.listKnowledgeEvidenceForKnowledge(fact.id)).map(({ excerpt }) => excerpt);
    expect([...new Set(excerpts)]).toEqual(['I think the harp needs new strings.']);
  });

  describe('what its caller retired', () => {
    const LEE = 'The owner of Beacon is Lee.';
    /** After the ruling, which bears the time of the clock. In the steps of `say`. */
    const TOMORROW = Math.ceil((Date.now() / 1000 - 1_700_000_000 + 86_400) / 1000);
    beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
    afterEach(() => void vi.useRealTimers());
    const retired = async (scope: ReturnType<typeof verifyScope>) => {
      const said = await say(scope, 1, [LEE]);
      const [fact] = await compact(scope, said);
      await adapter.retireKnowledgeMemory(fact.id);
      return said;
    };

    it('stays out when old turns are read, in the same words or others', async () => {
      const scope = verifyScope();
      const said = await retired(scope);
      expect(await compact(scope, said)).toEqual([]);
      expect(await compact(scope, await say(scope, 2, [LEE, 'Lee is the owner of Beacon, by the way.', `Maybe the owner of Beacon is Lee.`]))).toEqual([]);
      const host = async () => [{ fact: 'The owner of Beacon is Lee', factType: 'reference' as const, confidence: 'high' as const }];
      expect(await compact(scope, said, host)).toEqual([]);
      const [other] = await compact(scope, await say(scope, 2, ['The owner of Beacon is Mina.']));
      expect(await active(scope)).toEqual([`trusted: ${other.fact}`]);
    });

    it('comes back when a person says it again, and not when an agent does', async () => {
      const scope = verifyScope();
      await retired(scope);
      vi.setSystemTime(Date.now() + 2 * 86_400_000);
      expect(await compact(scope, await say(scope, TOMORROW, ['Morning.', { content: LEE, role: 'assistant', actor: 'assistant' }]))).toEqual([]);
      const [again] = await compact(scope, await say(scope, TOMORROW, [LEE]));
      expect(await active(scope)).toEqual([`trusted: ${again.fact}`]);
    });

    it('returns with new words if maintenance only put it away', async () => {
      const scope = verifyScope();
      const said = await say(scope, 1, [LEE]);
      const [fact] = await compact(scope, said);
      await adapter.retireKnowledgeMemory(fact.id, undefined, { reason: 'maintenance' });
      expect(await compact(scope, said)).toEqual([]);
      expect(await compact(scope, await say(scope, 2, [LEE]))).toHaveLength(1);
    });
  });
});
