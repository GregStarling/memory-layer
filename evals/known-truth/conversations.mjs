/** Sentences whose meaning is known, and every conversation of one to three of them. */
export const FRAMES = {
  seats: {
    values: ['window', 'aisle'],
    yes: (value) => `The user prefers ${value} seats.`,
    no: (value) => `The user never prefers ${value} seats.`,
  },
  editors: {
    values: ['vim', 'emacs'],
    yes: (value) => `The user prefers ${value}.`,
    no: (value) => `The user never prefers ${value}.`,
  },
  databases: {
    values: ['mysql', 'postgres'],
    yes: (value) => `The system must use ${value}.`,
    no: (value) => `The system must not use ${value}.`,
  },
};

/** Yields `{ frame, turns }`, a turn being `{ role, value, polarity, text }`. */
export function* conversations(maxTurns = 3) {
  for (const [frame, { values, ...say }] of Object.entries(FRAMES)) {
    const sentences = ['user', 'assistant'].flatMap((role) =>
      values.flatMap((value) => ['yes', 'no'].map((polarity) => ({ role, value, polarity, text: say[polarity](value) }))),
    );
    yield* extend(frame, sentences, [], maxTurns);
  }
}

function* extend(frame, sentences, turns, left) {
  if (!left) return;
  for (const sentence of sentences) {
    const longer = [...turns, sentence];
    yield { frame, turns: longer };
    yield* extend(frame, sentences, longer, left - 1);
  }
}
