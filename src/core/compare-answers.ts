/** Compare what two contexts say about the same question, without consulting storage. */
import type {
  BeliefReceipt,
  BeliefRuling,
  KeptAnswer,
  Ref,
} from '../contracts/belief.js';
import type { Callback } from '../contracts/callbacks.js';
import type { KnowledgeMemory } from '../contracts/types.js';
import {
  contentStems,
  stemOf,
  tokenizeSearch,
} from '../adapters/shared/words.js';
import { extractTemporalWindow } from './extractor.js';
import { formatContextForPrompt, LEFT_OUT } from './formatter.js';
import type { MemoryContext } from './memory-context.js';
import { count, namesOf } from './recall.js';
import { isNegative, splitStatements } from './claims/statements.js';
import { refKey } from './belief/commit.js';
import { factsIn, hashOf, shownIn } from './belief/shown.js';
import { allInForce } from './belief/stand.js';

/** Something that an answer is read from, and when it was said and holds. */
interface Source {
  ref: Ref;
  text: string;
  at: number;
  from: number;
  until: number;
}

const toSource = (fact: KnowledgeMemory): Source => ({
  ref: { kind: 'fact', id: fact.id },
  text: fact.fact,
  at: fact.created_at,
  from: fact.valid_from ?? 0,
  until: fact.valid_until ?? Infinity,
});

/** The facts and the statements of a context, the latest first. */
function sourcesIn(context: MemoryContext): Source[] {
  const facts = new Map(factsIn(context).map((fact) => [fact.id, fact]));
  const said = (context.recall?.statements ?? []).map(
    ({ turnId: id, text, saidAt: at }) => {
      const windows = splitStatements(text).map((one) =>
        extractTemporalWindow(one.text),
      );
      const from = Math.max(
        0,
        ...windows.map((window) => window.valid_from ?? 0),
      );
      const until = Math.min(
        ...windows.map((window) => window.valid_until ?? Infinity),
      );
      return { ref: { kind: 'turn' as const, id }, text, at, from, until };
    },
  );
  return [...[...facts.values()].map(toSource), ...said].sort(
    (a, b) => b.at - a.at || b.ref.id - a.ref.id,
  );
}

/** The words of a question that say whom or what it is about: its names, or all if it has none. */
function subjectOf(question: string): Set<string> {
  const asked = contentStems(question);
  const names = namesOf(question)
    .flatMap(tokenizeSearch)
    .map(stemOf)
    .filter((stem) => asked.has(stem));
  return names.length > 0 ? new Set(names) : asked;
}

/** The sources that have all the words of an answer, of those on the subject if there are any. */
function holding(
  sources: Source[],
  question: string,
  answer: string | null,
): Source[] {
  const words = contentStems(answer ?? '');
  const all = sources.filter(
    ({ text }) =>
      words.size > 0 && count(words, contentStems(text)) === words.size,
  );
  const subject = subjectOf(question);
  const onSubject = all.filter(
    ({ text }) => count(contentStems(text), subject) > 0,
  );
  return onSubject.length > 0 ? onSubject : all;
}

/** An answer that was read from a context, and what it rests on: all that held if nothing says it. */
export function restingOn(
  context: MemoryContext,
  question: string,
  said: string | null,
  at: number,
): Required<Pick<KeptAnswer, 'said' | 'restsOn'>> {
  const held = sourcesIn(context).filter(
    ({ from, until }) => from <= at && until > at,
  );
  const sources = said === null ? [] : held;
  const resting = holding(sources, question, said);
  return {
    said,
    restsOn: (resting.length > 0 ? resting : sources).map(({ ref }) => ref),
  };
}

/** When the next of the things in a context begins or ends to hold. */
export function nextDate(context: MemoryContext, at: number): number | null {
  const dates = sourcesIn(context)
    .flatMap(({ from, until }) => [from, until])
    .filter((date) => date > at && date < Infinity);
  return dates.length > 0 ? Math.min(...dates) : null;
}

/**
 * The lines of the prompt, unconfirmed and disputed facts included. Without the first and the last:
 * they are a fence, and its id is another one every time.
 */
const linesOf = (context: MemoryContext): string[] =>
  formatContextForPrompt(context, {
    includeProvisionalKnowledge: true,
    includeDisputedKnowledge: true,
  })
    .split('\n')
    .slice(1, -1)
    .filter((line) => !line.startsWith(LEFT_OUT));

/**
 * The same for two contexts of the same things with the same lines in their prompts, in whatever
 * order. Whoever reads both reads the same answer. What is said again has the same line, and yet it
 * may be the latest word now.
 */
export function seenIn(context: MemoryContext): string {
  const leftOut = new Set(context.recall?.leftOutKnowledgeIds);
  const refs = shownIn(context).filter(
    ({ kind, id }) => kind !== 'fact' || !leftOut.has(id),
  );
  const text = [...new Set([...linesOf(context), ...refs.map(refKey)])]
    .sort()
    .join('\n');
  return hashOf(text);
}

/**
 * Whether it is the old answer in other words: what it rests on is still there, and the words that
 * only one of the two has are of the question or of the reader, not of anything that is in view.
 */
export function isReworded(
  { question, context: { said, restsOn = [] } }: BeliefReceipt,
  now: string | null,
  context: MemoryContext,
): boolean {
  if (!said || !now || isNegative(said) !== isNegative(now)) return false;
  const [before, after] = [contentStems(said), contentStems(now)];
  const inView = new Set(sourcesIn(context).map(({ ref }) => refKey(ref)));
  const asked = contentStems(question);
  const told = contentStems(linesOf(context).join('\n'));
  const isPhrasing = (word: string): boolean =>
    (before.has(word) && after.has(word)) || asked.has(word) || !told.has(word);
  return (
    count(before, after) > 0 &&
    restsOn.every((ref) => inView.has(refKey(ref))) &&
    [...before, ...after].every(isPhrasing)
  );
}

/** What made the answer another one. Null if it is no fact and no statement. */
export function causeOf(
  {
    question,
    asked_at: askedAt,
    context: { shown, restsOn = [], said = null },
  }: BeliefReceipt,
  now: string | null,
  context: MemoryContext,
  {
    rested,
    rulings,
    at,
  }: { rested: KnowledgeMemory[]; rulings: BeliefRuling[]; at: number },
): Callback['because'] {
  const wasShown = new Set(shown.map(refKey));
  const isNew = ({ ref, at: made, from }: Source): boolean =>
    from > askedAt || (made >= askedAt && !wasShown.has(refKey(ref)));
  const sources = sourcesIn(context);
  const saying = holding(sources, question, now);
  const fresh = (saying.length > 0 || now === null ? saying : sources).find(
    isNew,
  );
  const source = fresh ?? saying[0];

  const rests = new Set(restsOn.map(refKey));
  const standing = sources.filter(({ ref }) => rests.has(refKey(ref)));
  const replaced = rested.find(
    (fact) => fact.superseded_by_id !== null || fact.retired_at !== null,
  );
  const since = allInForce(rulings);
  // An older fact also stands again when what had replaced it is gone.
  const isBack =
    source?.ref.kind === 'fact' && !wasShown.has(refKey(source.ref));
  if (
    source &&
    !fresh &&
    (isBack || since.some(({ act }) => act === 'restore'))
  ) {
    return { kind: 'restored', ref: source.ref };
  }
  // What it rests on is shown for as long as it stands, so a ruling has taken it away.
  const isGone = restsOn.length > 0 && standing.length === 0 && !replaced;
  const isCorrected = since.some(
    ({ act, ref_kind: kind, ref_id: id }) =>
      ['withdraw', 'reject', 'refuse', 'close'].includes(act) &&
      (isGone || rests.has(`${kind}:${id}`)),
  );
  if (isCorrected) return { kind: 'corrected', ref: source?.ref ?? restsOn[0] };
  const ended = [...standing, ...rested.map(toSource)].find(
    ({ until }) => until <= at,
  );
  if (ended) return { kind: 'expired', ref: ended.ref };
  const ref = fresh?.ref ?? (replaced && (source ?? toSource(replaced)).ref);
  return ref ? { kind: said === null ? 'new' : 'superseded', ref } : null;
}
