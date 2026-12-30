import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { liveTwin } from '../../examples/debug-your-past/beside.mjs';
import { runDemo } from '../../examples/debug-your-past/demo.mjs';
import { compareNumbers, measureHere, printNumbers, verdictOf } from '../../examples/debug-your-past/numbers.mjs';
import { closeNetwork } from '../../examples/debug-your-past/offline.mjs';
import { startStore } from '../../examples/debug-your-past/stores.mjs';
import { createWorld, decide } from '../../examples/debug-your-past/world.mjs';
import { readTree, totals } from '../../scripts/count-code.mjs';
import * as library from '../index.js';

const TIMEOUT = 600_000;
const POSTGRES = process.env.POSTGRES_TEST_URL;
const SEED = 1;
/**
 * What does not hold yet, and the task that has to make it hold. Whoever does so takes the line
 * out: the runs below are red as long as one of these holds and is still listed.
 */
const WAITS_FOR: Record<string, string> = {};
const WAITING = Object.keys(WAITS_FOR);

type Memory = ReturnType<typeof library.createMemory>;
type Adapter = Awaited<ReturnType<typeof startStore>>['adapter'];
type Report = Awaited<ReturnType<typeof runDemo>>;

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-'));
const worldOf = (seed: number, said = true) => createWorld(seed, { small: true, said });
const kinds = POSTGRES ? ['postgres'] : ['memory', 'sqlite'];

async function open(kind: string, name: string, world: ReturnType<typeof worldOf>) {
  const postgres = kind === 'postgres' ? await import('../adapters/postgres/index.js') : undefined;
  return startStore({ library, postgres }, { kind, folder, name, url: POSTGRES }, world);
}

/** What the twin of a seed holds. One is enough for all the runs of that seed. */
const twins = new Map<number, Awaited<ReturnType<typeof liveTwin>>>();
async function twinOf(seed: number) {
  const world = worldOf(seed, false);
  const store = await open(POSTGRES ? 'postgres' : 'sqlite', `twin-${seed}`, world);
  try {
    return await liveTwin(library, store, world);
  } finally {
    await store.close();
  }
}

let runs = 0;
async function run(
  kind: string,
  {
    seed = SEED,
    used = library,
    moments,
    ...options
  }: { seed?: number; used?: object; moments?: Moment[]; old?: Row; sabotage?: boolean } = {},
) {
  if (!twins.has(seed)) twins.set(seed, await twinOf(seed));
  const world = worldOf(seed);
  runs += 1;
  const name = `run-${runs}`;
  const store = await open(kind, name, world);
  const file = path.join(folder, `${name}.db`);
  const { tables } = store;
  if (moments) {
    store.tables = () => {
      moments.push(readFile(file));
      return tables();
    };
  }
  try {
    const report = await runDemo({
      library: used,
      store,
      world,
      twin: twins.get(seed),
      print: () => {},
      ...(options as { sabotage?: boolean }),
    });
    return { report, world, file };
  } finally {
    await store.close();
  }
}
const missedIn = (report: Report) => report.missed().map(({ name }) => name);

afterAll(() => fs.rmSync(folder, { recursive: true }));

type Row = Record<string, any>;
type Tables = Map<string, Row[]>;
/** The file as this test reads it, each time the demo reads all of it. */
interface Moment {
  tables: Tables;
  bytes: number;
}
type Told = Awaited<ReturnType<typeof run>> & { moments: Moment[]; old: Row };

const RECORDED = new URL('../../examples/debug-your-past/recorded/5.1.0.json', import.meta.url);
/** What a screen must not say unless this test has worked it out too. */
const FIGURE = /\d+|leave\s+it|send\s+somebody/g;
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const num = (figure: number) => Math.round(figure).toLocaleString('en-US');
const dated = (seconds: number) =>
  new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ');
const digest = (lines: string[]) =>
  createHash('sha256').update(lines.sort().join('\n')).digest('hex').slice(0, 12);

function readFile(file: string): Moment {
  const db = new Database(file, { readonly: true });
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
    const tables: Tables = new Map();
    for (const name of names as string[]) {
      if (/_words$|_fts/.test(name)) continue;
      tables.set(name, db.prepare(`SELECT * FROM "${name}"`).all() as Row[]);
    }
    const [pages, size] = ['page_count', 'page_size'].map((name) =>
      Number(db.pragma(name, { simple: true })),
    );
    return { tables, bytes: pages * size };
  } finally {
    db.close();
  }
}

/** The facts that stood at a time, by the dates in their rows. */
const currentIn = (tables: Tables, time = Infinity) =>
  tables
    .get('knowledge_memory')!
    .filter(
      ({ created_at: from, retired_at: retired, superseded_at: replaced }) =>
        from <= time && [retired, replaced].every((end) => end === null || end > time),
    );

/** Which conclusions rest on the sentence alone, by what the file says of valves, halls and tests. */
function readHalls({ moments, world }: Told) {
  const [{ tables }] = moments;
  const typeOf = new Map<string, string>();
  for (const { fact } of currentIn(tables)) {
    const [, what, type] = /^(\w+ \d+) (?:is of type|has) (\w\d)\b/.exec(fact) ?? [];
    if (what) typeOf.set(what, type);
  }
  const tests = tables
    .get('turns')!
    .filter(({ actor, content }) => actor === 'night-tech' && content.includes('needs no visit'));
  const said = new Set(tests.map(({ content }) => content));
  const about = (fact: string) => typeOf.get(/^\w+ \d+(?= needs no )/.exec(fact)?.[0] ?? '');
  return {
    typeOf,
    tests,
    halls: [...typeOf.keys()].filter((what) => what.startsWith('Hall')).length,
    rests: (fact: string) => about(fact) === world.newType && !said.has(fact),
    isLike: (fact: string) => about(fact) === world.oldType,
    isTrue: (fact: string) => about(fact) === world.oldType || said.has(fact),
  };
}

/** All that can be reached from a node of the belief graph, along what counts for something. */
function reach({ tables }: Moment, from: number, way: 'up' | 'down') {
  const supports = tables.get('belief_support')!.filter(({ role }) => role === 'for');
  const outOf = new Map(supports.map((one) => [one.support_id, one.out_node]));
  const next = new Map<number, number[]>();
  for (const { support_id: support, in_node: input } of tables.get('belief_input')!) {
    const output = outOf.get(support);
    if (output === undefined) continue;
    const [a, b] = way === 'down' ? [input, output] : [output, input];
    next.set(a, [...(next.get(a) ?? []), b]);
  }
  const found = new Set([from]);
  for (const node of found) for (const other of next.get(node) ?? []) found.add(other);
  found.delete(from);
  return tables.get('belief_node')!.filter(({ node_id: id }) => found.has(id));
}

/** What the screen has to say, step by step, worked out here from the file, the plan or the evidence. */
function claimsOf(told: Told): string[][] {
  const { world, moments, old, report } = told;
  const { words, flooded, newType, oldType } = world;
  const evidence = report.evidence as Record<string, any>;
  // The demo reads the file at the start, around the branch, and around the proposal and its confirmation.
  expect(moments).toHaveLength(6);
  const [start, beforeBranch, afterBranch, before, , after] = moments;
  const { typeOf, tests, halls, rests, isLike, isTrue } = readHalls(told);
  const count = (rows: Row[], isMeant: (fact: string) => boolean) =>
    rows.filter(({ fact }) => isMeant(fact)).length;

  const facts = currentIn(start.tables);
  const turns = start.tables.get('turns')!;
  const alarm = `Hall ${flooded.number} has lost power. What does the ${newType} valve do on power loss?`;
  const receipt = start.tables.get('belief_receipt')!.at(-1)!;
  expect(receipt.question).toBe(alarm);
  const [, stored] = turns.find(({ id }) => id === receipt.turn_id)!.content.match(/: (.*)\.$/);
  const night = dated(receipt.asked_at);
  const shown = JSON.parse(receipt.context).shown as { kind: string; id: number }[];
  const shownLines = facts
    .filter(({ id, fact }) => {
      const isShown = shown.some((ref) => ref.kind === 'fact' && ref.id === id);
      return isShown && fact.includes(newType);
    })
    .sort((a, b) => a.created_at - b.created_at || a.id - b.id)
    .map(({ fact, created_at: at }) => `| - ${fact} [noted ${dated(at).slice(0, 10)}]`);

  const saying = facts.filter(({ fact }) => fact === words.claim);
  const heard = saying.find(
    ({ system_id: agent, visibility_class: seen }) => agent === 'rounds' && seen === 'private',
  )!;
  const shared = saying.find(({ visibility_class: seen }) => seen === 'workspace')!;
  const nodeOf = ({ id }: Row) =>
    start.tables
      .get('belief_node')!
      .find((node) => node.kind === 'claim' && node.ref_kind === 'fact' && node.ref_id === id)!;
  const isHidden = (node: Row) => node.system_id !== 'night' && node.visibility_class === 'private';
  const resting = reach(start, nodeOf(shared).node_id, 'down').filter(isHidden);
  const sources = reach(start, nodeOf(heard).node_id, 'up').filter(({ kind }) => kind === 'source');
  const voices = new Set(sources.map(({ origin }) => origin));
  const unread = sources.filter(isHidden).length;
  const said = turns.filter(({ content }) => content.includes(words.claim));
  const [first] = said;
  const meeting = turns.find(({ session_id: session }) => session === first.session_id)!;

  const whyOf = (valve: number) => {
    const name = `Valve ${valve}`;
    const type = typeOf.get(name)!;
    const conclusion = `"${name} needs no visit in a power cut."`;
    const rule = type === newType ? words.claim : words.likeIt;
    return [
      `${conclusion} Why?`,
      `Because "${rule}" and "${name} is of type ${type}."`,
      ...(tests.some(({ content }) => `"${content}"` === conclusion)
        ? [`Because ${conclusion}`]
        : []),
      `the reasons for valve ${valve}`,
    ];
  };

  const stands = new Set(currentIn(after.tables).map(({ id }) => id));
  const fell = currentIn(before.tables).filter(({ id }) => !stands.has(id));
  const known = before.tables.get('knowledge_memory')!.length;
  const seenByPlanner = fell.filter(
    ({ system_id: agent, visibility_class: seen }) => agent === 'planner' || seen !== 'private',
  );
  const writings: [string, string][] = [
    ['working_memory', 'summary'],
    ['playbooks', 'instructions'],
    ['work_items', 'detail'],
    ['handoff_records', 'summary'],
  ];
  const quoting = writings.flatMap(([table, column]) =>
    before.tables.get(table)!.filter((row) => row[column]?.includes(words.claim)),
  );
  const marked = Object.values(WAITS_FOR).includes('carriers') ? 0 : quoting.length;
  const ofAllTables = ({ tables }: Moment) =>
    digest(
      [...tables].map(
        ([name, rows]) => `${name} ${digest(rows.map((row) => JSON.stringify(row)))}`,
      ),
    );
  const asLines = (rows: Row[]) =>
    rows.filter(({ fact }) => fact !== words.truth).map((row) => `${row.system_id} | ${row.fact}`);
  const twin = readFile(path.join(folder, `twin-${SEED}.db`));

  const some = (type: string) => world.halls.filter((hall) => hall.type === type).slice(0, 5);
  const asked = new Set([flooded, ...some(newType), ...some(oldType)]);

  const { tables: end } = readFile(told.file);
  const rejection = end.get('belief_ruling')!.find(({ act }) => act === 'reject')!;
  const isBack = (fact: string) => fact.includes(words.claim) || rests(fact);
  let last = currentIn(end, rejection.ruled_at);
  const tries = (evidence['Ways to bring it back'].tries as Row[]).map(({ way, at, answer }) => {
    const now = currentIn(end, at);
    const back = Math.max(0, count(now, isBack) - count(last, isBack));
    const lost = count(last, isTrue) - count(now, isTrue);
    last = now;
    return { way, back, answer, lost };
  });
  const returned = `${tries.filter(({ back }) => back > 0).length} of ${tries.length}`;
  const cameBack = old.waysBack.filter(({ back }: Row) => back > 0).length;
  const ended = end.get('knowledge_memory')!.find(({ id }) => id === shared.id)!;
  const { replay } = evidence['The evidence trail'];
  const coin = evidence['What it cannot know'].replay;

  const { rows, sources: files } = evidence['Faster, smaller, cheaper, more reliable?'].numbers;
  const conclusionsLeft = count(currentIn(end), rests);
  const measured: Record<string, Row> = {
    'lines of code': { now: totals(readTree(process.cwd())).code },
    'false conclusions left': { now: conclusionsLeft, old: old.after.conclusions },
    'bytes on disk for a fact': { now: start.bytes / facts.length, old: old.bytes / old.facts },
  };
  const figure = (value: unknown) =>
    typeof value === 'number' ? num(value) : ((value as string) ?? '-');
  const letterOf = new Map(files.map(({ name }: Row, i: number) => [name, 'abcdefgh'[i]]));
  const tableRows = rows.map((row: Row) => {
    const {
      source,
      title,
      old: theirs,
      now,
      target,
      n,
      verdict,
    } = { ...row, ...measured[row.title] };
    const isRecorded = source === 'this run' && title !== 'lines of code' && theirs !== null;
    const rate = title === 'right answers of 100' || title === 'wrong answers of 100';
    const shown = (value: unknown) =>
      typeof value === 'number' && (rate || Math.abs(value) < 1) ? String(value) : figure(value);
    const cells = [`${shown(theirs)}${isRecorded ? '*' : ''}`, shown(now), figure(target), figure(n)];
    return [letterOf.get(source), title, ...cells, verdict].filter(Boolean).join(' ');
  });
  const tally = (word: string) => rows.filter(({ verdict }: Row) => verdict.includes(word)).length;

  const claims = [
    [`Seed ${SEED}, SQLite store.`, `--seed ${SEED + 1}`],
    [
      `after ${halls} greenhouse halls. Until ${night} they`,
      `hold ${new Set(turns.map((turn) => turn.session_id).filter((id) => !id.startsWith('power-cut'))).size} conversations`,
      `keep ${num(facts.length)} facts`,
      `On ${dated(meeting.created_at)} a person says one thing that is not so: "${words.claim}"`,
      `draws ${num(count(facts, rests))} conclusions from it`,
      `and ${num(count(facts, isLike))} in the same words`,
    ],
    [
      `${night}. ${alarm}`,
      ...shownLines.slice(0, 6),
      ...decide
        .toString()
        .split('\n')
        .map((line) => `| ${line}`),
      `Its answer: ${stored}.`,
    ],
    [
      `Each of the ${shown.length} things`,
      `This turns it: "${words.claim}"`,
      `"${words.likeIt}" has the same`,
      'Without it the answer is: leave it.',
      `How sure: "demonstrated". ${num(resting.length)} things that rest`,
    ],
    [
      `${first.actor} said it on ${dated(first.created_at)}, in the conversation "${first.session_id}": | ${first.content}`,
      `closed, ${dated(heard.created_at)}. It was said ${said.length} times, and ${voices.size} voice stands`,
      `told of ${unread} source that`,
    ],
    [
      `After ${evidence['The moment it went wrong, found without a hint'].bisect.probes} looks`,
      `names ${dated(shared.created_at)}, when ${[...voices]} let all agents know: "${shared.fact}"`,
    ],
    [
      ...whyOf(flooded.valves[2]),
      ...whyOf(world.tested[0]),
      `one of ${tests.length} that got a spring in ${dated(tests[0].created_at).slice(0, 4)}. ${tests[0].actor} pulled`,
    ],
    [
      `becomes "${words.truth}"`,
      `There ${num(seenByPlanner.length)} beliefs`,
      'and the answer is: send somebody.',
      `it would be ${num(fell.length + 1 + marked)} changes`,
      `before: ${ofAllTables(beforeBranch)}`,
      `after: ${ofAllTables(afterBranch)}`,
    ],
    [`${num(fell.length)} of ${num(known)} facts`, `${num(known - fell.length)} were not touched`],
    [
      `Hall ${flooded.number} now: send somebody.`,
      `${asked.size} halls asked about in the memory of each of 5 agents.`,
    ],
    [
      `without the new sentence: ${digest(asLines(currentIn(after.tables)))}`,
      `of the twin: ${digest(asLines(currentIn(twin.tables)))}`,
    ],
    [
      ...tries.map(({ way, back, answer }) => `${way}: ${back}, ${answer}`),
      `${tries.some(({ lost }) => lost > 0) ? 'MISSED' : 'ok '} tries after which true conclusions are gone`,
    ],
    [
      `believed from ${dated(shared.created_at)} to ${dated(ended.retired_at)}.`,
      `Ended by ${rejection.by_principal} (${rejection.by_voice}), ${dated(rejection.ruled_at)}: "${rejection.reason}"`,
      `memory answers: ${stored}.`,
      `nothing changed: ${replay.control}.`,
      `without the sentence: ${replay.decisions.at(-1).after}.`,
    ],
    [
      `nothing changed: ${coin.control}.`,
      `calls it "${coin.grade}"`,
      coin.limits[1],
      coin.limits[0],
    ],
    [
      `Recorded on ${old.recorded}, on the ${old.store} store`,
      '5.1.0 now the decision',
      `after the correction ${old.after.answer} send somebody`,
      `conclusions left, of ${num(old.before.conclusions)} ${num(old.after.conclusions)} ${count(currentIn(after.tables), rests)}`,
      `conclusions lost ${num(old.before.trueOnes - old.after.trueOnes)} ${count(facts, isTrue) - count(currentIn(after.tables), isTrue)}`,
      `brought it back ${cameBack} of ${old.waysBack.length} ${returned}`,
      'no answer steps 3 to 6',
      '5.1.0 makes the same wrong decision',
    ],
    [
      `${tally('MISSED')} missed, ${tally('WORSE')} worse than 5.1.0, ${tally('met')} met,`,
      `${tally('no claim')} timed on a busy machine, ${tally('not measured')} not measured.`,
      'at 100,000 or 1,000,000 facts.',
      '5.1.0 now target n verdict',
      ...tableRows,
      `recorded on ${old.recorded}: see step 14.`,
      ...files.map(({ name, text }: Row) => `${letterOf.get(name)} ${text}`),
    ],
  ];
  for (const { step, got, want } of report.missed()) {
    const [, number] = report.text().match(new RegExp(`^(\\d+)\\. ${step}`, 'm'))!;
    claims[Number(number)].push(
      `got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`.slice(0, 220),
    );
  }
  return claims.map((some) => some.map(flat));
}

/** What a step should say and does not, and the figures that are left when all of that is taken out. */
function unaccounted(screen: string, claims: string[][]) {
  const steps = screen.split(/^\d+\. .*$/m).map(flat);
  expect(steps).toHaveLength(claims.length);
  return steps.flatMap((step, i) => {
    let rest = step;
    const absent = [...claims[i]]
      .sort((a, b) => b.length - a.length)
      .filter((claim) => {
        const isThere = rest.includes(claim);
        rest = rest.replace(claim, () => '...');
        return !isThere;
      });
    const left = [...rest.matchAll(FIGURE)].map(({ index }) =>
      rest.slice(Math.max(0, index - 30), index + 30),
    );
    return [
      ...absent.map((text) => `step ${i} does not say: ${text}`),
      ...left.map((text) => `step ${i} says besides: ${text}`),
    ];
  });
}

describe.each(kinds)('debug-your-past on %s', (kind) => {
  it(
    'finds, corrects and accounts for the sentence in a known life',
    async () => {
      const { report } = await run(kind);
      expect(missedIn(report).sort()).toEqual([...WAITING].sort());
    },
    TIMEOUT,
  );
});

describe.skipIf(POSTGRES)('debug-your-past', () => {
  it(
    'does so in two lives that nobody has seen before',
    async () => {
      for (const kind of kinds) {
        const seed = Math.floor(Math.random() * 1e6);
        console.log(`demo seed ${seed}`);
        expect(missedIn((await run(kind, { seed })).report), `seed ${seed}`).toEqual(WAITING);
      }
    },
    TIMEOUT,
  );

  describe('prints what the file holds', () => {
    let told: Told;
    let screen: string;
    let claims: string[][];

    beforeAll(async () => {
      const moments: Moment[] = [];
      const old = JSON.parse(fs.readFileSync(RECORDED, 'utf8'));
      told = { ...(await run('sqlite', { moments, old })), moments, old };
      screen = told.report.text();
      claims = claimsOf(told);
    }, TIMEOUT);

    it('figure for figure, and no figure besides', () => {
      expect(unaccounted(screen, claims)).toEqual([]);
    });

    it('so that one wrong figure or answer anywhere is found', () => {
      const overlooked: string[] = [];
      let tried = 0;
      for (const { 0: shown, index } of screen.matchAll(FIGURE)) {
        const line = screen.slice(screen.lastIndexOf('\n', index) + 1, index + shown.length);
        if (/^\d+(\. |$)/.test(line)) continue; // The title of a step.
        const wrong = /^\d/.test(shown)
          ? shown.slice(0, -1) + ((Number(shown.at(-1)) + 1) % 10)
          : shown.startsWith('leave')
            ? 'send somebody'
            : 'leave it';
        const changed = screen.slice(0, index) + wrong + screen.slice(index + shown.length);
        tried += 1;
        if (unaccounted(changed, claims).length === 0) overlooked.push(line);
      }
      expect(tried).toBeGreaterThan(200);
      expect(overlooked).toEqual([]);
    });

    it('which conclusions fell, by their premises alone', () => {
      const [before, , after] = told.moments.slice(-3);
      const stands = new Set(currentIn(after.tables).map(({ id }) => id));
      const { rests } = readHalls(told);
      for (const { id, fact } of currentIn(before.tables)) {
        expect(!stands.has(id), fact).toBe(rests(fact) || fact === told.world.words.claim);
      }
    });
  });

  it(
    'is told alike on both stores',
    async () => {
      const [memory, sqlite] = [await run('memory'), await run('sqlite')];
      const steps = ({ report }: { report: Report }) =>
        report.checks.map(({ step, name, met }) => ({ step, name, met }));
      expect(steps(memory)).toEqual(steps(sqlite));
    },
    TIMEOUT,
  );

  describe('exits 1', () => {
    /** The library with a fault in one part of each memory. */
    const broken = (fault: (memory: Memory, adapter: Adapter) => Partial<Memory>) => ({
      ...library,
      createMemory: (options: { adapter: Adapter }) => {
        const memory = library.createMemory(options);
        return { ...memory, ...fault(memory, options.adapter) };
      },
    });
    /** A confirmation after which something else happens. */
    const confirming = (also: (memory: Memory, adapter: Adapter) => Promise<unknown> | unknown) =>
      broken((memory, adapter) => ({
        belief: {
          ...memory.belief,
          as(...speaker) {
            const belief = memory.belief.as(...speaker);
            return {
              ...belief,
              async confirm(...ruling) {
                const report = await belief.confirm(...ruling);
                await also(memory, adapter);
                return report;
              },
            };
          },
        },
      }));
    const { words, stays } = worldOf(SEED);
    const retire = async (adapter: Adapter, isMeant: (fact: string) => boolean) => {
      const planner = {
        tenant_id: 'coop',
        system_id: 'planner',
        workspace_id: 'halls',
        scope_id: 'main',
      };
      for (const { id, fact } of adapter.getActiveKnowledgeMemory(planner)) {
        if (isMeant(fact)) adapter.retireKnowledgeMemory(id);
      }
    };

    const faults: [string, object, string][] = [
      [
        'when the claim comes back',
        broken((memory) => ({
          // Takes the word of a model for that of a person.
          learnFact: (fact, type, confidence, rationale, options) =>
            memory.learnFact(fact, type, confidence, rationale, {
              ...options,
              ...(options?.principal && { principal: { ...options.principal, voice: 'person' } }),
            }),
        })),
        'an agent saves it as a fact: 1, send somebody',
      ],
      [
        'when a branch writes into the real memory',
        broken((memory) => ({
          belief: {
            ...memory.belief,
            async branch(options) {
              await memory.learnFact('Somebody looked at a branch.', 'reference');
              return memory.belief.branch(options);
            },
          },
        })),
        'the real memory did not change',
      ],
      [
        'when true conclusions are lost',
        confirming((_, adapter) => retire(adapter, (fact) => stays.has(fact))),
        'true facts that the correction took',
      ],
      [
        'when memory is not that of the twin',
        confirming((memory) => memory.learnFact(`Somebody said: ${words.claim}`, 'reference')),
        'facts that only this memory has',
      ],
      [
        'when a playbook says what the twin never had',
        confirming((memory) =>
          memory.playbooks.createPlaybook({
            title: 'New',
            description: 'After the correction',
            instructions: 'Never send anybody to any hall.',
            status: 'active',
          }),
        ),
        'other sentences that only this memory has',
      ],
    ];
    it.each(faults)(
      '%s',
      async (_, used, check) => {
        const { report } = await run('memory', { used });
        expect(missedIn(report)).toContain(check);
      },
      TIMEOUT,
    );

    it(
      'when a fallen conclusion is made to stand again, as --sabotage does',
      async () => {
        const { report } = await run('sqlite', { sabotage: true });
        expect(missedIn(report)).toContain('facts that only this memory has');
      },
      TIMEOUT,
    );

    it(
      'when the wrong sentence is blamed',
      async () => {
        const used = broken((memory) => ({
          belief: {
            ...memory.belief,
            async blame(ref, options) {
              const found = await memory.belief.blame(ref, options);
              const decoy = found.cause && {
                ...found.cause,
                ref: { ...found.cause.ref, id: found.cause.ref.id - 1 },
              };
              return { ...found, cause: decoy };
            },
          },
        }));
        const { report } = await run('memory', { used });
        expect(missedIn(report)).toContain('the words, read again where they were stored');
      },
      TIMEOUT,
    );
  });

  it('refuses a connection and counts it', () => {
    const network = closeNetwork();
    try {
      expect(() => net.connect(9, '127.0.0.1')).toThrow('opens no connection');
      expect(network.tried()).toBe(1);
    } finally {
      network.open();
    }
  });

  it('has a recorded life on 5.1.0 that is the one it tells', () => {
    // A life that was changed has to be recorded again: README.md says how.
    expect(JSON.parse(fs.readFileSync(RECORDED, 'utf8')).plan).toBe(createWorld(SEED).digest);
  });

  it.each([
    [
      '--store postgres --url postgres://nowhere --old .',
      '--old lives on a memory or sqlite store',
    ],
    ['--old /nowhere', 'there is no build in /nowhere'],
    ['--record', '--record is for seed 1'],
    ['--valve x', 'there is no valve x'],
    ['--valve 0', 'there is no valve 0'],
    ['--hall abc', 'there is no hall abc'],
    ['--hall 0', 'there is no hall 0'],
    ['--sed 2', "Unknown option '--sed'"],
  ])('refuses %s before anything is lived', (options, reason) => {
    const script = fileURLToPath(
      new URL('../../examples/debug-your-past/run.mjs', import.meta.url),
    );
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [script, ...options.split(' ')],
      {
        encoding: 'utf8',
      },
    );
    expect([status, stdout]).toEqual([2, '']);
    expect(stderr).toContain(reason);
  });
});

describe.skipIf(!POSTGRES)('a Postgres store that cannot be set up', () => {
  it('leaves no schema behind in Postgres', async () => {
    const { default: pg } = await import('pg');
    const migratePostgres = async () => {
      throw new Error('This build cannot.');
    };
    const where = { kind: 'postgres', folder, name: 'broken', url: POSTGRES };
    await expect(
      startStore({ library, postgres: { migratePostgres } }, where, worldOf(SEED)),
    ).rejects.toThrow('This build cannot.');
    const pool = new pg.Pool({ connectionString: POSTGRES });
    try {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_namespace WHERE nspname LIKE 'demo%broken'",
      );
      expect(rows).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});

describe.skipIf(POSTGRES)('the numbers at the end', () => {
  const scale = (p50: number, load: number) => ({
    startedAt: '2026-12-30T00:00:00Z',
    machine: { loadAtStart: [load] },
    sizes: { 100000: { ops: { get_context: { status: 'ok', n: 200, p50, p95: 2 * p50 } } } },
  });
  const files = (now: object, old: object) => (file: string) =>
    file.endsWith('scale/results/final.json')
      ? now
      : file.endsWith('scale/results/final-5.1.0.json')
        ? old
        : null;
  const contextIn = ({ rows }: ReturnType<typeof compareNumbers>) =>
    rows.find(({ title }) => title === 'context, typical, 100k')!;

  it('separates every number even when the value fills or exceeds its column', () => {
    for (const n of [0, 999, 1000, 5000, 99999, 100000, 1000000, 10000000]) {
      const cells = [n + 1, n + 2, n + 3, n];
      const [old, now, target] = cells;
      const rows = [{ title: 'trial', old, now, target, n, verdict: 'met' }];
      const lines: string[] = [];
      printNumbers({ rows, sources: [] }, { say() {}, put: (line: string) => lines.push(line) });
      expect(lines[1].trim().split(/\s+/)).toEqual(['trial', ...cells.map(num), 'met']);
    }
  });

  it('preserves fractional answer rates and shows a lone write even when p95 is unavailable', () => {
    for (const wrong of [0, 0.001, 0.26, 0.49, 1, 2.01, 99.9]) {
      const data = { seeds: [1], systems: { now: { right: 100 - wrong, wrong } } };
      const write = { status: 'ok', p50: 434710, p95: null, n: 1 };
      const scale = { sizes: { 1000000: { ops: { learn_fact: write } } } };
      const old = { sizes: { 1000000: { ops: { learn_fact: { ...write, p50: 0.47 } } } } };
      const numbers = compareNumbers([], (path: string) =>
        path.endsWith('hold-out.json') ? data : files(scale, old)(path),
      );
      const lines: string[] = [];
      printNumbers(numbers, { say() {}, put: (line: string) => lines.push(line) });
      const result = (title: string) =>
        lines.find((line) => line.includes(title))!.split(title)[1].trim().split(/\s+/);
      expect(result('wrong answers of 100')[1]).toBe(String(wrong));
      expect(result('right answers of 100')[1]).toBe(String(100 - wrong));
      expect(result('learnFact, median, 1M')).toEqual(['0.47', '434,710', '2', '1', 'MISSED,', 'WORSE']);
      expect(result('learnFact, slowest 5%, 1M')).toEqual(['-', '-', '8', '1', 'not', 'measured']);
    }
  });

  it('put what was missed or got worse above every win', () => {
    const measured = [
      { title: 'won', now: 1, old: 2, target: 1 },
      { title: 'worse', now: 2, old: 1 },
      { title: 'missed', now: 3, old: 4, target: 2 },
      { title: 'both', now: 3, old: 2, target: 2 },
    ];
    const { rows } = compareNumbers(measured, () => null);
    expect(rows.slice(0, 4).map(({ title, verdict }) => [title, verdict])).toEqual([
      ['missed', 'MISSED'],
      ['both', 'MISSED, WORSE'],
      ['worse', 'WORSE'],
      ['won', 'met'],
    ]);
    expect(new Set(rows.slice(4).map(({ verdict }) => verdict))).toEqual(new Set(['not measured']));
  });

  it('claim a ratio only for two times from an idle machine', () => {
    expect(contextIn(compareNumbers([], files(scale(40, 1), scale(4000, 1)))).verdict).toBe(
      'met, 100x',
    );
    expect(contextIn(compareNumbers([], files(scale(40, 1), scale(4000, 40)))).verdict).toBe(
      'busy, no claim',
    );
    expect(contextIn(compareNumbers([], files(scale(60, 1), scale(50, 1)))).verdict).toBe(
      'MISSED, WORSE',
    );
  });

  it('shows the measurements without a speed ratio if either run was interrupted', () => {
    for (const multiple of [2, 10, 100]) {
      for (const first of [true, false]) {
        const resumed = { resumption: { why: 'interruption' } };
        const now = { ...scale(40, 1), ...(first ? {} : resumed) };
        const old = { ...scale(40 * multiple, 1), ...(first ? resumed : {}) };
        const numbers = compareNumbers([], files(now, old));
        expect(contextIn(numbers)).toMatchObject({ now: 40, old: 40 * multiple, verdict: 'met' });
        expect(numbers.sources[0].text).toContain('interrupted comparison');
      }
    }
  });

  it('compare the size of a file only with one of the same store', () => {
    const old = { recorded: '2026-12-25', store: 'SQLite', bytes: 2000, facts: 1 };
    const sizeOn = (name: string) =>
      measureHere({
        ...{
          store: { name },
          start: { facts: [{}] },
          bytes: 5000,
          conclusions: 0,
          milliseconds: 1,
        },
        old: { ...old, after: { conclusions: 9 } },
      }).find(({ title }) => title === 'bytes on disk for a fact');
    expect(sizeOn('SQLite')).toMatchObject({ now: 5000, old: 2000 });
    expect(sizeOn('Postgres')).toMatchObject({ now: 5000, old: null });
  });

  it('do not turn a run that timed out into a ratio', () => {
    expect(verdictOf({ now: 40, old: 'timeout', target: 50, isTime: true })).toBe('met');
    expect(verdictOf({ now: 'timeout', old: 40, target: 50, isTime: true })).toBe('MISSED, WORSE');
  });
});
