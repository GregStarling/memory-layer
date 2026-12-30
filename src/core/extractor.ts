import { storableText } from '../adapters/shared/input.js';
import type { Stance, Statement } from '../contracts/statement.js';
import type {
  FactConfidence,
  FactType,
  KnowledgeMemory,
  KnowledgeRelation,
} from '../contracts/types.js';
import { bearingOf, readFrames } from './frames.js';
import { contentStems, isStopWord, stemOf, wordsOf } from '../adapters/shared/index.js';
import {
  asSentence,
  claimIn,
  DENIAL_OF,
  claimsOf,
  DOMAIN_GROUPS,
  formStatements,
  isFirm,
  kindOf,
  readStatement,
  readTurns,
  statementRank,
  withoutLead,
  type DomainGroups,
  type StatementClaim,
  type TurnStatements,
  type VoiceOf,
} from './claims/statements.js';

export type { DomainGroups } from './claims/statements.js';

export interface ExtractedFact {
  fact: string;
  factType: FactType;
  confidence: FactConfidence;
  sourceText?: string | null;
  domainGroups?: DomainGroups;
  valid_from?: number | null;
  valid_until?: number | null;
  rationale?: string | null;
  /** What was said that states this fact. @experimental */
  statements?: Statement[];
}

export interface NormalizedExtractedFact extends ExtractedFact {
  subject: string | null;
  attribute: string | null;
  value: string | null;
  normalizedFact: string;
  slotKey: string | null;
  isNegated: boolean;
  stance: Stance;
  /** Its attribute holds one value at a time. */
  exclusive: boolean;
  /** The value it says no longer holds. */
  replaces: string | null;
  valid_from: number | null;
  valid_until: number | null;
  rationale: string | null;
}

/** @experimental */
export interface FormationOptions {
  limit: number;
  /** Whose voice a turn is heard in, if not the one of its role. */
  voiceOf?: VoiceOf;
}

export interface Extractor {
  (summary: string, keyEntities: string[], topicTags: string[]): Promise<ExtractedFact[]>;
  /**
   * Forms facts from the turns themselves. An extractor that has this is not asked about
   * the summary while the turns are there; one that has not decides alone what is a fact.
   * @experimental
   */
  fromTurns?(read: TurnStatements[], options: FormationOptions): ExtractedFact[];
}

/** One fact that cannot be stored as it is must not cost the others. */
export const storableFacts = (facts: ExtractedFact[]): ExtractedFact[] =>
  facts
    .map((found) => ({
      ...found,
      fact: storableText(found.fact),
      sourceText: found.sourceText ?? found.fact,
    }))
    .filter(({ fact }) => fact.trim().length > 0);

export async function extractFacts(
  extractor: Extractor,
  ...input: Parameters<Extractor>
): Promise<ExtractedFact[]> {
  return storableFacts(await extractor(...input));
}

function uniqFacts(facts: ExtractedFact[]): ExtractedFact[] {
  const byText = new Map<string, ExtractedFact>();
  for (const fact of facts) {
    const text = normalizeFactText(fact.fact);
    const key = `${fact.factType}:${text}`;
    if (text && !byText.has(key)) byText.set(key, { ...fact, fact: fact.fact.trim() });
  }
  return [...byText.values()];
}

export function normalizeFactText(fact: string): string {
  return fact
    .trim()
    .replace(/[.?!;:,]+$/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function normalizeFactValue(value: string): string {
  return normalizeFactText(value).replace(/^(?:the|a|an)\s+/g, '');
}

function mergeDomainGroups(customGroups?: DomainGroups): DomainGroups {
  if (!customGroups) return DOMAIN_GROUPS;
  const merged: DomainGroups = { ...DOMAIN_GROUPS };
  for (const [group, values] of Object.entries(customGroups)) {
    merged[group] = [...new Set([...(merged[group] ?? []), ...values])];
  }
  return merged;
}

type Slot = Record<'subject' | 'attribute', string | null>;

export const slotOf = ({ subject, attribute }: Slot): string => `${subject}:${attribute}`;

type Structure = Omit<NormalizedExtractedFact, keyof ExtractedFact | 'normalizedFact'>;

/** What a fact says about what. One that names no subject and attribute gets no slot, so it replaces nothing. */
function readStructure(fact: string, factType: FactType, domainGroups: DomainGroups): Structure {
  const read = readStatement(fact, { domainGroups });
  const { stance, negative, replaces } = read;
  // One that says several things is not what holds the place of any of them.
  const claim = claimsOf(read).length > 1 ? null : read.claim;
  const value = normalizeFactValue(fact) || null;
  const unread = { subject: null, value, stance, isNegated: negative, exclusive: false, replaces };
  if (!claim) {
    // A name and nothing said about it.
    return factType === 'entity' && fact.trim().split(/\s+/).length <= 4
      ? { ...unread, subject: 'entity', attribute: 'entity_name', slotKey: `entity:${value}` }
      : { ...unread, attribute: factType, slotKey: null };
  }
  const { negated: isNegated, exclusive, ...said } = claim;
  const slotKey = exclusive ? slotOf(claim) : `${slotOf(claim)}:${claim.value}`;
  return {
    ...said,
    isNegated,
    exclusive,
    stance,
    replaces,
    slotKey: isFirm(stance) ? slotKey : null,
  };
}

interface TemporalWindow {
  valid_from: number | null;
  valid_until: number | null;
}

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const MONTH =
  '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const monthOf = (name: string): number => MONTHS.indexOf(name.slice(0, 3).toLowerCase());

const day = (year: string, month: number, date: string): TemporalWindow => {
  const start = Date.UTC(+year, month, +date) / 1000;
  return { valid_from: start, valid_until: start + 86400 };
};
const months = (year: string, month: number, count: number): TemporalWindow => ({
  valid_from: Date.UTC(+year, month, 1) / 1000,
  valid_until: Date.UTC(+year, month + count, 1) / 1000 - 1,
});

const QUARTER = /\bQ([1-4])\s+(\d{4})\b/i;
/** "March 1st, 2025", "1 March 2025", "2025-03-01", "Q3 2025" and "March 2025", in the order they are tried. */
const PERIODS: [RegExp, (...parts: string[]) => TemporalWindow][] = [
  [
    new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'i'),
    (month, date, year) => day(year, monthOf(month), date),
  ],
  [
    new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH},?\\s+(\\d{4})\\b`, 'i'),
    (date, month, year) => day(year, monthOf(month), date),
  ],
  [/\b(\d{4})-(\d{2})-(\d{2})\b/, (year, month, date) => day(year, +month - 1, date)],
  [QUARTER, (quarter, year) => months(year, (+quarter - 1) * 3, 3)],
  [new RegExp(`\\b${MONTH}\\s+(\\d{4})\\b`, 'i'), (month, year) => months(year, monthOf(month), 1)],
];

const START_MARKER = /\b(?:starting|as\s+of|effective|beginning|from)\s+/i;
const END_MARKER = /\b(?:until|through|by|before|ending)\s+/i;

function periodIn(text: string, periods = PERIODS): TemporalWindow | null {
  for (const [pattern, read] of periods) {
    const found = pattern.exec(text);
    if (found) return read(...found.slice(1));
  }
  return null;
}

/**
 * When a text says that it holds. Only absolute dates count: "next week" and "until the migration
 * completes" set none.
 */
export function extractTemporalWindow(text: string): TemporalWindow {
  const after = (marker: RegExp): TemporalWindow | null => {
    const found = marker.exec(text);
    return found && periodIn(text.slice(found.index + found[0].length));
  };
  const valid_from = after(START_MARKER)?.valid_from ?? null;
  const valid_until = after(END_MARKER)?.valid_until ?? null;
  const isMarked = valid_from !== null || valid_until !== null;
  const quarter = isMarked
    ? null
    : periodIn(
        text,
        PERIODS.filter(([pattern]) => pattern === QUARTER),
      );
  return quarter ?? { valid_from, valid_until };
}

/** Not "since", which says when more often than why. */
const CAUSES = [
  'because',
  'in order to',
  'the reason (?:is|was|being)',
  'this ensures?',
  'so that',
  'to (?:ensure|prevent|avoid|guarantee|maintain)',
  'due to',
].map((cause) => new RegExp(`\\b${cause}\\s+(.+?)(?:\\.|$)`, 'i'));

/** The first reason that a text gives in so many words, unless it is too short to say much. */
export function extractRationale(text: string): string | null {
  const reasons = CAUSES.map((cause) => cause.exec(text)?.[1].trim() ?? '');
  const isTelling = (reason: string): boolean =>
    reason.length >= 10 && reason.length <= 500 && reason.split(/\s+/).length >= 4;
  return reasons.find(isTelling) ?? null;
}

export function normalizeExtractedFact(fact: ExtractedFact): NormalizedExtractedFact {
  const source = fact.sourceText ?? fact.fact;
  const structure = readStructure(fact.fact, fact.factType, mergeDomainGroups(fact.domainGroups));
  // "until maybe January 2027" sets no date.
  const window = isFirm(structure.stance) ? extractTemporalWindow(source) : null;
  return {
    ...fact,
    ...structure,
    sourceText: source,
    normalizedFact: normalizeFactText(isFirm(structure.stance) ? claimIn(fact.fact) : fact.fact),
    valid_from: fact.valid_from ?? window?.valid_from ?? null,
    valid_until: fact.valid_until ?? window?.valid_until ?? null,
    rationale: fact.rationale ?? extractRationale(source),
  };
}

const STANCE_TAG = 'stance:';

/**
 * A fact from a text that is no conversation, such as a document or an answer somebody chose
 * to keep. Its state is left to the caller, whose default context would not show a lower one.
 */
export function admitAsWritten(read: NormalizedExtractedFact) {
  return {
    fact_subject: read.subject,
    fact_attribute: read.attribute,
    fact_value: read.value,
    normalized_fact: read.normalizedFact,
    slot_key: read.slotKey,
    is_negated: read.isNegated,
    tags: statementTags(read),
  };
}

/** How the statement was meant, for `tags`. */
export const statementTags = ({ stance }: Pick<NormalizedExtractedFact, 'stance'>): string[] => [
  `${STANCE_TAG}${stance}`,
];

export function normalizeKnowledgeMemory(memory: KnowledgeMemory): NormalizedExtractedFact {
  const { fact, fact_subject: subject, fact_attribute: attribute, slot_key: slotKey } = memory;
  const stance = memory.tags.find((tag) => tag.startsWith(STANCE_TAG))?.slice(STANCE_TAG.length);
  const text = {
    fact,
    factType: memory.fact_type,
    confidence: memory.confidence,
    sourceText: fact,
  };
  // One that this version stored was read then. Reading it again would make each compaction slower.
  const read: NormalizedExtractedFact =
    stance === undefined
      ? normalizeExtractedFact(text)
      : {
          ...text,
          ...{ subject, attribute, slotKey, replaces: null, stance: stance as Stance },
          value: memory.fact_value,
          isNegated: memory.is_negated,
          exclusive: slotKey === slotOf({ subject, attribute }),
          normalizedFact: normalizeFactText(fact),
          ...{ valid_from: null, valid_until: null, rationale: null },
        };
  return {
    ...read,
    normalizedFact: memory.normalized_fact ?? read.normalizedFact,
    valid_from: memory.valid_from ?? read.valid_from,
    valid_until: memory.valid_until ?? read.valid_until,
    rationale: memory.rationale ?? read.rationale,
  };
}

/** `postgres` and `postgresql` name the same thing. */
function sameValue(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short === long || (short.length >= 5 && !/\s/.test(long) && long.startsWith(short));
}

/** Does a sentence give this fact's attribute this fact's value, or deny that? */
export function compareWithClaim(
  fact: Pick<NormalizedExtractedFact, 'subject' | 'attribute' | 'value' | 'isNegated'>,
  claim: StatementClaim | null,
): 'same' | 'opposite' | null {
  if (
    !claim ||
    claim.subject !== fact.subject ||
    claim.attribute !== fact.attribute ||
    !sameValue(claim.value, fact.value)
  )
    return null;
  return claim.negated === fact.isNegated ? 'same' : 'opposite';
}

const DENIES = new Set(['never', 'longer', 'anymore', 'any', 'more']);

/** Each word that is looked for costs a search of the index for all of its forms. */
const ENOUGH_WORDS = 4;

/**
 * Words that a text shares with every other that differs from it only in the denial: numbers and
 * long ones, since fewer texts have them.
 */
export function wordsToFind(text: string): string {
  const body = text.replace(DENIAL_OF, '');
  const words = wordsOf(body).filter((word) => !isStopWord(word) && !DENIES.has(stemOf(word)));
  const weight = (word: string) => word.length + (/\d/.test(word) ? 100 : 0);
  return [...new Set(words)]
    .sort((a, b) => weight(b) - weight(a))
    .slice(0, ENOUGH_WORDS)
    .join(' ');
}

/** "We do not require code review" and "We require code review" differ in nothing but the denial. */
function differOnlyInDenial(a: NormalizedExtractedFact, b: NormalizedExtractedFact): boolean {
  const [denial, claim] = a.isNegated ? [a, b] : [b, a];
  if (DENIAL_OF.test(denial.normalizedFact))
    return denial.normalizedFact.replace(DENIAL_OF, '') === claim.normalizedFact;
  if (Math.abs(a.normalizedFact.length - b.normalizedFact.length) > 24) return false;
  const [one, two] = [a, b].map(({ normalizedFact }) =>
    [...contentStems(withoutLead(normalizedFact))].filter((stem) => !DENIES.has(stem)),
  );
  return one.length > 0 && one.length === two.length && one.every((stem) => two.includes(stem));
}

/**
 * How a statement relates to a fact on record. It takes the place of one that gives the same
 * attribute of the same subject another value of the same kind, and of one whose value it says is
 * gone. Two values that only look alike, or two sentences that differ in a word, stand side by side.
 */
export function classifyFactRelation(
  existing: NormalizedExtractedFact,
  candidate: NormalizedExtractedFact,
): KnowledgeRelation {
  if (existing.normalizedFact === candidate.normalizedFact) return 'duplicate';
  if (!isFirm(candidate.stance)) return 'compatible';
  const denied = existing.isNegated !== candidate.isNegated;
  if (denied && differOnlyInDenial(existing, candidate)) return 'conflict';
  if (!isFirm(existing.stance)) return 'compatible';
  const sameSlot =
    candidate.slotKey !== null &&
    existing.subject === candidate.subject &&
    existing.attribute === candidate.attribute;
  if (sameSlot && sameValue(existing.value, candidate.value))
    return denied ? 'conflict' : 'duplicate';
  const answers =
    sameSlot &&
    !(existing.isNegated || candidate.isNegated) &&
    existing.exclusive &&
    candidate.exclusive &&
    kindOf(existing.value!) === kindOf(candidate.value!);
  if (answers) return 'update';
  return bearingOf(readFrames(existing.fact), readFrames(candidate.fact)) === 'replaces'
    ? 'conflict'
    : 'compatible';
}

/**
 * The statements most worth keeping, among equals the latest, in the order in which they were said.
 * Of one that says several things each is a fact, and the limit counts it once.
 */
export function factsFromTurns(
  read: TurnStatements[],
  { limit, voiceOf }: FormationOptions,
  domainGroups: DomainGroups = DOMAIN_GROUPS,
): ExtractedFact[] {
  const statements = formStatements(read, voiceOf);
  const kept = new Set(
    [...statements]
      .reverse()
      .sort((a, b) => statementRank(a) - statementRank(b))
      .slice(0, limit),
  );
  return uniqFacts(
    statements
      .filter((statement) => kept.has(statement))
      .flatMap(({ text, source }) => {
        const speaker = text.slice(0, -source.length);
        return claimsOf(readStatement(source, { domainGroups })).map(
          ({ text: claim, factType }): ExtractedFact => ({
            fact: speaker ? speaker + claim : asSentence(claim),
            factType,
            confidence: ['constraint', 'decision'].includes(factType) ? 'high' : 'medium',
            sourceText: claim,
            domainGroups,
          }),
        );
      }),
  );
}

function createStatementExtractor(domainGroups: DomainGroups): Extractor {
  const fromTurns = (read: TurnStatements[], options: FormationOptions): ExtractedFact[] =>
    factsFromTurns(read, options, domainGroups);
  const fromText = async (summary: string): Promise<ExtractedFact[]> =>
    fromTurns(readTurns([{ role: 'user', actor: 'user', content: summary }], { domainGroups }), {
      limit: Infinity,
    });
  return Object.assign(fromText, { fromTurns });
}

export function createCompositeExtractor(primary: Extractor, fallback: Extractor): Extractor {
  const both: Extractor = async (summary, keyEntities, topicTags) => {
    const [primaryFacts, fallbackFacts] = await Promise.all([
      primary(summary, keyEntities, topicTags),
      fallback(summary, keyEntities, topicTags),
    ]);
    return uniqFacts([...primaryFacts, ...fallbackFacts]);
  };
  if (primary.fromTurns && fallback.fromTurns) {
    both.fromTurns = (read, options) =>
      uniqFacts([
        ...primary.fromTurns!(read, options),
        ...fallback.fromTurns!(read, options),
      ]).slice(0, options.limit);
  }
  return both;
}

export function createEnhancedRegexExtractor(options?: { domainGroups?: DomainGroups }): Extractor {
  const domainGroups = mergeDomainGroups(options?.domainGroups);
  const statements = createStatementExtractor(domainGroups);
  const withNames: Extractor = async (summary, keyEntities, topicTags) =>
    uniqFacts([
      ...(await statements(summary, keyEntities, topicTags)),
      ...keyEntities.map((entity) => ({
        fact: entity,
        factType: 'entity' as const,
        confidence: 'medium' as const,
        sourceText: entity,
        domainGroups,
      })),
    ]);
  return Object.assign(withNames, { fromTurns: statements.fromTurns });
}

export function createHeuristicExtractor(options?: { domainGroups?: DomainGroups }): Extractor {
  return createStatementExtractor(mergeDomainGroups(options?.domainGroups));
}

export function createRegexExtractor(options?: {
  domainGroups?: DomainGroups;
  /** @deprecated Selected the patterns that cut sentences apart. They are gone, and it changes nothing. */
  legacy?: boolean;
}): Extractor {
  return createEnhancedRegexExtractor(options);
}
