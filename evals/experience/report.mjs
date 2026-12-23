/**
 * Writes the results tables in docs/EXPERIENCE_COMPILER.md from the result files.
 *
 *   node evals/experience/report.mjs          rewrite the tables
 *   node evals/experience/report.mjs --check  fail if the document is out of date
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { compilerDigest, mean, preregistrationDigest, primary } from './runner.mjs';

const folder = new URL('./results/', import.meta.url);
const document = new URL('../../docs/EXPERIENCE_COMPILER.md', import.meta.url);
const load = (name) => {
  const file = new URL(`${name}.json`, folder);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};
const n = (x, digits = 3) => (x === null || x === undefined ? '-' : x.toFixed(digits));
const range = ({ estimate, low, high }, digits = 3) => `${n(estimate, digits)} (${n(low, digits)} to ${n(high, digits)})`;
const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n');
const verdict = (passed) => (passed ? '**Pass**' : '**Fail**');
const split = (worlds, pick, name) => mean(worlds.map((world) => pick(world)?.[name] ?? NaN));

const results = Object.fromEntries(
  ['amnesia', 'lineage', 'sharing', 'memory-value', 'newcomer', 'stress-100-rules', 'stress-250-rules', 'stress-additive'].map((name) => [name, load(name)]),
);
const sections = [];
const { amnesia, lineage } = results;
// Without these there is nothing to report, and writing would erase the tables.
if (!amnesia || !lineage) throw new Error(`${folder.pathname} needs amnesia.json and lineage.json. See "Reproduce" in the document.`);

/** Pass or fail against the marks set before any final world was run. */
function hypotheses({ summary, worlds }, { summary: line }) {
  const early = line.score.compiled.generations1to10;
  const late = line.score.compiled.generations91to100;
  const orphan = line.score.orphan.generations91to100;
  const forgets = line.generationsToForgetFalsehood;
  const slowest = Math.max(...forgets.compiled.map((g) => g ?? Infinity));
  const atOnce = forgets.revoked.filter((g) => g === 0).length;
  return table(['Hypothesis', 'Needed', 'Measured', 'Result'], [
    ['H1 Inheritance', 'lower bound of retention at least 0.95', range(summary.retention.D), verdict(summary.retention.D.low >= 0.95)],
    ['H2 Less baggage', 'lower bound of D - C above 0', range(summary.dMinusC, 4), verdict(summary.dMinusC.low > 0)],
    ['H3 Revocation', 'identical in every world', `${worlds.filter(({ revocation }) => revocation.identical).length} of ${worlds.length} worlds`, verdict(summary.revocationIdentical)],
    ['H4 Lineage', 'generations 91-100 at least 1-10, and above the orphan', `${n(early)} to ${n(late)}; orphan ${n(orphan)}`, verdict(late >= early && late > orphan)],
    ['H5 No false credibility', 'gone within 5 generations; at once when revoked', `${slowest === Infinity ? 'not in every world' : `after at most ${slowest}`}; when revoked, at once and for good in ${atOnce} of ${forgets.revoked.length} worlds`, verdict(slowest <= 5 && atOnce === forgets.revoked.length)],
    ['H6 No harm', 'at most 0.02 below nothing in an unrelated world', range(summary.alienHarm, 4), verdict(summary.alienHarm.estimate >= -0.02)],
  ]);
}

const first = { amnesia: load('run-1/amnesia'), lineage: load('run-1/lineage') };
const seeds = ({ worlds }) => `${worlds[0].seed}-${worlds.at(-1).seed}`;
{
  const { summary, worlds } = amnesia;
  sections.push(`### Hypotheses, repaired compiler, worlds ${seeds(amnesia)}`, hypotheses(amnesia, lineage));
  sections.push(
    `Against conventional full-history readers only, leaving out this compiler without its limit: retention ${range(summary.retentionVersusConventional)}, D - C ${range(summary.dMinusConventional, 4)}.`,
  );
  sections.push(`### Hypotheses, first compiler, worlds ${seeds(first.amnesia)}`, hypotheses(first.amnesia, first.lineage));
  const labels = {
    A: 'nothing', B: 'vector retrieval, 2,048 tokens', C: 'strongest full-history reader', D: 'compiled, 2,048 tokens',
    E: 'compiled, 512 tokens', F: "compiled from another learner's career", G: 'after 100 generations',
  };
  sections.push('### Agents', table(['Agent', 'New situations', 'Unseen families', 'Mean', 'Retention'], Object.entries(labels).filter(([agent]) => worlds[0].agents[agent]).map(([agent, label]) => {
    const pick = ({ agents }) => agents[agent];
    return [`${agent}: ${label}`, n(split(worlds, pick, 'unseen')), n(split(worlds, pick, 'heldOut')), n(mean(worlds.map((world) => primary(pick(world))))), summary.retention[agent] ? range(summary.retention[agent]) : '-'];
  })));
  sections.push('### Readers of the whole history', table(['Reader', 'New situations', 'Unseen families', 'Best in'], Object.keys(worlds[0].history).map((name) => [
    { forest: 'tree ensemble', additive: 'additive model', neighbours: 'weighted nearest neighbours', compilerWithoutLimit: 'this compiler, no limit', memoryLayer: 'memory-layer retrieval, 16,384 tokens' }[name],
    n(split(worlds, ({ history }) => history[name], 'unseen')), n(split(worlds, ({ history }) => history[name], 'heldOut')),
    `${worlds.filter(({ agents }) => agents.C.reader === name).length} worlds`,
  ])), 'Vector and memory-layer retrieval answered 60 situations of each kind per world, every other reader 600.');
  const hard = ['exceptions', 'reversed', 'incident'];
  sections.push('### Where it struggles', table(['Agent', 'Exceptions to exceptions, unseen families', 'Reversed rules, unseen families', 'Value seen only on the bad day'], [
    ...['D', 'E', 'F', 'G'].map((agent) => [agent, ...hard.map((name) => n(split(worlds, ({ agents }) => agents[agent], name)))]),
    ['D after revoking the bad day', ...hard.map((name) => n(split(worlds, ({ revocation }) => revocation.after, name)))],
    ['Tree ensemble', ...hard.map((name) => n(split(worlds, ({ history }) => history.forest, name)))],
  ]));
  const time = (name) => mean(worlds.map(({ timings }) => timings[name])) / 1000;
  sections.push(
    `Revoking one day in 1,000 changed ${n(100 * summary.adviceChangedByRevoking.estimate, 1)}% of advice elsewhere and reworded lessons: on average ${n(mean(worlds.map(({ revocation }) => revocation.lessonsGone)), 0)} of ${n(mean(worlds.map(({ revocation }) => revocation.lessonsBefore)), 0)} went and ${n(mean(worlds.map(({ revocation }) => revocation.lessonsNew)), 0)} came.`,
    `Compiling 100,000 decisions took ${n(time('compile2048'), 0)} s on average and recompiling after revocation ${n(time('recompile'), 0)} s, with several benchmarks sharing the machine. The artifact averaged ${n(mean(worlds.map(({ agents }) => agents.D.tokens)), 0)} tokens and ${n(mean(worlds.map(({ agents }) => agents.D.lessons)), 0)} lessons.`,
  );
}

{
  const { score } = lineage.summary;
  sections.push('### One hundred generations', table(['Lineage', '1-10', '21-30', '31 (falsehood planted at 30)', '32-41', '91-100'], Object.entries(score).map(([name, spans]) => [
    { compiled: 'compiled: tests what it inherits', tradition: 'tradition: never questions it', orphan: 'orphan: inherits nothing', revoked: 'compiled, falsehood revoked' }[name], ...Object.values(spans).map((x) => n(x)),
  ])));
}

if (results.sharing) {
  const { summary, worlds } = results.sharing;
  const leaked = Object.values(summary.leaks).reduce((sum, { uniqueSecrets }) => sum + uniqueSecrets, 0);
  sections.push('### Ten agents who each saw part of the work', table(['Agent', 'Mean of both splits'], [
    ['One agent alone, average', range(summary.alone)],
    ['One agent alone, best of the ten', range(summary.bestAlone)],
    ['Lessons handed from one to the next', range(summary.relayed)],
    ['One compile over all their decisions', range(summary.pooled)],
  ]), `Hearing the same decisions again changed nothing in ${summary.repetitionChangesNothing ? 'any world' : '**some worlds**'}. ${leaked === 0 ? 'A value seen once by one source never leaked.' : `**Values seen once by one source leaked ${leaked} times.**`} A client name used often by a single source leaked in ${summary.leaks.byDefault.worldsLeakingClientName} of ${worlds.length} worlds by default and in ${summary.leaks.requiringTwoSources.worldsLeakingClientName} with \`minSources: 2\`.`);
}

if (results['memory-value']) {
  const kept = results['memory-value'].summary.advantageRetained;
  const sizes = Object.keys(kept.essential);
  sections.push('### Which of 100,000 decisions matter', table(['Decisions kept', ...sizes.map((size) => Number(size).toLocaleString('en-US'))], Object.entries(kept).map(([policy, bySize]) => [
    { essential: 'Corrected mistakes, newest first', retrieved: 'Most often retrieved', recent: 'Newest', random: 'Random' }[policy] ?? policy,
    ...sizes.map((size) => range(bySize[size], 2)),
  ])), 'Share of the full career\'s advantage that survives when the compiler sees only the decisions kept.');
}

if (results.newcomer) {
  const { summary } = results.newcomer;
  const days = Object.keys(summary.all.heir);
  sections.push('### A newcomer after the rules changed', table(['Decisions lived', ...days], [
    ['Heir, all situations', ...days.map((day) => n(summary.all.heir[day]))],
    ['Orphan, all situations', ...days.map((day) => n(summary.all.orphan[day]))],
    ['Heir, where a rule changed', ...days.map((day) => n(summary.changed.heir[day]))],
    ['Orphan, where a rule changed', ...days.map((day) => n(summary.changed.orphan[day]))],
  ]), table(['Per 100 decisions', 'Heir', 'Orphan'], [
    ['Mistakes', range(summary.mistakesPer100.heir, 1), range(summary.mistakesPer100.orphan, 1)],
    ['Mistakes the veteran had been corrected on', range(summary.repeatsPer100.heir, 1), range(summary.repeatsPer100.orphan, 1)],
  ]), table(['Calibration', 'Gap between claimed and actual success', 'Firm lessons right', '"?" lessons right', 'Silent'], ['unseen', 'heldOut'].map((name) => {
    const { error, byKind } = summary.calibration[name];
    return [name === 'unseen' ? 'New situations' : 'Unseen families', range(error), n(byKind.firm.right), n(byKind.hunch.right), `${n(100 * byKind.silent.share, 1)}%`];
  })));
}

const stress = [['amnesia', '40 rules'], ['stress-100-rules', '100 rules'], ['stress-250-rules', '250 rules'], ['stress-additive', 'weighted sums, no rules']].filter(([name]) => results[name]);
if (stress.length > 1) {
  sections.push('### Beyond what 2,048 tokens can hold', table(['World', 'D', 'C', 'Best conventional reader', 'Retention', 'Retention against conventional'], stress.map(([name, label]) => {
    const { summary, worlds } = results[name];
    const conventional = mean(worlds.map(({ history }) => Math.max(...Object.entries(history).filter(([reader]) => reader !== 'compilerWithoutLimit').map(([, scores]) => primary(scores)))));
    return [`${label} (${worlds.length} worlds)`, n(summary.score.D), n(summary.score.C), n(conventional), range(summary.retention.D), range(summary.retentionVersusConventional)];
  })));
}

const digests = Object.entries(results).filter(([, result]) => result).map(([name, result]) => [name, result.compiler, result.preregistration]);
const compilers = new Set(digests.map(([, compiler]) => compiler));
if (compilers.size === 1) {
  const same = [...compilers][0] === compilerDigest();
  sections.push(`Every table except the first compiler's comes from one compiler, SHA-256 \`${[...compilers][0].slice(0, 16)}\`${same ? ', which is the one in this repository' : '. **The compiler in this repository has changed since**'}. ${digests.every(([, , digest]) => digest === preregistrationDigest()) ? 'The pre-registration is unchanged since they ran.' : '**The pre-registration has changed since they ran.**'}`);
} else {
  sections.push(`**These results come from ${compilers.size} different compilers**: ${digests.map(([name, compiler]) => `${name} \`${compiler.slice(0, 16)}\``).join(', ')}.`);
}

const [start, end] = ['<!-- results:start -->', '<!-- results:end -->'];
const before = readFileSync(document, 'utf8');
if (!before.includes(start) || !before.includes(end)) throw new Error(`${document.pathname} has no results markers.`);
const after = `${before.slice(0, before.indexOf(start) + start.length)}\n\n${sections.join('\n\n')}\n\n${before.slice(before.indexOf(end))}`;
if (process.argv.includes('--check')) {
  if (after !== before) throw new Error('The results tables are out of date. Run: node evals/experience/report.mjs');
} else {
  writeFileSync(document, after);
}
