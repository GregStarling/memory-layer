import { contentStems, formsIn } from '../../adapters/shared/words.js';
import type {
  BeliefNode,
  BeliefRuling,
  Copy,
  Principal,
  Written,
} from '../../contracts/belief.js';
import { normalizeScope, type NormalizedMemoryScope } from '../../contracts/identity.js';
import {
  normalizeExtractedFact,
  normalizeFactText,
  type NormalizedExtractedFact,
} from '../extractor.js';
import {
  claimIn,
  isNegative,
  readStance,
  readStatement,
  splitSentences,
  TAKES_BACK,
  type Sentence,
} from './statements.js';
import { lineAt } from '../belief/admit.js';
import { aboutNode, addNode, addRuling, link, NO_KEYS } from '../belief/commit.js';
import type { Draft, NodeFields } from '../belief/commit.js';
import { believed, nodeId } from '../belief/graph.js';
import { ask, type Program } from '../belief/program.js';
import { UNLABELLED_HOST } from '../belief/stand.js';

/** So many texts are read at a time, of all that may say a claim. */
const AT_ONCE = 2_000;
/** A claim of fewer telling words is known again only by all of its words in their order. */
const TELLING = 3;

const BREAK = /[,;:\])]\s+(?:(?:and|but|so)\s+)?|\s[-–—]+\s+|\s(?:and|but|so)\s+/gi;
const BEFORE = /\b(?:used to|formerly|previously|until|was|were)\b/i;

/** The sentences of a text, each followed by its clauses, without the stop at the end. */
export function clausesIn(text: string): Sentence[][] {
  return splitSentences(text).map(({ start, end }) => {
    const sentence = text.slice(start, end);
    const at = (from: number, to: number): Sentence => {
      const words = sentence.slice(from, to).replace(/[\s.!…,;:]+$/, '');
      return { text: words, start: start + from, end: start + from + words.length };
    };
    const clauses: Sentence[] = [];
    let from = 0;
    for (const { 0: gap, index } of sentence.matchAll(BREAK)) {
      clauses.push(at(from, index));
      from = index + gap.length;
    }
    if (from > 0) clauses.push(at(from, sentence.length));
    return [at(0, sentence.length), ...clauses.filter((clause) => clause.text !== '')];
  });
}

export type Clause = Sentence & { claim: NormalizedExtractedFact };

/** What a text claims, sentence by sentence and clause by clause. */
export const claimsMadeIn = (text: string): Clause[] =>
  clausesIn(text)
    .flat()
    .flatMap((clause) => {
      const read = (fact: string) =>
        normalizeExtractedFact({
          fact,
          factType: 'reference',
          confidence: 'medium',
        });
      const claim = read(clause.text.replace(/\*\*([^*\n]+)\*\*/g, '$1'));
      const found = [{ ...clause, claim }];
      // Also check the ordinary “the X Y is Z” wording of an assigned role.
      // Only look up the equivalent claim. Never admit it as another statement.
      const role = claim.slotKey && !claim.isNegated && claim.normalizedFact.match(ROLE);
      if (!role || isNegative(clause.text)) return found;
      const [, owner, value, name] = role;
      return [...found, { ...clause, claim: read(`the ${owner} ${name} is ${value}`) }];
    });

const ROLE =
  /^(.{1,128}?) (?:uses?|runs? on|relies on|has|have) (.{1,128}?) as (?:its|the|their|our) (.{1,128})$/;

/** Finds where a text says what a fact says: in its words, or in others that have all that tell something. */
export function sayingsOf(fact: string): (text: string) => Sentence[] {
  const key = normalizeFactText(claimIn(fact));
  const telling = contentStems(fact);
  const [negative, isPast] = [isNegative(fact), BEFORE.test(fact)];
  function says({ text }: Sentence): boolean {
    const normalized = normalizeFactText(claimIn(text));
    if (normalized === key) return true;
    const role = normalized.match(ROLE);
    if (
      role &&
      !negative &&
      !isNegative(text) &&
      normalizeFactText(`the ${role[1]} ${role[3]} is ${role[2]}`) === key
    )
      return true;
    if (telling.size < TELLING) return false;
    const words = contentStems(text);
    return (
      // A change of subject, object or qualifier can reverse the statement.
      words.size === telling.size &&
      [...telling].every((word) => words.has(word)) &&
      ([...telling].join(' ') === [...words].join(' ') ||
        (/\bis\b/i.test(fact) && /\bis\b/i.test(text))) &&
      isNegative(text) === negative &&
      BEFORE.test(text) === isPast &&
      ['asserted', 'denied', 'attributed'].includes(readStance(text).stance) &&
      !TAKES_BACK.test(text) &&
      readStatement(text).replaces === null
    );
  }
  return (text) =>
    clausesIn(text).flatMap(([sentence, ...clauses]) => {
      if (text[sentence.end] === '?' || sentence.text.endsWith('?')) return [];
      const found = clauses.filter(says);
      return found.length > 0 || !says(sentence) ? found : [sentence];
    });
}

type Home = Pick<Copy, 'kind' | 'id' | 'visibility_class' | 'created_at'> &
  NormalizedMemoryScope;

/** What rests on words that are withdrawn falls. Those that are rejected are only marked. */
export type Place = Sentence & { act: 'withdraw' | 'reject' };

/** A thing that says what a fact says, and where. */
export interface FoundCopy {
  copy: Home;
  places: Place[];
}

/** All of these kinds in the tenant that says what a fact says, links to such facts included. */
export function* copiesOf(
  fact: string,
  kinds: readonly Written[],
): Program<{ copy: Copy; places: Sentence[] }[]> {
  const groups = formsIn(fact);
  if (groups.length === 0) return [];
  const sayings = sayingsOf(fact);
  const found: { copy: Copy; places: Sentence[] }[] = [];
  for (const kind of kinds) {
    const ids = yield* ask({ op: 'holding', kind, groups });
    for (let from = 0; from < ids.length; from += AT_ONCE) {
      for (const copy of yield* ask({
        op: 'copies',
        kind,
        ids: ids.slice(from, from + AT_ONCE),
      })) {
        const places = sayings(copy.text);
        if (places.length > 0) found.push({ copy, places });
      }
    }
  }
  const facts = new Map(
    found.flatMap((it) => (it.copy.kind === 'fact' ? [[it.copy.id, it] as const] : [])),
  );
  if (facts.size === 0) return found;
  const links = yield* ask({ op: 'links', facts: [...facts.keys()] });
  const linked = links.map((link) => {
    const { copy, places } = facts.get(link.facts!.find((id) => facts.has(id))!)!;
    return { copy: { ...link, text: copy.text }, places };
  });
  return [...found, ...linked];
}

type Stretch = Pick<BeliefNode, 'ref_kind' | 'ref_id' | 'start_offset' | 'end_offset'>;

/**
 * What to do about each place where a thing in reach says it. `said` has the stretches the claim was
 * learned from. Withdrawing the matched clause spares independent words in a wider source.
 */
export function* placesToRule(
  { graph }: Draft,
  { kind, id, text }: Copy,
  claim: string | null,
  places: Sentence[],
  said: Stretch[] = [],
): Program<Place[]> {
  if (kind !== 'turn') return places.map((place) => ({ ...place, act: 'reject' }));
  const sources = (yield* graph.find('ref', [`turn:${id}`])).filter(
    (node) => node.kind === 'source',
  );
  const isSaid = ({ start, end }: Sentence) =>
    said.some(
      ({ start_offset: from, end_offset: to }) => from < 0 || (from <= start && end <= to),
    );
  const ruled: Place[] = [];
  for (const place of places) {
    const { start, end } = place;
    const wider = sources.filter(
      ({ start_offset: from, end_offset: to }) =>
        from >= 0 &&
        from <= start &&
        end <= to &&
        /\p{L}/u.test(text.slice(from, start) + text.slice(end, to)),
    );
    // A fact that says more than the claim would fall with the words.
    const readers = yield* graph.readersOf(wider.map(nodeId));
    const divided = new Set(graph.change.rulings.map((ruling) => ruling.node_id));
    const isKept = readers
      .filter((reader) => !divided.has(reader))
      .map((reader) => graph.node(reader))
      .some(
        (node) =>
          node.kind === 'claim' && node.claim_key !== claim && believed(node.standing),
      );
    const act = isKept && !isSaid(place) ? 'reject' : 'withdraw';
    ruled.push({ ...place, act });
  }
  return ruled;
}

/** Rules over the places where a thing says what was rejected, along with the ruling on the claim. */
export function* ruleOver(
  draft: Draft,
  by: Principal,
  { reason, claim_key }: BeliefRuling,
  { copy, places }: FoundCopy,
): Program<void> {
  const home = normalizeScope(copy);
  // By the key of the claim the ruling is found again when that on the claim is undone.
  const along = { claim_key, reason, home_scope: home };
  for (const { text, start, end, act } of places) {
    const place = {
      ref_kind: copy.kind,
      ref_id: copy.id,
      start_offset: start,
      end_offset: end,
    };
    if (act === 'withdraw') {
      addRuling(draft, by, { ...place, ...along, act });
      continue;
    }
    const { kind, id, visibility_class: visibility } = copy;
    const words = normalizeFactText(text);
    const line = yield* lineAt(draft, { kind, id, start, end }, words, visibility, home);
    yield* draft.graph.loadSupports([line.node_id]);
    // Of what nothing was noted until now it is only known that somebody wrote it.
    if (draft.graph.supportsOf(line.node_id).length === 0) {
      const written = {
        ...{
          ...NO_KEYS,
          ...place,
          visibility_class: visibility,
          kind: 'source' as const,
        },
        ...{
          origin: UNLABELLED_HOST.id,
          voice: 'model' as const,
          stance: 'asserted' as const,
        },
        ...{ occasion: null, said_at: copy.created_at, carried_state: null },
      } satisfies NodeFields;
      yield* link(draft, line, 'for', [addNode(draft, written, home).node_id], 'written');
    }
    addRuling(draft, by, {
      ...aboutNode(line, home),
      ...along,
      value_key: null,
      act,
    });
  }
}
