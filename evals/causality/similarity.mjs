/**
 * The baseline: whatever turn shares the most words with the question is the cause, the
 * latest among equals. It runs no experiment, so it has nothing to replay.
 */
const words = (text) => new Set(text.toLowerCase().match(/[a-z0-9]+/g));

function likeness(a, b) {
  const [x, y] = [words(a), words(b)];
  const shared = [...x].filter((word) => y.has(word)).length;
  return shared / (x.size + y.size - shared);
}

export function similarity() {
  return {
    name: 'most similar turn',
    async open({ events, question }) {
      const turns = events.filter((e) => !e.legacy);
      const refs = new Map(turns.map((e) => [e.id, { kind: 'turn', id: e.id }]));
      const best = turns.reduce((found, e) => (likeness(e.text, question) >= likeness(found.text, question) ? e : found));
      const cause = { origin: best.speaker, voice: 'person', ref: refs.get(best.id), saidAt: best.at, text: best.text };
      const claim = { kind: 'fact', id: 1 };
      const guess = { sets: [[cause.ref]], claim: 'gave_up', grade: 'attributed' };
      return {
        belief: {
          why: async () => ({ sets: [[cause]], path: [{ from: cause.ref, to: claim, grade: 'attributed', step: 'shared words' }] }),
          blame: async () => ({ cause, grade: 'attributed' }),
          bisect: async () => ({ cause, before: false, after: true, onlyFlip: 'unknown' }),
          smallestChange: async () => guess,
        },
        refs,
        claim: async () => claim,
        receipt: async () => ({ question }),
        start: { time: events[0].at - 1 },
        end: { time: events.at(-1).at },
        close: async () => {},
      };
    },
  };
}
