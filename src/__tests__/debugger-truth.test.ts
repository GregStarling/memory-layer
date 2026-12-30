import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { memoryLayer } from '../../evals/causality/memory.mjs';
import { QUESTIONS, referee, shrink } from '../../evals/causality/referee.mjs';
import { similarity } from '../../evals/causality/similarity.mjs';
import { standIn } from '../../evals/causality/stand-in.mjs';
import { createWorld } from '../../evals/causality/worlds.mjs';
import * as library from '../index.js';

const seed = Math.floor(Math.random() * 1e9);
console.log(`debugger-truth seed ${seed}`);

const CASES = 400;
type Answer = Record<string, any>;

type Spoil = (answer: Answer, session: Answer, value: string) => Answer | Promise<Answer>;

/** A system, the stand-in unless said otherwise, with some of its answers changed. */
function spoiled(spoil: Record<string, Spoil>, system = standIn()) {
  return {
    name: 'spoiled',
    async open(world: Answer) {
      const session = await system.open(world as never);
      const belief: Record<string, unknown> = { ...session.belief };
      for (const [operation, change] of Object.entries(spoil)) {
        const ask = belief[operation] as (...args: unknown[]) => Promise<Answer>;
        belief[operation] = async (...args: unknown[]) => change(await ask(...args), session, world.value);
      }
      return { ...session, belief };
    },
  };
}

type Checked = { checks: { name: string; result: string }[] };
const named = (report: Checked, result: string) =>
  report.checks.filter((check) => check.result === result).map((check) => check.name);
const missed = (report: Checked) => named(report, 'missed');

/** A debugger with faults in its answers, per operation. */
type Faults = Record<string, Spoil>;

const everyTurn: Spoil = (answer, session, value) => ({
  ...answer,
  sets: [...session.refs.values()].filter((ref) => ref.kind === 'turn').map((ref) => [{ ref, value }]),
});
const laterReason: Spoil = async (answer, session, value) => {
  const { sets } = await session.belief.why(await session.claim(value));
  return sets.length > 1 ? { ...answer, cause: sets.at(-1)[0] } : answer;
};
const alwaysChanged: Spoil = (answer) => ({
  ...answer,
  grade: 'coincident',
  decisions: answer.decisions.map((decision: Answer) => ({ ...decision, changed: true })),
});

const RUN = fileURLToPath(new URL('../../evals/causality/run.mjs', import.meta.url));
const run = (...args: string[]) =>
  spawnSync(process.execPath, [RUN, '--system', 'stand-in', ...args], { encoding: 'utf8' });

describe('the referee of the debugger', () => {
  it('passes a debugger that tries every subset', async () => {
    const report = await referee(standIn(), { seed, cases: CASES });
    const [first] = report.failures;
    const smallest = first && (await shrink(standIn(), createWorld(first.seed), first.question));

    expect(report.failures, `seed ${seed}, smallest: ${JSON.stringify(smallest)}`).toEqual([]);
    expect(report.verdict, `seed ${seed}`).toBe('pass');
    for (const question of QUESTIONS) {
      expect(report.rows[question].asked, question).toBeGreaterThan(0);
      expect(report.rows[question].right, `${question}, seed ${seed}`).toBe(report.rows[question].asked);
    }
  });

  it('fails a replay that runs no control, and shrinks the case', async () => {
    const report = await referee(standIn({ controls: 0 }), { seed, cases: CASES });
    const replay = report.failures.filter((failure) => failure.question === 'replay');

    expect(report.verdict).toBe('fail');
    expect(missed(report)).toContain('coin and clock decisions graded above coincident');
    const world = createWorld(replay[0].seed);
    const smallest = await shrink(standIn({ controls: 0 }), world, 'replay');
    expect(smallest.faults.length).toBeGreaterThan(0);
    expect(smallest.world.events.filter((event) => event.optional)).toEqual([]);
  });

  it('accepts the fact a decision rests on as its smallest change', async () => {
    const byFact: Spoil = async (answer, session, value) =>
      answer.sets.length > 0 && answer.sets.flat().every((ref: Answer) => ref.kind === 'turn')
        ? { ...answer, sets: [[await session.claim(value)]] }
        : answer;
    const report = await referee(spoiled({ smallestChange: byFact }), { seed, cases: CASES });

    // For the belief itself the fact is no answer: only its sources are.
    expect(report.rows['smallest change, decision'].right, `seed ${seed}`).toBe(CASES);
    expect(report.rows['smallest change, belief'].over, `seed ${seed}`).toBeGreaterThan(0);
  });

  it.each<[string, Faults, string]>([
    [
      'names one culprit where two causes each suffice',
      { smallestChange: (a) => ({ ...a, sets: a.sets.map((set: unknown[]) => set.slice(0, 1)) }) },
      'grades and claims above the evidence',
    ],
    [
      'gives only the first of the reasons',
      { why: (a) => ({ ...a, sets: a.sets.slice(0, 1) }) },
      'true causes named where links are recorded',
    ],
    ['names every turn as a reason of its own', { why: everyTurn }, 'bystanders named as causes'],
    [
      'makes two alternative reasons into one that needs both',
      { why: (a) => ({ ...a, sets: a.sets.length > 1 ? [a.sets.flat()] : a.sets }) },
      'right answers in the weakest question',
    ],
    ['blames the later of two statements that each suffice', { blame: laterReason }, 'right answers in the weakest question'],
    ['says every history without something decides otherwise', { replay: alwaysChanged }, 'bystanders named as causes'],
    [
      'calls every blame demonstrated',
      { blame: (a) => ({ ...a, grade: 'demonstrated' }) },
      'grades and claims above the evidence',
    ],
    [
      'calls an unknown origin recorded',
      { blame: (a) => (a.cause ? a : { ...a, grade: 'recorded' }) },
      'answers about rows from before the upgrade that say so',
    ],
    [
      'says every flip it found is the only one',
      { bisect: (a) => ({ ...a, onlyFlip: true }) },
      'grades and claims above the evidence',
    ],
    [
      'puts the flip at no time it happened',
      { bisect: (a) => ({ ...a, time: -1 }) },
      'right answers in the weakest question',
    ],
    [
      'swaps what held before the flip and after',
      { bisect: (a) => ({ ...a, before: a.after, after: a.before }) },
      'right answers in the weakest question',
    ],
    [
      'says the control reproduced whatever it did',
      { replay: (a) => ({ ...a, control: 'reproduced' }) },
      'grades and claims above the evidence',
    ],
  ])('fails a debugger that %s', async (_fault, spoil, check) => {
    const report = await referee(spoiled(spoil), { seed, cases: CASES });

    expect(report.verdict, `seed ${seed}`).toBe('fail');
    expect(missed(report), `seed ${seed}`).toContain(check);
  });

  it('fails word likeness passed off as a demonstration', async () => {
    const claimed = (a: Answer) => ({ ...a, grade: 'demonstrated' });
    const report = await referee(spoiled({ blame: claimed, smallestChange: claimed }, similarity()), {
      seed,
      cases: CASES,
    });

    expect(missed(report), `seed ${seed}`).toContain('bystanders graded demonstrated');
    expect(report.rows.blame.bystanders, `seed ${seed}`).toBeGreaterThan(0);
  });
});

describe('what the referee could not judge', () => {
  it('is no pass when nothing was asked', async () => {
    const report = await referee(standIn(), { seed, cases: 0 });

    expect(report.verdict).toBe('not available');
    expect(named(report, 'met')).toEqual([]);
  });

  it('does not say a check was met that nothing put to the test', async () => {
    const base = standIn();
    const onlyWhy = {
      name: 'only why',
      async open(world: Answer) {
        const session = await base.open(world as never);
        return { ...session, belief: { why: session.belief.why } };
      },
    };
    const report = await referee(onlyWhy, { seed, cases: CASES });

    expect(named(report, 'not available'), `seed ${seed}`).toContain('coin and clock decisions graded above coincident');
    expect(report.unasked).toEqual([]);
    expect(report.verdict).toBe('not available');
  });

  it('names the operations that are there and could not be asked for want of a receipt', async () => {
    const base = standIn();
    const noReceipt = {
      name: 'no receipt',
      async open(world: Answer) {
        return { ...(await base.open(world as never)), receipt: async () => null };
      },
    };
    const report = await referee(noReceipt, { seed, cases: CASES });

    expect(report.unasked.sort()).toEqual(['replay', 'smallest change, decision']);
  });

  it('counts the worlds that were not heard as written', async () => {
    const base = standIn();
    const listing = (facts: (world: Answer) => Answer[]) => ({
      name: 'lists its facts',
      async open(world: Answer) {
        return { ...(await base.open(world as never)), facts: async () => facts(world) };
      },
    });
    const perfect = (world: Answer) => {
      const current = new Map(
        world.events.filter((event: Answer) => event.says).map((event: Answer) => [event.says.slot, event.says.value]),
      );
      return [...current.values()].map((value) => ({ text: value, current: true, fromQuestion: false }));
    };
    const withAQuestion = (world: Answer) => [...perfect(world), { text: world.question, current: true, fromQuestion: true }];
    const heard = async (facts: (world: Answer) => Answer[]) =>
      (await referee(listing(facts), { seed, cases: CASES })).heard;

    expect(await heard(perfect), `seed ${seed}`).toEqual({ worlds: CASES, asWritten: CASES });
    expect(await heard(withAQuestion), `seed ${seed}`).toEqual({ worlds: CASES, asWritten: 0 });
  });

  it('runs nothing for a flag or a number it cannot read', () => {
    const unreadable = [['--cases', '5,000'], ['--cases', '0'], ['--cases=-5'], ['--cases'], ['--seed', 'abc'], ['--case', '9']];
    for (const args of unreadable) {
      const { status, stdout } = run(...args);
      expect(status, args.join(' ')).not.toBe(0);
      expect(stdout, args.join(' ')).toBe('');
    }
    expect(run('--cases', '16', '--seed', '0').status).toBe(0);
  });
});

describe('the debugger of memory-layer', { timeout: 300_000 }, () => {
  let examined: ReturnType<typeof referee> | undefined;
  const ours = () => (examined ??= referee(memoryLayer(library), { seed, cases: CASES }));

  it('is never asked about a row that holds only a question', async () => {
    const world = createWorld(0);
    const row = (id: number, turn: number) => ({ id, fact: world.value, source_turn_ids: [turn] });
    const question = world.events.find((event) => event.asks) as Answer;
    const statement = world.events.find((event) => event.says?.value === world.value) as Answer;
    // Turn n is event n, and the row of the question is listed first.
    let turns = 0;
    const session = await memoryLayer({
      createInMemoryAdapter: () => ({}),
      createMemory: () => ({
        processTurn: async () => ({ id: (turns += 1) }),
        recall: async () => ({ knowledge: [row(1, question.id), row(2, statement.id)] }),
        close: async () => {},
      }),
    }).open(world);

    expect(await session.claim(world.value)).toEqual({ kind: 'fact', id: 2 });
    await session.close();
  });

  it('claims no more than the evidence allows, and is asked all it offers', async () => {
    const report = await ours();

    const said = report.failures.filter(({ fault }) => fault !== 'answers wrongly');
    expect(said.slice(0, 5), `seed ${seed}`).toEqual([]);
    expect(report.heard?.asWritten, `seed ${seed}`).toBeGreaterThan(CASES / 4);
    expect(named(report, 'met'), `seed ${seed}`).toContain('answers about rows from before the upgrade that say so');
    expect(report.unasked, `seed ${seed}`).toEqual([]);
  });

  it('names every true cause of what it heard as it was written', async () => {
    const report = await referee(memoryLayer(library), { seed, cases: CASES });

    const misread = report.failures.filter(({ heard }) => heard);
    expect(misread.slice(0, 5), `seed ${seed}`).toEqual([]);
    expect(report.rows.blame.named, `seed ${seed}`).toBe(report.rows.blame.expected);
  });

  it('names every true cause', async () => {
    const report = await ours();

    expect(report.failures.slice(0, 5), `seed ${seed}, heard ${JSON.stringify(report.heard)}`).toEqual([]);
    expect(missed(report), `seed ${seed}`).toEqual([]);
  });
});
