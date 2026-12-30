/** When a later statement takes the place of an earlier one, and when both stay. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { formatContextForPrompt } from '../core/formatter.js';
import { bearingOf, readFrames } from '../core/frames.js';
import { Chats, DAY } from './helpers/chats.js';
import { BOTH_TRUE, REPLACED } from './helpers/statement-pairs.js';
import { harnessCases, isSkipped, makeRng } from './helpers/verification-harness.js';
import type { HarnessAdapter } from './helpers/verification-harness.js';

const bearing = (earlier: string, later: string) =>
  bearingOf(readFrames(earlier), readFrames(later));
const trusted = (facts: string[]): string[] => facts.map((fact) => `trusted: ${fact}`).sort();

describe('pairs of statements from ordinary speech', () => {
  /** Of each pair, whether the first and the second are trusted in the end. */
  async function played(pairs: [string, string][]): Promise<Array<[string, boolean, boolean]>> {
    const results: Array<[string, boolean, boolean]> = [];
    for (const [earlier, later] of pairs) {
      const chats = new Chats(wrapSyncAdapter(createInMemoryAdapter()));
      await chats.hear([earlier]);
      chats.pass(DAY);
      await chats.hear([later]);
      const held = await chats.held();
      results.push([
        `${earlier} | ${later}`,
        held.includes(`trusted: ${earlier}`),
        held.includes(`trusted: ${later}`),
      ]);
      await chats.end();
    }
    return results;
  }

  it('hides none of the statements that still hold', async () => {
    const results = await played(BOTH_TRUE);
    // The ones that were never trusted say less than a sentence, or are not about the world.
    const alone = await played(BOTH_TRUE.map(([earlier]) => [earlier, 'The weather was fine.']));
    const hidden = results.filter(([, stays], i) => !stays && alone[i][1]).map(([pair]) => pair);
    expect(hidden).toEqual([]);
    expect(alone.filter(([, isTrusted]) => isTrusted).length).toBeGreaterThan(220);
  }, 60_000);

  // The others are both shown, the earlier one marked where the later says "now".
  it('replaces at least three in five of the statements that no longer hold', async () => {
    const results = await played(REPLACED);
    const missed = results.filter(([, stays]) => stays).map(([pair]) => pair);
    expect(missed.length, missed.join('\n')).toBeLessThanOrEqual((REPLACED.length * 2) / 5);
    const unlearned = results.filter(([, , isTrusted]) => !isTrusted).map(([pair]) => pair);
    expect(unlearned.length, unlearned.join('\n')).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe('the bearing of one statement on another', () => {
  it.each([
    ['Priya leads the mobile team.', 'Marcus leads the mobile team now.'],
    ['Priya leads the mobile team.', 'The mobile team lead is Marcus now.'],
    ['Priya leads the mobile team.', 'The mobile team is led by Marcus now.'],
    ['Priya leads the mobile team.', 'Marcus takes over the mobile team from Priya.'],
    ['The passcode is 7731.', 'The passcode is not 7731, it is 9902.'],
    ['Ines lives in Porto.', 'Ines lives in Braga now.'],
    ['Osprey is hosted in Oregon.', 'Osprey is now hosted in Mumbai.'],
  ])('"%s" gives way to "%s"', (earlier, later) => {
    expect(bearing(earlier, later)).toBe('replaces');
  });

  it.each([
    ['Ann leads mobile and Bob leads web.', 'Cem leads mobile now.'],
    ['We bank with Barclays.', 'We bank with Monzo now.'],
    ['Dana speaks German.', 'Dana speaks French now.'],
    ['Dana is fluent in German.', 'Dana is now fluent in French.'],
    ['Our CRM is integrated with Slack.', 'Our CRM is now integrated with Jira.'],
    ['Kim is in the choir.', 'Kim is in the chess club now.'],
    ['Rex is my dog.', 'Biscuit is my dog now.'],
    ['The standup is at 9:15.', 'The standup is at 9:30.'],
  ])('"%s" is put in question by "%s"', (earlier, later) => {
    expect(bearing(earlier, later)).toBe('questions');
  });

  it.each([
    ['Ann leads mobile.', 'Bob leads web.'],
    ['Tom is my colleague.', 'Priya is my colleague.'],
    ['A server is hosted in Oregon.', 'A server is hosted in Mumbai now.'],
    ['I like tea.', 'I like coffee.'],
    ['The main reason is cost.', 'The main reason is speed.'],
    ['The office is in Leeds.', 'The office is in York until June.'],
    ['The office is in Leeds.', 'Another office is in York now.'],
  ])('"%s" has nothing to fear from "%s"', (earlier, later) => {
    expect(bearing(earlier, later)).not.toBe('replaces');
  });
});

describe.each(harnessCases())('replacements [%s]', { timeout: 120_000 }, (name, openStore) => {
  const PRIYA = 'Priya leads the mobile team.';
  const MARCUS = 'Marcus leads the mobile team now.';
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
  const holds = (title: string, test: () => Promise<void>) =>
    it.skipIf(isSkipped(name))(title, test);

  holds('a replacement hides no fact about something else', async () => {
    const others = [
      'Priya leads the design team.',
      'Priya lives in Porto.',
      'The mobile team is in Leeds.',
      'Omar leads the web team.',
    ];
    await chats.hear([PRIYA, ...others]);
    chats.pass(DAY);
    await chats.hear([MARCUS]);
    expect((await chats.held()).filter((fact) => fact.startsWith('trusted'))).toEqual(
      trusted([MARCUS, ...others]),
    );
  });

  holds(
    'XC3: the later of two statements in one second holds, in whichever order they are read',
    async () => {
      const rng = makeRng(11);
      const leads = [PRIYA, MARCUS, 'Tobias leads the mobile team now.'];
      for (let run = 0; run < 12; run += 1) {
        const own = new Chats(chats.store, { ...chats.scope, scope_id: `second-${run}` });
        const order = [...leads].sort(() => rng.next() - 0.5);
        const summaries: number[] = [];
        for (const text of order) {
          // Every chat begins a minute after the one before it.
          own.pass(-60);
          summaries.push(await own.close(await own.say(text)));
        }
        while (summaries.length > 0)
          await own.read(summaries.splice(rng.int(summaries.length), 1)[0]);
        const held = (await own.held()).filter((fact) => fact.startsWith('trusted'));
        expect(held, order.join(' ')).toEqual(trusted([order[2]]));
      }
    },
  );

  holds('what was replaced does not come back as related to something else', async () => {
    await chats.hear([PRIYA, 'Omar leads the web team.']);
    chats.pass(DAY);
    await chats.hear([MARCUS]);
    const context = await chats.manager().getContext('Who leads the web team?');
    expect(context.associatedKnowledge?.map(({ fact }) => fact) ?? []).not.toContain(PRIYA);
  });

  holds('what is said again later stands again', async () => {
    for (const text of [PRIYA, MARCUS, 'Priya leads the mobile team again.', MARCUS]) {
      await chats.hear([text]);
      chats.pass(DAY);
      expect((await chats.held()).filter((fact) => fact.startsWith('trusted'))).toEqual(
        trusted([text]),
      );
    }
    await chats.hear([PRIYA]);
    expect((await chats.held()).filter((fact) => fact.startsWith('trusted'))).toEqual(
      trusted([PRIYA]),
    );
  });

  holds('a permission lifts a ban, and a ban a permission', async () => {
    const [ban, permission] = [
      'We must not deploy on Fridays.',
      'We may deploy on Fridays from now on.',
    ];
    await chats.hear([ban]);
    chats.pass(DAY);
    await chats.hear([permission]);
    expect(await chats.held()).toEqual([`disputed: ${ban}`, `trusted: ${permission}`]);
  });

  holds('what may be true beside a later statement is still trusted, found and shown', async () => {
    const pairs: [string, string, string][] = [
      [
        'Dana is fluent in German.',
        'Dana is now fluent in French.',
        'Which languages is Dana fluent in?',
      ],
      [
        'The drug is approved in Canada.',
        'The drug is now approved in Norway.',
        'Where is the drug approved?',
      ],
      ['Tom is my colleague.', 'Priya is my colleague.', 'Who is my colleague?'],
    ];
    for (const isTaught of [true, false]) {
      const own = new Chats(chats.store, { ...chats.scope, scope_id: `taught-${isTaught}` });
      const memory = own.manager();
      for (const text of pairs.flatMap(([earlier, later]) => [earlier, later])) {
        if (isTaught) await memory.learnFact(text, 'reference');
        else await own.hear([text]);
        own.pass(DAY);
      }
      const all = pairs.flatMap(([earlier, later]) => [earlier, later]);
      expect(await own.held()).toEqual(trusted(all));
      const plain = formatContextForPrompt(await memory.getContext());
      for (const [earlier, later, question] of pairs) {
        const { knowledge } = await memory.search(question);
        const found = knowledge.map(({ item }) => item.fact);
        expect(found).toEqual(expect.arrayContaining([earlier, later]));
        const asked = formatContextForPrompt(await memory.getContext(question));
        for (const prompt of [plain, asked])
          for (const text of [earlier, later]) expect(prompt).toContain(text);
      }
    }
  });

  holds('of two that may both be true the prompt marks the earlier one', async () => {
    const [barclays, monzo] = ['We bank with Barclays.', 'We bank with Monzo now.'];
    await chats.hear([barclays]);
    chats.pass(DAY);
    await chats.hear([monzo]);
    const lines = formatContextForPrompt(await chats.manager().getContext()).split('\n');
    expect(lines).toContain(`- ${barclays} [in conflict with a later one]`);
    expect(lines).toContain(`- ${monzo}`);
  });

  holds(
    'after a correction the right value is shown, said before it or in the same second',
    async () => {
      const wrong = 'The hosting region for Kestrel is Sydney.';
      const right = 'Scratch Sydney for Kestrel: the right hosting region is Mumbai.';
      for (const isSaidFirst of [true, false]) {
        const own = new Chats(chats.store, {
          ...chats.scope,
          scope_id: `said-first-${isSaidFirst}`,
        });
        const session = await own.say(wrong);
        const [turn] = await own.store.getActiveTurns(own.scope, session);
        await own.close(session);
        const { belief, getContext } = own.manager();
        const correct = () =>
          belief.correct({ kind: 'turn', id: turn.id }, { kind: 'wrong', reason: 'x' });
        if (!isSaidFirst) await correct();
        own.pass(isSaidFirst ? 0 : -60);
        await own.close(await own.say(right));
        if (isSaidFirst) await correct();
        const prompt = formatContextForPrompt(
          await getContext('Which hosting region does Kestrel have?'),
        );
        expect(prompt).toContain(`user: ${right}`);
        expect(prompt).not.toContain(`user: ${wrong}`);
      }
    },
  );
});
