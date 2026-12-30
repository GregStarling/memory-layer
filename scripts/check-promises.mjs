/**
 * Checks docs/promises.json against the tests, proofs and documents that it names, and prints
 * docs/PROMISES.md from it. It reads test sources and runs none.
 *
 *   node scripts/check-promises.mjs                           the catalog against this tree
 *   node scripts/check-promises.mjs --results run.json ...    and every named test passed, as
 *                                                             often as it is there: once for each
 *                                                             store that the catalog does not list
 *                                                             under notRun
 *   node scripts/check-promises.mjs --write                   prints docs/PROMISES.md anew
 *
 * A results file is what `vitest run --reporter=json --outputFile=run.json` writes. Several add
 * up, so the tests that need Postgres may come from a second run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const STATUSES = ['proved', 'bounded check', 'measured', 'conjecture', 'broken'];
const NEEDS = {
  proved: ['proof', 'assumes', 'tests'],
  'bounded check': ['bound', 'tests'],
  measured: ['source', 'sample', 'date'],
  conjecture: ['refutedBy'],
  broken: ['breaks', 'since'],
};
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
/** What a title leaves open: `%s`, `$name` and `${ids}`. */
const PLACEHOLDER = /(\$\{[^}]*\}|\$\w+|%[sdifjop#])/;

const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const oneLine = (text) => text.replace(/\s+/g, ' ');

export const readCatalog = (root = ROOT) => JSON.parse(read(root, 'docs/promises.json'));

/** Every test that a source declares, also through a helper that takes a title and a body. */
export function testsIn(source) {
  const found = [];
  const visit = (node, isSkipped) => {
    let skips = isSkipped;
    if (ts.isCallExpression(node)) {
      const [first, ...rest] = node.arguments;
      const callee = node.expression.getText();
      skips ||= /\.(skip|todo)\b/.test(callee);
      const isBody = (arg) =>
        ts.isArrowFunction(arg) || ts.isFunctionExpression(arg) || ts.isIdentifier(arg);
      const isTitled =
        first &&
        (ts.isStringLiteralLike(first) || ts.isTemplateExpression(first)) &&
        rest.some(isBody);
      if (isTitled && !/^describe\b/.test(callee)) {
        found.push({
          title: ts.isTemplateExpression(first) ? first.getText().slice(1, -1) : first.text,
          isSkipped: skips,
          isPin: /\.fails\b/.test(callee),
        });
      }
    }
    ts.forEachChild(node, (child) => visit(child, skips));
  };
  visit(ts.createSourceFile('t.ts', source, ts.ScriptTarget.Latest, true), false);
  return found;
}

const patternOf = (title) =>
  new RegExp(
    `^${title
      .split(PLACEHOLDER)
      .map((part, i) => (i % 2 ? '(.+?)' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      .join('')}$`,
  );

/**
 * The declaration behind a name: the title as it is written, or one of the titles that a table or
 * a template gives, if the source holds what was filled in.
 */
export function declared(name, tests, source) {
  const exact = tests.find(({ title }) => title === name);
  if (exact) return exact;
  return tests.find(({ title }) => {
    const fixed = title.split(PLACEHOLDER).filter((_, i) => !(i % 2));
    // A title that is all placeholders would match anything: what fills it has to be quoted.
    const isOpen = fixed.join('').trim().length < 8;
    const holds = (part) =>
      isOpen ? ["'", '"', '`'].some((q) => source.includes(q + part + q)) : source.includes(part);
    return patternOf(title).exec(name)?.slice(1).every(holds) ?? false;
  });
}

const splitName = (name) => {
  const at = name.indexOf(' :: ');
  return [name.slice(0, at), name.slice(at + 4)];
};

const groupOf = ({ ancestorTitles }) => ancestorTitles.join(' ');
const hasPassed = ({ status }) => status === 'passed';
/** What a suite declares in place of its tests when it cannot run them. */
const isPlaceholder = ({ status, title }) => status !== 'passed' && title.startsWith('needs ');

/** The results of runs, by test file under src/__tests__. */
function ranIn(results, root) {
  const ran = new Map();
  for (const report of results) {
    for (const { name, assertionResults } of JSON.parse(fs.readFileSync(report, 'utf8'))
      .testResults) {
      const file = name.split('src/__tests__/')[1] ?? path.relative(root, name);
      ran.set(file, [...(ran.get(file) ?? []), ...assertionResults]);
    }
  }
  return ran;
}

/**
 * What the runs say of a named test. A title may stand for several tests, one in each group that
 * declares it, and each of them has to have passed in one of the runs. A group that declared a
 * placeholder instead has to have run in another.
 */
function fromRuns(name, runs, notRun) {
  const [, title] = splitName(name);
  const pattern = patternOf(title);
  const mine = runs.filter((one) => pattern.test(one.title));
  if (mine.some(({ status }) => status === 'failed')) return `failed: ${name}`;
  const passed = runs.filter(hasPassed);
  if (!mine.some(hasPassed)) return `did not run: ${name}`;
  const excused = notRun.filter(({ tests }) => tests.includes(name)).map(({ group }) => group);
  const ranAfterAll = excused.find((group) =>
    mine.some((one) => hasPassed(one) && groupOf(one) === group),
  );
  if (ranAfterAll) return `is listed as not run in ${ranAfterAll}, and ran there: ${name}`;
  const missed = [
    ...mine.filter((one) => !passed.some(({ fullName }) => fullName === one.fullName)),
    ...runs.filter(
      (one) => isPlaceholder(one) && !passed.some((other) => groupOf(other) === groupOf(one)),
    ),
  ]
    .map(groupOf)
    .filter((group) => !excused.includes(group));
  return missed.length > 0 ? `did not run in ${[...new Set(missed)].join(', ')}: ${name}` : null;
}

/** What is wrong with the named tests, as far as the sources and the results tell. */
function testChecker(root, results, notRun) {
  const sources = new Map();
  const ran = results.length > 0 ? ranIn(results, root) : null;
  const load = (file) => {
    if (!sources.has(file)) {
      const full = path.join(root, 'src/__tests__', file);
      const source = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
      sources.set(file, source && { source, tests: testsIn(source) });
    }
    return sources.get(file);
  };
  return (name, mayPin) => {
    const [file, title] = splitName(name);
    const held = load(file);
    const test = held && declared(title, held.tests, held.source);
    if (!test) return `does not exist: ${name}`;
    if (test.isSkipped) return `is skipped: ${name}`;
    if (test.isPin && !mayPin) return `is pinned as failing: ${name}`;
    return ran && fromRuns(name, ran.get(file) ?? [], notRun);
  };
}

const documents = (root) => [
  'README.md',
  ...fs
    .readdirSync(path.join(root, 'docs'), { recursive: true })
    .map((file) => `docs/${file}`)
    .filter((file) => file.endsWith('.md') && file !== 'docs/PROMISES.md'),
];

function promiseProblems(catalog, { root, check }) {
  const problems = [];
  const texts = new Map(documents(root).map((file) => [file, oneLine(read(root, file))]));
  const textOf = (file) => {
    if (!texts.has(file) && fs.existsSync(path.join(root, file)))
      texts.set(file, oneLine(read(root, file)));
    return texts.get(file);
  };
  const laws = new Set(JSON.parse(read(root, 'docs/laws.json')).laws.map(({ id }) => id));
  const seen = new Set();
  for (const entry of catalog.promises) {
    const fail = (what) => problems.push(`${entry.id} ${what}`);
    if (seen.has(entry.id)) fail('is there twice');
    seen.add(entry.id);
    if (!catalog.themes[entry.theme]) fail(`has no theme: ${entry.theme}`);
    if (!entry.promise?.trim()) fail('has no sentence');
    if (!STATUSES.includes(entry.status)) fail(`has no status: ${entry.status}`);
    for (const field of NEEDS[entry.status] ?? [])
      if (!entry[field]?.length) fail(`is ${entry.status} and has no ${field}`);
    if (entry.law && !laws.has(entry.law)) fail(`names no law: ${entry.law}`);
    for (const name of entry.tests ?? []) {
      const wrong = check(name, entry.status === 'broken');
      if (wrong) fail(`names a test that ${wrong}`);
    }
    if (entry.status === 'proved' && !fs.existsSync(path.join(root, 'docs', entry.proof ?? '-')))
      fail(`has no proof text: ${entry.proof}`);
    if (entry.status === 'measured' && !fs.existsSync(path.join(root, entry.source ?? '-')))
      fail(`has no file with the figures: ${entry.source}`);
    for (const [file, quote] of entry.stated) {
      if (!textOf(file)?.includes(oneLine(quote)))
        fail(`quotes what ${file} does not say: ${quote}`);
      else if (entry.status === 'broken' && documents(root).includes(file))
        fail(`is broken and ${file} states it: ${quote}`);
    }
  }
  const proofs = new Set(catalog.promises.flatMap(({ proof }) => proof ?? []));
  if (proofs.size < 4) problems.push(`only ${proofs.size} proofs are linked`);
  if (catalog.questions.length !== 8) problems.push('the eight questions are not all there');
  for (const { question, entries } of catalog.questions)
    for (const id of entries)
      if (!seen.has(id)) problems.push(`"${question}" names no entry: ${id}`);
  return problems;
}

function counterexampleProblems(catalog, { root, check }) {
  const problems = [];
  const known = JSON.parse(read(root, 'docs/laws.json')).counterexamples.map(({ id }) => id);
  for (const id of known)
    if (!catalog.counterexamples[id]) problems.push(`${id} is not in the catalog`);
  for (const [id, { severity, status, tests = [] }] of Object.entries(catalog.counterexamples)) {
    const fail = (what) => problems.push(`${id} ${what}`);
    const whole = new RegExp(`(?<![\\w-])${id}(?![\\w-])`);
    if (!SEVERITIES.includes(severity)) fail(`has no severity: ${severity}`);
    if (status !== 'closed' && status !== 'open') fail(`has no final status: ${status}`);
    if (status !== 'closed') {
      if (severity === 'critical' || severity === 'high') fail(`is ${severity} and not closed`);
      continue;
    }
    if (tests.length === 0) fail('is closed and has no test');
    for (const name of tests) {
      const wrong = check(name, false);
      if (wrong) fail(`has a test that ${wrong}`);
      if (!whole.test(name)) fail(`has a test that does not name it: ${name}`);
    }
  }
  return problems;
}

const testsNamedBy = ({ promises, counterexamples }) =>
  new Set([...promises, ...Object.values(counterexamples)].flatMap(({ tests = [] }) => tests));

function notRunProblems(catalog) {
  const named = testsNamedBy(catalog);
  return (catalog.notRun ?? []).flatMap(({ group, why, tests }) => [
    ...(why ? [] : [`notRun gives no reason for ${group}`]),
    ...tests
      .filter((name) => !named.has(name))
      .map((name) => `notRun names a test that nothing rests on: ${name}`),
  ]);
}

/** Everything that makes the catalog say more than is so. */
export function problemsOf(catalog, { root = ROOT, results = [] } = {}) {
  const context = { root, check: testChecker(root, results, catalog.notRun ?? []) };
  return [
    ...promiseProblems(catalog, context),
    ...counterexampleProblems(catalog, context),
    ...notRunProblems(catalog),
  ];
}

const link = (name) => {
  const [file, title] = splitName(name);
  // A table's title leaves holes; what fills them is in the source.
  const shown = title.split(PLACEHOLDER).map((part, i) => (i % 2 ? '…' : part));
  return `[${file}](../src/__tests__/${file}): ${shown.join('').replace(/([*_<>[\]])/g, '\\$1')}`;
};

const sentence = (text) => text.replace(/\.?$/, '.');

const reasonsNotRun = (notRun, tests = []) =>
  notRun.filter((one) => one.tests.some((name) => tests.includes(name)));

function renderEntry(entry, notRun) {
  const facts = [
    entry.bound && `Bound: ${sentence(entry.bound)}`,
    ...reasonsNotRun(notRun, entry.tests).map(({ why }) => why),
    entry.sample &&
      `Sample: ${entry.sample}, ${entry.date}, [${entry.source}](../${entry.source}).`,
    entry.breaks && `How it breaks: ${entry.breaks} Since: ${sentence(entry.since)}`,
    entry.refutedBy && `Refuted by: ${sentence(entry.refutedBy)}`,
    entry.proof && `Proof: [${entry.proof}](${entry.proof})`,
    entry.assumes && `Assumes: ${entry.assumes.join(' ')}`,
    entry.law && `Law: ${entry.law} in [LAWS.md](LAWS.md).`,
    entry.stated.length === 0
      ? entry.status !== 'broken' && 'No other document says this.'
      : `Stated in: ${[...new Set(entry.stated.map(([file]) => file))].join(', ')}.`,
  ].filter(Boolean);
  return [
    `- **${entry.id}** (${entry.status}) ${entry.promise}`,
    `  ${facts.join(' ')}`,
    ...(entry.tests ?? []).map((name) => `  - ${link(name)}`),
  ].join('\n');
}

function renderCounterexamples(counterexamples, notRun) {
  const rows = SEVERITIES.flatMap((severity) =>
    ['closed', 'open'].map((status) => {
      const ids = Object.keys(counterexamples).filter(
        (id) => counterexamples[id].severity === severity && counterexamples[id].status === status,
      );
      return ids.length > 0 && `| ${severity} | ${status} | ${ids.length} | ${ids.join(', ')} |`;
    }),
  );
  const table = [
    '| Severity | Status | Count | Ids |',
    '| --- | --- | ---: | --- |',
    ...rows.filter(Boolean),
  ].join('\n');
  const limits = notRun.flatMap((one) => {
    const ids = Object.keys(counterexamples).filter(
      (id) => reasonsNotRun([one], counterexamples[id].tests).length > 0,
    );
    return ids.length > 0 ? [`- ${one.why} For ${ids.join(', ')}.`] : [];
  });
  return [table, limits.join('\n')].filter(Boolean).join('\n\n');
}

export function render(catalog) {
  const { promises, questions, themes, counterexamples, notRun = [] } = catalog;
  const isDoubtful = ({ status }) => status === 'broken' || status === 'conjecture';
  const counts = STATUSES.map(
    (status) => `${promises.filter((entry) => entry.status === status).length} ${status}`,
  );
  const section = (title, entries) => [
    `## ${title}`,
    ...entries.map((entry) => renderEntry(entry, notRun)),
  ];
  return `${[
    '# What memory-layer promises',
    '<!-- Generated from promises.json by `node scripts/check-promises.mjs --write`. -->',
    catalog.intro,
    `${promises.length} promises: ${counts.join(', ')}.`,
    '## Eight questions',
    ...questions.flatMap(({ question, answer, entries }) => [
      `### ${question}`,
      `${answer} See ${entries.join(', ')}.`,
    ]),
    ...section('Broken, or only believed', promises.filter(isDoubtful)),
    ...Object.entries(themes).flatMap(([theme, title]) =>
      section(
        title,
        promises.filter((entry) => entry.theme === theme && !isDoubtful(entry)),
      ),
    ),
    '## Counterexamples',
    'Each was reproduced against an earlier build. The tests that close one are in [promises.json](promises.json).',
    renderCounterexamples(counterexamples, notRun),
  ].join('\n\n')}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const catalog = readCatalog();
  if (args.includes('--write'))
    fs.writeFileSync(path.join(ROOT, 'docs/PROMISES.md'), render(catalog));
  const after = args.includes('--results') ? args.slice(args.indexOf('--results') + 1) : [];
  const results = after.filter((arg) => !arg.startsWith('--'));
  if (args.includes('--results') && results.length === 0) {
    console.error('--results needs at least one file that a run of the tests wrote.');
    process.exit(1);
  }
  const problems = problemsOf(catalog, { results });
  if (render(catalog) !== read(ROOT, 'docs/PROMISES.md'))
    problems.push('docs/PROMISES.md differs from promises.json: run with --write');
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  const broken = catalog.promises.filter(({ status }) => status === 'broken').length;
  const cases = Object.values(catalog.counterexamples);
  const open = cases.filter(({ status }) => status === 'open').length;
  console.log(
    `Checked references for ${catalog.promises.length} promises and ${cases.length} counterexamples. ` +
    `${broken} promises have known limits and ${open} ${open === 1 ? 'counterexample remains' : 'counterexamples remain'} open.`,
  );
}
