/**
 * The whole idea in one run:  npm run experience:demo [-- --world 1]
 *
 * One career of 100,000 decisions, 2,048 tokens, an heir that was never there,
 * and one bad day found and taken back. No network, no keys, same numbers every
 * time apart from the timings.
 */
import { readFileSync, readdirSync } from 'node:fs';

import { countTokensConservatively, readExperience } from '../../dist/core/experience/artifact.js';
import { compileExperience } from '../../dist/core/experience/compiler.js';
import { dreamOfConflicts, findSuspectedLimits } from '../../dist/core/experience/dream.js';
import { revokeInherited } from '../../dist/core/experience/inherit.js';
import { createExperienceLedger } from '../../dist/core/experience/ledger.js';
import { createForestReader } from './readers.mjs';
import { argument, decideFrom, primary, scoreSplits } from './runner.mjs';
import { createWorld, describeDecision, liveCareer, makeTests } from './worlds.mjs';

const step = (n, title) => console.log(`\n${n}. ${title}`);
const say = (text) => console.log(`   ${text}`);
const percent = (x) => `${(x * 100).toFixed(1)}%`;
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
const timed = (run) => {
  const start = performance.now();
  const result = run();
  return [result, performance.now() - start];
};
const describe = (lesson) => `${lesson.when.map(({ attribute, value }) => `${attribute}=${value}`).join(' ')} -> ${lesson.action}`;

const world = createWorld(Number(argument('world', 1)));
const guess = 1 / world.actions.length;

step(1, 'An inexperienced agent');
const career = liveCareer(world);
const tests = makeTests(world, { career: career.decisions });
const score = (decide) => scoreSplits(tests, guess, decide);
const fresh = score(() => null);
say(`Picks the right action ${percent(primary(fresh))} of the time: ${world.actions.length} choices, no idea.`);
say('Every word in this world is invented, so nothing can be known in advance.');

step(2, 'A career of 100,000 decisions');
const corrected = career.decisions.filter(({ correction }) => correction).length;
say(`Right ${percent(career.progress[0])} of the time in its first tenth, ${percent(career.progress.at(-1))} in its last.`);
say(`${career.decisions.filter(({ outcome }) => outcome < 0.5).length} failures, ${corrected} of them corrected. Some rules reversed partway.`);
say(`On ${career.badSource}, broken monitoring reported a wrong action as working.`);

step(3, 'It compiles, then dreams about what it compiled');
const ledger = createExperienceLedger();
ledger.observe(career.decisions);
const [veteran, compileTime] = timed(() => compileExperience(ledger.lived()));
const dreams = dreamOfConflicts(veteran, career.decisions, { limit: 1000 });
const limits = findSuspectedLimits(veteran, career.decisions);
say(`${veteran.artifact.lessonCount} lessons, at most ${veteran.artifact.tokens} tokens, compiled in ${seconds(compileTime)}.`);
say(`Dreaming raised ${dreams.length} untested conflicts between lessons and ${limits.length} places a lesson may not hold.`);
if (dreams[0]) say(`For example: ${dreams[0].question}`);
say('Dreams are questions. The ledger refuses to store them as evidence.');

step(4, 'An heir who was never there');
const heir = { text: veteran.artifact.text };
say('It gets the text below and nothing else: no history, no database.');
console.log(heir.text.split('\n').slice(2, 7).map((line) => `     | ${line}`).join('\n'));
say(`  ... ${veteran.artifact.lessonCount - 5} more lines`);
say('Here the heir is a program that reads the text. For language models, run real-models.mjs.');

step(5, 'Problems nobody has seen');
const inherited = score(decideFrom(heir.text));
const [forest, forestTime] = timed(() => createForestReader(career.decisions));
const wholeHistory = score(forest);
say(`New situations, known families:  heir ${percent(inherited.unseen)}   tree ensemble trained on the whole career ${percent(wholeHistory.unseen)}`);
say(`Families never encountered:      heir ${percent(inherited.heldOut)}   tree ensemble trained on the whole career ${percent(wholeHistory.heldOut)}`);
say('In unseen families about a third of situations follow a rule of the family itself, which no one could have learned.');

step(6, 'Three generations on, something is wrong');
const line = [veteran];
for (let g = 1; g <= 3; g += 1) {
  const parent = line.at(-1).artifact.text;
  const { decisions } = liveCareer(world, { from: 0, to: 1000, seed: 500 + g, flipAt: 0, badDay: null, agent: `heir-${g}`, advise: decideFrom(parent) });
  line.push(compileExperience(decisions, { inherit: { text: parent, provenance: line.at(-1).provenance } }));
}
const last = line.at(-1);
const reader = readExperience(last.artifact.text);
const failures = new Map();
for (const { situation, answer } of tests.incident.slice(0, 100)) {
  const { action, lessonIndex } = reader.decide(situation);
  if (lessonIndex === null) continue;
  const tally = failures.get(lessonIndex) ?? { trials: 0, failed: 0 };
  failures.set(lessonIndex, tally);
  tally.trials += 1;
  tally.failed += Number(action !== answer);
}
const [culprit, tally] = [...failures].sort(([, a], [, b]) => b.failed - a.failed)[0];
const suspect = last.provenance.lessons[culprit];
const sources = Object.keys(suspect.evidence);
say(`The great-grandchild meets an unfamiliar incident and gets ${percent(score(decideFrom(last.artifact.text)).incident)} right.`);
say(`One lesson is to blame, failing ${tally.failed} of ${tally.trials} times: ${describe(suspect.lesson)}`);
say(`Its entire support came from ${sources.length === 1 ? `one source: ${sources[0]}` : `${sources.length} sources`}.`);

step(7, 'Take back one bad day');
const revoked = line.map((compiled) => revokeInherited(compiled, career.badSource, 'monitoring was broken', { at: 0 }));
revoked.forEach(({ removed, kept, untouched }, g) =>
  say(`${g === 0 ? 'Veteran     ' : `Generation ${g}`}  ${removed.length} lesson(s) removed, ${kept.length} kept on other evidence, ${untouched} untouched`),
);

step(8, 'Recompile at the source');
ledger.revoke(career.badSource, 'monitoring was broken', 0);
const [after, recompileTime] = timed(() => compileExperience(ledger.lived()));
const never = compileExperience(career.decisions.filter(({ source }) => source !== career.badSource));
const identical = JSON.stringify(after) === JSON.stringify(never);
say(`Identical to an agent that never lived that day: ${identical ? 'yes' : 'NO'}. Took ${seconds(recompileTime)}.`);

step(9, 'What that changed');
const healed = score(decideFrom(revoked.at(-1).compiled.artifact.text));
const before = score(decideFrom(last.artifact.text));
const source = score(decideFrom(after.artifact.text));
say(`Incident situations, great-grandchild:  ${percent(before.incident)} before, ${percent(healed.incident)} after`);
say(`Incident situations, veteran:           ${percent(inherited.incident)} before, ${percent(source.incident)} after`);
say(`Everything else, great-grandchild:      ${percent(primary(before))} before, ${percent(primary(healed))} after`);

step(10, 'Compared with where we started');
const historyTokens = career.decisions.slice(0, 1000).reduce((n, d) => n + countTokensConservatively(describeDecision(d)), 0) * 100;
const decideTime = timed(() => tests.unseen.forEach(({ situation }) => decideFrom(heir.text)(situation)))[1] / tests.unseen.length;
const lines = (folder) =>
  readdirSync(new URL(folder, import.meta.url), { recursive: true })
    .filter((file) => file.endsWith('.ts') && !file.includes('__tests__'))
    .reduce((n, file) => n + readFileSync(new URL(`${folder}${file}`, import.meta.url), 'utf8').split('\n').length, 0);
const [moduleLines, allLines] = [lines('../../src/core/experience/'), lines('../../src/')];
console.table({
  'Starts from nothing': { correct: percent(primary(fresh)), 'tokens per decision': 0, preparation: 'none' },
  'All 100,000 decisions': { correct: percent(primary(wholeHistory)), 'tokens per decision': 'does not fit in a prompt', preparation: seconds(forestTime) },
  'Compiled inheritance': { correct: percent(primary(inherited)), 'tokens per decision': veteran.artifact.tokens, preparation: seconds(compileTime) },
});
say(`The full history is about ${(historyTokens / 1e6).toFixed(1)} million tokens. Reading the lessons takes ${decideTime.toFixed(2)} ms.`);
say(`The compiler is ${moduleLines} lines; the rest of the library is ${allLines - moduleLines}.`);
say('Results over many worlds, including where this fails: docs/EXPERIENCE_COMPILER.md');
if (!identical) process.exitCode = 1;
