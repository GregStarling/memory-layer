import type { MemoryScope, NormalizedMemoryScope } from '../contracts/identity.js';
import { normalizeScope } from '../contracts/identity.js';
import type { MonitorPatterns, MonitorPolicy } from '../contracts/policy.js';
import { DEFAULT_MONITOR_POLICY } from '../contracts/policy.js';
import type { Turn, WorkingMemory } from '../contracts/types.js';

export type CompactionAction = 'none' | 'soft' | 'hard';

export type DriftSignalType =
  | 'explicit_subject_change'
  | 'entity_discontinuity'
  | 'unprompted_task_reset'
  | 'long_intra_session_gap';

export type CompletionSignalType =
  'explicit_acknowledgment' | 'deliverable_followed_by_gap' | 'explicit_close';

export type ToolOutputSignalType =
  'single_turn_spike' | 'single_turn_hard_spike' | 'cumulative_surge' | 'code_block';

interface Signal<Type> {
  type: Type;
  detected: boolean;
  turn_id: number | null;
  detail: string;
}

export interface TopicDriftSignal extends Signal<DriftSignalType> {}

export interface TaskCompletionSignal extends Signal<CompletionSignalType> {}

export interface HeavyToolOutputSignal {
  type: ToolOutputSignalType;
  detected: boolean;
  turn_id: number | null;
  token_count: number;
}

export interface ScoreBreakdown {
  turn_count: number;
  token_estimate: number;
  topic_drift: number;
  task_completion: number;
  tool_output: number;
  total: number;
}

export interface CompactionRecommendation {
  action: CompactionAction;
  score: number;
  post_compaction_target_turns: number;
  defer_to_idle: boolean;
  reason: string;
}

export interface MonitorInput {
  scope: MemoryScope;
  session_id: string;
  active_turns: Turn[];
  latest_working_memory?: WorkingMemory | null;
  now?: number;
}

export interface ContextHealthReport {
  scope: NormalizedMemoryScope;
  session_id: string;
  assessed_at: number;
  active_turn_count: number;
  recent_turn_count: number;
  active_token_estimate: number;
  recent_token_estimate: number;
  max_single_turn_tokens: number;
  avg_tokens_per_turn: number;
  heavy_output_turn_count: number;
  heavy_output_token_sum: number;
  topic_drift_signals: TopicDriftSignal[];
  topic_drift_signal_count: number;
  topic_drift_detected: boolean;
  task_completion_signals: TaskCompletionSignal[];
  task_completion_detected: boolean;
  tool_output_signals: HeavyToolOutputSignal[];
  tool_output_detected: boolean;
  score_breakdown: ScoreBreakdown;
  below_floor: boolean;
  floor_reason: string | null;
  recommendation: CompactionRecommendation;
}

type Policy = Omit<Required<MonitorPolicy>, 'customPatterns'>;

const DEFAULT_PATTERNS: MonitorPatterns = {
  subjectChange: [
    /\bactually,?\s+(let'?s|can we|i want to)\b/i,
    /\bchanging? (topic|subject|gears)\b/i,
    /\bforget (that|about)\b/i,
    /\bnew topic\b/i,
    /\bswitching to\b/i,
    /\bmoving on\b/i,
    /\bdifferent question\b/i,
    /\bunrelated,? but\b/i,
    /\boff topic,? but\b/i,
    /\bsomething (else|different)\b/i,
  ],
  taskReset: [
    /\b(start|begin) (over|fresh|from scratch)\b/i,
    /\bscrap (that|this|it|everything)\b/i,
    /\blet'?s (try|do) something (else|new|different)\b/i,
    /\bnever\s?mind\b/i,
  ],
  acknowledgment: [
    /\b(thanks?|thank you|perfect|great|got it|that'?s? (it|all|what i needed))\b/i,
    /\blooks? good\b/i,
    /\bawesome\b/i,
    /\bexactly\b/i,
  ],
  close: [
    /\b(bye|goodbye|see you|later|done|that'?s? all|signing off|good night|gn)\b/i,
  ],
};

/** The patterns that are looked for, those of the host after our own. */
function resolvePatterns(custom: MonitorPolicy['customPatterns']): MonitorPatterns {
  const added = { ...DEFAULT_MONITOR_POLICY.customPatterns, ...custom };
  const all = (kind: keyof MonitorPatterns) => [
    ...DEFAULT_PATTERNS[kind],
    ...(added[kind] ?? []),
  ];
  return {
    subjectChange: all('subjectChange'),
    taskReset: all('taskReset'),
    acknowledgment: all('acknowledgment'),
    close: all('close'),
  };
}

const absent = <T extends string>(type: T, detail: string) => ({
  type,
  detected: false,
  turn_id: null,
  detail,
});

const found = <T extends string>(type: T, turnId: number | null, detail: string) => ({
  type,
  detected: true,
  turn_id: turnId,
  detail,
});

const tokensOf = (turns: Turn[]): number =>
  turns.reduce((sum, turn) => sum + turn.token_estimate, 0);

const largestOf = (turns: Turn[]): number =>
  turns.reduce((most, turn) => Math.max(most, turn.token_estimate), 0);

/** The first of these turns in which the user says something that a pattern matches. */
function saidIn<T extends string>(
  type: T,
  turns: Turn[],
  patterns: RegExp[],
  none: string,
) {
  for (const { role, content, id } of turns) {
    const pattern =
      role === 'user' && patterns.find((candidate) => candidate.test(content));
    if (pattern) return found(type, id, `Matched: ${pattern.source}`);
  }
  return absent(type, none);
}

function detectEntityDiscontinuity(
  turns: Turn[],
  latestWorkingMemory?: WorkingMemory | null,
  recentWindow = DEFAULT_MONITOR_POLICY.recentWindow,
): TopicDriftSignal {
  if (!latestWorkingMemory || latestWorkingMemory.key_entities.length === 0) {
    return absent(
      'entity_discontinuity',
      'No prior working memory or empty key_entities',
    );
  }

  const recentContent = turns
    .slice(-recentWindow)
    .map((turn) => turn.content.toLowerCase())
    .join(' ');

  const entityWords = latestWorkingMemory.key_entities.flatMap((entity) =>
    entity.toLowerCase().split(/\s+/),
  );
  const matchCount = entityWords.filter((word) => recentContent.includes(word)).length;
  const matchRatio = entityWords.length > 0 ? matchCount / entityWords.length : 1;
  const detected = matchRatio < 0.2;

  return {
    type: 'entity_discontinuity',
    detected,
    turn_id: detected ? (turns.at(-1)?.id ?? null) : null,
    detail: `Entity word overlap: ${Math.round(matchRatio * 100)}% (${matchCount}/${entityWords.length})`,
  };
}

function detectLongIntraSessionGap(turns: Turn[], longest: number): TopicDriftSignal {
  if (turns.length < 2) {
    return absent('long_intra_session_gap', 'Not enough turns to measure gap');
  }

  for (let i = turns.length - 1; i > 0; i -= 1) {
    const gap = turns[i].created_at - turns[i - 1].created_at;
    if (gap >= longest) {
      const detail = `Gap of ${gap}s between turns ${turns[i - 1].id} and ${turns[i].id}`;
      return found('long_intra_session_gap', turns[i].id, detail);
    }
  }

  return absent('long_intra_session_gap', 'No intra-session gap >= 30m');
}

function detectDeliverableFollowedByGap(
  turns: Turn[],
  now: number,
): TaskCompletionSignal {
  if (turns.length < 2) {
    return absent('deliverable_followed_by_gap', 'Not enough turns');
  }

  const last = turns[turns.length - 1];
  if (
    last.role === 'assistant' &&
    last.token_estimate >= 100 &&
    now - last.created_at >= 300
  ) {
    const detail = `Deliverable (${last.token_estimate} tokens) followed by ${now - last.created_at}s gap`;
    return found('deliverable_followed_by_gap', last.id, detail);
  }

  return absent('deliverable_followed_by_gap', 'No deliverable-then-gap pattern');
}

function detectToolOutputSignals(
  window: Turn[],
  policy: Policy,
): HeavyToolOutputSignal[] {
  const { heavySingleTokenSoft: soft, heavySingleTokenHard: hard } = policy;
  const signals: HeavyToolOutputSignal[] = [];

  for (const { id, token_estimate: tokens } of window) {
    if (tokens < Math.min(soft, hard)) continue;
    const type = tokens >= hard ? 'single_turn_hard_spike' : 'single_turn_spike';
    signals.push({ type, detected: true, turn_id: id, token_count: tokens });
  }

  const cumulativeTokens = tokensOf(window);
  if (cumulativeTokens >= policy.heavyCumulativeTokens) {
    signals.push({
      type: 'cumulative_surge',
      detected: true,
      turn_id: window.at(-1)?.id ?? null,
      token_count: cumulativeTokens,
    });
  }

  return signals;
}

function computeScore(
  activeTurnCount: number,
  activeTokenEstimate: number,
  topicDriftDetected: boolean,
  taskCompletionDetected: boolean,
  window: Turn[],
  policy: Policy,
): ScoreBreakdown {
  const largest = largestOf(window);
  const isHeavy =
    largest >= policy.heavySingleTokenSoft ||
    tokensOf(window) >= policy.heavyCumulativeTokens;
  const scores = {
    turn_count: activeTurnCount >= policy.hardTurnThreshold ? 4 : 2,
    token_estimate: activeTokenEstimate >= policy.hardTokenThreshold ? 4 : 2,
    topic_drift: topicDriftDetected ? 2 : 0,
    task_completion: taskCompletionDetected ? 1 : 0,
    tool_output: largest >= policy.heavySingleTokenHard ? 3 : isHeavy ? 2 : 0,
  };
  const total = Object.values(scores).reduce((sum, score) => sum + score);
  return { ...scores, total };
}

const SCORED = [
  ['turns', 'turn_count'],
  ['tokens', 'token_estimate'],
  ['drift', 'topic_drift'],
  ['completion', 'task_completion'],
  ['tool', 'tool_output'],
] as const;

function buildReason(prefix: string, score: ScoreBreakdown): string {
  const parts = SCORED.flatMap(([name, part]) =>
    score[part] > 0 ? [`${name}:+${score[part]}`] : [],
  );
  const detail = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  return `${prefix}: score ${score.total}${detail}`;
}

function buildRecommendation(
  score: ScoreBreakdown,
  floorReason: string | null,
  policy: Policy,
): CompactionRecommendation {
  const recommend = (action: CompactionAction, retained: number, reason: string) => ({
    action,
    score: score.total,
    post_compaction_target_turns: retained,
    defer_to_idle: action === 'soft',
    reason,
  });
  if (floorReason !== null) {
    return { ...recommend('none', 0, `No compaction: ${floorReason}`), score: 0 };
  }
  if (score.total >= policy.hardScoreThreshold) {
    return recommend(
      'hard',
      policy.hardRetainTurns,
      buildReason('Hard trigger', score),
    );
  }
  if (score.total >= policy.softScoreThreshold) {
    return recommend(
      'soft',
      policy.softRetainTurns,
      buildReason('Soft trigger', score),
    );
  }
  return recommend('none', 0, buildReason('Score below threshold', score));
}

export function assessContext(
  input: MonitorInput,
  policyOverrides?: MonitorPolicy,
): ContextHealthReport {
  const policy = { ...DEFAULT_MONITOR_POLICY, ...policyOverrides };
  const scope = normalizeScope(input.scope);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const turns = input.active_turns;
  const activeTurnCount = turns.length;
  const recentTurns = turns.slice(-policy.recentWindow);
  const patterns = resolvePatterns(policyOverrides?.customPatterns);
  const activeTokenEstimate = tokensOf(turns);
  const heavyTurns = turns.filter(
    (turn) => turn.token_estimate >= policy.heavySingleTokenSoft,
  );

  const driftSignals: TopicDriftSignal[] = [
    saidIn(
      'explicit_subject_change',
      recentTurns,
      patterns.subjectChange,
      'No explicit subject change detected',
    ),
    detectEntityDiscontinuity(turns, input.latest_working_memory, policy.recentWindow),
    saidIn(
      'unprompted_task_reset',
      recentTurns,
      patterns.taskReset,
      'No task reset detected',
    ),
    detectLongIntraSessionGap(turns, policy.intraSessionGapSeconds),
  ];
  const topicDriftSignalCount = driftSignals.filter((signal) => signal.detected).length;
  const topicDriftDetected = topicDriftSignalCount >= 2;

  const latest = (count: number): Turn[] => turns.slice(-count).reverse();
  const completionSignals: TaskCompletionSignal[] = [
    saidIn(
      'explicit_acknowledgment',
      latest(5),
      patterns.acknowledgment,
      'No acknowledgment detected',
    ),
    detectDeliverableFollowedByGap(turns, now),
    saidIn('explicit_close', latest(3), patterns.close, 'No explicit close detected'),
  ];
  const taskCompletionDetected = completionSignals.some((signal) => signal.detected);

  const window = turns.slice(-policy.toolLookBack);
  const toolSignals = detectToolOutputSignals(window, policy);

  const floorReason =
    activeTurnCount < policy.floorTurns
      ? `Turn count (${activeTurnCount}) < floor (${policy.floorTurns})`
      : activeTokenEstimate < policy.floorTokens
        ? `Token estimate (${activeTokenEstimate}) < floor (${policy.floorTokens})`
        : null;

  const scoreBreakdown = computeScore(
    activeTurnCount,
    activeTokenEstimate,
    topicDriftDetected,
    taskCompletionDetected,
    window,
    policy,
  );

  return {
    scope,
    session_id: input.session_id,
    assessed_at: now,
    active_turn_count: activeTurnCount,
    recent_turn_count: recentTurns.length,
    active_token_estimate: activeTokenEstimate,
    recent_token_estimate: tokensOf(recentTurns),
    max_single_turn_tokens: largestOf(turns),
    avg_tokens_per_turn:
      activeTurnCount > 0 ? Math.round(activeTokenEstimate / activeTurnCount) : 0,
    heavy_output_turn_count: heavyTurns.length,
    heavy_output_token_sum: tokensOf(heavyTurns),
    topic_drift_signals: driftSignals,
    topic_drift_signal_count: topicDriftSignalCount,
    topic_drift_detected: topicDriftDetected,
    task_completion_signals: completionSignals,
    task_completion_detected: taskCompletionDetected,
    tool_output_signals: toolSignals,
    tool_output_detected: toolSignals.length > 0,
    score_breakdown: scoreBreakdown,
    below_floor: floorReason !== null,
    floor_reason: floorReason,
    recommendation: buildRecommendation(scoreBreakdown, floorReason, policy),
  };
}
