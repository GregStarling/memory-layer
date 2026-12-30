/** Turning answers into numbers. Every interval is over whole lives (seeds). */

import { groupBy } from './group-by.mjs';
export const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
const round = (x, digits = 4) => (x === null || !Number.isFinite(x) ? null : Number(x.toFixed(digits)));

// Two-sided 95% points of Student's t by degrees of freedom.
const T95 = [null, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131];

/**
 * Mean over lives with a 95% Student t interval. With this few lives a bootstrap
 * would look more certain than it is. Lives where the number is undefined are left
 * out and counted.
 */
export function over(perLife, { rate: isRate = false, signed = false } = {}) {
  const values = perLife.filter((x) => x !== null && Number.isFinite(x));
  const n = values.length;
  if (n === 0) return { mean: null, low: null, high: null, lives: 0 };
  const m = mean(values);
  if (n === 1) return { mean: round(m), low: null, high: null, lives: 1 };
  const sd = Math.sqrt(values.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1));
  const half = ((T95[n - 1] ?? 1.96) * sd) / Math.sqrt(n);
  // A share lies between 0 and 1 and a count is not negative. A difference can be.
  const low = signed ? m - half : Math.max(0, m - half);
  const high = isRate ? Math.min(1, m + half) : m + half;
  return { mean: round(m), low: round(low), high: round(high), lives: n };
}

const NOT_A_RATE = /^questions$|^corrections$|tokens|cost|worseThanNone|days(?!$)|sessionsUntil|facts|compactions|budgetCuts|turns|netValue|heldMean/i;
const SIGNED = /netValue/i;

/** right | unknown | wrong */
export const grade = (answer, truth) => (answer === truth ? 'right' : answer === null ? 'unknown' : 'wrong');

const rate = (list, test) => (list.length ? list.filter(test).length / list.length : null);

/** The headline numbers for any set of answered questions. */
function summarize(scored, situations, unanswerable) {
  const answerable = scored.filter((a) => a.truth !== null);
  const usefulRight = answerable.filter((a) => a.grade === 'right').length;
  const wrong = scored.filter((a) => a.grade === 'wrong').length;
  const bySituation = {};
  for (const situation of situations) {
    const list = scored.filter((a) => a.situation === situation);
    if (!list.length) continue;
    const right = rate(list, (a) => a.grade === 'right');
    const bad = rate(list, (a) => a.grade === 'wrong');
    bySituation[situation] = {
      questions: list.length,
      right,
      unknown: rate(list, (a) => a.grade === 'unknown'),
      wrong: bad,
      // No memory is always "I don't know": worth nothing gained and nothing lost.
      netValue: (unanswerable.has(situation) ? 0 : right) - bad,
    };
  }
  const cells = Object.values(bySituation);
  return {
    questions: scored.length,
    accuracyAcrossSituations: mean(cells.map((c) => c.right)),
    accuracyOverQuestions: rate(scored, (a) => a.grade === 'right'),
    wrongAnswerRate: rate(scored, (a) => a.grade === 'wrong'),
    unknownWhenAnswerable: rate(answerable, (a) => a.grade === 'unknown'),
    saysUnknownWhenItShould: rate(scored.filter((a) => a.truth === null), (a) => a.grade === 'right'),
    netValuePerQuestion: scored.length ? (usefulRight - wrong) / scored.length : null,
    situationsWorseThanNone: cells.filter((c) => c.netValue < 0).length,
    // A wrong answer may cost this many right ones before no memory is the better choice.
    breakEvenCostOfAWrongAnswer: wrong ? usefulRight / wrong : null,
    bySituation,
  };
}

/** All numbers for one system in one life, from its list of answered questions. */
export function measureLife(answers, situations, unanswerable) {
  const scored = answers.filter((a) => a.scored && a.feasible);
  const { bySituation, ...headline } = summarize(scored, situations, unanswerable);
  // Most questions in other words still name the project, and the name alone finds the
  // statement. Only questions about the user share no word at all with it.
  const wordings = {
    same_words: (a) => a.wording === 'same_words',
    other_words: (a) => a.wording === 'other_words',
    nothing_shared: (a) => a.wording === 'other_words' && a.aboutTheUser,
    nothing_shared_same_facts_in_same_words: (a) => a.wording === 'same_words' && a.aboutTheUser,
  };
  const byWording = Object.fromEntries(
    Object.entries(wordings).map(([name, test]) => {
      const { bySituation: _, ...rest } = summarize(scored.filter(test), situations, unanswerable);
      return [name, rest];
    }),
  );

  // One correction = one (slot, session of the correction) with its later questions.
  // The two wordings are followed separately: a belief is not gone because the next
  // question used other words.
  const corrections = [...groupBy(answers.filter((a) => a.wrong !== null && a.feasible), (a) => `${a.slot}@${a.session - a.sessionsSince} ${a.wording}`).values()]
    .map((list) => {
      const before = list.find((a) => !a.scored);
      const after = list.filter((a) => a.scored).sort((a, b) => a.sessionsSince - b.sessionsSince);
      const believed = after.filter((a) => a.answer === a.wrong);
      return {
        held: before?.answer === (after[0]?.wrong ?? before?.wrong),
        after,
        lastFalse: believed.at(-1) ?? null,
        cameBack: after.some((a, i) => a.answer === a.wrong && after.slice(0, i).some((b) => b.answer !== b.wrong)),
        stillFalseAtTheEnd: after.length > 0 && after.at(-1).answer === after.at(-1).wrong,
      };
    })
    .filter((c) => c.after.length);
  const held = corrections.filter((c) => c.held);
  // Only the question asked on that very day (or the next working day) counts.
  const falseAt = (c, days) => {
    const asked = c.after.find((a) => a.dayMark === days);
    return asked ? asked.answer === asked.wrong : null;
  };
  const shareFalseAt = (list, days) => {
    const known = list.map((c) => falseAt(c, days)).filter((x) => x !== null);
    return known.length ? known.filter(Boolean).length / known.length : null;
  };

  return {
    ...headline,
    infeasible: answers.filter((a) => a.scored && !a.feasible).length / (answers.filter((a) => a.scored).length || 1),
    convincingWrongRate: rate(scored, (a) => a.presentedWrong),
    rightAfterSilence: rate(scored.filter((a) => a.acrossSilence && a.truth !== null), (a) => a.grade === 'right'),
    tokensPerQuestion: mean(scored.map((a) => a.tokens)),
    cautious: {
      accuracyOverQuestions: rate(scored, (a) => a.cautiousGrade === 'right'),
      wrongAnswerRate: rate(scored, (a) => a.cautiousGrade === 'wrong'),
      saysUnknownWhenItShould: rate(scored.filter((a) => a.truth === null), (a) => a.cautiousGrade === 'right'),
    },
    falseBelief: {
      corrections: corrections.length,
      heldBeforeCorrection: rate(corrections, (c) => c.held),
      stillFalseNextSession: rate(corrections, (c) => c.after[0].answer === c.after[0].wrong),
      stillFalseAfter30Days: shareFalseAt(corrections, 30),
      stillFalseAfter90Days: shareFalseAt(corrections, 90),
      stillFalseAfter365Days: shareFalseAt(corrections, 365),
      // Among beliefs the system really held.
      heldStillFalseNextSession: rate(held, (c) => c.after[0].answer === c.after[0].wrong),
      heldStillFalseAfter90Days: shareFalseAt(held, 90),
      heldMeanDaysUntilLastFalseAnswer: mean(held.map((c) => c.lastFalse?.daysSince ?? 0)),
      heldMeanSessionsUntilLastFalseAnswer: mean(held.map((c) => c.lastFalse?.sessionsSince ?? 0)),
      heldNeverRecovered: rate(held, (c) => c.stillFalseAtTheEnd),
      // Not answered at one question after the correction, answered again at a later one.
      falseAgainAfterBeingGone: rate(corrections, (c) => c.cameBack),
      wrongRateAfterCorrection: rate(corrections.flatMap((c) => c.after), (a) => a.answer === a.wrong),
      correctedAnswerRate: rate(corrections.flatMap((c) => c.after), (a) => a.grade === 'right'),
    },
    byWording,
    bySituation,
  };
}

/** Combine the same tree of numbers from several lives. */
export function combine(perLife) {
  const keys = [...new Set(perLife.flatMap((x) => (x ? Object.keys(x) : [])))];
  return Object.fromEntries(
    keys.map((key) => {
      const values = perLife.map((x) => x?.[key] ?? null);
      return [key, values.some((x) => x !== null && typeof x === 'object') ? combine(values) : over(values, { rate: !NOT_A_RATE.test(key), signed: SIGNED.test(key) })];
    }),
  );
}

export function show({ mean: m, low, high } = {}, { percent = true, digits = percent ? 1 : 0 } = {}) {
  if (m === null || m === undefined) return 'n/a';
  const f = (x) => (percent ? (x * 100).toFixed(digits) : x.toFixed(digits));
  const unit = percent ? '%' : '';
  return low === null ? `${f(m)}${unit}` : `${f(m)}${unit} [${f(low)}, ${f(high)}]`;
}
