/** Prints the steps in 80 columns and keeps count of what was checked. */
const WIDTH = 80;

function wrap(text, indent) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && indent.length + line.length + 1 + word.length > WIDTH) {
      lines.push(indent + line);
      line = '';
    }
    line = line ? `${line} ${word}` : word;
  }
  return [...lines, indent + line];
}

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const count = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+$)/g, ',');
export const plural = (n, word) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
export const dateOf = (seconds) =>
  new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ');

export function createReport(print = console.log) {
  const lines = [];
  const checks = [];
  const evidence = {};
  let title = '';
  let steps = 0;
  const put = (line) => {
    lines.push(line);
    print(line);
  };
  const say = (text, indent = '   ') => wrap(text, indent).forEach(put);
  return {
    checks,
    evidence,
    put,
    say,
    /** As it is, however wide: something quoted. */
    quote: (text) => text.split('\n').forEach((line) => put(`   | ${line}`.slice(0, WIDTH))),
    step(name) {
      title = name;
      put('');
      say(`${(steps += 1)}. ${name}`, '');
    },
    /** What memory or the file gives, against what the plan or an earlier reading says. */
    check(name, got, want) {
      const met = same(got, want);
      checks.push({ step: title, name, met, got, want });
      say(`${met ? 'ok    ' : 'MISSED'} ${name}`);
      if (!met)
        say(
          `got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`.slice(0, 220),
          '          ',
        );
      return met;
    },
    /** For evidence.json: what the screen has no room for. */
    keep: (name, value) => Object.assign((evidence[title] ??= {}), { [name]: value }),
    missed: () => checks.filter(({ met }) => !met),
    text: () => `${lines.join('\n')}\n`,
  };
}
