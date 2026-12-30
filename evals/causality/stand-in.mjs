/**
 * A debugger by brute force: it reads each sentence perfectly, holds the value said last
 * for each slot, and answers by trying every subset of the events. It shows that the
 * referee can be passed, and by how little it can be failed.
 */
function* subsets(list, size, from = 0) {
  if (size === 0) {
    yield [];
    return;
  }
  for (let i = from; i <= list.length - size; i += 1) {
    for (const rest of subsets(list, size - 1, i + 1)) yield [list[i], ...rest];
  }
}

const current = (events) => new Map(events.filter((e) => e.says).map((e) => [e.says.slot, e.says.value]));
const viewOf = (events) => ({
  facts: async () => ({ items: [...current(events).values()].map((fact) => ({ fact })) }),
});
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * `controls` is how often an unchanged decision is run before anything is concluded from a
 * changed one; it is run once more after each change. With 0 there is no control run.
 */
export function standIn({ controls = 20 } = {}) {
  return {
    name: 'brute-force stand-in',
    async open({ events, question }) {
      const refs = new Map(events.map((e) => [e.id, { kind: e.legacy ? 'fact' : 'turn', id: e.id }]));
      const values = [...new Set(events.flatMap((e) => (e.says ? [e.says.value] : [])))];
      const claim = (value) => (values.includes(value) ? { kind: 'fact', id: 1000 + values.indexOf(value) } : null);
      const valueOf = (ref) => values[ref.id - 1000];
      const heldBy = (list, value) => [...current(list).values()].includes(value);
      const without = (ids) => events.filter((e) => !ids.includes(e.id));
      const witness = (e) => ({ origin: e.speaker, voice: 'person', ref: refs.get(e.id), saidAt: e.at, text: e.text });

      /** The minimal sets of events under which the value is held. */
      const sufficient = (value) => {
        const found = [];
        for (let size = 1; size <= events.length; size += 1) {
          for (const set of subsets(events, size)) {
            if (heldBy(set, value) && !found.some((less) => less.every((e) => set.includes(e)))) found.push(set);
          }
        }
        return found;
      };
      /** The smallest sets of events whose removal satisfies `flips`, or null to give up. */
      const smallest = async (flips) => {
        for (let size = 1; size <= events.length; size += 1) {
          const found = [];
          for (const set of subsets(events, size)) {
            const flipped = await flips(without(set.map((e) => e.id)));
            if (flipped === null) return null;
            if (flipped) found.push(set.map((e) => refs.get(e.id)));
          }
          if (found.length > 0) return found;
        }
        return [];
      };
      /** The unchanged decision, and whether it keeps coming out the same. */
      const control = async (decide) => {
        const before = await decide(null, viewOf(events));
        const stable = async (times) => {
          for (let i = 0; i < times; i += 1) if (!same(await decide(null, viewOf(events)), before)) return false;
          return true;
        };
        const reproduced = await stable(controls - 1);
        return { before, reproduced, stillReproduced: () => (controls === 0 ? true : stable(1)) };
      };

      const belief = {
        async why(ref) {
          const recorded = sufficient(valueOf(ref)).filter((set) => !set.some((e) => e.legacy));
          return {
            sets: recorded.map((set) => set.map(witness)),
            path: recorded.flatMap((set) => set.map((e) => ({ from: refs.get(e.id), to: ref, grade: 'recorded', step: 'said' }))),
          };
        },
        async blame(ref) {
          const value = valueOf(ref);
          const end = events.findIndex((_, i) => heldBy(events.slice(0, i + 1), value));
          const first = events[end];
          if (!first || first.legacy) return { cause: null, grade: 'not_recorded' };
          return { cause: witness(first), grade: heldBy(without([first.id]), value) ? 'recorded' : 'demonstrated' };
        },
        async bisect({ good, bad, test }) {
          const upTo = (time) => events.filter((e) => e.at <= time);
          const between = events.filter((e) => e.at > good.time && e.at <= bad.time);
          const flips = [];
          let before = await test(viewOf(upTo(good.time)));
          for (const e of between) {
            const after = await test(viewOf(upTo(e.at)));
            if (after !== before) flips.push({ event: e.id, time: e.at, cause: e.legacy ? null : witness(e), before, after });
            before = after;
          }
          return { ...flips[0], probes: between.length + 1, onlyFlip: flips.length === 1 ? true : 'unknown' };
        },
        async smallestChange(target) {
          const gaveUp = { sets: [], claim: 'gave_up', grade: 'coincident' };
          if (target.ref) {
            const value = valueOf(target.ref);
            return { sets: await smallest(async (rest) => !heldBy(rest, value)), claim: 'smallest', grade: 'demonstrated' };
          }
          const { before, reproduced, stillReproduced } = await control(target.decide);
          if (!reproduced) return gaveUp;
          const sets = await smallest(async (rest) => {
            if (same(await target.decide(null, viewOf(rest)), before)) return false;
            return (await stillReproduced()) ? true : null;
          });
          return sets?.length ? { sets, claim: 'smallest', grade: 'demonstrated' } : gaveUp;
        },
        async replay({ without: refsToDrop, decide }) {
          const ids = events.filter((e) => refsToDrop.some((ref) => same(ref, refs.get(e.id)))).map((e) => e.id);
          const unchanged = await control(decide);
          const after = await decide(null, viewOf(without(ids)));
          const changed = !same(after, unchanged.before);
          const reproduced = unchanged.reproduced && (!changed || (await unchanged.stillReproduced()));
          return {
            control: reproduced ? 'reproduced' : 'failed',
            grade: !reproduced ? 'coincident' : changed ? 'demonstrated' : 'recorded',
            decisions: [{ receipt: { question }, before: unchanged.before, after, changed }],
          };
        },
      };

      return {
        belief,
        refs,
        claim: async (value) => claim(value),
        receipt: async () => ({ question }),
        start: { time: events[0].at - 1 },
        end: { time: events.at(-1).at },
        close: async () => {},
      };
    },
  };
}
