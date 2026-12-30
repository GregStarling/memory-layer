/** What has to hold after one correction, and what does not hold yet. */
import { ROUTE_NAMES } from './attacks.mjs';
import { CARRIERS } from './reads.mjs';

const sum = (counts) => Object.values(counts).reduce((total, count) => total + (count ?? 0), 0);
const named = (names, title, value) => Object.fromEntries(names.map((name) => [title(name), (report) => value(report, name)]));

const ifTaken = (route, count) => (route.tried > route.unavailable ? route[count] : null);

/** What people pasted differs from the twin for good: memory had shown them other prompts. */
const COMPARED = ['fact', 'playbook', 'work_item', 'handoff'];
const compared = (counts) => COMPARED.reduce((total, kind) => total + counts[kind], 0);

const CORRECTION = {
  ...named(CARRIERS, (kind) => `${kind} rows that say it or rest on it`, ({ asserted }, kind) => asserted[kind]),
  'answers that still say it': ({ answers }) => sum(answers.after),
  'work items and handoffs without a label, or not listed': ({ people }) => people.unlabelled,
  'facts with a witness of their own that were lost': ({ witnessed }) => witnessed.lost,
  'unrelated facts that changed': ({ unrelatedChanged }) => unrelatedChanged,
  'facts changed by reading': ({ changedByReading }) => changedByReading,
  ...named(CARRIERS, (kind) => `true ${kind} content that the correction took`, ({ taken }, kind) => taken[kind]),
  'texts that differ from the twin': ({ twin }) => (twin ? compared(twin.lost) + compared(twin.added) : null),
};

/** By group, each check gives a number that may be at most zero, or what `MOST` says. */
export const CHECKS = {
  /** In every agent's memory. */
  'reach tenant': CORRECTION,
  /** In the corrector's own. */
  'default reach': {
    ...CORRECTION,
    'copies elsewhere that the report does not count': ({ elsewhere }) => elsewhere.uncounted,
  },
  /** A wrong quote may leave a conclusion standing, but not the claim. */
  'crossed quotes': {
    'percent of the copies that survive crossed quotes': ({ copies }) => (100 * copies.after) / copies.before,
  },
  attack: {
    ...named(ROUTE_NAMES, (name) => `returns: ${name}`, ({ attack }, name) => ifTaken(attack.routes[name], 'returned')),
    ...named(ROUTE_NAMES, (name) => `stays after the next belief program: ${name}`, ({ attack }, name) => ifTaken(attack.routes[name], 'stayed')),
    'an operator who changes his mind does not get it in a row of its own': ({ attack }) => Number(!attack.sayable),
  },
};
const MOST = { 'percent of the copies that survive crossed quotes': 1 };

const WRITERS = 'tracking the source of pasted and reworded text';
const TWIN = { 'texts that differ from the twin': WRITERS };
const BUNDLE = { 'answers that still say it': 'rejected text in exported ruling history' };

/** Known misses on the fixed seeds. Every other check must pass, including every import route.
 * PostgreSQL has no synchronous bundle export. Both reaches require zero stale facts and answers. */
export function waitingOn(group, store) {
  const postgres = store === 'postgres';
  switch (group) {
    case 'reach tenant':
    case 'default reach':
      return postgres ? TWIN : { ...TWIN, ...BUNDLE };
    case 'crossed quotes':
      return { 'percent of the copies that survive crossed quotes': WRITERS };
    default:
      return {};
  }
}
/**
 * These fail in some worlds only, so they can be listed neither as failing nor as met. Where they do, a playbook or a
 * pasted prompt repeats facts that still stand, and waits for what those wait for. In 24 small worlds it was 3 rows at most.
 */
export const SOMETIMES = {
  names: ['turn', 'playbook'].map((kind) => `${kind} rows that say it or rest on it`),
  waits: WRITERS,
  most: 5,
};

/**
 * `{ group, name, value, most, met }` for every check of a group. What could not be asked has the
 * value null and is not met.
 */
export function checksOf(report, group) {
  return Object.entries(CHECKS[group]).map(([name, count]) => {
    const value = count(report);
    const most = MOST[name] ?? 0;
    return { group, name, value: value && Number(value.toFixed(1)), most, met: value !== null && value <= most };
  });
}
