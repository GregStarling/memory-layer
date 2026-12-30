/**
 * Simulated time.
 *
 * memory-layer 5.1.0 has no clock option: it reads `Date.now()` and `new Date()`
 * in about forty places. The least invasive way to run years in seconds is to
 * replace the global `Date` for this process, so nothing in the library changes
 * and every read, including the ones inside ranking and maintenance, sees the
 * same simulated moment. Only a process that does nothing else may do this.
 *
 * SQL column defaults (`unixepoch()`) would still use real time. The tables this
 * evaluation touches are always written with an explicit time; `assertNoRealTime`
 * checks that after every life.
 */
const RealDate = globalThis.Date;
let now = null;

class SimulatedDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(now ?? RealDate.now());
    else super(...args);
  }

  static now() {
    return now ?? RealDate.now();
  }
}

export function startClock(ms) {
  now = ms;
  globalThis.Date = SimulatedDate;
}

/** Time only moves forward. */
export function moveTo(ms) {
  if (ms < now) throw new Error(`clock moved backwards: ${ms} < ${now}`);
  now = ms;
}

export function stopClock() {
  now = null;
  globalThis.Date = RealDate;
}

export const realNow = () => RealDate.now();

/** Every stored time must lie inside the life. `rows` are records with `created_at` in seconds. */
export function assertNoRealTime(rows, from, to) {
  for (const row of rows) {
    if (row.created_at < Math.floor(from / 1000) || row.created_at > Math.ceil(to / 1000)) {
      throw new Error(`a record carries real time instead of simulated time: ${JSON.stringify(row).slice(0, 200)}`);
    }
  }
}
