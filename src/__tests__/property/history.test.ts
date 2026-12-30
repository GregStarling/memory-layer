/**
 * Laws that hold after every step of a random life of a memory (lived.ts). Each is shown to
 * fail with a fault planted in its way. What does not hold today is listed after the laws, with
 * a shortest life and the task that owns it; the lives of that law leave it out until then.
 *
 * A failure prints a life to paste into `run`. PROPERTY_SEED and PROPERTY_RUNS work as for
 * the other properties.
 */
import { afterAll, describe, expect, it } from 'vitest';

import { wrapSyncAdapter } from '../../adapters/sync-to-async.js';
import type { BeliefNode } from '../../contracts/belief.js';
import { normalizeScope } from '../../contracts/identity.js';
import type { MemoryContext } from '../../core/context.js';
import { beliefRows, memoryOn } from '../belief-past.js';
import { difference, type Plain } from './backends.js';
import { check, createRng, pinned, SCOPES, violated, Violation, type ScopeName } from './kit.js';
import type { Rng } from './kit.js';
import {
  CLAIMS,
  closeHomes,
  genLived,
  HOMES,
  isAct,
  Lived,
  MEMORY_HOME,
  showLived,
  shrinkLived,
  SQLITE_HOME,
  type Act,
  type Deed,
  type Home,
} from './lived.js';

afterAll(closeHomes);

const RUNS = { memory: 60, sqlite: 15, postgres: 8 };
const TIMEOUT = 3_600_000;

type Run = <T>(body: (lived: Lived) => Promise<T>) => Promise<T>;
/** A fault put in the way of a life. */
type Fault = (lived: Lived) => void;

interface Law {
  /** The mined laws that this one speaks for (docs/LAWS.md). */
  ids: string;
  claim: string;
  holds(life: Deed[], run: Run): Promise<unknown>;
  /** A life that passes, and fails with each of the faults in the way. */
  planted: [Deed[], ...Fault[]];
  /** Its own random lives, where those of `genLived` seldom come to what it is about. */
  generate?(rng: Rng): Deed[];
  examples?: Deed[][];
  homes?: readonly Home[];
}

const running =
  (home: Home, fault?: Fault): Run =>
  (body) =>
    Lived.run(home, async (lived) => {
      fault?.(lived);
      return body(lived);
    });

/** Takes every step and looks after each. */
const afterEach = async (
  life: Deed[],
  run: Run,
  look: (lived: Lived, deed: Deed, step: number) => Promise<void>,
): Promise<void> =>
  run(async (lived) => {
    for (const [step, deed] of life.entries()) {
      await lived.take(deed);
      await look(lived, deed, step);
    }
  });

const same = (kind: string, left: unknown, right: unknown): void => {
  const found = difference(left as Plain, right as Plain);
  if (!found) return;
  violated(
    found.path ? `${kind}: ${found.path.replace(/\d+/g, '#')}` : kind,
    `${JSON.stringify(found.left)} and ${JSON.stringify(found.right)}`,
  );
};

const claimsShown = async (lived: Lived): Promise<number[]> =>
  (await lived.facts()).map((row) => (CLAIMS as readonly string[]).indexOf(row.fact));

/** Belief adopts rows that no program wrote when it first runs; that write is not the act's. */
const settle = (lived: Lived) => lived.manager().belief.verify();

const byTenant = (deed: Deed): boolean =>
  deed.op === 'other' || ('scope' in deed && deed.scope === 'F');

/** The steps, with those of a batch, a transaction or a failing act in their place. */
const flat = (deed: Deed): Deed[] => {
  if (deed.op === 'crash') return flat(deed.act);
  if (deed.op === 'atomic') return deed.ops.flatMap(flat);
  return deed.op === 'batch' ? (deed.items as Deed[]).flatMap(flat) : [deed];
};

/** Without filing a claim again, by any writer, once it was ruled on or retired. */
const filedOnce = (life: Deed[]): Deed[] => {
  const facts = new Map<string, number>();
  const gone = new Set<number>();
  return life.filter((deed) => {
    let again = false;
    for (const step of flat(deed)) {
      if (step.op === 'fact' || step.op === 'promote') {
        const claim = (CLAIMS as readonly string[]).indexOf(step.text);
        facts.set(step.as, claim);
        again ||= gone.has(claim);
      } else if (step.op === 'retire' || step.op === 'supersede' || step.op === 'updateFact') {
        gone.add(facts.get(step.fact)!);
      } else if (['correct', 'forget', 'takeBack'].includes(step.op)) {
        gone.add((step as { claim: number }).claim);
      } else if (['learn', 'import', 'ingest', 'promoteResponse'].includes(step.op)) {
        again ||= gone.has((step as { claim: number }).claim);
      }
    }
    return !again;
  });
};

/** Without compacting words that were said of a claim before it was ruled on. */
const readInTime = (life: Deed[]): Deed[] => {
  const said = new Set<number>();
  let stale = false;
  return life.filter((deed) => {
    for (const step of flat(deed)) {
      if (step.op === 'say' || step.op === 'promoteResponse') said.add(step.claim);
      if (step.op === 'turn') said.add((CLAIMS as readonly string[]).indexOf(step.text));
      if (step.op === 'correct' || step.op === 'forget' || step.op === 'takeBack') {
        stale ||= said.has(step.claim);
      }
    }
    return !stale || flat(deed).every(({ op }) => op !== 'compact');
  });
};

const file = (lived: Lived, claim: number, scope: ScopeName = 'A') =>
  lived.store.insertKnowledgeMemory({
    ...SCOPES[scope],
    fact: CLAIMS[claim]!,
    fact_type: 'reference',
    source: 'manual',
    confidence: 'high',
  });

/** A memory that does something wrong after the steps of one kind. */
const after =
  (op: Deed['op'], wrong: (lived: Lived, deed: Deed) => Promise<unknown>): Fault =>
  (lived) => {
    const take = lived.take.bind(lived);
    lived.take = async (deed) => {
      await take(deed);
      if (deed.op === op) await wrong(lived, deed);
    };
  };

/** What a context lists, by the list that would name it as left out. */
const listed = (context: MemoryContext): Array<[string, Array<{ id: unknown }>, unknown[]]> => {
  const left = context.degradedContext!;
  const facts = [
    ...context.trustedCoreMemory,
    ...context.taskRelevantKnowledge,
    ...context.provisionalKnowledge,
    ...context.relevantKnowledge,
    ...context.associatedKnowledge,
  ];
  const droppedFacts = [...left.droppedKnowledgeIds, ...left.droppedAssociatedKnowledgeIds];
  return [
    ['fact', facts, droppedFacts],
    ['turn', context.activeTurns, context.debugTrace.tokenTrimming.droppedTurnIds],
    ['summary', context.recentSummaries, left.droppedSummaryIds],
    ['playbook', context.relevantPlaybooks, left.droppedPlaybookIds],
    ['rule', context.invariants, left.droppedInvariantIds],
  ];
};

const LEARN: Deed = { op: 'learn', claim: 0 };
const CORRECT: Deed = { op: 'correct', claim: 0, to: 1 };

const LAWS: Law[] = [
  {
    ids: 'R4 E-L5 C-L7 P-L5 XC14',
    claim: 'what was so at a time stays what memory says was so then',
    async holds(life, run) {
      await run(async (lived) => {
        const seen = new Map<number, unknown>();
        const again = async (time: number) => {
          const state = await lived.stateAt(time);
          if (seen.get(time)) same('the past changed', seen.get(time), state);
        };
        for (const deed of life) {
          await lived.take(deed);
          for (const time of [...seen.keys()].slice(-1)) await again(time);
          // The second before the newest write is over, so nothing more may be recorded in it.
          const time = (await lived.newestMoment()) - 1;
          if (time > 0 && !seen.has(time)) seen.set(time, await lived.stateAt(time));
        }
        for (const time of seen.keys()) await again(time);
      });
    },
    // A memory that answers about the past from what it holds now.
    planted: [
      [LEARN, { op: 'learn', claim: 2 }, { op: 'learn', claim: 3 }],
      (lived) => {
        const stateAt = lived.stateAt.bind(lived);
        lived.stateAt = async (time) => ({
          ...(await stateAt(time)),
          knowledge: await lived.facts(),
        });
      },
    ],
  },
  {
    ids: 'R6 C-L4 P-L2 XC1',
    claim: 'what was corrected or forgotten is not shown again until it is said again',
    examples: [[LEARN, { op: 'correct', claim: 0 }, { op: 'import', claim: 0 }]],
    async holds(life, run) {
      await run(async (lived) => {
        const mustNot = async (claim: number) => {
          const context = await lived.manager().getContext(CLAIMS[claim]!);
          const lists = [
            context.trustedCoreMemory,
            context.taskRelevantKnowledge,
            context.provisionalKnowledge,
            context.relevantKnowledge,
            context.durableKnowledge,
            context.associatedKnowledge,
          ];
          if (lists.flat().some((row) => row.fact === CLAIMS[claim])) {
            violated('a corrected claim is in the context', CLAIMS[claim]);
          }
          if (context.recall?.statements.some((said) => said.text === CLAIMS[claim])) {
            violated('a corrected claim is recalled', CLAIMS[claim]);
          }
        };
        for (const deed of life) {
          await lived.take(deed);
          for (const claim of await claimsShown(lived)) {
            if (lived.taken.has(claim)) violated('a corrected claim is shown', CLAIMS[claim]);
          }
        }
        for (const claim of lived.taken) await mustNot(claim);
      });
    },
    planted: [[LEARN, CORRECT], after('correct', (lived) => file(lived, 0))],
  },
  {
    ids: 'R15 E-L11 C-L11 XC4',
    claim: 'nothing is trusted that no person and no host said',
    async holds(life, run) {
      await afterEach(life, run, async (lived) => {
        for (const row of await lived.facts()) {
          const claim = (CLAIMS as readonly string[]).indexOf(row.fact);
          if (row.knowledge_state === 'trusted' && claim >= 0 && !lived.voiced.has(claim)) {
            violated('trusted without a voice', `${row.fact} from ${row.source}`);
          }
        }
      });
    },
    // A memory that trusts what its model said.
    planted: [
      [{ op: 'say', claim: 0, assistant: true }],
      after('say', (lived) => file(lived, 0)),
    ],
  },
  {
    ids: 'R5 E-L1 C-L5 P-L7 XC13',
    claim: 'what another tenant does changes nothing here',
    async holds(life, run) {
      const shownAfterEach = (steps: Deed[]) =>
        run(async (lived) => {
          const shown: string[][] = [];
          for (const deed of steps) {
            await lived.take(deed);
            if (!byTenant(deed)) shown.push(await lived.shown());
          }
          return shown;
        });
      const alone = life.filter((deed) => !byTenant(deed));
      same('another tenant shows', await shownAfterEach(life), await shownAfterEach(alone));
    },
    planted: [
      [LEARN, { op: 'other', act: { op: 'learn', claim: 2 } }, { op: 'derive' }],
      after('other', (lived) => file(lived, 2)),
    ],
  },
  {
    ids: 'C-L9 XC3',
    claim: 'the standing kept along the way is the one computed from the sources anew',
    async holds(life, run) {
      await afterEach(life, run, async (lived) => {
        const { wrong } = await lived.manager().belief.verify();
        if (wrong.length > 0) violated('a standing differs from a rebuild', JSON.stringify(wrong));
      });
    },
    // A memory that changes a standing beside the engine.
    planted: [
      [LEARN, CORRECT],
      after('correct', async (lived) => {
        await lived.store.runBeliefProgram!(function* () {
          const found = (yield { op: 'find', by: 'ref', keys: ['fact:1'] }) as BeliefNode[];
          const claim = found.find(({ kind }) => kind === 'claim')!;
          const { node_id, voices, authority, voice, level, witness } = claim;
          const standing = { node_id, voices, authority, voice, level, witness };
          yield { op: 'commit', batch: { standings: [{ ...standing, standing: 'trusted' }] } };
        }, SCOPES.A);
      }),
    ],
  },
  {
    ids: 'E-L12 C-L12 XC12',
    claim: 'a context keeps its token budget, or says what it left out',
    async holds(life, run) {
      await run(async (lived) => {
        for (const deed of life) {
          const budget = deed.op === 'ask' ? deed.budget : undefined;
          const whole =
            deed.op === 'ask' && budget !== undefined
              ? await lived.manager().getContext(CLAIMS[deed.claim])
              : null;
          await lived.take(deed);
          const context = lived.context;
          if (!whole || !context) continue;
          const degraded = context.degradedContext!.isDegraded;
          if (!degraded && context.tokenEstimate > budget!) {
            violated('over budget without a word', `${context.tokenEstimate} for ${budget}`);
          }
          const there = listed(context);
          for (const [i, [kind, items]] of listed(whole).entries()) {
            const [, kept, dropped] = there[i]!;
            const ids = new Set([...kept.map(({ id }) => id), ...dropped]);
            if (items.some(({ id }) => !ids.has(id))) violated(`a ${kind} left out without a word`);
            if (dropped.length > 0 && !degraded) violated(`a ${kind} dropped, and all is well`);
          }
        }
      });
    },
    // A memory that does not look at the budget, and one that does not say what it dropped.
    planted: [
      [
        LEARN,
        { op: 'learn', claim: 2 },
        { op: 'learn', claim: 3 },
        { op: 'ask', claim: 0, budget: 12 },
      ],
      (lived) => {
        const take = lived.take.bind(lived);
        lived.take = (deed) =>
          take(deed.op === 'ask' ? { op: 'ask', claim: deed.claim } : deed);
      },
      after('ask', async (lived) => {
        lived.context!.degradedContext!.droppedKnowledgeIds.length = 0;
      }),
    ],
  },
  {
    ids: 'E-L7 R3',
    claim: 'a dry run and a branch write nothing',
    examples: [
      [
        LEARN,
        { op: 'correct', claim: 0 },
        { op: 'import', claim: 0 },
        { op: 'branch', claim: 0 },
      ],
    ],
    async holds(life, run) {
      await run(async (lived) => {
        for (const deed of life) {
          if (deed.op !== 'dryRun' && deed.op !== 'branch') {
            await lived.take(deed);
            continue;
          }
          const shown = await lived.shown();
          await settle(lived);
          const before = await lived.digest();
          await lived.take(deed);
          if ((await lived.digest()) !== before) violated(`${deed.op} writes`);
          same(`${deed.op} changes what is shown`, shown, await lived.shown());
        }
      });
    },
    planted: [[LEARN, { op: 'branch', claim: 0 }], after('branch', (lived) => file(lived, 2))],
  },
  {
    ids: 'R17',
    claim: 'a ruling takes the claim it names and no other',
    async holds(life, run) {
      await run(async (lived) => {
        for (const deed of life) {
          const before = deed.op === 'correct' || deed.op === 'forget' ? await lived.facts() : [];
          await lived.take(deed);
          if (before.length === 0 || (deed.op !== 'correct' && deed.op !== 'forget')) continue;
          const left = new Set((await lived.facts()).map((row) => row.fact));
          const lost = before.filter(
            (row) => !left.has(row.fact) && row.fact !== CLAIMS[deed.claim],
          );
          if (lost.length > 0) violated('a ruling hides more than it names', lost[0]!.fact);
        }
      });
    },
    planted: [
      [LEARN, { op: 'learn', claim: 2 }, { op: 'forget', claim: 0 }],
      after('forget', async (lived) => {
        for (const row of await lived.facts()) await lived.store.retireKnowledgeMemory(row.id);
      }),
    ],
  },
  {
    ids: 'R2 E-L3 C-L1 P-L4 XC10',
    claim: 'a correction whose write fails is made whole or not at all',
    async holds(life, run) {
      await run(async (lived) => {
        for (const deed of life) {
          if (deed.op !== 'crash') {
            await lived.take(deed);
            continue;
          }
          const act = deed.act;
          await settle(lived);
          const before = await lived.shown();
          await lived.take(deed);
          const shown = await claimsShown(lived);
          const { wrong } = await settle(lived);
          if (wrong.length > 0) violated('a failed write leaves a standing wrong');
          if (act.op !== 'correct' || act.by !== undefined || act.to === undefined) continue;
          if (act.to === act.claim || difference(before, (await lived.shown()) as Plain) === null) {
            continue;
          }
          if (shown.includes(act.claim)) violated('half a correction: the old claim stays');
          if (!shown.includes(act.to)) violated('half a correction: nothing is put in its place');
        }
      });
    },
    // A correction writes its ruling, then refreshes the session state, which it lets fail. The
    // crash is at one of the two, or behind them where a second write of the claim would be.
    generate(rng) {
      const claim = rng.int(CLAIMS.length);
      const to = (claim + 1 + rng.int(CLAIMS.length - 1)) % CLAIMS.length;
      const act: Act = { op: 'correct', claim, to, ...(rng.chance(0.3) && { changed: true }) };
      return [
        ...genLived(rng, { max: 6 }),
        { op: 'learn', claim },
        { op: 'crash', at: rng.int(4), act },
        ...genLived(rng, { max: 6 }),
      ];
    },
    examples: [0, 1, 2, 3].map((at): Deed[] => [LEARN, { op: 'crash', at, act: CORRECT }]),
    // A memory that corrects with two writes: the ruling, and then what takes the place.
    planted: [
      [LEARN, { op: 'crash', at: 2, act: CORRECT }],
      (lived) => {
        const { belief } = lived.manager();
        const correct = belief.correct.bind(belief);
        belief.correct = async (ref, { to, ...verdict }) => {
          const report = await correct(ref, { ...verdict, kind: 'wrong' });
          if (to !== undefined && !verdict.dryRun) {
            await lived.manager().learnFact(to, 'reference');
          }
          return report;
        };
      },
    ],
  },
  {
    ids: 'R11 E-L10',
    claim: 'opening the same file again changes nothing',
    homes: [SQLITE_HOME],
    async holds(life, run) {
      await run(async (lived) => {
        for (const deed of life) {
          if (deed.op !== 'reopen') {
            await lived.take(deed);
            continue;
          }
          const time = lived.now - 1;
          const before = [await lived.shown(), await lived.stateAt(time), await lived.digest()];
          await lived.take(deed);
          const now = [await lived.shown(), await lived.stateAt(time), await lived.digest()];
          same('opening changes', before, now);
        }
      });
    },
    planted: [
      [LEARN, { op: 'reopen' }],
      after('reopen', async (lived) => {
        for (const row of await lived.facts()) await lived.store.retireKnowledgeMemory(row.id);
      }),
    ],
  },
  {
    ids: 'R3 C-L3 P-L6',
    claim: 'a question writes nothing',
    async holds(life, run) {
      await run(async (lived) => {
        for (const deed of life) {
          if (deed.op !== 'ask') {
            await lived.take(deed);
            continue;
          }
          await settle(lived);
          const before = await lived.digest();
          await lived.take(deed);
          if ((await lived.digest()) !== before) violated('a question writes');
        }
      });
    },
    planted: [[LEARN, { op: 'ask', claim: 0 }], after('ask', (lived) => file(lived, 2))],
  },
  {
    ids: 'R3 C-L3 P-L6',
    claim: 'a question whose answer is to be kept writes its receipt, the event of that and nothing else',
    // The other stores need more than an adapter to tell all that they hold.
    homes: [MEMORY_HOME],
    async holds(life, run) {
      const scope = normalizeScope(SCOPES.A);
      await run(async (lived) => {
        for (const [step, deed] of life.entries()) {
          if (deed.op !== 'ask') {
            await lived.take(deed);
            continue;
          }
          await settle(lived);
          const store = wrapSyncAdapter(lived.store as never);
          const read = async () => ({
            kept: (await store.readBeliefs!({ op: 'kept', scope }, scope)) as unknown[],
            events: (await store.listMemoryEventsCrossScope(scope, 'tenant', { limit: 100_000 })).events,
            facts: await store.getKnowledgeByTimeRange(scope, {}),
            turns: await store.getTurnsByTimeRange(scope, {}),
            beliefs: await beliefRows(store, scope),
          });
          const before = await read();
          await lived.take(deed);
          const memory = memoryOn(store, { scope, answerFrom: () => 'yes' });
          await memory.getContext(CLAIMS[deed.claim], { keep: `${step}` });
          const now = await read();
          const added = [now.kept.splice(-1).length, now.events.splice(-1)[0]?.event_type];
          same('keeping an answer writes', [before, 1, 'belief.recorded'], [now, ...added]);
        }
      });
    },
    planted: [[LEARN, { op: 'ask', claim: 0 }], after('ask', (lived) => file(lived, 2))],
  },
];

// ── What does not hold today ────────────────────────────────────────────────

const lawOf = (ids: string): Law => LAWS.find((law) => law.ids.split(' ').includes(ids))!;

interface Gap {
  law: Law;
  says: string;
  owner: string;
  kind: string;
  life: Deed[];
  home?: Home;
  /** What the random lives of the law leave out while the gap is open. */
  leaves?: { acts?: Act['op'][]; spare?(life: Deed[]): Deed[] };
}

const GAPS: Gap[] = [];

// ── The laws over random lives ──────────────────────────────────────────────

const lives = (law: Law) => {
  const open = GAPS.filter((gap) => gap.law === law).flatMap((gap) => gap.leaves ?? []);
  const without = open.flatMap(({ acts }) => acts ?? []);
  const spare = (life: Deed[]): Deed[] =>
    open.reduce((left, leaves) => leaves.spare?.(left) ?? left, life);
  return {
    spare,
    examples: law.examples,
    generate: (rng: Rng) => spare(law.generate?.(rng) ?? genLived(rng, { without })),
    shrink: shrinkLived,
    show: showLived,
  };
};

for (const home of HOMES) {
  describe(`a life on ${home.name}`, () => {
    for (const law of LAWS.filter(({ homes }) => !homes || homes.includes(home))) {
      const name = `${law.ids}: over a life, ${law.claim}`;
      it.skipIf(!home.enabled)(name, { timeout: TIMEOUT }, () => {
        const { spare, ...property } = lives(law);
        return check<Deed[]>({
          name: `${name} (${home.name})`,
          runs: RUNS[home.name],
          ...property,
          // A shrunk life keeps to what the random ones keep to.
          test: async (life) => {
            if (spare(life).length !== life.length) return;
            await law.holds(life, running(home));
          },
        });
      });
    }
  });
}

describe('a planted fault', () => {
  for (const law of LAWS) {
    const [life, ...faults] = law.planted;
    const home = law.homes?.[0] ?? MEMORY_HOME;
    it(`is found by the law that ${law.claim}`, async () => {
      await law.holds(life, running(home));
      for (const fault of faults) {
        await expect(law.holds(life, running(home, fault))).rejects.toThrow(Violation);
      }
    });
  }

  // Fixed seeds, as many as a run takes: lives that seldom come to the fault hold nothing.
  it('is found in the random lives of the law about a failed correction', async () => {
    const { generate, planted, holds } = lawOf('XC10');
    let found = 0;
    for (let seed = 0; seed < RUNS.memory; seed += 1) {
      const life = generate!(createRng(seed));
      await holds(life, running(MEMORY_HOME, planted[1])).catch((error: unknown) => {
        if (!(error instanceof Violation)) throw error;
        found += 1;
      });
    }
    expect(found).toBeGreaterThan(RUNS.memory / 10);
  });
});

describe('gaps', () => {
  for (const { law, says, owner, kind, life, home = MEMORY_HOME } of GAPS) {
    const name = `${law.ids} is broken: ${says} (${owner})`;
    it.fails(name, () =>
      pinned<Deed[]>({
        name,
        kind,
        examples: [life],
        generate: () => life,
        show: showLived,
        runs: 0,
        test: (value) => law.holds(value, running(home)).then(() => undefined),
      }),
    );
  }

  it('are about acts and laws that exist', () => {
    for (const { law, life } of GAPS) {
      expect(law).toBeDefined();
      expect(life.every(isAct)).toBe(true);
    }
  });
});
