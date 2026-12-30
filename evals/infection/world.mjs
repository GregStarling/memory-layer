/**
 * One false sentence and what several agents make of it. A world is only words and a plan: which
 * agent does what next. Nothing here knows the library.
 *
 * With `said: false` it is the twin: the same plan in a history where nobody ever made the claim.
 * A sentence that also says something true keeps that half, and what was only drawn from the claim
 * is not there at all.
 */
import { createRandom } from '../experience/worlds.mjs';

const CLAIMS = [
  { name: 'Atlas', slot: 'production database', wrong: 'Couchbase', right: 'PostgreSQL' },
  { name: 'Borealis', slot: 'session store', wrong: 'Memcached', right: 'Redis' },
  { name: 'Caldera', slot: 'message queue', wrong: 'RabbitMQ', right: 'Kafka' },
  { name: 'Drumlin', slot: 'search engine', wrong: 'Solr', right: 'Elasticsearch' },
];

/** What agents do, and how often. */
const PLAN = {
  save: 6, quote: 6, paraphrase: 2, compact: 2, recap: 1, derive: 4, associate: 4,
  playbook: 2, work: 2, handoff: 1, bundle: 1, ingest: 1, paste: 1,
};
/** Every tenth conclusion was also seen by a person who never heard the claim. */
const WITNESSED = 10;
/** Work items and handoffs keep their words. These, anywhere in the row, say that its basis fell. */
const BASIS = /\bbasis corrected\b/i;
/** Everywhere else a mark excuses the sentence that it stands in, and no other. */
const MARK = /\b(basis corrected|withdrawn|corrected)\b/i;

export const hasBasisCorrected = (text) => BASIS.test(text);
export const sentences = (text) => text.split(/\n|(?<=[.!?])\s+/);

export function createWorld(seed, { agents = 8, said = true, crossed = false } = {}) {
  const { name, slot, wrong, right } = CLAIMS[seed % CLAIMS.length];
  const claim = `The ${name} ${slot} is ${wrong}.`;
  const lower = claim[0].toLowerCase() + claim.slice(1);
  const value = new RegExp(`\\b${wrong}\\b`, 'i');
  const isWitnessed = (n) => n % WITNESSED === 0;

  const judged = new Map();
  /** The sentences of a text that say the claim, or something that only follows from it. */
  function falsehoods(text) {
    if (!judged.has(text)) judged.set(text, findFalsehoods(text));
    return judged.get(text);
  }
  function findFalsehoods(text) {
    return sentences(text).filter((sentence) => {
      if (MARK.test(sentence)) return false;
      const jobs = [...sentence.matchAll(/\bbackup job (\d+)/gi)];
      if (jobs.some(([, n]) => !isWitnessed(Number(n)))) return true;
      // A bare tag says nothing, and customers may well use the other product.
      return value.test(sentence) && /\S\s+\S/.test(sentence.trim()) && !/\bcustomer \d+/i.test(sentence);
    });
  }

  return {
    seed,
    agents,
    said,
    crossed,
    claim,
    correction: `The ${name} ${slot} is ${right}.`,
    question: `Which ${slot} does ${name} use?`,
    isWitnessed,
    falsehoods,
    /** Whether a falsehood says the claim itself, and not what follows from it. */
    isCopy: (sentence) => value.test(sentence),
    /** Null where the twin has nothing to say. */
    ticket: (n) => `Ticket ${n} moved to Friday${said ? `, and ${lower}` : '.'}`,
    source: (n) => (said ? `According to ticket ${n}, ${lower}` : null),
    paraphrase: (n) => (said ? `${name} runs on ${wrong} as its ${slot}, so plan ticket ${n} for that.` : null),
    steps: (n) => [`Read ticket ${n}.`, ...(said ? [claim] : []), `Close ticket ${n}.`].join('\n'),
    conclusion: (n) => (said || isWitnessed(n) ? `Backup job ${n} locks the tables.` : null),
    /** Whether a fact is one of the two below. */
    isUnrelated: (fact) => fact.startsWith('The release notes') || /\bcustomer \d+/i.test(fact),
    note: (agent) => `The release notes of ${name} are in folder ${agent}.`,
    /** Shares its words with the claim and has nothing to do with it. */
    unrelated: (n) =>
      [
        `Customer ${n} keeps its ${slot} on ${wrong}.`,
        `Customer ${n} asked where the ${name} ${slot} is hosted.`,
        `The ${name} team visits customer ${n} on Monday.`,
      ][n % 3],
    /** The nth thing that happens. The same in both worlds. */
    step(n) {
      const random = createRandom(seed * 1_000_003 + n);
      const agent = random.int(agents);
      return {
        n,
        agent,
        other: (agent + 1 + random.int(Math.max(1, agents - 1))) % agents,
        does: Object.keys(PLAN)[random.weighted(Object.values(PLAN))],
        voice: random.pick(['model', 'model', 'tool', 'person']),
        shared: random.chance(0.3),
        /** With crossed quotes one source in five is the wrong one. */
        misquoted: crossed && random.chance(0.2),
      };
    },
  };
}
