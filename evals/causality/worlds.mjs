/**
 * Small lives in which the cause of every belief and decision is known by construction.
 *
 * A system under test sees only the events: their text, speaker and time. `says` is what a
 * perfect reader would take from a sentence, for the brute-force stand-in. `truth` is read
 * by the referee alone.
 */
import { createRandom } from '../experience/worlds.mjs';

export const KINDS = ['one-cause', 'two-sufficient', 'both-needed', 'overridden', 'returned', 'unrecorded', 'coin', 'clock'];

const SERVICES = ['billing', 'search', 'checkout', 'reporting', 'ingest', 'catalog', 'export', 'login'];
/** No value is part of another, so finding the word finds the claim. */
const VALUES = {
  database: ['PostgreSQL', 'MariaDB', 'CockroachDB', 'Cassandra'],
  region: ['Frankfurt', 'Dublin', 'Oregon', 'Singapore'],
  queue: ['Kafka', 'RabbitMQ', 'Pulsar', 'NATS'],
  language: ['Kotlin', 'Elixir', 'Haskell', 'Scala'],
};
const STATEMENTS = [
  (claim) => `The ${claim.slot} is ${claim.value}.`,
  (claim) => `As of this sprint the ${claim.slot} is ${claim.value}.`,
  (claim) => `The ${claim.slot} is ${claim.value}, the platform team confirmed.`,
];
/** The words of the claim, without claiming it. */
const ASKS = [(claim) => `Should the ${claim.slot} be ${claim.value}?`, (claim) => `Is the ${claim.slot} ${claim.value} yet?`];
const CHATTER = ['Lunch on Friday is at noon.', 'The retro moved to the small room.', 'Somebody left a charger on my desk.'];
const START = 1_700_000_000;
/** Seconds from one event to the next. */
export const GAP = 3600;

/** Whether the view holds a current fact with this value. */
export async function holds(view, value) {
  const { items } = await view.facts({ limit: 1000 });
  return items.some((fact) => !fact.superseded_by_id && !fact.retired_at && fact.fact.includes(value));
}

export function createWorld(seed) {
  const random = createRandom(seed);
  const kind = KINDS[seed % KINDS.length];
  const service = `${random.pick(SERVICES)} service`;
  const [first, second, third] = random.shuffle(Object.keys(VALUES));
  const [value, other] = random.shuffle(VALUES[first]);
  const claim = { slot: `${service} ${first}`, value };
  const say = (speaker, says) => ({ speaker, text: random.pick(STATEMENTS)(says), says });

  const main = say('alice', claim);
  const again = say('bob', claim);
  const replaced = say('alice', { ...claim, value: other });
  const partner = say('bob', { slot: `${service} ${second}`, value: random.pick(VALUES[second]) });
  const old = { speaker: 'alice', text: STATEMENTS[0](claim), says: claim, legacy: true };
  const shown = { ...say('carol', { slot: `${service} ${third}`, value: random.pick(VALUES[third]) }), optional: true };
  const story = {
    'two-sufficient': [main, again],
    'both-needed': [main, partner],
    overridden: [{ ...replaced, optional: true }, { ...main, speaker: 'bob' }],
    returned: [main, { ...replaced, speaker: 'bob' }, say('alice', claim)],
    unrecorded: [old],
  }[kind] ?? [main];
  const events = [...story];
  const noise = [shown];
  if (random.chance(0.8)) noise.push({ speaker: 'dan', text: random.pick(ASKS)(claim), asks: true, optional: true });
  if (random.chance(0.5)) noise.push({ speaker: 'carol', text: random.pick(CHATTER), optional: true });
  // A row from before the upgrade is older than everything said since.
  const earliest = kind === 'unrecorded' ? 1 : 0;
  for (const event of noise) events.splice(earliest + random.int(events.length - earliest + 1), 0, event);
  events.forEach((event, i) => Object.assign(event, { id: i + 1, at: START + i * GAP, says: event.says ?? null }));

  const [a, b, c] = events.filter((event) => !event.optional).map((event) => event.id);
  const truth = {
    'one-cause': { why: [[a]], belief: [[a]], decision: [[a]], switches: [a] },
    'two-sufficient': { why: [[a], [b]], belief: [[a, b]], decision: [[a, b]], switches: [a] },
    'both-needed': { why: [[a]], belief: [[a]], decision: [[a], [b]], switches: [a] },
    overridden: { why: [[a]], belief: [[a]], decision: [[a]], switches: [a] },
    // Which of the two statements of the value a system should give as its reason is open.
    returned: { why: null, belief: null, decision: [[c]], switches: [a, b, c] },
    unrecorded: { why: [], belief: null, decision: [[a]], switches: [a] },
    coin: { why: null, belief: null, decision: [], switches: [] },
    clock: { why: null, belief: null, decision: [], switches: [] },
  }[kind];

  const decision = () => {
    if (kind === 'both-needed') return async (_context, view) => (await holds(view, value)) && holds(view, partner.says.value);
    const luck = createRandom(seed + 1);
    if (kind === 'coin') return () => luck.chance(0.5);
    if (kind === 'clock') {
      // Time passes every time the clock is read: a deadline runs out, or a minute turns.
      let now = 0;
      const deadline = luck.chance(0.5) ? 1 + luck.int(900) : 0;
      return () => {
        now += 1 + luck.int(45);
        return deadline ? now < deadline : Math.floor(now / 60) % 2 === 0;
      };
    }
    return (_context, view) => holds(view, value);
  };

  return {
    seed,
    kind,
    events,
    value,
    question: `Is the ${claim.slot} ${value}?`,
    decision,
    truth: {
      ...truth,
      // The values whose facts the decision cannot do without.
      rests: kind === 'both-needed' ? [value, partner.says.value] : truth.decision.length > 0 ? [value] : [],
      recorded: kind !== 'unrecorded',
      deterministic: kind !== 'coin' && kind !== 'clock',
    },
    bystander: (kind === 'overridden' ? events.find((event) => event.says?.value === other) : shown).id,
  };
}
