import { describe, expect, it } from 'vitest';
import * as adopt from '../../core/belief/adopt.js';
import * as admit from '../../core/belief/admit.js';
import * as commit from '../../core/belief/commit.js';
import * as graph from '../../core/belief/graph.js';
import * as mapStore from '../../core/belief/map-store.js';
import * as rule from '../../core/belief/rule.js';
import { broken } from './belief-faults.js';
import type { Fault } from './belief-faults.js';
import { crosses, genLife, genRewording, hasLoop, shrinkLife, World } from './belief-histories.js';
import type { Engine, Life, Step } from './belief-histories.js';
import { expectedStandings } from './belief-oracle.js';
import type { BeliefNode } from '../../contracts/belief.js';
import { VOICES } from '../../contracts/statement.js';
import { check, createRng, dropStretches, violated } from './kit.js';

const engine: Engine = { ...adopt, ...admit, ...commit, ...graph, ...mapStore, ...rule };

const believed = (standing: string) => ['trusted', 'provisional', 'candidate'].includes(standing);

/**
 * The oracle starts from the rows. This holds them against what was asked for: that the words
 * were kept as they were heard, and reached every row that holds the claim.
 */
function heard(world: World): void {
  if (!world.asked) return;
  const { admission: { statement, principal, claim, role }, before } = world.asked;
  if (role === 'echo') return;
  const here = (node: BeliefNode) => node.kind === 'claim' && node.system_id === claim.system_id && node.workspace_id === claim.workspace_id;
  const rows = world.nodes().filter((node) => here(node) && node.claim_key === claim.normalized_fact);
  const voice = VOICES[Math.max(VOICES.indexOf(statement.voice), VOICES.indexOf(principal.voice))];
  const reported = statement.stance === 'asserted' && voice !== statement.voice && !['operator', 'person'].includes(voice);
  const kept = (source: BeliefNode) => {
    if (source.kind !== 'source' || source.voice !== voice || source.stance !== (reported ? 'attributed' : statement.stance)) return false;
    if ('turnId' in statement) return source.origin === statement.speaker && source.ref_kind === 'turn' && source.ref_id === statement.turnId && source.start_offset === statement.claimStart && source.end_offset === statement.claimEnd;
    if (source.origin !== statement.origin) return false;
    if (statement.ref) return source.ref_kind === statement.ref.kind && source.ref_id === statement.ref.id;
    return statement.saidAt === null ? source.event_id === world.map.head.last_event_id : source.said_at === statement.saidAt;
  };
  const supports = [...world.map.supports.values()].filter((s) => s.role === role && s.recipe === null && s.inputs.length === 1 && kept(world.map.nodes.get(s.inputs[0])!));
  const missed = rows.filter((node) => !supports.some((support) => support.out_node === node.node_id));
  const wasLive = (node: BeliefNode) => ['trusted', 'provisional', 'candidate', 'disputed'].includes(before.get(node.node_id)?.standing ?? '');
  const [deaf] = role === 'against' ? missed : missed.length === rows.length ? rows : missed.filter(wasLive);
  if (rows.length === 0 || deaf) violated('not heard', `${role} by ${voice}: claim ${deaf?.node_id}`);

  if (!('origin' in statement) || statement.saidAt !== null) return;
  const shown = (node: BeliefNode) => world.facts.get(node.ref_id)!.retired_at === null;
  const reaching = rows.filter((node) => believed(node.standing) && (node.visibility_class === 'workspace' || !claim.visibility_class));
  if (role === 'for' && reaching.length > 0 && !reaching.some(shown)) violated('said and not shown', claim.fact);
  if (voice !== 'operator') return;
  // Nobody outranks an operator, so what one says now is so.
  if (role === 'against') {
    if (rows.some((node) => believed(node.standing))) violated('denied and believed', claim.fact);
    return;
  }
  const readable = rows.filter((node) => node.standing === 'trusted' && shown(node));
  if (!readable.some((node) => node.visibility_class === 'workspace' || !claim.visibility_class)) violated('said and not shown', claim.fact);
  const other = world.nodes().find((node) => here(node) && node.slot_key !== null && node.slot_key === claim.slot_key && node.value_key !== claim.fact_value && believed(node.standing));
  if (other) violated('two values', `${claim.fact}, ${other.claim_key}`);
}

/** All rows of a claim have heard the same denials, whichever came first. */
function agreed(world: World): void {
  const denials = new Map<string, string>();
  for (const node of world.nodes()) {
    if (node.kind !== 'claim') continue;
    const claim = `${node.system_id} ${node.workspace_id} ${node.claim_key}`;
    const heard = [...world.map.supports.values()].filter((s) => s.role === 'against' && s.out_node === node.node_id).flatMap((s) => s.inputs).sort().join();
    if ((denials.get(claim) ?? heard) !== heard) violated('denials differ', claim);
    denials.set(claim, heard);
  }
}

/** Every premise that 5.1.0 believed is an input of what it adopted, or a noted link. So is every one of a conclusion of this version. */
function rested(world: World, step: Step): void {
  if (step.op !== 'adopt') return;
  const claimOf = (fact: number) => world.nodes().find((node) => node.kind === 'claim' && node.ref_id === fact)!;
  step.rows.forEach(({ premise, ours }, i) => {
    const row = world.facts.size - step.rows.length + 1 + i;
    const under = step.rows[i - 1];
    if (!premise || !under || (!ours && (under.retired || !believed(under.state)))) return;
    const id = claimOf(row - 1).node_id;
    if (![...world.map.supports.values()].some((s) => s.out_node === claimOf(row).node_id && s.inputs.includes(id))) violated('premise lost', `fact ${row}`);
  });
}

/** Throws where the engine and the oracle disagree, after any step. */
function follow(life: Life, on: Engine): World {
  const world = new World(on, life.turns);
  life.steps.forEach((step, i) => {
    if (!world.take(step)) return;
    heard(world);
    rested(world, step);
    agreed(world);
    const { nodes, supports, rulings } = world.map;
    const expected = expectedStandings({ nodes: [...nodes.values()], supports: [...supports.values()], rulings: [...rulings.values()] });
    for (const node of nodes.values()) {
      const wanted = expected.get(node.node_id)!;
      const at = `after step ${i + 1}, ${node.kind} ${node.node_id} (${node.claim_key ?? node.ref_kind})`;
      for (const field of ['standing', 'voices', 'voice'] as const) {
        if (node[field] !== wanted[field]) violated(`wrong ${field}`, `${at}: ${node[field]}, the rules say ${wanted[field]}`);
      }
      const row = node.kind === 'claim' && believed(node.standing) && world.facts.get(node.ref_id)!;
      if (row && (row.knowledge_state !== node.standing || (row.retired_at !== null && row.retired_reason !== 'maintenance'))) violated('row', `${at}: the row says ${row.knowledge_state}`);
    }
  });
  for (const node of world.nodes()) {
    if (node.witness === null) continue;
    const { inputs } = world.map.supports.get(node.witness)!;
    if (inputs.some((id) => world.map.nodes.get(id)!.level >= node.level)) violated('level', `node ${node.node_id} could hold itself up`);
  }
  const [wrong] = world.rebuild();
  if (wrong) violated('rebuild', `node ${wrong.node.node_id}: ${wrong.node.standing}, rebuilt ${wrong.standing.standing}`);
  return world;
}

describe('belief engine', () => {
  it('agrees with the rules after every step, and with a rebuild from the sources', async () => {
    const seen = new Map<string, number>();
    const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
    await check<Life>({
      name: 'the belief engine agrees with the oracle',
      runs: 2_000,
      generate: genLife,
      shrink: shrinkLife,
      test: (life) => {
        const world = follow(life, engine);
        count('histories');
        if (hasLoop(world)) count('loops');
        for (const node of world.nodes()) if (node.kind !== 'source') count(node.standing);
      },
    });
    console.info(JSON.stringify(Object.fromEntries(seen)));
    expect(seen.get('loops')! / seen.get('histories')!).toBeGreaterThan(0.2);
  }, 600_000);

  it('never believes other words for a withdrawn stretch', async () => {
    let said = 0;
    await check({
      name: 'a withdrawn stretch stays withdrawn in any wording',
      runs: 1_000,
      generate: genRewording,
      shrink: () => [],
      test: ({ life, withdrawn, again }) => {
        const world = new World(engine, life.turns);
        const operator = { id: 'operator', voice: 'operator' } as const;
        const rewordings = again.filter(({ which, piece }) => crosses(piece, withdrawn[which].piece));
        for (let i = 0; i <= life.steps.length; i += 1) {
          withdrawn.forEach(({ turn, piece, at }, which) => {
            if (at !== i) return;
            // The first wording is heard before the stretch is withdrawn, so its row is older than the ruling.
            const first = rewordings.find((words) => words.which === which);
            if (first) world.say(turn, first.claim, first);
            world.rule(operator, 'withdraw', world.stretch(turn, piece));
          });
          if (i < life.steps.length) world.take(life.steps[i]);
        }
        for (const { which, piece, claim, scope } of rewordings) {
          const { row } = world.say(withdrawn[which].turn, claim, { piece, scope });
          said += 1;
          if (row!.retired_at === null) violated('believed', row!.fact);
        }
      },
    });
    console.info(`${said} rewordings`);
    expect(said).toBeGreaterThan(0);
  }, 600_000);

  it('adopting rows that no program wrote changes none of them, but conclusions of this version from what does not stand', async () => {
    await check<Extract<Step, { op: 'adopt' }>['rows']>({
      name: 'adoption changes nothing',
      runs: 1_000,
      generate: (rng) => Array.from({ length: 1 + rng.int(20) }, () => ({
        claim: rng.int(8),
        state: (['trusted', 'provisional', 'candidate', 'disputed', 'superseded'] as const)[rng.int(5)],
        retired: rng.chance(0.3),
        premise: rng.chance(0.5),
        ours: rng.chance(0.5),
      })),
      shrink: dropStretches,
      test: (rows) => {
        const world = new World(engine);
        const adopted = world.adopt(rows);
        const stands: boolean[] = [];
        rows.forEach(({ state, retired, premise, ours }, i) => {
          const under = premise && i > 0 ? rows[i - 1] : null;
          const wasBelieved = (row: typeof under) => row !== null && !row.retired && believed(row.state);
          const isWeak = wasBelieved(under) && under!.state === 'candidate' && state !== 'candidate';
          const falls = under !== null && !stands[i - 1] && !isWeak && (ours || wasBelieved(under));
          stands.push(!retired && believed(state) && !falls);
          const now = world.facts.get(adopted[i].id)!;
          // A dispute lasts, and what was put away stays so. 5.1.0 also retired what it superseded.
          const goes = falls && (state === 'superseded' || (!retired && state !== 'disputed'));
          if (goes ? now.retired_at === null : now !== adopted[i]) violated('changed', JSON.stringify([i, adopted[i], now]));
        });
        if (world.rebuild().length > 0) violated('rebuild', 'differs');
      },
    });
  }, 600_000);

  it('gives the same standings in whatever order the statements are read', async () => {
    const reading = (life: Life, order: Step[]) => {
      const world = new World(engine, life.turns);
      world.now += 100;
      for (const step of order) world.take(step);
      return world.nodes().filter((node) => node.kind === 'claim').map((node) => `${node.system_id} ${node.workspace_id} ${node.claim_key} ${node.standing} ${node.voices}`).sort().join('\n');
    };
    await check<Life>({
      name: 'the order of reading does not matter',
      runs: 300,
      generate: (rng) => {
        const life = genLife(rng);
        // One stretch says one thing here. Which of two readings of the same words came first is not in the words.
        const read = new Map(life.steps.flatMap((step) => (step.op === 'say' && step.role !== 'echo' && step.piece < 2 ? [[`${step.turn} ${step.piece}`, step]] : [])));
        return { ...life, steps: [...read.values()] };
      },
      shrink: shrinkLife,
      test: (life) => {
        const rng = createRng(life.steps.length);
        const shuffled = life.steps.map((step) => [rng.next(), step] as const).sort((a, b) => a[0] - b[0]).map(([, step]) => step);
        if (reading(life, shuffled) !== reading(life, life.steps)) violated('order', reading(life, shuffled));
      },
    });
  }, 600_000);
});

/** Each of these was a real mistake in one of the prototypes, or is one that is easy to make. */
const FAULTS: Record<string, Fault[]> = {
  'no level check': [['graph', ' && this.levelOver(s) <= level', '']],
  'inputs counted like references': [['stand', 'derived.push(support);', 'derived.push(...support.inputs.map((id) => ({ ...support, inputs: [id] })));']],
  'a ruling compared with the age of the claim, not of the words': [['stand', '      covers(ruling, node) &&\n', '      covers(ruling, node) &&\n      Number(node.event_id) < Number(ruling.event_id) &&\n']],
  'a ruling applied but not stored': [['commit', 'rulings: rulings.map(', 'rulings: rulings.slice(rulings.length).map(']],
  'derivations with a shared input merged': [['stand', 'derived.push(support);', "{\n        const twin = derived.findIndex((d) => d.inputs.some((id) => support.inputs.includes(id)));\n        if (twin < 0) derived.push(support);\n        else derived[twin] = { ...support, inputs: [...derived[twin].inputs, ...support.inputs] };\n      }"]],
  'denials ignored': [['stand', "if (support.role !== 'for' && support.role !== 'against') continue;", "if (support.role !== 'for') continue;"]],
  'the old standing read': [['graph', '        rank(voice),\n      ),\n      voice,', "        rank(voice),\n      ),\n      ...(voice && node.standing === 'trusted' && { standing: 'trusted' as const }),\n      voice,"]],
  'the whole sentence withdrawn': [['stand', 'return whole || (node.start_offset < end && start < node.end_offset);', 'return true;']],
  "a model's ruling applied to a person's claim": [['stand', 'word.rank > rank(ruling.by_voice) &&\n', 'false &&\n']],
  'copies of a document counted twice': [
    ['stand', '${first.voice}:${first.origin}', '${first.voice}:${first.ref_id}'],
    ['stand', 'origin: first.origin,', 'origin: String(first.ref_id),'],
  ],
  'one of several rows is told': [['admit', '[live, free', '[live.slice(-1), free']],
  'a denial reaches the latest row only': [['admit', 'return { rows: all };', 'return { rows: all.slice(-1) };']],
  'heard before by a caller of another voice': [['admit', "'origin', 'voice', 'stance'", "'origin', 'stance'"]],
  'heard before in another stance': [['admit', "'voice', 'stance'] as const", "'voice'] as const"]],
  'heard before at another time': [['admit', 'node.said_at === fields.said_at && (saidAt !== null || node.event_id === draft.event)', 'true']],
  'said twice in one second and heard once': [['admit', '(saidAt !== null || node.event_id === draft.event)', 'true']],
  'hidden premises dropped at adoption': [['adopt', 'isOurs || believed(premise.standing)', 'believed(premise.standing)']],
  'premises dropped at adoption': [['adopt', '[source.node_id, ...holding.map((node) => node.node_id)]', '[source.node_id]']],
  'a row that was put away stays away': [['admit', "if (role === 'for') draft.told", 'if (false) draft.told']],
  'a new row starts without what was said': [['admit', '  yield* carryOver(draft, all, made);\n', '']],
  'an adopted row starts without what was said': [['adopt', "    yield* carryOver(draft, twins, claim, claim.standing === 'rejected');\n", '']],
};

describe('planted faults', () => {
  it.each(Object.keys(FAULTS))('within 200 histories the oracle catches: %s', { timeout: 60_000 }, async (name) => {
    const faulty = await broken<Engine>(['adopt', 'admit', 'commit', 'graph', 'map-store', 'rule'], FAULTS[name]);
    // Fixed unless asked, as in the kit: a rare miss on a new seed says nothing about a change.
    const first = Number(process.env.PROPERTY_SEED) || 1;
    const caught = Array.from({ length: 200 }, (_, i) => i).find((i) => {
      try {
        follow(genLife(createRng(first + i)), faulty);
        return false;
      } catch {
        return true;
      }
    });
    console.info(`${name}: seed ${first}, history ${caught === undefined ? 'none' : caught + 1}`);
    expect(caught).toBeDefined();
  });
});
