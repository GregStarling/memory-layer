/**
 * Agents that decide from the full history. These set the bar for the compiled
 * artifact, so each is meant to be as strong as it can reasonably be made.
 * Every reader is `(situation) => action | null`; null means a guess.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';


import { createRandom, describeDecision } from './worlds.mjs';

/** Outcomes that reveal the right action, with their time. */
function labelled(decisions) {
  const rows = [];
  for (const { situation, action, outcome, correction, at } of decisions) {
    if (correction) rows.push({ situation, label: correction, at });
    else if (outcome >= 0.5) rows.push({ situation, label: action, at });
  }
  return rows;
}

function encodeRows(rows, epochs = 10) {
  const attributes = [...new Set(rows.flatMap(({ situation }) => Object.keys(situation)))].sort();
  const actions = [...new Set(rows.map(({ label }) => label))].sort();
  const values = attributes.map(() => new Map());
  const latest = rows.reduce((max, { at }) => Math.max(max, at), 0) + 1;
  const width = attributes.length + 1;
  const table = new Int16Array(rows.length * width);
  const labels = new Uint8Array(rows.length);
  rows.forEach(({ situation, label, at }, r) => {
    attributes.forEach((name, c) => {
      const value = situation[name];
      if (value === undefined) return;
      if (!values[c].has(value)) values[c].set(value, values[c].size + 1);
      table[r * width + c] = values[c].get(value);
    });
    // Time is an attribute too, so a reader can learn that the rules changed.
    table[r * width + width - 1] = Math.floor((at / latest) * epochs);
    labels[r] = actions.indexOf(label);
  });
  const sizes = values.map((map) => map.size + 1).concat(epochs);
  const encode = (situation) => {
    const row = new Int16Array(width);
    // -1 marks a value never seen, distinct from 0, an absent attribute.
    attributes.forEach((name, c) => {
      const value = situation[name];
      row[c] = value === undefined ? 0 : (values[c].get(value) ?? -1);
    });
    row[width - 1] = epochs - 1;
    return row;
  };
  return { table, labels, actions, width, sizes, encode, count: rows.length };
}

/**
 * Bagged decision trees over every labelled record. Shallow trees that try few
 * columns score 0.2 lower here; do not weaken these defaults.
 */
export function createForestReader(decisions, { trees = 80, sample = 0.6, minLeaf = 2, seed = 1, columnsTried = 13, maxDepth = 40 } = {}) {
  const rng = createRandom(seed * 977 + 3);
  const data = encodeRows(labelled(decisions));
  const { table, labels, actions, width, sizes } = data;
  const k = actions.length;
  const gini = (counts, n) => {
    let sum = 0;
    for (const c of counts) sum += c * c;
    return n - sum / n;
  };
  const build = (ids, depth, banned) => {
    const counts = new Float64Array(k);
    for (const id of ids) counts[labels[id]] += 1;
    const impurity = gini(counts, ids.length);
    const node = { counts, column: -1, children: null };
    if (depth >= maxDepth || ids.length < 2 * minLeaf || impurity < 1e-9) return node;
    const columns = rng.shuffle([...Array(width).keys()].filter((c) => !banned.has(c))).slice(0, columnsTried);
    let bestGain = 1e-6;
    let best = null;
    for (const column of columns) {
      const table2 = new Float64Array(sizes[column] * k);
      for (const id of ids) table2[table[id * width + column] * k + labels[id]] += 1;
      for (let value = 0; value < sizes[column]; value += 1) {
        const inside = table2.subarray(value * k, value * k + k);
        let n = 0;
        for (const c of inside) n += c;
        if (n < minLeaf || ids.length - n < minLeaf) continue;
        const outside = counts.map((c, i) => c - inside[i]);
        const gain = impurity - gini(inside, n) - gini(outside, ids.length - n);
        if (gain > bestGain) {
          bestGain = gain;
          best = { column, value };
        }
      }
    }
    if (!best) return node;
    node.column = best.column;
    node.value = best.value;
    const yes = [];
    const no = [];
    for (const id of ids) (table[id * width + best.column] === best.value ? yes : no).push(id);
    node.children = [build(no, depth + 1, banned), build(yes, depth + 1, banned)];
    return node;
  };
  const forest = Array.from({ length: trees }, () => {
    const ids = [];
    for (let id = 0; id < data.count; id += 1) if (rng.chance(sample)) ids.push(id);
    return build(ids, 0, new Set());
  });
  return (situation) => {
    const row = data.encode(situation);
    const votes = new Float64Array(k);
    for (const tree of forest) {
      let node = tree;
      while (node.children) node = node.children[Number(row[node.column] === node.value)];
      let total = 0;
      for (const c of node.counts) total += c;
      node.counts.forEach((c, i) => (votes[i] += c / total));
    }
    return actions[votes.indexOf(Math.max(...votes))];
  };
}

/** Every attribute value votes for every action, fitted to every labelled record. */
export function createAdditiveReader(decisions, { passes = 6, seed = 1 } = {}) {
  const rng = createRandom(seed * 613 + 7);
  const rows = labelled(decisions);
  const latest = rows.reduce((max, { at }) => Math.max(max, at), 0) + 1;
  const data = encodeRows(rows);
  const { table, labels, actions, sizes } = data;
  const width = data.width - 1;
  const k = actions.length;
  const offsets = [];
  let total = 0;
  for (let c = 0; c < width; c += 1) {
    offsets.push(total);
    total += sizes[c] * k;
  }
  const weights = new Float64Array(total);
  const scores = new Float64Array(k);
  const score = (row, start) => {
    scores.fill(0);
    for (let c = 0; c < width; c += 1) {
      if (row[start + c] < 0) continue;
      const base = offsets[c] + row[start + c] * k;
      for (let a = 0; a < k; a += 1) scores[a] += weights[base + a];
    }
  };
  for (let pass = 0; pass < passes; pass += 1) {
    const rate = 0.08 / (1 + pass);
    for (const id of rng.shuffle([...Array(data.count).keys()])) {
      const start = id * data.width;
      score(table, start);
      const top = Math.max(...scores);
      let sum = 0;
      const p = scores.map((s) => {
        const e = Math.exp(s - top);
        sum += e;
        return e;
      });
      const recency = 0.25 + 0.75 * (rows[id].at / latest) ** 3;
      for (let c = 0; c < width; c += 1) {
        const base = offsets[c] + table[start + c] * k;
        for (let a = 0; a < k; a += 1) {
          weights[base + a] += rate * recency * (Number(labels[id] === a) - p[a] / sum);
        }
      }
    }
  }
  return (situation) => {
    score(data.encode(situation), 0);
    return actions[scores.indexOf(Math.max(...scores))];
  };
}

/** Nearest neighbours over every record, weighting attributes by how much they matter. */
export function createNeighbourReader(decisions, { neighbours = 20 } = {}) {
  const rows = labelled(decisions);
  const data = encodeRows(rows);
  const { table, labels, actions, sizes, count } = data;
  const width = data.width - 1;
  const k = actions.length;
  const entropy = (counts) => {
    let n = 0;
    for (const c of counts) n += c;
    let h = 0;
    for (const c of counts) if (c > 0) h -= (c / n) * Math.log2(c / n);
    return h * n;
  };
  const overall = new Float64Array(k);
  for (const label of labels) overall[label] += 1;
  const importance = Float64Array.from({ length: width }, (_, c) => {
    const cells = new Float64Array(sizes[c] * k);
    for (let r = 0; r < count; r += 1) cells[table[r * data.width + c] * k + labels[r]] += 1;
    let left = 0;
    for (let v = 0; v < sizes[c]; v += 1) left += entropy(cells.subarray(v * k, v * k + k));
    return Math.sqrt(Math.max(0, (entropy(overall) - left) / count));
  });
  const maximum = importance.reduce((a, b) => a + b, 0);
  return (situation) => {
    const row = data.encode(situation);
    const similarity = new Float64Array(count);
    for (let r = 0; r < count; r += 1) {
      let s = 0;
      for (let c = 0; c < width; c += 1) if (table[r * data.width + c] === row[c]) s += importance[c];
      similarity[r] = s;
    }
    const threshold = Float64Array.from(similarity).sort()[Math.max(0, count - neighbours)];
    const votes = new Float64Array(k);
    for (let r = 0; r < count; r += 1) {
      if (similarity[r] >= threshold) votes[labels[r]] += Math.exp((8 * (similarity[r] - maximum)) / maximum);
    }
    return actions[votes.indexOf(Math.max(...votes))];
  };
}

/** What an agent makes of the past episodes placed in front of it. */
export function voteOverEpisodes(episodes, situation) {
  const votes = new Map();
  for (const { situation: past, action, outcome, correction } of episodes) {
    let same = 0;
    for (const [a, v] of Object.entries(situation)) if (past[a] === v) same += 1;
    const weight = Math.exp(same - Object.keys(situation).length);
    const add = (name, amount) => votes.set(name, (votes.get(name) ?? 0) + amount);
    add(action, outcome >= 0.5 ? weight : -weight);
    if (correction) add(correction, weight);
  }
  let best = null;
  for (const [action, vote] of votes) if (vote > 0 && (!best || vote > best.vote)) best = { action, vote };
  return best?.action ?? null;
}

const withinBudget = (ranked, budget, countTokens) => {
  const chosen = [];
  let used = 0;
  for (const decision of ranked) {
    used += countTokens(describeDecision(decision)) + 1;
    if (used > budget) break;
    chosen.push(decision);
  }
  return chosen;
};

/** Agent B: embedding similarity over every episode, using memory-layer's local embeddings. */
export async function createVectorRetriever(decisions, { embed, budget, countTokens }) {
  const vectors = [];
  for (let at = 0; at < decisions.length; at += 2000) {
    vectors.push(...(await embed(decisions.slice(at, at + 2000).map(describeDecision))));
  }
  return async (situation) => {
    const [query] = await embed([describeDecision({ situation, action: '', outcome: 1 })]);
    const scored = vectors.map((vector, i) => {
      let dot = 0;
      for (let d = 0; d < vector.length; d += 1) dot += vector[d] * query[d];
      return { i, dot };
    });
    scored.sort((a, b) => b.dot - a.dot);
    return withinBudget(scored.slice(0, 400).map(({ i }) => decisions[i]), budget, countTokens);
  };
}

/**
 * memory-layer's own search over every episode stored as a turn.
 */
export function createMemoryLayerRetriever(decisions, { createSQLiteAdapter, budget, countTokens }) {
  const directory = mkdtempSync(join(tmpdir(), 'experience-'));
  const file = join(directory, 'history.db');
  const adapter = createSQLiteAdapter(file);
  const scope = { tenant_id: 'eval', system_id: 'experience', scope_id: 'career' };
  const byId = new Map();
  for (let at = 0; at < decisions.length; at += 5000) {
    const batch = decisions.slice(at, at + 5000);
    const turns = adapter.insertTurns(
      batch.map((decision) => ({
        ...scope,
        session_id: decision.source,
        actor: 'veteran',
        role: 'assistant',
        content: describeDecision(decision),
      })),
    );
    turns.forEach((turn, i) => byId.set(turn.id, batch[i]));
  }
  return {
    retrieve(situation) {
      const query = Object.entries(situation).flat().join(' ');
      const found = adapter.searchTurns(scope, query, { limit: 400, activeOnly: false });
      return withinBudget(found.map(({ item }) => byId.get(item.id)), budget, countTokens);
    },
    close() {
      adapter.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
