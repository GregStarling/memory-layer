/**
 * Synthetic worlds with invented vocabulary, and careers lived inside them.
 *
 * Only `liveCareer` output may reach a compiler or a baseline. The world object
 * holds the answers; `makeTests` holds the final questions.
 */

export function createRandom(seed) {
  let state = (seed ^ 0x9e3779b9) >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return {
    next,
    int,
    chance: (p) => next() < p,
    pick: (list) => list[int(list.length)],
    shuffle(list) {
      const copy = [...list];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = int(i + 1);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    },
    weighted(weights) {
      let total = 0;
      for (const w of weights) total += w;
      let at = next() * total;
      for (let i = 0; i < weights.length; i += 1) {
        at -= weights[i];
        if (at < 0) return i;
      }
      return weights.length - 1;
    },
  };
}

function createVocabulary(random) {
  const onsets = ['b', 'd', 'f', 'g', 'k', 'l', 'm', 'n', 'p', 'r', 's', 't', 'v', 'z', 'br', 'dr', 'kl', 'pl', 'sk', 'tr'];
  const vowels = ['a', 'e', 'i', 'o', 'u'];
  const codas = ['b', 'd', 'g', 'k', 'l', 'm', 'n', 'p', 'r', 't', 'x', 'z'];
  const used = new Set();
  return () => {
    for (;;) {
      const word =
        random.pick(onsets) + random.pick(vowels) + random.pick(codas) + random.pick(vowels) + random.pick(codas);
      if (!used.has(word)) {
        used.add(word);
        return word;
      }
    }
  };
}

const holds = (when, situation) => when.every(([attribute, value]) => situation[attribute] === value);
export const situationKey = (situation) =>
  Object.keys(situation).sort().map((key) => `${key}=${situation[key]}`).join('|');

/**
 * kind 'rules':    prioritised rules with exceptions to exceptions.
 * kind 'additive': every attribute value votes; no short rule is exactly right.
 */
export function createWorld(seed, { kind = 'rules', ruleCount = 40, flipShare = 0.15 } = {}) {
  const random = createRandom(seed * 7919 + 17);
  const word = createVocabulary(random);
  const shared = Array.from({ length: 10 }, () => ({
    name: word(),
    values: Array.from({ length: 4 }, word),
  }));
  const familyAttribute = word();
  const actions = Array.from({ length: 6 }, word);
  const families = Array.from({ length: 12 }, (_, index) => ({
    name: word(),
    heldOut: index >= 9,
    own: { name: word(), values: Array.from({ length: 3 }, word) },
    // Families differ in which circumstances are common.
    weights: shared.map(({ values }) => values.map(() => 0.25 + random.next() ** 2 * 2)),
  }));
  const [base, decoy, ...rest] = shared;
  const usable = [base, ...rest];
  const incidentValue = word();
  const other = (action) => random.pick(actions.filter((candidate) => candidate !== action));

  const rules = [];
  if (kind === 'rules') {
    const baseActions = random.shuffle(actions);
    base.values.forEach((value, i) => rules.push({ when: [[base.name, value]], action: baseActions[i] }));
    const extend = (parent) => {
      const free = usable.filter(({ name }) => !parent.when.some(([attribute]) => attribute === name));
      const { name, values } = random.pick(free);
      return { when: [...parent.when, [name, random.pick(values)]], action: other(parent.action) };
    };
    const keys = new Set();
    let byDepth = [[], [...rules], [], []];
    while (rules.length < ruleCount) {
      const roll = random.next();
      const parentDepth = roll < 0.6 || byDepth[2].length === 0 ? 1 : 2;
      let rule;
      if (parentDepth === 1 && random.chance(0.5)) {
        // A broad rule unrelated to the base attribute.
        const [x, y] = random.shuffle(rest).slice(0, 2);
        rule = { when: [[x.name, random.pick(x.values)], [y.name, random.pick(y.values)]], action: random.pick(actions) };
      } else {
        rule = extend(random.pick(byDepth[parentDepth]));
      }
      const key = JSON.stringify([...rule.when].sort());
      if (keys.has(key)) continue;
      keys.add(key);
      rules.push(rule);
      byDepth[rule.when.length].push(rule);
    }
    // More specific rules take priority.
    rules.sort((a, b) => a.when.length - b.when.length);
    for (const family of families) {
      rules.push({ when: [[family.own.name, family.own.values[0]]], action: random.pick(actions), family: family.name });
    }
    const flippable = rules.slice(4, ruleCount);
    for (const rule of random.shuffle(flippable).slice(0, Math.round(flippable.length * flipShare))) {
      rule.later = other(rule.action);
    }
  }
  const votes = new Map();
  if (kind === 'additive') {
    for (const { name, values } of usable) {
      for (const value of values) {
        votes.set(`${name}=${value}`, actions.map(() => random.next() ** 2 * 2 - 0.6));
      }
    }
  }

  const governing = (situation) => {
    for (let i = rules.length - 1; i >= 0; i -= 1) if (holds(rules[i].when, situation)) return rules[i];
    return null;
  };
  return {
    seed,
    kind,
    actions,
    shared,
    base,
    decoy,
    families,
    familyAttribute,
    incidentValue,
    incidentAttribute: rest[0].name,
    rules,
    governing,
    /** The right action. `era` is 'early' or 'late'. */
    answer(situation, era = 'late') {
      if (kind === 'additive') {
        const totals = actions.map(() => 0);
        for (const { name } of usable) {
          votes.get(`${name}=${situation[name]}`)?.forEach((vote, i) => (totals[i] += vote));
        }
        return actions[totals.indexOf(Math.max(...totals))];
      }
      const rule = governing(situation);
      return era === 'late' && rule.later ? rule.later : rule.action;
    },
    /** `decoyLink` is how often the irrelevant attribute tracks the base attribute. */
    situation(rng, family, decoyLink) {
      const situation = { [familyAttribute]: family.name };
      shared.forEach(({ name, values }, i) => (situation[name] = values[rng.weighted(family.weights[i])]));
      if (rng.chance(decoyLink)) {
        situation[decoy.name] = decoy.values[base.values.indexOf(situation[base.name])];
      }
      situation[family.own.name] = rng.pick(family.own.values);
      return situation;
    },
  };
}

/** Learns a weight per attribute value and action, like a person forming habits. */
function createHabitLearner(world, rng, { rate = 0.12, explore = 0.12 } = {}) {
  const weights = new Map();
  const rowOf = (key) => {
    let row = weights.get(key);
    if (!row) weights.set(key, (row = new Float64Array(world.actions.length)));
    return row;
  };
  const rowsOf = (situation) => Object.entries(situation).map(([a, v]) => rowOf(`${a}=${v}`));
  const scores = (rows) => world.actions.map((_, i) => rows.reduce((sum, row) => sum + row[i], -1));
  const learn = (rows, action, outcome) => {
    const p = 1 / (1 + Math.exp(-scores(rows)[action]));
    for (const row of rows) row[action] += rate * (outcome - p);
  };
  return {
    choose(situation) {
      if (rng.chance(explore)) return rng.pick(world.actions);
      const all = scores(rowsOf(situation));
      return world.actions[all.indexOf(Math.max(...all))];
    },
    learn(situation, action, outcome, correction) {
      const rows = rowsOf(situation);
      learn(rows, world.actions.indexOf(action), outcome);
      if (correction) learn(rows, world.actions.indexOf(correction), 1);
    },
  };
}

/** Remembers what worked per pair of attribute values. Learns unevenly and explores more. */
function createCaseLearner(world, rng, { explore = 0.25 } = {}) {
  const cases = new Map();
  const names = world.shared.map(({ name }) => name);
  const pairs = names.flatMap((a, i) => names.slice(i + 1).map((b) => [a, b])).filter((_, i) => i % 3 === 0);
  const rowsOf = (situation) =>
    pairs.map(([a, b]) => {
      const key = `${a}=${situation[a]}|${b}=${situation[b]}`;
      let row = cases.get(key);
      if (!row) cases.set(key, (row = world.actions.map(() => ({ n: 1, s: 0.3 }))));
      return row;
    });
  return {
    choose(situation) {
      if (rng.chance(explore)) return rng.pick(world.actions);
      const rows = rowsOf(situation);
      const all = world.actions.map((_, i) => rows.reduce((sum, row) => sum + row[i].s / row[i].n, 0));
      return world.actions[all.indexOf(Math.max(...all))];
    },
    learn(situation, action, outcome, correction) {
      for (const row of rowsOf(situation)) {
        const update = (name, value) => {
          const cell = row[world.actions.indexOf(name)];
          cell.n = cell.n * 0.999 + 1;
          cell.s = cell.s * 0.999 + value;
        };
        update(action, outcome);
        if (correction) update(correction, 1);
      }
    },
  };
}

export const BAD_DAY = 'day-0700';

/**
 * One simulated working life. On one bad day the feedback is wrong and a value
 * never seen before or since appears in every situation: the only evidence about
 * it says a wrong action works.
 */
export function liveCareer(world, {
  length = 100_000, seed = 1, learner = 'habit', agent = 'veteran', perDay = 100, noise = 0.08,
  correctionRate = 0.3, flipAt = 0.62, badDay = BAD_DAY, from = 0, to = length, advise = null,
  families = null,
} = {}) {
  const rng = createRandom(world.seed * 104729 + seed * 31 + (learner === 'habit' ? 0 : 5) + from * 13);
  const mind = (learner === 'habit' ? createHabitLearner : createCaseLearner)(world, rng);
  const known = families ?? world.families.filter((family) => !family.heldOut);
  // The same wrong belief whichever part of the career is being lived.
  const badAction = world.actions[createRandom(world.seed * 31337).int(world.actions.length)];
  const decisions = [];
  const progress = [];
  let recent = 0;
  for (let at = from; at < to; at += 1) {
    const day = `day-${String(Math.floor(at / perDay)).padStart(4, '0')}`;
    const bad = day === badDay;
    const era = at < length * flipAt ? 'early' : 'late';
    const situation = world.situation(rng, rng.pick(known), 0.85);
    if (bad) situation[world.incidentAttribute] = world.incidentValue;
    const right = world.answer(situation, era);
    // An heir follows its inheritance, but tries something else now and then.
    const advice = advise && !rng.chance(0.15) ? advise(situation) : null;
    const action = bad && rng.chance(0.7) ? badAction : (advice ?? mind.choose(situation));
    const truth = bad ? action === badAction : action === right;
    const outcome = Number(rng.chance(noise) ? !truth : truth);
    const correction = !bad && outcome === 0 && right !== action && rng.chance(correctionRate) ? right : undefined;
    mind.learn(situation, action, outcome, correction);
    decisions.push({
      kind: 'lived',
      id: `${agent}-${String(at).padStart(6, '0')}`,
      source: `${agent}/${day}`,
      at,
      situation,
      action,
      outcome,
      ...(correction ? { correction } : {}),
    });
    recent += Number(action === right);
    if ((at + 1) % (length / 10) === 0) {
      progress.push(Number((recent / (length / 10)).toFixed(3)));
      recent = 0;
    }
  }
  return { decisions, progress, badSource: `${agent}/${badDay}`, badAction };
}

/** Final questions. Generated from their own random stream, never from the career's. */
export function makeTests(world, { career = [], perSplit = 600 } = {}) {
  const rng = createRandom(world.seed * 15485863 + 99);
  const lived = new Set(career.map(({ situation }) => situationKey(situation)));
  const known = world.families.filter((family) => !family.heldOut);
  const heldOut = world.families.filter((family) => family.heldOut);
  const collect = (families, decoyLink, accept = () => true, adjust = (s) => s) => {
    const cases = [];
    for (let tries = 0; cases.length < perSplit && tries < perSplit * 400; tries += 1) {
      const situation = adjust(world.situation(rng, rng.pick(families), decoyLink));
      if (lived.has(situationKey(situation)) || !accept(situation)) continue;
      cases.push({ situation, answer: world.answer(situation) });
    }
    return cases;
  };
  const isException = (s) => {
    const rule = world.governing(s);
    return rule !== null && rule.when.length === 3;
  };
  const splits = {
    unseen: collect(known, 0),
    heldOut: collect(heldOut, 0),
  };
  if (world.kind === 'rules') {
    splits.exceptions = collect(heldOut, 0, isException);
    splits.reversed = collect(heldOut, 0, (s) => world.governing(s)?.later !== undefined);
    splits.incident = collect(known, 0, () => true, (s) => ({ ...s, [world.incidentAttribute]: world.incidentValue }));
  }
  return splits;
}

export function describeDecision({ situation, action, outcome, correction }) {
  const facts = Object.entries(situation).map(([a, v]) => `${a}=${v}`).join(' ');
  return `${facts} chose ${action} ${outcome >= 0.5 ? 'worked' : 'failed'}${correction ? ` should be ${correction}` : ''}`;
}
