/**
 * Three fixed histories. EVERYTHING uses every operation and gives every field, so what it
 * does not notice is not compared at all. MANY makes more of everything than a list gives
 * when nobody says how many. NEIGHBOURS has one of everything in each scope that differs from
 * A in one field, and nothing in A.
 */
import * as fields from './fields.js';
import { some } from './fields.js';
import type { Makers } from './fields.js';
import { createRng, WORDS } from './kit.js';
import type { History, Op, ScopeName } from './kit.js';

/** All the fields, none of them null. */
const all = <T>(seed: number, makers: Makers<T>): Partial<T> => some({ ...createRng(seed * 7919), chance: (probability) => probability > 0.5 }, makers, 1);

/**
 * The things of one scope: `n` keeps the labels of two scopes apart. Of three things two
 * have the same time and the last one an earlier time, so every wrong order shows.
 */
function make(scope: ScopeName, n: number): Op[] {
  const [t1, t2, t3, m1, m2, l1, l2] = ['t', 't', 't', 'm', 'm', 'l', 'l'].map((kind, i) => `${kind}${n + [1, 2, 3, 1, 2, 1, 2][i]}`);
  const label = (kind: string, i: number): string => `${kind}${n + i}`;
  const times = [5, 5, 1];
  const three = (build: (i: number, at: number) => Op): Op[] => times.map((at, i) => build(i + 1, at));
  return [
    ...three((i, at) => ({ op: 'turn', as: label('t', i), scope, session: 's1', role: 'user', text: 'alpha', at, priority: 2, tokens: 7, with: all(i, fields.TURN) })),
    { op: 'summary', as: m1, scope, session: 's1', text: 'alpha', from: t1, to: t2, tags: ['red'], until: 60, with: all(1, fields.SUMMARY) },
    { op: 'summary', as: m2, scope, session: 's1', text: 'bravo', from: t3, to: t3, with: all(2, fields.SUMMARY) },
    { op: 'log', as: l1, scope, session: 's1', summary: m1, from: t1, to: t2, model: true, error: 'a', at: 5, with: all(1, fields.LOG) },
    { op: 'log', as: l2, scope, session: 's2', summary: m2, from: t3, to: t3, at: 1, with: all(2, fields.LOG) },
    ...three((i, at) => ({
      op: 'fact', as: label('f', i), scope, text: 'alpha', type: 'entity', state: 'trusted', class: 'identity', visibility: 'tenant', trust: 0.75, tags: ['red'], at, from: 0, until: 3600, slot: 'db', why: 'a', negated: true,
      turns: [t1], summary: m1, with: all(i, fields.FACT),
    })),
    // Born ended, so no other operation can have set the two times.
    { op: 'fact', as: label('f', 4), scope, text: 'alpha', retired: 3, superseded: 2, state: 'superseded' },
    { op: 'fact', as: label('f', 5), scope, text: 'alpha', state: 'disputed', trust: 0.5 },
    ...[21, 22, 23].map((i): Op => ({ op: 'fact', as: label('f', i), scope, text: 'kilo', turns: [t1] })),
    { op: 'retire', fact: label('f', 21), at: 9 },
    { op: 'retire', fact: label('f', 22), at: 9, maintenance: true },
    { op: 'retire', fact: label('f', 23), at: 9 },
    ...three((i, at) => ({ op: 'candidate', as: label('n', i), scope, summary: m1, text: 'alpha', trust: 0.5, at, fact: label('f', 2), with: all(i, fields.CANDIDATE) })),
    { op: 'candidate', as: label('n', 4), scope, summary: m1, text: 'alpha', at: -9 },
    ...three((i, at) => ({ op: 'evidence', as: label('e', i), scope, fact: label('f', 1), candidate: label('n', 1), turn: t1, summary: m1, text: 'a', at, with: all(i, fields.EVIDENCE) })),
    ...three((i, at) => ({ op: 'audit', as: label('a', i), scope, text: 'a', fact: label('f', 1), related: label('f', 2), summary: m1, at, with: all(i, fields.AUDIT) })),
    ...three((i, at) => ({ op: 'work', as: label('w', i), scope, title: 'a', status: 'in_progress', visibility: 'tenant', session: 's1', detail: 'a', summary: m1, at, with: all(i, fields.WORK) })),
    { op: 'work', as: label('w', 4), scope, title: 'a', visibility: 'tenant' },
    { op: 'work', as: label('w', 5), scope, title: 'a', visibility: 'tenant' },
    { op: 'claim', as: label('c', 1), scope, work: label('w', 1), by: 'ann', visibility: 'tenant', lease: 9, session: 's1', at: -1 },
    { op: 'claim', as: label('c', 2), scope, work: label('w', 2), by: 'bob', visibility: 'private', lease: 9 },
    { op: 'claim', as: label('c', 3), scope, work: label('w', 4), by: 'bob', visibility: 'tenant', lease: 1 },
    ...three((i, at) => ({ op: 'handoff', as: label('h', i), scope, work: label('w', 3), from: 'ann', to: 'bob', text: 'a', visibility: 'tenant', until: 60, at, session: 's1', bundle: 'a' })),
    { op: 'handoff', as: label('h', 4), scope, work: label('w', 3), from: 'bob', to: 'ann', text: 'b', visibility: 'tenant', until: 1 },
    ...three((i, at) => ({ op: 'playbook', as: label('p', i), scope, title: 'alpha', text: 'a', status: 'active', visibility: 'tenant', tags: ['red'], summary: m1, at, with: all(i, fields.PLAYBOOK) })),
    ...three((i, at) => ({ op: 'revise', as: label('r', i), playbook: label('p', 1), text: 'a', at, with: all(i, fields.REVISION) })),
    { op: 'link', as: label('k', 1), scope, from: ['knowledge', label('f', 1)], to: ['work_item', label('w', 1)], type: 'supports', visibility: 'tenant', confidence: 0.25, at: 5, with: all(1, fields.LINK) },
    { op: 'link', as: label('k', 2), scope, from: ['knowledge', label('f', 1)], to: ['work_item', label('w', 1)], type: 'derived_from', at: 1, with: all(2, fields.LINK) },
    { op: 'link', as: label('k', 3), scope, from: ['playbook', label('p', 1)], to: ['working_memory', m1], type: 'solves', with: all(3, fields.LINK) },
    { op: 'state', scope, session: 's1', objective: 'a', at: 5, with: all(1, fields.STATE) },
    { op: 'doc', as: label('d', 1), scope, title: 'a', hash: 'h1', with: all(1, fields.DOC) },
    { op: 'doc', as: label('d', 2), scope, title: 'b', hash: 'h1', with: all(2, fields.DOC) },
    { op: 'doc', as: label('d', 3), scope, title: 'c', hash: 'h1', with: all(3, fields.DOC) },
    { op: 'config', scope, key: 'aliases', value: `a${n}` },
    { op: 'contract', scope, name: null, budget: 100 + n, with: all(1, fields.CONTRACT) },
    { op: 'contract', scope, name: 'x', budget: 100 + n, with: all(2, fields.CONTRACT) },
    { op: 'invariant', scope, id: 'i1', text: 'a', with: all(1, fields.INVARIANT) },
    { op: 'policy', scope, with: all(1, fields.POLICY) },
    { op: 'monitor', scope, turns: 3, with: all(1, fields.MONITOR) },
    { op: 'event', scope, kind: 'source_document', about: 'x', type: 'source_document.created', session: 's1', at: 5, with: all(2, fields.EVENT) },
    { op: 'event', scope, kind: 'source_document', about: 'x', type: 'source_document.updated', session: 's1', at: 1, with: all(3, fields.EVENT) },
    { op: 'watermark', name: scope === 'A' ? 'x' : 'y', last: 1, with: all(1, fields.WATERMARK) },
  ];
}

/** Values that nothing had before, so that losing one shows. Changes, adds to and removes some of the things of one scope, so that every read has another answer. */
function change(scope: ScopeName, n: number): Op[] {
  const label = (kind: string, i: number): string => `${kind}${n + i}`;
  return [
    { op: 'archive', turn: label('t', 1), log: label('l', 1), at: 5 },
    { op: 'archive', turn: label('t', 2), log: label('l', 1), at: 6 },
    { op: 'turn', as: label('t', 6), scope, session: 's1', role: 'assistant', text: 'alpha' },
    { op: 'expireSummary', summary: label('m', 1) },
    { op: 'markPromoted', summary: label('m', 2), fact: label('f', 1) },
    { op: 'summary', as: label('m', 6), scope, session: 's1', text: 'alpha', from: label('t', 6), to: label('t', 6) },
    { op: 'log', as: label('l', 6), scope, session: 's1', summary: label('m', 6), from: label('t', 6), to: label('t', 6) },
    { op: 'updateFact', fact: label('f', 1), state: 'provisional', trust: 1, notes: 'a', confirmed: 31, disputed: 4, used: 32, with: all(4, fields.FACT_PATCH) },
    { op: 'updateFact', fact: label('f', 2), with: all(5, fields.FACT_PATCH) },
    { op: 'touch', fact: label('f', 2) },
    { op: 'touchAll', facts: [label('f', 1), label('f', 2)] },
    { op: 'retire', fact: label('f', 3), at: 8, maintenance: true },
    { op: 'retire', fact: label('f', 5) },
    { op: 'extract', summary: label('m', 2), at: 7 },
    { op: 'extract', summary: label('m', 2), at: 9 },
    { op: 'supersede', fact: label('f', 2), by: label('f', 1) },
    { op: 'fact', as: label('f', 6), scope, text: 'alpha', visibility: 'tenant' },
    { op: 'fact', as: label('f', 7), scope, text: 'alpha', state: 'disputed' },
    { op: 'promote', as: label('f', 8), candidate: label('n', 1), scope, text: 'alpha', visibility: 'tenant', with: all(6, fields.FACT) },
    // n1 already points to f2. Exercise a successful promotion as well as the rejected repeat.
    { op: 'candidate', as: label('n', 5), scope, summary: label('m', 1), text: 'alpha' },
    { op: 'promote', as: label('f', 10), candidate: label('n', 5), scope, text: 'alpha', visibility: 'tenant', with: all(6, fields.FACT) },
    { op: 'dropCandidates', scope, before: 0 },
    { op: 'candidate', as: label('n', 6), scope, summary: label('m', 2), text: 'alpha', with: { state: 'provisional' } },
    { op: 'evidence', as: label('e', 6), scope, fact: label('f', 1), candidate: label('n', 1), text: 'a' },
    { op: 'audit', as: label('a', 6), scope, text: 'a', fact: label('f', 1) },
    { op: 'setStatus', work: label('w', 1), status: 'blocked' },
    { op: 'updateWork', work: label('w', 2), title: 'b', status: 'open', visibility: 'workspace', detail: 'b', expect: 1 },
    { op: 'updateWork', work: label('w', 2), title: 'c', expect: 1 },
    { op: 'deleteWork', work: label('w', 5) },
    { op: 'work', as: label('w', 6), scope, title: 'a', visibility: 'tenant' },
    { op: 'renew', claim: label('c', 1), by: 'ann', lease: 5 },
    { op: 'release', claim: label('c', 2), by: 'bob', reason: 'a' },
    { op: 'accept', handoff: label('h', 1), by: 'bob', reason: 'a' },
    { op: 'reject', handoff: label('h', 2), by: 'bob', reason: 'b' },
    { op: 'cancel', handoff: label('h', 3), by: 'ann', reason: 'c' },
    { op: 'claim', as: label('c', 6), scope, work: label('w', 6), by: 'ann', visibility: 'tenant', session: 's1' },
    { op: 'handoff', as: label('h', 6), scope, work: label('w', 6), from: 'ann', to: 'bob', text: 'a', visibility: 'tenant', session: 's1' },
    { op: 'usePlaybook', playbook: label('p', 1) },
    { op: 'editPlaybook', playbook: label('p', 2), title: 'alpha b', text: 'b', why: 'b', with: { description: 'b', references: ['b'], templates: ['b'], scripts: ['b'], assets: ['b'], tags: ['b'] } },
    { op: 'editPlaybook', playbook: label('p', 3), status: 'archived' },
    { op: 'playbook', as: label('p', 6), scope, title: 'alpha', text: 'a', visibility: 'tenant' },
    { op: 'revise', as: label('r', 6), playbook: label('p', 1), text: 'c' },
    { op: 'unlink', link: label('k', 1) },
    { op: 'link', as: label('k', 6), scope, from: ['knowledge', label('f', 1)], to: ['work_item', label('w', 1)], type: 'related_to' },
    { op: 'state', scope, session: 's1', objective: 'b', at: 6, with: all(2, fields.STATE) },
    { op: 'updateDoc', doc: label('d', 1), status: 'failed', hash: 'h9', count: 2, processed: 5 },
    { op: 'updateDoc', doc: label('d', 1), status: 'pending' },
    { op: 'doc', as: label('d', 6), scope, title: 'a', hash: 'h2' },
    { op: 'config', scope, key: 'aliases', value: `b${n}` },
    { op: 'contract', scope, name: null, budget: null },
    { op: 'dropContract', scope, name: 'x' },
    { op: 'invariant', scope, id: 'i1', text: 'b', with: all(2, fields.INVARIANT) },
    { op: 'invariant', scope, id: 'i2', text: 'b' },
    { op: 'dropInvariant', scope, id: 'i2' },
    { op: 'policy', scope, with: all(2, fields.POLICY) },
    { op: 'monitor', scope, turns: 4, with: all(2, fields.MONITOR) },
    { op: 'event', scope, kind: 'source_document', about: 'x', type: 'source_document.updated', session: 's1' },
    { op: 'watermark', name: scope === 'A' ? 'x' : 'y', last: 2, with: all(2, fields.WATERMARK) },
    { op: 'wait', seconds: 2 },
    { op: 'reapClaims', scope },
    { op: 'reapHandoffs', scope },
  ];
}

/**
 * A and F differ in the tenant only. At first there is nothing in A, so what shows there is
 * from the other tenant.
 */
export const EVERYTHING: History = [
  ...make('F', 10), { op: 'look' }, ...make('A', 0), { op: 'look' }, ...change('A', 0), ...change('F', 10),
  { op: 'batch', items: [{ op: 'turn', as: 't8', scope: 'A', session: 's1', role: 'user', text: 'a' }, { op: 'turn', as: 't9', scope: 'A', session: 's1', role: 'user', text: 'a' }] },
  { op: 'batch', items: [{ op: 'fact', as: 'f9', scope: 'A', text: 'a' }] },
  { op: 'batch', items: [{ op: 'candidate', as: 'n8', scope: 'A', summary: 'm1', text: 'a' }] },
  { op: 'batch', items: [{ op: 'evidence', as: 'e8', scope: 'A', fact: 'f1', text: 'a' }] },
  { op: 'atomic', ops: [{ op: 'usePlaybook', playbook: 'p1' }] },
];

const [WORD] = WORDS;
/** For each field of a scope, the scope that differs from A in that one. */
export const NEIGHBOUR = { scope_id: 'B', collaboration_id: 'C', system_id: 'D', workspace_id: 'E', tenant_id: 'F' } as const satisfies Record<string, ScopeName>;
export const NEIGHBOURS: History = [
  // Puts A among the scopes that are read, and leaves nothing there.
  { op: 'dropCandidates', scope: 'A', before: 0 },
  ...Object.values(NEIGHBOUR).flatMap((scope, i): Op[] => {
    const label = (kind: string, n = 1): string => `${kind}${10 * i + n}`;
    const own = { scope, visibility: 'private' } as const;
    return [
      { op: 'turn', as: label('t'), scope, session: 's1', role: 'user', text: WORD }, { op: 'turn', as: label('t', 2), scope, session: 's1', role: 'user', text: WORD },
      { op: 'summary', as: label('m'), scope, session: 's1', text: WORD, from: label('t'), to: label('t') }, { op: 'log', as: label('l'), scope, session: 's1', summary: label('m'), from: label('t'), to: label('t') },
      { op: 'archive', turn: label('t'), log: label('l'), at: 0 }, { op: 'fact', as: label('f'), ...own, text: WORD, tags: ['red'], trust: 1, slot: 'db' },
      { op: 'fact', as: label('f', 2), ...own, text: 'kilo' }, { op: 'retire', fact: label('f', 2) },
      { op: 'candidate', as: label('n'), scope, summary: label('m'), text: WORD }, { op: 'audit', as: label('a'), scope, text: WORD, fact: label('f') },
      { op: 'work', as: label('w'), ...own, title: WORD }, { op: 'claim', as: label('c'), ...own, work: label('w'), by: 'ann', session: 's1' },
      { op: 'handoff', as: label('h'), ...own, work: label('w'), from: 'ann', to: 'bob', text: WORD, session: 's1' }, { op: 'playbook', as: label('p'), ...own, title: WORD, text: WORD },
      { op: 'link', as: label('k'), scope, from: ['knowledge', label('f')], to: ['work_item', label('w')], type: 'supports' }, { op: 'state', scope, session: 's1', objective: WORD, at: 0 },
      { op: 'doc', as: label('d'), scope, title: WORD, hash: 'h1' }, { op: 'config', scope, key: 'aliases', value: WORD }, { op: 'contract', scope, name: 'x', budget: 1 }, { op: 'monitor', scope, turns: 1 },
    ];
  }),
];

const times = (count: number, build: (i: number) => Op): Op[] => Array.from({ length: count }, (_, i) => build(i + 1));
export const MANY: History = [
  { op: 'batch', items: Array.from({ length: 101 }, (_, i) => ({ op: 'turn', as: `t${i + 1}`, scope: 'A', session: 's1', role: 'user', text: WORD })) },
  { op: 'batch', items: Array.from({ length: 26 }, (_, i) => ({ op: 'fact', as: `f${i + 1}`, scope: 'A', text: WORD })) },
  { op: 'summary', as: 'm1', scope: 'A', session: 's1', text: 'a', from: 't1', to: 't1' },
  ...times(11, (i) => ({ op: 'log', as: `l${i}`, scope: 'A', session: 's1', summary: 'm1', from: 't1', to: 't1' })),
  ...times(21, (i) => ({ op: 'audit', as: `a${i}`, scope: 'A', text: 'a', fact: 'f1' })),
  ...times(21, (i) => ({ op: 'playbook', as: `p${i}`, scope: 'A', title: WORD, text: 'a' })),
  ...times(51, (i) => ({ op: 'doc', as: `d${i}`, scope: 'A', title: 'a', hash: 'h1' })),
  ...times(101, () => ({ op: 'touch', fact: 'f1' })),
];
