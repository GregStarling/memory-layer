import { WITHDRAWN, type Ref } from '../../contracts/belief.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import type { MemoryScope } from '../../contracts/identity.js';
import type { Turn } from '../../contracts/types.js';
import { evenBeforeUpgrade, runBeliefs } from '../../adapters/shared/beliefs.js';
import { normalizeFactText } from '../extractor.js';
import { BASELESS, hasWords } from '../readable.js';
import { voiceOfRole, type Sentence, type VoiceOf } from '../claims/statements.js';
import { basesOf, lineAt, type Basis } from './admit.js';
import { commit, link, open, refKey } from './commit.js';
import { clausesIn } from '../claims/copies.js';
import { ask, type Program } from './program.js';
import { inForce } from './stand.js';

/** A text made from turns, and what is known of how. */
export interface Drawn {
  scope: MemoryScope;
  out: Ref;
  text: string;
  turns: Turn[];
  /** Which turns a passage was made from, as whoever wrote it says. */
  parts?: { text: string; turnIds: number[] }[];
  voiceOf?: VoiceOf;
}

type Stretch = Pick<Sentence, 'start' | 'end'>;

/** The clauses of a text that say something, or its sentences where they have none. */
const linesIn = (text: string): Sentence[] =>
  clausesIn(text)
    .flatMap(([sentence, ...clauses]) => (clauses.length > 0 ? clauses : [sentence]))
    .filter((line) => !WITHDRAWN.includes(line.text) && /\p{L}/u.test(line.text));

/** The passages of a text in their order, each with the turns that are named for it. */
function passagesIn(text: string, parts: NonNullable<Drawn['parts']>) {
  const passages: { text: string; start: number; turnIds: number[] }[] = [];
  let from = 0;
  const upTo = (end: number) =>
    passages.push({ text: text.slice(from, end), start: from, turnIds: [] });
  for (const part of parts) {
    const start = part.text === '' ? -1 : text.indexOf(part.text, from);
    if (start < 0) continue;
    upTo(start);
    passages.push({ ...part, start });
    from = start + part.text.length;
  }
  upTo(text.length);
  return passages;
}

/** What is left of a turn beside the words that were taken back. */
function* leftOf({ id, content }: Turn): Program<Stretch[]> {
  const rulings = yield* ask({ op: 'rulings', keys: [`turn:${id}`] });
  const gone = rulings
    .filter((ruling) => ruling.act === 'withdraw' && inForce(ruling, rulings))
    .map(({ start_offset: start, end_offset: end }) =>
      start === null || end === null || start < 0 ? [0, content.length] : [start, end],
    )
    .sort(([a], [b]) => a - b);
  let from = 0;
  const left: Stretch[] = [];
  for (const [start, end] of [...gone, [content.length, content.length]]) {
    if (hasWords(content.slice(from, start))) left.push({ start: from, end: start });
    from = Math.max(from, end);
  }
  return left;
}

/**
 * Records of each line of a text what it was made from, so that it falls with that. A line that
 * stands word for word in a turn rests on these words. Another rests on all turns that are named
 * for it or, when none are or they are not among those given, on every one. A text from no turns
 * at all is noted as `BASELESS`.
 */
function* drawn({
  scope,
  out,
  text,
  turns,
  parts = [],
  voiceOf = voiceOfRole,
}: Drawn): Program<void> {
  const draft = yield* open(scope);
  // Summary lines are written together. A retry must preserve the original passage boundaries.
  if (out.kind === 'summary') {
    const prior = yield* draft.graph.find('ref', [refKey(out)]);
    if (prior.some(({ kind }) => kind === 'part')) return;
  }
  if (turns.length === 0) yield* lineAt(draft, out, BASELESS);
  const from = (turn: Turn, stretch: Stretch): Basis => ({
    ref: { kind: 'turn', id: turn.id, ...stretch },
    origin: turn.actor,
    voice: voiceOf(turn),
    occasion: turn.session_id,
    stance: 'asserted',
    saidAt: turn.created_at,
  });
  const words = new Map<string, Basis[]>();
  const whole = new Map<number, Basis[]>();
  for (const turn of turns) {
    const left = yield* leftOf(turn);
    whole.set(
      turn.id,
      left.map((stretch) => from(turn, stretch)),
    );
    for (const { text: said, start, end } of linesIn(turn.content)) {
      if (!left.some((stretch) => stretch.start <= start && end <= stretch.end)) continue;
      const key = normalizeFactText(said);
      words.set(key, [...(words.get(key) ?? []), from(turn, { start, end })]);
    }
  }
  for (const { text: passage, start: at, turnIds } of passagesIn(text, parts)) {
    const isValid = turnIds.length > 0 && turnIds.every((id) => whole.has(id));
    const all = (isValid ? turnIds : [...whole.keys()]).flatMap((id) => whole.get(id)!);
    for (const { text: line, start, end } of linesIn(passage)) {
      const key = normalizeFactText(line);
      const bases = words.get(key)?.map((place) => [place]) ?? [all];
      if (bases[0].length === 0) continue;
      // The steps of a playbook are not taken away on a guess.
      const known = out.kind === 'playbook' && !words.has(key) && !isValid ? null : key;
      const part = yield* lineAt(draft, { ...out, start: at + start, end: at + end }, known);
      for (const basis of bases) {
        const inputs = yield* basesOf(draft, basis, { id: 'memory', voice: 'operator' }, 'private');
        yield* link(draft, part, 'for', inputs, 'drawn');
      }
    }
  }
  yield* commit(draft);
}

/**
 * Records it in a store that can, once its upgrade is done. The turns may be given as they are
 * shown: the store, which gives them whole, is asked for the words that are marked in them.
 */
export const noteLines = (adapter: AsyncStorageAdapter, made: Drawn): Promise<void> =>
  evenBeforeUpgrade(adapter, async (store) => {
    if (!store.runBeliefProgram) return;
    const turns = await Promise.all(
      made.turns.map(async (turn) =>
        turn.content.includes(WITHDRAWN) ? ((await store.getTurnById(turn.id)) ?? turn) : turn,
      ),
    );
    await runBeliefs(store, () => drawn({ ...made, turns }), made.scope);
  });
