/**
 * Every way in which three claims can rest on each other, loops included, and what is left of them
 * as the words behind them are withdrawn one by one. A claim has to stand if it is in the smallest
 * set that holds itself up, which is found here by trying every set.
 */
import { describe, expect, it, vi } from 'vitest';
import * as adopt from '../../core/belief/adopt.js';
import * as admit from '../../core/belief/admit.js';
import * as commit from '../../core/belief/commit.js';
import * as graph from '../../core/belief/graph.js';
import * as mapStore from '../../core/belief/map-store.js';
import * as rule from '../../core/belief/rule.js';
import type { Standing } from '../../contracts/belief.js';
import { broken } from '../property/belief-faults.js';
import { World, type Engine } from '../property/belief-histories.js';

vi.setConfig({ testTimeout: 60_000 });

const ENGINE = { ...adopt, ...admit, ...commit, ...graph, ...mapStore, ...rule } as Engine;
/** Of belief-histories.ts, the operator, and three claims that nothing contradicts. */
const OPERATOR = 2;
const FACT = [5, 6, 7];
const CLAIMS = [0, 1, 2];

/** A conclusion, and all that it needs. */
interface Rule {
  out: number;
  from: number[];
}
const RULES: Rule[] = CLAIMS.flatMap((out) => {
  const [one, other] = CLAIMS.filter((claim) => claim !== out);
  return [[one], [other], [one, other]].map((from) => ({ out, from }));
});
const subsets = <T>(items: T[]): T[][] =>
  items.reduce<T[][]>((all, item) => [...all, ...all.map((some) => [...some, item])], [[]]);

/** The sets of claims that hold exactly themselves up, with these being said. */
const holdingSets = (rules: Rule[], said: number[]): number[][] =>
  subsets(CLAIMS).filter((held) =>
    CLAIMS.every((claim) => {
      const isDrawn = rules.some(
        ({ out, from }) => out === claim && from.every((id) => held.includes(id)),
      );
      return held.includes(claim) === (said.includes(claim) || isDrawn);
    }),
  );

/** How many standings were looked at, and how many of them had a loop that would hold itself up. */
interface Seen {
  standings: number;
  loops: number;
}

/** Says the claims, concludes them from each other, and withdraws what was said, one by one. */
function withdrawAll(engine: Engine, rules: Rule[], order: number[], seen: Seen): void {
  const world = new World(engine, CLAIMS.map((at) => ({ who: 0, at })));
  const isBelieved = (claim: number): boolean =>
    graph.believed(world.standing(FACT[claim]) as Standing);

  function check(said: number[]): void {
    const sets = holdingSets(rules, said).sort((a, b) => a.length - b.length);
    const least = sets[0];
    expect(sets.every((set) => least.every((claim) => set.includes(claim)))).toBe(true);
    expect(CLAIMS.filter(isBelieved), JSON.stringify({ rules, said })).toEqual(least);
    seen.standings += 1;
    if (sets.length > 1) seen.loops += 1;
  }

  for (const claim of CLAIMS) world.say(claim, FACT[claim]);
  for (const { out, from } of rules) {
    world.derive(FACT[out], from.map((id) => world.ref(FACT[id])!));
  }
  check(CLAIMS);
  order.forEach((turn, i) => {
    world.take({ op: 'withdraw', turn, piece: 0, who: OPERATOR });
    check(order.slice(i + 1).sort());
  });
  expect(world.rebuild()).toEqual([]);
}

describe('claims that rest on each other', () => {
  it('stand as the smallest set does that holds itself up, and there is always one', () => {
    const seen: Seen = { standings: 0, loops: 0 };
    const graphs = subsets(RULES);
    for (const rules of graphs) {
      for (const first of CLAIMS) {
        const order = CLAIMS.map((claim) => (first + claim) % CLAIMS.length);
        withdrawAll(ENGINE, rules, order, seen);
      }
    }
    const { standings, loops } = seen;
    console.log(`${graphs.length} graphs: ${standings} standings, ${loops} beside a loop`);
    expect(loops).toBeGreaterThan(0);
  });

  it('would hold each other up if what holds a claim up could rest on it', async () => {
    const modules = ['adopt', 'admit', 'commit', 'graph', 'map-store', 'rule'];
    const faulty = await broken<Engine>(modules, [['graph', ' && this.levelOver(s) <= level', '']]);
    const loop = [
      { out: 0, from: [1] },
      { out: 1, from: [0] },
    ];
    const seen: Seen = { standings: 0, loops: 0 };
    expect(() => withdrawAll(faulty, loop, [0, 1, 2], seen)).toThrow('deeply equal');
    withdrawAll(ENGINE, loop, [0, 1, 2], seen);
  });
});
