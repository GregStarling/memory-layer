import type {
  CompiledExperience,
  Condition,
  DreamedDecision,
  Lesson,
  LivedDecision,
  Situation,
} from '../../contracts/experience.js';

const holds = (when: readonly Condition[], situation: Situation): boolean =>
  when.every(({ attribute, value }) => situation[attribute] === value);

const describe = (when: readonly Condition[]): string =>
  when.map(({ attribute, value }) => `${attribute}=${value}`).join(' ');

/**
 * Imagine situations where two lessons disagree, and report those hardly ever
 * lived. The artifact has an answer there only because one line comes first, so
 * these are the questions most worth settling in real life.
 */
export function dreamOfConflicts(
  compiled: CompiledExperience,
  decisions: readonly LivedDecision[],
  options: { limit?: number; maxSupport?: number } = {},
): DreamedDecision[] {
  const { limit = 20, maxSupport = 7 } = options;
  const { lessons } = compiled.provenance;
  const dreams: Array<DreamedDecision & { stakes: number }> = [];
  lessons.forEach((above, i) => {
    for (const below of lessons.slice(i + 1)) {
      if (above.lesson.action === below.lesson.action) continue;
      const facts = new Map<string, string>();
      let possible = true;
      for (const { attribute, value } of [...above.lesson.when, ...below.lesson.when]) {
        if (facts.has(attribute) && facts.get(attribute) !== value) possible = false;
        facts.set(attribute, value);
      }
      // When one lesson's conditions contain the other's, it is a known exception.
      if (!possible || facts.size === above.lesson.when.length || facts.size === below.lesson.when.length) continue;
      dreams.push({
        kind: 'dreamed',
        lessonIds: [above.id, below.id],
        situation: Object.fromEntries(facts),
        question:
          `When ${describe([...facts].map(([attribute, value]) => ({ attribute, value })))}, ` +
          `is it ${above.lesson.action} or ${below.lesson.action}?`,
        livedSupport: 0,
        stakes: Math.min(above.effect.mean, below.effect.mean),
      });
    }
  });
  dreams.sort((a, b) => b.stakes - a.stakes);
  const found: DreamedDecision[] = [];
  for (const { stakes: _stakes, ...dream } of dreams) {
    if (found.length >= limit) break;
    const when = Object.entries(dream.situation).map(([attribute, value]) => ({ attribute, value }));
    let livedSupport = 0;
    for (const { situation } of decisions) {
      if (holds(when, situation)) livedSupport += 1;
      if (livedSupport > maxSupport) break;
    }
    if (livedSupport <= maxSupport) found.push({ ...dream, livedSupport });
  }
  return found;
}

export interface SuspectedLimit {
  lesson: Lesson;
  /** The smallest addition to the lesson's conditions under which it did worst. */
  unless: Condition;
  trials: number;
  successes: number;
  /** Lived decisions showing it. */
  counterexampleIds: string[];
}

/**
 * For each lesson, the single extra circumstance in which following it went
 * worst, when it failed more often than not. There was too little, or nothing
 * better to do there, to make an exception in the artifact, but enough to doubt
 * the lesson.
 */
export function findSuspectedLimits(
  compiled: CompiledExperience,
  decisions: readonly LivedDecision[],
  options: { minTrials?: number } = {},
): SuspectedLimit[] {
  const minTrials = options.minTrials ?? 4;
  const lessons = compiled.provenance.lessons;
  type Tried = Map<string, { unless: Condition; ids: string[]; trials: number; successes: number }>;
  const since = lessons.map((): Tried => new Map());
  // For a fact not seen since the rules seemed to change, this is all there is to go on.
  const before = lessons.map((): Tried => new Map());
  for (const decision of decisions) {
    const at = lessons.findIndex(({ lesson }) => holds(lesson.when, decision.situation));
    if (at === -1 || decision.action !== lessons[at].lesson.action) continue;
    const tried = decision.at < lessons[at].validFrom ? before : since;
    for (const [attribute, value] of Object.entries(decision.situation)) {
      if (lessons[at].lesson.when.some((condition) => condition.attribute === attribute)) continue;
      const key = JSON.stringify([attribute, value]);
      const entry = tried[at].get(key) ?? { unless: { attribute, value }, ids: [], trials: 0, successes: 0 };
      tried[at].set(key, entry);
      entry.trials += 1;
      entry.successes += decision.outcome;
      if (decision.outcome < 0.5) entry.ids.push(decision.id);
    }
  }
  return lessons.flatMap(({ lesson }, at) => {
    let worst: SuspectedLimit | null = null;
    for (const { unless, ids, trials, successes } of new Map([...before[at], ...since[at]]).values()) {
      if (trials < minTrials || successes * 2 >= trials) continue;
      if (worst && successes / trials >= worst.successes / worst.trials) continue;
      worst = { lesson, unless, trials, successes, counterexampleIds: ids };
    }
    return worst ? [worst] : [];
  });
}

/**
 * Which decisions to keep when most must be forgotten: corrected mistakes,
 * newest first, then whatever else is newest.
 *
 * A correction says both what was wrong and what was right, in exactly the
 * places the agent was still getting it wrong. Choosing decisions by the lessons
 * they support sounds wiser but preserved far less when measured; see
 * docs/EXPERIENCE_COMPILER.md.
 */
export function selectEssential(decisions: readonly LivedDecision[], limit: number): LivedDecision[] {
  const newestFirst = [...decisions].sort((a, b) => b.at - a.at);
  const corrected = newestFirst.filter(({ correction }) => correction !== undefined);
  if (corrected.length >= limit) return corrected.slice(0, limit);
  return [...corrected, ...newestFirst.filter(({ correction }) => correction === undefined)].slice(0, limit);
}
