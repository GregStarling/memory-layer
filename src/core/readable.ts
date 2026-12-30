import { CARRIERS, textsOf, wordsOf } from '../adapters/shared/carriers.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import {
  BASIS_CORRECTED,
  WITHDRAWN,
  type BeliefNode,
  type BeliefRead,
  type BeliefReads,
  type BeliefRuling,
  type Written,
} from '../contracts/belief.js';
import {
  matchesScope,
  normalizeScope,
  scopeValues,
  type MemoryScope,
} from '../contracts/identity.js';
import { SchemaUpgradeRequiredError } from '../contracts/errors.js';
import { attempt, later, now, type Calls } from '../contracts/native-sync.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { Association, Playbook, Turn, WorkingMemory } from '../contracts/types.js';
import { groupBy } from './cluster.js';
import { claimsMadeIn, type Clause } from './claims/copies.js';
import { isFenced } from './belief/extract.js';
import { believed, stands } from './belief/graph.js';
import { isAnswer, isSeen, keyOf } from './belief/report.js';
import { LEGACY, rank } from './belief/stand.js';
import { normalizeFactText, type NormalizedExtractedFact } from './extractor.js';
import { claimKeys, denies, holdingFor } from './rulings.js';
import { isTestimony, voiceOfRole, type Sentence, type VoiceOf } from './claims/statements.js';

type Shown = Exclude<Written, 'fact'> | 'association';
type Row = MemoryScope & { id: number };
type Lookups = 'findRulings' | 'readBeliefs';
type Store = Partial<Pick<StorageAdapter, Lookups> | Pick<AsyncStorageAdapter, Lookups>>;

/** The reads that give texts to be shown. The others give what is stored. */
const SHOWS: Partial<Record<keyof AsyncStorageAdapter, Shown>> = {
  getTurnById: 'turn',
  getActiveTurns: 'turn',
  getArchivedTurnRange: 'turn',
  getTurnsByTimeRange: 'turn',
  searchTurns: 'turn',
  getActiveWorkingMemory: 'summary',
  getLatestWorkingMemory: 'summary',
  getWorkingMemoryById: 'summary',
  getWorkingMemoryBySession: 'summary',
  getWorkingMemoryByTimeRange: 'summary',
  getPlaybookById: 'playbook',
  getActivePlaybooks: 'playbook',
  getActivePlaybooksCrossScope: 'playbook',
  searchPlaybooks: 'playbook',
  searchPlaybooksCrossScope: 'playbook',
  getWorkItemById: 'work_item',
  getActiveWorkItems: 'work_item',
  getActiveWorkItemsCrossScope: 'work_item',
  getWorkItemsByTimeRange: 'work_item',
  getWorkItemsByTimeRangeCrossScope: 'work_item',
  getHandoffById: 'handoff',
  listHandoffs: 'handoff',
  listHandoffsCrossScope: 'handoff',
  getAssociationsFrom: 'association',
  getAssociationsTo: 'association',
  listAssociations: 'association',
};

/** What is known of the things that some rows say. */
interface Known {
  /** The rulings that hold in the scope of the rows, by the keys of claims and slots. */
  denied: Map<string, BeliefRuling[]>;
  /** The lines that no longer stand and the words that were withdrawn, by the thing that has them. */
  gone: Map<string, (BeliefNode | BeliefRuling)[]>;
  /** By the key of a claim, whether it stands in the scope or else where the scope may look. */
  stands: Map<string, boolean>;
}

type Find = Omit<Extract<BeliefRead, { op: 'find' }>, 'op'>;
/** Nothing is noted in a store without beliefs, nor yet in a database that waits for its upgrade. */
function* noted<Request extends BeliefRead>(
  store: Store,
  request: Request,
  scope: MemoryScope,
): Calls<BeliefReads[Request['op']] | null | undefined> {
  const unlessOld = (error: unknown): null => {
    if (error instanceof SchemaUpgradeRequiredError) return null;
    throw error;
  };
  const answer = attempt(() => store.readBeliefs?.(request, scope), unlessOld);
  return (yield answer) as BeliefReads[Request['op']] | null | undefined;
}
const nodesBy = function* (store: Store, find: Find, scope: MemoryScope): Calls<BeliefNode[]> {
  return (yield* noted(store, { op: 'find', ...find }, scope)) ?? [];
};

function* lastRuling(store: Store, scope: MemoryScope): Calls<number> {
  return (yield* noted(store, { op: 'head' }, scope))?.last_ruling_id ?? 0;
}

/** The last ruling in the store, 0 if there is none. What was made before it may say what it took back. */
export const lastRulingId = (store: AsyncStorageAdapter, scope: MemoryScope): Promise<number> =>
  later(lastRuling(store, scope));

function* lookUp(
  store: Store,
  kind: Shown,
  rows: Row[],
  claims: NormalizedExtractedFact[],
): Calls<Known> {
  const scope = normalizeScope(rows[0]);
  const refs = rows.map(({ id }) => `${kind}:${id}`);
  const keys = [...new Set(claims.flatMap(claimKeys))];
  const all = (yield store.findRulings!(scope, [...refs, ...keys])) as BeliefRuling[];
  const parts = yield* nodesBy(store, { by: 'ref', keys: refs }, scope);
  // Slot variants locate rulings. Standing is always read by the exact claim.
  const exact = [...new Set(claims.map(({ normalizedFact }) => normalizedFact))];
  const held = yield* nodesBy(store, { by: 'claim', keys: exact }, scope);
  const old = new Set(all.flatMap((it) => (it.by_principal === LEGACY.id ? it.claim_key : [])));
  const standing = new Map<string, boolean>();
  const own = held.filter((node) => matchesScope(node, scope));
  const isOwn = new Set(own.map(({ claim_key: key }) => key));
  // What is only held elsewhere came from there.
  const near = held.filter((node) => !isOwn.has(node.claim_key) && isSeen(node, scope));
  for (const { claim_key: key, standing: how } of [...own, ...near]) {
    // What 5.1.0 retired was not said to be wrong.
    if (key && (believed(how) || (how === 'rejected' && !old.has(key))))
      standing.set(key, standing.get(key) || believed(how));
  }
  const fallen = parts.filter(
    (node) =>
      node.kind === 'part' &&
      !(isAnswer(node) || isBaseless(node)) &&
      !stands(node.standing, 'part'),
  );
  if (kind === 'playbook') {
    // A source may learn the premise of a step after the playbook was sent.
    const lost = new Set<string>();
    for (const { standing: state, claim_key: key } of held)
      if (key && state === 'rejected' && !old.has(key) && !standing.get(key)) lost.add(key);
    if (lost.size) {
      const steps = parts.filter((part) => part.value_key && lost.has(part.value_key));
      yield* lostSteps(store, scope, steps, held, fallen);
    }
  }
  const rulings = holdingFor(scope, all);
  const withdrawn = rulings.filter(({ act }) => kind === 'turn' && act === 'withdraw');
  return {
    denied: groupBy(rulings, (rule) =>
      [rule.claim_key, rule.slot_key].filter((key) => key !== null),
    ),
    gone: groupBy<BeliefNode | BeliefRuling, string>(
      [...fallen, ...withdrawn],
      (place) => [keyOf(place)],
    ),
    stands: standing,
  };
}

/** Follow only authenticated copies of the same step. A guessed sentence has no such link. */
function* lostSteps(
  store: Store,
  scope: MemoryScope,
  steps: BeliefNode[],
  held: BeliefNode[],
  fallen: BeliefNode[],
): Calls<void> {
  const claims = groupBy(held, (node) => [node.claim_key]);
  let wave = new Map(steps.map((part) => [part.node_id, [part]]));
  while (wave.size) {
    const out = [...wave.keys()];
    const links = yield* noted(store, { op: 'supports', out }, scope);
    const copies = new Map<number, BeliefNode[]>();
    for (const { recipe, out_node, inputs: [id] } of links ?? []) {
      if (recipe !== 'bundled step' || id >= out_node) continue;
      const lines = copies.get(id) ?? [];
      for (const line of wave.get(out_node)!) lines.push(line);
      copies.set(id, lines);
    }
    if (!copies.size) return;
    wave = new Map();
    const ids = [...copies.keys()];
    const sources = yield* noted(store, { op: 'nodes', ids }, scope);
    for (const source of sources ?? []) {
      if (source.kind !== 'part' || !source.value_key) continue;
      const local = claims.get(source.value_key)?.filter((node) => matchesScope(node, source));
      const lines = copies.get(source.node_id)!;
      if (local?.some((node) => believed(node.standing))) continue;
      if (local?.some((node) => node.standing === 'rejected')) {
        for (const line of lines) fallen.push(line);
      } else wave.set(source.node_id, lines);
    }
  }
}

/** The words of the only line of a text that was made from nothing. No line has these. */
export const BASELESS = '';
const isBaseless = ({ kind, value_key: words }: BeliefNode): boolean =>
  kind === 'part' && words === BASELESS;

type Stretch = Pick<Sentence, 'start' | 'end'>;

/** Where the words of a row say what no longer stands, in their order. */
function goneIn(
  kind: Shown,
  row: Row,
  text: string,
  known: Known,
  clauses: Clause[],
  voiceOf: VoiceOf,
): Stretch[] {
  const turn = kind === 'turn' ? (row as Turn) : undefined;
  const isGone = ({ start, end, claim }: Clause): boolean => {
    const isUp = known.stands.get(claim.normalizedFact);
    if (isUp) return false;
    // People may say again what was ruled out. Then it is a new statement of theirs.
    const isWitness =
      turn !== undefined && isTestimony(voiceOf(turn)) && !isFenced(turn.content, { start, end });
    const about = claimKeys(claim).flatMap((key) => known.denied.get(key) ?? []);
    const isOut = about.some(
      (ruling) =>
        ruling.act !== 'close' &&
        (!turn || rank(voiceOf(turn)) <= rank(ruling.by_voice)) &&
        denies(ruling, claim) &&
        !(isWitness && turn.created_at > ruling.ruled_at),
    );
    if (isOut || isUp !== false || isWitness) return isOut;
    // A compound claim can fall because one of its clauses was withdrawn.
    // Respect that narrower passage unless the whole claim was explicitly rejected.
    const insideRestored = clauses.some((other) =>
      other.start <= start && end <= other.end &&
      (other.start < start || end < other.end) &&
      known.stands.get(other.claim.normalizedFact),
    );
    return !insideRestored && !noted.some((part) => start <= part.start && part.end <= end);
  };
  const playbook = kind === 'playbook' ? (row as unknown as Playbook) : undefined;
  // The line of a playbook may have been revised since.
  const isThere = (place: BeliefNode | BeliefRuling) => {
    const { value_key: words, start_offset: start, end_offset: end } = place;
    if ('act' in place) return true;
    if (words === null) return start! < 0 || !playbook?.revision_count;
    return words === normalizeFactText(text.slice(start!, end!));
  };
  const noted = (known.gone.get(`${kind}:${row.id}`) ?? [])
    .filter(isThere)
    .map(({ start_offset: start, end_offset: end, value_key: words }) => {
      if (start === null || end === null || start < 0) return { start: 0, end: Infinity };
      // Nobody knows whether this step was drawn from what fell. The playbook is a draft with it.
      return playbook && words === null ? { start, end: start } : { start, end };
    });
  const gone: Stretch[] = [];
  for (const { start, end } of [...noted, ...clauses.filter(isGone)].sort(
    (a, b) => a.start - b.start,
  )) {
    const last = gone.at(-1);
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else gone.push({ start, end });
  }
  return gone;
}

// Search reads raw turns for ranking. Recheck the statements it would quote from agents.
export async function omittedFrom(store: Store, turns: Turn[], voice: VoiceOf) {
  const gone = new Map<Turn, Stretch[]>();
  if (!turns.length || !store.findRulings || !store.readBeliefs) return gone;
  const read = turns.map(({ content }) => claimsMadeIn(content));
  const claims = read.flat().map(({ claim }) => claim);
  const known = await later(lookUp(store, 'turn', turns, claims));
  turns.forEach((turn, i) =>
    gone.set(turn, goneIn('turn', turn, turn.content, known, read[i], voice)),
  );
  return gone;
}

/** For a reader that would take the marks for words. */
export const withoutMarks = (text: string): string => text.replaceAll(WITHDRAWN, '\n');

/** Whether anything is left of a text beside the marks. */
export const hasWords = (text: string): boolean => /[\p{L}\p{N}]/u.test(withoutMarks(text));

/** People keep what they wrote themselves, with a label on it. */
const LABELLED: Shown[] = ['work_item', 'handoff'];

/** One of the texts of a row, which begins at `base`, without what is gone or with a label before it. */
function marked(text: string, base: number, gone: Stretch[], isKept: boolean): string {
  let shown = '';
  let from = 0;
  for (const { start, end } of gone) {
    const [at, to] = [Math.max(start - base, 0), Math.min(end - base, text.length)];
    if (at >= to) continue;
    const before = text.slice(from, at);
    if (isKept) shown += before + (before.endsWith(BASIS_CORRECTED) ? '' : BASIS_CORRECTED);
    else shown += before + WITHDRAWN;
    from = isKept ? at : to;
  }
  return shown + text.slice(from);
}

/** The rows that were shown without something. */
const cut = new WeakSet<object>();

/**
 * The playbooks that may be followed: all but the drafts that something is missing from, or that
 * were made from a session in which nothing was said. Those wait until somebody confirms them.
 */
export async function toFollow(store: Store, playbooks: Playbook[]): Promise<Playbook[]> {
  const drafts = playbooks.filter(({ status }) => status === 'draft');
  if (drafts.length === 0) return playbooks;
  const keys = drafts.map(({ id }) => `playbook:${id}`);
  const nodes = await later(nodesBy(store, { by: 'ref', keys }, drafts[0]));
  const baseless = new Set(nodes.filter(isBaseless).map(({ ref_id: id }) => id));
  return playbooks.filter((it) => it.status !== 'draft' || !(cut.has(it) || baseless.has(it.id)));
}

/** The row as it may be shown, or null when nothing is left of it. */
function rowShown(kind: Written, row: Row, gone: Stretch[]): Row | null {
  if (gone.length === 0) return row;
  const isKept = LABELLED.includes(kind as Shown);
  let base = 0;
  const texts = textsOf(kind, row).map((text) => {
    const shown = marked(text, base, gone, isKept);
    base += text.length + 1;
    return shown;
  });
  const columns: readonly string[] = CARRIERS[kind].columns;
  // A column without words keeps what it has: one may be null and another may not.
  const shown = Object.fromEntries(
    columns.flatMap((column, i) => (texts[i] ? [[column, texts[i]]] : [])),
  );
  if (kind === 'playbook') {
    const { status } = row as unknown as Playbook;
    const playbook = { ...row, ...shown, status: status === 'active' ? 'draft' : status } as Row;
    cut.add(playbook);
    return playbook;
  }
  if (kind !== 'summary') return { ...row, ...shown };
  if (!hasWords(texts[0])) return null;
  const { summary, key_entities, topic_tags } = row as unknown as WorkingMemory;
  const isLeft = (name: string) =>
    texts[0].toLowerCase().includes(name.toLowerCase()) ||
    !summary.toLowerCase().includes(name.toLowerCase());
  return {
    ...row,
    ...shown,
    key_entities: key_entities.filter(isLeft),
    topic_tags: topic_tags.filter(isLeft),
  } as Row;
}

/** Tells which links lead to no fact that fell. */
function* linksLeft(store: Store, rows: Row[]): Calls<(row: Row) => boolean> {
  const endsOf = (row: Row) => {
    const { source_kind, source_id, target_kind, target_id } = row as unknown as Association;
    return [
      ...(source_kind === 'knowledge' ? [source_id] : []),
      ...(target_kind === 'knowledge' ? [target_id] : []),
    ];
  };
  const keys = [...new Set(rows.flatMap(endsOf))].map((id) => `fact:${id}`);
  const nodes = yield* nodesBy(store, { by: 'ref', keys }, rows[0]);
  const fallen = new Set(
    nodes
      .filter(({ kind, standing }) => kind === 'claim' && standing === 'rejected')
      .map(({ ref_id }) => ref_id),
  );
  return (row) => !endsOf(row).some((id) => fallen.has(id));
}

function* show(
  store: Store,
  kind: Shown,
  rows: Row[],
  voiceOf: VoiceOf,
): Calls<Map<Row, Row | null>> {
  const shown = new Map<Row, Row | null>();
  if (kind === 'association') {
    const isLeft = yield* linksLeft(store, rows);
    for (const row of rows) shown.set(row, isLeft(row) ? row : null);
    return shown;
  }
  for (const here of groupBy(rows, (row) => [scopeValues(row).join('\n')]).values()) {
    const texts = here.map((row) => wordsOf(kind, row));
    const read = texts.map(claimsMadeIn);
    const known = yield* lookUp(
      store,
      kind,
      here,
      read.flatMap((clauses) => clauses.map(({ claim }) => claim)),
    );
    here.forEach((row, i) =>
      shown.set(row, rowShown(kind, row, goneIn(kind, row, texts[i], known, read[i], voiceOf))),
    );
  }
  return shown;
}

/** The rows in what a read gives: one, several, a page of them, or hits. */
const rowsIn = (value: unknown): Row[] => {
  if (Array.isArray(value)) return value.flatMap(rowsIn);
  if (value === null || typeof value !== 'object') return [];
  return 'item' in value ? [value.item as Row] : [value as Row];
};

const readables = new WeakSet<object>();

/**
 * A store of which the texts are read as they may be shown. Where a ruling took words back, or what
 * they were drawn from fell, a mark stands in their place. What people wrote themselves keeps them,
 * with a label. The store itself has every text whole. Of a live one it is asked first whether
 * anything was ruled, or no text needs to be looked through.
 */
export function readable<T extends Store>(
  store: T,
  { voiceOf = voiceOfRole, isLive = true }: { voiceOf?: VoiceOf; isLive?: boolean } = {},
): T {
  function* read(kind: Shown, answer: unknown): Calls<unknown> {
    const found = yield answer;
    const rows = rowsIn(found);
    if (!store.findRulings || !store.readBeliefs || rows.length === 0) return found;
    if (isLive && (yield* lastRuling(store, rows[0])) === 0) return found;
    const shown = yield* show(store, kind, rows, voiceOf);
    const of = (value: object): unknown => {
      if (!('item' in value)) return shown.get(value as Row);
      const item = shown.get(value.item as Row);
      return item && { ...value, item };
    };
    return Array.isArray(found) ? found.map(of).filter(Boolean) : of(found as object);
  }
  if (readables.has(store)) return store;
  const shown = new Proxy(store, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      const kind = SHOWS[name as keyof AsyncStorageAdapter];
      const call = member.bind(target) as (...args: unknown[]) => unknown;
      if (!kind) return call;
      return (...args: unknown[]) => {
        const answer = call(...args);
        return answer instanceof Promise ? later(read(kind, answer)) : now(read(kind, answer));
      };
    },
  });
  readables.add(shown);
  return shown;
}
