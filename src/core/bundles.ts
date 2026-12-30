import { groupBy } from './cluster.js';
import { storableText } from '../adapters/shared/input.js';
import { withBeliefs } from '../adapters/shared/beliefs.js';
import type {
  BeliefEvent,
  BeliefNode,
  BeliefReads,
  Principal,
  SourceInput,
} from '../contracts/belief.js';
import type {
  BundledBeliefs,
  BundledRuling,
  BundledWord,
  BundleExportOptions,
  BundleImportOptions,
  MemoryBundle,
} from '../contracts/bundles.js';
import { ValidationError } from '../contracts/errors.js';
import { matchesScope, normalizeScope } from '../contracts/identity.js';
import type { MemoryScope, NormalizedMemoryScope } from '../contracts/identity.js';
import { call, type Calls } from '../contracts/native-sync.js';
import { PLAYBOOK_STATUSES } from '../contracts/types.js';
import { STANCES, VOICES } from '../contracts/statement.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type {
  KnowledgeMemory as Fact,
  NewKnowledgeMemory as NewFact,
  NewPlaybook,
  Playbook,
} from '../contracts/types.js';
import { matchesProof } from './proofs.js';
import { addClaim, admit, claimKey, lineAt } from './belief/admit.js';
import { catchUp, correct, type Correction } from './belief/correct.js';
import { commit, link, open, trustIn } from './belief/commit.js';
import { claimKeys } from './rulings.js';
import { divideAgain, partsOf } from './claims/divide.js';
import { believed, Graph } from './belief/graph.js';
import { ask, type Program } from './belief/program.js';
import { isOpenTo, keyOf, type Caller } from './belief/report.js';
import { decide } from './belief/rule.js';
import { CALLER, inForce, isNamed, rank, UNLABELLED_HOST } from './belief/stand.js';
import { normalizeFactText } from './extractor.js';
import { conclude, isGivenUp, keep, learningNow } from './learn.js';
import {
  assertEnum,
  assertKnowledgeState,
  assertNonEmpty,
  assertNumberRange,
  assertStringArray,
  nowSeconds,
  validateNewKnowledgeMemory,
} from './validation.js';

const BUNDLE_VERSION = '1.0.0';

// Separate from signed Markdown, which always begins with a numeric fact id.
const stepText = ({ id, instructions, title, description }: Playbook) =>
  JSON.stringify(['playbook', id, instructions, title, description]);

/** What a bundle does not hold, although the memory may. */
const LEFT_OUT = [
  'associations',
  'archived and deprecated playbooks',
  'evidence rows',
  'facts that are no longer believed',
  'playbook revisions',
  'summaries',
  'turns, and which of them a fact was read in',
  'work items and handoffs',
];
/** What an import leaves out that does not believe the sender. */
const NOT_BELIEVED = ['trust and verification', 'use counts', 'visibility'];

export interface ExportBundleResult {
  bundle: MemoryBundle;
  factCount: number;
  playbookCount: number;
}

export interface ImportBundleResult {
  imported: number;
  skipped: number;
  overwritten: number;
  merged: number;
  playbooksImported: number;
  playbooksSkipped: number;
  /** What the sender held that has not arrived. @experimental */
  leftOut: string[];
}

/**
 * Export a named, versioned bundle of knowledge facts and playbooks
 * from a given scope, optionally filtered by tags and knowledge class.
 */
export function exportBundle(
  adapter: StorageAdapter,
  name: string,
  options: BundleExportOptions,
): ExportBundleResult {
  const { scope, knowledgeClassFilter, includeTags } = options;
  const tags = new Set(includeTags);
  const included = (item: { tags: string[] }) =>
    !tags.size || item.tags.some((tag) => tags.has(tag));
  const classes = new Set(knowledgeClassFilter);
  const facts = adapter.getActiveKnowledgeMemory(scope).filter(
    (row) => (!classes.size || classes.has(row.knowledge_class)) && included(row),
  );
  const playbooks = adapter.getActivePlaybooks(scope).filter(included);
  // A handwritten playbook has no source steps to copy. Keep its export independent of the store key.
  const keys = playbooks.map(({ id }) => `playbook:${id}`);
  const parts = keys.length && adapter.sign && adapter.readBeliefs
    ? adapter.readBeliefs({ op: 'find', by: 'ref', keys }, scope) as BeliefReads['find']
    : [];
  const linked = new Set<number>();
  for (const part of parts)
    if (part.kind === 'part' && part.value_key) linked.add(part.ref_id);
  const tracked = playbooks.filter(({ id }) => linked.has(id));
  const proofs = tracked.length && adapter.sign?.(scope, tracked.map(stepText));

  const bundle: MemoryBundle = {
    name,
    version: BUNDLE_VERSION,
    facts,
    playbooks,
    beliefs: beliefsBehind(adapter, normalizeScope(scope), facts),
    metadata: {
      sourceScope: scope,
      ...(proofs && {
        playbookProofs: Object.fromEntries(tracked.map(({ id }, i) => [id, proofs[i]])),
      }),
      knowledgeClassFilter: knowledgeClassFilter ?? null,
      includeTags: includeTags ?? null,
      leftOut: LEFT_OUT,
    },
    exportedAt: new Date().toISOString(),
  };

  return {
    bundle,
    factCount: facts.length,
    playbookCount: playbooks.length,
  };
}

function beliefsBehind(
  adapter: StorageAdapter,
  scope: NormalizedMemoryScope,
  facts: Fact[],
): BundledBeliefs {
  if (facts.length === 0)
    return {
      said: [],
      concluded: [],
      rulings: [],
    };
  const { runBeliefProgram: run } = withBeliefs(adapter);
  const ids = new Set(facts.map((fact) => fact.id));
  const { taught, ...beliefs } = run!(() => wordsBehind(scope, ids), scope);
  // A replacement was stated along with the ruling, in one event.
  const events = new Set(taught.filter((node) => matchesScope(node, scope)).map((node) => node.event_id));
  const ruled = [...events].flatMap((id) => {
    const after = String(BigInt(id) - 1n);
    if (adapter.readBeliefs) {
      const request = { op: 'commits' as const, after, limit: 1 };
      const [commit] = adapter.readBeliefs(request, scope) as BeliefReads['commits'];
      return commit?.event_id === id ? commit.rulings : [];
    }
    const query = { entityKind: 'belief' as const, cursor: after, limit: 1 };
    const [event] = adapter.listMemoryEvents(scope, query).events;
    return event?.event_id === id ? (event.payload as BeliefEvent['payload']).rulings : [];
  });
  return { ...beliefs, rulings: run!(() => rulingsFor(ids, ruled), scope) };
}

function* wordsBehind(
  scope: NormalizedMemoryScope,
  ids: Set<number>,
): Program<Omit<BundledBeliefs, 'rulings'> & { taught: BeliefNode[] }> {
  yield* catchUp(scope, [...ids]);
  const graph = new Graph();
  const found = yield* graph.find(
    'ref',
    [...ids].map((id) => `fact:${id}`),
  );
  const claims = found.filter((node) => node.kind === 'claim');
  yield* graph.prepare(claims.map((node) => node.node_id));
  const said: BundledWord[] = [];
  const concluded: BundledBeliefs['concluded'] = [];
  const taught: BeliefNode[] = [];
  const sentAs = new Map<string | null, number>();
  for (const node of claims) sentAs.set(node.claim_key, node.ref_id);
  // A premise may have another row by now, or be held in another scope as well.
  const nameOf = ({ ref_id: id, claim_key: claim }: BeliefNode): number =>
    ids.has(id) ? id : (sentAs.get(claim) ?? id);
  for (const { node_id: id, ref_id: fact } of claims) {
    // Words that a ruling has struck since stay behind, or they would count again.
    const { counted, denials } = graph.verdict(id);
    const denied = denials.map((word) => word.support);
    for (const { role, recipe, inputs } of [...counted, ...denied]) {
      const nodes = inputs.map((input) => graph.node(input));
      if (!nodes.every(isUsable)) continue;
      const from = nodes.filter(({ kind }) => kind === 'claim').map(nameOf);
      // What an older version noted beside the premises held only as long as they did.
      if (from.length > 0) {
        concluded.push({
          fact,
          from,
          recipe: recipe ?? 'imported',
        });
        continue;
      }
      for (const node of nodes) {
        if (node.kind !== 'source' || node.origin === null) continue;
        if (node.ref_kind === 'fact') taught.push(node);
        said.push({
          fact,
          role: role === 'against' ? role : 'for',
          origin: node.origin,
          voice: node.voice!,
          occasion: node.occasion,
          stance: node.stance!,
          saidAt: node.said_at,
          ...(node.carried_state && { carriedState: node.carried_state }),
        });
      }
    }
  }
  return { said, concluded, taught };
}

/** Words that were taken back stay behind, and so does what was drawn from a fact that fell. */
const isUsable = ({ kind, standing }: BeliefNode): boolean =>
  kind === 'source' ? standing !== 'rejected' : believed(standing);

function* rulingsFor(facts: Set<number>, ids: number[]): Program<BundledRuling[]> {
  const rulings = yield* ask({ op: 'rulings', keys: ids.map((id) => `ruling:${id}`) });
  const bundled: BundledRuling[] = [];
  for (const ruling of rulings) {
    const { act, replacement } = ruling;
    if (act !== 'reject' && act !== 'close') continue;
    if (replacement === null || ruling.ref_kind !== 'fact') continue;
    const [instead] = yield* ask({ op: 'nodes', ids: [replacement] });
    const [wrong] = yield* ask({ op: 'facts', ids: [ruling.ref_id!] });
    const all = yield* ask({ op: 'rulings', keys: [keyOf(ruling)] });
    if (!wrong || !facts.has(instead.ref_id) || !inForce(ruling, all)) continue;
    bundled.push({
      claim: wrong.fact,
      act,
      by: { id: ruling.by_principal, voice: ruling.by_voice },
      reason: ruling.reason,
      ruledAt: ruling.ruled_at,
      replacement: instead.ref_id,
    });
  }
  return bundled;
}

/** The fact without what says how it stood with the sender. */
function claimOf(
  fact: Fact,
  { targetScope, preserveTrust = false }: BundleImportOptions,
): NewFact {
  return {
    ...targetScope,
    // Anything but text is left for validation to refuse.
    fact: typeof fact.fact === 'string' ? storableText(fact.fact) : fact.fact,
    fact_type: fact.fact_type,
    knowledge_class: fact.knowledge_class,
    knowledge_state: fact.knowledge_state,
    fact_subject: fact.fact_subject,
    fact_attribute: fact.fact_attribute,
    fact_value: fact.fact_value,
    normalized_fact: fact.normalized_fact,
    slot_key: fact.slot_key,
    is_negated: fact.is_negated,
    source: fact.source,
    confidence: fact.confidence,
    confidence_score: fact.confidence_score,
    grounding_strength: fact.grounding_strength,
    valid_from: fact.valid_from,
    valid_until: fact.valid_until,
    rationale: fact.rationale,
    tags: fact.tags,
    ...(preserveTrust && {
      visibility_class: fact.visibility_class,
      source_system_id: fact.source_system_id,
      source_scope_id: fact.source_scope_id,
      source_collaboration_id: fact.source_collaboration_id,
      created_at: fact.created_at,
    }),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function assertRecords(value: unknown, name: string): void {
  if (!Array.isArray(value) || !value.every(isRecord))
    throw new ValidationError(`Memory validation: '${name}' of a bundle must be a list of objects`);
}

function assertBundle(bundle: MemoryBundle, options: BundleImportOptions): void {
  if (!isRecord(bundle)) throw new ValidationError('Memory validation: a bundle is an object');
  assertRecords(bundle.facts, 'facts');
  assertRecords(bundle.playbooks, 'playbooks');
  for (const playbook of bundle.playbooks) {
    const { title, description, instructions, status = 'draft' } = playbook;
    assertNonEmpty(title, 'title');
    if (typeof description !== 'string' || typeof instructions !== 'string')
      throw new ValidationError(`Memory validation: playbook '${title}' has no text`);
    assertEnum(status, PLAYBOOK_STATUSES, 'status');
    for (const list of ['references', 'templates', 'scripts', 'assets', 'tags'] as const)
      assertStringArray(playbook[list] ?? [], list);
  }
  for (const fact of bundle.facts) {
    if (fact.trust_score !== undefined) assertNumberRange(fact.trust_score, 'trust_score', 0, 1);
    validateNewKnowledgeMemory(claimOf(fact, options));
  }
  if (!bundle.beliefs) return;
  const { said, concluded, rulings } = bundle.beliefs;
  assertRecords(said, 'beliefs.said');
  assertRecords(concluded, 'beliefs.concluded');
  assertRecords(rulings, 'beliefs.rulings');
  for (const { origin, voice, role, stance, occasion, saidAt, carriedState } of said) {
    assertNonEmpty(origin!, 'origin');
    assertEnum(voice, VOICES, 'voice');
    assertEnum(role, ['for', 'against'], 'role');
    assertEnum(stance, STANCES, 'stance');
    if (carriedState !== undefined) assertKnowledgeState(carriedState);
    if (occasion) assertNonEmpty(occasion, 'occasion');
    if (saidAt !== null) assertNumberRange(saidAt, 'saidAt', 0, Number.MAX_SAFE_INTEGER);
  }
  for (const { claim, act, by, reason, ruledAt } of rulings) {
    assertEnum(act, ['reject', 'close'], 'act');
    assertNonEmpty(claim, 'claim');
    assertNonEmpty(reason, 'reason');
    assertNonEmpty(by?.id, 'by.id');
    assertEnum(by.voice, VOICES, 'by.voice');
    assertNumberRange(ruledAt, 'ruledAt', 0, Number.MAX_SAFE_INTEGER);
  }
  for (const { from, recipe } of concluded) {
    assertNonEmpty(recipe, 'recipe');
    if (!Array.isArray(from) || from.length === 0 || !from.every(Number.isInteger))
      throw new ValidationError("Memory validation: a conclusion names in 'from' what it rests on");
  }
}

type Word = Omit<BundledWord, 'fact'>;
type Conclusion = BundledBeliefs['concluded'][number];
/** What came of telling a fact here. */
interface Told {
  row: Fact;
  isNew: boolean;
}
const isDenial = ({ role }: Word): boolean => role === 'against';

/** A bundle from before 6.0 does not say whose words its facts are. */
const unlabelled = (fact: Fact): Word => ({
  role: 'for',
  origin: UNLABELLED_HOST.id,
  voice: fact.knowledge_state === 'candidate' ? 'model' : UNLABELLED_HOST.voice,
  occasion: null,
  stance: 'asserted',
  saidAt: fact.created_at ?? null,
  carriedState: fact.knowledge_state ?? 'trusted',
});

/**
 * Said in the second of a ruling, it counts as said before it: which was first is not known.
 * Where the clock of the sender is ahead, it was said now.
 */
function* heardAt({ saidAt: told }: Word, keys: string[]): Program<number | null> {
  const saidAt = told && Math.min(told, nowSeconds());
  const rulings = yield* ask({ op: 'rulings', keys });
  const isTie = rulings.some((ruling) => ruling.ruled_at === saidAt);
  return saidAt !== null && isTie ? saidAt - 1 : saidAt;
}

/** Makes room in place of a fact, which has not been wrong. False if the principal may not. */
function* close(scope: NormalizedMemoryScope, by: Principal, id: number): Program<boolean> {
  const draft = yield* open(scope);
  const target = { kind: 'fact' as const, id };
  const ruling = yield* decide(draft, by, {
    act: 'close',
    target,
    reason: 'overwritten',
  });
  if (ruling.act === 'propose') return false;
  yield* commit(draft);
  return true;
}

/** Copy the support of an existing claim only if the importer may replace it. */
function* rewrite(
  scope: NormalizedMemoryScope,
  by: Principal,
  id: number,
  claim: NewFact,
): Program<boolean> {
  const draft = yield* open(scope);
  const { graph } = draft;
  const held = yield* graph.find('ref', [`fact:${id}`]);
  const ids = held.flatMap((row) => row.kind === 'claim' ? row.node_id : []);
  yield* graph.prepare(ids);
  if (ids.some((id) => graph.weight(id) > rank(by.voice))) return false;
  const made = addClaim(draft, claim);
  for (const { role, recipe, inputs } of ids.flatMap((id) => graph.supportsOf(id)))
    yield* link(draft, made, role, inputs, recipe);
  yield* commit(draft);
  return true;
}

/** What the sender says of a fact besides the claim itself. */
const asSent = (fact: Fact) => ({
  trust_score: fact.trust_score,
  verification_status: fact.verification_status,
  verification_notes: fact.verification_notes,
  last_verified_at: fact.last_verified_at,
  next_reverification_at: fact.next_reverification_at,
  last_confirmed_at: fact.last_confirmed_at,
  confirmation_count: fact.confirmation_count,
  successful_use_count: fact.successful_use_count,
  failed_use_count: fact.failed_use_count,
  disputed_at: fact.disputed_at,
  dispute_reason: fact.dispute_reason,
  contradiction_score: fact.contradiction_score,
});

/**
 * Import a bundle into a target scope, all of it or nothing. Every fact is told anew, in the words
 * and at the time of the bundle, so that what has been said or ruled here since then outweighs it.
 * Unless the sender is believed, its words count as those of a document. Facts that conflict with
 * what the scope held before are handled as `conflictResolution` says.
 */
export function importBundle(
  adapter: StorageAdapter,
  bundle: MemoryBundle,
  options: BundleImportOptions,
): ImportBundleResult {
  assertBundle(bundle, options);
  return learningNow(adapter, options.targetScope, (store) => importInto(store, bundle, options));
}

function* importInto(
  store: StorageAdapter,
  bundle: MemoryBundle,
  options: BundleImportOptions,
): Calls<ImportBundleResult> {
  const { conflictResolution: resolution, preserveTrust = false, principal = CALLER } = options;
  const scope = normalizeScope(options.targetScope);
  const run = <T>(program: () => Program<T>) => call(store.runBeliefProgram!(program, scope));
  const cap = (by: Principal): Principal =>
    preserveTrust || rank(by.voice) < rank('document') ? by : { ...by, voice: 'document' };
  const sender = cap(principal);

  const held = store.getActiveKnowledgeMemory(scope);
  yield* run(() =>
    catchUp(
      scope,
      held.map((row) => row.id),
    ),
  );
  const heldAs = new Map(held.map((row) => [claimKey(row), row]));
  const facts = [...bundle.facts].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  const bundled = new Set(facts.map(claimKey));
  // Keep the first rival for each slot, in the same order as getActiveKnowledgeMemory.
  const slotOf = (row: Fact) => `${row.knowledge_class}:${row.slot_key}`;
  const rivals = new Map<string, Fact>();
  for (const row of held)
    if (row.slot_key && !rivals.has(slotOf(row)) && !bundled.has(claimKey(row)))
      rivals.set(slotOf(row), row);
  const rivalOf = (row: Fact) => row.slot_key ? rivals.get(slotOf(row)) : undefined;
  const { said = [], concluded = [], rulings = [] } = bundle.beliefs ?? {};
  const counts = {
    imported: 0,
    skipped: 0,
    overwritten: 0,
    merged: 0,
  };
  const ids = new Set(facts.map((fact) => fact.id));
  /** The rows here of the facts of the bundle. */
  const here = new Map<number, number>();
  const told = new Map<Fact, Told>();
  const missing: string[] = [];

  /** Notes that a row has heard something of a fact. */
  function hear(fact: Fact, { row, isNew }: Told): void {
    const before = told.get(fact);
    here.set(fact.id, row.id);
    told.set(fact, {
      row,
      isNew: isNew || before?.isNew === true,
    });
  }

  const reader = { ...scope, keyLevel: options.keyLevel };

  /** The fact itself where the bundle is from, if the importer may read it there. */
  function sentBy({ id, fact }: Fact): number[] | null {
    const own = store.getKnowledgeMemoryById(id);
    if (own?.fact !== fact || matchesScope(own, scope)) return null;
    return isOpenTo(own.visibility_class, own, reader) ? [id] : null;
  }

  /**
   * What a conclusion rests on here. Null if a premise is not accepted here, or did not come along
   * and may not be read where it is: without it the conclusion would be a word that nobody said.
   */
  function basisOf(fact: Fact, { from }: Conclusion): number[] | null {
    const gone = from.filter((id) => !here.has(id));
    if (gone.length === 0) return from.map((id) => here.get(id)!);
    return gone.some((id) => ids.has(id)) ? null : sentBy(fact);
  }

  const stated = groupBy(said, (word) => [word.fact]);
  const drawnFor = groupBy(concluded, (step) => [step.fact]);
  const steps = (id: number) => drawnFor.get(id) ?? [];
  const drawn = new Set<Conclusion>();

  /** Tells what was said of a fact. */
  function* tell(fact: Fact, words: Word[]): Calls<void> {
    const claim = claimOf(fact, options);
    const isHeld = heldAs.has(claimKey(claim));
    // An old bundle can be dated in the same second as a correction of just one clause.
    const parts = partsOf(claim.fact);
    const keys = [...new Set([claimKey(claim), ...parts.flatMap(claimKeys)])];
    // A host may dispute a row without saying who denies it.
    const doubt = fact.knowledge_state === 'disputed' && !words.some(isDenial);
    for (const { role, ...word } of words) {
      const isEcho = isHeld && role === 'for' && !isNamed(word);
      const { row, outcome, left } = yield* run(function* () {
        const saidAt = yield* heardAt({ role, ...word }, keys);
        const statement: SourceInput = {
          ...word,
          ref: null,
          saidAt,
        };
        if (doubt) statement.carriedState = 'disputed';
        const admitted = yield* admit({
          scope,
          principal: sender,
          statement,
          claim,
          role: isEcho ? 'echo' : role,
        });
        const divided = admitted.outcome === 'created' && (yield* divideAgain(admitted.row!, parts));
        return divided ? { ...admitted, ...divided } : { ...admitted, left: [] };
      });
      for (const one of left) yield* keep(store, one);
      const isFirstDenial = role === 'against' && !isHeld;
      hear(fact, {
        row: row!,
        isNew: outcome === 'created' || isFirstDenial,
      });
    }
  }

  /** Draws what was concluded, as far as there is something here that it rests on. */
  function* draw(fact: Fact): Calls<void> {
    const claim = claimOf(fact, options);
    const isHeld = heldAs.has(claimKey(claim));
    for (const conclusion of steps(fact.id)) {
      const basis = drawn.has(conclusion) ? null : basisOf(fact, conclusion);
      if (!basis) continue;
      drawn.add(conclusion);
      const row = yield* conclude(store, claim, basis, conclusion.recipe);
      hear(fact, {
        row,
        isNew: !isHeld && believed(row.knowledge_state as never),
      });
    }
  }

  /** Makes room for the fact, if it is to take the place and may, and was not given up here. */
  function* takesPlaceOf(
    rival: Fact,
    fact: Fact,
    claim: NewFact,
  ): Calls<boolean> {
    const trust = preserveTrust ? fact.trust_score : trustIn('provisional', 0);
    if (resolution === 'skip') return false;
    if (resolution === 'trust_higher' && trust <= rival.trust_score) return false;
    if (claimKey(rival) !== claimKey(claim)) {
      if (yield* run(() => isGivenUp(scope, claim))) return false;
      return yield* run(() => close(scope, principal, rival.id));
    }
    const { visibility_class } = rival;
    const next = { ...claim, visibility_class };
    if (JSON.stringify({ ...claimOf(rival, options), visibility_class }) === JSON.stringify(next))
      return true;
    if (!(yield* run(() => rewrite(scope, principal, rival.id, next)))) return false;
    store.retireKnowledgeMemory(rival.id, undefined, { reason: 'maintenance' });
    return true;
  }

  /** Whether there is room for a fact. If there is none, it is left as it is held here. */
  function* fits(fact: Fact): Calls<boolean> {
    const claim = claimOf(fact, options);
    const same = heldAs.get(claimKey(claim));
    const rival = same ?? rivalOf(fact);
    if (!rival || resolution === 'merge') return true;
    if (yield* takesPlaceOf(rival, fact, claim)) return true;
    if (same) here.set(fact.id, same.id);
    return false;
  }

  /** Those that have only been concluded. They come after what they rest on. */
  const waiting: Fact[] = [];
  for (const fact of facts) {
    const words: Word[] = stated.get(fact.id) ?? [];
    if (words.length === 0) {
      if (steps(fact.id).length > 0) {
        waiting.push(fact);
        continue;
      }
      words.push(unlabelled(fact));
    }
    if (yield* fits(fact)) yield* tell(fact, words);
  }
  const due = new Set(waiting.map((fact) => fact.id));
  const isReady = ({ id }: Fact): boolean =>
    !steps(id).some(({ from }) => from.some((premise) => due.has(premise)));
  const isGrounded = (fact: Fact): boolean =>
    steps(fact.id).some((conclusion) => basisOf(fact, conclusion) !== null);
  while (waiting.length > 0) {
    // Those that rest on each other come in by one that rests on something else as well.
    let next = waiting.findIndex(isReady);
    if (next < 0) next = waiting.findIndex(isGrounded);
    const [fact] = waiting.splice(Math.max(next, 0), 1);
    due.delete(fact.id);
    const same = heldAs.get(claimKey(fact));
    if (isGrounded(fact)) {
      if (yield* fits(fact)) yield* draw(fact);
    } else if (same) here.set(fact.id, same.id);
    else missing.push(`'${fact.fact}', because not all that it was concluded from has arrived`);
  }
  for (const fact of told.keys()) yield* draw(fact);

  for (const fact of facts) {
    const heard = told.get(fact);
    if (!heard) {
      counts.skipped += 1;
      continue;
    }
    const { isNew } = heard;
    const row = store.getKnowledgeMemoryById(heard.row.id)!;
    const { disputed_at, dispute_reason, knowledge_state } = fact;
    if (preserveTrust && row.knowledge_state === knowledge_state && isNew)
      store.updateKnowledgeMemory(row.id, asSent(fact));
    else if (isNew && !['candidate', 'disputed'].includes(knowledge_state)) yield* keep(store, row);
    if (isNew && knowledge_state === 'disputed' && row.retired_at === null)
      store.updateKnowledgeMemory(row.id, {
        knowledge_state,
        disputed_at,
        dispute_reason,
      });
    const rival = heldAs.get(claimKey(fact)) ?? rivalOf(fact);
    if (rival) counts[resolution === 'merge' ? 'merged' : 'overwritten'] += 1;
    else counts[isNew ? 'imported' : 'skipped'] += 1;
  }

  for (const { claim, act, by, reason, ruledAt, replacement } of rulings) {
    const key = normalizeFactText(claim);
    const wrong = heldAs.get(key);
    const instead = facts.find((fact) => fact.id === replacement);
    if (!wrong || !instead || bundled.has(key)) continue;
    const caller: Caller = {
      scope,
      principal: cap(by),
      ceiling: 'scope',
      now: Math.min(ruledAt, nowSeconds()),
    };
    const correction: Correction = {
      ref: { kind: 'fact', id: wrong.id },
      home: scope,
      kind: act === 'reject' ? 'wrong' : 'changed',
      to: instead.fact,
      reason,
      reach: 'scope',
      occasion: bundle.name,
      alike: [],
    };
    yield* run(() => correct(caller, correction));
  }

  const sent = bundle.metadata?.leftOut;
  return {
    ...counts,
    ...importPlaybooks(store, bundle, options),
    leftOut: [
      ...(Array.isArray(sent) ? sent : LEFT_OUT),
      ...(preserveTrust ? [] : NOT_BELIEVED),
      ...missing,
    ],
  };
}

/** One that is here under its title stays as it is, even if it is archived or deprecated. */
function importPlaybooks(
  store: StorageAdapter,
  { playbooks, metadata }: MemoryBundle,
  { targetScope }: BundleImportOptions,
): Pick<ImportBundleResult, 'playbooksImported' | 'playbooksSkipped'> {
  const active = store.getActivePlaybooks(targetScope);
  const isHere = ({ title }: Playbook): boolean =>
    [
      ...active,
      ...store
        .searchPlaybooks(targetScope, title, { activeOnly: false, limit: 1000 })
        .map(({ item }) => item),
    ].some((playbook) => playbook.title === title);
  const proofs = metadata?.playbookProofs;
  const news = playbooks.filter((book) => !isHere(book));
  const signed = isRecord(proofs) && store.sign?.(targetScope, news.map(stepText));
  for (const [i, book] of news.entries()) {
    const copy = store.insertPlaybook(toNewPlaybook(book, targetScope));
    if (signed && matchesProof(proofs[book.id], signed[i]))
      store.runBeliefProgram!(() => copySteps(book.id, copy), targetScope);
  }
  return { playbooksImported: news.length, playbooksSkipped: playbooks.length - news.length };
}

/** Only signed instructions may refer to a private original. Ignore passages revised since. */
function* copySteps(source: number, copy: Playbook): Program<void> {
  const draft = yield* open(copy);
  const parts = yield* draft.graph.find('ref', [`playbook:${source}`]);
  for (const part of parts) {
    const { start_offset: start, end_offset: end, value_key: words } = part;
    if (part.kind !== 'part' || !words || start < 0 || end > copy.instructions.length) continue;
    if (normalizeFactText(copy.instructions.slice(start, end)) !== words) continue;
    const ref = { kind: 'playbook', id: copy.id, start, end } as const;
    const line = yield* lineAt(draft, ref, words);
    yield* link(draft, line, 'for', [part.node_id], 'bundled step');
  }
  if (draft.graph.change.nodes.length) yield* commit(draft);
}

function toNewPlaybook(pb: Playbook, targetScope: MemoryScope): NewPlaybook {
  return {
    ...targetScope,
    title: pb.title,
    description: pb.description,
    instructions: pb.instructions,
    references: pb.references,
    templates: pb.templates,
    scripts: pb.scripts,
    assets: pb.assets,
    tags: pb.tags,
    rationale: pb.rationale,
    status: pb.status,
  };
}
