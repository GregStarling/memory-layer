import type { NormalizedMemoryScope } from './identity.js';
import type { Stance, Statement, Voice } from './statement.js';
import type { TemporalId } from './temporal-id.js';
import type {
  KnowledgeMemory,
  KnowledgeState,
  NewKnowledgeMemory,
  PaginatedResult,
  PaginationOptions,
  SearchOptions,
  SearchResult,
  TurnRole,
} from './types.js';
import type { MemoryVisibilityClass } from './visibility-class.js';

/** @experimental */
export interface Principal {
  id: string;
  voice: Voice;
}

/** The host itself: library calls and admin keys. */
export const OPERATOR: Principal = { id: 'operator', voice: 'operator' };
/**
 * HTTP callers whose key names no voice, or who need no key. They may rule as people do,
 * and every ruling shows where it came from.
 */
export const UNLABELLED_HTTP: Principal = { id: 'unlabelled:http', voice: 'person' };
/** The same for an MCP server without a configured voice. */
export const UNLABELLED_MCP: Principal = { id: 'unlabelled:mcp', voice: 'person' };

/**
 * Memory shown in a prompt stands between `${MEMORY_FENCE_OPEN}${id}>` and
 * `${MEMORY_FENCE_CLOSE}${id}>`. Both carry the id, so a stored text cannot end the fence
 * early. What comes back inside one is an echo and supports nothing.
 */
export const MEMORY_FENCE_OPEN = '<memory-layer id=';
export const MEMORY_FENCE_CLOSE = '</memory-layer id=';
/** The first line of a Markdown export. A document that has it is memory's own words. */
export const MEMORY_EXPORT_MARKER = '<!-- memory-layer export -->';

/** Stands where words were that a ruling took back. The store still has them. */
export const WITHDRAWN = '[withdrawn]';
/** Stands before such words in what people wrote themselves, which keeps them. */
export const BASIS_CORRECTED = '[basis corrected] ';

/** Something memory holds, or with `start` and `end` a stretch of its text. @experimental */
export interface Ref {
  kind:
    | 'fact'
    | 'summary'
    | 'playbook'
    | 'association'
    | 'work_item'
    | 'handoff'
    | 'document'
    | 'turn';
  id: number;
  start?: number;
  end?: number;
}

/** A point in the past. A time stands for the last event recorded by then. @experimental */
export type Cut = { event: TemporalId } | { time: number };

/** How far a ruling applies. The default is the caller's own scope. @experimental */
export type Reach = 'scope' | 'workspace' | 'tenant';

/** Every reach, the narrowest first. @experimental */
export const REACHES: readonly Reach[] = ['scope', 'workspace', 'tenant'];

/**
 * How sure an answer about causes is.
 *
 * - `demonstrated`: an unchanged control run gave the recorded result again, and leaving out
 *   only the named sources changed it; every step deterministic
 * - `sampled`: the same with a model in the path, as rates over n runs
 * - `recorded`: the link was written when the step ran
 * - `attributed`: a model or shared words named the link
 * - `coincident`: shown together, nothing more
 * - `not_recorded`: from before the upgrade
 * @experimental
 */
export type Grade =
  | 'demonstrated'
  | 'sampled'
  | 'recorded'
  | 'attributed'
  | 'coincident'
  | 'not_recorded';

/** @experimental */
export type Standing =
  | 'trusted'
  | 'provisional'
  | 'candidate'
  | 'disputed'
  | 'superseded'
  | 'rejected';

/** An event and when it was recorded, in unix seconds. @experimental */
export interface Moment {
  event: TemporalId;
  time: number;
}

/** @experimental */
export interface Witness {
  origin: string;
  voice: Voice;
  ref: Ref;
  saidAt: number;
  /** The conversation it was said in, if that is known. */
  occasion: string | null;
  /** The words themselves. Of a document, whose text is not kept, the title. */
  text: string;
}

/** @experimental */
export interface Link {
  from: Ref;
  to: Ref;
  grade: Grade;
  step: string;
}

/** @experimental */
export type RulingAct =
  | 'withdraw'
  | 'reject'
  | 'refuse'
  | 'close'
  | 'propose'
  | 'confirm'
  | 'restore';

/** @experimental */
export interface Ruling {
  id: number;
  act: RulingAct;
  by: Principal;
  reason: string;
  at: Moment;
  refersTo?: number;
  /** On a proposal: what a person or operator would confirm. */
  proposes?: RulingAct;
  /** What it is about. */
  ref?: Ref;
  /** The claim that takes its place. */
  replacement?: Ref;
}

/** @experimental */
export interface Explanation {
  ref: Ref;
  at: Cut;
  standing: Standing;
  /**
   * Each set is enough by itself, and only as a whole: with nothing else said for it, and all that
   * speaks against it, it would stand. The one that was complete first comes first. Empty when
   * nothing holds it up, and when what does was not recorded.
   */
  sets: Witness[][];
  /**
   * False when something else may hold it up too: more sets than were asked for, words that the
   * caller may not see, or an origin that was not recorded.
   */
  complete: boolean;
  /** Independent voices for the claim. Repeats and echoes do not count. */
  voices: number;
  /** What adds no voice: memory's own words come back, and what one origin has said again since. */
  echoes: Ref[];
  /** Denials that count, and of a claim whose place another has taken, the words for that one. */
  against: Witness[];
  /**
   * On it, on what it was drawn from, and on the words for either, the earliest first. Undone ones
   * too. Of a claim that was proposed also those that put it in the place of another: they tell who
   * proposed it, which `sets` does no longer once a person has confirmed it.
   */
  rulings: Ruling[];
  /**
   * How the sets lead to it. When there is none, what it was drawn from. Of that, and of what was
   * only noted, no more than the sets asked for.
   */
  path: Link[];
  /** Words and rulings that the caller may not see, as a number only. */
  unseen: number;
}

/** A time in which something was believed, and with the same standing throughout. @experimental */
export interface BeliefInterval {
  standing: Standing;
  from: Moment;
  /** Null while it lasts. */
  to: Moment | null;
  /** What was said or ruled on when it began. Null if that is not known, or not for the caller to see. */
  because: Ref | null;
  /** False for what an older version recorded. */
  exact: boolean;
}

/** @experimental */
export interface Blame {
  ref: Ref;
  /** The words that completed the first sufficient set of the time in which it is, or was last, believed. */
  cause: Witness | null;
  /** When that set was complete. Null without a cause. */
  completedAt: Moment | null;
  grade: Grade;
  /** 1 when the cause is not for the caller to see. */
  unseen: number;
}

/**
 * What rests on something now, directly or through something else. Links that were only noted
 * before the upgrade are not counted.
 * @experimental
 */
export interface Dependents {
  total: number;
  byKind: Partial<Record<Ref['kind'], number>>;
  /** The nearest ones, and through what they rest on it. */
  sample: Link[];
  /** How many of the total the caller may not see. */
  unseen: number;
}

/** What an answer was built from, enough to build it again. @experimental */
export interface ContextReceipt {
  /** Null until it is stored. */
  id: number | null;
  cut: TemporalId;
  /** Empty when there was none. */
  question: string;
  askedAt: number;
  policyHash: string;
  shown: Ref[];
  digest: string;
  label?: string;
  /** Whose turns it was built from: those of the session that reads the receipt, unless named. */
  sessionId?: string;
  /** The options that `getContext` was given beside the question. */
  options?: object;
  found?: SearchHits;
}

/**
 * What the searches for a context gave, as pairs of an id and its rank. The log holds all else
 * that a context is made of, but no index of a time that has passed.
 * @experimental
 */
export interface SearchHits {
  facts: [id: number, rank: number][];
  similar: [id: number, similarity: number][];
  playbooks: [id: number, rank: number][];
}

/** Memory as it stood at a cut. `TContext` is the manager's `MemoryContext`. @experimental */
export interface MemoryView<TContext = unknown> {
  readonly cut: TemporalId;
  /** False where nobody can tell whether memory was just so, or where it never was: see `bisect`. */
  readonly exact: boolean;
  getContext(question?: string): Promise<TContext>;
  search(query: string, options?: SearchOptions): Promise<SearchResult<KnowledgeMemory>[]>;
  facts(page?: PaginationOptions): Promise<PaginatedResult<KnowledgeMemory>>;
  standing(ref: Ref): Promise<Standing | null>;
  why(ref: Ref): Promise<Explanation>;
}

/** A view that can be changed. Nothing done to it reaches the store. @experimental */
export interface MemoryBranch<TContext = unknown> extends MemoryView<TContext> {
  correct(ref: Ref, options: CorrectOptions): Promise<CorrectionReport>;
  forget(ref: Ref, options: RuleOptions): Promise<CorrectionReport>;
  assert(fact: string, by: Principal): Promise<Ref>;
  diff(): Promise<StandingChange[]>;
}

/** @experimental */
export interface StandingChange {
  ref: Ref;
  before: Standing | null;
  after: Standing | null;
}

/** The host's decision, made from what memory shows. Results are compared as canonical JSON. @experimental */
export type Decide<TContext = unknown> = (
  context: TContext,
  view: MemoryView<TContext>,
) => unknown | Promise<unknown>;

/**
 * Writes a derived text again from other inputs, as they read in that arm. An empty answer draws
 * nothing. It is not asked about a step of which the caller may not see everything.
 * @experimental
 */
export type Rederive = (step: {
  kind: 'summary' | 'extraction' | 'playbook';
  inputs: Statement[];
  recorded: string;
}) => Promise<string>;

/** The state after an event, and the time, at which the test answers otherwise. @experimental */
export interface BisectResult extends Moment {
  /**
   * What changed the answer. With `time` it changed without the event: the state from before it
   * answers otherwise too by then, because something had run out or come into force.
   */
  turnedBy: 'event' | 'time';
  /**
   * Whose words it came from. Null when it was not by words, or by the passing of time, or they are
   * not for the caller to see, or the test threw when it was asked about a part of the change.
   */
  cause: Witness | null;
  before: boolean;
  after: boolean;
  /**
   * How many cuts were tried. The test runs more often than that: on both sides of the change once
   * more, on the state from before it at the time of the change, and to name the words in a change of
   * `n` commits and turns up to `log2(n)` times, rounded up.
   */
  probes: number;
  /**
   * True when an event changed the answer and it changes at no other event between the two cuts, all
   * of which were tried. What time alone did between two events is not looked at.
   */
  onlyFlip: true | 'unknown';
}

/** @experimental */
export interface SmallestChange {
  /**
   * Each is enough by itself, and only as a whole. Of a belief they are words, where a fact stands
   * for the words with which it was taught, and of a decision things that its context showed. They
   * are those of the least size that were found.
   */
  sets: Ref[][];
  /**
   * - `smallest`: every smaller set was tried, or cannot be enough by what is recorded
   * - `irreducible`: each thing in a set is needed, but there may be a smaller set
   * - `gave_up`: nothing was found, or the tests ran out before it was known what is needed
   */
  claim: 'smallest' | 'irreducible' | 'gave_up';
  /** How many sets were tried. */
  tests: number;
  /** The weakest of the sets. `coincident` when what was recorded did not come out again. */
  grade: Grade;
  /** What rests on the first set now, the belief that was asked about included. */
  impact: Dependents;
  /** What could not be reproduced, in words. */
  limits: string[];
}

/** @experimental */
export interface ReplayReport {
  /** Whether replaying with nothing changed gave the recorded results. */
  control: 'reproduced' | 'failed';
  /**
   * Of the decisions, if there are any. What is unknown lowers it only where the asker could have
   * been shown it or something that rests on it, or a line of a text or a ruling has to do with it.
   */
  grade: Grade;
  /** One for each answer that was given when something of what is left out was there. */
  decisions: {
    receipt: ContextReceipt;
    /** Whether this one came out as it was recorded, whatever became of the others. */
    control: 'reproduced' | 'failed';
    before: unknown;
    after: unknown;
    /** With a model in the path, only if chance does not explain the difference. */
    changed: boolean;
  }[];
  standings: StandingChange[];
  steps: { recomputed: number; reused: number; skipped: number };
  /**
   * What was made from several things of which some are gone or changed: nobody recorded what would
   * have been made from the rest. What has nothing left to rest on is not here but in `standings`.
   */
  unknown: Ref[];
  /** With a model in the path: how often each decision came out, over `n` runs of either arm. */
  arms?: { n: number; with: Record<string, number>; without: Record<string, number> };
  /** What could not be reproduced, in words. */
  limits: string[];
}

/** Who rules is not an option: it is the capability's principal. @experimental */
export interface RuleOptions {
  reason: string;
  reach?: Reach;
  dryRun?: boolean;
}

/** @experimental */
export interface CorrectOptions extends RuleOptions {
  /** `wrong` hides the claim and the words it rests on. `changed` keeps it true for its time. */
  kind: 'wrong' | 'changed';
  /** What is so instead: a whole claim, as `learnFact` takes it, and not only the new value. */
  to?: string;
  /** With `changed` and `to`: from when the new claim holds, in unix seconds. */
  since?: number;
}

/** @experimental */
export interface CorrectionReport {
  /**
   * `proposed` when the principal may not rule here, because a higher voice stands behind the
   * claim or it is out of reach. Then every claim stands as before until somebody confirms.
   */
  status: 'applied' | 'proposed';
  /** What `restore` or, for a proposal, `confirm` takes. */
  rulingId: number;
  reach: Reach;
  /** The claim that was given as `to`. Only a candidate, which displaces nothing, while it is proposed. */
  replacement: Ref | null;
  /** Everything that stands differently now, hidden and restored things included. */
  changed: Ref[];
  /** The words that no longer count. */
  withdrawn: Ref[];
  hidden: Ref[];
  /** Still shown, but not without a word on it: what people wrote themselves, and what a proposal is about. */
  labelled: Ref[];
  /** Rested on what fell, or says the same, and still stands. */
  survived: { ref: Ref; because: string[] }[];
  restored: Ref[];
  /** Claims that fell with this one, because they share its words. */
  alsoSaid: { ref: Ref; text: string }[];
  /** Tied to the claim only by a link noted before the upgrade. */
  review: Ref[];
  /** Similar claims, reported and not changed, and what an earlier correction had put in the place of this one. */
  lookalikes: { ref: Ref; match: 'key' | 'slot_and_value' | 'text' | 'earlier_correction' }[];
  /** What else came from the same turns and documents. */
  sameOrigin: Ref[];
  /** Answers that were given what is hidden now. They cannot be taken back. */
  leftTheStore: string[];
  notReproducible: { ref: Ref; why: string }[];
  /** What the caller may not see, as numbers only. */
  unseen: { changed: number; withdrawn: number; survived: number; lookalikes: number };
}

/** `memory.belief`. It speaks as the operator. @experimental */
export interface BeliefCapability<TContext = unknown> {
  /**
   * The same for another speaker. A transport passes the principal of its caller and how far
   * that one may rule: no further than the scope unless said. Beyond it, one can only propose.
   */
  as(principal: Principal, ceiling?: Reach): BeliefCapability<TContext>;
  why(ref: Ref, options?: { at?: Cut; maxSets?: number }): Promise<Explanation>;
  when(ref: Ref): Promise<BeliefInterval[]>;
  blame(ref: Ref, options?: { at?: Cut }): Promise<Blame>;
  dependents(ref: Ref | { origin: string }): Promise<Dependents>;
  correct(ref: Ref, options: CorrectOptions): Promise<CorrectionReport>;
  /** Hides a claim. Its text is never erased. */
  forget(ref: Ref, options: RuleOptions): Promise<CorrectionReport>;
  /** What waits for a decision, the latest first. */
  proposals(page?: PaginationOptions): Promise<PaginatedResult<Ruling>>;
  /** Applies a proposal. Takes a person or an operator. */
  confirm(rulingId: number, options: { reason: string }): Promise<CorrectionReport>;
  /** Undoes a ruling, and what was ruled along with it, with a new one. Of a proposal, declines it. */
  restore(rulingId: number, options: { reason: string }): Promise<CorrectionReport>;
  branch(options?: { at?: Cut }): Promise<MemoryBranch<TContext>>;
  /**
   * Finds an event between two cuts at which a test of the past changes its answer. Each try
   * builds the state of that time, unless the test asks for standings and reasons only. Like the
   * other operations here, the first after a fact was stored may write down that it is there.
   *
   * What the test is shown is memory as it was between two changes. Only when the change is found and
   * several things were said or learned in it, it is also asked about parts of it, to tell whose
   * words turned the answer. Memory never was like that, and `exact` is false there. A test that
   * throws then costs the `cause` and nothing else.
   */
  bisect(options: {
    good: Cut;
    bad: Cut;
    test: (view: MemoryView<TContext>) => boolean | Promise<boolean>;
  }): Promise<BisectResult>;
  /**
   * The fewest things without which a belief or a decision would be another. The receipt of a
   * decision is that of its context, as `getContext(question)` gives it, here or on a branch. The decision is
   * taken a few times for each set that is tried, and 20 times or more for the control and for what is
   * found. `maxTests` is 200 unless said.
   */
  smallestChange(
    target: { ref: Ref } | { receipt: ContextReceipt; decide: Decide<TContext> },
    limits?: { maxTests?: number },
  ): Promise<SmallestChange>;
  replay(options?: {
    from?: Cut;
    to?: Cut;
    /** Things of any kind. Of a turn, summary, playbook or document it may be a part. */
    without?: Ref[];
    /** The answers whose decisions are taken again: those that were stored with a receipt, unless given. */
    receipts?: ContextReceipt[];
    decide?: Decide<TContext>;
    rederive?: Rederive;
    /**
     * How often each decision is taken, 20 unless said. With fewer a coin soon passes for a cause,
     * and below 5 no difference that a model makes can be told from chance.
     */
    samples?: number;
  }): Promise<ReplayReport>;
  /**
   * Rebuilds every standing of the tenant from the sources and compares. It reads all of the
   * graph. `unseen` counts the wrong ones that the caller may not see.
   */
  verify(): Promise<{ checked: number; wrong: Ref[]; unseen: number }>;
}

// -- Stored rows, named as their columns. All belong to the tenant of the program that reads them. --

/** One per tenant, all zeros before its first event. Locked before the first read of any write. @experimental */
export interface BeliefHead {
  last_event_id: TemporalId;
  last_recorded_at: number;
  last_ruling_id: number;
  /** The last event before the upgrade. Null when the store never was an older one. */
  cutover_event_id: TemporalId | null;
  upgrade_cursor: string | null;
}

/**
 * A claim or a part is unique by its `ref_kind`, `ref_id` and offsets. A source also needs its
 * `origin`, `voice`, `stance` and `said_at`: the same words can be heard by callers of different
 * voices, and a document can be refreshed. A source with `ref_kind` `fact` needs its `event_id`
 * too, because a fact can be taught twice in one second.
 * @experimental
 */
export interface BeliefNode extends NormalizedMemoryScope {
  node_id: number;
  visibility_class: MemoryVisibilityClass;
  kind: 'source' | 'claim' | 'part';
  ref_kind: Ref['kind'];
  ref_id: number;
  /** -1 for the whole of what is referred to, as in every claim. */
  start_offset: number;
  end_offset: number;
  /** Null on an echo, which speaks for nobody. */
  origin: string | null;
  /** Of a source, who speaks. Of anything else the best voice behind it, a part of the cache. */
  voice: Voice | null;
  occasion: string | null;
  stance: Stance | null;
  said_at: number | null;
  /** The state 5.1.0 had given a row, on the source that stands for its unknown past. */
  carried_state: KnowledgeState | null;
  claim_key: string | null;
  slot_key: string | null;
  value_key: string | null;
  event_id: TemporalId;
  /**
   * This and the rest are a cache of what the supports and rulings say. A source is
   * `provisional`, or `rejected` once withdrawn. A claim that nothing supports is `rejected` too.
   */
  standing: Standing;
  /** Independent speakers for the claim, models left out. */
  voices: number;
  /** 1 when one voice is enough: an explicit, unhedged statement by a person or operator. */
  authority: 0 | 1;
  /** Always above the level of every input of the witness, so nothing holds itself up. */
  level: number;
  /** The support that shows the node is live. */
  witness: number | null;
}

/** Inputs that hold `out_node` up together. Several supports are alternatives. @experimental */
export interface BeliefSupport {
  support_id: number;
  out_node: number;
  event_id: TemporalId;
  /** Only `for` and `against` count. */
  role: 'for' | 'against' | 'echo' | 'shown' | 'noted';
  /** The step that drew a conclusion. Null when the inputs say it themselves. */
  recipe: string | null;
  inputs: number[];
}

/** @experimental */
export interface BeliefRuling {
  ruling_id: number;
  event_id: TemporalId;
  act: RulingAct;
  node_id: number | null;
  ref_kind: Ref['kind'] | null;
  ref_id: number | null;
  start_offset: number | null;
  end_offset: number | null;
  reach: Reach;
  home_scope: NormalizedMemoryScope;
  claim_key: string | null;
  slot_key: string | null;
  value_key: string | null;
  /** Unix seconds. It covers what was said up to then. */
  ruled_at: number;
  by_principal: string;
  by_voice: Voice;
  reason: string;
  refers_to: number | null;
  /** On a proposal: what a person or operator would confirm. */
  proposes: RulingAct | null;
  /** The claim that takes the place of this one. */
  replacement: number | null;
  /** False while conclusions drawn from the claim still have to be recomputed. */
  settled: boolean;
}

/**
 * The receipt of an answer, or of a decision that is no turn. The claims it showed are the inputs
 * of the `shown` supports of its turn's node. With a label it is kept until it is closed.
 * @experimental
 */
export interface BeliefReceipt {
  receipt_id: number;
  home_scope: NormalizedMemoryScope;
  event_id: TemporalId;
  turn_id: number | null;
  label: string | null;
  question: string;
  asked_at: number;
  policy_hash: string;
  digest: string;
  context: Pick<ContextReceipt, 'cut' | 'shown' | 'sessionId' | 'options' | 'found'> & KeptAnswer;
  /** Of a kept one: what was last seen when its question was asked, and from when on to ask again. */
  seen_digest?: string | null;
  due_at: number | null;
  outcome: string | null;
  closed_at: number | null;
}

/** A kept receipt whose answer a change may have altered. @experimental */
export interface BeliefNotice {
  notice_id: number;
  receipt_id: number;
  cause_event_id: TemporalId;
  state: 'pending' | 'changed' | 'unchanged';
}

/** What the receipt of a kept answer holds besides. @experimental */
export interface KeptAnswer {
  /** The answer. Null when memory could not tell. */
  said?: string | null;
  /** What it was then outside the conversation in which it was asked. */
  elsewhere?: string | null;
  /** The facts and turns that it was read from. */
  restsOn?: Ref[];
}

/**
 * A source that is not a sentence of a turn: a stretch of a document, a fact somebody taught,
 * or the unknown past of a row from before the upgrade.
 * @experimental
 */
export interface SourceInput {
  /** Null for a taught fact: its words are the row they are stored in. */
  ref: Ref | null;
  /** Who is counted: a principal, a tool, or the normalized content of a document. */
  origin: string;
  voice: Voice;
  occasion: string | null;
  stance: Stance;
  /**
   * Null when it is being said now, which is a new saying each time. Unix seconds when it was
   * recorded before, as in an import: read again, it is the same saying.
   */
  saidAt: number | null;
  /** Only for a row from before the upgrade: the state 5.1.0 had given it. */
  carriedState?: KnowledgeState;
}

/** The cached part of a node. @experimental */
export type NodeStanding = Pick<
  BeliefNode,
  'node_id' | 'standing' | 'voices' | 'authority' | 'voice' | 'level' | 'witness'
>;

/** What standings would become. Committed it is a correction, read through it is a branch. @experimental */
export type Overlay = ReadonlyMap<number, NodeStanding>;

// -- The store as a belief program sees it --

/**
 * Everything one commit writes. New rows carry negative ids of the program's choosing, each
 * used once in a batch, and other rows of the batch may refer to them, `superseded_by_id` of a
 * row or patch included. The store assigns the event ids. An empty patch only asks for the
 * row, and a batch of nothing else gets no event.
 * @experimental
 */
export interface Batch {
  facts?: {
    id: number;
    row: NewKnowledgeMemory & Partial<Pick<KnowledgeMemory, 'superseded_by_id' | 'retired_reason'>>;
  }[];
  patches?: {
    id: number;
    patch: Partial<Omit<KnowledgeMemory, 'id' | keyof NormalizedMemoryScope>>;
  }[];
  nodes?: Omit<BeliefNode, 'event_id'>[];
  supports?: Omit<BeliefSupport, 'event_id'>[];
  rulings?: Omit<BeliefRuling, 'event_id'>[];
  receipts?: Omit<BeliefReceipt, 'event_id'>[];
  /** The cause is the event of this commit. */
  notices?: Omit<BeliefNotice, 'cause_event_id'>[];
  standings?: NodeStanding[];
  /** What these had been. Only the event keeps it, for whoever asks about the time before. */
  before?: NodeStanding[];
  /** Rulings whose dependents are recomputed by this commit. */
  settled?: number[];
}

/**
 * The one event of a commit, written before those of its facts. Its id is the `event_id` of
 * every belief row of the batch. The rows are never edited, so they are their own history:
 * the graph at a cut is the rows up to that event, and only the changed cache is logged, as it
 * was and as it is.
 * The entity is the first ruling of the batch, else its first support, node or receipt.
 * @experimental
 */
export interface BeliefEvent {
  entity_kind: 'belief';
  event_type: 'belief.ruled' | 'belief.recorded';
  payload: {
    rulings: number[];
    standings: NodeStanding[];
    before: NodeStanding[];
    settled: number[];
  };
}

/**
 * What a belief program asks of the store. Keys of `by: 'ref'` are written `kind:id`, as in
 * `turn:12`. A key of `rulings` is a claim key, a slot key, such a ref, or `ruling:7` for one
 * by its id. `unsettled` asks for the rulings still to be settled, `page` for every node in turn.
 * With a `scope`, `find` answers with the nodes of that scope only. It must not read the others:
 * a tenant may have a scope for each of its users. By `origin` it may read all of the tenant.
 * `moments` tells of events in which change they lie.
 * @experimental
 */
export type StoreRequest =
  | { op: 'head' }
  | { op: 'nodes'; ids: number[] }
  | {
      op: 'find';
      by: 'ref' | 'claim' | 'slot' | 'origin';
      keys: string[];
      scope?: NormalizedMemoryScope;
      /** By slot, only the nodes that have one of these. */
      values?: string[];
      /** For upkeep the store may leave out nodes with no derivation. */
      derivedOnly?: boolean;
    }
  | { op: 'facts'; ids: number[] }
  | { op: 'supports'; out: number[] }
  | { op: 'uses'; in: number[] }
  | { op: 'rulings'; keys: string[] }
  /** The proposals below an id that nobody has decided, the latest first. */
  | { op: 'proposals'; before: number; limit: number }
  | { op: 'unsettled' }
  | { op: 'moments'; events: TemporalId[] }
  | { op: 'page'; after: number; limit: number }
  | { op: 'keptReceipts'; claims: number[]; slots: string[]; words: string[] }
  /** The receipts that a scope keeps under a label and has not closed. */
  | { op: 'kept'; scope: NormalizedMemoryScope }
  /** Notes that these were looked at. It is no change of anything, so no event tells of it. */
  | { op: 'look'; ids: number[]; now: Looked }
  /** The others of a scope that were stored after one event and up to another, or of them those with a digest. */
  | {
      op: 'receipts';
      scope: NormalizedMemoryScope;
      after: TemporalId;
      to: TemporalId;
      digest?: string;
    }
  /**
   * The ids of all of a kind that the tenant holds, whoever may see it, and that has a word of
   * every group. Of the facts only those that stand. It may name some that lack a word.
   */
  | { op: 'holding'; kind: Written; groups: string[][] }
  /** These with their words. */
  | { op: 'copies'; kind: Written; ids: number[] }
  /** The links that some facts are an end of. */
  | { op: 'links'; facts: number[] }
  | { op: 'commit'; batch: Batch };

/** The kinds of things that have words of their own. @experimental */
export type Written = Exclude<Ref['kind'], 'association' | 'document'>;

/** Something stored, with its words as `CARRIERS` puts them together. @experimental */
export interface Copy extends NormalizedMemoryScope {
  kind: Ref['kind'];
  id: number;
  visibility_class: MemoryVisibilityClass;
  /** Of a turn. */
  role: TurnRole | null;
  created_at: number;
  text: string;
  /** Of a link: the facts at its ends. It has no words but theirs. */
  facts?: number[];
}

/** @experimental */
export type Looked = Partial<Pick<BeliefReceipt, 'seen_digest' | 'due_at' | 'closed_at'>>;

/** The answer to each request. Lists are ordered by id and leave out what does not exist. @experimental */
export interface StoreReplies {
  head: BeliefHead;
  nodes: BeliefNode[];
  find: BeliefNode[];
  /** The public rows as they are now. */
  facts: KnowledgeMemory[];
  supports: BeliefSupport[];
  /** The supports that have one of the nodes among their inputs. */
  uses: BeliefSupport[];
  rulings: BeliefRuling[];
  proposals: BeliefRuling[];
  unsettled: BeliefRuling[];
  /** The change that each event is part of, by its first event. */
  moments: { of: TemporalId; at: Moment }[];
  page: BeliefNode[];
  keptReceipts: BeliefReceipt[];
  kept: BeliefReceipt[];
  look: null;
  receipts: BeliefReceipt[];
  holding: number[];
  copies: Copy[];
  links: Copy[];
  commit: {
    event: TemporalId;
    /** The stored id for each negative one. */
    ids: ReadonlyMap<number, number>;
    /** The new id of each fact whose hidden row the store could not show again, so that it made another. */
    moved?: ReadonlyMap<number, number>;
    /** The inserted and patched facts as they are now. */
    facts: KnowledgeMemory[];
  };
}

/** @experimental */
export type StoreReply = StoreReplies[StoreRequest['op']];

/**
 * A row that no program wrote, and the facts it is known to have been derived from. These come
 * in the same batch or an earlier one. Leave out those whose row is gone.
 * @experimental
 */
export interface LegacyRow {
  row: KnowledgeMemory;
  premises?: number[];
  /**
   * Where 5.1.0 had seen evidence for it. That counted denials and echoes as support, so these
   * are shown and never counted.
   */
  evidence?: { ref: Ref; saidAt: number }[];
  /**
   * When its words were said, or when it was concluded, if this version inserted it. Then it is a
   * statement of its host, which can end an earlier ruling, or a conclusion that rests on all of
   * its premises. An older version did not know of any ruling.
   */
  saidAt?: number;
}

/** What can be asked without a program. Nothing is locked, adopted or written for it. @experimental */
export type BeliefRead =
  | Exclude<StoreRequest, { op: 'commit' | 'look' }>
  /** The commits after an event, oldest first. */
  | { op: 'commits'; after: TemporalId; limit: number }
  /** The facts that the next program would first give their nodes. */
  | { op: 'raw' };

/** The answer to each read. @experimental */
export interface BeliefReads extends Omit<StoreReplies, 'commit'> {
  commits: ({ event_id: TemporalId } & BeliefEvent['payload'])[];
  raw: LegacyRow[];
}

/** Runs in one transaction. Model calls and embeddings happen outside of it. @experimental */
export type BeliefProgram<T> = () => Generator<StoreRequest, T, StoreReply>;
