/**
 * Runs one history on several storage adapters and fails at the first thing a
 * caller could tell them apart by.
 *
 * Two tables say what is not compared:
 *  - DOCUMENTED: what the storage contract itself leaves to the adapter.
 *  - BREAKS: differences the contract does not allow, all of them live today. Each
 *    is pinned as an expected failure with a shrunk counterexample. `hide` keeps
 *    it out of the other runs, so that they can look for the next one.
 */
import { difference, scopesOf, withClock, withSession } from './backends.js';
import type { Allowance, Backend, Plain, Row, Session } from './backends.js';
import { violated, WORDS } from './kit.js';
import type { History, MaybePromise, Op } from './kit.js';

export interface Documented {
  what: string;
  /** Where the contract says so. */
  reference: string;
  /** How the comparison allows for it. */
  allowance: string;
}

export const DOCUMENTED: readonly Documented[] = [
  {
    what: 'The size of a search rank, and the order of hits that match several terms. SQLite and Postgres agree on both; postgres-indexes.test.ts compares them.',
    reference: 'contracts/types.ts, SearchResult.rank; contracts/storage.ts, "Search rank (P2)"',
    allowance: 'Single-word queries only. Ranks are checked for lying in (0,1], best first. Hits are compared by text, and those of equal text, which rank equally, in the order given.',
  },
  {
    what: 'The numbers used as event ids.',
    reference: 'contracts/temporal.ts, "Ordering guarantee": AUTOINCREMENT, BIGSERIAL or a counter',
    allowance: 'Only the order of events is compared, whether source_event_id is set, and whether the watermark is at the newest event.',
  },
  {
    what: 'The token of a claim, and the id of the row that holds the monitor of a scope.',
    reference: 'contracts/coordination.ts, WorkClaim.claim_token, a random value; contracts/storage.ts, ContextMonitorStorage, which has no method that takes the id',
    allowance: 'Only whether a claim has a token is compared. The id of a monitor is not.',
  },
  {
    what: 'Whether an event has payload fields other than `after`.',
    reference: 'contracts/temporal.ts, "Replayable entity kinds": every mutation has a full `payload.after`',
    allowance: '`before` is compared where both adapters give it. `patch` and `refs` are not compared.',
  },
  {
    what: 'The wrapper of a synchronous adapter refuses an async transaction body.',
    reference: 'contracts/errors.ts, UnsupportedAsyncTransactionError',
    allowance: 'Histories compared with the wrapper have no transactions.',
  },
];

export interface Break {
  id: string;
  /** The adapters that do not do what the contract or the other two do. */
  on: readonly string[];
  /** One line: what goes wrong. */
  reason: string;
  source: string;
  /** The kind of violation the counterexample gives, and the counterexample, shrunk. */
  kind: string;
  history: History;
  hide: {
    /** Replaces an operation that would show the break, or drops it with null. */
    op?: (op: Op, earlier: readonly Op[]) => Op | null;
    /** Places in an observation not to compare, */
    path?: RegExp;
    /** but only where the first adapter's row and the other one's differ in this way. */
    when?: (first: Row, other: Row, field: string) => boolean;
  };
}

// These examples run as positive requirements. No corresponding exceptions
// apply to generated histories. The source identifies the original discrepancy.
export const FIXED: readonly Omit<Break, 'hide'>[] = [
  {
    id: 'sqlite-watermark-metadata',
    on: ['sqlite'],
    reason: 'The watermark of the event log carries metadata that no caller gave; it is null in the others.',
    source: 'adapters/sqlite/schema.ts writes a correlation_id into the row it creates',
    kind: 'memory/sqlite reads.watermark of events.metadata',
    history: [],
  },
  {
    id: 'touch-event-order',
    on: ['memory'],
    reason: 'touchKnowledgeMemories adds its events in the order asked for; SQLite adds them in id order and Postgres in the order it finds the rows.',
    source: 'adapters/memory/index.ts, touchKnowledgeMemories',
    kind: 'memory/sqlite touchAll.events (order)',
    history: [{ op: 'fact', as: 'f1', scope: 'A', text: 'a' }, { op: 'fact', as: 'f2', scope: 'A', text: 'b' }, { op: 'touchAll', facts: ['f2', 'f1'] }],
  },
  {
    id: 'memory-dangling-references',
    on: ['memory'],
    reason: 'A row may refer to something that does not exist; the SQL adapters refuse that.',
    source: 'adapters/memory/index.ts has no counterpart to the foreign keys of schema.ts and schema.sql',
    kind: 'memory/sqlite evidence.outcome.error',
    history: [{ op: 'evidence', as: 'e1', scope: 'A', text: 'a', fact: 'f0' }],
  },
  {
    id: 'archive-twice',
    on: ['postgres'],
    reason: 'Archiving an archived turn moves archived_at and adds another event; the others ignore it.',
    source: 'adapters/postgres/index.ts, archiveTurn; SQLite adds "AND archived_at IS NULL"',
    kind: 'memory/postgres archive.events',
    history: [
      { op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' },
      { op: 'summary', as: 'm1', scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' },
      { op: 'log', as: 'l1', scope: 'A', session: 's1', summary: 'm1', from: 't1', to: 't1' },
      { op: 'archive', turn: 't1', log: 'l1', at: 0 },
      { op: 'archive', turn: 't1', log: 'l1', at: 0 },
    ],
  },
  {
    id: 'active-facts-order',
    on: ['memory'],
    reason: 'getActiveKnowledgeMemory gives the oldest fact first, the SQL adapters the last one accessed. With maxKnowledgeItems 1, getContext then picks f1 in memory and f2 on SQLite.',
    source: 'adapters/memory/index.ts, getActiveKnowledgeMemory; the SQL adapters say ORDER BY last_accessed_at DESC, and Postgres gives the newest first of those used in the same second',
    kind: 'memory/sqlite fact.current.facts (order)',
    history: [{ op: 'fact', as: 'f1', scope: 'A', text: 'a' }, { op: 'fact', as: 'f2', scope: 'A', text: 'a', at: 1 }],
  },
  {
    id: 'active-summaries-order',
    on: ['memory'],
    reason: 'getActiveWorkingMemory gives the oldest summary first, the SQL adapters the newest, so a context with room for one can hold another one.',
    source: 'adapters/memory/index.ts, getActiveWorkingMemory; the SQL adapters say ORDER BY id DESC',
    kind: 'memory/sqlite summary.current.summaries (order)',
    history: [{ op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }, ...['m1', 'm2'].map((as): Op => ({ op: 'summary', as, scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' }))],
  },
  {
    id: 'candidates-order',
    on: ['memory'],
    reason: 'listKnowledgeCandidates gives candidates as they came, the SQL adapters the newest first.',
    source: 'adapters/memory/index.ts, listKnowledgeCandidates; the SQL adapters say ORDER BY created_at DESC, id DESC',
    kind: 'memory/sqlite reads.candidates (order)',
    history: [
      { op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }, { op: 'summary', as: 'm1', scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' },
      { op: 'candidate', as: 'n1', scope: 'A', summary: 'm1', text: 'a' }, { op: 'candidate', as: 'n2', scope: 'A', summary: 'm1', text: 'a' },
    ],
  },
  {
    id: 'evidence-order',
    on: ['memory'],
    reason: 'The evidence for a fact or candidate comes oldest first, from the SQL adapters newest first.',
    source: 'adapters/memory/index.ts, listKnowledgeEvidenceForKnowledge and ForCandidate; the SQL adapters say ORDER BY created_at DESC, id DESC',
    kind: 'memory/sqlite reads.evidence of f1 (order)',
    history: [{ op: 'fact', as: 'f1', scope: 'A', text: 'a' }, ...['e1', 'e2'].map((as): Op => ({ op: 'evidence', as, scope: 'A', text: 'a', fact: 'f1' }))],
  },
  {
    id: 'memory-search-ties',
    on: ['memory'],
    reason: 'Of two facts or turns with the same text a search gives the newer one first, the SQL adapters the older one, so a limit of one finds another one.',
    source: 'adapters/memory/index.ts, searchTurns and searchKnowledge; the SQL adapters give the lowest id first; contracts/storage.ts speaks of a "documented tie-break" that no method documents',
    kind: 'memory/sqlite reads.turns with alpha (order)',
    history: [{ op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'alpha' }, { op: 'turn', as: 't2', scope: 'A', session: 's1', role: 'user', text: 'alpha', at: 1 }],
  },
  {
    id: 'memory-playbook-substrings',
    on: ['memory'],
    reason: 'searchPlaybooks finds parts of words; the SQL adapters find whole words, as every other search does.',
    source: 'adapters/memory/index.ts, searchPlaybooks uses includes()',
    kind: 'memory/sqlite reads.playbooks with alpha',
    history: [{ op: 'playbook', as: 'p1', scope: 'A', title: 'a', text: 'alphas' }],
  },
  {
    id: 'postgres-audit-summary-id',
    on: ['postgres'],
    reason: 'An audit gives its working_memory_id back as text.',
    source: 'adapters/postgres/index.ts, mapKnowledgeMemoryAudit does not make a number of a BIGINT',
    kind: 'memory/postgres audit.outcome.value.working_memory_id',
    history: [
      { op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }, { op: 'summary', as: 'm1', scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' },
      { op: 'audit', as: 'a1', scope: 'A', text: 'a', summary: 'm1' },
    ],
  },
  {
    id: 'supersede-loop',
    on: ['memory'],
    reason: 'Two facts may supersede each other, or one itself, and then none of them is active; SQLite refuses that.',
    source: 'adapters/memory/index.ts and postgres/index.ts, supersedeKnowledgeMemory',
    kind: 'memory/sqlite supersede.outcome.error',
    history: [{ op: 'fact', as: 'f1', scope: 'A', text: 'a' }, { op: 'supersede', fact: 'f1', by: 'f1' }],
  },
];

export const BREAKS: readonly Break[] = [
  {
    id: 'postgres-server-time',
    on: ['postgres'],
    reason: 'DOCUMENTED: when an event was recorded is read from the clock of the database server, one for all processes, and no test sets that clock.',
    source: 'adapters/postgres/migrations.ts, the trigger of memory_event_log',
    kind: 'memory/postgres turn.events.recorded_at',
    history: [{ op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }],
    hide: { path: /\.recorded_at$|^reads\.(watermark of events|[A-H] head)\.updated_at$/, when: (_first, other, field) => other[field] === '(server time)' },
  },
  {
    id: 'postgres-empty-turn',
    on: ['postgres'],
    reason: 'A turn may have no text; the others refuse it. Kept from 5.1.0, where hosts store the empty answer of a model that only calls a tool.',
    source: 'adapters/postgres/index.ts, insertTurn',
    kind: 'memory/postgres turn.outcome.error',
    history: [{ op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'assistant', text: '' }],
    hide: { op: (op) => (op.op === 'turn' && op.text.trim() === '' ? null : op) },
  },
  {
    id: 'postgres-summary-stays',
    on: ['postgres'],
    reason: 'A summary stored without expires_at stays until it is expired; on the others it expires after a day. Kept from 5.1.0, so that an upgrade hides no summary.',
    source: 'adapters/postgres/index.ts, insertWorkingMemory',
    kind: 'memory/postgres summary.outcome.value.expires_at',
    history: [{ op: 'turn', as: 't1', scope: 'A', session: 's1', role: 'user', text: 'a' }, { op: 'summary', as: 'm1', scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' }],
    hide: {
      // No history may take a day, or the others stop listing the summary.
      op: (op) => (op.op === 'wait' ? { ...op, seconds: Math.min(op.seconds, 301) } : op),
      path: /\.expires_at$/,
      when: (first, other) => 'summary' in first && 'episode_recap' in first && other.expires_at === null && first.expires_at !== null,
    },
  },
];

/** The history without the operations that show a break, as far as that can be told without running it. */
export function avoiding(breaks: readonly Break[], history: History, before: readonly Op[] = []): History {
  const kept: Op[] = [];
  for (const original of history) {
    let op: Op | null = original;
    const earlier = [...before, ...kept];
    if (op.op === 'atomic' || op.op === 'caught') op = { ...op, ops: avoiding(breaks, op.ops, earlier) };
    if (op.op === 'batch') op = { ...op, items: avoiding(breaks, op.items as Op[], earlier) as never };
    for (const { hide } of breaks) if (op && hide.op) op = hide.op(op, earlier);
    if (op) kept.push(op);
  }
  return kept;
}

export function allowing(breaks: readonly Break[]): Allowance {
  const places = breaks.flatMap(({ hide: { path, when = () => true } }) => (path ? [{ path, when }] : []));
  return {
    skip: (path, field, first, other) =>
      (field === 'before' && !(Object.hasOwn(first, field) && Object.hasOwn(other, field))) || places.some(({ path: place, when }) => place.test(path) && when(first, other, field)),
  };
}

export interface Watching {
  /** Without this it only reads at each `look` and at the end. */
  steps?: boolean;
  before?(sessions: readonly Session[], op: Op, allow: Allowance): MaybePromise<void>;
  /** Gets what each session showed. */
  atLook?(sessions: readonly Session[], seen: readonly Row[], words: readonly string[], allow: Allowance): MaybePromise<void>;
}

/** Throws a Violation whose kind names the operation, the part of the observation and the field. */
export async function compare(backends: readonly Backend[], original: History, known: readonly Break[] = [], { steps = true, before, atLook }: Watching = {}): Promise<void> {
  // A break can only show between an adapter that has it and one that does not.
  const breaks = known.filter(({ on }) => backends.some(({ name }) => on.includes(name)) && backends.some(({ name }) => !on.includes(name)));
  const refuses = backends.some(({ name }) => name === 'wrapped');
  const history = avoiding(breaks, refuses ? original.filter(({ op }) => op !== 'atomic' && op !== 'caught') : original);
  const scopes = scopesOf(history);
  const allow = allowing(breaks);

  const demand = (where: string, sessions: Session[], seen: Plain[]): void => {
    for (let i = 1; i < sessions.length; i += 1) {
      const found = difference(seen[0], seen[i], allow, where);
      if (!found) continue;
      const names = `${sessions[0].backend.name}/${sessions[i].backend.name}`;
      // Which scope it was seen from says nothing about the fault.
      violated(`${names} ${found.path.replace(/^reads\.[A-H] /, 'reads.').replace(/\.[A-H](?=\.|$| \()/g, '')}`, `${JSON.stringify(found.left)} and ${JSON.stringify(found.right)}`);
    }
  };

  await withClock(async (clock) => {
    const sessions: Session[] = [];
    const text = JSON.stringify(history);
    const words = WORDS.filter((word) => text.includes(word));
    const readAll = async (): Promise<void> => {
      const dumps: Row[] = [];
      for (const session of sessions) dumps.push(await session.dump(words));
      demand('reads', sessions, dumps);
      await atLook?.(sessions, dumps, words, allow);
    };
    const run = async (): Promise<void> => {
      for (const op of history) {
        if (op.op === 'look') await readAll();
        if (op.op === 'wait') clock.set(clock.now + op.seconds);
        await before?.(sessions, op, allow);
        const seen = [];
        for (const session of sessions) seen.push(steps ? await session.step(op) : { outcome: await session.apply(op) });
        demand(op.op, sessions, seen as unknown as Plain[]);
      }
      await readAll();
    };
    const open = (rest: readonly Backend[]): Promise<void> =>
      rest.length === 0
        ? run()
        : withSession(rest[0], scopes, (session) => {
            sessions.push(session);
            return open(rest.slice(1));
          });
    await open(backends);
  });
}
