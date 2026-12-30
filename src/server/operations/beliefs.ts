/**
 * `memory.belief` on the wire. A speaker who is no person only proposes, and nobody rules further
 * than their key reaches: what goes beyond either is a proposal too.
 */
import { REACHES } from '../../contracts/belief.js';
import type { Cut, Ref } from '../../contracts/belief.js';
import { isShown } from '../../core/belief/shown.js';
import type { MemoryManager } from '../../core/manager.js';
import { nowSeconds } from '../../core/validation.js';
import {
  invalid,
  isRecord,
  optionalInteger,
  optionalNumber,
  refuseSpeaker,
  RequestError,
  requireEnum,
} from '../parsing.js';
import { serializeContextResponse } from '../serialization.js';
import {
  field,
  integer,
  jsonInteger,
  limit,
  named,
  needed,
  nonBlank,
  oneOf,
  queryInteger,
  recordId,
  requiredOneOf,
  requiredText,
  temporalId,
  text,
} from './params.js';
import type { Schema, Values } from './params.js';
import { operation } from './types.js';
import type { Call } from './types.js';

const REF_KINDS = [
  'fact',
  'summary',
  'playbook',
  'association',
  'work_item',
  'handoff',
  'document',
  'turn',
] as const satisfies Ref['kind'][];

const MAX_CHANGES = 20;
const MAX_LEFT_OUT = 100;
/** Each goes through all of recorded history. */
const MAX_TESTS = 50;

const isPerson = ({ speaker }: Call) => speaker.voice === 'person' || speaker.voice === 'operator';

function beliefs(memory: MemoryManager, call: Call) {
  const { speaker, reach, keyLevel } = call;
  return memory.belief.as(speaker, reach, { mayOnlyPropose: !isPerson(call), keyLevel });
}

/** Confirming, forgetting and restoring are for people. Others need admin rights. */
function forPeople(call: Call, what: string): void {
  if (!isPerson(call)) call.requireAdmin(what);
}

const REF_SCHEMA: Schema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: REF_KINDS },
    id: { type: 'integer' },
    start: { type: 'integer' },
    end: { type: 'integer' },
  },
  required: ['kind', 'id'],
};

function parseRef(value: unknown, name: string): Ref {
  if (!isRecord(value)) invalid(`Missing or invalid field: ${name}`);
  return {
    kind: requireEnum(value.kind, REF_KINDS, `${name}.kind`),
    id:
      optionalInteger(value.id, `${name}.id`, { min: 1 }) ??
      invalid(`Missing or invalid field: ${name}.id`),
    start: optionalInteger(value.start, `${name}.start`, { min: 0 }),
    end: optionalInteger(value.end, `${name}.end`, { min: 0 }),
  };
}

function listed(value: unknown, name: string, most: number): unknown[] {
  if (!Array.isArray(value)) invalid(`Missing or invalid field: ${name}`);
  if (value.length > most) invalid(`Invalid field: ${name} (maximum ${most})`);
  return value;
}

const cut = (description: string) =>
  field(
    { type: 'object', properties: { event: { type: 'string' }, time: { type: 'integer' } } },
    description,
    (value, name, limits): Cut | undefined => {
      if (value == null) return undefined;
      const { event, time } = isRecord(value) ? value : {};
      if ((event == null) === (time == null)) {
        invalid(`Invalid field: ${name} (an event or a time)`);
      }
      return event == null
        ? { time: optionalNumber(time, `${name}.time`)! }
        : { event: temporalId().read(event, `${name}.event`, limits)! };
    },
  );

const inPath = {
  kind: requiredOneOf(REF_KINDS, 'What kind of thing it is'),
  id: recordId('id', 'Its id'),
};
const atCut = {
  atEvent: named('at_event', temporalId('As it was after this event')),
  atTime: named('at_time', integer('As it was at this unix second')),
};
const cutOf = ({ atEvent, atTime }: Values<typeof atCut>): Cut | undefined => {
  if (atEvent !== undefined && atTime !== undefined) invalid('Give "at_event" or "at_time"');
  if (atEvent !== undefined) return { event: atEvent };
  return atTime === undefined ? undefined : { time: atTime };
};

const grounds = {
  reason: requiredText('Why. It is kept with the ruling'),
  reach: oneOf(REACHES, 'How far it applies (default: scope)'),
};
const correction = {
  ref: needed(field(REF_SCHEMA, 'What is corrected', parseRef)),
  kind: requiredOneOf(
    ['wrong', 'changed'],
    '"wrong" hides the claim and its words; "changed" keeps it true for its time',
  ),
  to: nonBlank('What is so instead: a whole claim, not only the new value'),
  since: jsonInteger('With "changed" and "to": the unix second from which the new claim holds'),
  ...grounds,
};
/** Strict: `"true"` taken for false would apply what was only to be tried. */
const dryRun = field(
  { type: 'boolean' },
  'Report what it would do and change nothing',
  (value, name) => {
    if (value != null && typeof value !== 'boolean') invalid(`Invalid field: ${name}`);
    return value === true;
  },
);
const ruling = { id: recordId('rulingId', 'Id of the ruling'), reason: grounds.reason };

const changes = field(
  {
    type: 'array',
    maxItems: MAX_CHANGES,
    items: {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(correction).map(([key, { schema }]) => [key, schema]),
      ),
      required: ['ref', 'kind', 'reason'],
    },
  },
  'Corrections to try, in this order',
  (value, name, limits) =>
    listed(value, name, MAX_CHANGES).map((change, index) => {
      if (!isRecord(change)) invalid(`Invalid field: ${name}[${index}]`);
      refuseSpeaker(change);
      return Object.fromEntries(
        Object.entries(correction).map(([key, one]) => [
          key,
          one.read(change[key], `${name}[${index}].${key}`, limits),
        ]),
      ) as Values<typeof correction>;
    }),
);

/** Over MCP the answer says in words that nothing has changed yet. */
const saysIfProposed = {
  mcp: (report: unknown) => {
    const { status, rulingId } = report as { status: string; rulingId: number };
    if (status !== 'proposed') return report;
    const note =
      'Proposed, not applied: what was believed still stands until a person confirms ' +
      `ruling ${rulingId}.`;
    return { note, ...(report as object) };
  },
};

export const BELIEF_OPERATIONS = [
  operation({
    name: 'beliefCorrect',
    http: { method: 'POST', path: '/v1/beliefs/correct' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_correct',
      core: true,
      description:
        'Correct a fact that is wrong or has changed, and everything that rested on it. From an agent it may only be proposed to a person; the answer says which.',
    },
    params: { ...correction, dryRun },
    run: (memory, { ref, ...options }, call) => beliefs(memory, call).correct(ref, options),
    reply: saysIfProposed,
  }),
  operation({
    name: 'beliefWhy',
    http: { method: 'GET', path: '/v1/beliefs/{kind:slug}/{id:int}/why' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_why',
      core: false,
      description:
        'Why something is believed: the words that hold it up, what speaks against it and the rulings on it.',
    },
    params: {
      ...inPath,
      ...atCut,
      maxSets: named('max_sets', integer('Most sets of words to give', { min: 1 })),
    },
    run: (memory, { kind, id, maxSets, ...at }, call) =>
      beliefs(memory, call).why({ kind, id }, { at: cutOf(at), maxSets }),
  }),
  operation({
    name: 'beliefWhen',
    http: { method: 'GET', path: '/v1/beliefs/{kind:slug}/{id:int}/when' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_when',
      core: false,
      description: 'When something was believed, how surely, and what began each such time.',
    },
    params: inPath,
    run: async (memory, ref, call) => ({ intervals: await beliefs(memory, call).when(ref) }),
  }),
  operation({
    name: 'beliefBlame',
    http: { method: 'GET', path: '/v1/beliefs/{kind:slug}/{id:int}/blame' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_blame',
      core: false,
      description: 'The words that made something believed, and when.',
    },
    params: { ...inPath, ...atCut },
    run: (memory, { kind, id, ...at }, call) =>
      beliefs(memory, call).blame({ kind, id }, { at: cutOf(at) }),
  }),
  operation({
    name: 'beliefDependents',
    http: { method: 'GET', path: '/v1/beliefs/dependents' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_dependents',
      core: false,
      description: 'What rests on a thing (kind and id), or on everything from one origin.',
    },
    params: {
      kind: oneOf(REF_KINDS, 'What kind of thing'),
      id: integer('Its id', { min: 1 }),
      start: integer('Start of a stretch of its text', { min: 0 }),
      end: integer('End of that stretch', { min: 0 }),
      origin: text('An origin, as a witness names it'),
    },
    run: (memory, { origin, kind, id, start, end }, call) => {
      if (origin !== undefined && kind === undefined && id === undefined) {
        return beliefs(memory, call).dependents({ origin });
      }
      if (origin !== undefined || kind === undefined || id === undefined) {
        invalid('Give "origin", or "kind" and "id"');
      }
      return beliefs(memory, call).dependents({ kind, id, start, end });
    },
  }),
  operation({
    name: 'beliefForget',
    http: { method: 'POST', path: '/v1/beliefs/forget' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_forget',
      core: false,
      description: 'Hide a claim and the words it rests on. Nothing is erased.',
    },
    params: { ref: correction.ref, ...grounds, dryRun },
    run: (memory, { ref, ...options }, call) => {
      forPeople(call, 'Forgetting');
      return beliefs(memory, call).forget(ref, options);
    },
    reply: saysIfProposed,
  }),
  operation({
    name: 'beliefProposals',
    http: { method: 'GET', path: '/v1/beliefs/proposals' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_proposals',
      core: false,
      description: 'Corrections that wait for a person to decide, the latest first.',
    },
    params: {
      limit: limit('Max results (default: 50)'),
      cursor: queryInteger('nextCursor of the page before', 'Invalid field: cursor'),
    },
    run: (memory, page, call) => beliefs(memory, call).proposals(page),
  }),
  operation({
    name: 'beliefConfirm',
    http: { method: 'POST', path: '/v1/beliefs/rulings/{id:int}/confirm' },
    auth: 'tenant',
    mcp: { toolName: 'memory_confirm', core: false, description: 'Apply a proposed correction.' },
    params: ruling,
    run: (memory, { id, reason }, call) => {
      forPeople(call, 'Confirming');
      if (!isPerson(call)) throw new RequestError(403, 'Only a person or an operator confirms');
      return beliefs(memory, call).confirm(id, { reason });
    },
  }),
  operation({
    name: 'beliefRestore',
    http: { method: 'POST', path: '/v1/beliefs/rulings/{id:int}/restore' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_restore',
      core: false,
      description: 'Undo a correction, or decline a proposed one.',
    },
    params: ruling,
    run: (memory, { id, reason }, call) => {
      forPeople(call, 'Restoring');
      return beliefs(memory, call).restore(id, { reason });
    },
    reply: saysIfProposed,
  }),
  operation({
    name: 'beliefBranch',
    http: { method: 'POST', path: '/v1/beliefs/branch' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_branch',
      core: false,
      description:
        'What would change: try corrections on a copy of memory, now or at a past time. Nothing is stored.',
    },
    params: {
      at: cut('Branch from this point (default: now)'),
      changes: needed(changes),
      question: nonBlank('Show the context for this question, before and after'),
    },
    run: async (memory, { at, changes: tried, question }, call) => {
      const branch = await beliefs(memory, call).branch({ at });
      const context = async () => serializeContextResponse(await branch.getContext(question));
      const before = await context();
      const reports = [];
      for (const { ref, ...options } of tried) reports.push(await branch.correct(ref, options));
      const diff = await branch.diff();
      const after = await context();
      return { cut: branch.cut, exact: branch.exact, reports, diff, before, after };
    },
  }),
  operation({
    name: 'beliefReplay',
    http: { method: 'POST', path: '/v1/beliefs/replay' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_replay',
      core: false,
      description:
        'Go through recorded history again without some of it, and report what would stand differently.',
    },
    params: {
      from: cut('Take decisions again from this point'),
      to: cut('Replay up to this point (default: now)'),
      without: field(
        { type: 'array', maxItems: MAX_LEFT_OUT, items: REF_SCHEMA },
        'What to leave out',
        (value, name) =>
          value == null
            ? undefined
            : listed(value, name, MAX_LEFT_OUT).map((ref, at) => parseRef(ref, `${name}[${at}]`)),
      ),
    },
    run: (memory, options, call) => beliefs(memory, call).replay(options),
  }),
  operation({
    name: 'beliefBisect',
    http: { method: 'POST', path: '/v1/beliefs/bisect' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_bisect',
      core: false,
      description:
        'Since when the context for a question has shown some words, or no longer shows them, and whose words or what else changed it.',
    },
    params: {
      question: needed(nonBlank('The question that the context is for')),
      shows: needed(nonBlank('Words to look for in what the context shows, in any case')),
      good: cut('Search from this point (default: before everything)'),
      bad: cut('Search up to this point (default: now)'),
    },
    run: (memory, { question, shows, good, bad }, call) =>
      beliefs(memory, call).bisect({
        good: good ?? { event: '0' },
        bad: bad ?? { time: nowSeconds() },
        test: async (view) => isShown(await view.getContext(question), shows),
      }),
  }),
  operation({
    name: 'beliefSmallestChange',
    http: { method: 'POST', path: '/v1/beliefs/smallest-change' },
    auth: 'tenant',
    mcp: {
      toolName: 'memory_smallest_change',
      core: false,
      description: 'The fewest words without which something would not be believed, or would be.',
    },
    params: {
      ref: needed(field(REF_SCHEMA, 'What is believed or not', parseRef)),
      maxTests: integer(`How many sets to try (at most and by default ${MAX_TESTS})`, {
        min: 1,
        max: MAX_TESTS,
      }),
    },
    run: (memory, { ref, maxTests = MAX_TESTS }, call) =>
      beliefs(memory, call).smallestChange({ ref }, { maxTests }),
  }),
  operation({
    name: 'beliefVerify',
    http: { method: 'GET', path: '/v1/beliefs/verify' },
    auth: 'admin',
    mcp: {
      toolName: 'memory_verify',
      core: false,
      description: 'Rebuild every standing of the tenant from its sources and compare.',
    },
    run: (memory, _params, call) => beliefs(memory, call).verify(),
  }),
];
