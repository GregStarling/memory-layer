import type {
  BeliefCapability,
  BeliefNode,
  BeliefRuling,
  ContextReceipt,
  Decide,
  Grade,
  MemoryView,
  Ref,
  Rederive,
  ReplayReport,
  StandingChange,
} from '../../contracts/belief.js';
import { ValidationError } from '../../contracts/errors.js';
import { normalizeScope, type MemoryScope } from '../../contracts/identity.js';
import type { Statement } from '../../contracts/statement.js';
import { compareTemporalIds, type TemporalId } from '../../contracts/temporal.js';
import type { KnowledgeMemory, Turn, WorkingMemory } from '../../contracts/types.js';
import type { MemoryVisibilityClass } from '../../contracts/visibility-class.js';
import type { MemoryContext } from '../context.js';
import type { PastState } from '../temporal.js';
import { BranchStore, openStore, type PastStore } from './branch-store.js';
import {
  firstEventOf,
  nodesOver,
  pointAt,
  questionsTo,
  readerOf,
  rowThen,
  rulingsOver,
  viewOf,
  withFacts,
} from './branch.js';
import type { BranchContext, Point } from './branch.js';
import { notFound, refKey } from './commit.js';
import { nodeId, pick, stands } from './graph.js';
import { isOpenTo, isSeen, refOf, type Reader } from './report.js';
import { placeOf, readHistory, Telling, type History, type Rewrite } from './retell.js';
import { digestOf, shownIn } from './shown.js';
import { names } from './stand.js';

export interface ReplayContext extends BranchContext {
  /** The receipts of the answers given after one event and up to another. Stored ones are read here and nowhere else. */
  receipts(after: TemporalId, to: TemporalId): Promise<ContextReceipt[]>;
  /** Leaves out of a fact only the words with which it was taught. Others may have said it too. */
  onlyWords?: boolean;
}

type Shown = MemoryScope & { id: number; visibility_class?: MemoryVisibilityClass };
type ReplayOptions = Parameters<BeliefCapability<MemoryContext>['replay']>[0];

/** One run in 2 passes a coin, one in 500,000 passes it 20 times. */
const RUNS = 20;
/** How often chance may pass for a difference between the arms of a replay with a model. */
const CHANCE = 0.01;

const LIMITS = [
  'What a model would have written from other inputs is not known.',
  'What the agent was thinking is not recorded.',
  'Nothing is known of what led to a fact from before the upgrade.',
  'The code that runs now is used, and not that of the time.',
  'Embeddings of a remote provider are not computed again.',
];

/** JSON with the keys of every object in order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, held: unknown) => {
    if (held === null || typeof held !== 'object' || Array.isArray(held)) return held;
    return Object.fromEntries(Object.entries(held).sort(([a], [b]) => (a < b ? -1 : 1)));
  }) ?? 'undefined';

type Counts = Record<string, number>;

/** If a decision ties, keep the first occurrence, as in a left-to-right vote. */
function tally(outcomes: unknown[], total: Counts) {
  const counts: Counts = {};
  const keys = outcomes.map(canonical);
  for (const key of keys) {
    counts[key] = (counts[key] ?? 0) + 1;
    total[key] = (total[key] ?? 0) + 1;
  }
  const key = keys.reduce((best, next) => counts[next] > counts[best] ? next : best);
  return { key, counts, value: outcomes[keys.indexOf(key)] };
}

const TEXT: Partial<Record<Ref['kind'], string>> = {
  turn: 'content',
  summary: 'summary',
  fact: 'fact',
  playbook: 'instructions',
};

/** The words of a node, or all of the text that it is a stretch of. */
async function textOf(ctx: ReplayContext, store: PastStore, node: BeliefNode): Promise<string> {
  const { ref_kind: kind, ref_id: id, start_offset: start, end_offset: end } = node;
  const row = (await rowThen(ctx.asyncAdapter, store, { kind, id })) as Record<
    string,
    unknown
  > | null;
  const text = String(row?.[TEXT[kind] ?? ''] ?? '');
  return start < 0 ? text : text.slice(start, end);
}

type Words = Pick<
  Statement,
  'turnId' | 'text' | 'start' | 'stance' | 'speaker' | 'voice' | 'occasion' | 'saidAt'
>;

/** Words as whoever writes a text again is given them. */
const statement = (
  words: Words,
  slotKey: string | null = null,
  valueKey: string | null = null,
): Statement => {
  const end = words.start + words.text.length;
  return {
    ...words,
    end,
    claimStart: words.start,
    claimEnd: end,
    alsoSays: [],
    subject: null,
    slotKey,
    valueKey,
  };
};

const statementOf = (node: BeliefNode, text: string): Statement =>
  statement(
    {
      turnId: node.ref_kind === 'turn' ? node.ref_id : 0,
      text,
      start: Math.max(0, node.start_offset),
      stance: node.stance ?? 'asserted',
      speaker: node.origin ?? 'memory',
      voice: node.voice ?? 'model',
      occasion: node.occasion ?? '',
      saidAt: node.said_at ?? 0,
    },
    node.slot_key,
    node.value_key,
  );

const statementIn = (turn: Turn): Statement =>
  statement({
    turnId: turn.id,
    text: turn.content,
    start: 0,
    stance: 'asserted',
    speaker: turn.actor,
    voice: turn.role === 'user' ? 'person' : 'model',
    occasion: turn.session_id,
    saidAt: turn.created_at,
  });

const rewriteWith =
  (ctx: ReplayContext, store: PastStore, rederive: Rederive): Rewrite =>
  async (out, held) => {
    const given = held.map(async ({ node, text }) =>
      statementOf(node, text ?? (await textOf(ctx, store, node))),
    );
    const inputs = await Promise.all(given);
    const kind =
      out.kind === 'claim' ? 'extraction' : out.ref_kind === 'playbook' ? 'playbook' : 'summary';
    const recorded = await textOf(ctx, store, out);
    const text = await rederive({ kind, inputs, recorded });
    return text === recorded ? null : text;
  };

/** What the engine decides about a fact. The rest of a row is as it was recorded. */
const DECIDED = [
  'fact',
  'normalized_fact',
  'fact_value',
  'is_negated',
  'knowledge_state',
  'disputed_at',
  'dispute_reason',
  'retired_at',
  'retired_reason',
  'superseded_at',
  'superseded_by_id',
  'evidence_count',
  'confirmation_count',
] as const satisfies (keyof KnowledgeMemory)[];

interface Difference {
  node: BeliefNode;
  change: StandingChange;
}

/** What is there in only one of two tellings, or stands or reads differently. */
function differences(here: Telling, there: Telling): Difference[] {
  const [before, after] = [here.nodes(), there.nodes()];
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((place) => {
    const [was, is] = [before.get(place), after.get(place)];
    const node = (is ?? was)!;
    const [one, other] = [here, there].map(({ changed }) =>
      changed.get(node.kind === 'claim' ? node.ref_id : 0),
    );
    const isSameRow = DECIDED.every((key) => one?.[key] === other?.[key]);
    if (
      was?.standing === is?.standing &&
      isSameRow &&
      here.lines.get(place) === there.lines.get(place)
    )
      return [];
    return [
      {
        node,
        change: { ref: refOf(node), before: was?.standing ?? null, after: is?.standing ?? null },
      },
    ];
  });
}

/** The facts that are not there, or not as they were. */
function factsIn(
  state: PastState,
  there: Telling,
  differing: Difference[],
): Map<number, KnowledgeMemory | null> {
  const recorded = new Map(state.knowledge.map((row) => [row.id, row]));
  const claims = differing.filter(({ node }) => node.kind === 'claim');
  return new Map(
    claims.map(({ node: { ref_id: id }, change }) => {
      const [was, is] = [recorded.get(id), there.changed.get(id)];
      if (change.after === null || !is) return [id, null];
      return [id, was ? { ...was, ...pick(is, DECIDED) } : is];
    }),
  );
}

/** The kinds of which a part can be left out. Of a document only what was heard in it is held. */
const IN_PARTS: Ref['kind'][] = ['turn', 'summary', 'playbook', 'document'];

function checkPart({ kind, start, end }: Ref): void {
  if (start === undefined && end === undefined) return;
  const isStretch = start !== undefined && end !== undefined && start >= 0 && end > start;
  if (isStretch && IN_PARTS.includes(kind)) return;
  throw new ValidationError(`Belief: this part of a ${kind} cannot be left out`);
}

type TextKey<T> = { [K in keyof T]: T[K] extends string ? K : never }[keyof T];

/** The rows without what is left out of them. One of which nothing is left is gone. */
function rowsWithout<T extends { id: number }>(
  rows: T[],
  kind: Ref['kind'],
  without: Ref[],
  key?: TextKey<T>,
): T[] {
  return rows.flatMap((row) => {
    const cuts = without.filter((ref) => ref.kind === kind && ref.id === row.id);
    if (cuts.length === 0) return [row];
    if (key === undefined || cuts.some(({ start }) => start === undefined)) return [];
    // As long as before, since lines are found by their place.
    const cut = (text: string, { start, end }: Ref) =>
      text.slice(0, start) + text.slice(start, end).replace(/[^]/g, ' ') + text.slice(end);
    const text = cuts.reduce(cut, row[key] as string);
    return text.trim() === '' ? [] : [{ ...row, [key]: text }];
  });
}

/** Rows with another text than the one of which lines were recorded. */
const rewordedIn = <K extends string, T extends { id: number } & Record<K, string>>(
  kind: Ref['kind'],
  column: K,
  recorded: T[],
  here: T[],
): string[] => {
  const texts = new Map(recorded.map((row) => [row.id, row[column]]));
  return here.flatMap((row) =>
    texts.get(row.id) === row[column] ? [] : [refKey({ kind, id: row.id })],
  );
};

/** What a derived text says of which lines were recorded, or null when none were. */
function linesLeft(
  { kind, id }: Ref,
  whole: string,
  here: Telling,
  there: Telling,
  differing: Difference[],
): string | null {
  const isOf = (node: BeliefNode) => node.ref_kind === kind && node.ref_id === id;
  if (![...here.nodes().values()].some(isOf)) return null;
  const lines = differing
    .filter(({ node }) => isOf(node))
    .sort((a, b) => b.node.start_offset - a.node.start_offset);
  let text = whole;
  for (const { node, change } of lines) {
    const { start_offset: start, end_offset: end } = node;
    const isUp = change.after !== null && stands(change.after, 'part');
    const line = isUp ? (there.lines.get(placeOf(node)) ?? text.slice(start, end)) : '';
    text = start < 0 ? line : text.slice(0, start) + line + text.slice(end);
  }
  return text;
}

/** What else a summary holds was drawn from the same turns. */
const retitled = (row: WorkingMemory, summary: string): WorkingMemory => ({
  ...row,
  summary,
  key_entities: [],
  topic_tags: [],
  episode_recap: null,
});

/** One arm of the experiment. */
class Arm {
  /** What nobody can write again. */
  readonly lost = new Map<string, Ref>();
  private readonly summaries = new Map<number, string>();

  constructor(
    readonly telling: Telling,
    /** What is left out of it. */
    private readonly without: Ref[],
    /** What the other arm leaves out, so that the same is written again in both. */
    private readonly touching: Ref[],
    /** Whether it was recorded what the lines of a summary were drawn from. */
    private readonly hasLines: (summary: number) => Promise<boolean>,
    private readonly rederive?: Rederive,
  ) {}

  /** A past as it is in this arm. */
  async stateOf(state: PastState, unchanged: Telling): Promise<PastState> {
    const { telling, without } = this;
    const differing = differences(unchanged, telling);
    const facts = factsIn(state, telling, differing);
    for (const { kind, id } of without) {
      if (kind === 'fact' && !telling.changed.has(id)) facts.set(id, null);
    }
    const left = (kind: Ref['kind'], id: number, text: string) =>
      linesLeft({ kind, id }, text, unchanged, telling, differing);

    const workingMemory: WorkingMemory[] = [];
    const moved = new Set(state.workingMemory.map((row) => row.id));
    for (const row of rowsWithout(state.workingMemory, 'summary', without, 'summary')) {
      const text = left('summary', row.id, row.summary);
      const kept =
        text === null ? await this.summaryOf(row, state.turns) : { ...row, summary: text };
      if (!kept || kept.summary.trim() === '') continue;
      const recorded = state.workingMemory.find(({ id }) => id === row.id)!;
      const isSame = kept.summary === recorded.summary;
      if (!isSame && !/[^\s\p{P}]/u.test(kept.summary)) continue;
      if (isSame) moved.delete(row.id);
      workingMemory.push(isSame ? kept : retitled(kept, kept.summary));
    }
    const playbooks = rowsWithout(state.playbooks, 'playbook', without, 'instructions')
      .map((row) => ({
        ...row,
        instructions: left('playbook', row.id, row.instructions) ?? row.instructions,
      }))
      .filter((row) => row.instructions.trim() !== '');
    const isItemLeft = (id: number) =>
      without.some((ref) => ref.kind === 'work_item' && ref.id === id);
    const { findRulings, readBeliefs } = state;
    const reworded = new Set([
      ...rewordedIn('summary', 'summary', state.workingMemory, workingMemory),
      ...rewordedIn('playbook', 'instructions', state.playbooks, playbooks),
    ]);
    const hasLines = (node: BeliefNode) =>
      node.kind !== 'part' || !reworded.has(refKey(refOf(node)));
    const isRetold = ({ ref_kind: kind, ref_id: id }: BeliefRuling) =>
      kind !== null && id !== null && telling.isAbout({ kind, id });
    return {
      ...withFacts(state, facts),
      findRulings:
        findRulings &&
        (async (scope, keys) => [
          ...(await findRulings(scope, keys)).filter((ruling) => !isRetold(ruling)),
          ...(await rulingsOver(telling)(scope, keys)),
        ]),
      readBeliefs:
        readBeliefs &&
        (async (request, scope) => {
          const recorded = (await readBeliefs(request, scope)) as BeliefNode[];
          const retold = (await nodesOver(telling)(request, scope)) as BeliefNode[];
          return [...recorded.filter((node) => !telling.isAbout(refOf(node))), ...retold].filter(
            hasLines,
          );
        }),
      turns: rowsWithout(state.turns, 'turn', without, 'content'),
      workingMemory,
      playbooks: this.based('playbook', playbooks, moved),
      workItems: this.based('work_item', rowsWithout(state.workItems, 'work_item', without), moved),
      workClaims: state.workClaims.filter((claim) => !isItemLeft(claim.work_item_id)),
      handoffs: rowsWithout(state.handoffs, 'handoff', without).filter(
        (handoff) => !isItemLeft(handoff.work_item_id),
      ),
      associations: rowsWithout(state.associations, 'association', without),
    };
  }

  /** Those not made with a summary that has moved. What the others would say nobody knows. */
  private based<T extends { id: number; source_working_memory_id: number | null }>(
    kind: Ref['kind'],
    rows: T[],
    moved: ReadonlySet<number>,
  ): T[] {
    if (this.without.length === 0) return rows;
    const isLost = ({ source_working_memory_id: source }: T) =>
      source !== null && moved.has(source);
    for (const { id } of rows.filter(isLost)) this.lose({ kind, id });
    return rows.filter((row) => !isLost(row));
  }

  /** A summary of which only the turns are known: without one of them nobody knows what it would say. */
  private async summaryOf(row: WorkingMemory, turns: Turn[]): Promise<WorkingMemory | null> {
    const { session_id: session, turn_id_start: first, turn_id_end: last } = row;
    const summed = turns.filter(
      (turn) => turn.session_id === session && turn.id >= first && turn.id <= last,
    );
    const isTouched = this.touching.some(
      ({ kind, id }) => kind === 'turn' && summed.some((turn) => turn.id === id),
    );
    if (!isTouched || (await this.hasLines(row.id))) return row;
    if (this.rederive) {
      const inputs = rowsWithout(summed, 'turn', this.without, 'content').map(statementIn);
      if (inputs.length === 0) return null;
      const known = this.summaries.get(row.id);
      const text =
        known ?? (await this.rederive({ kind: 'summary', inputs, recorded: row.summary }));
      this.summaries.set(row.id, text);
      return text === '' ? null : retitled(row, text);
    }
    if (this.without.length === 0) return row;
    this.lose({ kind: 'summary', id: row.id });
    return null;
  }

  private lose(ref: Ref): void {
    this.lost.set(refKey(ref), ref);
  }
}

const logFactorial = (n: number): number => {
  let sum = 0;
  for (let i = 2; i <= n; i += 1) sum += Math.log(i);
  return sum;
};
const logWays = (n: number, k: number): number =>
  logFactorial(n) - logFactorial(k) - logFactorial(n - k);

/**
 * How likely `a` of n runs and `b` of n others, or counts further apart, are if both come from the
 * same coin: Fisher's exact test, two-sided.
 */
export function chanceOf(a: number, b: number, n: number): number {
  const all = a + b;
  const likely = (x: number) => Math.exp(logWays(n, x) + logWays(n, all - x) - logWays(2 * n, all));
  const limit = likely(a) * (1 + 1e-9);
  let sum = 0;
  for (let x = Math.max(0, all - n); x <= Math.min(n, all); x += 1) {
    if (likely(x) <= limit) sum += likely(x);
  }
  return Math.min(1, sum);
}

type Decision = ReplayReport['decisions'][number];

/**
 * Goes through recorded history again without some of it, and takes the decisions of that time
 * again. First everything is done with nothing left out: what does not come out as it was
 * recorded, or not every time, shows nothing about causes.
 * @experimental
 */
export async function replay(
  ctx: ReplayContext,
  options: ReplayOptions = {},
): Promise<ReplayReport> {
  const {
    without = [],
    decide = shownIn as Decide<MemoryContext>,
    rederive,
    samples = RUNS,
  } = options;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new ValidationError("Belief: 'samples' must be a positive whole number");
  }
  const { asyncAdapter } = ctx;
  const scope = normalizeScope(ctx.config.scope);
  const reader = readerOf(ctx);
  const end = await pointAt(asyncAdapter, scope, options.to);
  const start = options.from ? (await pointAt(asyncAdapter, scope, options.from)).cut.eventId : '0';
  const store = openStore(asyncAdapter, scope, end.cut);
  /** When the first of what is left out came to be. */
  let since: TemporalId | null = null;
  for (const ref of without) {
    checkPart(ref);
    const row: Shown | null = await rowThen(asyncAdapter, store, ref);
    if (!row || !isOpenTo(row.visibility_class ?? 'private', row, reader)) throw notFound(ref);
    const event = await firstEventOf(store, ref.kind, row);
    if (since === null || compareTemporalIds(event, since) < 0) since = event;
  }

  const history = await readHistory(store, new BranchStore(store, end.at), without, ctx.onlyWords);
  const control = new Telling(history);
  await control.advance();
  const failures = notReproduced(history, control, reader);
  const isSteady = failures.length === 0;

  const unchanged = new Telling(history, { control });
  const changed = new Telling(history, { control, isWithout: true });
  const hasLines = async (id: number): Promise<boolean> => {
    const nodes = await store.read({ op: 'find', by: 'ref', keys: [`summary:${id}`] });
    return nodes.some((node) => node.kind === 'part');
  };
  const recorded = new Arm(unchanged, [], without, hasLines);
  let [withIt, withoutIt] = [[recorded], [new Arm(changed, without, without, hasLines)]];
  if (rederive) {
    const probe = new Telling(history, { control, isWithout: true });
    await probe.advance();
    const rewrite = rewriteWith(ctx, store, rederive);
    const mayShow = (node: BeliefNode) => isSeen(node, reader);
    const how = { control, again: probe.differing, rewrite, mayShow };
    const runs = Array.from({ length: samples });
    withIt = runs.map(() => new Arm(new Telling(history, how), [], without, hasLines, rederive));
    withoutIt = runs.map(() => {
      const retold = new Telling(history, { ...how, isWithout: true });
      return new Arm(retold, without, without, hasLines, rederive);
    });
  }
  const arms = [recorded, ...withIt, ...withoutIt];

  const decisions: Decision[] = [];
  const notes: string[] = [];
  const counts: Record<'with' | 'without', Counts> = { with: {}, without: {} };
  const given = await ctx.receipts(start, end.cut.eventId);
  const isBefore = ({ cut }: ContextReceipt) =>
    since !== null && compareTemporalIds(cut, since) < 0;
  const receipts = given.filter((receipt) => !isBefore(receipt));
  /** Chance is given one try in all, however many decisions there are. */
  const isChance = (a: number, b: number) => chanceOf(a, b, samples) >= CHANCE / receipts.length;

  for (const receipt of receipts.sort((a, b) => compareTemporalIds(a.cut, b.cut))) {
    for (const { telling } of arms) await telling.advance(receipt.cut);
    const { cut, question, askedAt } = receipt;
    const point: Point = { cut: { eventId: cut }, at: askedAt, exact: true };
    const past = await ctx.openPast(point.cut, askedAt, receipt);
    const then = openStore(asyncAdapter, scope, point.cut);
    const asRecorded = questionsTo(ctx, then, new BranchStore(then, askedAt));

    const shownTo = async (arm: Arm) => {
      const state = await arm.stateOf(past.state, unchanged);
      const retold = questionsTo(ctx, then, arm.telling);
      const about = (ref: Ref) => (arm.telling.isAbout(ref) ? retold : asRecorded);
      const questions: Pick<MemoryView, 'standing' | 'why'> = {
        standing: (ref) => about(ref).standing(ref),
        why: (ref) => about(ref).why(ref),
      };
      const view = viewOf(ctx, point, cut, async () => ({ ...past, state }), questions);
      return { context: await past.contextOf(state, question || undefined), view };
    };
    type Given = Awaited<ReturnType<typeof shownTo>>;
    const decided = async (among: Given[], times = samples): Promise<unknown[]> => {
      const outcomes = [];
      for (let i = 0; i < times; i += 1) {
        const { context, view } = among[i % among.length];
        // Each time as if nobody had seen it, whatever a decision does to what it is given.
        outcomes.push(await decide(structuredClone(context), view));
      }
      return outcomes;
    };
    const shownToAll = async (among: Arm[]): Promise<Given[]> => {
      const all = [];
      for (const arm of among) all.push(await shownTo(arm));
      return all;
    };

    const wrong: string[] = [];
    const asShown = await shownTo(recorded);
    if (digestOf(asShown.context) !== receipt.digest) {
      wrong.push(`What was shown for "${question}" could not be put together again.`);
    }
    const steady = await decided([asShown]);
    const before = rederive ? await decided(await shownToAll(withIt)) : steady;
    const after = without.length > 0 ? await decided(await shownToAll(withoutIt)) : before;
    // Once more, in case it is a clock that has turned and not the memory.
    if (without.length > 0) steady.push(...(await decided([asShown], 1)));
    const unsteady = (arm: string) =>
      `${arm} the decision on "${question}" did not always come out the same.`;
    const held = tally(before, counts.with);
    const came = tally(after, counts.without);
    const unsteadyControl = new Set(steady.map(canonical)).size > 1;
    if (unsteadyControl) wrong.push(unsteady('With nothing changed'));
    if (!rederive && Object.keys(came.counts).length > 1) wrong.push(unsteady('Without it'));
    failures.push(...wrong);

    let isChanged = held.key !== came.key;
    const chance = (key: string) => isChance(held.counts[key] ?? 0, came.counts[key] ?? 0);
    if (isChanged && rederive && chance(held.key) && chance(came.key)) {
      isChanged = false;
      notes.push(
        `With and without it, the decision on "${question}" differed no more than chance can explain.`,
      );
    }
    const isReproduced = isSteady && wrong.length === 0;
    decisions.push({
      receipt,
      control: isReproduced ? 'reproduced' : 'failed',
      before: held.value,
      after: came.value,
      changed: isChanged,
    });
  }

  for (const { telling } of arms) await telling.advance();
  const turned = turnedIn(unchanged, rederive ? withIt : [], withoutIt);
  const isShown = ({ node }: Pick<Difference, 'node'>) => isSeen(node, reader);
  const standings = turned.filter(isShown).map(({ change }) => change);
  const sampled = [...withIt, ...withoutIt];
  const doubtful = new Map(sampled.flatMap(({ telling }) => [...telling.unknown]));
  const lost = new Map(sampled.flatMap((arm) => [...arm.lost]));
  const named = [...doubtful.values()].filter((node) => isSeen(node, reader));
  const isDifferent =
    given.length > 0 ? decisions.some((decision) => decision.changed) : turned.length > 0;
  const isTelling = given.length > 0 ? mayTell(history, scope, doubtful) : doubtful.size > 0;
  const isKnown = !isTelling && lost.size === 0 && end.exact;
  const things = (n: number) => `${n} ${n === 1 ? 'thing' : 'things'} that this caller may not see`;
  const earlier = given.length - receipts.length;
  const [unnamed, hidden] = [doubtful.size - named.length, turned.length - standings.length];
  if (!given.length) notes.push('No receipt was kept in this time, so no decision was taken again.');
  if (earlier) notes.push(
    `${earlier} of the answers were given before any of it was there, so they were not taken again.`,
  );
  if (named.length || lost.size) notes.push(
    'What is named as unknown was made from things of which some are gone or changed. What would have been made from the rest was not recorded.',
  );
  if (unnamed) notes.push(`What became of ${things(unnamed)} is not known.`);
  if (hidden) notes.push(`${things(hidden)} stood differently too.`);
  return {
    control: failures.length === 0 ? 'reproduced' : 'failed',
    grade: gradeOf(failures.length === 0, isDifferent, isKnown, rederive !== undefined),
    decisions,
    standings,
    steps: withoutIt[0].telling.steps,
    unknown: [...named.map(refOf), ...lost.values()],
    ...(rederive && { arms: { n: samples, ...counts } }),
    limits: [
      ...LIMITS,
      `Each decision was taken ${samples} times. One that comes out differently less often than that may pass as steady.`,
      ...failures,
      ...notes,
    ],
  };
}

/**
 * What stands differently without what is left out. With a model that is only what came out so in
 * every run without it and in none with it.
 */
function turnedIn(unchanged: Telling, withIt: Arm[], withoutIt: Arm[]): Difference[] {
  const inRun = ({ telling }: Arm) =>
    differences(unchanged, telling).filter(({ change }) => change.before !== change.after);
  const nameOf = ({ node, change }: Difference) => `${placeOf(node)} ${change.after}`;
  const namesIn = (arm: Arm) => new Set(inRun(arm).map(nameOf));
  const [first, ...others] = withoutIt;
  const [always, never] = [others.map(namesIn), withIt.map(namesIn)];
  return inRun(first).filter((found) => {
    const name = nameOf(found);
    return always.every((names) => names.has(name)) && !never.some((names) => names.has(name));
  });
}

/**
 * Whether things of which nobody knows what they would say may have had a part in an answer: whoever
 * asked could be shown one or what rests on one, or a ruling has to do with it, which reaches further.
 */
function mayTell(
  { nodes, steps }: History,
  asker: MemoryScope,
  doubtful: ReadonlyMap<string, BeliefNode>,
): boolean {
  const reached = new Set([...doubtful.values()].map(nodeId));
  const supports = steps.flatMap((step) => step.supports);
  // What rests on something mostly comes after it, so the first round finds nearly all.
  for (let before = -1; before !== reached.size; ) {
    before = reached.size;
    for (const { inputs, out_node: out } of supports)
      if (inputs.some((id) => reached.has(id))) reached.add(out);
  }
  const rulings = steps.flatMap((step) => step.rulings);
  const isRuled = (node: BeliefNode) =>
    rulings.some((ruling) => ruling.replacement === node.node_id || names(ruling, node));
  // A line does not say who may read the text that it is in.
  return [...reached]
    .map((id) => nodes.get(id)!)
    .some((node) => node.kind === 'part' || isSeen(node, asker) || isRuled(node));
}

function gradeOf(
  isReproduced: boolean,
  isDifferent: boolean,
  isKnown: boolean,
  isSampled: boolean,
): Grade {
  if (!isReproduced) return 'coincident';
  if (!isDifferent || !isKnown) return 'recorded';
  return isSampled ? 'sampled' : 'demonstrated';
}

/** What does not stand as it was recorded when it is told again with nothing left out. */
function notReproduced({ nodes }: History, control: Telling, reader: Reader): string[] {
  const retold = control.nodes();
  return [...nodes.values()].flatMap((node) => {
    const standing = retold.get(placeOf(node))?.standing;
    if (node.kind === 'source' || standing === node.standing) return [];
    const name = isSeen(node, reader)
      ? `${node.ref_kind} ${node.ref_id}`
      : 'Something that this caller may not see';
    return [`${name} was ${node.standing} and came out as ${standing ?? 'nothing'}.`];
  });
}
