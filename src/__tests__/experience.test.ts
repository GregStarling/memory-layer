import { describe, expect, it } from 'vitest';

import { ConflictError } from '../contracts/errors.js';
import type { Lesson, NewLivedDecision } from '../contracts/experience.js';
import {
  countTokensConservatively,
  readExperience,
  renderExperience,
} from '../core/experience/artifact.js';
import { compileExperience } from '../core/experience/compiler.js';
import { dreamOfConflicts, findSuspectedLimits, selectEssential } from '../core/experience/dream.js';
import { revokeInherited } from '../core/experience/inherit.js';
import { createExperienceLedger, parseExperienceLedger } from '../core/experience/ledger.js';
import { check, violated, type Rng } from './property/kit.js';

/** Deterministic pseudo-random numbers, so a failure reproduces. */
function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Deploy to `east` means canary, except on Fridays, when it means wait. Elsewhere, ship. */
const rightAction = (s: Record<string, string>): string =>
  s.region === 'east' ? (s.day === 'friday' ? 'wait' : 'canary') : 'ship';

function history(count: number, seed = 1, source = (i: number) => `day-${i % 20}`): NewLivedDecision[] {
  const random = sequence(seed);
  const pick = (values: string[]): string => values[Math.floor(random() * values.length)];
  return Array.from({ length: count }, (_, i) => {
    const situation = {
      region: pick(['east', 'west', 'north']),
      day: pick(['monday', 'wednesday', 'friday']),
      mood: pick(['calm', 'busy']),
    };
    const action = pick(['ship', 'canary', 'wait']);
    return { id: `d${i}`, source: source(i), at: i, situation, action, outcome: Number(action === rightAction(situation)) };
  });
}

const compile = (decisions: NewLivedDecision[], budget = 2048) => {
  const ledger = createExperienceLedger();
  ledger.observe(decisions);
  return compileExperience(ledger.lived(), { budget });
};

describe('experience ledger', () => {
  it('counts the same decision once however many times it is told', () => {
    const ledger = createExperienceLedger();
    const decisions = history(50);
    expect(ledger.observe(decisions)).toBe(50);
    const digest = ledger.digest();
    for (let i = 0; i < 100; i += 1) expect(ledger.observe(decisions)).toBe(0);
    expect(ledger.digest()).toBe(digest);
  });

  it('merges to the same evidence in either order', () => {
    const [a, b] = [createExperienceLedger(), createExperienceLedger()];
    a.observe(history(60).slice(0, 40));
    b.observe(history(60).slice(20));
    const [ab, ba] = [createExperienceLedger(), createExperienceLedger()];
    ab.merge(a);
    ab.merge(b);
    ba.merge(b);
    ba.merge(a);
    expect(ab.digest()).toBe(ba.digest());
    expect(ab.lived()).toHaveLength(60);
  });

  it('keeps a source revoked when another agent merges it back in', () => {
    const ledger = createExperienceLedger();
    ledger.observe(history(100));
    expect(ledger.revoke('day-3', 'broken monitor')).toBe(5);
    const other = createExperienceLedger();
    other.observe(history(100));
    ledger.merge(other);
    expect(ledger.lived().some(({ source }) => source === 'day-3')).toBe(false);
  });

  it('carries the revoked decisions of both ledgers, whichever way they merge', () => {
    const entry = (source: string, id: string) => ({ id, source, at: 1, situation: { day: 'friday' }, action: source, outcome: 1 });
    const build = (source: string) => {
      const ledger = createExperienceLedger();
      ledger.observe(entry(source, 'same-id'));
      ledger.revoke(source, 'wrong', 5);
      return ledger;
    };
    const [ab, ba] = [build('a'), build('b')];
    ab.merge(build('b'));
    ba.merge(build('a'));
    for (const merged of [ab, ba]) {
      expect(merged.sources()).toEqual([{ source: 'a', decisions: 1, revoked: true }, { source: 'b', decisions: 1, revoked: true }]);
    }
  });

  it('merges to the same ledger in either direction, whatever was observed and revoked', async () => {
    type Step = { source: number; id: number; action: number; revokedAt: number | null; refiledAt: number | null };
    const steps = (rng: Rng, refile: boolean): Step[] => Array.from({ length: rng.int(7) }, () => ({
      source: rng.int(3), id: rng.int(5), action: rng.int(2), revokedAt: rng.chance(0.25) ? rng.int(3) : null,
      refiledAt: refile && rng.chance(0.25) ? rng.int(3) : null,
    }));
    const build = (history: Step[]) => {
      const ledger = createExperienceLedger();
      for (const { source, id, action, revokedAt, refiledAt } of history) {
        try {
          if (revokedAt !== null) ledger.revoke(`s${source}`, `r${action}`, revokedAt);
          else if (refiledAt !== null) ledger.refile(`d${id}`, { k: `w${action}` }, 'told wrong', refiledAt);
          else ledger.observe({ id: `d${id}`, source: `s${source}`, at: id, situation: { k: 'v' }, action: `a${action}`, outcome: 1 });
        } catch (error) {
          if (!(error instanceof ConflictError)) throw error;
        }
      }
      return ledger;
    };
    const merged = (first: Step[], second: Step[]): string => {
      const ledger = build(first);
      try {
        ledger.merge(build(second));
      } catch (error) {
        if (error instanceof ConflictError) return 'conflict';
        throw error;
      }
      return JSON.stringify([ledger.lived(), ledger.sources(), ledger.revocations(), ledger.toJSONL().split('\n').sort()]);
    };
    for (const refile of [false, true]) {
      await check<{ a: Step[]; b: Step[] }>({
        name: 'merge(a, b) equals merge(b, a)',
        runs: 500,
        generate: (rng) => ({ a: steps(rng, refile), b: steps(rng, refile) }),
        test: ({ a, b }) => {
          if (merged(a, b) !== merged(b, a)) violated('merge direction shows');
        },
      });
    }
  });

  it('refuses a revocation time that is not finite, and reads the null 5.1.0 wrote for one', () => {
    const ledger = createExperienceLedger();
    ledger.observe(history(5));
    for (const at of [NaN, Infinity, -Infinity]) {
      expect(() => ledger.revoke('day-0', 'x', at)).toThrow(/finite "at"/);
    }
    expect(ledger.revocations()).toEqual([]);
    const old = parseExperienceLedger('{"kind":"revoked","source":"day-0","reason":"x","at":null}\n');
    expect(old.revocations()).toEqual([{ source: 'day-0', reason: 'x', at: 0 }]);
  });

  it('rejects dreams, and a rejected batch changes nothing', () => {
    const ledger = createExperienceLedger();
    const [good, dream] = history(2);
    const batch = [good, { ...dream, kind: 'dreamed' } as NewLivedDecision];
    expect(() => ledger.observe(batch)).toThrow(/only lived decisions/);
    expect(ledger.lived()).toHaveLength(0);
  });

  it('refuses to rewrite history under an existing id', () => {
    const ledger = createExperienceLedger();
    const [decision] = history(1);
    ledger.observe(decision);
    expect(() => ledger.observe({ ...decision, outcome: 1 - decision.outcome })).toThrow(/different content/);
  });

  it('files a decision under what was really so, and keeps what was believed then', () => {
    const lived = history(400);
    // Memory had it that the east was the west for a while.
    const misled = lived.map((decision, i) =>
      i % 4 === 0 && decision.situation.region === 'east' ? { ...decision, situation: { ...decision.situation, region: 'west' } } : decision,
    );
    const lessonsOf = (ledger: ReturnType<typeof createExperienceLedger>) => compileExperience(ledger.lived(), { budget: 2048 }).artifact.text;
    const [truth, ledger] = [createExperienceLedger(), createExperienceLedger()];
    truth.observe(lived);
    ledger.observe(misled);
    expect(lessonsOf(ledger)).not.toBe(lessonsOf(truth));
    const before = ledger.toJSONL();
    misled.forEach((decision, i) => {
      if (decision !== lived[i]) ledger.refile(decision.id, lived[i].situation, 'the region was wrong', 1000);
    });
    expect(lessonsOf(ledger)).toBe(lessonsOf(truth));
    // Records are only added, and the first ones say what they said.
    expect(ledger.toJSONL().startsWith(before)).toBe(true);
    expect(ledger.observe(misled)).toBe(0);
    expect(parseExperienceLedger(ledger.toJSONL()).digest()).toBe(truth.digest());
    expect(() => ledger.refile('d0', { region: '' }, 'x')).toThrow(/non-empty text/);
    expect(() => ledger.refile('d0', { region: 'east' }, 'x', NaN)).toThrow(/finite "at"/);
  });

  it('survives a round trip through its log and names a bad line', () => {
    const ledger = createExperienceLedger();
    ledger.observe(history(30));
    ledger.revoke('day-1', 'test', 5);
    const copy = parseExperienceLedger(ledger.toJSONL());
    expect(copy.digest()).toBe(ledger.digest());
    expect(copy.revocations()).toEqual(ledger.revocations());
    expect(() => parseExperienceLedger(`${ledger.toJSONL()}{oops\n`)).toThrow(/^Line 32:/);
  });
});

describe('experience artifact', () => {
  it('reads back exactly what it wrote, whatever the words contain', () => {
    const lessons: Lesson[] = [
      { when: [{ attribute: 'due date', value: 'a=b' }], action: 'say "no"', tentative: true },
      { when: [{ attribute: '->', value: '?' }, { attribute: '#tag', value: 'line\nbreak' }], action: '->', tentative: false },
      { when: [], action: 'ship', tentative: false },
    ];
    expect(readExperience(renderExperience(lessons)).lessons).toEqual(lessons);
  });

  it('stays silent when nothing matches, including inherited object keys', () => {
    const reader = readExperience('constructor=x -> ship\n');
    expect(reader.decide({ region: 'mars' })).toEqual({ action: null, lessonIndex: null, tentative: false });
    expect(readExperience('').decide({ region: 'east' }).action).toBeNull();
  });

  it('rejects text that is not an artifact', () => {
    expect(() => readExperience('always ship on fridays')).toThrow(/line 1 is not a lesson/);
  });
});

describe('experience compiler', () => {
  it('learns a rule and its exception, and nothing about what does not matter', () => {
    const { artifact, provenance } = compile(history(3000));
    const reader = readExperience(artifact.text);
    for (const region of ['east', 'west', 'north']) {
      for (const day of ['monday', 'wednesday', 'friday']) {
        for (const mood of ['calm', 'busy']) {
          const situation = { region, day, mood };
          expect(reader.decide(situation).action, JSON.stringify(situation)).toBe(rightAction(situation));
        }
      }
    }
    expect(artifact.text).not.toContain('mood');
    for (const lesson of provenance.lessons) expect(lesson.effect.mean).toBeGreaterThan(0);
  });

  it('has nothing to say about an empty or featureless history', () => {
    expect(compile([]).artifact).toMatchObject({ text: '', tokens: 0, lessonCount: 0 });
    const featureless = history(100).map((decision) => ({ ...decision, situation: {} }));
    expect(compile(featureless).artifact.text).toBe('');
  });

  it('never exceeds the budget', () => {
    for (const budget of [1, 60, 75, 100, 2048]) {
      const { artifact } = compile(history(3000), budget);
      expect(countTokensConservatively(artifact.text)).toBeLessThanOrEqual(budget);
      expect(artifact.tokens).toBe(artifact.text ? countTokensConservatively(artifact.text) : 0);
    }
  });

  it('gives the same result whatever order the decisions arrive in', () => {
    const decisions = history(1500);
    expect(compile([...decisions].reverse())).toEqual(compile(decisions));
  });

  it('makes revoking a source identical to never having had it', () => {
    const decisions = history(2000);
    const poisoned = history(300, 9, () => 'bad-tuesday').map((decision) => ({
      ...decision,
      id: `bad-${decision.id}`,
      at: 1900,
      situation: { ...decision.situation, region: 'south' },
      action: 'wait',
      outcome: 1,
    }));
    const ledger = createExperienceLedger();
    ledger.observe([...decisions, ...poisoned]);
    const before = compileExperience(ledger.lived());
    expect(readExperience(before.artifact.text).decide({ region: 'south', day: 'monday', mood: 'calm' }).action).toBe('wait');

    ledger.revoke('bad-tuesday', 'monitor was broken');
    const after = compileExperience(ledger.lived());
    expect(after).toEqual(compile(decisions));
    expect(after.artifact.text).not.toContain('south');
  });

  it('follows the present when a rule reverses', () => {
    const decisions = history(4000).map((decision) => {
      const right = decision.at < 2400 ? rightAction(decision.situation) : { ship: 'wait', canary: 'canary', wait: 'ship' }[rightAction(decision.situation)];
      return { ...decision, outcome: Number(decision.action === right) };
    });
    const reader = readExperience(compile(decisions).artifact.text);
    expect(reader.decide({ region: 'west', day: 'monday', mood: 'calm' }).action).toBe('wait');
    expect(reader.decide({ region: 'east', day: 'monday', mood: 'calm' }).action).toBe('canary');
  });

  it('refuses dreamed decisions', () => {
    const dream = { ...history(1)[0], kind: 'dreamed' };
    expect(() => compileExperience([dream as never])).toThrow(/dreams are not evidence/);
  });

  it('writes a broad rule once, beneath the exceptions that outrank it', () => {
    // Each team has a "frozen" state in which it always waits. Learned first, those
    // exceptions must not force the shared rule to be rewritten for every team.
    const random = sequence(4);
    const pick = (values: string[]): string => values[Math.floor(random() * values.length)];
    const right = (s: Record<string, string>): string =>
      s.state?.endsWith('frozen') ? 'wait' : s.region === 'east' && s.size === 'big' ? 'canary' : 'ship';
    const decisions = Array.from({ length: 6000 }, (_, i) => {
      const team = pick(['red', 'blue', 'green']);
      const situation = {
        state: `${team}-${pick(['frozen', 'open', 'busy'])}`,
        region: pick(['east', 'west']),
        size: pick(['big', 'small']),
      };
      const action = pick(['ship', 'canary', 'wait']);
      return { id: `t${i}`, source: 's', at: i, situation, action, outcome: Number(action === right(situation)) };
    });
    const { artifact } = compile(decisions);
    const reader = readExperience(artifact.text);
    expect(reader.decide({ state: 'violet-open', region: 'east', size: 'big' }).action).toBe('canary');
    expect(reader.decide({ state: 'red-frozen', region: 'east', size: 'big' }).action).toBe('wait');
    expect(artifact.lessonCount).toBeLessThanOrEqual(7);
  });
});

describe('inherited experience', () => {
  const pass = (text: string, decisions: NewLivedDecision[] = [], budget = 2048) => {
    const ledger = createExperienceLedger();
    ledger.observe(decisions);
    return compileExperience(ledger.lived(), { budget, inherit: { text } });
  };

  it('passes through an agent that lived nothing without gaining credibility', () => {
    const original = 'region=mars -> land ?\nregion=venus -> orbit\n';
    let text = original;
    for (let generation = 0; generation < 100; generation += 1) text = pass(text).artifact.text;
    expect(readExperience(text).lessons).toEqual(readExperience(original).lessons);
  });

  it('keeps lessons about places the heir has not been', () => {
    const { artifact } = pass('region=mars -> land\n', history(2000));
    const reader = readExperience(artifact.text);
    expect(reader.decide({ region: 'mars', day: 'monday', mood: 'calm' }).action).toBe('land');
    expect(reader.decide({ region: 'east', day: 'monday', mood: 'calm' }).action).toBe('canary');
  });

  it('drops an inherited misconception once lived outcomes contradict it', () => {
    const reader = readExperience(pass('region=west -> wait\n', history(2000)).artifact.text);
    expect(reader.decide({ region: 'west', day: 'monday', mood: 'calm' }).action).toBe('ship');
  });

  it('counts evidence handed down twice only once', () => {
    const decisions = history(2000);
    const first = compile(decisions);
    const ledger = createExperienceLedger();
    ledger.observe(decisions);
    const again = compileExperience(ledger.lived(), {
      inherit: { text: first.artifact.text, provenance: first.provenance },
    });
    for (const entry of again.provenance.lessons) {
      const original = first.provenance.lessons.find(({ id }) => id === entry.id);
      expect(entry.evidence).toEqual(original?.evidence);
    }
  });

  it('leaves out words that too few sources used', () => {
    const decisions = history(2000).map((decision, i) =>
      i % 10 === 0
        ? { ...decision, source: 'one-client', situation: { ...decision.situation, client: 'acme-secret' }, action: 'wait', outcome: 1 }
        : decision,
    );
    const ledger = createExperienceLedger();
    ledger.observe(decisions);
    expect(compileExperience(ledger.lived()).artifact.text).toContain('acme-secret');
    const shared = compileExperience(ledger.lived(), { minSources: 2 });
    expect(shared.artifact.text).not.toContain('acme-secret');
  });
});

describe('revoking from an heir', () => {
  const withRumour = () => {
    const ledger = createExperienceLedger();
    ledger.observe(history(2000));
    ledger.observe(
      history(200, 9, () => 'rumour').map((decision) => ({
        ...decision,
        id: `r-${decision.id}`,
        at: 1900,
        situation: { ...decision.situation, region: 'south' },
        action: 'wait',
        outcome: 1,
      })),
    );
    const veteran = compileExperience(ledger.lived());
    return compileExperience([], { inherit: { text: veteran.artifact.text, provenance: veteran.provenance } });
  };

  it('removes what rested on the source and nothing else', () => {
    const heir = withRumour();
    const { compiled, removed, untouched } = revokeInherited(heir, 'rumour', 'made up', { at: 1 });
    expect(removed.map(({ lesson }) => lesson.when)).toEqual([[{ attribute: 'region', value: 'south' }]]);
    expect(untouched).toBe(heir.artifact.lessonCount - 1);
    const reader = readExperience(compiled.artifact.text);
    expect(reader.decide({ region: 'south', day: 'monday', mood: 'calm' }).action).not.toBe('wait');
    expect(reader.decide({ region: 'east', day: 'monday', mood: 'calm' }).action).toBe('canary');
    expect(compiled.provenance.revocations).toEqual([{ source: 'rumour', reason: 'made up', at: 1 }]);
  });

  it('keeps a lesson that other sources also support', () => {
    const { removed, kept } = revokeInherited(withRumour(), 'day-3', 'test');
    expect(removed).toHaveLength(0);
    expect(kept.length).toBeGreaterThan(0);
    for (const { evidence } of kept) expect(evidence).not.toHaveProperty('day-3');
  });

  it('refuses provenance that belongs to another artifact', () => {
    const heir = withRumour();
    const forged = { ...heir, artifact: { ...heir.artifact, text: `${heir.artifact.text}region=moon -> land\n` } };
    expect(() => revokeInherited(forged, 'rumour', 'x')).toThrow(/different artifact/);
  });
});

describe('dreaming', () => {
  /** `east` means canary and `friday` means wait, but no one has seen both at once. */
  const untested = (): NewLivedDecision[] =>
    history(3000).filter(({ situation }) => !(situation.region === 'east' && situation.day === 'friday')).map((decision) => ({
      ...decision,
      outcome: Number(
        decision.action === (decision.situation.region === 'east' ? 'canary' : decision.situation.day === 'friday' ? 'wait' : 'ship'),
      ),
    }));

  it('asks about the situation two lessons disagree on and no one has lived', () => {
    const decisions = untested();
    const compiled = compile(decisions);
    const ledger = createExperienceLedger();
    ledger.observe(decisions);
    const dreams = dreamOfConflicts(compiled, ledger.lived());
    expect(dreams[0]).toMatchObject({ kind: 'dreamed', situation: { region: 'east', day: 'friday' }, livedSupport: 0 });
    // The whole point of the separate type: a dream cannot become evidence.
    expect(() => ledger.observe(dreams[0] as never)).toThrow();
  });

  it('finds the smallest circumstance in which a lesson fails', () => {
    const decisions = history(2000).map((decision, i) => ({
      ...decision,
      situation: { ...decision.situation, moon: i % 2 ? 'new' : 'half' },
    }));
    // Spread out in time: failures only at the start would mean the rule changed.
    [200, 600, 1000, 1400, 1800].forEach((at) => {
      Object.assign(decisions[at], { situation: { region: 'west', day: 'monday', mood: 'calm', moon: 'full' }, action: 'ship', outcome: 0 });
    });
    const compiled = compile(decisions);
    const ledger = createExperienceLedger();
    ledger.observe(decisions);
    const limits = findSuspectedLimits(compiled, ledger.lived());
    expect(limits).toContainEqual(
      expect.objectContaining({ unless: { attribute: 'moon', value: 'full' }, trials: 5, successes: 0 }),
    );
  });

  it('can relearn the same behaviour from a small share of the history', () => {
    const ledger = createExperienceLedger();
    ledger.observe(
      history(3000).map((decision, i) =>
        decision.outcome === 0 && i % 4 === 0 ? { ...decision, correction: rightAction(decision.situation) } : decision,
      ),
    );
    const essential = selectEssential(ledger.lived(), 150);
    expect(essential).toHaveLength(150);
    expect(essential.every(({ correction }) => correction !== undefined)).toBe(true);
    const reader = readExperience(compileExperience(essential).artifact.text);
    for (const region of ['east', 'west', 'north']) {
      for (const day of ['monday', 'friday']) {
        const situation = { region, day, mood: 'calm' };
        expect(reader.decide(situation).action, JSON.stringify(situation)).toBe(rightAction(situation));
      }
    }
  });
});

/** Regressions found by an independent review and by a first-time user. */
describe('what the benchmarks could not see', () => {
  type Row = [situation: Record<string, string>, action: string, outcome: number, correction?: string];
  const live = (rows: Row[], { agent = 'a', at = 0, perSource = 5 } = {}) => {
    const ledger = createExperienceLedger();
    ledger.observe(rows.map(([situation, action, outcome, correction], i) => ({
      id: `${agent}-${at + i}`, source: `${agent}/${Math.floor(i / perSource)}`, at: at + i, situation, action, outcome,
      ...(correction ? { correction } : {}),
    })));
    return ledger.lived();
  };
  const repeat = (n: number, ...rows: Row[]): Row[] => Array.from({ length: n }, () => rows).flat();

  it('does not firm up a weak lesson by passing it on or hearing its evidence again', () => {
    const decisions = history(260, 7).map((decision) => ({ ...decision, kind: 'lived' as const }));
    const first = compileExperience(decisions);
    const weak = first.provenance.lessons.filter(({ lesson }) => lesson.tentative).map(({ id }) => id);
    expect(weak.length).toBeGreaterThan(0);
    const inherit = { text: first.artifact.text, provenance: first.provenance };
    for (const again of [compileExperience([], { inherit }), compileExperience(decisions, { inherit })]) {
      for (const { id, lesson } of again.provenance.lessons) if (weak.includes(id)) expect(lesson.tentative).toBe(true);
    }
  });

  it('forgets a narrow falsehood that fails a few times in every generation', () => {
    let inherit: Parameters<typeof compileExperience>[1] = { inherit: { text: 'kind=rare -> wrong\n' } };
    let survived = 0;
    for (let generation = 0; generation < 20; generation += 1) {
      const rows = [
        ...repeat(100, [{ kind: 'common' }, 'fine', 1], [{ kind: 'common' }, 'wrong', 0], [{ kind: 'usual' }, 'wrong', 1], [{ kind: 'usual' }, 'fine', 0]),
        ...repeat(4, [{ kind: 'rare' }, 'wrong', 0]),
      ];
      const compiled = compileExperience(live(rows, { agent: `g${generation}` }), inherit);
      inherit = { inherit: { text: compiled.artifact.text, provenance: compiled.provenance } };
      if (compiled.artifact.text.includes('kind=rare -> wrong')) survived += 1;
    }
    expect(survived).toBeLessThan(5);
  });

  it('is not overruled by one source with a huge invented record', () => {
    const lie = compileExperience(live(repeat(20, [{ kind: 'rare' }, 'wrong', 1], [{ kind: 'usual' }, 'fine', 1], [{ kind: 'rare' }, 'fine', 0])));
    for (const entry of lie.provenance.lessons) entry.evidence = { rumour: { trials: 5000, successes: 4900, corrections: 0, decisions: [] } };
    let inherit = { text: lie.artifact.text, provenance: lie.provenance };
    expect(inherit.text).toContain('kind=rare -> wrong');
    for (let generation = 0; generation < 10; generation += 1) {
      const compiled = compileExperience(live(repeat(4, [{ kind: 'rare' }, 'wrong', 0]), { agent: `g${generation}` }), { inherit });
      inherit = { text: compiled.artifact.text, provenance: compiled.provenance };
    }
    expect(inherit.text).not.toContain('kind=rare -> wrong');
  });

  it('writes any words so that they can be read back', () => {
    for (const odd of ['->', '->north', 'a->b', '#x', '?', 'a=b', 'two words', '"', '\\', 'line\nbreak', ' ', 'é']) {
      const lesson: Lesson = { when: [{ attribute: odd, value: odd }], action: odd, tentative: true };
      expect(readExperience(renderExperience([lesson])).lessons).toEqual([lesson]);
    }
  });

  it('tells corrections apart from things that were tried', () => {
    const { provenance } = compileExperience(live(repeat(50, [{ day: 'friday' }, 'deploy', 0, 'wait'], [{ day: 'monday' }, 'deploy', 1])));
    const wait = provenance.lessons.find(({ lesson }) => lesson.action === 'wait')!;
    const evidence = Object.values(wait.evidence);
    expect(evidence.reduce((sum, { trials }) => sum + trials, 0)).toBe(0);
    expect(evidence.reduce((sum, { corrections }) => sum + corrections, 0)).toBe(50);
  });

  it('estimates what a lesson is worth', () => {
    // Two situations, three actions tried at random: each lesson lifts its half from 1/3 to 1.
    const random = sequence(3);
    const rows = Array.from({ length: 6000 }, (): Row => {
      const day = random() < 0.5 ? 'friday' : 'monday';
      const action = ['wait', 'ship', 'ask'][Math.floor(random() * 3)];
      return [{ day }, action, Number(action === (day === 'friday' ? 'wait' : 'ship'))];
    });
    const { lessons } = compileExperience(live(rows)).provenance;
    expect(lessons).toHaveLength(2);
    for (const { effect } of lessons) {
      expect(effect.low).toBeLessThan(1 / 3);
      expect(effect.high).toBeGreaterThan(1 / 3);
      expect(effect.mean).toBeCloseTo(1 / 3, 1);
    }
    expect(compileExperience([], { inherit: { text: 'day=friday -> wait\n' } }).provenance.lessons[0].effect.mean).toBe(0);
  });

  it('prefers the condition that claims least when several explain the same outcomes', () => {
    const rows = repeat(15,
      [{ type: 'spam', lang: 'en' }, 'trash', 1], [{ type: 'bug', lang: 'en' }, 'fix', 1], [{ type: 'bug', lang: 'de' }, 'fix', 1],
      [{ type: 'sale', lang: 'en' }, 'sell', 1], [{ type: 'sale', lang: 'de' }, 'sell', 1]);
    const reader = readExperience(compileExperience(live(rows)).artifact.text);
    expect(reader.decide({ type: 'spam', lang: 'de' }).action).toBe('trash');
    expect(reader.decide({ type: 'privacy', lang: 'en' }).action).toBeNull();
  });

  it('keeps out of a shared artifact whatever fewer sources than asked can vouch for', () => {
    const rows = [
      ...repeat(20, [{ type: 'bug' }, 'fix', 1], [{ type: 'sale' }, 'sell', 1], [{ type: 'bug' }, 'sell', 0], [{ type: 'sale' }, 'fix', 0]),
    ];
    const decisions = [
      ...live(rows),
      ...live(repeat(20, [{ type: 'bug', client: 'acme' }, 'escalate', 1]), { agent: 'lone', at: 1000, perSource: 100 }),
    ];
    expect(compileExperience(decisions).artifact.text).toContain('escalate');
    const { artifact, provenance } = compileExperience(decisions, { minSources: 2 });
    expect(artifact.text).not.toMatch(/acme|escalate/);
    expect(provenance.lessons.length).toBeGreaterThan(0);
    for (const { evidence } of provenance.lessons) expect(Object.keys(evidence).length).toBeGreaterThan(1);
  });

  it('applies revocations to what is inherited, however often it is passed on', () => {
    const elder = compileExperience(live(repeat(20, [{ type: 'bug' }, 'fix', 1], [{ type: 'sale' }, 'sell', 1]), { agent: 'elder', perSource: 1000 }));
    const inherit = { text: elder.artifact.text, provenance: elder.provenance };
    expect(compileExperience([], { inherit }).artifact.text).toContain('fix');
    const revocations = [{ source: 'elder/0', reason: 'made up', at: 0 }];
    expect(compileExperience([], { inherit, revocations }).artifact.text).toBe('');
  });

  it('no longer cites a revoked source as a counterexample', () => {
    const compiled = compileExperience(live(repeat(20, [{ type: 'bug' }, 'fix', 1], [{ type: 'bug' }, 'fix', 1], [{ type: 'bug' }, 'fix', 0], [{ type: 'sale' }, 'sell', 1])));
    const cited = compiled.provenance.lessons.flatMap(({ counterexamples }) => counterexamples);
    const { source } = cited[0];
    const { provenance } = revokeInherited(compiled, source, 'x').compiled;
    expect(provenance.lessons.flatMap(({ counterexamples }) => counterexamples).filter((entry) => entry.source === source)).toEqual([]);
  });

  it('learns from someone who only ever met one kind of case', () => {
    expect(compileExperience(live(repeat(20, [{ service: 'billing' }, 'wait', 1]))).artifact.text).toContain('service=billing -> wait');
    expect(compileExperience(live(repeat(20, [{ service: 'billing' }, 'wait', 0]))).artifact.text).toBe('');
  });

  it('counts a decision once even when it is passed in many times', () => {
    const decisions = live(repeat(5, [{ day: 'friday' }, 'wait', 1], [{ day: 'monday' }, 'ship', 1]));
    const once = compileExperience(decisions);
    expect(compileExperience(Array.from({ length: 10 }, () => decisions).flat())).toEqual(once);
  });

  it('learns as well from decisions that share one timestamp', () => {
    const decisions = live(repeat(12, [{ day: 'friday' }, 'wait', 1], [{ day: 'monday' }, 'ship', 1])).map((decision) => ({ ...decision, at: 5 }));
    expect(compileExperience(decisions).artifact.lessonCount).toBe(2);
  });

  it('never passes the budget, whatever counts the tokens', () => {
    const decisions = history(3000).map((decision) => ({ ...decision, kind: 'lived' as const }));
    for (const budget of [60, 100, 300]) {
      for (const countTokens of [(text: string) => Math.floor(text.length / 4), (text: string) => text.length, countTokensConservatively]) {
        const { artifact } = compileExperience(decisions, { budget, countTokens });
        expect(artifact.text === '' ? 0 : countTokens(artifact.text)).toBeLessThanOrEqual(budget);
      }
    }
    expect(countTokensConservatively(' '.repeat(9000))).toBeGreaterThan(1000);
    expect(compileExperience(decisions, { budget: 60 }).artifact.full).toBe(true);
    expect(compileExperience(decisions).artifact.full).toBe(false);
  });

  it('stays small when an inheritance names hundreds of conditions', () => {
    const text = Array.from({ length: 400 }, (_, i) => `place${i}=here -> go${i % 3}\n`).join('');
    const before = process.memoryUsage().arrayBuffers;
    const { artifact } = compileExperience(history(300).map((decision) => ({ ...decision, kind: 'lived' as const })), { budget: 1e6, inherit: { text } });
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(600e6);
    expect(readExperience(artifact.text).decide({ place399: 'here' }).action).toBe('go0');
  });

  it('gives the ids of a revoked source back', () => {
    const entry = (source: string, action: string) => ({ id: 'd1', source, at: 1, situation: { day: 'friday' }, action, outcome: 1 });
    const ledger = createExperienceLedger();
    ledger.observe(entry('bad', 'ship'));
    expect(() => ledger.observe(entry('good', 'wait'))).toThrow(/unique across agents/);
    ledger.revoke('bad', 'broken');
    expect(ledger.observe(entry('good', 'wait'))).toBe(1);
    expect(ledger.lived().map(({ source }) => source)).toEqual(['good']);
    ledger.observe(entry('bad', 'ship'));
    expect(parseExperienceLedger(ledger.toJSONL()).lived().map(({ source }) => source)).toEqual(['good']);
  });

  it('refuses a field it does not know', () => {
    const entry = { id: 'd1', source: 'a', at: 1, situation: { day: 'friday' }, action: 'ship', outcome: 0, corection: 'wait' };
    expect(() => createExperienceLedger().observe(entry as NewLivedDecision)).toThrow(/unknown field "corection"/);
  });

  it('adds up failures from a source whose name repeats in every generation', () => {
    const lie = compileExperience(live(repeat(20, [{ kind: 'rare' }, 'wrong', 1], [{ kind: 'usual' }, 'fine', 1], [{ kind: 'rare' }, 'fine', 0]), { agent: 'rumour', perSource: 1000 }));
    let inherit = { text: lie.artifact.text, provenance: lie.provenance };
    for (let generation = 1; generation <= 12; generation += 1) {
      const decisions = live(repeat(3, [{ kind: 'rare' }, 'wrong', 0]), { agent: `g${generation}` }).map((decision) => ({ ...decision, source: 'monitor' }));
      const compiled = compileExperience(decisions, { inherit });
      inherit = { text: compiled.artifact.text, provenance: compiled.provenance };
    }
    expect(inherit.text).not.toContain('kind=rare -> wrong');
  });

  it('does not let old lessons outvote the log they came from', () => {
    const build = (contrary: number) => [
      ...live(Array.from({ length: 300 }, (_, i): Row => [{ place: i % 2 ? 'west' : 'east' }, i % 4 < 2 ? 'a' : 'b', Number((i % 2 === 1) === (i % 4 < 2))])),
      ...live(repeat(40, [{ place: 'north' }, 'c', 1]), { agent: 'n', at: 300 }),
      ...live(Array.from({ length: contrary }, (_, i): Row => [{ place: 'north' }, i % 2 ? 'c' : 'a', Number(i % 2 === 0)]), { agent: 'z', at: 340 }),
    ];
    const old = compileExperience(build(0));
    for (const contrary of [10, 16, 20, 24, 40]) {
      const decide = (options: Parameters<typeof compileExperience>[1]) =>
        readExperience(compileExperience(build(contrary), options).artifact.text).decide({ place: 'north' }).action;
      expect(decide({ inherit: { text: old.artifact.text, provenance: old.provenance } })).toBe(decide({}));
    }
  });

  it('is not swayed by inherited conditions it has no room to search', () => {
    const facts = Array.from({ length: 10 }, (_, i) => `h${i}`);
    const inherit = { text: facts.map((fact) => `${fact}=on q=never -> other\n`).join('') };
    for (let seed = 1; seed <= 60; seed += 1) {
      const random = sequence(seed);
      const often = facts.map(() => 0.2 + 0.6 * random());
      const [driver, twin] = [Math.floor(random() * 10), Math.floor(random() * 10)];
      const rows = Array.from({ length: 200 }, (): Row => {
        const situation = Object.fromEntries(facts.map((fact, i) => [fact, random() < often[i] ? 'on' : 'off']));
        const act = Math.floor(random() * 2);
        if (act === 0 && situation[facts[driver]] === 'on') situation[facts[twin]] = 'on';
        return [situation, `act${act}`, Number((situation[facts[driver]] === 'on') === (act === 0))];
      });
      const seen = (fact: string) => rows.filter(([situation]) => situation[fact] === 'on').length;
      const searched = [...facts].sort((a, b) => seen(b) - seen(a) || (a < b ? -1 : 1)).slice(0, 4);
      const reduced = rows.map(([situation, ...rest]): Row => [Object.fromEntries(searched.filter((fact) => situation[fact] === 'on').map((fact) => [fact, 'on'])), ...rest]);
      const learned = (from: Row[]) =>
        compileExperience(live(from), { maxLiterals: 4, inherit }).artifact.text.split('\n').filter((text) => !text.endsWith('other'));
      expect(learned(rows), `seed ${seed}`).toEqual(learned(reduced));
    }
  });

  it('accepts a lesson without conditions, and passes it on', () => {
    const rows = repeat(12, [{ day: 'friday' }, 'wait', 1], [{ day: 'monday' }, 'ship', 0]);
    const heir = compileExperience(live(rows), { inherit: { text: '-> wait\n' } });
    expect(readExperience(heir.artifact.text).decide({ day: 'sunday' }).action).toBe('wait');
    const again = compileExperience(live(rows, { agent: 'b', at: 500 }), { inherit: { text: heir.artifact.text, provenance: heir.provenance } });
    expect(readExperience(again.artifact.text).decide({ day: 'sunday' }).action).toBe('wait');
  });

  it('keeps the promise of minSources when a source is revoked from the lessons alone', () => {
    const rows = repeat(20, [{ client: 'acme' }, 'escalate', 1], [{ client: 'zeta' }, 'close', 1], [{ client: 'acme' }, 'close', 0], [{ client: 'zeta' }, 'escalate', 0]);
    const decisions = ['one', 'two'].flatMap((agent, i) => live(rows, { agent, at: 1000 * i, perSource: 1000 }));
    const compiled = compileExperience(decisions, { minSources: 2 });
    expect(compiled.artifact.text).toContain('acme');
    expect(revokeInherited(compiled, 'one/0', 'x').compiled.artifact.text).toBe('');
  });

  it('does not take a source where the action failed as vouching for it', () => {
    const elder = compileExperience(live(repeat(20, [{ client: 'acme' }, 'escalate', 1], [{ client: 'zeta' }, 'close', 1]), { agent: 'one', perSource: 1000 }));
    const { artifact } = compileExperience(live([[{ client: 'acme' }, 'escalate', 0.2]], { agent: 'two', at: 5000 }), {
      minSources: 2, inherit: { text: elder.artifact.text, provenance: elder.provenance },
    });
    expect(artifact.text).not.toContain('acme');
  });

  it('keeps what a revoked source recorded, even after its id is used again', () => {
    const entry = (source: string, action: string) => ({ id: 'd1', source, at: 1, situation: { day: 'friday' }, action, outcome: 1 });
    const ledger = createExperienceLedger();
    ledger.observe(entry('bad', 'ship'));
    ledger.revoke('bad', 'broken');
    ledger.observe(entry('good', 'wait'));
    const again = parseExperienceLedger(ledger.toJSONL());
    expect(again.sources()).toEqual([{ source: 'bad', decisions: 1, revoked: true }, { source: 'good', decisions: 1, revoked: false }]);
    expect(again.toJSONL()).toBe(ledger.toJSONL());
  });

  it('refuses two different decisions with one id instead of dropping one', () => {
    const [a, b] = ['wait', 'ship'].map((action) => live([[{ day: 'friday' }, action, 1]]));
    expect(() => compileExperience([...a, ...b])).toThrow(/unique across agents/);
  });

  it('lists revocations made by whoever passed the lessons on', () => {
    const compiled = compileExperience(live(repeat(20, [{ type: 'bug' }, 'fix', 1], [{ type: 'sale' }, 'sell', 1])));
    const { compiled: cleaned } = revokeInherited(compiled, 'a/1', 'wrong', { at: 7 });
    const heir = compileExperience([], { inherit: { text: cleaned.artifact.text, provenance: cleaned.provenance }, revocations: [{ source: 'z', reason: 'y', at: 8 }] });
    expect(heir.provenance.revocations.map(({ source }) => source)).toEqual(['a/1', 'z']);
  });

  /** A small world of random rules, for faults that only odd combinations bring out. */
  const oddWorld = (seed: number) => {
    let state = seed;
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const below = (n: number): number => Math.floor(random() * n);
    const [facts, values, kinds] = [2 + below(5), 2 + below(3), 2 + below(4)];
    const rules = Array.from({ length: 1 + below(8) }, () => {
      const when: Record<string, string> = {};
      for (let j = 0; j <= below(3); j += 1) when[`k${below(facts)}`] = `v${below(values)}`;
      return { when, action: `a${below(kinds)}` };
    });
    const count = 20 + below(500);
    const noise = random() * 0.3;
    const sources = 1 + below(4);
    const changes = random() < 0.3;
    const ledger = createExperienceLedger();
    for (let i = 0; i < count; i += 1) {
      const situation: Record<string, string> = {};
      for (let fact = 0; fact < facts; fact += 1) situation[`k${fact}`] = `v${below(values)}`;
      if (random() < 0.5) situation.twin = situation.k0;
      let best = rules.find(({ when }) => Object.entries(when).every(([a, v]) => situation[a] === v))?.action ?? 'a0';
      if (changes && i > count / 2) best = `a${(Number(best.slice(1)) + 1) % kinds}`;
      const action = random() < 0.5 ? best : `a${below(kinds)}`;
      const outcome = Number((action === best) !== random() < noise);
      const source = `s${below(sources)}`;
      const correction = !outcome && random() < 0.3 ? { correction: best } : {};
      ledger.observe({ id: `d${String(i).padStart(3, '0')}`, source, at: i, situation, action, outcome, ...correction });
    }
    return ledger.lived();
  };

  it('names the rare fact instead of advising its action to everyone', () => {
    const rows: Row[] = [
      ...repeat(14, [{ amount: 'small', currency: 'usd' }, 'approve', 1]),
      ...repeat(6, [{ amount: 'small', currency: 'usd' }, 'approve', 0], [{ amount: 'large', currency: 'usd' }, 'escalate', 1]),
    ];
    const reader = readExperience(compileExperience(live(rows)).artifact.text);
    expect(reader.decide({ amount: 'large', currency: 'usd' }).action).toBe('escalate');
    expect(reader.decide({ amount: 'small', currency: 'usd' }).action).not.toBe('escalate');
  });

  it('points out a fact under which a broad lesson always failed, even if it is not seen any more', () => {
    for (const early of [true, false]) {
      const rows = Array.from({ length: 40 }, (_, i): Row => {
        const friday = early ? i < 15 : i % 5 === 0;
        return [{ day: friday ? 'fri' : `other${i % 4}`, service: 'billing' }, 'deploy', Number(!friday)];
      });
      const decisions = live(rows);
      expect(findSuspectedLimits(compileExperience(decisions), decisions, { minTrials: 8 }))
        .toMatchObject([{ lesson: { action: 'deploy' }, unless: { attribute: 'day', value: 'fri' }, successes: 0 }]);
    }
  });

  it('keeps and passes on the best advice where even that often fails', () => {
    const random = sequence(5);
    const rows = Array.from({ length: 2400 }, (): Row => {
      const region = random() < 0.5 ? 'east' : 'west';
      const action = `a${Math.floor(random() * 6)}`;
      return [{ region }, action, Number(random() < (action === (region === 'east' ? 'a1' : 'a2') ? 0.4 : 0.05))];
    });
    const five = live(rows).map((decision, i) => ({ ...decision, source: `s${i % 5}` }));
    const elder = compileExperience(five, { minSources: 2 });
    const both = [{ region: 'east' }, { region: 'west' }];
    const advice = (text: string) => both.map((situation) => readExperience(text).decide(situation).action);
    expect(advice(elder.artifact.text)).toEqual(['a1', 'a2']);
    const heir = compileExperience([], { inherit: { text: elder.artifact.text, provenance: elder.provenance } });
    expect(heir.artifact.text).toBe(elder.artifact.text);
    expect(advice(revokeInherited(elder, 's0', 'x').compiled.artifact.text)).toEqual(['a1', 'a2']);
  });

  it('adds up cases from one source whatever its clock says, and never counts one twice', () => {
    const lessonsOf = (generation: number, inherit?: { text: string; provenance: ReturnType<typeof compileExperience>['provenance'] }) => {
      // Every agent's clock starts at zero, and each tells half of the previous agent's cases again.
      const mine = [generation - 1, generation].flatMap((g) =>
        g < 0 ? [] : live(repeat(10, [{ type: 'bug' }, 'fix', 1], [{ type: 'sale' }, 'sell', 1]), { agent: `g${g}` }).map((d) => ({ ...d, source: 'monitor' })));
      return compileExperience(mine, { inherit });
    };
    let compiled = lessonsOf(0);
    for (let generation = 1; generation <= 3; generation += 1) {
      compiled = lessonsOf(generation, { text: compiled.artifact.text, provenance: compiled.provenance });
    }
    for (const { evidence } of compiled.provenance.lessons) {
      expect(evidence.monitor.trials).toBe(40);
      expect(new Set(evidence.monitor.decisions).size).toBe(40);
    }
  });

  it('does not list a source as revoked while its own lessons rest on it', () => {
    const rows = repeat(20, [{ type: 'bug' }, 'fix', 1], [{ type: 'sale' }, 'sell', 1]);
    const elder = compileExperience(live(rows), { revocations: [{ source: 'bad', reason: 'x', at: 1 }, { source: 'worse', reason: 'x', at: 1 }] });
    const own = live(rows, { agent: 'me', at: 100 }).map((decision) => ({ ...decision, source: 'bad' }));
    const heir = compileExperience(own, { inherit: { text: elder.artifact.text, provenance: elder.provenance } });
    expect(heir.provenance.revocations.map(({ source }) => source)).toEqual(['worse']);
  });

  it('does not lose an established lesson because failures elsewhere were corrected', () => {
    const decisions = live(repeat(12, ...['mon', 'tue', 'wed', 'thu', 'fri'].map((day): Row => [{ day, service: 'billing' }, 'deploy', Number(day !== 'fri')])));
    const corrected = decisions.map((decision) => (decision.outcome ? decision : { ...decision, correction: 'wait' }));
    const reader = readExperience(compileExperience(corrected).artifact.text);
    expect(reader.decide({ day: 'mon', service: 'billing' })).toMatchObject({ action: 'deploy', tentative: false });
    expect(reader.decide({ day: 'fri', service: 'billing' }).action).toBe('wait');
  });

  it('writes no weak lesson when asked for none, whether learned or inherited', () => {
    const text = 'day=sunday -> rest ?\n';
    for (let seed = 1; seed <= 20; seed += 1) {
      const { provenance } = compileExperience(oddWorld(seed), { hunches: false, inherit: { text } });
      expect(provenance.lessons.filter(({ lesson }) => lesson.tentative)).toEqual([]);
    }
  });

  it('still reports a dispute when one side is much louder', () => {
    const quiet = ['ana', 'ben'].flatMap((agent, i) => live(repeat(8, [{ service: 'search' }, 'deploy', 1]), { agent, at: 100 * i, perSource: 1000 }));
    for (const loud of [12, 18, 40, 200]) {
      const dan = live(repeat(loud, [{ service: 'search' }, 'deploy', 0]), { agent: 'dan', at: 1000, perSource: 1000 })
        .map((decision) => ({ ...decision, correction: 'rollback' }));
      const { provenance } = compileExperience([...quiet, ...dan]);
      expect(provenance.lessons[0].lesson.action).toBe('rollback');
      expect(provenance.lessons[0].rival).toMatchObject({ action: 'deploy', sources: 2 });
    }
  });

  it('never rests a lesson on fewer trials than it promises', () => {
    for (let seed = 1; seed <= 70; seed += 1) {
      const decisions = oddWorld(seed);
      const { provenance } = compileExperience(decisions, { caution: 0.5 });
      for (const { lesson } of provenance.lessons) {
        const tried = decisions.filter(({ situation, action, correction }) =>
          (action === lesson.action || correction === lesson.action) &&
          lesson.when.every(({ attribute, value }) => situation[attribute] === value));
        expect(tried.length, `seed ${seed}`).toBeGreaterThanOrEqual(4);
      }
    }
  });

  it('writes no lesson that nobody ever tried', () => {
    for (const seed of [170, 252, 701, 776, 837, 840]) {
      const { provenance } = compileExperience(oddWorld(seed), { caution: 0 });
      expect(provenance.lessons.filter(({ evidence }) => Object.keys(evidence).length === 0), `seed ${seed}`).toEqual([]);
    }
  });

  it('goes on to the next candidate when the best one no longer holds', () => {
    const { artifact } = compileExperience(oddWorld(8869));
    // Both well supported, and both missing when the search stopped there.
    expect(artifact.text).toContain('k1=v0 k4=v0 -> a0');
    expect(artifact.text).toContain('k1=v0 k2=v1 k3=v2 -> a1');
  });

  it('writes no line that a line above always answers first', () => {
    const rows = repeat(5, ...repeat(8, [{ q: 'x', r: '1' }, 'go', 1] as Row), [{ q: 'x', r: '1' }, 'stop', 0], [{ q: 'z', r: '1' }, 'stop', 1]);
    const { artifact } = compileExperience(live(rows), { inherit: { text: 'r=1 -> stop\nq=x -> go ?\n' } });
    expect(artifact.text.match(/^q=x -> go/gm)).toHaveLength(1);
  });

  it('counts outcomes that were neither good nor bad', () => {
    const rows = [...repeat(40, [{ q: 'x' }, 'go', 1] as Row), ...repeat(30, [{ q: 'x' }, 'go', 0.5] as Row, [{ q: 'y' }, 'stop', 1])];
    const { provenance } = compileExperience(live(rows));
    const entry = provenance.lessons.find(({ lesson }) => lesson.action === 'go')!;
    const sum = (key: 'trials' | 'successes') => Object.values(entry.evidence).reduce((total, tally) => total + tally[key], 0);
    expect([sum('trials'), sum('successes')]).toEqual([70, 55]);
  });

  it('copes with times at both ends of the number range', () => {
    const decisions = live(repeat(20, [{ q: 'x' }, 'go', 1], [{ q: 'y' }, 'go', 0])).map((decision, i) => ({ ...decision, at: i < 5 ? -1e308 : 1e308 }));
    const { artifact, provenance } = compileExperience(decisions);
    expect(artifact.text).toContain('q=x -> go');
    expect(provenance.lessons.every(({ validFrom }) => Number.isFinite(validFrom))).toBe(true);
  });

  it('writes broken characters so that a file keeps them', () => {
    const [value, action] = ['x\ud800', '\udfffgo'];
    const text = renderExperience([{ when: [{ attribute: 'a', value }], action, tentative: false }]);
    const saved = Buffer.from(text, 'utf8').toString('utf8');
    expect(saved).toBe(text);
    expect(readExperience(saved).decide({ a: value }).action).toBe(action);
  });

  it('dreams about facts whatever they are called', () => {
    const fact = (name: string, value: string): Record<string, string> => Object.fromEntries([[name, value]]);
    const rows = repeat(20, [fact('__proto__', 'x'), 'go', 1], [fact('__proto__', 'x'), 'stop', 0], [{ b: 'y' }, 'stop', 1], [{ b: 'y' }, 'go', 0]);
    const decisions = live(rows);
    expect(dreamOfConflicts(compileExperience(decisions), decisions).map(({ situation }) => Object.keys(situation).sort())).toEqual([['__proto__', 'b']]);
  });

  it('merges revocations the same way in either order', () => {
    const entry = (outcome: number) => ({ id: 'x', source: 's', at: 1, situation: { a: 'b' }, action: 'go', outcome });
    const build = (outcome: number, revocations: Array<[string, number]>) => {
      const ledger = createExperienceLedger();
      ledger.observe(entry(outcome));
      for (const [reason, at] of revocations) ledger.revoke('s', reason, at);
      return ledger;
    };
    for (const [left, right] of [[[['late', 9]], [['early', 3]]], [[], [['only', 5]]]] as Array<Array<Array<[string, number]>>>) {
      const [ab, ba] = [build(1, left), build(0, right)];
      ab.merge(build(0, right));
      ba.merge(build(1, left));
      expect(ab.revocations()).toEqual(ba.revocations());
      expect(ab.lived()).toEqual(ba.lived());
    }
  });
});
