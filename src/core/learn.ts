import { evenBeforeUpgrade, runBeliefs, withBeliefs } from '../adapters/shared/beliefs.js';
import { KEPT } from '../adapters/shared/input.js';
import type { BeliefProgram, Principal, Ref, SourceInput } from '../contracts/belief.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import { ConflictError } from '../contracts/errors.js';
import { matchesScope, normalizeScope, type MemoryScope } from '../contracts/identity.js';
import { atomically, call, later, now, type Calls } from '../contracts/native-sync.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type {
  FactConfidence,
  FactType,
  KnowledgeClass,
  KnowledgeMemory as Fact,
  NewKnowledgeMemory as NewFact,
} from '../contracts/types.js';
import { admit, claimKey, derive } from './belief/admit.js';
import { settle, trustIn } from './belief/commit.js';
import { divideAgain } from './claims/divide.js';
import { learn, type Learned, type Lesson } from './belief/extract.js';
import { believed } from './belief/graph.js';
import { ask, type Program } from './belief/program.js';
import { isSeen, type Reader } from './belief/report.js';
import { admitAsWritten, wordsToFind, type NormalizedExtractedFact } from './extractor.js';
import { bearingOf, readFrames, wordsAround } from './frames.js';
import { isFirm } from './claims/statements.js';

export type Store = StorageAdapter | AsyncStorageAdapter;

export const programOn = <T>(
  store: Store,
  program: BeliefProgram<T>,
  scope: MemoryScope,
): T | Promise<T> =>
  store.runBeliefProgram
    ? store.runBeliefProgram(program, scope)
    : runBeliefs(store as AsyncStorageAdapter, program, scope);

/**
 * Runs writes that learn something, in one transaction that has the tenant to itself from its first
 * call, so what they find is still so when they write. An adapter without a belief store runs them
 * one by one: its programs take a transaction each.
 */
export function learning<T>(
  anyAdapter: AsyncStorageAdapter,
  scope: MemoryScope,
  calls: (store: Store) => Calls<T>,
): Promise<T> {
  const settling = () => settle(scope);
  return evenBeforeUpgrade(anyAdapter, async (adapter) => {
    // By itself, because after an upgrade it may have much to do.
    await runBeliefs(adapter, settling, scope);
    if (!adapter.runBeliefProgram) return later(calls(adapter));
    return atomically(adapter, function* (store) {
      yield* call(programOn(store, settling, scope));
      return yield* calls(store);
    });
  });
}

/** The same at once, for what the library offers on a synchronous store alone. */
export function learningNow<T>(
  adapter: StorageAdapter,
  scope: MemoryScope,
  calls: (store: StorageAdapter) => Calls<T>,
): T {
  const store = withBeliefs(adapter);
  store.runBeliefProgram!(() => settle(scope), scope);
  const all = () => now(calls(store));
  return adapter.runBeliefProgram ? adapter.transaction(all) : all();
}

/** So many facts with the same words are looked at for one that says the opposite. */
const LOOKED_AT = 50;

/**
 * Learns a fact from what was said. Only within `learning`. The engine finds by itself what has
 * the same words or the same slot. Its denial in another form is found by the words, and so is
 * what gives another value in the same place. Facts with only some of the words are never needed, and
 * there are more of them the more is known.
 */
export function* learnFrom(store: Store, lesson: Omit<Lesson, 'alike'>): Calls<Learned> {
  const { scope, read } = lesson;
  const options = {
    ...{ limit: LOOKED_AT, everyWord: true },
    ...{ includeProvisional: true, includeDisputed: true },
  };
  const alike = new Map<number, Fact>();
  const frames = readFrames(read.fact);
  const own = wordsToFind(read.fact);
  for (const words of isFirm(read.stance) ? new Set([own, ...wordsAround(frames)]) : []) {
    const found = words ? yield* call(store.searchKnowledge(scope, words, options)) : [];
    for (const { item } of found)
      if (words === own || bearingOf(readFrames(item.fact), frames) === 'replaces')
        alike.set(item.id, item);
  }
  function* program(): Program<Learned> {
    const learned = yield* learn({ ...lesson, alike: [...alike.values()] });
    const { row: whole, outcome } = learned;
    if (!whole || !['learned', 'supported'].includes(outcome)) return learned;
    const divided = yield* divideAgain(whole);
    return divided ? { ...learned, ...divided, outcome: 'withheld' } : learned;
  }
  return yield* call(programOn(store, program, scope));
}

const CLASSES: Record<FactType, KnowledgeClass> = {
  preference: 'preference',
  constraint: 'constraint',
  decision: 'procedure',
  entity: 'identity',
  reference: 'project_fact',
};

const SCORES: Record<FactConfidence, number> = {
  high: 0.85,
  medium: 0.65,
  low: 0.4,
};

/** The row for a fact. How it stands is for the engine to say. */
export const rowFor = (
  scope: MemoryScope,
  read: NormalizedExtractedFact,
  more: Pick<NewFact, 'source'> & Partial<NewFact>,
): NewFact => ({
  ...normalizeScope(scope),
  fact: read.fact,
  fact_type: read.factType,
  knowledge_class: CLASSES[read.factType],
  ...admitAsWritten(read),
  confidence: read.confidence,
  confidence_score: SCORES[read.confidence],
  ...more,
});

/** What a host keeps of a model is more than a guess of the model, though nobody has stated it. */
export function* keep(store: Store, row: Fact): Calls<Fact> {
  if (!['candidate', 'provisional'].includes(row.knowledge_state)) return row;
  if (row.knowledge_state === 'provisional' && row.verification_notes === KEPT) return row;
  const patch = {
    knowledge_state: 'provisional' as const,
    trust_score: trustIn('provisional', 0),
    verification_notes: KEPT,
  };
  return (yield* call(store.updateKnowledgeMemory(row.id, patch))) ?? row;
}

/** Whether the claim was held in the scope and is not any more. `besides` is a row that does not count. */
export function* isGivenUp(
  scope: MemoryScope,
  claim: NewFact | Fact,
  besides?: number,
): Program<boolean> {
  const near = normalizeScope(scope);
  const nodes = yield* ask({
    op: 'find',
    by: 'claim',
    keys: [claimKey(claim)],
    scope: near,
  });
  const held = nodes.filter((node) => node.ref_id !== besides);
  return held.length > 0 && !held.some(({ standing }) => believed(standing));
}

/**
 * Stores what was concluded from facts, so that it stands while all of them do. Without any it is
 * a model's word, and rests on that too where not `all` that it was drawn from is among them. The
 * caller answers for it that they may be read. Only within `learning`.
 */
export function* conclude(
  store: Store,
  claim: NewFact,
  premises: number[],
  recipe: string,
  all = true,
  surviving?: Fact[],
): Calls<Fact> {
  const by: Principal = { id: recipe, voice: 'model' };
  const statement: SourceInput = {
    ref: null,
    origin: by.id,
    voice: by.voice,
    occasion: null,
    stance: 'asserted',
    saidAt: null,
  };
  const facts = premises.map((id): Ref => ({ kind: 'fact', id }));
  const from = all ? facts : [...facts, statement];
  const about = {
    scope: claim,
    principal: by,
  };
  const program = function* () {
    const { row } =
      facts.length > 0
        ? yield* derive({ ...about, out: { claim }, from, recipe })
        : yield* admit({
            ...about,
            statement,
            claim,
            role: 'for',
          });
    return (yield* divideAgain(row!)) ?? { row: row!, left: [] };
  };
  const { row, left } = yield* call(programOn(store, program, claim));
  surviving?.push(...left);
  const isGuess = claim.knowledge_state === 'candidate' && row.fact_subject === claim.fact_subject;
  if (!isGuess || !['provisional', 'candidate'].includes(row.knowledge_state)) return row;
  // Without anybody's word for it, it waits for somebody to confirm it.
  const patch = {
    knowledge_state: 'candidate',
    trust_score: 0,
  } as const;
  return (yield* call(store.updateKnowledgeMemory(row.id, patch))) ?? row;
}

/** What is stated has a row, if only the one that a ruling keeps out. */
export type Stated = Learned & { row: Fact };

interface Lines {
  read: NormalizedExtractedFact;
  claim: NewFact;
  statement: SourceInput;
}

/** Learns facts that somebody states or keeps on purpose, each from one statement. */
export function learnStated(
  adapter: AsyncStorageAdapter,
  scope: MemoryScope,
  stated: Lines[],
): Promise<Stated[]> {
  return learning(adapter, scope, (store) => learnLines(store, scope, stated));
}

/** The same within `learning`. */
export function* learnLines(store: Store, scope: MemoryScope, stated: Lines[]): Calls<Stated[]> {
  const learned: Stated[] = [];
  for (const { statement, ...lesson } of stated) {
    const said = [{ statement, role: 'for' as const }];
    const { row, ...done } = yield* learnFrom(store, {
      scope,
      ...lesson,
      said,
    });
    if (!row) throw new ConflictError(`Memory: nothing was stored for '${lesson.read.fact}'`);
    const isKept = lesson.claim.verification_notes === KEPT;
    learned.push({ ...done, row: isKept ? yield* keep(store, row) : row });
  }
  return learned;
}

/** What a text proves to be from the memory: the fact, and all rows of the tenant it is from. */
export interface Proven {
  row: Fact;
  from: Map<number, Proven[]>;
  here?: number;
}

/**
 * Learns what an export of a memory says, which is no new word for it. What this scope holds stays
 * as it is. A copy rests on each fact that the export proves to be from, wherever it is held: who
 * has the proof has its words. It also rests on what the reader may see elsewhere in the tenant,
 * and stands while one of them does. The rest is said by the text, also what is held where the
 * reader may not look, and nothing may tell that it is.
 */
export function* learnExported(
  store: Store,
  reader: Reader,
  line: Lines,
  proven?: Proven,
): Calls<Stated[]> {
  const scope = normalizeScope(reader);
  const { claim } = line;
  const find = () =>
    ask({
      op: 'find',
      by: 'claim',
      keys: [claimKey(claim)],
    });
  const held = yield* call(programOn(store, find, scope));
  const latest = (nodes: typeof held) => nodes.filter(({ standing }) => believed(standing)).at(-1);
  const here = held.filter((node) => matchesScope(node, scope));
  if (here.length) {
    if (proven) proven.here = (latest(here) ?? here.at(-1)!).ref_id;
    return [];
  }
  // Whoever says a fact again after its correction gets a new row for it.
  const current = (id: number) => {
    const node = held.find(({ ref_id }) => ref_id === id);
    return (node && latest(held.filter((other) => matchesScope(other, node)))?.ref_id) ?? id;
  };
  const seen = held.filter((node) => isSeen(node, reader));
  const best = latest(seen) ?? seen.at(-1);
  const from = new Map<number, number[]>();
  if (best) from.set(best.ref_id, []);
  for (const [source, parents] of proven?.from ?? []) {
    const id = current(source);
    from.set(id, id === source ? parents.flatMap(({ here }) => here ?? []) : []);
  }
  if (from.size === 0) return yield* learnLines(store, scope, [line]);
  let row!: Fact;
  const left: Fact[] = [];
  for (const [id, local] of from)
    row = yield* conclude(store, claim, [id, ...local], 'exported', true, left);
  if (proven) proven.here = row.id;
  return [
    {
      row: yield* keep(store, row),
      left,
      outcome: left.length > 0 ? 'withheld' : 'learned',
      replaced: [],
      disputed: [],
    },
  ];
}
