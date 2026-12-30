/** The whole story on one store. See README.md. */
import { stopClock } from '../../evals/agent-life/clock.mjs';
import { createLife } from './life.mjs';
import { lookAt } from './look.mjs';
import * as mend from './mend.mjs';
import { compareNumbers, measureHere, printNumbers } from './numbers.mjs';
import { createReport } from './report.mjs';
import * as trace from './trace.mjs';
import { decide } from './world.mjs';

const HOUR = 3600;
const STEPS = [
  ['Three years in one memory', trace.threeYears],
  ['The wrong decision', trace.wrongDecision],
  ['Which line did it', trace.whichLine],
  ['Where that line came from', trace.whereFrom],
  ['The moment it went wrong, found without a hint', trace.whichMoment],
  ['Why a single valve was left alone', trace.whyOneValve],
  ['The correction, tried on a branch', mend.onABranch],
  ['One sentence corrected', mend.correctOnce],
  ['The corrected decision', mend.correctedDecision],
  ['As if it had never been said', mend.asIfNeverSaid],
  ['Ways to bring it back', mend.comesBack],
  ['The evidence trail', mend.evidenceTrail],
  ['What it cannot know', mend.notReproducible],
  ['The same life on version 5.1.0', mend.onTheOldVersion],
];

/**
 * Lives the world in the store and tells it. `twin` and `old` are what `beside.mjs` gives for the
 * other two histories, or promises of it. `old` may be null, and `network` too: see offline.mjs.
 */
export async function runDemo({
  library,
  store,
  world,
  twin,
  old = null,
  network = null,
  print,
  ...asked
}) {
  const report = createReport(print);
  report.say('One false sentence, three years later', '');
  report.say(`Seed ${world.seed}, ${store.name} store. Another life: --seed ${world.seed + 1}`);
  const life = createLife(library, store, world);
  try {
    await life.live();
    life.wait(4 * HOUR);
    const rule = decide(world.newType);
    const story = {
      ...asked,
      ...{ life, store, report, twin: await twin, old: await old },
      ...{ start: await lookAt(life), bytes: await store.bytes() },
      claim: { kind: 'fact', id: life.shared.get(world.words.claim) },
      rule: (context) => rule(life.promptOf(context)),
    };
    for (const [title, tell] of STEPS) {
      report.step(title);
      await tell(story);
    }
    report.step('Faster, smaller, cheaper, more reliable?');
    const { conclusions } = await lookAt(life);
    const numbers = compareNumbers(measureHere({ ...story, conclusions }));
    printNumbers(numbers, report);
    report.keep('numbers', numbers);
    if (network) report.check('connections opened', network.tried(), 0);
    return report;
  } finally {
    stopClock();
  }
}
