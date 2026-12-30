import { createHash } from 'node:crypto';

import { MEMORY_FENCE_CLOSE, MEMORY_FENCE_OPEN } from '../contracts/belief.js';
import { scopeValues } from '../contracts/identity.js';
import type { KnowledgeMemory, WorkItem, WorkingMemory } from '../contracts/types.js';
import type { Callback } from '../contracts/callbacks.js';
import type { ContextInvariant, ContextWarning } from '../contracts/context-contract.js';
import type { HandoffRecord, WorkClaim } from '../contracts/coordination.js';
import type { Profile, ProfileSection } from '../contracts/profile.js';
import type { KnowledgeCopies, MemoryContext } from './memory-context.js';
import { bearingOf, readFrames } from './frames.js';
import { bearsOn, formatStatement, type ContextRecall } from './recall.js';

export interface SessionBootstrap {
  currentObjective: string | null;
  sessionState: MemoryContext['sessionState'];
  workingMemory: WorkingMemory | null;
  relevantKnowledge: KnowledgeMemory[];
  recentSummaries: WorkingMemory[];
  activeObjectives: WorkItem[];
  unresolvedWork: string[];
  coordinationState?: MemoryContext['coordinationState'] | null;
  invariants?: ContextInvariant[];
  warnings?: MemoryContext['warnings'];
  degradedContext?: MemoryContext['degradedContext'];
  profile?: Profile | null;
}

export interface FormatOptions {
  includeCitations?: boolean;
  includeTrustMetadata?: boolean;
  includeProvisionalKnowledge?: boolean;
  includeDisputedKnowledge?: boolean;
  includeEvidenceMarkers?: boolean;
  headingLevel?: 'markdown' | 'plain';
}

function formatHeading(label: string, options?: FormatOptions): string {
  return options?.headingLevel === 'markdown' ? `## ${label}` : `${label}:`;
}

/** Marks a text as memory's own, so that it is known when a host logs it or pastes it. */
function fenced(text: string): string {
  if (text === '') return '';
  // The same text gets the same id, or no prompt could be cached.
  const id = createHash('sha256').update(text).digest('hex').slice(0, 12);
  return `${MEMORY_FENCE_OPEN}${id}>\n${text}\n${MEMORY_FENCE_CLOSE}${id}>`;
}

/** What to say of a fact that was kept on purpose, but that nobody has confirmed. */
export const standingLabel = (state: KnowledgeMemory['knowledge_state']): string[] =>
  state === 'provisional' ? ['unconfirmed'] : [];

/** The scopes beside its own that hold a fact, by the parts of their names that differ. */
const holdersOf = (fact: KnowledgeMemory, copies: KnowledgeCopies = {}): string[] =>
  (copies[fact.id] ?? []).map((scope) => {
    const own = scopeValues(fact);
    return scopeValues(scope)
      .filter((name, i) => name !== own[i])
      .join('/');
  });

/** A section with its heading, or nothing if there is nothing to say in it. */
const section = (label: string, lines: string[], options?: FormatOptions): string[] =>
  lines.length > 0 ? ['', formatHeading(label, options), ...lines] : [];
const listed = (items: string[]): string[] => items.map((item) => `- ${item}`);
const labelled = (label: string, items: string[]): string[] =>
  items.length > 0 ? [`${label}: ${items.join(' | ')}`] : [];
const itemsOf = (claims: WorkClaim[]): string[] =>
  claims.map(({ work_item_id }) => `#${work_item_id}`);
const summariesOf = (handoffs: HandoffRecord[]): string[] => handoffs.map(({ summary }) => summary);

/** The words of a text with all that belongs to them ("db-1", "3.5"), without what ends or quotes them. */
const wordsIn = (text: string): string =>
  ` ${text
    .split(/\s+/)
    .map((word) => word.replace(/^[("'“‘[]+|[.,;:…)"'”’\]]+$/g, ''))
    .filter(Boolean)
    .join(' ')} `;

/** Two texts this long are the same words again, and no name that also stands in another text. */
const TELLING = 20;

/** Tells which texts have not been printed yet, alone or, if they are only quoted, within another. */
function printer(printed: string[] = [], isQuote = true): (text: string) => boolean {
  const texts = printed.map(wordsIn);
  return (text) => {
    const words = wordsIn(text.replace(/(?<!\S)\S*\.{3}$/, ''));
    const isAgain = texts.some(
      (other) => other === words || (isQuote && words.length >= TELLING && other.includes(words)),
    );
    if (!isAgain) texts.push(words);
    return !isAgain;
  };
}

const formatSessionState = (
  { currentObjective, ...state }: MemoryContext['sessionState'],
  isNew: (text: string) => boolean,
): string[] => [
  ...labelled('Objective', [currentObjective ?? ''].filter(Boolean).filter(isNew)),
  ...labelled('Blockers', state.blockers.filter(isNew)),
  ...labelled('Assumptions', state.assumptions.filter(isNew)),
  ...labelled('Pending Decisions', state.pendingDecisions.filter(isNew)),
  ...labelled('Active Tools', state.activeTools.filter(isNew)),
  ...labelled('Recent Outputs', state.recentOutputs.filter(isNew)),
];

const formatDate = (epoch: number): string => new Date(epoch * 1000).toISOString().slice(0, 10);

function formatTemporalQualifier(fact: KnowledgeMemory): string | null {
  const { valid_from: from, valid_until: until } = fact;
  if (from != null && until != null) return `Valid ${formatDate(from)} – ${formatDate(until)}`;
  if (from != null) return `In effect starting ${formatDate(from)}`;
  return until != null ? `Valid until ${formatDate(until)}` : null;
}

/** A fact within a longer one is another fact: "limited to 500", "limited to 500 in March". */
function factPrinter(): (fact: KnowledgeMemory) => boolean {
  const isNew = printer([], false);
  return (fact) => isNew(`${fact.fact} ${formatTemporalQualifier(fact) ?? ''}`);
}

function formatKnowledgeLine(
  fact: KnowledgeMemory,
  options?: FormatOptions,
  marks: string[] = [],
): string {
  const suffix = [...marks, ...standingLabel(fact.knowledge_state)];
  if (options?.includeTrustMetadata) {
    suffix.push(
      `confidence=${fact.confidence}`,
      `score=${fact.confidence_score.toFixed(2)}`,
      `status=${fact.verification_status}`,
      `state=${fact.knowledge_state}`,
      `trust=${fact.trust_score.toFixed(2)}`,
    );
  }
  if (options?.includeEvidenceMarkers && fact.evidence_count > 0) {
    suffix.push(`evidence=${fact.evidence_count}`);
  }
  if (options?.includeCitations) {
    suffix.push(`memory:${fact.id}`);
  }
  const temporal = formatTemporalQualifier(fact);
  if (temporal) suffix.push(temporal);
  return suffix.length > 0 ? `- ${fact.fact} [${suffix.join(', ')}]` : `- ${fact.fact}`;
}

function formatInvariantLine(invariant: ContextInvariant): string {
  const meta = [invariant.severity ?? 'important', invariant.scopeLevel ?? 'scope'].join(', ');
  return `- ${invariant.title}: ${invariant.instruction} [${meta}]`;
}

function formatWarningLine(warning: ContextWarning): string {
  return `- (${warning.severity}) ${warning.message}`;
}

const formatCallback = ({ question, said, now }: Callback): string =>
  `- "${question}" was answered: ${said ?? 'not known'}. Now it is: ${now ?? 'not known'}.`;

const RECALL_RULE =
  'Word for word, oldest first. A later statement replaces an earlier one, and the user is right about what other agents repeat.';

/** Before the number of facts that the prompt does not name. It grows with facts that no reader sees. */
export const LEFT_OUT = 'Stored facts left out';

const formatRecall = (
  { statements, neverMentioned, readAs, leftOutKnowledgeIds }: ContextRecall,
  isCut: boolean,
): string[] => [
  ...(statements.length > 0 ? [RECALL_RULE, ...statements.map(formatStatement)] : []),
  ...(statements.length === 0 && !isCut
    ? ['Nothing that was said here bears on this question.']
    : []),
  ...(neverMentioned.length > 0 ? [`Never mentioned here: ${neverMentioned.join(', ')}.`] : []),
  ...readAs.map(
    ({ word, as }) => `"${word}" was never said here and is read as "${as.join('" or "')}".`,
  ),
  ...(leftOutKnowledgeIds.length > 0
    ? [`${LEFT_OUT}, for they share no word with the question: ${leftOutKnowledgeIds.length}.`]
    : []),
];

/**
 * The context as a text to send with `context.activeTurns`: a recent output that is only one of these
 * turns is not said again, but a blocker is. Give a context without turns if they are not sent.
 */
export function formatContextForPrompt(context: MemoryContext, options?: FormatOptions): string {
  const { recall, activeTurns, currentObjective, coordinationState: coordination } = context;
  const bears = recall ? bearsOn(recall.question) : () => true;
  const unprinted = new Set(
    recall && [
      ...recall.leftOutKnowledgeIds,
      ...recall.statements.flatMap(({ knowledgeIds }) => knowledgeIds),
    ],
  );
  const isPrinted = ({ id }: KnowledgeMemory): boolean => !unprinted.has(id);
  const isNewFact = factPrinter();
  const isNew = printer([
    currentObjective ?? '',
    ...(recall?.statements ?? []).map(({ text }) => text),
  ]);
  const asSection = (label: string, lines: string[]): string[] => section(label, lines, options);
  const isEarlier = (a: KnowledgeMemory, b: KnowledgeMemory): number =>
    a.created_at - b.created_at || a.id - b.id;
  const known = [...context.trustedCoreMemory, ...context.taskRelevantKnowledge]
    .filter(isPrinted)
    .sort(isEarlier)
    .map(({ id, fact }) => ({ id, frames: readFrames(fact) }));
  const questioned = new Set(
    known
      .filter(({ frames }, i) =>
        known.slice(i + 1).some((later) => bearingOf(frames, later.frames)),
      )
      .map(({ id }) => id),
  );
  const marksOf = (fact: KnowledgeMemory): string[] => {
    const holders = holdersOf(fact, context.copies);
    return [
      ...(recall ? [`noted ${formatDate(fact.created_at)}`] : []),
      ...(questioned.has(fact.id) ? ['in conflict with a later one'] : []),
      ...(holders.length > 0 ? [`also held by ${holders.join(', ')}`] : []),
    ];
  };
  /** Next to what was said, facts have dates too, and the latest comes last. */
  const formatFacts = (facts: KnowledgeMemory[]): string[] => {
    const shown = facts.filter((fact) => isPrinted(fact) && isNewFact(fact));
    if (recall) shown.sort(isEarlier);
    shown.forEach(({ fact }) => isNew(fact));
    return shown.map((fact) => formatKnowledgeLine(fact, options, marksOf(fact)));
  };
  /** Not among the turns, nor among the facts that the prompt counts as left out. */
  const isOnlyHere = printer([
    ...activeTurns.map(({ content }) => content),
    ...context.relevantKnowledge.filter((fact) => !isPrinted(fact)).map(({ fact }) => fact),
  ]);
  const isNewState = (text: string): boolean =>
    [text.replace(/^\w+:/, '')].filter(isOnlyHere).some(isNew);
  const { recentOutputs, ...state } = context.sessionState;
  const sessionState = { ...state, recentOutputs: recentOutputs.filter(isOnlyHere) };
  const isCut = context.debugTrace.tokenTrimming.droppedStatementTurnIds?.[0] !== undefined;
  const sections = [
    formatHeading('Mode', options),
    context.mode,
    ...asSection('Current Objective', currentObjective ? [currentObjective] : []),
    ...asSection('Session State', formatSessionState(sessionState, isNew)),
    ...asSection('Safety Invariants', (context.invariants ?? []).map(formatInvariantLine)),
    ...asSection(
      'Context Warnings',
      (context.warnings ?? []).filter(({ severity }) => severity !== 'info').map(formatWarningLine),
    ),
    ...asSection('Look Again', (context.lookAgain ?? []).map(formatCallback)),
    ...asSection('Active State', listed(context.activeState.filter(isNewState))),
    ...asSection(
      'Active Objectives',
      listed(context.activeObjectives.map(({ title, status }) => `${title} (${status})`)),
    ),
    ...(recall ? asSection('What Was Said', formatRecall(recall, isCut)) : []),
    ...asSection('Trusted Core Memory', formatFacts(context.trustedCoreMemory)),
    ...asSection('Task Relevant Knowledge', formatFacts(context.taskRelevantKnowledge)),
    ...asSection(
      'Unresolved Work',
      listed(
        context.unresolvedWork.filter((text) => bears(text) || isOnlyHere(text)).filter(isNew),
      ),
    ),
    ...asSection(
      'Recent Summaries',
      listed(
        context.recentSummaries
          .map(({ summary }) => summary)
          .filter(bears)
          .filter(isNew),
      ),
    ),
    ...asSection(
      'Relevant Playbooks',
      (context.relevantPlaybooks ?? []).flatMap((pb) => [
        `- ${pb.title} (${pb.status})${pb.description ? `: ${pb.description}` : ''}`,
        ...(pb.instructions ? [`  Instructions: ${pb.instructions}`] : []),
        ...(pb.references?.length ? [`  References: ${pb.references.join(', ')}`] : []),
        ...(pb.scripts?.length ? [`  Scripts: ${pb.scripts.join(', ')}`] : []),
      ]),
    ),
    ...asSection(
      'Related Knowledge (via associations)',
      (context.associatedKnowledge ?? [])
        .filter((fact) => isPrinted(fact) && isNewFact(fact))
        .map((fact) => {
          const labels = [
            ...standingLabel(fact.knowledge_state),
            formatTemporalQualifier(fact) ?? [],
          ].flat();
          const suffix = labels.length > 0 ? ` [${labels.join(', ')}]` : '';
          return `- [${fact.knowledge_class}] ${fact.fact} (trust: ${fact.trust_score.toFixed(2)})${suffix}`;
        }),
    ),
    ...asSection('Coordination State', [
      ...labelled('Currently Owned Work', itemsOf(coordination?.ownedClaims ?? [])),
      ...labelled('Handoffs To Review', summariesOf(coordination?.pendingInboundHandoffs ?? [])),
      ...labelled('Work Awaiting Pickup', summariesOf(coordination?.pendingOutboundHandoffs ?? [])),
    ]),
    ...(options?.includeProvisionalKnowledge
      ? asSection('Provisional Knowledge', formatFacts(context.provisionalKnowledge))
      : []),
    ...(options?.includeDisputedKnowledge
      ? asSection('Disputed Knowledge', formatFacts(context.disputedKnowledge))
      : []),
  ];
  // On one line each, or a text of several lines could pass for a statement that was recalled.
  const lines = recall ? sections.map((line) => line.replace(/\s*\n\s*/g, ' ')) : sections;
  return fenced(lines.join('\n'));
}

export function formatBootstrapForPrompt(
  bootstrap: SessionBootstrap,
  options?: FormatOptions,
): string {
  const { coordinationState: coordination, profile } = bootstrap;
  const isNew = printer();
  const asSection = (label: string, lines: string[]): string[] => section(label, lines, options);
  const sections = [
    ...asSection(
      'Bootstrap Objective',
      [bootstrap.currentObjective ?? ''].filter(Boolean).filter(isNew),
    ),
    ...asSection('Bootstrap Session State', formatSessionState(bootstrap.sessionState, isNew)),
    ...asSection('Bootstrap Invariants', (bootstrap.invariants ?? []).map(formatInvariantLine)),
    ...asSection('Bootstrap Warnings', (bootstrap.warnings ?? []).map(formatWarningLine)),
    ...asSection(
      'Bootstrap Working Memory',
      [bootstrap.workingMemory?.summary ?? ''].filter(Boolean),
    ),
    ...asSection(
      'Bootstrap Objectives',
      listed(bootstrap.activeObjectives.map(({ title, status }) => `${title} (${status})`)),
    ),
    ...asSection(
      'Bootstrap Knowledge',
      bootstrap.relevantKnowledge
        .filter(factPrinter())
        .map((fact) => formatKnowledgeLine(fact, options)),
    ),
    ...asSection('Bootstrap Unresolved Work', listed(bootstrap.unresolvedWork.filter(isNew))),
    ...asSection('Bootstrap Coordination', [
      ...labelled('Owned Claims', itemsOf(coordination?.ownedClaims ?? [])),
      ...labelled('Inbound Handoffs', summariesOf(coordination?.pendingInboundHandoffs ?? [])),
      ...labelled('Outbound Handoffs', summariesOf(coordination?.pendingOutboundHandoffs ?? [])),
    ]),
    ...(profile ? asSection('Profile', formatProfile(profile, options)) : []),
  ];
  return fenced(sections.join('\n').trimStart());
}

const PROFILE_SECTIONS: Record<ProfileSection, string> = {
  identity: 'Identity',
  preferences: 'Preferences',
  communication: 'Communication',
  constraints: 'Constraints',
  workflows: 'Workflows',
};

const formatProfile = ({ sections }: Profile, options?: FormatOptions): string[] =>
  (Object.keys(PROFILE_SECTIONS) as ProfileSection[])
    .filter((name) => sections[name].length > 0)
    .flatMap((name) => [
      `  ${PROFILE_SECTIONS[name]}:`,
      ...sections[name].map(({ fact, trustScore, knowledgeState }) => {
        const labels = [
          ...standingLabel(knowledgeState),
          ...(options?.includeTrustMetadata
            ? [`trust=${trustScore.toFixed(2)}`, `state=${knowledgeState}`]
            : []),
        ];
        return `  - ${fact}${labels.length > 0 ? ` [${labels.join(', ')}]` : ''}`;
      }),
    ]);

export function formatContextAsMessages(
  context: MemoryContext,
  options?: FormatOptions,
): Array<{ role: 'system'; content: string }> {
  return [{ role: 'system', content: formatContextForPrompt(context, options) }];
}
