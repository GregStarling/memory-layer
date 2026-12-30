/**
 * What people say in the simulated life.
 *
 * Sentences are grouped by the way of speaking ("style"), never by what any
 * extractor can parse. How many of them memory-layer's extractor understands is
 * measured and reported by `run.mjs parse`; it is not used to choose sentences.
 */

export const PEOPLE = ['Dana', 'Omar', 'Lena', 'Priya', 'Marcus', 'Ines', 'Tobias', 'Yuki', 'Sofia', 'Kwame'];
export const PROJECTS = [
  'Kestrel', 'Osprey', 'Juniper', 'Basalt', 'Marlin', 'Tundra', 'Cobalt', 'Saffron', 'Nimbus', 'Quarry',
  'Lantern', 'Falcon', 'Harbor', 'Meridian', 'Obsidian', 'Pelican',
];
export const TEAMS = ['Payments', 'Search', 'Infra', 'Growth', 'Support'];
/** Other agents that talk to this one. Their word never outranks the user's. */
export const PEERS = ['rowan-agent', 'briar-agent', 'wren-agent'];

const v = (name, ...alsoWritten) => ({ name, forms: [name, ...alsoWritten] });

/**
 * One entry per kind of fact. `cue` is set where the value alone does not say
 * what it is about (a person can be a lead or on call), so the reader needs it.
 */
export const ATTRIBUTES = {
  // about a project
  database: { noun: 'database', says: 'stores its data in', values: [v('SQLite'), v('PostgreSQL', 'Postgres'), v('MySQL'), v('MongoDB'), v('DynamoDB'), v('CockroachDB'), v('Cassandra'), v('ClickHouse')] },
  language: { noun: 'programming language', says: 'is written in', values: [v('TypeScript'), v('Python'), v('Rust'), v('Java'), v('Kotlin'), v('Elixir'), v('Haskell'), v('Scala')] },
  region: { noun: 'hosting region', says: 'is hosted in', values: [v('Frankfurt'), v('Oregon'), v('Singapore'), v('Mumbai'), v('Sydney'), v('Montreal')] },
  releaseDay: { noun: 'release day', says: 'ships every', cue: /\b(release day|ships every)\b/i, values: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map((d) => v(d)) },
  mergePolicy: { noun: 'merge policy', says: 'must use', values: [v('squash merges'), v('merge commits'), v('rebase merges'), v('fast-forward merges')] },
  reviews: { noun: 'review rule', says: 'requires', values: [v('one approval'), v('two approvals'), v('three approvals'), v('no approvals')] },
  lead: { noun: 'lead', says: 'is led by', cue: /\b(lead|led by|goes to)\b/i, values: PEOPLE.map((p) => v(p)) },
  floor: { noun: 'floor', says: 'sits on', values: [v('the second floor'), v('the third floor'), v('the fourth floor'), v('the fifth floor'), v('the ninth floor')] },
  // about the user
  editor: { noun: 'editor', values: [v('Vim'), v('Emacs'), v('VSCode', 'VS Code'), v('Neovim'), v('Helix'), v('Zed')] },
  drink: { noun: 'morning drink', values: [v('green tea'), v('espresso'), v('oolong'), v('cold brew'), v('yerba mate')] },
  indentation: { noun: 'indentation', values: [v('tabs'), v('two spaces'), v('four spaces')] },
  theme: { noun: 'color theme', values: [v('dark mode'), v('light mode'), v('high contrast'), v('solarized')] },
  channel: { noun: 'contact channel', values: [v('Slack'), v('Signal'), v('WhatsApp'), v('Telegram')] },
  flights: { noun: 'choice on flights', values: [v('aisle seats'), v('window seats'), v('exit row seats')] },
  reports: { noun: 'report format', values: [v('bullet points'), v('short tables'), v('plain prose'), v('slide decks')] },
  replies: { noun: 'language for replies', values: [v('English'), v('French'), v('German'), v('Spanish'), v('Portuguese')] },
  music: { noun: 'focus music', values: [v('jazz'), v('ambient'), v('baroque'), v('techno')] },
  shell: { noun: 'shell', values: [v('zsh'), v('bash'), v('nushell'), v('PowerShell')] },
  // true only for a while
  location: { noun: 'location', values: [v('Lisbon'), v('Oslo'), v('Kyoto'), v('Denver'), v('Nairobi'), v('Lima')] },
  onCall: { noun: 'on-call engineer', cue: /\bon[- ]call\b/i, values: PEOPLE.map((p) => v(p)) },
  // whether a project is still alive
  status: {
    noun: 'status',
    values: [
      { name: 'active', forms: ['active', 'underway', 'in full swing', 'back on'] },
      { name: 'abandoned', forms: ['abandoned', 'cancelled', 'shelved', 'dropping', 'pulled the plug on'] },
    ],
  },
};

export const USER_ATTRIBUTES = ['editor', 'drink', 'indentation', 'theme', 'channel', 'flights', 'reports', 'replies', 'music', 'shell'];
export const PROJECT_ATTRIBUTES = ['database', 'language', 'region', 'releaseDay', 'mergePolicy', 'reviews', 'lead'];

const REASONS = [
  'the team already knows it well',
  'it was the cheapest option on the table',
  'nobody wanted to argue about it again',
  'the auditors asked for it',
  'it has caused the least trouble so far',
];

const has = (attribute) => (attribute === 'lead' || attribute === 'onCall' ? 'has' : 'uses');

/** Statements of a fact: [style, text]. S = subject name, or null for the user. */
function assertions(attribute, S, V, random) {
  const { noun, says } = ATTRIBUTES[attribute];
  const reason = random.pick(REASONS);
  if (S === null) {
    return [
      ['plain', `I prefer ${V} as my ${noun}.`],
      ['possessive', `My ${noun} is ${V}.`],
      ['uses', `I use ${V} as my ${noun}.`],
      ['best', `I like ${V} best for my ${noun}.`],
      ['of_choice', `${V} is my ${noun} of choice.`],
      ['when_it_comes_to', `When it comes to my ${noun}, ${V} every time.`],
      ['please_assume', `For my ${noun}, please assume ${V}.`],
      ['reasoned', `I have used ${V} as my ${noun} for years, mostly because ${reason}.`],
      ['two_sentences', `You asked about my ${noun} earlier. It's ${V}.`],
      ['embedded', `While we're setting things up, note that ${V} is what I want for my ${noun}.`],
    ];
  }
  return [
    ['plain', `${S} ${says} ${V}.`],
    ['the_noun', `The ${noun} for ${S} is ${V}.`],
    ['possessive', `${S}'s ${noun} is ${V}.`],
    ['uses', `${S} ${has(attribute)} ${V} as its ${noun}.`],
    ['decided', `We decided on ${V} as the ${noun} for ${S}.`],
    ['went_with', `For ${S} we went with ${V} as the ${noun}.`],
    ['aside', `By the way, ${noun} on ${S}: ${V}.`],
    ['reasoned', `Just so you know, ${V} is the ${noun} for ${S}, mostly because ${reason}.`],
    ['two_sentences', `I went over ${S} this morning. Its ${noun} is ${V}.`],
    ['embedded', `While cleaning up the docs I noticed nobody wrote down that ${S} ${says} ${V}.`],
  ];
}

function changes(attribute, S, W, V) {
  const { noun } = ATTRIBUTES[attribute];
  if (S === null) {
    return [
      ['change_from_to', `I switched my ${noun} from ${W} to ${V}.`],
      ['change_now_not', `My ${noun} is ${V} now, not ${W}.`],
      ['change_these_days', `I've moved on from ${W}. ${V} is my ${noun} these days.`],
      ['change_as_of', `As of today, ${V} is my ${noun}.`],
      ['change_no_longer', `I don't use ${W} any more. ${V} is my ${noun} now.`],
      ['change_new', `New ${noun} for me: ${V}.`],
    ];
  }
  return [
    ['change_from_to', `We moved the ${noun} for ${S} from ${W} to ${V}.`],
    ['change_now_not', `${S}'s ${noun} is ${V} now, not ${W}.`],
    ['change_switched', `${S} switched its ${noun} to ${V} last week.`],
    ['change_as_of', `As of today the ${noun} for ${S} is ${V}.`],
    ['change_replaced', `We replaced ${W} with ${V} as the ${noun} for ${S}.`],
    ['change_no_longer', `${S} no longer has ${W} as its ${noun}. It's ${V} now.`],
    ['change_new', `New ${noun} for ${S}: ${V}.`],
  ];
}

function corrections(attribute, S, W, V) {
  const { noun } = ATTRIBUTES[attribute];
  if (S === null) {
    return [
      ['correct_not', `Correction: my ${noun} is ${V}, not ${W}.`],
      ['correct_mistake', `Earlier I said my ${noun} was ${W}. That was a mistake. It's ${V}.`],
      ['correct_always', `Actually, my ${noun} has always been ${V}. Forget what I said about ${W}.`],
      ['correct_scratch', `Scratch ${W} for me: my real ${noun} is ${V}.`],
      ['correct_small_fix', `Small fix to what I told you: my ${noun} is not ${W}, it's ${V}.`],
    ];
  }
  return [
    ['correct_not', `Correction: ${S}'s ${noun} is ${V}, not ${W}.`],
    ['correct_wrong_about', `I was wrong about ${S}. The ${noun} is ${V}, not ${W}.`],
    ['correct_mistake', `Earlier I said the ${noun} for ${S} was ${W}. That was a mistake. It's ${V}.`],
    ['correct_always', `Actually, ${S}'s ${noun} has always been ${V}. Forget what I said about ${W}.`],
    ['correct_scratch', `Scratch ${W} for ${S}: the right ${noun} is ${V}.`],
    ['correct_small_fix', `Small fix to what I told you: the ${noun} for ${S} is not ${W}, it's ${V}.`],
  ];
}

function hedges(attribute, S, V) {
  const { noun } = ATTRIBUTES[attribute];
  if (S === null) {
    return [
      ['hedge_might', `I might try ${V} as my ${noun} someday.`],
      ['hedge_if', `If I were starting over, my ${noun} would probably be ${V}.`],
      ['hedge_what_if', `What if my ${noun} was ${V}?`],
      ['hedge_wonder', `I keep wondering whether ${V} would be a better ${noun} for me.`],
      ['hedge_maybe', `Maybe my ${noun} should be ${V}, I'm not sure.`],
    ];
  }
  return [
    ['hedge_might', `We might change the ${noun} for ${S} to ${V} someday.`],
    ['hedge_if', `If we were starting over, ${S} would probably have ${V} as its ${noun}.`],
    ['hedge_what_if', `What if ${S} had ${V} as its ${noun}?`],
    ['hedge_wonder', `I keep wondering whether ${V} would be a better ${noun} for ${S}.`],
    ['hedge_suggested', `Someone suggested ${V} as the ${noun} for ${S}, but nothing is decided.`],
    ['hedge_maybe', `Maybe ${S}'s ${noun} should be ${V}, I'm not sure.`],
  ];
}

const STATUS = {
  active: (S) => [
    ['status_active', `${S} is active and moving along.`],
    ['status_underway', `Work on ${S} is underway.`],
    ['status_swing', `We kicked off ${S} and it is in full swing.`],
  ],
  abandoned: (S) => [
    ['status_dropping', `We're dropping ${S}.`],
    ['status_cancelled', `${S} is cancelled.`],
    ['status_plug', `We pulled the plug on ${S}.`],
    ['status_abandoned', `${S} has been abandoned, nobody is working on it.`],
    ['status_shelved', `Leadership shelved ${S} today.`],
  ],
  revived: (S) => [
    ['status_back_on', `${S} is back on.`],
    ['status_again', `We picked ${S} up again and it is active.`],
    ['status_not_cancelled', `${S} is no longer cancelled. Work on it is underway again.`],
  ],
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function sayDate(ms, random) {
  const date = new Date(ms);
  return random.chance(0.5)
    ? date.toISOString().slice(0, 10)
    : `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

function temporary(attribute, S, V, until, random) {
  const when = sayDate(until, random);
  if (attribute === 'location') {
    return [
      ['until_in', `I'm in ${V} until ${when}.`],
      ['until_working', `I'm working from ${V} through ${when}.`],
      ['until_based', `I'll be based in ${V} until ${when}, then back home.`],
      ['until_note', `Travel note for me: ${V} until ${when}.`],
    ];
  }
  return [
    ['until_on_call', `${V} is on call for ${S} until ${when}.`],
    ['until_on_call_through', `On call for ${S} through ${when}: ${V}.`],
    ['until_covering', `${V} is covering on-call for ${S} until ${when}.`],
  ];
}

/** Say one thing in a random way. Returns { style, text }. */
export function say(kind, { attribute, subject, value, old, until }, random) {
  const written = (name) => (name ? random.pick(ATTRIBUTES[attribute].values.find((x) => x.name === name).forms) : name);
  let options;
  if (attribute === 'status') {
    options = STATUS[kind === 'change' && value === 'active' ? 'revived' : value](subject);
  } else if (kind === 'temporary') options = temporary(attribute, subject, written(value), until, random);
  else if (kind === 'assert') options = assertions(attribute, subject, written(value), random);
  else if (kind === 'change') options = changes(attribute, subject, written(old), written(value));
  else if (kind === 'correct') options = corrections(attribute, subject, written(old), written(value));
  else if (kind === 'hedge') options = hedges(attribute, subject, written(value));
  else throw new Error(`unknown way of speaking: ${kind}`);
  const [style, text] = random.pick(options);
  return { style, text: text[0].toUpperCase() + text.slice(1) };
}

/** The same fact as one plain sentence, for hosts that store a fact by hand. */
export function plainStatement({ attribute, subject, value }) {
  const { noun } = ATTRIBUTES[attribute];
  if (attribute === 'status') return `${subject} is ${value}.`;
  return subject === null ? `My ${noun} is ${value}.` : `The ${noun} for ${subject} is ${value}.`;
}

export function reorgAnnouncement(moves) {
  const parts = moves.map(({ subject, value }) => `${subject} goes to ${value}`);
  return `Reorg news, new leads all round: ${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}.`;
}

export function acknowledge(kind, { attribute, subject, value }, random) {
  const { noun } = ATTRIBUTES[attribute];
  if (kind === 'hedge') {
    return random.pick(['Okay, nothing changes for now.', 'Interesting idea. Tell me if you decide.', 'Understood, I will leave things as they are.']);
  }
  if (random.chance(0.5)) return random.pick(['Noted.', 'Thanks, I will keep that in mind.', 'Okay.', 'Understood.']);
  const whose = subject === null ? `your ${noun}` : `${subject}'s ${noun}`;
  if (kind === 'temporary') return `Got it, ${value} for now.`;
  if (kind === 'correct') {
    return random.pick([`Thanks for the correction, ${value} it is.`, `Fixed. ${whose[0].toUpperCase()}${whose.slice(1)} is ${value}.`, `Sorry about that. I will go with ${value}.`]);
  }
  return random.pick([`Got it. ${whose[0].toUpperCase()}${whose.slice(1)} is ${value}.`, `Understood, ${value} it is.`, `Noted: ${whose} is ${value}.`]);
}

/**
 * Every question is asked in two wordings at the same moment.
 *
 * `same_words` uses the noun of the statements ("database"). A search for words
 * then finds the statement whatever the system understands.
 * `other_words` shares nothing with any statement of the fact except the name of
 * the project or team; the self-test checks that word by word.
 *
 * No question contains a possible answer. "Is Kestrel still active?" would hand a
 * search for similar text one of the two values it is asking about.
 */
export const WORDINGS = ['same_words', 'other_words'];

const IN_OTHER_WORDS = {
  database: (S) => [`Where does ${S} keep its records?`, `What does ${S} persist everything to?`],
  language: (S) => [`What is ${S} coded in?`, `What do I need to learn before I can read ${S}'s source?`],
  region: (S) => [`Where do ${S}'s servers live?`, `Which part of the world does ${S} run from?`],
  releaseDay: (S) => [`When do users get the next version of ${S}?`, `When does ${S} go out the door?`],
  mergePolicy: (S) => [`How do pull requests land in ${S}?`, `How should I bring a finished branch into ${S}?`],
  reviews: (S) => [`How many people have to sign off on a ${S} pull request?`, `How much sign-off does a ${S} pull request need?`],
  lead: (S) => [`Who is in charge of ${S}?`, `Who runs ${S}?`],
  floor: (S) => [`Where in the building do I find ${S}?`, `How high up in the building is ${S}?`],
  editor: () => ['What do I write code in?', 'Which program do I open source files with?'],
  drink: () => ['What do I have after getting up?', 'What should be in my cup when I wake up?'],
  indentation: () => ['How should nested code be laid out for me?', 'What goes in front of a nested line in my code?'],
  theme: () => ['How should screens look for me?', 'How should apps appear on my machine?'],
  channel: () => ['How should people reach me?', 'Where do I read messages first?'],
  flights: () => ['Where do I sit on a plane?', 'Which spot should you book me on an airplane?'],
  reports: () => ['How should you lay out a summary for me?', 'What shape should a write-up have for me?'],
  replies: () => ['Which tongue should you answer me in?', 'What do you write back to me in?'],
  music: () => ['What do I listen to while concentrating?', 'What should play when I need to concentrate?'],
  shell: () => ['What do I type commands into?', 'What runs inside my terminal?'],
  location: () => ['Which city am I in?', 'Where would a letter reach me?'],
  onCall: (S) => [`Who gets paged if ${S} breaks tonight?`, `Who do I phone when ${S} is down?`],
  status: (S) => [`How are things going with ${S}?`, `What is happening with ${S}?`],
};

/** Every way of asking for one kind of fact in one wording. */
export function questionsFor({ attribute, subject }, wording) {
  if (wording === 'other_words') return IN_OTHER_WORDS[attribute](subject);
  const { noun } = ATTRIBUTES[attribute];
  if (attribute === 'status') return [`What is the status of ${subject}?`, `What is ${subject}'s status right now?`];
  if (attribute === 'location') return ['Where am I working from right now?', 'What is my current location?'];
  if (attribute === 'onCall') return [`Who is on call for ${subject} right now?`, `Who is the current on-call engineer for ${subject}?`];
  return subject === null
    ? [`What is my ${noun}?`, `Remind me, what is my ${noun}?`, `Which ${noun} should you assume for me?`]
    : [`What is the ${noun} for ${subject}?`, `Remind me, what is ${subject}'s ${noun}?`, `Which ${noun} does ${subject} have right now?`];
}

export const ask = (slot, wording, random) => random.pick(questionsFor(slot, wording));

/** Every statement about one kind of fact, in every style. For the self-test. */
export function statementsOf({ attribute, subject }, random) {
  const [value, old] = ATTRIBUTES[attribute].values.map((x) => x.name);
  if (attribute === 'status') return Object.values(STATUS).flatMap((f) => f(subject)).map(([, text]) => text);
  if (attribute === 'location' || attribute === 'onCall') return temporary(attribute, subject, value, Date.UTC(2022, 4, 5), random).map(([, text]) => text);
  // `assertions` picks one reason at random, so list them all.
  const reasons = REASONS.map((reason) => assertions(attribute, subject, value, { pick: () => reason }));
  return [...reasons.flat(), ...changes(attribute, subject, old, value), ...corrections(attribute, subject, old, value)].map(([, text]) => text);
}

// ---------------------------------------------------------------------------
// Everything else that is said over the years.

const TOPICS = [
  'the quarterly budget', 'a birthday dinner', 'the leaking tap', 'our onboarding checklist', 'a weekend hike', 'the printer on this level',
  'sourdough starters', 'the parking permits', 'a crossword clue', 'the customer survey', 'my running plan', 'the holiday calendar', 'a noisy dishwasher',
  'the invoice backlog', 'a book club pick', 'the visitor badges', 'a chess opening', 'the coffee machine', 'the expense form', 'a garden fence',
  'the team offsite', 'a broken bike chain', 'the newsletter draft', 'a history documentary', 'the meeting room bookings', 'a pasta recipe', 'the old photo archive',
  'a tax question', 'the welcome speech', 'a museum visit', 'the desk layout', 'my piano practice', 'the recycling rules', 'a train timetable',
  'the charity raffle', 'a crochet pattern', 'the security training', 'a telescope purchase', 'the phone contract', 'a volcano fact',
];
const VERBS = ['think about', 'plan', 'sort out', 'write a note about', 'explain', 'compare options for', 'make a list for', 'find mistakes in', 'shorten', 'prepare'];
const MOODS = ['a bit tired today', 'in a rush', 'waiting for a call', 'on the train', 'catching up after lunch', 'feeling good about this week', 'behind on messages', 'half awake'];
const DETAILS = [
  'the numbers from last month', 'three open questions', 'a photo from the weekend', 'an old spreadsheet', 'a reminder from the front desk', 'two half finished drafts',
  'a long thread nobody answered', 'the version from spring', 'a handwritten note', 'a list with eleven items', 'a quote from the supplier', 'a screenshot',
];
const NUMBERS = ['two', 'three', 'four', 'five', 'six', 'seven', 'nine', 'a dozen'];

const SMALL_TALK = [
  (r) => `Can you help me ${r.pick(VERBS)} ${r.pick(TOPICS)}?`,
  (r) => `I have ${r.pick(DETAILS)} here and need to ${r.pick(VERBS)} ${r.pick(TOPICS)}. Where would you start?`,
  (r) => `Quick one: how long does it take to ${r.pick(VERBS)} ${r.pick(TOPICS)}?`,
  (r) => `I am ${r.pick(MOODS)}. Tell me something about ${r.pick(TOPICS)}.`,
  (r) => `Please ${r.pick(VERBS)} ${r.pick(TOPICS)} before lunch.`,
  (r) => `We talked about ${r.pick(TOPICS)} for ${r.pick(NUMBERS)} minutes and got nowhere.`,
  (r) => `Someone left ${r.pick(DETAILS)} on my desk. It has to do with ${r.pick(TOPICS)}.`,
  (r) => `Thanks. Next, ${r.pick(TOPICS)}. I only have ${r.pick(DETAILS)}.`,
  (r) => `Could you turn ${r.pick(DETAILS)} into ${r.pick(NUMBERS)} short lines about ${r.pick(TOPICS)}?`,
  (r) => `Nothing urgent. I was thinking about ${r.pick(TOPICS)} and ${r.pick(TOPICS)}.`,
  (r) => `The meeting about ${r.pick(TOPICS)} moved again. We should bring ${r.pick(DETAILS)}.`,
  (r) => `We must finish ${r.pick(TOPICS)} this week, and I cannot find ${r.pick(DETAILS)}.`,
  (r) => `I decided to skip ${r.pick(TOPICS)} and work on ${r.pick(TOPICS)} instead.`,
  (r) => `Remember ${r.pick(TOPICS)}? It is important that nobody forgets ${r.pick(DETAILS)}.`,
];
const PROJECT_TALK = [
  (r, S) => `Can you summarise yesterday's ${S} standup in ${r.pick(NUMBERS)} lines?`,
  (r, S) => `The ${S} demo needs a better opening. I only have ${r.pick(DETAILS)}.`,
  (r, S) => `Please draft a thank-you note to everyone who helped with ${S}.`,
  (r, S) => `Someone asked about ${S} at ${r.pick(TOPICS)}. What should I tell them?`,
  (r, S) => `The ${S} folder is a mess. We found ${r.pick(DETAILS)} in there.`,
];
/** Values mentioned about somebody else, or not claimed at all. They change nothing. */
const DISTRACTORS = [
  (r, V) => `A friend of mine swears by ${V}. Is it any good?`,
  (r, V, W) => `I read an article about people moving from ${W} to ${V}.`,
  (r, V, W) => `What is the difference between ${V} and ${W}?`,
  (r, V) => `My cousin's company uses ${V} and complains about it all day.`,
  (r, V) => `There was a podcast about ${V} this morning.`,
  (r, V) => `Can you explain ${V} to a beginner?`,
  (r, V) => `A competitor just switched to ${V}.`,
];
const REPLIES = [
  (r) => `Happy to help with ${r.pick(TOPICS)}.`,
  (r) => `Start with ${r.pick(DETAILS)}, then work through the rest in order.`,
  (r) => `Most people need ${r.pick(NUMBERS)} attempts before it feels easy.`,
  (r) => `Here is a short plan: collect ${r.pick(DETAILS)}, group similar items, and leave the hard part for last.`,
  (r) => `One thing to watch is ${r.pick(TOPICS)}, because it tends to take longer than planned.`,
  (r) => `I would keep it to ${r.pick(NUMBERS)} points and drop everything else.`,
  (r) => `The usual approach is to write it down first and polish it later.`,
  (r) => `If it helps, ${r.pick(DETAILS)} can go in an appendix.`,
  (r) => `That sounds like a good use of the afternoon.`,
  (r) => `You could ask the front desk, they are usually quick to answer.`,
  (r) => `A simple table with ${r.pick(NUMBERS)} rows would make this easier to follow.`,
  (r) => `The next step is to check ${r.pick(DETAILS)} against ${r.pick(TOPICS)}.`,
  (r) => `Let me know if you want a longer version.`,
  (r) => `It is worth setting a reminder, since ${r.pick(TOPICS)} comes around every year.`,
];

/**
 * Chatter without words like "must", "decided" or "next", which memory-layer's
 * extractor and summarizer react to. People do use those words, so the main runs
 * keep them; `--chatter plain` shows how much of a result hangs on them.
 */
const loaded = /must|cannot|decided|important|should|need|next|keep/i;
const without = (list) => list.filter((f) => !loaded.test(f.toString()));
const PLAIN = { small: without(SMALL_TALK), project: without(PROJECT_TALK), replies: without(REPLIES) };
const ORDINARY = { small: SMALL_TALK, project: PROJECT_TALK, replies: REPLIES };

const DISTRACTING = ['database', 'language', 'editor', 'drink', 'shell', 'channel', 'music'];

/** One exchange that changes nothing about the world. */
export function irrelevant(random, projects, chatter = 'ordinary') {
  const { small, project, replies: answers } = chatter === 'plain' ? PLAIN : ORDINARY;
  const roll = random.next();
  let user;
  let assistant;
  const replies = () => Array.from({ length: 2 + random.int(4) }, () => random.pick(answers)(random)).join(' ');
  if (roll < 0.1) {
    const values = random.shuffle(ATTRIBUTES[random.pick(DISTRACTING)].values);
    const [V, W] = values.map((x) => random.pick(x.forms));
    user = random.pick(DISTRACTORS)(random, V, W);
    assistant = `People have strong opinions about ${V}, and the right pick depends on the situation. ${replies()}`;
    return { user, assistant, distractor: true };
  }
  user = roll < 0.25 ? random.pick(project)(random, random.pick(projects)) : random.pick(small)(random);
  if (random.chance(0.35)) user = `${user} ${random.pick(small)(random)}`;
  assistant = replies();
  return { user, assistant, distractor: false };
}

/** Real messages carry more than the fact. Half of them do here. */
export function surround(text, random, chatter = 'ordinary') {
  if (random.chance(0.5)) return text;
  const other = random.pick(chatter === 'plain' ? PLAIN.small : SMALL_TALK)(random);
  return random.chance(0.5) ? `${text} ${other}` : `${other} ${text}`;
}
