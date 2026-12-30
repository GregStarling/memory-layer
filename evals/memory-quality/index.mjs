/**
 * Memory-quality eval suite.
 *
 * REPORTING (manager decision D3): the suite reports raw actual values per
 * metric, a per-metric pass/fail against an explicit threshold, and a
 * `passRate` (fraction of metrics meeting threshold). `overallScore` is kept
 * only for back-compat consumers and equals passRate*100 — a pass fraction,
 * NOT a 0-100 quality grade (see `scorePresentation`). Metrics whose threshold
 * is fitted below the feature's natural baseline are flagged `knownWeak: true`
 * (see KNOWN_WEAK in shared.mjs) so the aggregate is never read as "perfect".
 *
 * DETERMINISM: every suite runs with mocked LLM clients so CI output is
 * byte-stable and hermetic (no network, no API keys).
 *
 * REMEASURED: metrics that graded themselves are printed twice, the old value and the one of
 * remeasured.mjs, against the same threshold. The old values decide `passed`. With --enforce, a
 * remeasured value may miss its threshold, but not fall behind the one recorded in baseline.json.
 * A record that had to be lowered is named under `knownRegressions` there, and printed on every run.
 * An old value that misses its threshold by decision (`isDecided`) is held to its record instead.
 *
 * LIVE-PROVIDER PROFILE (manager decision D4): set MEMORY_EVAL_LIVE=1 with
 * OPENAI_API_KEY present to swap the mock for the real OpenAI structured-
 * generation client on the suites where the LLM output actually matters
 * (currently episodic-recall: recap + reflect synthesis). This is LOCAL ONLY —
 * CI never sets MEMORY_EVAL_LIVE, so the enforced gates always run mocked. Use
 * it to sanity-check that the pipeline holds up against a real model:
 *     MEMORY_EVAL_LIVE=1 OPENAI_API_KEY=sk-... npm run eval:memory-quality
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runContradictionEvals } from './contradictions.mjs';
import { runEpisodicRecallEvals } from './episodic-recall.mjs';
import { runFidelityEvals } from './fidelity.mjs';
import { runAssociationEvals } from './associations.mjs';
import { runPlaybookEvals } from './playbooks.mjs';
import { runProfileEvals } from './profiles.mjs';
import { runSnapshotEvals } from './snapshots.mjs';
import { runFalseMemoryEvals } from './false-memory.mjs';
import { runLongHorizonEvals } from './long-horizon.mjs';
import { runPlatformQualityEval } from '../platform-quality/index.mjs';
import { runQualityModeReport } from './quality-modes.mjs';
import { runRetentionEvals } from './retention.mjs';
import { runDiscoveryEvals } from './discovery.mjs';
import { runTemporalEvals } from './temporal.mjs';
import { runReflectionEvals } from './reflection.mjs';
import { runIntelligenceEvals } from './intelligence.mjs';
import { fallenBehind, remeasure } from './remeasured.mjs';
import { buildDiagnosticReport, LOWER_IS_BETTER, mergeScenarioOutputs, THRESHOLDS } from './shared.mjs';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

async function readBaselineReport() {
  const raw = await readFile(path.join(currentDir, 'baseline.json'), 'utf8');
  return JSON.parse(raw);
}

export async function runMemoryQualityEvals(options = {}) {
  const diagnostic = options.diagnostic === true;
  const qualityModes = await runQualityModeReport();
  // One after another: some of these set the clock of the whole process (withFrozenNow in shared.mjs),
  // which would move time by years in the middle of another one.
  const outputs = [];
  for (const run of [
    runRetentionEvals,
    runContradictionEvals,
    runFalseMemoryEvals,
    runFidelityEvals,
    runLongHorizonEvals,
    runEpisodicRecallEvals,
    runProfileEvals,
    runPlaybookEvals,
    runAssociationEvals,
    runSnapshotEvals,
    runDiscoveryEvals,
    runTemporalEvals,
    runReflectionEvals,
    runIntelligenceEvals,
  ]) {
    outputs.push(await run({ diagnostic }));
  }
  const merged = mergeScenarioOutputs(outputs);
  const result = {
    eval: 'memory-quality',
    qualityModes,
    ...merged,
  };

  if (!diagnostic) {
    return result;
  }

  const [baseline, platformQuality] = await Promise.all([readBaselineReport(), runPlatformQualityEval()]);
  return {
    ...result,
    diagnostic: buildDiagnosticReport({
      outputs,
      engineResult: result,
      baseline,
      platformQuality,
    }),
  };
}

function printRemeasured(remeasured) {
  const show = (x) => (x === null ? 'none' : String(Number(x.toFixed(3))));
  console.error('\n| metric | old value | new value | threshold | new value meets it | what is different |');
  console.error('|---|---|---|---|---|---|');
  for (const { metric, old, actual, threshold, direction, passed, how } of remeasured) {
    const bound = `${direction === 'lower_is_better' ? 'at most' : 'at least'} ${show(threshold)}`;
    console.error(`| ${metric} | ${show(old)} | ${show(actual)} | ${bound} | ${passed ? 'yes' : '**no**'} | ${how} |`);
  }
}

async function main() {
  const enforce = process.argv.includes('--enforce');
  const diagnostic = process.argv.includes('--diagnostic');
  const result = await runMemoryQualityEvals({ diagnostic });
  const remeasured = (await remeasure()).map(({ actual, ...rest }) => ({ ...rest, old: result.metrics[rest.metric], actual }));
  console.log(JSON.stringify({ ...result, remeasured }, null, 2));
  // Human-readable one-liner to stderr so JSON on stdout stays machine-parseable.
  const weak = result.knownWeakMetrics ?? [];
  console.error(
    `\nmemory-quality: passRate ${result.metricsPassing}/${result.metricsTotal} ` +
      `(${result.overallScore}% of metrics meet threshold — a pass rate, not a quality grade)` +
      (weak.length ? `; knownWeak: ${weak.join(', ')}` : ''),
  );
  printRemeasured(remeasured);
  const baseline = await readBaselineReport();
  for (const { metric, was, since, cause } of baseline.knownRegressions) console.error(`\nknown regression, ${metric}: ${was} before ${since}. ${cause}`);
  const worse = fallenBehind(remeasured, baseline.remeasured);
  if (worse.length > 0) console.error(`\nremeasured values fell behind baseline.json: ${worse.join('; ')}`);
  // What was decided may miss its threshold. It may not fall behind its record either.
  const decided = new Set(baseline.knownRegressions.filter(({ isDecided }) => isDecided).map(({ metric }) => metric));
  const isWorse = (metric, bound) => LOWER_IS_BETTER.has(metric) ? !(result.metrics[metric] <= bound) : !(result.metrics[metric] >= bound);
  const missed = Object.entries(THRESHOLDS)
    .filter(([metric, threshold]) => isWorse(metric, decided.has(metric) ? baseline.metrics[metric] : threshold))
    .map(([metric]) => metric);
  if (missed.length > 0) console.error(`\nmissed: ${missed.join(', ')}`);
  if (enforce && (missed.length > 0 || worse.length > 0)) {
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
