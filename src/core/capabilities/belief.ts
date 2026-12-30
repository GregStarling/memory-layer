import { isBaseVisible } from '../../adapters/shared/visibility.js';
import { boundedLimit, cleanText } from '../../adapters/shared/input.js';
import { runBeliefs } from '../../adapters/shared/beliefs.js';
import { DEFAULT_PAGINATION_LIMIT, scoreLexical } from '../../adapters/shared/search.js';
import { tokenizeSearch } from '../../adapters/shared/words.js';
import type { AsyncStorageAdapter } from '../../contracts/async-storage.js';
import { OPERATOR, REACHES } from '../../contracts/belief.js';
import type {
  BeliefCapability,
  BeliefRead,
  BeliefReads,
  CorrectionReport,
  CorrectOptions,
  Cut,
  Explanation,
  Link,
  Principal,
  Reach,
  Ref,
  StoreReply,
  StoreRequest,
  Witness,
} from '../../contracts/belief.js';
import { ValidationError } from '../../contracts/errors.js';
import { normalizeScope } from '../../contracts/identity.js';
import type { MemoryScope, NormalizedMemoryScope, ScopeLevel } from '../../contracts/identity.js';
import { compareTemporalIds, normalizeTemporalId } from '../../contracts/temporal.js';
import type { MemoryEventQuery, TemporalId } from '../../contracts/temporal.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import type { MemoryVisibilityClass } from '../../contracts/visibility-class.js';
import { standingOf } from '../belief/adopt.js';
import { bisect } from '../belief/bisect.js';
import { createBranch, type BeliefContext, type BranchContext } from '../belief/branch.js';
import { notFound } from '../belief/commit.js';
import { confirm, correct, proposals, restore, type Corrected } from '../belief/correct.js';
import { runAsync, type Program } from '../belief/program.js';
import { receiptsBetween } from '../belief/receipts.js';
import { replay } from '../belief/replay.js';
import { isOpenTo, isWords, type Caller } from '../belief/report.js';
import { smallestChange } from '../belief/smallest-change.js';
import {
  bearing,
  blame,
  dependents,
  intervals,
  MAX_SETS,
  type Turn,
  verify,
  when,
  why,
} from '../belief/why.js';
import type { MemoryContext } from '../context.js';
import { emitMemoryEvent } from '../telemetry.js';
import { eventsUpTo, resolvePast } from '../temporal.js';
import { assertEnum, nowSeconds } from '../validation.js';
import type { CapabilityContext } from './context.js';

/**
 * `memory.belief`. What nothing has been recorded about is answered as not found although the row
 * is there. So far that is so of summaries, playbooks, associations, work items and handoffs. A
 * fact is always answered: one that came without a record of its origin says so.
 *
 * `proposals`, `branch` and `replay` write nothing. `why`, `when`, `blame`, `dependents` and
 * `verify` change no fact and nothing that is believed. The first of them after a fact was stored
 * may write down that it is there, if it came without its origin, and how far the store has looked
 * for such facts. That is the rest of the write of the fact, and the next ones write nothing.
 * @experimental
 */
export interface Belief extends Omit<BeliefCapability<MemoryContext>, 'as'> {
  /**
   * The same for another speaker, who may rule no further than `ceiling`: the scope unless said.
   */
  as(principal: Principal, ceiling?: Reach, limits?: Limits): Belief;
}

/** What a transport holds a speaker to, beyond how far they may rule. */
export interface Limits {
  /** They may rule nowhere. */
  mayOnlyPropose?: boolean;
  /** The widest level that their key may ask for. What lies beyond it is not found. */
  keyLevel?: ScopeLevel;
}

const READ = {
  fact: 'getKnowledgeMemoryById',
  summary: 'getWorkingMemoryById',
  playbook: 'getPlaybookById',
  association: 'getAssociationById',
  work_item: 'getWorkItemById',
  handoff: 'getHandoffById',
  document: 'getSourceDocumentById',
  turn: 'getTurnById',
} as const satisfies Record<Ref['kind'], keyof AsyncStorageAdapter>;

/** Facts looked at for the same thing in other words. */
const LOOKED_AT = 50;
/** From here on a text is like another: most of the words, or half of them in a row. */
const ALIKE = 0.5;

/** Ends a program that was only asked what it would do. The store takes back what was written. */
class DryRun extends Error {
  constructor(readonly report: CorrectionReport) {
    super('Belief: a dry run changes nothing');
  }
}

export function createBeliefCapability(
  ctx: BeliefContext & Pick<CapabilityContext, 'openPast'>,
  principal: Principal = OPERATOR,
  ceiling: Reach = 'tenant',
  limits: Limits = {},
): Belief {
  const { asyncAdapter: adapter, config, onEvent, emitKnowledgeChange, maybeEmbedKnowledge } = ctx;
  const scope = normalizeScope(config.scope);
  const { mayOnlyPropose, keyLevel } = limits;
  const reader = { ...scope, keyLevel };
  const caller: Caller = { scope: reader, principal, ceiling, mayOnlyPropose };
  const run = async <T>(program: () => Program<T>, undoable = false): Promise<T> =>
    runBeliefs(adapter, program, scope, undoable);

  /** The home of what is named, or an error that does not tell what is hidden from what is not there. */
  async function homeOf(
    ref: Ref,
  ): Promise<{ home: NormalizedMemoryScope; text: string; row: object }> {
    assertEnum(ref.kind, Object.keys(READ) as Ref['kind'][], 'kind');
    const { id, start, end } = ref;
    const isWhole = start === undefined && end === undefined;
    if (
      !isWhole &&
      !(Number.isInteger(start) && Number.isInteger(end) && start! >= 0 && start! < end!)
    ) {
      throw new ValidationError('Belief: a stretch needs a start and a later end');
    }
    const row: (MemoryScope & { visibility_class?: MemoryVisibilityClass; fact?: string }) | null =
      Number.isInteger(id) && id > 0 ? await adapter[READ[ref.kind]](id) : null;
    if (!row || !isOpenTo(row.visibility_class ?? 'private', row, reader)) throw notFound(ref);
    return { home: normalizeScope(row), text: row.fact ?? '', row };
  }

  /** The home of something that rests on words or on other things, as words themselves do not. */
  async function homeOfMade(ref: Ref) {
    if (isWords(ref.kind)) {
      throw new ValidationError(
        'Belief: words rest on nothing. Ask for what was made of them, or for their dependents',
      );
    }
    return homeOf(ref);
  }

  function checkCut(at: Cut): Cut {
    if (!at || typeof at !== 'object') throw new ValidationError('Belief: expected an event or time');
    if ('event' in at) return { event: normalizeTemporalId(at.event) };
    if (!Number.isFinite(at.time)) {
      throw new ValidationError('Belief: a time is a number of seconds');
    }
    return at;
  }

  /** How a fact stood by the log of its row, which holds what happened to it without a program. */
  async function rowTurns({ kind, id }: Ref, home: MemoryScope, at?: Cut): Promise<Turn[]> {
    if (kind !== 'fact') return [];
    // Reading a fact is logged too, and changes nothing about how it stands.
    const query = {
      entityKind: 'knowledge_memory',
      entityId: String(id),
      exceptType: 'knowledge.touched',
    } as const;
    // An event cut or an unbounded history must include writes ahead of the wall clock.
    const until = at && 'time' in at ? at.time : Number.MAX_SAFE_INTEGER;
    const past = await resolvePast(adapter, home, until);
    const { cutoverAt } = past;
    const turns: Turn[] = [];
    const pageOf = (page: MemoryEventQuery) => adapter.listMemoryEvents(home, page);
    for await (const event of eventsUpTo(pageOf, past, query)) {
      const row = event.payload.after as KnowledgeMemory | undefined;
      if (!row) continue;
      const time = event.recorded_at ?? event.created_at;
      turns.push({
        at: { event: event.event_id, time },
        standing: standingOf(row),
        because: null,
        exact: event.recorded_at != null && cutoverAt !== null && time >= cutoverAt,
      });
    }
    const events = turns.map((turn) => turn.at.event);
    const moments = await adapter.readBeliefs?.({ op: 'moments', events }, home);
    const changes = (moments ?? []) as BeliefReads['moments'];
    // How it stood in the midst of a change nobody has seen.
    return turns
      .map((turn, i) => ({ ...turn, at: changes[i]?.at ?? turn.at }))
      .filter((turn, i, all) => turn.at.event !== all[i + 1]?.at.event)
      .filter((turn) => !at || 'time' in at || compareTemporalIds(turn.at.event, at.event) <= 0);
  }

  /** What there is to say of a fact without a record: its state, and where its evidence was seen. */
  async function unrecorded(
    ref: Ref,
    home: MemoryScope,
    row: object,
    at?: Cut,
  ): Promise<Explanation> {
    const past = at && (await rowTurns(ref, home, at)).at(-1);
    if (ref.kind !== 'fact' || (at && !past)) throw notFound(ref);
    const evidence = await adapter.listKnowledgeEvidenceForKnowledge(ref.id);
    const places = evidence.flatMap((seen): Ref[] => {
      const { turn_id: turn, start_offset: start, end_offset: end } = seen;
      const id = turn ?? seen.working_memory_id;
      const stretch = start !== null && end !== null && { start, end };
      return id === null ? [] : [{ kind: turn === null ? 'summary' : 'turn', id, ...stretch }];
    });
    const noted = places.map(
      (from): Link => ({ from, to: ref, grade: 'attributed', step: 'noted' }),
    );
    const isShown = isBaseVisible('private', home, scope);
    return {
      ref,
      at: at ?? { time: nowSeconds() },
      standing: past?.standing ?? standingOf(row as KnowledgeMemory),
      sets: [],
      complete: false,
      voices: 0,
      echoes: [],
      against: [],
      rulings: [],
      path: isShown ? noted : [],
      unseen: isShown ? 0 : places.length,
    };
  }

  /** The words of the witnesses that were said in turns and documents. */
  async function quoted(witnesses: Witness[]): Promise<Map<Witness, Witness>> {
    async function textOf({ ref, text }: Witness): Promise<string> {
      const { kind, id, start, end } = ref;
      if (kind === 'turn') {
        const turn = await adapter.getTurnById(id);
        return turn?.content.slice(start, end) ?? '';
      }
      if (kind === 'document') {
        const document = await adapter.getSourceDocumentById(id);
        return document?.title ?? '';
      }
      return text;
    }
    const read = witnesses.map(async (it) => [it, { ...it, text: await textOf(it) }] as const);
    return new Map(await Promise.all(read));
  }

  /** Facts with the words that a correction takes out of the claim, or with those of the claim. */
  async function factsLike(claim: string, to = ''): Promise<number[]> {
    const kept = new Set(tokenizeSearch(to));
    const words = tokenizeSearch(claim);
    const gone = words.filter((word) => !kept.has(word));
    const query = (gone.length > 0 ? gone : words).join(' ');
    if (query === '') return [];
    const options = { limit: LOOKED_AT, includeProvisional: true, includeDisputed: true };
    const found = await adapter.searchKnowledgeCrossScope(scope, ceiling, query, options);
    return found
      .filter(({ item }) => scoreLexical(query, item.fact) >= ALIKE)
      .map(({ item }) => item.id);
  }

  /** Runs a ruling and lets the rest of memory know of it. */
  async function rule(
    action: string,
    program: () => Program<Corrected>,
    dryRun = false,
  ): Promise<CorrectionReport> {
    if (dryRun) {
      const tried = run(function* () {
        throw new DryRun((yield* program()).report);
      }, true);
      return tried.catch((error: unknown) => {
        if (error instanceof DryRun) return error.report;
        throw error;
      });
    }
    const { report, facts, made } = await run(program);
    const { replacement, restored } = report;
    const back = new Set(restored.map(({ id }) => id));
    const visible = facts.filter((fact) => isBaseVisible(fact.visibility_class, fact, scope));
    const news = new Set([replacement?.id, ...made.map(({ id }) => id)]);
    const learned = visible.filter(({ id }) => news.has(id));
    await maybeEmbedKnowledge(learned);
    for (const fact of visible) {
      if (news.has(fact.id)) emitKnowledgeChange('learned', fact);
      else if (fact.retired_at !== null) emitKnowledgeChange('retired', fact);
      else emitKnowledgeChange(back.has(fact.id) ? 'promoted' : 'demoted', fact);
    }
    const meta = {
      action,
      rulingId: report.rulingId,
      status: report.status,
      changedCount: report.changed.length,
    };
    emitMemoryEvent('manager', scope, { logger: config.logger, onEvent }, 0, meta);
    return report;
  }

  async function correctIt(action: string, ref: Ref, options: CorrectOptions) {
    cleanText(options?.reason, 'reason');
    const { kind, since, reason, reach = 'scope', dryRun } = options;
    assertEnum(kind, ['wrong', 'changed'], 'kind');
    assertEnum(reach, REACHES, 'reach');
    if (options.to !== undefined) cleanText(options.to, 'to');
    const isPast =
      since === undefined || (Number.isInteger(since) && since >= 0 && since <= nowSeconds());
    if (!isPast || (since !== undefined && (kind !== 'changed' || options.to === undefined))) {
      throw new ValidationError(
        "Belief: 'since' is a time in the past from which a changed claim holds",
      );
    }
    if (kind === 'changed' && (ref.kind === 'turn' || ref.kind === 'document')) {
      throw new ValidationError(
        'Belief: words that were said do not change. Correct the fact that was drawn from them',
      );
    }
    const to =
      options.to && config.redactText
        ? config.redactText({ kind: 'fact', text: options.to })
        : options.to;
    const { home, text } = await homeOf(ref);
    const alike = await factsLike(text, to);
    const input = { ref, home, kind, to, since, reason, reach, occasion: config.sessionId, alike };
    return rule(action, () => correct(caller, input), dryRun);
  }

  const branching: BranchContext = {
    ...ctx,
    principal,
    keyLevel,
    beliefsOn: (store) => createBeliefCapability({ ...ctx, ...store }, principal, ceiling, limits),
  };

  return {
    as: (other, reach = 'scope', held) => createBeliefCapability(ctx, other, reach, held),

    async why(ref, { at, maxSets = MAX_SETS } = {}) {
      const { home, row } = await homeOfMade(ref);
      const cut = at && checkCut(at);
      const most = Math.min(boundedLimit(maxSets, 'maxSets'), MAX_SETS);
      const found = await run(() => why(reader, ref, { at: cut, maxSets: most }));
      if (!found) return unrecorded(ref, home, row, cut);
      const { sets, against } = found;
      const words = await quoted([...new Set([...sets.flat(), ...against])]);
      const read = (witness: Witness): Witness => words.get(witness)!;
      return {
        ...found,
        sets: sets.map((set) => set.map(read)),
        against: against.map(read),
      };
    },

    async when(ref) {
      const { home } = await homeOfMade(ref);
      const recorded = await rowTurns(ref, home);
      const found = (await run(() => when(reader, ref, recorded))) ?? intervals(recorded);
      if (ref.kind !== 'fact' && found.length === 0) throw notFound(ref);
      return found;
    },

    async blame(ref, { at } = {}) {
      const { home, text } = await homeOfMade(ref);
      const cut = at && checkCut(at);
      const recorded = await rowTurns(ref, home, cut);
      const found = await run(() => blame(reader, ref, { at: cut, recorded }));
      if (!found) {
        if (ref.kind !== 'fact' || (at && recorded.length === 0)) throw notFound(ref);
        return {
          ref,
          cause: null,
          completedAt: null,
          grade: 'not_recorded',
          unseen: 0,
        };
      }
      const { cause, noted, ...blamed } = found;
      if (!cause) return { ...blamed, cause };
      // Of the places that were only noted, the first that has most of its words.
      const places = [...(await quoted(noted.length > 0 ? noted : [cause])).values()];
      const likeness = (witness: Witness): number => scoreLexical(text, witness.text);
      const nearest = places.reduce((best, it) => (likeness(it) > likeness(best) ? it : best));
      return { ...blamed, cause: nearest };
    },

    async dependents(target) {
      if ('kind' in target) await homeOf(target);
      return run(() => dependents(reader, target));
    },

    verify: () => run(() => verify(reader)),

    correct: (ref, options) => correctIt('correct', ref, options),

    forget: (ref, o) =>
      correctIt('forget', ref, { kind: 'wrong', reason: o?.reason, reach: o?.reach, dryRun: o?.dryRun }),

    async confirm(rulingId, options) {
      const reason = cleanText(options?.reason, 'reason');
      return rule('confirm', () => confirm(caller, rulingId, reason));
    },

    async restore(rulingId, options) {
      const reason = cleanText(options?.reason, 'reason');
      return rule('restore', () => restore(caller, rulingId, reason));
    },

    async proposals({ limit, cursor } = {}) {
      const most = boundedLimit(limit ?? DEFAULT_PAGINATION_LIMIT);
      const program = () => proposals(caller, most, cursor);
      const { runBeliefProgram, readBeliefs } = adapter;
      if (!runBeliefProgram || !readBeliefs) return run(program);
      // It asks for nothing but rows, so it needs neither a lock nor the nodes of new facts.
      const read = async (request: StoreRequest) =>
        adapter.readBeliefs!(request as BeliefRead, scope);
      return runAsync(program(), read as (request: StoreRequest) => Promise<StoreReply>);
    },

    branch: ({ at } = {}) => createBranch(branching, { at: at && checkCut(at) }),

    async bisect(input) {
      const missing = (['good', 'bad', 'test'] as const).filter((key) => !input?.[key]);
      if (missing.length) throw new ValidationError('Belief: bisect needs ' + missing.join(', '));
      const { good, bad, test } = input;
      if (typeof test !== 'function') throw new ValidationError('Belief: test must be a function');
      const quote = async (witness: Witness) => (await quoted([witness])).get(witness)!;
      const options = { good: checkCut(good), bad: checkCut(bad), test };
      return bisect({ ...branching, beliefs: branching.beliefsOn(ctx), quote }, options);
    },

    async smallestChange(target, limits) {
      if (!target || typeof target !== 'object' ||
        ('ref' in target ? !target.ref : !target.receipt || typeof target.decide !== 'function'))
        throw new ValidationError('Belief: smallestChange needs { ref } or { receipt, decide }');
      const change = {
        ...branching,
        beliefs: branching.beliefsOn(ctx),
        bearing: (ref: Ref) => run(() => bearing(reader, ref)),
        dependents: (things: Ref[]) => run(() => dependents(reader, things)),
      };
      return smallestChange(change, target, limits);
    },

    replay({ receipts, ...options } = {}) {
      const within = async (after: TemporalId, to: TemporalId) =>
        receipts?.filter(
          ({ cut }) => compareTemporalIds(cut, after) > 0 && compareTemporalIds(cut, to) <= 0,
        ) ?? receiptsBetween(adapter, scope, after, to);
      return replay({ ...branching, receipts: within }, options);
    },
  };
}
