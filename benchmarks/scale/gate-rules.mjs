// The verdict of gate.mjs on two sets of counts, apart from the run that measures them.

/**
 * How far a count may rise above the recorded one. Counts repeat exactly, so this is room for a
 * trivial change only, the same for large and small operations: the cheapest walk of the 1,000
 * facts is about 3,000 steps, and no operation may start a full scan.
 */
export const ALLOWED = { statements: 5, rows: 20, scanned: 0, steps: 500 };

const sound = (status) => status === 'ok' || status === 'not_available';

/** Operations that broke. They fail the gate and cannot be recorded. */
export const unsound = (counts) => Object.entries(counts).filter(([, now]) => !sound(now.status)).map(([op, now]) => `${op}: ${now.status}`);

export function judge(recorded, counts) {
  const failures = unsound(counts);
  const notes = [];
  const ungated = [];
  let gated = 0;
  for (const op of new Set([...Object.keys(recorded), ...Object.keys(counts)])) {
    const before = recorded[op];
    const now = counts[op] ?? { status: 'absent' };
    if (before?.status !== 'ok') {
      ungated.push(op);
      if (now.status === 'ok') notes.push(`${op} is not gated yet: run with --record`);
    } else if (now.status !== 'ok') {
      // A broken one is already listed.
      if (!counts[op] || sound(now.status)) failures.push(`${op}: was ok, now ${now.status}`);
    } else {
      gated += 1;
      for (const [key, allowed] of Object.entries(ALLOWED)) {
        const change = `${op}: ${key} ${before[key]} -> ${now[key]}`;
        if (now[key] > before[key] + allowed) failures.push(`${change} (limit ${before[key] + allowed})`);
        else if (now[key] < before[key] - allowed) notes.push(`${change}, below the record; --record keeps the gain`);
      }
    }
  }
  return { failures, notes, gated, ungated };
}
