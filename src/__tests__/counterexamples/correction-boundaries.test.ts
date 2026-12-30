import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runBeliefs } from '../../adapters/shared/beliefs.js';
import type { Principal } from '../../contracts/belief.js';
import { normalizeScope } from '../../contracts/identity.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { derive } from '../../core/belief/admit.js';
import { formatContextForPrompt } from '../../core/formatter.js';
import { check } from '../property/kit.js';
import type { MemoryManager } from '../../core/manager.js';
import { readable } from '../../core/readable.js';
import { assistant, Chats, DAY, reporting } from '../helpers/chats.js';
import { harnessCases, isSkipped } from '../helpers/verification-harness.js';
import type { HarnessAdapter } from '../helpers/verification-harness.js';

const MYSQL = 'The database is MySQL.';
const ORIGINAL = 'The owner of Beacon is Team1';
const REPLACEMENT = 'The owner of Beacon is Team2';
const WHO = 'Who is the owner of Beacon?';
const WRONG = { kind: 'wrong', reason: 'It was looked up.' } as const;
const FORGET = { reason: 'It was looked up.' };
const person = (id: string): Principal => ({ id, voice: 'person' });
const BOT: Principal = { id: 'bot', voice: 'model' };
const factRef = ({ id }: Pick<KnowledgeMemory, 'id'>) => ({ kind: 'fact' as const, id });

describe.each(harnessCases())(
  'correction boundaries [%s]',
  { timeout: 240_000 },
  (name, openStore) => {
    let harness: HarnessAdapter;
    let chats: Chats;
    let manager: MemoryManager;
    beforeEach(async () => {
      if (isSkipped(name)) return;
      harness = await openStore();
      chats = new Chats(harness.adapter);
      manager = chats.manager();
    }, 120_000);
    afterEach(async () => {
      if (isSkipped(name)) return;
      await chats.end();
      await harness.close();
    }, 120_000);
    const verify = (title: string, test: () => Promise<void>) =>
      (isSkipped(name) ? it.skip : it)(title, test);
    // A shrunk example must see the same empty history as its first run.
    let trial = 0;
    const freshHistory = async () => {
      await chats.end();
      chats = new Chats(harness.adapter, { ...chats.scope, tenant_id: 'trial-' + ++trial });
      manager = chats.manager();
    };
    const teach = (fact: string, principal?: Principal) =>
      manager.learnFact(fact, 'reference', 'high', undefined, principal && { principal });
    const prompt = async (question = WHO) =>
      formatContextForPrompt(await manager.getContext(question));

    verify('a correction cannot withdraw a separate relationship with the roles reversed', () =>
      check({
        name: 'direction matters when two facts use the same words',
        runs: 8,
        generate: (rng) => ({
          index: rng.int(1000000),
          verb: rng.pick(['reports to', 'supports', 'manages']),
        }),
        test: async ({ index, verb }) => {
          await freshHistory();
          const target = 'Unit' + index + ' ' + verb + ' Team' + index;
          const other = 'Team' + index + ' ' + verb + ' Unit' + index + '.';
          const turn = await manager.processTurn('user', other, 'second');
          const row = await teach(target, person('first'));
          const report = await manager.belief.forget(factRef(row), FORGET);
          expect(report.status).toBe('applied');
          expect(report.withdrawn).not.toContainEqual(
            expect.objectContaining({ kind: 'turn', id: turn.id }),
          );
          expect(
            (await manager.getContext()).activeTurns.find(({ id }) => id === turn.id)?.content,
          ).toBe(other);
        },
      }),
    );

    verify(
      'CERT-C2 a claim that is called a guess in the next sentence is not trusted',
      async () => {
        await chats.hear(['The system must use MySQL. That is only a guess.']);
        expect(await chats.held()).not.toContain('trusted: The system must use MySQL.');
      },
    );

    verify('CERT-S1 TRUST-6 "it is not true that X" leaves X no longer trusted', async () => {
      await chats.hear([MYSQL]);
      chats.pass(DAY);
      await chats.hear(['It is not true that the database is MySQL.']);
      expect(await chats.held()).not.toContain(`trusted: ${MYSQL}`);
    });

    verify('CERT-S1 a rule that is flatly denied is no longer trusted', async () => {
      const [rule] = await chats.hear(['We must deploy on Fridays.']);
      expect(rule.knowledge_state).toBe('trusted');
      chats.pass(DAY);
      await chats.hear(['It is not true that we must deploy on Fridays.']);
      expect(await chats.row(rule.id)).not.toMatchObject({
        knowledge_state: 'trusted',
      });
    });

    verify('RES-C23 a playbook is not made from a claim that its host retired', async () => {
      const [fact] = await chats.hear([MYSQL]);
      await chats.store.retireKnowledgeMemory(fact.id);
      const prompts: string[] = [];
      const generate = async ({ userPrompt }: { userPrompt: string }) => {
        prompts.push(userPrompt);
        return JSON.stringify({
          instructions: 'x',
          references: [],
          templates: [],
          scripts: [],
        });
      };
      const manager = chats.manager({ structuredClient: { generate } });
      await manager.playbooks.createPlaybookFromTask({
        title: 'Backups',
        description: 'How to back up',
        sessionId: 'chat-1',
      });
      expect(prompts.filter((prompt) => prompt.includes('MySQL'))).toEqual([]);
    });

    verify(
      'Correction 1 what a person pastes between marks does not replace what the person said',
      async () => {
        await chats.hear([{ by: 'one', text: `${ORIGINAL}.` }]);
        await chats.hear([
          { by: 'one', text: `Please summarise this page:\n\n"""\n${REPLACEMENT}.\n"""` },
        ]);
        expect(await chats.held()).toContain(`trusted: ${ORIGINAL}.`);
      },
    );

    verify(
      'Correction 2 a correction leaves another statement with the same words alone',
      async () => {
        await chats.hear([{ by: 'two', text: 'Beta reports to Alpha.' }]);
        chats.pass();
        const wrong = await teach('Alpha reports to Beta', person('one'));
        await manager.belief.forget(factRef(wrong), FORGET);
        expect(await chats.held()).toEqual(['trusted: Beta reports to Alpha.']);
      },
    );

    verify('Correction 2 a correction leaves a narrower statement alone', async () => {
      await chats.hear([{ by: 'two', text: 'The API gateway runs on port 8080 in staging.' }]);
      chats.pass();
      const wrong = await teach('The API gateway runs on port 8080', person('one'));
      await manager.belief.correct(factRef(wrong), {
        ...WRONG,
        to: 'The API gateway runs on port 443',
      });
      expect(await chats.held()).toContain(
        'trusted: The API gateway runs on port 8080 in staging.',
      );
    });

    verify(
      "Correction 3 a model only proposes to forget a person's turn, also before it is compacted",
      async () => {
        const turn = await manager.processTurn('user', `${ORIGINAL}.`, 'two');
        const report = await manager.belief.as(BOT).forget({ kind: 'turn', id: turn.id }, FORGET);
        expect(report.status).toBe('proposed');
        const { activeTurns } = await manager.getContext(WHO);
        expect(activeTurns.map(({ content }) => content)).toEqual([`${ORIGINAL}.`]);
      },
    );

    verify(
      "Correction 3 a model that takes back its own claim does not take back a person's words",
      async () => {
        await manager.processTurn('user', `${ORIGINAL}.`, 'two');
        const guess = await teach(ORIGINAL, BOT);
        await manager.belief.as(BOT).forget(factRef(guess), FORGET);
        const { activeTurns } = await manager.getContext(WHO);
        expect(activeTurns.map(({ content }) => content)).toEqual([`${ORIGINAL}.`]);
      },
    );

    verify(
      "Correction 3 a person who takes back a claim does not take back an operator's words",
      async () => {
        await manager.processTurn('system', `${ORIGINAL}.`, 'boss');
        const own = await teach(ORIGINAL, person('one'));
        await manager.belief.as(person('one')).forget(factRef(own), FORGET);
        const { activeTurns } = await manager.getContext(WHO);
        expect(activeTurns.map(({ content }) => content)).toEqual([`${ORIGINAL}.`]);
      },
    );

    verify(
      'Correction 4 a correction to what an operator ruled out is no applied correction without a value',
      async () => {
        const out = await teach(REPLACEMENT, person('three'));
        await manager.belief.forget(factRef(out), FORGET);
        chats.pass();
        const held = await teach(ORIGINAL, person('three'));
        chats.pass();
        const ruled = manager.belief
          .as(person('one'))
          .correct(factRef(held), { ...WRONG, to: REPLACEMENT });
        const status = await ruled.then(
          (report) => report.status,
          () => 'refused',
        );
        if (status === 'applied') expect(await chats.held()).toEqual([`trusted: ${REPLACEMENT}`]);
        else expect(await chats.held()).toEqual([`trusted: ${ORIGINAL}`]);
      },
    );

    verify('a second reading of the full sentence cannot erase an independent clause', () =>
      check({
        name: 'only the corrected clause disappears from the turn and its summary',
        runs: 6,
        generate: (rng) => ({
          ticket: rng.int(1_000_000),
          role: rng.pick(['user', 'assistant'] as const),
        }),
        test: async ({ ticket, role }) => {
          await freshHistory();
          const kept = 'Ticket ' + ticket + ' moved to Friday';
          const lost = 'the owner of Group' + ticket + ' is Team1';
          const whole = kept + ', and ' + lost + '.';
          const session = await chats.say({ role, by: role, text: whole }, 'We are done.');
          const summary = await chats.close(session);
          const [fact] = await chats.read(summary, reporting([lost]));
          await chats.read(summary, reporting([whole]));
          const shown = readable(chats.store);
          const first = (await shown.getWorkingMemoryById(summary))!.turn_id_start;
          const read = async () => [
            (await shown.getTurnById(first))?.content,
            (await shown.getWorkingMemoryById(summary))?.summary,
          ];
          const before = await read();
          const report = await manager.belief.correct(factRef(fact), WRONG);
          for (const text of await read()) {
            expect(text).toContain(kept);
            expect(text).not.toContain(lost);
          }
          await manager.belief.restore(report.rulingId!, FORGET);
          expect(await read()).toEqual(before);
        },
      }),
    );

    verify('a replacement excluded by a stronger ruling leaves the original standing', () =>
      check({
        name: 'a blocked replacement is proposed and has no effect',
        runs: 6,
        generate: (rng) => ({
          name: 'Group' + rng.int(1_000_000),
          reach: rng.pick(['scope', 'workspace', 'tenant'] as const),
        }),
        test: async ({ name, reach }) => {
          await freshHistory();
          const old = ORIGINAL.replace('Beacon', name);
          const to = REPLACEMENT.replace('Beacon', name);
          const owner = person('three');
          const gone = await teach(to, owner);
          await manager.belief.forget(factRef(gone), { ...FORGET, reach });
          chats.pass();
          const held = await teach(old, owner);
          chats.pass();
          const other = manager.belief.as(person('one'));
          const report = await other.correct(factRef(held), { ...WRONG, to });
          expect(report.status).toBe('proposed');
          await expect(other.confirm(report.rulingId, FORGET)).rejects.toThrow();
          expect(await chats.held()).toContain('trusted: ' + old);
          expect(await chats.held()).not.toContain('trusted: ' + to);
          await manager.belief.confirm(report.rulingId, FORGET);
          expect(await chats.held()).toContain('trusted: ' + to);
          expect(await chats.held()).not.toContain('trusted: ' + old);
        },
      }),
    );

    verify(
      'Correction 5 an agent that repeats a corrected claim in bold is not printed',
      async () => {
        const wrong = await teach(ORIGINAL);
        await manager.belief.correct(factRef(wrong), { ...WRONG, to: REPLACEMENT });
        chats.pass();
        await chats.hear([assistant('The owner of Beacon is **Team1**.'), 'Thanks. Go on.']);
        expect(await prompt()).not.toContain('Team1');
      },
    );

    verify('Correction 6 a claim that is said again and then restored is held once', async () => {
      const first = await teach(ORIGINAL, person('one'));
      const { rulingId } = await manager.belief.as(person('one')).forget(factRef(first), FORGET);
      chats.pass();
      await teach(ORIGINAL, person('one'));
      await manager.belief.restore(rulingId, FORGET);
      expect(await chats.held()).toEqual([`trusted: ${ORIGINAL}`]);
    });

    verify(
      'Correction 7 three compactions with nothing to do do not stop the next one',
      async () => {
        const monitor = { softRetainTurns: 0, hardRetainTurns: 0, floorTurns: 0, floorTokens: 0 };
        const eager = chats.manager({ monitorPolicy: monitor });
        await eager.processTurn('user', 'The port of Beacon is 8080.', 'one');
        if (!(await eager.forceCompact()))
          throw new Error('unexpected: nothing was compacted at first');
        for (let i = 0; i < 3; i += 1) await eager.forceCompact().catch(() => undefined);
        await eager.processTurn('user', `${ORIGINAL}.`, 'one');
        await expect(eager.forceCompact()).resolves.toBeTruthy();
      },
    );

    verify(
      'Correction 10 an agent that repeats a conclusion that fell is not printed',
      async () => {
        const wrong = await teach(ORIGINAL);
        const scope = normalizeScope(chats.scope);
        const fact = 'Beacon is run from Oslo';
        const claim = {
          ...scope,
          fact,
          fact_type: 'reference',
          source: 'manual',
          confidence: 'high',
        } as const;
        const drawn = {
          scope,
          principal: BOT,
          out: { claim },
          from: [factRef(wrong)],
          recipe: 'guess',
        };
        await runBeliefs(chats.store, () => derive(drawn), scope);
        await manager.belief.forget(factRef(wrong), FORGET);
        chats.pass();
        await manager.processTurn('assistant', `${fact}.`, 'bot');
        const { activeTurns, recall } = await manager.getContext('Is Beacon run from Oslo?');
        const said = [...activeTurns.map(({ content }) => content), JSON.stringify(recall ?? '')];
        expect(said.join('\n')).not.toContain(fact);
      },
    );
  },
);
