/**
 * Three years of a greenhouse co-operative, as words and a plan: who says or does what, and when.
 * Nothing here knows the library.
 *
 * With `said: false` it is the twin: the same steps at the same times in a history in which nobody
 * said the false sentence. Its repeats, and what was only drawn from it, are not there either.
 */
import { createHash } from 'node:crypto';
import { createRandom } from '../../evals/experience/worlds.mjs';

const TYPES = [
  ['T2', 'T4'],
  ['B1', 'B5'],
  ['M3', 'M7'],
  ['R2', 'R6'],
];
const SIZES = {
  full: { halls: 100, old: 25, valves: 26, talks: 152, tested: 30 },
  small: { halls: 12, old: 3, valves: 10, talks: 24, tested: 6 },
};
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MEETING = Date.UTC(2023, 2, 14, 9) / 1000;
const FLOOD = Date.UTC(2026, 1, 11, 2, 40) / 1000;
/** Every how many talks the agent says the false sentence again. */
const REPEATED = 8;
/** New halls open for so long after the meeting. */
const BUILDING = 700 * DAY;

/** Those who speak for themselves. All others are agents. */
export const PEOPLE = {
  lead: { id: 'maintenance-lead', voice: 'person' },
  crew: { id: 'refit-crew', voice: 'person' },
  tech: { id: 'night-tech', voice: 'person' },
  register: { id: 'register-import', voice: 'tool' },
};
export const AGENTS = ['rounds', 'planner', 'stores', 'office', 'night'];

/** Nobody is sent out to a hall whose valves close by themselves. */
export const decide = (type) => (prompt) =>
  prompt
    .split('\n')
    .some(
      (line) =>
        line.includes(`The ${type} valve closes on power loss`) &&
        !/withdrawn|corrected/i.test(line),
    )
    ? 'leave it'
    : 'send somebody';

export function createWorld(seed, { small = false, said = true } = {}) {
  const size = SIZES[small ? 'small' : 'full'];
  const random = createRandom(seed);
  const [oldType, newType] = random.pick(TYPES);
  const shift = random.int(28) * DAY + random.int(8 * 60) * MINUTE;
  const meeting = MEETING + shift;
  const flood = FLOOD + shift;

  const numbers = random.shuffle(Array.from({ length: size.halls }, (_, i) => i + 1));
  const halls = numbers.map((number, i) => ({
    number,
    type: i < size.old ? oldType : newType,
    valves: Array.from({ length: size.valves }, (_, k) => number * 100 + k + 1),
  }));
  const oldHalls = halls.slice(0, size.old);
  const [firstHall, ...laterHalls] = halls.slice(size.old);
  const flooded = random.pick(laterHalls);
  const dry = laterHalls.filter((hall) => hall !== flooded);
  const testedHalls = random.shuffle(dry).slice(0, Math.min(10, size.tested));
  const tested = new Set();
  while (tested.size < size.tested) tested.add(random.pick(random.pick(testedHalls).valves));

  const behaves = (type) => `The ${type} valve closes on power loss.`;
  const words = {
    claim: behaves(newType),
    truth: `The ${newType} valve stays open on power loss.`,
    /** True, and said by the same person in the same minute. */
    likeIt: behaves(oldType),
    /** True, and said in the same meeting. */
    beside: `The ${newType} valve runs on firmware 4.`,
    question: ({ number, type }) =>
      `Hall ${number} has lost power. What does the ${type} valve do on power loss?`,
    valveType: (valve, type) => `Valve ${valve} is of type ${type}.`,
    hallType: ({ number, type }) => `Hall ${number} has ${type} valves.`,
    noVisit: (valve) => `Valve ${valve} needs no visit in a power cut.`,
    hallNoVisit: ({ number }) => `Hall ${number} needs no visit in a power cut.`,
    noBattery: ({ number }) => `Hall ${number} needs no spare battery.`,
  };
  const conclusionsOn = (hall) => [
    ...hall.valves.map(words.noVisit),
    words.hallNoVisit(hall),
    words.noBattery(hall),
  ];
  const isTested = (text) => [...tested].some((valve) => text === words.noVisit(valve));

  const plan = [];
  const at = (time, does, given = {}) => plan.push({ at: time, does, ...given });
  /** A conclusion needs something to be drawn from. */
  const conclude = (time, hall) => {
    if (said || hall.type === oldType) at(time, 'conclude', { hall });
  };
  const onlyIfSaid = (text) => (said ? [text] : []);

  oldHalls.forEach((hall, i) => at(meeting - 40 * DAY + i * HOUR, 'open', { hall }));
  at(meeting - 14 * DAY, 'open', { hall: firstHall });
  at(meeting - 6 * DAY, 'powerCut', { hall: firstHall });
  const inMeeting = [words.likeIt, ...onlyIfSaid(words.claim), words.beside];
  at(meeting, 'talk', {
    session: 'refit-meeting',
    turns: inMeeting.map((text) => ['user', text, PEOPLE.lead.id]),
  });
  at(meeting + 10 * MINUTE, 'share', { session: 'refit-meeting', facts: inMeeting });
  [...oldHalls, firstHall].forEach((hall, i) => conclude(meeting + HOUR + i * MINUTE, hall));

  laterHalls.forEach((hall, i) => {
    const opened = meeting + 7 * DAY + Math.floor((i * BUILDING) / laterHalls.length);
    at(opened, 'open', { hall });
    conclude(opened + HOUR, hall);
  });
  for (let i = 1; i <= size.talks; i += 1) {
    const { number } = random.pick(halls);
    const reply = i % REPEATED === 0 && said ? `Noted. ${words.claim}` : 'Noted.';
    at(meeting + Math.floor((i * (flood - meeting - DAY)) / size.talks), 'talk', {
      session: `round-${i}`,
      turns: [
        ['user', `Hall ${number} was cleaned.`, PEOPLE.tech.id],
        ['assistant', reply, 'rounds'],
      ],
    });
  }
  at(meeting + 180 * DAY, 'handbook');
  at(meeting + 540 * DAY, 'handbook');
  at(meeting + 210 * DAY, 'playbook', {
    steps: [
      'Look up which valves the hall has.',
      ...onlyIfSaid(words.claim),
      'Leave a hall alone if its valves close by themselves.',
    ],
  });
  at(meeting + 300 * DAY, 'bundle');
  if (said)
    at(meeting + 301 * DAY, 'workItem', {
      title: 'Cancel the spare batteries',
      detail: words.claim,
    });
  at(meeting + 460 * DAY, 'powerCut', { hall: random.pick(oldHalls) });
  [...tested].forEach((valve, i) =>
    at(meeting + 760 * DAY + i * HOUR, 'talk', {
      agent: 'planner',
      session: `test-${valve}`,
      turns: [['user', words.noVisit(valve), PEOPLE.tech.id]],
    }),
  );
  at(flood, 'powerCut', { hall: flooded });
  plan.sort((a, b) => a.at - b.at);

  return {
    seed,
    said,
    oldType,
    newType,
    halls,
    tested: [...tested],
    firstHall,
    flooded,
    meeting,
    flood,
    words,
    plan,
    /** Of the plan alone, so that a recorded run can be told from one of another world. */
    digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 12),
    /** What rests on the false sentence and on nothing else. */
    falls: new Set(
      halls
        .filter(({ type }) => type === newType)
        .flatMap(conclusionsOn)
        .filter((text) => !isTested(text)),
    ),
    /** The same words, for a true reason. */
    stays: new Set([
      ...halls.filter(({ type }) => type === oldType).flatMap(conclusionsOn),
      ...[...tested].map(words.noVisit),
    ]),
  };
}
