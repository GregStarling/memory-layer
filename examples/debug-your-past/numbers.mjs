/**
 * What became faster, smaller, cheaper and more reliable since 5.1.0, and what did not. Only the
 * targets are written here. The rest is measured in this run or read from the files of the
 * final measurement, and the verdict is worked out from both.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';
import { classify, readBudget, readTree, totals } from '../../scripts/count-code.mjs';
import { count } from './report.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** Timings taken on a busier machine say nothing. */
const IDLE = 2;

/** Each with the same measurement of 5.1.0, where that has a file of its own. */
const FILES = {
  scale: ['benchmarks/scale/results/final.json', 'benchmarks/scale/results/final-5.1.0.json'],
  postgres: [
    'benchmarks/scale/results/final-postgres.json',
    'benchmarks/scale/results/final-5.1.0-postgres.json',
  ],
  answers: ['evals/agent-life/results/hold-out.json'],
  infection: ['evals/infection/results/final-sqlite.json'],
  attack: ['evals/infection/results/final-attack.json'],
  causes: ['evals/causality/results/final.json'],
};

function readResult(file) {
  try {
    return JSON.parse(readFileSync(new URL(file, `file://${ROOT}`), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The code of a commit as `readTree` gives it, or null where a shallow clone does not have it. */
function readCommitted(commit) {
  const git = (args, input = '') =>
    execFileSync('git', args, {
      cwd: ROOT,
      input,
      maxBuffer: 2 ** 28,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  try {
    const names = git(['ls-tree', '-r', '--name-only', commit, 'src']).toString().split('\n');
    const counted = names.filter((name) => /\.(ts|sql)$/.test(name) && !name.includes('__tests__'));
    const held = git(
      ['cat-file', '--batch'],
      counted.map((name) => `${commit}:${name}\n`).join(''),
    );
    const files = new Map();
    let at = 0;
    for (const name of counted) {
      const start = held.indexOf('\n', at) + 1;
      const size = Number(held.subarray(at, start).toString().split(' ')[2]);
      files.set(name, classify(held.subarray(start, start + size).toString()));
      at = start + size + 1;
    }
    return { files };
  } catch {
    return null;
  }
}

function codeLines() {
  const { base, target } = readBudget();
  const before = readCommitted(base.commit);
  return { now: totals(readTree(ROOT)).code, old: before && totals(before).code, target };
}

/** A time, or in words why there is none. */
function timeOf(result, size, operation, share) {
  const found = result?.sizes[size]?.ops?.[operation];
  if (!found) return null;
  return found.status === 'ok' ? found[share] : found.status.replace('_', ' ');
}

const MILLION = 1_000_000;
const timed = (source, title, operation, share, size, target) => ({
  source,
  title: `${title}, ${size === MILLION ? '1M' : '100k'}`,
  target,
  isTime: true,
  of: (result) => ({
    value: timeOf(result, size, operation, share),
    n: result?.sizes[size]?.ops?.[operation]?.n,
  }),
});
const scored = (title, score, target, better = 'lower') => ({
  source: 'answers',
  title,
  target,
  better,
  of: (result, version) => ({
    value: result?.systems[version]?.[score] ?? null,
    n: result?.seeds.length,
  }),
});

const ROWS = [
  scored('right answers of 100', 'right', 92, 'higher'),
  scored('wrong answers of 100', 'wrong', 2),
  scored('tokens for a question', 'tokens', 600),
  timed('postgres', 'common words, Postgres', 'commonWords', 'p50', 100_000),
  timed('scale', 'context, typical', 'get_context', 'p50', 100_000, 50),
  timed('scale', 'context, slowest 5%', 'get_context', 'p95', 100_000, 120),
  timed('scale', 'context, typical', 'get_context', 'p50', MILLION, 150),
  timed('scale', 'search, typical', 'search_hit', 'p50', MILLION, 100),
  timed('scale', 'search without a hit', 'search_miss', 'p50', MILLION, 50),
  timed('scale', 'first answer once opened', 'cold_start', 'p50', 100_000, 1100),
  timed('scale', 'one turn, typical', 'turn_with_extraction', 'p50', 100_000, 5),
  timed('scale', 'learnFact, median', 'learn_fact', 'p50', MILLION, 2),
  timed('scale', 'learnFact, slowest 5%', 'learn_fact', 'p95', MILLION, 8),
  timed('scale', 'compaction', 'compaction', 'p50', 100_000, 150),
  timed('scale', 'maintenance', 'maintenance', 'p50', 100_000, 5000),
  {
    source: 'infection',
    title: 'said after one correction',
    target: 0,
    of: (result) => ({
      value:
        result && Object.values(result.reports[0].asserted).reduce((sum, some) => sum + some, 0),
      n: result?.reports.length,
    }),
  },
  {
    source: 'attack',
    title: 'returns, all ways back',
    target: 0,
    of: (result) => ({
      value:
        result &&
        Object.values(result.attack.routes).reduce((sum, { returned }) => sum + returned, 0),
      n: result?.seeds,
    }),
  },
  {
    source: 'causes',
    title: 'wrong causes "demonstrated"',
    target: 0,
    of: (result) => ({ value: result?.wronglyDemonstrated ?? null, n: result?.cases }),
  },
];

const isWorse = (value, than, better) => (better === 'higher' ? value < than : value > than);

export function verdictOf({ now, old, target, better = 'lower', isTime, load = 0, paired = true }) {
  if (now === null) return 'not measured';
  if (isTime && load > IDLE) return 'busy, no claim';
  const isMissed =
    target !== undefined && (typeof now === 'string' || isWorse(now, target, better));
  const isBehind =
    typeof old === 'number' && (typeof now === 'string' || isWorse(now, old, better));
  if (target === undefined && typeof old !== 'number') return 'no comparison';
  if (isMissed || isBehind)
    return [isMissed && 'MISSED', isBehind && 'WORSE'].filter(Boolean).join(', ');
  if (!isTime || !paired || typeof old !== 'number' || old < 2 * now) return 'met';
  return `met, ${count(old / now)}x`;
}

const ORDER = ['MISSED', 'WORSE', 'met', 'busy', 'no ', 'not '];
const placeOf = ({ verdict }) => ORDER.findIndex((word) => verdict.startsWith(word));
const loadOf = (result) => result?.machine?.loadAtStart?.[0] ?? 0;

/** The rows with their verdicts, what was missed first. `read` gives the content of a file, or null. */
export function compareNumbers(measured, read = readResult) {
  const results = Object.fromEntries(
    Object.entries(FILES).map(([name, files]) => [name, files.map(read)]),
  );
  const fromFiles = ROWS.map(({ source, of, ...row }) => {
    const [ours, theirs = ours] = results[source];
    const { value: now, n } = of(ours, 'now');
    const hasOld = FILES[source].length > 1 || source === 'answers';
    const old = hasOld ? of(theirs, '5.1.0').value : null;
    const paired = !ours?.resumption && !theirs?.resumption;
    return { ...row, source, now, old, n, paired, load: Math.max(loadOf(ours), loadOf(theirs)) };
  });
  const rows = [...measured, ...fromFiles].map((row) => ({ ...row, verdict: verdictOf(row) }));
  const sources = Object.entries(FILES).map(([name, [file]]) => {
    const [result, baseline] = results[name];
    const separate = result?.resumption || baseline?.resumption;
    const { startedAt: date = 'no date', commit = 'not recorded' } = result ?? {};
    return {
      name,
      text: `${file}: ${result ? `${date.slice(0, 10)}, commit ${commit}` : 'not there yet'}` +
        (separate ? ' (interrupted comparison, timings shown separately)' : ''),
    };
  });
  return { rows: rows.sort((a, b) => placeOf(a) - placeOf(b)), sources };
}

/**
 * What this run can measure itself. `old` are the figures of the same life on 5.1.0, if there are any.
 * Files of two different stores are not compared.
 */
export function measureHere({ store, start, bytes, conclusions, milliseconds, old }) {
  const code = codeLines();
  const here = { source: 'this run', n: 1, old: null };
  return [
    { ...here, title: 'lines of code', ...code },
    {
      ...here,
      title: 'false conclusions left',
      now: conclusions,
      old: old?.after.conclusions ?? null,
      recorded: old?.recorded,
      target: 0,
    },
    {
      ...here,
      title: 'bytes on disk for a fact',
      now: bytes && bytes / start.facts.length,
      old: old?.bytes && old.store === store.name ? old.bytes / old.facts : null,
      recorded: old?.recorded,
    },
    {
      ...here,
      title: 'correcting it once',
      now: milliseconds,
      target: 1000,
      isTime: true,
      load: loadavg()[0],
    },
  ];
}

const cell = (value) =>
  value === null || value === undefined ? '-' : typeof value === 'number' ? count(value) : value;

export function printNumbers({ rows, sources }, report) {
  const line = ([title, old, now, target, n, verdict]) =>
    [
      `   ${title.padEnd(32)}`,
      ...[old, now, target].map((text) => text.padStart(7)),
      n.padStart(4),
      ` ${verdict}`,
    ].join(' ');
  const letters = new Map(sources.map(({ name }, i) => [name, 'abcdefgh'[i]]));
  const tally = (word) => rows.filter(({ verdict }) => verdict.includes(word)).length;
  report.say(
    `${tally('MISSED')} missed, ${tally('WORSE')} worse than 5.1.0, ${tally('met')} met, ` +
      `${tally('no claim')} timed on a busy machine, ${tally('not measured')} not measured. ` +
      'The worst first. Times are in ms, at 100,000 or 1,000,000 facts.',
  );
  report.say('A single sample describes one observation. It cannot establish typical performance.');
  report.put(line(['', '5.1.0', 'now', 'target', 'n', 'verdict']));
  const isRecorded = ({ old, recorded }) => recorded && typeof old === 'number';
  for (const row of rows) {
    const { title, source, now, target, n, verdict } = row;
    const show = (value) =>
      typeof value === 'number' && (Math.abs(value) < 1 || title.endsWith('answers of 100'))
        ? String(value)
        : cell(value);
    const old = `${show(row.old)}${isRecorded(row) ? '*' : ''}`;
    const from = letters.get(source) ?? ' ';
    report.put(line([`${from} ${title}`, old, show(now), cell(target), cell(n), verdict]));
  }
  const old = rows.find(isRecorded);
  if (old) report.say(`* Not measured now, but recorded on ${old.recorded}: see step 14.`);
  report.say('Rows without a letter were measured just now. The others are read from:');
  for (const { name, text } of sources) report.put(`   ${letters.get(name)} ${text}`);
}
