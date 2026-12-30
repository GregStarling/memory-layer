/**
 * What cannot happen, however three callers come in between each other: every state of four models
 * is looked at. And what does happen without a rule that they rest on, which shows that they would
 * notice. MODEL_COMPLETE=1 lets everybody call four times; docs/proofs/README.md has what that found.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { jobModel, REPERTOIRE, STARTS, type Agent } from './coordination.js';
import { explore, IS_COMPLETE, type Counterexample, type Model } from './explore.js';
import { formationModel, SOUND as FORMATION } from './formation.js';
import { SOUND as STREAM, streamModel, type Watching } from './stream.js';
import { TODAY, withModelClock } from './store.js';
import { wordsModel } from './words.js';

const CALLS = IS_COMPLETE ? 4 : 2;
vi.setConfig({ testTimeout: 3 * 60 * 60_000 });

const counts: string[] = [];
afterAll(() => console.log(counts.join('\n')));

function holds<State>(name: string, model: Model<State>): void {
  const { states, ends, found } = explore(model);
  counts.push(`${name}: ${states} states, ${ends.length} ends`);
  expect(found).toBeNull();
}
const faultOf = <State>(model: Model<State>): Counterexample => explore(model).found!;

describe('claims and handoffs of one job', () => {
  const everybody = (calls: number, who: Agent[]) =>
    who.map((by) => ({ by, plan: Array.from({ length: calls }, () => REPERTOIRE[by]) }));
  const inOneCall = (rules: Parameters<typeof jobModel>[0]['rules']) =>
    withModelClock(() =>
      faultOf(jobModel({ start: 'held', callers: everybody(1, ['ann', 'ann', 'bob']), rules })),
    );

  it.each(STARTS)('have one owner and one end each when it is %s', (start) => {
    const callers = everybody(CALLS, ['ann', 'bob', 'cat']);
    withModelClock(() => holds(`job ${start}`, jobModel({ start, callers, mayStop: true })));
  });

  it('would not when a call checked first and then wrote whatever it found', () => {
    const { steps, wrong } = inOneCall({ locks: false, compares: 'nothing', reusesClaims: true });
    expect(wrong).toMatch(/of one that was/);
    expect(steps.length).toBeLessThanOrEqual(5);
  });

  it('would not when a call only asked who has the claim, and not which claim it is', () => {
    const { steps, wrong } = inOneCall({ locks: false, compares: 'holder', reusesClaims: true });
    expect(wrong).toBe('ann was told that the job is theirs, and it is not');
    expect(steps.length).toBeLessThanOrEqual(5);
  });

  it('would still when only the version of the row was compared, without a lock', () => {
    const rules = { ...TODAY, locks: false };
    const callers = everybody(IS_COMPLETE ? 2 : 1, ['ann', 'bob']);
    const model = () => jobModel({ start: 'held', callers, rules });
    withModelClock(() => holds('job held, no lock, two agents', model()));
  });
});

describe('the event log while 5.1.0 writes too', () => {
  const writers = [
    { isOld: false, events: 2 },
    { isOld: true, events: 1 },
  ];
  const watched = [true, false].flatMap((hasHead) =>
    (['follows', 'asks', 'goes back'] as Watching[]).map((watching) => ({ watching, hasHead })),
  );

  it.each(watched)('loses and moves nothing for who $watching (head: $hasHead)', (how) => {
    const name = `log, who ${how.watching}, ${how.hasHead ? 'later' : 'first'} writes`;
    holds(name, streamModel({ writers, calls: CALLS, ticks: 2, ...how }));
  });

  const without = (rule: keyof typeof STREAM, watching: Watching, setBack = 0) =>
    faultOf(
      streamModel({
        writers: rule === 'locks' ? writers.map((one) => ({ ...one, events: 1 })) : writers,
        ...{ calls: 1, ticks: 1, setBack, hasHead: true, watching },
        rules: { ...STREAM, [rule]: false },
      }),
    );

  it.each(['follows', 'goes back'] as const)(
    'would lose an event for who %s when its id was taken before the lock',
    (watching) => {
      const { steps, wrong } = without('locks', watching);
      expect(wrong).toBe('an event has come in where the log was read already');
      expect(steps.length).toBeLessThanOrEqual(5);
    },
  );

  it('would run backwards with a clock that is set back', () => {
    expect(without('keepsOrder', 'goes back', 1).wrong).toBe('time goes back in the log');
  });

  it('would change a second that is over when nobody waited for who is writing in it', () => {
    expect(without('waits', 'asks').wrong).toMatch(/^second \d was over, and has changed$/);
  });

  it('would show half of a change when a cut was left where it was asked for', () => {
    expect(without('marksChanges', 'goes back').wrong).toMatch(/cuts a change in two$/);
  });
});

describe('what is said, compacted, extracted and corrected', () => {
  it('is under one summary, and one answer is true, the last that nobody took back', () => {
    const model = formationModel({ processes: 2, calls: CALLS, stops: IS_COMPLETE ? 2 : 1 });
    holds('formation', model);
  });

  it.each([
    ['looksAgain', 'a turn is under two summaries'],
    ['readsLast', 'tea and coffee are both true'],
    ['marksTogether', 'a summary counts as read, and nobody knows it'],
  ])('would not be without %s', (rule, fault) => {
    const rules = { ...FORMATION, [rule]: false };
    const { steps, wrong } = faultOf(formationModel({ processes: 2, calls: 1, stops: 1, rules }));
    expect(wrong).toBe(fault);
    expect(steps.length).toBeLessThanOrEqual(5);
  });
});

describe('the words of all texts', () => {
  const [now, old] = [{ isOld: false }, { isOld: true }];

  it.each([
    ['one writer of this version', [now, old, old]],
    ['two', [now, now, old]],
  ])('are in the index or wait, with %s', (name, writers) => {
    holds(`words, ${name}`, wordsModel({ writers, calls: CALLS }));
  });

  it('would be in it as they were when a trigger did not wait for who is indexing', () => {
    const { wrong } = faultOf(wordsModel({ writers: [now, old], calls: 1, locks: false }));
    expect(wrong).toBe('the index has text 2 as it is not');
  });
});
