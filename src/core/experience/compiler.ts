import { createHash } from 'crypto';

import { ValidationError } from '../../contracts/errors.js';
import type {
  CompiledExperience,
  Condition,
  ExperienceProvenance,
  Lesson,
  LessonProvenance,
  LivedDecision,
  Revocation,
  SourceTally,
  Tally,
} from '../../contracts/experience.js';
import {
  ARTIFACT_HEADER,
  countTokensConservatively,
  readExperience,
  renderExperience,
  renderLesson,
} from './artifact.js';
import {
  FIRM_CASES,
  leastSuccess,
  noEvidence,
  total,
  vouchers,
  weigh,
  withoutLessons,
} from './evidence.js';
import { revokeInherited } from './inherit.js';
import { assertSameDecision, canonicalJSON, digestDecisions } from './ledger.js';

export interface CompileOptions {
  /** Hard ceiling for the artifact text. Default 2,048. */
  budget?: number;
  /** Must never undercount for the model that will read the artifact. */
  countTokens?: (text: string) => number;
  /** Fewest lived trials of an action before a lesson may advise it. Default 8. */
  minTrials?: number;
  /** Standard errors by which a lesson must beat current advice. Default 2.6. */
  caution?: number;
  /**
   * Allow lessons that are likely but not yet established, marked "?". They get
   * what budget the others leave. Default true.
   */
  hunches?: boolean;
  /** Success rate of an agent with no lesson. Default one over the number of actions, at most a half. */
  guessValue?: number;
  /** Most attribute values considered; the rarest are dropped first. Default 96. */
  maxLiterals?: number;
  /**
   * Leave out every lesson that did not work for at least this many sources, and
   * with it any word only fewer sources used. Above 1, a decision told under two
   * source names counts once and vouches for neither. Default 1.
   */
  minSources?: number;
  /** Share of the history after which an outcome counts half as much. Default 0.5. */
  halfLife?: number;
  /** What another agent passed on. Its lessons hold until lived outcomes beat them. */
  inherit?: { text: string; provenance?: ExperienceProvenance };
  /** Also taken out of what is inherited, when its provenance is given. */
  revocations?: readonly Revocation[];
}

/** Time is split into this many equal spans to notice when a lesson stopped holding. */
const EPOCHS = 10;
/** Standard errors apart at which two spans are taken to follow different rules. */
const DRIFT_Z = 3.5;
const DRIFT_ROUNDS = 2;
/** Rarely tried actions are counted up by at most this factor. */
const MAX_UPWEIGHT = 10;
/** Successful trials an inherited lesson with a perfect record is worth before any lived evidence. */
const INHERITED_TRIALS = 10;
const INHERITED_TENTATIVE_TRIALS = 4;
/** Cases after which an inherited lesson that hardly ever works is dropped. */
const FEWEST_FAILURES = 5;
/** No source counts for more than this when judging what was passed on. */
const MOST_PER_SOURCE = 10;
/** A hunch needs half the trials and this many standard errors. */
const HUNCH_CAUTION = 1.5;
const MAX_TABLE_CELLS = 24_000_000;
const MAX_COUNTEREXAMPLES = 20;
/** Another action is a rival if it succeeded at least one time for every this many. */
const RIVAL_SHARE = 3;
const PRUNE_ROUNDS = 4;
/** Candidates measured exactly at each step, best prospects first. */
const MAX_MEASURED = 400;
const SILENT = -1;

/** One trial of one action. A correction adds a second trial: the right action, succeeding. */
interface Trials {
  decision: Int32Array;
  action: Int16Array;
  outcome: Float64Array;
  epoch: Uint8Array;
  /** Position in time from 0 (oldest) to 1 (now). */
  age: Float64Array;
  /** 1 for a real decision, 0 for the extra trial a correction adds. */
  counts: Uint8Array;
}

interface Encoded {
  size: number;
  /** New lessons may use the first `searchable`; only inherited lessons use the rest. */
  literals: Condition[];
  searchable: number;
  /** `width` searchable literal ids per trial, ascending, -1 where absent. */
  rows: Int16Array;
  width: number;
  /** `literals.length` flags per trial. */
  has: Uint8Array;
  actions: string[];
  trials: Trials;
  epochStart: (epoch: number) => number;
  decisions: number;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A decision told under two source names counts once, as evidence, and vouches
 * for neither, since nothing says which of them lived it. So a log copied whole
 * or in part under another name never makes two sources of one.
 */
export function countRetellingsOnce(decisions: readonly LivedDecision[]): {
  decisions: LivedDecision[];
  retold: Set<LivedDecision>;
} {
  const tellings = new Map<string, LivedDecision[]>();
  for (const decision of decisions) {
    // Situation, action, outcome and time: what a copy cannot change and stay a copy.
    const content = canonicalJSON({ ...decision, id: '', source: '', correction: undefined });
    const told = tellings.get(content);
    if (told) told.push(decision);
    else tellings.set(content, [decision]);
  }
  const retold = new Set<LivedDecision>();
  const dropped = new Set<LivedDecision>();
  for (const told of tellings.values()) {
    if (told.every(({ source }) => source === told[0].source)) continue;
    // The one kept says what should have been done, if any of them does.
    const [{ source }] = [...told].sort(
      (a, b) =>
        Number(a.correction === undefined) - Number(b.correction === undefined) ||
        compareText(a.source, b.source),
    );
    for (const decision of told) (decision.source === source ? retold : dropped).add(decision);
  }
  return { decisions: decisions.filter((decision) => !dropped.has(decision)), retold };
}

/** A source revoked here stays revoked when an ancestor passes its lessons on again. */
function withoutRevoked(
  inherit: NonNullable<CompileOptions['inherit']>,
  revocations: readonly Revocation[],
): NonNullable<CompileOptions['inherit']> {
  if (!inherit.provenance) return inherit;
  let compiled: CompiledExperience = {
    artifact: { text: inherit.text, tokens: 0, budget: 0, lessonCount: 0, full: false },
    provenance: inherit.provenance,
  };
  for (const { source, reason, at } of revocations) {
    if (!compiled.provenance.lessons.some(({ evidence }) => Object.hasOwn(evidence, source)))
      continue;
    ({ compiled } = revokeInherited(compiled, source, reason, { at }));
  }
  return { text: compiled.artifact.text, provenance: compiled.provenance };
}

const conjunctionCount = (literals: number): number =>
  literals + (literals * (literals - 1)) / 2 + (literals * (literals - 1) * (literals - 2)) / 6;

function encode(
  decisions: readonly LivedDecision[],
  inherited: readonly Lesson[],
  limits: { minCount: number; maxLiterals: number; minSources: number },
): Encoded {
  const support = new Map<string, { condition: Condition; count: number; sources: Set<string> }>();
  const actionNames = new Set<string>(inherited.map((lesson) => lesson.action));
  const required = new Map(
    inherited
      .flatMap((lesson) => lesson.when)
      .map((c) => [JSON.stringify([c.attribute, c.value]), c]),
  );
  let earliest = Infinity;
  let latest = -Infinity;
  let size = 0;
  for (const decision of decisions) {
    actionNames.add(decision.action);
    if (decision.correction !== undefined) actionNames.add(decision.correction);
    earliest = Math.min(earliest, decision.at);
    latest = Math.max(latest, decision.at);
    size += decision.correction !== undefined && decision.correction !== decision.action ? 2 : 1;
    for (const [attribute, value] of Object.entries(decision.situation)) {
      const key = JSON.stringify([attribute, value]);
      const entry = support.get(key);
      if (entry) {
        entry.count += 1;
        if (entry.sources.size < limits.minSources) entry.sources.add(decision.source);
      } else {
        support.set(key, {
          condition: { attribute, value },
          count: 1,
          sources: new Set([decision.source]),
        });
      }
    }
  }
  const actions = [...actionNames].sort(compareText);
  let limit = limits.maxLiterals;
  while (
    limit > 1 &&
    conjunctionCount(limit) * actions.length * (actions.length + 1) > MAX_TABLE_CELLS
  )
    limit -= 1;
  const byName = (a: Condition, b: Condition): number =>
    compareText(a.attribute, b.attribute) || compareText(a.value, b.value);
  const lived = [...support.entries()]
    .filter(
      ([key, { count, sources }]) =>
        required.has(key) || (count >= limits.minCount && sources.size >= limits.minSources),
    )
    // What is inherited comes first, so that it can be refined here.
    .sort(
      ([a, x], [b, y]) =>
        Number(required.has(b)) - Number(required.has(a)) ||
        y.count - x.count ||
        byName(x.condition, y.condition),
    )
    .slice(0, limit);
  for (const [key] of lived) required.delete(key);
  const literals = [
    ...lived.map(([, { condition }]) => condition).sort(byName),
    ...[...required.values()].sort(byName),
  ];
  const searchable = lived.length;

  const literalIds = new Map(literals.map((l, id) => [JSON.stringify([l.attribute, l.value]), id]));
  const actionIds = new Map(actions.map((name, id) => [name, id]));
  const width = new Set(literals.slice(0, searchable).map((literal) => literal.attribute)).size;
  const rows = new Int16Array(size * width).fill(-1);
  const has = new Uint8Array(size * literals.length);
  const trials: Trials = {
    decision: new Int32Array(size),
    action: new Int16Array(size),
    outcome: new Float64Array(size),
    epoch: new Uint8Array(size),
    age: new Float64Array(size),
    counts: new Uint8Array(size),
  };
  if (decisions.length === 0) earliest = latest = 0;
  // Halved, so that times at both ends of the number range cannot overflow.
  const span = latest / 2 - earliest / 2;
  let trial = 0;
  decisions.forEach((decision, index) => {
    const ids: number[] = [];
    for (const [attribute, value] of Object.entries(decision.situation)) {
      const id = literalIds.get(JSON.stringify([attribute, value]));
      if (id !== undefined) ids.push(id);
    }
    ids.sort((a, b) => a - b);
    // Decisions that all share one moment are all as new as can be.
    const age = span > 0 ? (decision.at / 2 - earliest / 2) / span : 1;
    const epoch = Math.min(EPOCHS - 1, Math.floor(age * EPOCHS));
    const add = (action: string, outcome: number, counts: 0 | 1): void => {
      rows.set(
        ids.filter((id) => id < searchable),
        trial * width,
      );
      for (const id of ids) has[trial * literals.length + id] = 1;
      trials.decision[trial] = index;
      trials.action[trial] = actionIds.get(action)!;
      trials.outcome[trial] = outcome;
      trials.epoch[trial] = epoch;
      trials.age[trial] = age;
      trials.counts[trial] = counts;
      trial += 1;
    };
    add(decision.action, decision.outcome, 1);
    if (decision.correction !== undefined && decision.correction !== decision.action) {
      add(decision.correction, 1, 0);
    }
  });
  return {
    size,
    literals,
    searchable,
    rows,
    width,
    has,
    actions,
    trials,
    epochStart: (epoch) => earliest * (1 - epoch / EPOCHS) + latest * (epoch / EPOCHS),
    decisions: decisions.length,
  };
}

/** Every set of one, two or three literals has a slot in one flat index. */
function createConjunctionIndex(encoded: Encoded) {
  const { rows, width, searchable: literals } = encoded;
  const pairBase = literals;
  const tripleBase = pairBase + (literals * (literals - 1)) / 2;
  const count = conjunctionCount(literals);
  const members = new Int16Array(count * 3).fill(-1);
  for (let k = 0; k < literals; k += 1) {
    members[k * 3] = k;
    for (let j = 0; j < k; j += 1) {
      members.set([j, k], (pairBase + (k * (k - 1)) / 2 + j) * 3);
      for (let i = 0; i < j; i += 1) {
        members.set(
          [i, j, k],
          (tripleBase + (k * (k - 1) * (k - 2)) / 6 + (j * (j - 1)) / 2 + i) * 3,
        );
      }
    }
  }
  return {
    count,
    membersOf(conjunction: number): number[] {
      const ids: number[] = [];
      for (let slot = 0; slot < 3; slot += 1) {
        const id = members[conjunction * 3 + slot];
        if (id >= 0) ids.push(id);
      }
      return ids;
    },
    idOf(literalIds: readonly number[]): number {
      const [i, j, k] = [...literalIds].sort((a, b) => a - b);
      if (k !== undefined) return tripleBase + (k * (k - 1) * (k - 2)) / 6 + (j * (j - 1)) / 2 + i;
      if (j !== undefined) return pairBase + (j * (j - 1)) / 2 + i;
      return i ?? -1;
    },
    /** Fills `out` with the conjunctions true of a trial and returns how many. */
    fill(trial: number, out: Int32Array): number {
      const start = trial * width;
      let written = 0;
      for (let c = 0; c < width; c += 1) {
        const k = rows[start + c];
        if (k < 0) break;
        out[written++] = k;
        const pairRow = pairBase + (k * (k - 1)) / 2;
        const tripleRow = tripleBase + (k * (k - 1) * (k - 2)) / 6;
        for (let b = 0; b < c; b += 1) {
          const j = rows[start + b];
          out[written++] = pairRow + j;
          const tripleColumn = tripleRow + (j * (j - 1)) / 2;
          for (let a = 0; a < b; a += 1) out[written++] = tripleColumn + rows[start + a];
        }
      }
      return written;
    },
  };
}

/** First epoch from which outcomes agree with the most recent ones. */
function stableSince(
  attempts: ArrayLike<number>,
  successes: ArrayLike<number>,
  base: number,
): number {
  let n = 0;
  let s = 0;
  let from = 0;
  for (let epoch = EPOCHS - 1; epoch >= 0; epoch -= 1) {
    const older = attempts[base + epoch];
    if (older === 0) continue;
    const worked = successes[base + epoch];
    if (n >= 5) {
      const pooled = (s + worked) / (n + older);
      const error = Math.sqrt(Math.max(0, pooled * (1 - pooled)) * (1 / n + 1 / older));
      if (error > 0 && Math.abs(s / n - worked / older) > DRIFT_Z * error) return from;
    }
    n += older;
    s += worked;
    from = epoch;
  }
  return 0;
}

interface DraftLesson {
  /** Below zero, and different for each, when the compiler could not have written an inherited lesson. */
  conjunction: number;
  literals: number[];
  action: number;
  tentative: boolean;
  tokens: number;
  /** Credit an inherited lesson starts with, in successful trials above guessing. */
  credit: number;
  inherited: boolean;
}

interface Placement {
  gain: number;
  position: number;
}

/** What a lesson adds over what the reader would do if its line were missing. */
interface Worth {
  gain: number;
  variance: number;
  /** Decisions the lesson governs, and those where its absence would change the advice. */
  governs: number;
  changes: number;
}

export function lessonId(lesson: Pick<Lesson, 'when' | 'action'>): string {
  const when = lesson.when.map(({ attribute, value }) => [attribute, value]);
  when.sort(([a, x], [b, y]) => compareText(a, b) || compareText(x, y));
  return createHash('sha256')
    .update(JSON.stringify([when, lesson.action]))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Compile lived decisions into lessons.
 *
 * Every trial has a fixed worth: how much better than guessing its action did,
 * counted up when that action was rarely tried and down when it is old. The value
 * of a set of lessons is the total worth of the trials that agree with its
 * advice. Compiling adds the lesson that raises that one total most per token,
 * by more than chance would explain, until none does. The total rises at every
 * step, so the search always ends. A new lesson enters at whichever priority
 * raises the total most, so a broad rule can slot in beneath its exceptions.
 *
 * Deterministic, and a function of the set of decisions only. That is what makes
 * revoking a source exact.
 */
export function compileExperience(
  input: readonly LivedDecision[],
  options: CompileOptions = {},
): CompiledExperience {
  const budget = options.budget ?? 2048;
  const minTrials = options.minTrials ?? 8;
  const caution = options.caution ?? 2.6;
  const halfLife = options.halfLife ?? 0.5;
  const minSources = options.minSources ?? 1;
  const hunches = options.hunches ?? true;
  const countTokens = options.countTokens ?? countTokensConservatively;
  if (!(budget > 0)) throw new ValidationError('budget must be a positive number of tokens.');
  for (const decision of input) {
    if (decision.kind !== 'lived') {
      throw new ValidationError('Only lived decisions can be compiled; dreams are not evidence.');
    }
  }
  // The same decision heard twice is one decision.
  const byId = new Map<string, LivedDecision>();
  for (const decision of input) {
    const known = byId.get(decision.id);
    if (known) assertSameDecision(known, decision);
    else byId.set(decision.id, decision);
  }
  const all = [...byId.values()].sort((a, b) => a.at - b.at || compareText(a.id, b.id));
  const evidenceDigest = digestDecisions(all);
  const { decisions, retold } =
    minSources > 1
      ? countRetellingsOnce(all)
      : { decisions: all, retold: new Set<LivedDecision>() };
  const elder = options.inherit && withoutRevoked(options.inherit, options.revocations ?? []);
  const inherited = elder ? readExperience(elder.text).lessons : [];
  const passedOn = new Map(elder?.provenance?.lessons.map((entry) => [entry.id, entry]));
  /** Sources this agent has decisions from. */
  const lived = new Set(all.map(({ source }) => source));
  let full = false;
  /** An inherited lesson did not fit. */
  let crowdedOut = false;

  const finish = (all: LessonProvenance[]): CompiledExperience => {
    let lessons = all;
    let text = renderExperience(lessons.map(({ lesson }) => lesson));
    // Lines are counted one at a time, and some tokenizers make the whole dearer.
    while (text && countTokens(text) > budget) {
      const least = lessons.reduce((a, b) => (b.effect.mean < a.effect.mean ? b : a));
      lessons = withoutLessons(lessons, [least]);
      text = renderExperience(lessons.map(({ lesson }) => lesson));
      full = true;
    }
    return {
      artifact: {
        text,
        tokens: text ? countTokens(text) : 0,
        budget,
        lessonCount: lessons.length,
        full: full || crowdedOut,
      },
      provenance: {
        artifactDigest: createHash('sha256').update(text).digest('hex'),
        evidenceDigest,
        lessons,
        minSources,
        guess,
        revocations: [
          ...new Map(
            [
              ...(elder?.provenance?.revocations ?? []).filter(({ source }) => !lived.has(source)),
              ...(options.revocations ?? []),
            ].map((entry) => [entry.source, entry]),
          ).values(),
        ],
      },
    };
  };

  const encoded = encode(decisions, inherited, {
    // A hunch may rest on this few. A fact that cannot be named would let its cases
    // speak through whatever else they share, as advice for everyone.
    minCount: Math.ceil(minTrials / 2),
    maxLiterals: options.maxLiterals ?? 96,
    minSources,
  });
  const { trials, actions, has, size } = encoded;
  // An agent that only ever tried one action still learned whether it works. An heir
  // may have seen fewer actions than the agent it learned from.
  const guess =
    options.guessValue ?? Math.min(1 / Math.max(2, actions.length), elder?.provenance?.guess ?? 1);
  if (actions.length === 0) return finish([]);
  const width = encoded.literals.length;
  const kinds = actions.length;
  const index = createConjunctionIndex(encoded);
  const scratch = new Int32Array(conjunctionCount(Math.max(encoded.width, 1)));

  // Trials of each action inside every conjunction. Fixed for the whole compile.
  const attempts = new Uint32Array(index.count * kinds);
  const seen = new Uint32Array(index.count);
  /** The same for what was really chosen, without the trials corrections add. */
  const choices = new Uint32Array(index.count * kinds);
  const chances = new Uint32Array(index.count);
  for (let trial = 0; trial < size; trial += 1) {
    const found = index.fill(trial, scratch);
    for (let at = 0; at < found; at += 1) {
      attempts[scratch[at] * kinds + trials.action[trial]] += 1;
      seen[scratch[at]] += 1;
      choices[scratch[at] * kinds + trials.action[trial]] += trials.counts[trial];
      chances[scratch[at]] += trials.counts[trial];
    }
  }
  const worth = new Float64Array(size);
  /** 1 for trials from before the rules changed. */
  const retired = new Uint8Array(size);
  /** The same without regard to age: what following the action was worth at the time. */
  const plain = new Float64Array(size);
  for (let trial = 0; trial < size; trial += 1) {
    const found = trials.counts[trial] ? index.fill(trial, scratch) : 0;
    let share = 0;
    for (let at = 0; at < found; at += 1) {
      share += choices[scratch[at] * kinds + trials.action[trial]] / chances[scratch[at]];
    }
    const upweight = found > 0 ? Math.min(MAX_UPWEIGHT, found / share) : 1;
    const recency = 0.5 ** ((1 - trials.age[trial]) / halfLife);
    plain[trial] = (trials.outcome[trial] - guess) * upweight;
    worth[trial] = plain[trial] * recency;
  }

  /** For how many sources each action worked, inside every conjunction. */
  const sourcesFor = new Uint32Array(minSources > 1 ? index.count * kinds : 0);
  if (minSources > 1) {
    const bySource = new Map<string, number[]>();
    for (let trial = 0; trial < size; trial += 1) {
      if (trials.outcome[trial] < 0.5 || retold.has(decisions[trials.decision[trial]])) continue;
      const { source } = decisions[trials.decision[trial]];
      const own = bySource.get(source) ?? [];
      bySource.set(source, own);
      own.push(trial);
    }
    const counted = new Uint32Array(sourcesFor.length);
    let turn = 0;
    for (const own of bySource.values()) {
      turn += 1;
      for (const trial of own) {
        const found = index.fill(trial, scratch);
        for (let at = 0; at < found; at += 1) {
          const cell = scratch[at] * kinds + trials.action[trial];
          if (counted[cell] !== turn) sourcesFor[cell] += 1;
          counted[cell] = turn;
        }
      }
    }
  }
  const vouched = (conjunction: number, action: number): boolean =>
    minSources <= 1 || sourcesFor[conjunction * kinds + action] >= minSources;

  // For every conjunction: the worth of each action, split by what is advised now.
  const advices = kinds + 1;
  const table = new Float64Array(index.count * advices * kinds);
  const usable = new Uint32Array(index.count * kinds);
  const stale = new Uint8Array(index.count);
  /** Most a lesson here could add if it could avoid every lesson it would harm. */
  const prospect = new Float64Array(index.count);
  const prospectAction = new Int16Array(index.count);
  const measured = new Map<number, Placement | null>();
  /** Position in `chosen` of the lesson that governs each trial. */
  const governor = new Int32Array(size);
  /** Part of an inherited lesson's credit that rests on this trial. */
  const credit = new Float64Array(size);
  const trialsWith: number[][] = encoded.literals.map(() => []);
  for (let trial = 0; trial < size; trial += 1) {
    for (let literal = 0; literal < width; literal += 1)
      if (has[trial * width + literal]) trialsWith[literal].push(trial);
  }

  const matches = (trial: number, literals: readonly number[]): boolean => {
    const start = trial * width;
    for (const literal of literals) if (has[start + literal] === 0) return false;
    return true;
  };

  /** Lowest priority first. */
  let chosen: DraftLesson[] = [];
  let used = 0;
  const headerTokens = countTokens(ARTIFACT_HEADER);

  const adviceOf = (position: number): number =>
    position === SILENT ? kinds : chosen[position].action;

  /** Move a trial's worth from under one advice to under another. */
  const readvise = (trial: number, previous: number, next: number): void => {
    if (previous === next || worth[trial] === 0) return;
    const action = trials.action[trial];
    const found = index.fill(trial, scratch);
    for (let at = 0; at < found; at += 1) {
      const base = scratch[at] * advices * kinds + action;
      table[base + previous * kinds] -= worth[trial];
      table[base + next * kinds] += worth[trial];
      stale[scratch[at]] = 1;
    }
  };

  /** Recompute all advice from `chosen`. */
  const reset = (): void => {
    table.fill(0);
    usable.fill(0);
    stale.fill(1);
    measured.clear();
    credit.fill(0);
    governor.fill(SILENT);
    used = headerTokens + chosen.reduce((sum, draft) => sum + draft.tokens, 0);
    const governs = new Uint32Array(chosen.length);
    for (let trial = 0; trial < size; trial += 1) {
      for (let at = chosen.length - 1; at >= 0; at -= 1) {
        if (!matches(trial, chosen[at].literals)) continue;
        governor[trial] = at;
        governs[at] += 1;
        break;
      }
      if (retired[trial]) continue;
      const action = trials.action[trial];
      const advice = adviceOf(governor[trial]);
      const found = index.fill(trial, scratch);
      for (let at = 0; at < found; at += 1) {
        table[(scratch[at] * advices + advice) * kinds + action] += worth[trial];
        usable[scratch[at] * kinds + action] += 1;
      }
    }
    // Whoever takes over part of an inherited lesson must beat that part of its credit.
    for (let trial = 0; trial < size; trial += 1) {
      const at = governor[trial];
      if (at !== SILENT && chosen[at].credit > 0) credit[trial] = chosen[at].credit / governs[at];
    }
  };

  const refresh = (conjunction: number): void => {
    stale[conjunction] = 0;
    measured.delete(conjunction);
    prospect[conjunction] = 0;
    prospectAction[conjunction] = SILENT;
    const base = conjunction * advices * kinds;
    for (let action = 0; action < kinds; action += 1) {
      if (usable[conjunction * kinds + action] < bar.trials || !vouched(conjunction, action))
        continue;
      let gain = table[base + kinds * kinds + action];
      for (let advice = 0; advice < kinds; advice += 1) {
        if (advice === action) continue;
        const row = base + advice * kinds;
        gain += Math.max(0, table[row + action] - table[row + advice]);
      }
      if (gain > prospect[conjunction]) {
        prospect[conjunction] = gain;
        prospectAction[conjunction] = action;
      }
    }
  };

  const count = (tally: Tally, trial: number): void => {
    if (trials.counts[trial]) {
      tally.trials += 1;
      tally.successes += trials.outcome[trial];
    } else tally.corrections += 1;
  };
  const discredited = (record: readonly Tally[]): boolean => {
    const { cases, right } = weigh(record, MOST_PER_SOURCE);
    const enough = cases * leastSuccess(record, guess);
    // A handful of cases is enough when nearly all of them failed.
    return cases >= minTrials ? right <= enough : cases >= FEWEST_FAILURES && right * 2 <= enough;
  };
  const worked = (trial: number, action: number): boolean =>
    !retired[trial] && trials.action[trial] === action && trials.outcome[trial] >= 0.5;
  const sourceOf = (trial: number): string => decisions[trials.decision[trial]].source;

  /** Find the priority at which a lesson adds most, and whether that beats chance. */
  const place = (literals: readonly number[], action: number): Placement | null => {
    if (!vouched(index.idOf(literals), action)) return null;
    const change = new Float64Array(chosen.length + 1);
    const squares = new Float64Array(chosen.length + 1);
    const rarest = literals.reduce((a, b) => (trialsWith[b].length < trialsWith[a].length ? b : a));
    for (const trial of trialsWith[rarest]) {
      if (retired[trial] || !matches(trial, literals)) continue;
      const at = governor[trial];
      const advice = adviceOf(at);
      if (advice === action) continue;
      change[at + 1] -= credit[trial];
      const taken = trials.action[trial];
      if (taken === action) change[at + 1] += worth[trial];
      else if (taken === advice) change[at + 1] -= worth[trial];
      else continue;
      squares[at + 1] += worth[trial] * worth[trial];
    }
    let gain = 0;
    let variance = 0;
    let best: Placement | null = null;
    let most = 1;
    // Entering at `position` outranks silence and every lesson below that position.
    for (let position = 0; position <= chosen.length; position += 1) {
      gain += change[position];
      variance += squares[position];
      const sure = gain - bar.caution * Math.sqrt(variance);
      if (sure > most) {
        most = sure;
        best = { gain: sure, position };
      }
    }
    return best;
  };

  const toLesson = (draft: DraftLesson): Lesson => ({
    when: draft.literals.map((literal) => encoded.literals[literal]),
    action: actions[draft.action],
    tentative: draft.tentative,
  });

  /** How sure the compiler has to be. Relaxed once established lessons are in. */
  let bar = { trials: minTrials, caution, hunch: false };
  const setBar = (next: typeof bar): void => {
    bar = next;
    drafts.clear();
    measured.clear();
    stale.fill(1);
  };

  const drafts = new Map<number, DraftLesson>();
  const draftOf = (conjunction: number, action: number): DraftLesson => {
    const key = conjunction * kinds + action;
    let draft = drafts.get(key);
    if (!draft) {
      const literals = index.membersOf(conjunction);
      const tentative = bar.hunch || attempts[key] < FIRM_CASES;
      const when = literals.map((literal) => encoded.literals[literal]);
      const tokens = countTokens(renderLesson({ when, action: actions[action], tentative }));
      draft = { conjunction, literals, action, tentative, tokens, credit: 0, inherited: false };
      drafts.set(key, draft);
    }
    return draft;
  };

  const measure = (): Worth[] => {
    const result = chosen.map((draft): Worth => ({
      gain: draft.credit,
      variance: 0,
      governs: 0,
      changes: 0,
    }));
    for (let trial = 0; trial < size; trial += 1) {
      const first = governor[trial];
      if (first === SILENT) continue;
      let second = first - 1;
      while (second >= 0 && !matches(trial, chosen[second].literals)) second -= 1;
      const own = chosen[first].action;
      const fallback = second < 0 ? SILENT : chosen[second].action;
      const entry = result[first];
      entry.governs += trials.counts[trial];
      if (own === fallback) continue;
      entry.changes += trials.counts[trial];
      const action = trials.action[trial];
      if (action === own) entry.gain += worth[trial];
      else if (action === fallback) entry.gain -= worth[trial];
      else continue;
      entry.variance += worth[trial] * worth[trial];
    }
    return result;
  };

  const firstMatch = (trial: number, lessons: readonly DraftLesson[]): number => {
    for (let at = lessons.length - 1; at >= 0; at -= 1)
      if (matches(trial, lessons[at].literals)) return at;
    return SILENT;
  };
  const trialsMatching = (literals: readonly number[]): number[] => {
    if (literals.length === 0) return [...worth.keys()];
    const rarest = literals.reduce((a, b) => (trialsWith[b].length < trialsWith[a].length ? b : a));
    return trialsWith[rarest].filter((trial) => matches(trial, literals));
  };

  const governedBy = (positions: ReadonlySet<number>): number[] => {
    const found: number[] = [];
    for (let trial = 0; trial < size; trial += 1)
      if (positions.has(governor[trial])) found.push(trial);
    return found;
  };

  /** Switch to a list that differs from `chosen` only inside `affected` trials. */
  const adopt = (next: DraftLesson[], affected: readonly number[]): void => {
    const moved = new Map(next.map((draft, at) => [draft, at]));
    const newPosition = Int32Array.from(chosen, (draft) => moved.get(draft) ?? SILENT);
    const previous = affected.map((trial) => adviceOf(governor[trial]));
    for (let trial = 0; trial < size; trial += 1) {
      if (governor[trial] !== SILENT) governor[trial] = newPosition[governor[trial]];
    }
    chosen = next;
    used = headerTokens + chosen.reduce((sum, draft) => sum + draft.tokens, 0);
    affected.forEach((trial, i) => {
      const at = firstMatch(trial, chosen);
      if (at !== governor[trial]) credit[trial] = 0;
      governor[trial] = at;
      readvise(trial, previous[i], adviceOf(at));
    });
  };

  const add = (winner: DraftLesson, position: number): void => {
    chosen.splice(position, 0, winner);
    used += winner.tokens;
    for (let trial = 0; trial < size; trial += 1) {
      const at = governor[trial];
      if (at >= position) {
        governor[trial] = at + 1;
        continue;
      }
      if (!matches(trial, winner.literals)) continue;
      const previous = adviceOf(at);
      governor[trial] = position;
      credit[trial] = 0;
      readvise(trial, previous, winner.action);
    }
  };

  /**
   * Outcomes often cannot tell two conditions apart: if every spam ticket so far
   * was in English, "spam" and "English" explain them equally well. Say the one
   * that reaches least beyond what was lived.
   */
  const narrowest = (
    draft: DraftLesson,
    placement: Placement,
  ): { draft: DraftLesson; placement: Placement } => {
    let shared: number[] | null = null;
    for (const trial of trialsMatching(draft.literals)) {
      if (governor[trial] >= placement.position || !worked(trial, draft.action)) continue;
      shared = (shared ?? Array.from({ length: encoded.searchable }, (_, id) => id)).filter(
        (literal) => matches(trial, [literal]),
      );
      if (shared.length <= draft.literals.length) break;
    }
    let best = { draft, placement };
    if (!shared || shared.length <= draft.literals.length) return best;
    const consider = (literals: number[], from: number): void => {
      if (literals.length > 0) {
        const conjunction = index.idOf(literals);
        if (
          seen[conjunction] < seen[best.draft.conjunction] &&
          usable[conjunction * kinds + draft.action] >= bar.trials
        ) {
          const other = draftOf(conjunction, draft.action);
          const found = used + other.tokens <= budget ? place(literals, draft.action) : null;
          if (found && found.gain >= placement.gain - 1e-9)
            best = { draft: other, placement: found };
        }
      }
      if (literals.length === draft.literals.length) return;
      for (let at = from; at < shared!.length; at += 1)
        consider([...literals, shared![at]], at + 1);
    };
    consider([], 0);
    return best;
  };

  const grow = (): void => {
    if (!bar.hunch) full = false;
    for (;;) {
      const prospects: number[] = [];
      for (let conjunction = 0; conjunction < index.count; conjunction += 1) {
        if (stale[conjunction]) refresh(conjunction);
        if (prospect[conjunction] > 1) prospects.push(conjunction);
      }
      const promise = (conjunction: number): number =>
        prospect[conjunction] / draftOf(conjunction, prospectAction[conjunction]).tokens;
      const ranked = prospects
        .map((conjunction) => ({ conjunction, promise: promise(conjunction) }))
        .sort((a, b) => b.promise - a.promise || a.conjunction - b.conjunction);
      let fitting: { draft: DraftLesson; score: number } | null = null;
      let blocked: { draft: DraftLesson; score: number; gain: number } | null = null;
      let effort = 0;
      for (const candidate of ranked) {
        if (candidate.promise <= Math.max(fitting?.score ?? 0, blocked?.score ?? 0)) break;
        const draft = draftOf(candidate.conjunction, prospectAction[candidate.conjunction]);
        let placement = measured.get(candidate.conjunction);
        if (placement === undefined) {
          if (effort >= MAX_MEASURED) break;
          effort += 1;
          placement = place(draft.literals, draft.action);
          measured.set(candidate.conjunction, placement);
        }
        if (!placement) continue;
        const score = placement.gain / draft.tokens;
        if (used + draft.tokens <= budget) {
          if (score > (fitting?.score ?? 0)) fitting = { draft, score };
        } else if (score > (blocked?.score ?? 0)) {
          blocked = { draft, score, gain: placement.gain };
        }
      }
      if (blocked && blocked.score > (fitting?.score ?? 0) && makeRoom(blocked.draft, blocked.gain))
        continue;
      if (!fitting) {
        if (blocked && !bar.hunch) full = true;
        return;
      }
      // Positions shift as lessons are inserted, so find this one's place afresh.
      const placement = place(fitting.draft.literals, fitting.draft.action);
      if (!placement) {
        measured.set(fitting.draft.conjunction, null);
        continue;
      }
      const { draft, placement: final } = narrowest(fitting.draft, placement);
      add(draft, final.position);
    }
  };

  /** Give up the least valuable lessons when a better one needs their tokens. */
  const makeRoom = (wanted: DraftLesson, gain: number): boolean => {
    const values = measure();
    const order = values
      .map((_, at) => at)
      .sort((a, b) => values[a].gain / chosen[a].tokens - values[b].gain / chosen[b].tokens);
    const out = new Set<number>();
    let freed = 0;
    let lost = 0;
    for (const at of order) {
      if (used - freed + wanted.tokens <= budget) break;
      out.add(at);
      freed += chosen[at].tokens;
      lost += Math.max(0, values[at].gain);
    }
    // Demand a clear improvement so that room is not traded back and forth.
    if (used - freed + wanted.tokens > budget || lost * 1.25 + 1 >= gain) return false;
    const before = chosen;
    const affected = governedBy(out);
    const credits = affected.map((trial) => credit[trial]);
    adopt(
      chosen.filter((_, at) => !out.has(at)),
      affected,
    );
    const placement = place(wanted.literals, wanted.action);
    if (!placement || placement.gain <= lost) {
      adopt(before, affected);
      affected.forEach((trial, i) => (credit[trial] = credits[i]));
      return false;
    }
    add(wanted, placement.position);
    return true;
  };

  const passedOnEvidence = (draft: DraftLesson): Record<string, SourceTally> =>
    passedOn.get(lessonId(toLesson(draft)))?.evidence ?? {};
  const idOf = (trial: number): string => decisions[trials.decision[trial]].id;
  /** Decisions an ancestor has already counted for a lesson. */
  const countedFor = (draft: DraftLesson): Set<string> =>
    new Set(Object.values(passedOnEvidence(draft)).flatMap((tally) => tally.decisions));

  /** What was lived about each lesson's advice, here and before, once per source. */
  const records = (): Array<Map<string, SourceTally>> => {
    const heard = chosen.map(countedFor);
    const found = chosen.map(
      (draft) =>
        new Map(
          Object.entries(passedOnEvidence(draft)).map(([source, tally]) => [
            source,
            { ...tally, decisions: [...tally.decisions] },
          ]),
        ),
    );
    for (let trial = 0; trial < size; trial += 1) {
      const at = governor[trial];
      if (
        at === SILENT ||
        retired[trial] ||
        trials.action[trial] !== chosen[at].action ||
        heard[at].has(idOf(trial))
      )
        continue;
      // Revoking from the lessons alone counts sources in these tallies, so a retold success is nobody's.
      if (trials.outcome[trial] >= 0.5 && retold.has(decisions[trials.decision[trial]])) continue;
      const tally = found[at].get(sourceOf(trial)) ?? { ...noEvidence(), decisions: [] };
      found[at].set(sourceOf(trial), tally);
      count(tally, trial);
      tally.decisions.push(idOf(trial));
    }
    return found;
  };

  /** Whether a line above answers every situation this one could. */
  const unreachable = (draft: DraftLesson, at: number): boolean =>
    chosen.some(
      (above, i) => i > at && above.literals.every((literal) => draft.literals.includes(literal)),
    );

  /** Drop lines whose absence would cost nothing. */
  const prune = (): boolean => {
    const values = measure();
    const lived = records();
    const kept = chosen.filter((draft, at) => {
      const { gain, governs, changes } = values[at];
      if (unreachable(draft, at)) return false;
      const record = [...lived[at].values()];
      if (minSources > 1 && vouchers(record, guess) < minSources) return false;
      // It may only have been spared the failures of the line below, never tried itself.
      if (!draft.inherited && weigh(record).cases === 0) return false;
      // Failures add up over generations, even when each of them saw only a few.
      if (draft.inherited && discredited(record)) return false;
      // Too little has been lived here to overrule the agent that passed it on.
      if (draft.inherited && governs < FIRM_CASES) return gain > 0;
      return changes > 0 && gain > 0;
    });
    if (kept.length === chosen.length) return false;
    const dropped = new Set(chosen.flatMap((draft, at) => (kept.includes(draft) ? [] : [at])));
    adopt(kept, governedBy(dropped));
    return true;
  };

  /**
   * Replace lessons that are fragments of one broader rule with that rule.
   * Worth it when the loss is less than the freed tokens would earn elsewhere.
   */
  const merge = (): boolean => {
    let merged = false;
    const tried = new Set<string>();
    let price = -1;
    for (;;) {
      const families = new Map<string, { literals: number[]; action: number; members: number[] }>();
      chosen.forEach((draft, at) => {
        if (draft.inherited || draft.literals.length < 2) return;
        for (const dropped of draft.literals) {
          const literals = draft.literals.filter((literal) => literal !== dropped);
          const key = `${literals.join(',')}>${draft.action}`;
          if (tried.has(key)) continue;
          const family = families.get(key) ?? { literals, action: draft.action, members: [] };
          families.set(key, family);
          family.members.push(at);
        }
      });
      const ranked = [...families.entries()]
        .filter(([, { members }]) => members.length > 1)
        .sort(([a, x], [b, y]) => y.members.length - x.members.length || compareText(a, b));
      if (ranked.length === 0) return merged;
      if (price < 0) {
        price = Math.min(...measure().map(({ gain }, at) => Math.max(0, gain) / chosen[at].tokens));
      }
      let accepted = false;
      for (const [key, { literals, action, members }] of ranked) {
        tried.add(key);
        const broad = draftOf(index.idOf(literals), action);
        const saved = members.reduce((sum, at) => sum + chosen[at].tokens, 0) - broad.tokens;
        // The fragments all lie inside the broad rule, so nothing else can change.
        const affected = trialsMatching(literals);
        let best: DraftLesson[] | null = null;
        let bestChange = -price * saved;
        for (const position of new Set([members[0], members[members.length - 1]])) {
          const candidate = chosen.flatMap((draft, at) => [
            ...(at === position ? [broad] : []),
            ...(members.includes(at) ? [] : [draft]),
          ]);
          let change = 0;
          for (const trial of affected) {
            const taken = trials.action[trial];
            const before = adviceOf(governor[trial]);
            const at = firstMatch(trial, candidate);
            const after = at === SILENT ? kinds : candidate[at].action;
            change +=
              (Number(after === taken) - Number(before === taken)) * worth[trial] - credit[trial];
          }
          if (change > bestChange) [best, bestChange] = [candidate, change];
        }
        if (!best) continue;
        adopt(best, affected);
        merged = true;
        accepted = true;
        break;
      }
      if (!accepted) return merged;
      price = -1;
    }
  };

  /** Stop counting trials from before a lesson's outcomes changed. */
  const retireOutdated = (): boolean => {
    const n = new Uint32Array(chosen.length * EPOCHS);
    const s = new Float64Array(chosen.length * EPOCHS);
    for (let trial = 0; trial < size; trial += 1) {
      const at = governor[trial];
      if (at === SILENT || retired[trial] || !trials.counts[trial]) continue;
      if (trials.action[trial] !== chosen[at].action) continue;
      n[at * EPOCHS + trials.epoch[trial]] += 1;
      s[at * EPOCHS + trials.epoch[trial]] += trials.outcome[trial];
    }
    const since = chosen.map((_, at) => stableSince(n, s, at * EPOCHS));
    let any = false;
    for (let trial = 0; trial < size; trial += 1) {
      const at = governor[trial];
      if (at === SILENT || retired[trial] || trials.epoch[trial] >= since[at]) continue;
      worth[trial] = 0;
      retired[trial] = 1;
      any = true;
    }
    return any;
  };

  const inheritedDrafts = (): DraftLesson[] => {
    const ids = new Map(
      encoded.literals.map((l, id) => [JSON.stringify([l.attribute, l.value]), id]),
    );
    const kept: DraftLesson[] = [];
    let tokens = headerTokens;
    crowdedOut = false;
    for (const lesson of inherited) {
      if (lesson.tentative && !hunches) continue;
      const record = Object.values(passedOn.get(lessonId(lesson))?.evidence ?? {});
      if (discredited(record)) continue;
      const literals = lesson.when.map((c) => ids.get(JSON.stringify([c.attribute, c.value]))!);
      const elsewhere = record.filter(
        (tally) =>
          weigh([tally]).cases > tally.decisions.length ||
          !tally.decisions.every((id) => byId.has(id)),
      );
      // This log holds everything behind the lesson, so it can speak for itself.
      if (record.length > 0 && elsewhere.length === 0) continue;
      const { cases, right } = weigh(elsewhere, MOST_PER_SOURCE);
      const reliability = cases > 0 ? right / cases : 1;
      const cost = countTokens(renderLesson(lesson));
      if (tokens + cost > budget) {
        crowdedOut = true;
        continue;
      }
      tokens += cost;
      kept.push({
        conjunction:
          literals.length <= 3 && literals.every((literal) => literal < encoded.searchable)
            ? index.idOf(literals)
            : -1 - kept.length,
        literals,
        action: actions.indexOf(lesson.action),
        tentative: lesson.tentative,
        tokens: cost,
        credit:
          (lesson.tentative ? INHERITED_TENTATIVE_TRIALS : INHERITED_TRIALS) *
          Math.max(0, reliability - guess),
        inherited: true,
      });
    }
    return kept.reverse();
  };

  for (let round = 0; ; round += 1) {
    chosen = inheritedDrafts();
    reset();
    setBar({
      trials: hunches ? minTrials : Math.max(minTrials, FIRM_CASES),
      caution,
      hunch: false,
    });
    for (let pass = 0; pass < PRUNE_ROUNDS; pass += 1) {
      grow();
      const pruned = prune();
      if (!merge() && !pruned) break;
    }
    if (round >= DRIFT_ROUNDS || !retireOutdated()) break;
  }

  if (hunches) {
    setBar({
      trials: Math.ceil(minTrials / 2),
      caution: Math.min(caution, HUNCH_CAUTION),
      hunch: true,
    });
    grow();
    prune();
  }
  // Dropping a lesson leaves its trials to others, which may complete or undo them.
  while (prune());

  const markWeak = (draft: DraftLesson): void => {
    const tokens = countTokens(renderLesson({ ...toLesson(draft), tentative: true }));
    if (used + tokens - draft.tokens > budget) return;
    used += tokens - draft.tokens;
    draft.tokens = tokens;
    draft.tentative = true;
  };

  // An inherited lesson earns or loses its mark only through outcomes lived here.
  // Being passed on, however often, changes nothing.
  chosen.forEach((draft, at) => {
    if (!draft.inherited) return;
    const heard = countedFor(draft);
    const fallback = chosen.slice(0, at);
    let cases = 0;
    let right = 0;
    let gain = 0;
    let variance = 0;
    for (let trial = 0; trial < size; trial += 1) {
      if (governor[trial] !== at || retired[trial]) continue;
      // What the ancestors already counted is not news.
      if (draft.tentative && heard.has(idOf(trial))) continue;
      const agrees = trials.action[trial] === draft.action;
      if (agrees) {
        cases += 1;
        right += trials.outcome[trial];
      }
      if (!draft.tentative) continue;
      const below = firstMatch(trial, fallback);
      const otherwise = below === SILENT ? SILENT : fallback[below].action;
      if (otherwise === draft.action || (!agrees && trials.action[trial] !== otherwise)) continue;
      gain += agrees ? worth[trial] : -worth[trial];
      variance += worth[trial] * worth[trial];
    }
    if (draft.tentative) {
      // Firm only if what was lived here would have established it from nothing.
      if (cases >= FIRM_CASES && gain - caution * Math.sqrt(variance) > 1) draft.tentative = false;
    } else if (
      cases >= minTrials &&
      right <= cases * leastSuccess(Object.values(passedOnEvidence(draft)), guess)
    )
      markWeak(draft);
  });

  if (!hunches && chosen.some(({ tentative }) => tentative)) {
    const weak = new Set(chosen.flatMap(({ tentative }, at) => (tentative ? [at] : [])));
    adopt(
      chosen.filter(({ tentative }) => !tentative),
      governedBy(weak),
    );
    while (prune());
  }

  const evidenceOf = records();
  const ordered = chosen
    .map((draft, at) => ({ draft, at, lesson: toLesson(draft), evidence: evidenceOf[at] }))
    .reverse();
  const revokedSources = new Set(options.revocations?.map(({ source }) => source));
  /** Decisions lived from each epoch on. */
  const since = new Float64Array(EPOCHS + 1);
  for (let trial = 0; trial < size; trial += 1) since[trials.epoch[trial]] += trials.counts[trial];
  for (let epoch = EPOCHS - 1; epoch >= 0; epoch -= 1) since[epoch] += since[epoch + 1];
  const compatible = (a: Lesson, b: Lesson): boolean =>
    !a.when.some((x) => b.when.some((y) => x.attribute === y.attribute && x.value !== y.value));
  const covers = (broad: Lesson, narrow: Lesson): boolean =>
    broad.when.every((x) =>
      narrow.when.some((y) => x.attribute === y.attribute && x.value === y.value),
    );

  return finish(
    ordered.map(({ draft, at, lesson, evidence }, position): LessonProvenance => {
      const id = lessonId(lesson);
      const before = passedOn.get(id);
      const alternatives = noEvidence();
      const others = new Map<number, Map<string, Tally>>();
      const counterexamples: LessonProvenance['counterexamples'] = [];
      const fallback = chosen.slice(0, at);
      let firstEpoch = EPOCHS;
      let gain = 0;
      let variance = 0;
      for (let trial = size - 1; trial >= 0; trial -= 1) {
        // Only where this lesson has the last word: elsewhere the outcome says
        // nothing about it, and revoking a source there must not cost it support.
        if (retired[trial] || governor[trial] !== at) continue;
        firstEpoch = Math.min(firstEpoch, trials.epoch[trial]);
        const { id: decisionId, source } = decisions[trials.decision[trial]];
        const agrees = trials.action[trial] === draft.action;
        if (!agrees) {
          const other = others.get(trials.action[trial]) ?? new Map<string, Tally>();
          others.set(trials.action[trial], other);
          const tally = other.get(source) ?? noEvidence();
          other.set(source, tally);
          count(tally, trial);
          count(alternatives, trial);
        } else if (trials.outcome[trial] < 0.5 && counterexamples.length < MAX_COUNTEREXAMPLES) {
          counterexamples.push({ id: decisionId, source });
        }
        // Only what was really done can say what the lesson changes.
        if (!trials.counts[trial]) continue;
        const below = firstMatch(trial, fallback);
        const otherwise = below === SILENT ? SILENT : fallback[below].action;
        if (otherwise === draft.action || (!agrees && trials.action[trial] !== otherwise)) continue;
        gain += agrees ? plain[trial] : -plain[trial];
        variance += plain[trial] * plain[trial];
      }
      // One loud source must not hide that several others saw something else.
      const own = weigh(evidence.values(), MOST_PER_SOURCE).right;
      // Worth mentioning only when it worked nearly as often, not for a rare exception.
      const [rival] = [...others]
        .map(([action, bySource]) => ({
          action,
          bySource,
          ...weigh(bySource.values(), MOST_PER_SOURCE),
        }))
        .filter(
          ({ cases, right }) =>
            cases * 2 >= minTrials && right * 2 > cases && right * RIVAL_SHARE >= own,
        )
        .sort((a, b) => b.right - a.right || a.action - b.action);
      const share = 1 / Math.max(1, since[Math.min(firstEpoch, EPOCHS)]);
      const margin = 1.96 * Math.sqrt(variance);
      return {
        id,
        lesson,
        evidence: Object.fromEntries([...evidence].sort(([a], [b]) => compareText(a, b))),
        alternatives,
        ...(rival
          ? {
              rival: {
                action: actions[rival.action],
                sources: vouchers(rival.bySource.values(), guess),
                ...total(rival.bySource.values()),
              },
            }
          : {}),
        validFrom: encoded.epochStart(firstEpoch === EPOCHS ? 0 : firstEpoch),
        silentWhen: ordered
          .slice(0, position)
          .filter(
            (above) => above.lesson.action !== lesson.action && compatible(above.lesson, lesson),
          )
          .map((above) => above.lesson.when),
        counterexamples: [...counterexamples, ...(before?.counterexamples ?? [])]
          .filter(
            (failure, i, all) =>
              !revokedSources.has(failure.source) &&
              all.findIndex((other) => other.id === failure.id) === i,
          )
          .slice(0, MAX_COUNTEREXAMPLES),
        // Until it is tried here, the best estimate is the one passed on.
        effect:
          firstEpoch === EPOCHS
            ? (before?.effect ?? { mean: 0, low: 0, high: 0 })
            : { mean: gain * share, low: (gain - margin) * share, high: (gain + margin) * share },
        parents: ordered
          .slice(position + 1)
          .filter((below) => covers(below.lesson, lesson))
          .map((below) => lessonId(below.lesson)),
      };
    }),
  );
}
