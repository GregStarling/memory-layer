import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { boundedLimit, cleanText, limitFor, storable, storableText } from '../adapters/shared/input.js';
import type { AsyncStorageAdapter } from '../contracts/async-storage.js';
import type {
  BeliefCapability,
  BeliefInterval,
  BeliefProgram,
  BisectResult,
  Blame,
  ContextReceipt,
  CorrectionReport,
  CorrectOptions,
  Cut,
  Decide,
  Dependents,
  Explanation,
  Grade,
  Link,
  MemoryBranch,
  MemoryView,
  Principal,
  Reach,
  Rederive,
  Ref,
  ReplayReport,
  RuleOptions,
  Ruling,
  SmallestChange,
  SourceInput,
  Standing,
  StoreReplies,
  Witness,
} from '../contracts/belief.js';
import { UNLABELLED_HTTP, UNLABELLED_MCP } from '../contracts/belief.js';
import type { Callback, Callbacks } from '../contracts/callbacks.js';
import {
  AdoptionInProgressError,
  HistoryUnavailableError,
  MemoryDomainError,
  ProposalOnlyError,
  SchemaUpgradeRequiredError,
  UnsupportedAsyncTransactionError,
  ValidationError,
} from '../contracts/errors.js';
import { normalizeScope } from '../contracts/identity.js';
import type { MemoryScope, ScopeLevel } from '../contracts/identity.js';
import type { Statement } from '../contracts/statement.js';
import { VOICES } from '../contracts/statement.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { MemoryEventEntityKind, MemoryEventRecord, TemporalProjectionWatermark } from '../contracts/temporal.js';
import type { KnowledgeMemory, NewCompactionLog, NewKnowledgeMemory, NewTurn, NewWorkItem, NewWorkingMemory, Turn, WorkingMemory } from '../contracts/types.js';
import type { MemoryContext } from '../core/context.js';
import type * as root from '../index.js';
import { NEIGHBOURS, NEW_MEMBERS } from './contract-new-members.js';
import type { StoreWithNewMembers } from './contract-new-members.js';

describe('input helpers', () => {
  it('Q-C27 boundedLimit takes positive whole numbers and refuses the rest', () => {
    for (const limit of [1, 20, Number.MAX_SAFE_INTEGER]) expect(boundedLimit(limit)).toBe(limit);
    for (const limit of [0, -1, 2.5, NaN, Infinity, -Infinity, 1e300, '5', null, undefined]) {
      expect(() => boundedLimit(limit as number), String(limit)).toThrow(ValidationError);
    }
  });

  it('Q-C28 cleanText returns the same text and refuses what a backend would change or refuse', () => {
    for (const text of ['a', ' a ', 'line\nline\t', '\u{1F600}', 'e\u0301', '\uFFFD', '\u6771\u4EAC']) {
      expect(cleanText(text)).toBe(text);
    }
    const emoji = '\u{1F600}';
    for (const text of ['', ' \n', 'a\0b', emoji.slice(0, 1), `a${emoji.slice(1)}`, `${emoji.slice(1)}${emoji.slice(0, 1)}`, null, undefined]) {
      expect(() => cleanText(text as string), JSON.stringify(text)).toThrow(ValidationError);
    }
    expect(() => cleanText('', 'content')).toThrow("'content'");
  });

  it('storable cleans every text and key of a value, and leaves alone what only looks like an escape', () => {
    expect(storable({ 'a\0': ['b\ud83d', '\ud83d\ude00', 'c:\\u0000\\ud83d', '\\\0'], n: undefined })).toEqual({ a: ['b\ufffd', '\ud83d\ude00', 'c:\\u0000\\ud83d', '\\'] });
  });

  it('storableText makes any text one that cleanText takes, and limitFor any limit one that boundedLimit takes', () => {
    expect(storableText('a\0b \ud83d\ude00 \ud83d')).toBe('ab \ud83d\ude00 \ufffd');
    expect(cleanText(storableText('a\0\udc00'))).toBe('a\ufffd');
    const wide = [0.3, 10, Number.MAX_SAFE_INTEGER, Infinity].map((limit) => boundedLimit(limitFor(limit * 2)));
    expect(wide).toEqual([1, 20, 2 ** 31 - 1, 2 ** 31 - 1]);
  });
});

describe('contracts', () => {
  it('errors carry their code and status', () => {
    const errors = [SchemaUpgradeRequiredError, AdoptionInProgressError, ProposalOnlyError, HistoryUnavailableError, UnsupportedAsyncTransactionError].map(
      (Type) => new Type('why'),
    );
    expect(errors.every((error) => error instanceof MemoryDomainError)).toBe(true);
    expect(errors.map((error) => [error.name, error.code, error.status])).toEqual([
      ['SchemaUpgradeRequiredError', 'schema_upgrade_required', 503],
      ['AdoptionInProgressError', 'adoption_in_progress', 503],
      ['ProposalOnlyError', 'proposal_only', 403],
      ['HistoryUnavailableError', 'history_unavailable', 409],
      ['UnsupportedAsyncTransactionError', 'unsupported_async_transaction', 500],
    ]);
  });

  it('a caller without a configured voice speaks as a person, under a name that says so', () => {
    expect(VOICES).toEqual(['operator', 'person', 'tool', 'document', 'model']);
    expect([UNLABELLED_HTTP, UNLABELLED_MCP]).toEqual([
      { id: 'unlabelled:http', voice: 'person' },
      { id: 'unlabelled:mcp', voice: 'person' },
    ]);
  });
});

// ── Types: this file is compiled by a test below ────────────────────────────

/** Every member an adapter had to have in 5.1.0. */
type RequiredIn510 =
  | 'insertTurn' | 'insertTurns' | 'getTurnById' | 'getActiveTurns' | 'getActiveTurnsPaginated' | 'getTurnsByTimeRange'
  | 'searchTurns' | 'archiveTurn' | 'getArchivedTurnRange' | 'insertWorkingMemory' | 'getWorkingMemoryById'
  | 'getWorkingMemoryBySession' | 'getActiveWorkingMemory' | 'getLatestWorkingMemory' | 'getWorkingMemoryByTimeRange'
  | 'expireWorkingMemory' | 'markWorkingMemoryPromoted' | 'insertKnowledgeMemory' | 'insertKnowledgeMemories'
  | 'insertKnowledgeCandidate' | 'insertKnowledgeCandidates' | 'getKnowledgeCandidateById' | 'listKnowledgeCandidates'
  | 'insertKnowledgeEvidence' | 'insertKnowledgeEvidenceBatch' | 'listKnowledgeEvidenceForKnowledge'
  | 'listKnowledgeEvidenceForCandidate' | 'promoteKnowledgeCandidate' | 'deleteExpiredKnowledgeCandidates'
  | 'getKnowledgeMemoryById' | 'getActiveKnowledgeMemory' | 'getActiveKnowledgeMemoryPaginated'
  | 'getActiveKnowledgeCrossScope' | 'getKnowledgeSince' | 'getKnowledgeByTimeRange' | 'searchKnowledge'
  | 'searchKnowledgeCrossScope' | 'insertKnowledgeMemoryAudit' | 'getRecentKnowledgeMemoryAudits'
  | 'getKnowledgeMemoryAuditsForKnowledge' | 'updateKnowledgeMemory' | 'touchKnowledgeMemory' | 'touchKnowledgeMemories'
  | 'retireKnowledgeMemory' | 'supersedeKnowledgeMemory' | 'insertWorkItem' | 'getWorkItemById' | 'getActiveWorkItems'
  | 'getActiveWorkItemsCrossScope' | 'getWorkItemsByTimeRange' | 'getWorkItemsByTimeRangeCrossScope' | 'updateWorkItemStatus'
  | 'updateWorkItem' | 'deleteWorkItem' | 'claimWorkItem' | 'renewWorkClaim' | 'releaseWorkClaim' | 'getWorkClaimById'
  | 'getActiveWorkClaim' | 'listWorkClaims' | 'listWorkClaimsCrossScope' | 'expireStaleClaims' | 'createHandoff'
  | 'getHandoffById' | 'acceptHandoff' | 'rejectHandoff' | 'cancelHandoff' | 'listHandoffs' | 'listHandoffsCrossScope'
  | 'expireStaleHandoffs' | 'upsertContextMonitor' | 'getContextMonitor' | 'insertCompactionLog' | 'getCompactionLogById'
  | 'getRecentCompactionLogs' | 'insertPlaybook' | 'getPlaybookById' | 'getActivePlaybooks' | 'getActivePlaybooksCrossScope'
  | 'searchPlaybooks' | 'searchPlaybooksCrossScope' | 'updatePlaybook' | 'recordPlaybookUse' | 'insertPlaybookRevision'
  | 'getPlaybookRevisions' | 'insertAssociation' | 'getAssociationById' | 'getAssociationsFrom' | 'getAssociationsTo'
  | 'listAssociations' | 'deleteAssociation' | 'insertMemoryEvent' | 'listMemoryEvents' | 'listMemoryEventsCrossScope'
  | 'getMemoryEventsByEntity' | 'getMemoryEventsBySession' | 'getSessionState' | 'upsertSessionState' | 'getTemporalWatermark'
  | 'upsertTemporalWatermark' | 'insertSourceDocument' | 'getSourceDocumentById' | 'getSourceDocumentByHash'
  | 'listSourceDocuments' | 'updateSourceDocument' | 'getScopeConfig' | 'setScopeConfig' | 'transaction' | 'close';

/** An adapter and rows as somebody wrote them against 5.1.0. */
type Adapter510 = Omit<Pick<StorageAdapter, RequiredIn510>, 'retireKnowledgeMemory' | 'getTemporalWatermark'> & {
  retireKnowledgeMemory(id: number, retiredAt?: number): void;
  getTemporalWatermark(projectionName?: string): TemporalProjectionWatermark | null;
};

const at: Cut = { time: 1_700_000_000 };
const fact: Ref = { kind: 'fact', id: 1 };
const ann: Principal = { id: 'ann', voice: 'person' };

/** A debugging session that uses every public operation and type. Compiled, never run. */
export async function session(belief: BeliefCapability<MemoryContext>, callbacks: Callbacks) {
  const asAnn = belief.as(ann);
  const explanation: Explanation = await asAnn.why(fact, { at, maxSets: 3 });
  const [witness]: Witness[] = explanation.sets[0];
  const link: Link = explanation.path[0];
  const intervals: BeliefInterval[] = await asAnn.when({ kind: 'turn', id: 2, start: 0, end: 9 });
  const blame: Blame = await asAnn.blame(fact, { at: { event: '12' } });
  const dependents: Dependents = await asAnn.dependents({ origin: witness.origin });

  const reach: Reach = 'workspace';
  const rule: RuleOptions = { reason: 'a test', reach, dryRun: true };
  const correction: CorrectOptions = { ...rule, kind: 'changed', to: 'PostgreSQL', since: 1_700_000_000 };
  const report: CorrectionReport = await asAnn.correct(fact, correction);
  await asAnn.forget(fact, rule);
  const proposals: Ruling[] = (await belief.proposals({ limit: 10 })).items;
  await belief.confirm(proposals[0].id, { reason: 'right' });
  await belief.restore(report.rulingId, { reason: 'wrong after all' });

  const branch: MemoryBranch<MemoryContext> = await belief.branch({ at });
  const assumed: Ref = await branch.assert('The database is PostgreSQL.', ann);
  const standing: Standing | null = await branch.standing(assumed);
  const holds = async (view: MemoryView<MemoryContext>) => (await view.search('database')).some(({ item }) => item.id === fact.id);
  const bisected: BisectResult = await belief.bisect({ good: at, bad: { event: '99' }, test: holds });

  const decide: Decide<MemoryContext> = (context, view) => [context.trustedCoreMemory.length, view.cut];
  const rederive: Rederive = async ({ inputs }) => inputs.map((statement: Statement) => statement.text).join(' ');
  const replay: ReplayReport = await belief.replay({ from: at, without: [fact], decide, rederive, samples: 5 });
  const receipt: ContextReceipt = replay.decisions[0].receipt;
  const change: SmallestChange = await belief.smallestChange({ receipt, decide }, { maxTests: 50 });
  const grades: Grade[] = [link.grade, blame.grade, change.grade, replay.grade];

  const due: Callback[] = await callbacks.pending();
  const again: Callback | null = await callbacks.recheck(due[0].label);
  await callbacks.close(due[0].label);
  return { intervals, dependents, standing, bisected, grades, again, verified: await belief.verify() };
}

describe('types', () => {
  it('an adapter and rows written against 5.1.0 still fit', () => {
    expectTypeOf<Adapter510>().toExtend<StorageAdapter>();
    expectTypeOf<Omit<WorkingMemory, 'extracted_at'>>().toExtend<WorkingMemory>();
    expectTypeOf<Omit<KnowledgeMemory, 'retired_reason'>>().toExtend<KnowledgeMemory>();
    expectTypeOf<Omit<MemoryEventRecord, 'recorded_at'>>().toExtend<MemoryEventRecord>();
  });

  it('a belief program keeps its result type on both kinds of adapter', () => {
    function* lastRuling(): ReturnType<BeliefProgram<number>> {
      return ((yield { op: 'head' }) as StoreReplies['head']).last_ruling_id;
    }
    const run = (sync: StorageAdapter, async: AsyncStorageAdapter, scope: MemoryScope) =>
      [sync.runBeliefProgram!(lastRuling, scope), async.runBeliefProgram!(lastRuling, scope)] as const;
    expectTypeOf(run).returns.toEqualTypeOf<readonly [number, Promise<number>]>();
  });

  it('the root entry exports the types an adapter author needs for the new members', () => {
    expectTypeOf<{
      runBeliefProgram?<T>(program: root.BeliefProgram<T>, scope: MemoryScope): T;
      runRankProgram?<T>(scope: MemoryScope, level: ScopeLevel, program: root.RankProgram<T>): T;
    }>().toEqualTypeOf<Pick<StorageAdapter, 'runBeliefProgram' | 'runRankProgram'>>();
    expectTypeOf<root.StoreReplies[root.StoreRequest['op']]>().toEqualTypeOf<root.StoreReply>();
    expectTypeOf<root.RankReplies[root.RankRequest['op']]>().toEqualTypeOf<root.RankReply>();
  });

  it('a source can be a document as well as a sentence', () => {
    expectTypeOf<{ ref: { kind: 'document'; id: number }; origin: string; voice: 'document'; occasion: null; stance: 'asserted'; saidAt: number }>()
      .toExtend<SourceInput>();
  });

  it('this file and the shared checks compile', { timeout: 60_000 }, () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const { config } = ts.readConfigFile(`${root}tsconfig.json`, ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
    const program = ts.createProgram([fileURLToPath(import.meta.url)], { ...options, noEmit: true });
    const problems = ts.getPreEmitDiagnostics(program);
    expect(ts.formatDiagnostics(problems, { getCanonicalFileName: (name) => name, getCurrentDirectory: () => root, getNewLine: () => '\n' })).toBe('');
  });
});

// ── The shared checks of the new storage members, checked themselves ────────

type Row = Record<string, unknown> & { id: number; created_at: number };

/** The simplest store that keeps the promises. */
function referenceStore() {
  const events: MemoryEventRecord[] = [];
  const rows = new Map<number, { kind: MemoryEventEntityKind; row: Row }>();
  const now = () => Math.floor(Date.now() / 1000);
  let ids = 0;

  function record(kind: MemoryEventEntityKind, id: number, after: Row | null) {
    const scope = normalizeScope((after ?? rows.get(id)!.row) as unknown as MemoryScope);
    if (after) rows.set(id, { kind, row: after });
    else rows.delete(id);
    events.push({
      ...scope, event_id: String(events.length + 1), entity_kind: kind, entity_id: String(id), event_type: `${kind}.changed`,
      payload: { after }, created_at: after?.created_at ?? now(), recorded_at: now(),
    } as unknown as MemoryEventRecord);
  }
  const insert = (kind: MemoryEventEntityKind, input: MemoryScope, more: object = {}) => {
    const row = { created_at: now(), ...more, ...input, ...normalizeScope(input), id: (ids += 1) };
    record(kind, row.id, row);
    return row as never;
  };
  const patch = (id: number, change: object) => {
    const { kind, row } = rows.get(id)!;
    record(kind, id, { ...row, ...change });
  };
  const get = (id: number) => (rows.get(id)?.row ?? null) as never;
  const inScope = <T>(kind: MemoryEventEntityKind, scope: MemoryScope) =>
    [...rows.values()].filter((entry) => entry.kind === kind && sameScope(entry.row, scope)).map((entry) => entry.row as T);
  const sameScope = (row: object, scope: MemoryScope) =>
    Object.entries(normalizeScope(scope)).every(([key, value]) => (row as Record<string, unknown>)[key] === value);
  const wordsOf = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/);

  return {
    insertTurn: (input: NewTurn): Turn => insert('turn', input, { archived_at: null }),
    archiveTurn: (id: number, archivedAt: number) => patch(id, { archived_at: archivedAt }),
    insertCompactionLog: (input: NewCompactionLog) => ({ ...input, id: (ids += 1) }) as never,
    insertWorkingMemory: (input: NewWorkingMemory): WorkingMemory => insert('working_memory', input, { extracted_at: null }),
    getWorkingMemoryById: get,
    expireWorkingMemory: (id: number) => patch(id, { expires_at: now() }),
    insertKnowledgeMemory: (input: NewKnowledgeMemory): KnowledgeMemory => insert('knowledge_memory', input, { retired_reason: null }),
    getKnowledgeMemoryById: get,
    insertWorkItem: (input: NewWorkItem) => insert('work_item', input, { status: 'open' }),
    updateWorkItemStatus: (id: number, status: string) => patch(id, { status }),
    deleteWorkItem: (id: number) => record('work_item', id, null),
    listMemoryEvents: (scope: MemoryScope) => ({ events: events.filter((event) => sameScope(event, scope)), nextCursor: null }),

    findTurnsByWords: (scope, { groups, limit, endAt = Infinity, role }) =>
      inScope<Turn>('turn', scope)
        .filter((turn) => turn.created_at <= endAt && (!role || turn.role === role))
        .filter((turn) => groups.every((group) => group.some((word) => wordsOf(turn.content).includes(word))))
        .reverse()
        .slice(0, limit),
    listUnextractedWorkingMemory: (scope, limit) =>
      inScope<WorkingMemory>('working_memory', scope).filter((row) => row.extracted_at === null).slice(0, limit),
    markWorkingMemoryExtracted: (id, time) => {
      if (rows.get(id)!.row.extracted_at === null) patch(id, { extracted_at: time });
    },
    retireKnowledgeMemory: (id, retiredAt = now(), { reason = 'caller' } = {}) => patch(id, { retired_at: retiredAt, retired_reason: reason }),
    getTemporalWatermark: (name = 'temporal', scope) => {
      const last = events.filter((event) => !scope || event.tenant_id === scope.tenant_id).at(-1);
      return last ? { projection_name: name, last_event_id: last.event_id, updated_at: last.recorded_at!, cutover_at: null, metadata: null } : null;
    },
    // Each call of this store writes one event, so each event is a change.
    resolveCut: (scope, at) => {
      const isBy = (event: MemoryEventRecord) => (typeof at === 'number' ? event.recorded_at! <= at : Number(event.event_id) <= Number(at.event));
      const last = events.filter((event) => event.tenant_id === scope.tenant_id && isBy(event)).at(-1);
      const closed = typeof at !== 'number' || at < now();
      return { eventId: last?.event_id ?? null, closed, exact: closed, ...(closed ? {} : { reason: 'the second is not over' }) };
    },
    listEntitiesAt: (scope, kind, cut, { limit = 100, cursor = 0 } = {}) => {
      const images = new Map<string, Record<string, unknown> | null>();
      for (const event of events) {
        if (event.entity_kind === kind && Number(event.event_id) <= Number(cut) && sameScope(event, scope)) {
          images.set(event.entity_id, event.payload.after as Row | null);
        }
      }
      const alive = [...images].filter(([, image]) => image).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, image]) => image!);
      const end = cursor + limit;
      return { items: alive.slice(cursor, end), hasMore: end < alive.length, nextCursor: end < alive.length ? end : null };
    },
  } satisfies StoreWithNewMembers;
}

type Reference = ReturnType<typeof referenceStore>;

/** One wrong thing per entry, each in one member. */
const FAULTS: Record<string, (store: Reference) => Partial<Reference>> = {
  'findTurnsByWords gives the oldest first': (store) => ({ findTurnsByWords: (scope, query) => store.findTurnsByWords(scope, query).reverse() }),
  'findTurnsByWords leaves out archived turns': (store) => ({
    findTurnsByWords: (scope, query) => store.findTurnsByWords(scope, query).filter((turn) => turn.archived_at === null),
  }),
  'findTurnsByWords takes any group for all': (store) => ({
    findTurnsByWords: (scope, query) => store.findTurnsByWords(scope, { ...query, groups: [query.groups.flat()] }),
  }),
  'findTurnsByWords ignores endAt': (store) => ({ findTurnsByWords: (scope, query) => store.findTurnsByWords(scope, { ...query, endAt: undefined }) }),
  'findTurnsByWords ignores the role': (store) => ({ findTurnsByWords: (scope, query) => store.findTurnsByWords(scope, { ...query, role: undefined }) }),
  'findTurnsByWords ignores the limit': (store) => ({ findTurnsByWords: (scope, query) => store.findTurnsByWords(scope, { ...query, limit: 99 }) }),
  'listUnextractedWorkingMemory ignores the limit': (store) => ({ listUnextractedWorkingMemory: (scope) => store.listUnextractedWorkingMemory(scope, 99) }),
  'listUnextractedWorkingMemory gives the newest first': (store) => ({
    listUnextractedWorkingMemory: (scope, limit) => store.listUnextractedWorkingMemory(scope, 99).reverse().slice(0, limit),
  }),
  'listUnextractedWorkingMemory leaves out expired summaries': (store) => ({
    listUnextractedWorkingMemory: (scope, limit) => store.listUnextractedWorkingMemory(scope, limit).filter((row) => !row.expires_at),
  }),
  'markWorkingMemoryExtracted does nothing': () => ({ markWorkingMemoryExtracted: () => undefined }),
  'markWorkingMemoryExtracted stamps its own time': (store) => ({ markWorkingMemoryExtracted: (id) => store.markWorkingMemoryExtracted(id, 1) }),
  'retireKnowledgeMemory drops the reason': (store) => ({ retireKnowledgeMemory: (id, time) => store.retireKnowledgeMemory(id, time) }),
  'retireKnowledgeMemory calls everything maintenance': (store) => ({
    retireKnowledgeMemory: (id, time) => store.retireKnowledgeMemory(id, time, { reason: 'maintenance' }),
  }),
  'retireKnowledgeMemory writes the reason only': (store) => ({
    retireKnowledgeMemory: (id, _time, options) => store.retireKnowledgeMemory(id, null as never, options),
  }),
  'retireKnowledgeMemory stamps its own time': (store) => ({
    retireKnowledgeMemory: (id, _time, options) => store.retireKnowledgeMemory(id, undefined, options),
  }),
  'getTemporalWatermark needs a scope': (store) => ({ getTemporalWatermark: (name, scope) => (scope ? store.getTemporalWatermark(name, scope) : null) }),
  'getTemporalWatermark ignores the scope': (store) => ({ getTemporalWatermark: (name) => store.getTemporalWatermark(name, undefined) }),
  'recorded_at is the date the caller gave': (store) => ({
    listMemoryEvents: (scope) => ({ events: store.listMemoryEvents(scope).events.map((event) => ({ ...event, recorded_at: event.created_at })), nextCursor: null }),
  }),
  'resolveCut always says exact': (store) => ({ resolveCut: (scope, time) => ({ ...store.resolveCut(scope, time), closed: true, exact: true }) }),
  'resolveCut never says exact': (store) => ({ resolveCut: (scope, time) => ({ ...store.resolveCut(scope, time), exact: false }) }),
  'resolveCut gives no reason': (store) => ({ resolveCut: (scope, time) => ({ ...store.resolveCut(scope, time), reason: undefined }) }),
  'resolveCut sees one scope only': (store) => ({
    resolveCut: (scope, time) => ({ ...store.resolveCut(scope, time), eventId: store.listMemoryEvents(scope).events.at(-1)?.event_id ?? null }),
  }),
  'resolveCut leaves out the second itself': (store) => ({
    resolveCut: (scope, at) => store.resolveCut(scope, typeof at === 'number' ? at - 1 : at),
  }),
  'resolveCut gives back the event that it is asked for': (store) => ({
    resolveCut: (scope, at) => ({ ...store.resolveCut(scope, at), ...(typeof at !== 'number' && { eventId: at.event }) }),
  }),
  'listEntitiesAt ignores the cut': (store) => ({ listEntitiesAt: (scope, kind, _cut, page) => store.listEntitiesAt(scope, kind, '999', page) }),
  'listEntitiesAt stops one event early': (store) => ({
    listEntitiesAt: (scope, kind, cut, page) => store.listEntitiesAt(scope, kind, String(Number(cut) - 1), page),
  }),
  'listEntitiesAt ignores the kind': (store) => ({
    listEntitiesAt: (scope, kind, cut, page) => {
      const found = store.listEntitiesAt(scope, kind, cut, page);
      return { ...found, items: found.items.concat(store.listEntitiesAt(scope, 'turn', cut, page).items) };
    },
  }),
  'listEntitiesAt ignores the page size': (store) => ({ listEntitiesAt: (scope, kind, cut) => store.listEntitiesAt(scope, kind, cut) }),
  'listEntitiesAt starts every page again': (store) => ({
    listEntitiesAt: (scope, kind, cut, page) => store.listEntitiesAt(scope, kind, cut, { ...page, cursor: 0 }),
  }),
  'listEntitiesAt never stops giving pages': (store) => ({
    listEntitiesAt: (scope, kind, cut, page) =>
      page?.cursor ? { items: [], hasMore: true, nextCursor: page.cursor + 1 } : store.listEntitiesAt(scope, kind, cut, page),
  }),
};
for (const [part, neighbour] of Object.entries(NEIGHBOURS)) {
  FAULTS[`findTurnsByWords ignores ${part}`] = (store) => ({
    findTurnsByWords: (scope, query) => store.findTurnsByWords(neighbour, query).concat(store.findTurnsByWords(scope, query)),
  });
  FAULTS[`listUnextractedWorkingMemory ignores ${part}`] = (store) => ({
    listUnextractedWorkingMemory: (scope, limit) =>
      store.listUnextractedWorkingMemory(neighbour, limit).concat(store.listUnextractedWorkingMemory(scope, limit)),
  });
  FAULTS[`listEntitiesAt ignores ${part}`] = (store) => ({
    listEntitiesAt: (scope, kind, cut, page) => {
      const found = store.listEntitiesAt(scope, kind, cut, page);
      return { ...found, items: found.items.concat(store.listEntitiesAt(neighbour, kind, cut, page).items) };
    },
  });
}

describe('the checks of the new storage members', () => {
  it.each(Object.entries(NEW_MEMBERS))('%s', async (_promise, check) => {
    await check(referenceStore());
  });

  it.each(['findTurnsByWords', 'listUnextractedWorkingMemory', 'markWorkingMemoryExtracted', 'retireKnowledgeMemory', 'getTemporalWatermark', 'resolveCut', 'listEntitiesAt'])(
    'notice when %s is missing',
    async (member) => {
      const checks = Object.values(NEW_MEMBERS).map((check) => check({ ...referenceStore(), [member]: undefined }));
      expect((await Promise.allSettled(checks)).some(({ status }) => status === 'rejected')).toBe(true);
    },
  );

  it.concurrent.each(Object.entries(FAULTS))('notice when %s', async (_fault, broken) => {
    const checks = Object.values(NEW_MEMBERS).map((check) => {
      const store = referenceStore();
      return check({ ...store, ...broken(store) });
    });
    expect((await Promise.allSettled(checks)).some(({ status }) => status === 'rejected')).toBe(true);
  });
});
