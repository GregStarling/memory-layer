import { readTurns, splitStatements } from '../../core/claims/statements.js';
import { check } from '../property/kit.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { assistant, Chats, DAY } from '../helpers/chats.js';
import type { Words } from '../helpers/chats.js';
import { harnessCases, isSkipped } from '../helpers/verification-harness.js';
import type { HarnessAdapter } from '../helpers/verification-harness.js';

describe.each(harnessCases())('what sentences mean, on %s', (name, factory) => {
  if (isSkipped(name)) {
    it.skip('needs POSTGRES_TEST_URL', () => {});
    return;
  }

  let harness: HarnessAdapter;
  let chats: Chats;

  beforeEach(async () => {
    harness = await factory();
    chats = new Chats(harness.adapter);
  });

  afterEach(async () => {
    await chats.end();
    await harness.close();
  });

  /** What is trusted after these chats, a day apart. */
  async function trusted(...said: Words[][]): Promise<string[]> {
    for (const words of said) {
      await chats.hear(words);
      chats.pass(DAY);
    }
    const held = await chats.held();
    return held
      .filter((fact) => fact.startsWith('trusted: '))
      .map((fact) => fact.slice('trusted: '.length));
  }

  describe('controls', () => {
    it.each<[string, Words[][], string[]]>([
      ['a plain statement', [['The port is 8080.']], ['The port is 8080.']],
      ['a doubt in the same sentence', [['The port is 8080, I think.']], []],
      ['a source in the same sentence', [['According to the old wiki, the port is 8080.']], []],
      ['pretence in the same sentence', [['Imagine the CEO is Dana Fox.']], []],
      [
        'a "yes" to another question',
        [['The rent is 900 euros.', assistant('Shall I note that?'), 'Yes.']],
        ['The rent is 900 euros.'],
      ],
      [
        'what somebody is, in lower case',
        [['My son is Leo.'], ['My son is a plumber.']],
        ['My son is Leo.', 'My son is a plumber.'],
      ],
      ['a correction that is known', [['The code is 4471.', 'Scratch that.']], []],
      [
        'an exception with a weekday',
        [['The guard is Mei.'], ['On weekends the guard is Jonas.']],
        ['The guard is Mei.'],
      ],
      [
        'a denial with its apostrophe',
        [['The API is public.'], ["The API isn't public."]],
        ["The API isn't public."],
      ],
    ])('%s', async (_, said, held) => {
      expect(await trusted(...said)).toEqual(held);
    });
  });

  // A doubt, a guess or a source in a sentence of its own does not reach the claim beside it.
  it('L1: does not trust what is doubted in the next sentence', async () => {
    expect(await trusted(['The port is 8080. Could be wrong.'])).toEqual([]);
  });

  it('L1: does not trust what is doubted in the sentence before', async () => {
    expect(await trusted(['This is only a rumor. The port is 8080.'])).toEqual([]);
  });

  it('L1: does not give up a known value for a doubted one', async () => {
    const said = [['My dentist is Dr Hart.'], ['My dentist is Dr Lowe. Could be wrong.']];
    expect(await trusted(...said)).toContain('My dentist is Dr Hart.');
  });

  // A text to work on, a story and a role are taken for what the user states of the world.
  it('L2: does not trust a text that is given to be translated', async () => {
    expect(await trusted(['Translate into French:\nThe office is closed.'])).not.toContain(
      'The office is closed.',
    );
  });

  it('L2: does not trust what belongs to a game', async () => {
    expect(await trusted(["Let's play a game. My name is Zorro."])).toEqual([]);
  });

  it('L2: does not give up a known value for one in a text to work on', async () => {
    const said = [['My name is Tilda Berg.'], ['Write a letter.\nMy name is Carla Ruiz.']];
    expect(await trusted(...said)).toContain('My name is Tilda Berg.');
  });

  // Any short "no", "wait", "sorry" or "actually" withdraws the last statement of the turn before.
  it('L3: keeps a fact when the speaker says no to another question', async () => {
    const said = ['The rent is 900 euros.', assistant('Shall I book a taxi?'), 'No.'];
    expect(await trusted(said)).toEqual(['The rent is 900 euros.']);
  });

  it('L3: keeps a fact when the speaker asks for a moment', async () => {
    const said = ['The rent is 900 euros.', assistant('Noted.'), 'Wait, one sec.'];
    expect(await trusted(said)).toEqual(['The rent is 900 euros.']);
  });

  it.each(['"""', '```', '<document>', 'Please summarise this article:'])(
    'keeps confirmed facts when a user supplies material headed by %s',
    async (open) => {
      const close = open === '<document>' ? '</document>' : open.endsWith(':') ? '' : open;
      const pasted = [open, 'The owner of Beacon is Mina.', 'The port is 9090.', close].join('\n');
      const held = await trusted(['The owner of Beacon is Lee.'], [pasted]);
      expect(held).toEqual(['The owner of Beacon is Lee.']);
    },
  );
});

it('only the qualified claim loses its certainty, and retains its original span', () =>
  check({
    name: 'a neighbouring qualifier applies to just one statement',
    runs: 120,
    generate: (rng) => ({ n: 1000 + rng.int(9000), suffix: rng.chance(0.5), line: rng.chance(0.5) }),
    test: async ({ n, suffix, line }) => {
      const claim = `The port is ${n}.`;
      const gap = line ? '\n' : ' ';
      const qualified = suffix ? claim + gap + 'Could be wrong.' : 'This is only a rumor.' + gap + claim;
      const content = 'The nozzle is blue. ' + qualified + ' The filter is green.';
      const [first, second, third] = splitStatements(content);
      expect([first.stance, second.stance, third.stance]).toEqual(['asserted', 'hedged', 'asserted']);
      expect(content.slice(second.start, second.end)).toBe(qualified);
      const turns = readTurns([{ role: 'user', actor: 'speaker', content }]);
      expect(turns[0].statements[1].stance).toBe('hedged');
    },
  }));
