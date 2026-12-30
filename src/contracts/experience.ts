/**
 * Experience contracts.
 *
 * A *lived* decision is something that happened: a situation, the action taken,
 * and how it turned out. A *dreamed* decision is something the system imagined
 * while examining its lessons. They are separate types with separate `kind`
 * tags so imagined material can never be counted as evidence.
 */

/** Attribute -> value description of the circumstances of one decision. */
export type Situation = Readonly<Record<string, string>>;

export interface LivedDecision {
  kind: 'lived';
  /** Unique within the ledger. Re-observing an identical decision is a no-op. */
  id: string;
  /** Unit of trust and revocation, e.g. `agent-7/2026-03-10`. */
  source: string;
  /** Position in time. Any monotonic number works; units are the caller's. */
  at: number;
  situation: Situation;
  action: string;
  /** 0 = failed, 1 = succeeded. */
  outcome: number;
  /** The action someone said would have been right, when they said so. */
  correction?: string;
}

export type NewLivedDecision = Omit<LivedDecision, 'kind'>;

/** An imagined situation. Raises a question; is never evidence. */
export interface DreamedDecision {
  kind: 'dreamed';
  /** Lessons this dream puts in tension. */
  lessonIds: string[];
  situation: Situation;
  question: string;
  /** How many lived decisions resemble it. Low means the lessons are untested here. */
  livedSupport: number;
}

export interface Revocation {
  source: string;
  reason: string;
  at: number;
}

/** What the situation of a decision really was. The decision keeps what was believed then. @experimental */
export interface Refiling {
  id: string;
  situation: Situation;
  reason: string;
  at: number;
}

/** One attribute test, e.g. `region = north`. */
export interface Condition {
  attribute: string;
  value: string;
}

/** What was lived about one action. */
export interface Tally {
  /** Times it was really taken, and how often it then worked. */
  trials: number;
  successes: number;
  /** Times another action was taken and someone said it should have been this one. */
  corrections: number;
}

/** What one source showed. */
export interface SourceTally extends Tally {
  /** Ids of the decisions counted. They tell new cases from the same ones heard again. */
  decisions: string[];
}

/** What the inheriting agent reads. Everything here is paid for in tokens. */
export interface Lesson {
  when: Condition[];
  action: string;
  /** Weakly supported lessons are marked in the text so readers can hedge. */
  tentative: boolean;
}

/** Everything known about a lesson that the inheriting agent does not read. */
export interface LessonProvenance {
  /** Hash of the lesson's content: the same lesson has the same id everywhere. */
  id: string;
  lesson: Lesson;
  /**
   * What was lived about the advised action where this lesson decides, by source.
   * Leaves out outcomes set aside because the rules have changed since.
   */
  evidence: Record<string, SourceTally>;
  /** The same for every other action together. */
  alternatives: Tally;
  /**
   * Another action that also worked more often than not in the same situations.
   * Sources disagree here, or the rules changed without a clear break.
   */
  rival?: Tally & { action: string; sources: number };
  /** Earliest time the evidence is still consistent with recent outcomes. */
  validFrom: number;
  /** Situations where a higher-priority lesson speaks instead. */
  silentWhen: Condition[][];
  /** Lived decisions where following the lesson failed. */
  counterexamples: Array<{ id: string; source: string }>;
  /**
   * Estimated change in the share of right decisions from having this lesson,
   * over the time it has held. For an inherited lesson not yet tried here, the
   * estimate passed on with it. All zero if there is none.
   */
  effect: { mean: number; low: number; high: number };
  /** Lower-priority lessons that this one makes an exception to or narrows. */
  parents: string[];
}

export interface ExperienceArtifact {
  /** The complete inheritance. No other input is needed to use it. */
  text: string;
  tokens: number;
  budget: number;
  lessonCount: number;
  /** An established lesson was left out for lack of room, perhaps an exception to one that is in. */
  full: boolean;
}

export interface ExperienceProvenance {
  /** Hash of `artifact.text`; ties the sidecar to exactly one artifact. */
  artifactDigest: string;
  /** Hash of the lived evidence compiled, independent of insertion order. */
  evidenceDigest: string;
  /** In priority order, matching the lines of the artifact. */
  lessons: LessonProvenance[];
  /** Every lesson worked for at least this many sources. Revoking keeps it so. */
  minSources: number;
  /** How often guessing works. A lesson has to do better to be kept. */
  guess: number;
  /**
   * Sources revoked here, and those revoked by whoever passed the lessons on
   * unless this agent has decisions from them itself.
   */
  revocations: Revocation[];
}

export interface CompiledExperience {
  artifact: ExperienceArtifact;
  provenance: ExperienceProvenance;
}

export interface ExperienceDecision {
  /** `null` means no lesson applies and the agent should use its own judgment. */
  action: string | null;
  /** Index of the lesson that spoke, in artifact order. */
  lessonIndex: number | null;
  tentative: boolean;
}
