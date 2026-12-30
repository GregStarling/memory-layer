#!/usr/bin/env node
// node benchmarks/scale/compare.mjs before.json after.json [--fail-on-changed]
// Flags three things: answers that changed, work that changed or vanished, and new failures.
import fs from 'node:fs';

const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (files.length !== 2) { console.error('usage: compare.mjs before.json after.json [--fail-on-changed]'); process.exit(2); }
const [before, after] = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));

const COSTS = [['mean_tokens', 'tokens'], ['mean_statements', 'statements'], ['mean_rows', 'rows returned'], ['mean_scanned', 'rows scanned'],
  ['mean_steps', 'VM steps'], ['mean_bytesWritten', 'bytes written'], ['diskGrowthBytes', 'disk growth bytes']];

const num = (v) => (v === null || v === undefined ? '-' : v >= 100 ? String(Math.round(v)) : String(Math.round(v * 100) / 100));
const ratio = (a, b) => (a > 0 && b > 0 ? (a === b ? 'same' : b >= a ? `${(b / a).toFixed(2)}x more` : `${(a / b).toFixed(2)}x less`) : '-');
const table = (header, rows) => {
  console.log(`| ${header.join(' | ')} |\n|${header.map(() => '---').join('|')}|`);
  for (const row of rows) console.log(`| ${row.join(' | ')} |`);
};

console.log(`Before: ${before.label} (${before.startedAt})\nAfter:  ${after.label} (${after.startedAt})`);
for (const key of ['seed', 'generatorVersion']) {
  if (before[key] !== after[key]) console.log(`WARNING: ${key} differs, the data sets are not the same`);
}
if ((before.mode ?? 'timings') !== (after.mode ?? 'timings')) console.log('WARNING: one run counts work and the other times it, only answers are comparable');

const answersFlagged = [];
const workFlagged = [];
const failuresFlagged = [];

const measured = (s) => s.status === 'ok' || s.status === 'partial_errors';
const failedShare = (s) => (s.errors?.count ?? 0) / Math.max(1, (s.errors?.count ?? 0) + (s.n ?? 0));
const cell = (s) => {
  if (!measured(s)) return s.status.toUpperCase();
  return s.errors ? `${num(s.p50)} (${s.errors.count} FAILED, ${s.n} ok)` : num(s.p50);
};

/** Means over the samples both runs took; anything that differs there is different work. */
function series(x, y, key) {
  const [p, q] = [x, y].map((s) => s?.series?.[key]?.split(',').map(Number));
  if (!p && !q) return null;
  const n = Math.min(p?.length ?? 0, q?.length ?? 0);
  if (!n) return { n, before: p ? p.reduce((a, b) => a + b, 0) / p.length : undefined, after: q ? q.reduce((a, b) => a + b, 0) / q.length : undefined, different: n };
  const mean = (list) => list.slice(0, n).reduce((a, b) => a + b, 0) / n;
  return { n, before: mean(p), after: mean(q), different: p.slice(0, n).filter((v, i) => v !== q[i]).length };
}

const sizes = [...new Set([...Object.keys(before.sizes), ...Object.keys(after.sizes)])].sort((a, b) => a - b);
for (const size of sizes) {
  const a = before.sizes[size];
  const b = after.sizes[size];
  console.log(`\n## ${size} facts\n`);
  if (!a || !b || a.failed || b.failed) {
    console.log(`not comparable: before=${a?.failed ?? (a ? 'ok' : 'absent')} after=${b?.failed ?? (b ? 'ok' : 'absent')}`);
    if (a && !a.failed) failuresFlagged.push(`${size}: measured before, ${b?.failed ?? 'absent'} now`);
    continue;
  }
  if (JSON.stringify(a.counts) !== JSON.stringify(b.counts)) console.log('WARNING: generated row counts differ\n');
  const differs = [a.dataDigest !== b.dataDigest && 'life',
    ...Object.entries(b.datasets ?? {}).map(([name, set]) => a.datasets?.[name] && a.datasets[name].dataDigest !== set.dataDigest && name)].filter(Boolean);
  if (differs.length) console.log(`WARNING: the generated data differs (${differs.join(', ')}), so answers and tokens may differ for that reason (rerun the new build with --data-dist <old build>)\n`);

  const rows = [];
  const work = [];
  for (const op of [...new Set([...Object.keys(a.ops), ...Object.keys(b.ops)])]) {
    const x = a.ops[op] ?? { status: 'absent' };
    const y = b.ops[op] ?? { status: 'absent' };
    const comparable = measured(x) && measured(y) && !x.errors && !y.errors;
    rows.push([op, cell(x), cell(y), comparable ? ratio(x.p50, y.p50) : 'not comparable', `${num(x.p95)} / ${num(y.p95)}`, `${num(x.p99)} / ${num(y.p99)}`,
      `${x.n ?? 0} / ${y.n ?? 0}`, `${num(x.maxRssBytes / 1e6 || null)} / ${num(y.maxRssBytes / 1e6 || null)}`, `${num(x.load?.[0])} / ${num(y.load?.[0])}`]);

    if (measured(x) && (!measured(y) || failedShare(y) > failedShare(x))) {
      failuresFlagged.push(`${size} ${op}: ${x.status} (${x.errors?.count ?? 0} errors) -> ${y.status} (${y.errors?.count ?? 0} errors${y.errors ? `, first: ${y.errors.first}` : ''})`);
    }
    if (!measured(x)) continue;
    for (const key of ['tokens', 'results', 'extracted']) {
      const found = series(x, y, key);
      if (!found) continue;
      const flag = found.different > 0 || found.n === 0;
      if (flag) workFlagged.push(`${size} ${op}: ${key} mean ${num(found.before)} -> ${num(found.after)} (${found.different} of ${found.n} shared samples differ)`);
      work.push([`${op} ${key} (mean of ${found.n} shared samples)`, num(found.before), num(found.after), flag ? 'CHANGED' : 'same']);
    }
    if (x.report) {
      for (const key of [...new Set([...Object.keys(x.report), ...Object.keys(y.report ?? {})])]) {
        const flag = x.report[key] !== y.report?.[key];
        if (flag) workFlagged.push(`${size} ${op}: report ${key} ${x.report[key]} -> ${y.report?.[key] ?? 'absent'}`);
        work.push([`${op} report ${key}`, num(x.report[key]), num(y.report?.[key]), flag ? 'CHANGED' : 'same']);
      }
    }
  }
  if (before.mode !== 'counts' || after.mode !== 'counts') table(['operation', 'before p50 ms', 'after p50 ms', 'p50 time', 'p95 b/a', 'p99 b/a', 'n b/a', 'peak RSS MB b/a', '1-min load b/a'], rows);
  console.log('');
  table(['work done and returned', 'before', 'after', ''], work);
  console.log('');
  // What an operation costs beside time. Expected to move between versions, so shown and not flagged.
  const costs = [];
  for (const op of Object.keys(b.ops)) {
    for (const [key, name] of COSTS) {
      const [p, q] = [a.ops[op]?.[key], b.ops[op][key]];
      if (p || q) costs.push([`${op} ${name}`, num(p), num(q), ratio(p, q)]);
    }
  }
  table(['cost per operation', 'before', 'after', 'change'], costs);
  console.log('');
  const sectionsBefore = a.ops.get_context?.sectionTokens ?? {};
  const sectionsAfter = b.ops.get_context?.sectionTokens ?? {};
  table(['figure', 'before', 'after', 'change'], [
    ['database bytes', a.databaseBytes, b.databaseBytes, ratio(a.databaseBytes, b.databaseBytes)],
    ['bytes per fact', a.bytesPerFact, b.bytesPerFact, ratio(a.bytesPerFact, b.bytesPerFact)],
    ['get_context tokens (mean)', num(a.ops.get_context?.mean_tokens), num(b.ops.get_context?.mean_tokens), ratio(a.ops.get_context?.mean_tokens, b.ops.get_context?.mean_tokens)],
    ...[...new Set([...Object.keys(sectionsBefore), ...Object.keys(sectionsAfter)])].map((name) => [`get_context tokens: ${name}`,
      num(sectionsBefore[name]), num(sectionsAfter[name]), ratio(sectionsBefore[name], sectionsAfter[name])]),
  ]);

  const lines = [];
  const ids = [...new Set([...Object.keys(a.fingerprints), ...Object.keys(b.fingerprints)])];
  let same = 0;
  for (const id of ids) {
    const x = a.fingerprints[id];
    const y = b.fingerprints[id];
    if (x?.ok && y?.ok) {
      if (x.hash === y.hash) same += 1;
      else {
        const [p, q] = [JSON.stringify(x.ids), JSON.stringify(y.ids)];
        let at = 0;
        while (at < p.length && p[at] === q[at]) at += 1;
        const from = Math.max(0, at - 40);
        const where = p !== q ? `ids ...${p.slice(from, from + 100)} -> ...${q.slice(from, from + 100)}`
          : x.text !== y.text ? 'same ids, different text' : 'ids differ beyond the stored ones';
        lines.push(`CHANGED ${id}: ${where}`);
        answersFlagged.push(`${size} ${id}`);
      }
    } else if (x?.ok) { answersFlagged.push(`${size} ${id}`); lines.push(`LOST ${id}: answered before, now ${y?.error ?? 'absent'}`); }
    else lines.push(`NOT COMPARABLE ${id}: before ${x?.error ?? 'absent'}; after ${y?.ok ? 'answers' : (y?.error ?? 'absent')}`);
  }
  console.log(`\nAnswers: ${same}/${ids.length} identical.`);
  for (const line of lines) console.log(`- ${line}`);
}

console.log('');
for (const [title, list] of [['New failures', failuresFlagged], ['Changed work', workFlagged]]) {
  if (!list.length) continue;
  console.log(`${title}:`);
  for (const line of list) console.log(`- ${line}`);
}
console.log(answersFlagged.length ? `${answersFlagged.length} answer(s) changed or lost.` : 'No comparable answer changed.');
const flagged = answersFlagged.length + workFlagged.length + failuresFlagged.length;
console.log(flagged ? `FLAGGED: ${answersFlagged.length} answers, ${workFlagged.length} work, ${failuresFlagged.length} failures.` : 'Nothing flagged.');
if (flagged && process.argv.includes('--fail-on-changed')) process.exit(1);
