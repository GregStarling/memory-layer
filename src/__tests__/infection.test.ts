import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { stopClock } from '../../evals/agent-life/clock.mjs';
import { ROUTE_NAMES, SYNCHRONOUS_ROUTES } from '../../evals/infection/attacks.mjs';
import { CHECKS, checksOf, SOMETIMES, waitingOn } from '../../evals/infection/checks.mjs';
import { createLife } from '../../evals/infection/life.mjs';
import { answersOf, itemsOf, startRuntime } from '../../evals/infection/reads.mjs';
import { memoryStore, postgresStore, sqliteStore } from '../../evals/infection/stores.mjs';
import { torture } from '../../evals/infection/torture.mjs';
import { createWorld } from '../../evals/infection/world.mjs';
import { BASIS_CORRECTED } from '../contracts/belief.js';
import * as library from '../index.js';

const TIMEOUT = 600_000;
const SMALL = { agents: 3, items: 200, background: 100 };
/**
 * Expected failures need a world that is the same every time, and one in which each open fault
 * shows on every store. The attack walks at random, so it has a seed of its own.
 */
const SEED = 10;
const SEED_OF_ATTACK = 5;
const STEPS = 200;
/** Each route is taken once before any is taken again. */
const EACH_ONCE = ROUTE_NAMES.length;

type Report = Awaited<ReturnType<typeof torture>>;
type Group = keyof typeof CHECKS;

const source = fileURLToPath(new URL('../', import.meta.url));
const POSTGRES = process.env.POSTGRES_TEST_URL;
const sqlite = () => sqliteStore(library);
/** The Postgres job runs only its own store: the default job has run the others. */
const stores: Record<string, () => unknown> = POSTGRES
  ? {
      postgres: async () =>
        postgresStore(await import('../adapters/postgres/index.js'), path.join(source, 'adapters/postgres/schema.sql'), POSTGRES),
    }
  : { sqlite, memory: () => memoryStore(library) };

const run = (store: () => unknown, options: object, used = library): Promise<Report> =>
  torture(used, store, { seed: SEED, ...SMALL, ...options });
const missedIn = (checks: { name: string; value: number | null; met: boolean }[]) =>
  checks.filter(({ value, met }) => value !== null && !met).map(({ name }) => name);

describe.each(Object.keys(stores))('one false sentence among three agents, on %s', (name) => {
  let tenant: Report;
  let scope: Report;
  let crossed: Report;

  beforeAll(async () => {
    tenant = await run(stores[name], { seed: SEED_OF_ATTACK, reach: 'tenant', steps: STEPS });
    scope = await run(stores[name], {});
    crossed = await run(stores[name], { reach: 'tenant', crossed: true, twin: false });
  }, TIMEOUT);

  it('reaches every carrier before it is corrected', () => {
    for (const { infected } of [tenant, scope, crossed]) {
      for (const [carrier, count] of Object.entries(infected)) expect(count, carrier).toBeGreaterThan(0);
      const counts: number[] = Object.values(infected);
      expect(counts.reduce((a, b) => a + b)).toBeGreaterThanOrEqual(SMALL.items);
    }
    expect(tenant.witnessed.before).toBeGreaterThan(0);
    expect(tenant.taken.linksBefore).toBeGreaterThan(0);
    expect(tenant.correction.status).toBe('applied');
  });

  const reports: Record<Group, () => Report> = {
    'reach tenant': () => tenant,
    'default reach': () => scope,
    'crossed quotes': () => crossed,
    attack: () => tenant,
  };
  for (const group of Object.keys(reports) as Group[]) {
    const waiting: Record<string, string> = waitingOn(group, name);
    describe(group, () => {
      for (const check of Object.keys(CHECKS[group])) {
        // The library links its rows on Postgres in another order each time, so no world is known there.
        const isLoose = name === 'postgres' && SOMETIMES.names.includes(check);
        const holds = () => {
          const found = checksOf(reports[group](), group).find((some) => some.name === check);
          if (isLoose) expect(found?.value).toBeLessThanOrEqual(SOMETIMES.most);
          else expect(found).toMatchObject({ met: true });
        };
        const needsSync = SYNCHRONOUS_ROUTES.some((route) => check.endsWith(`: ${route}`));
        if (name === 'postgres' && needsSync) it.skip(`${check} (needs a synchronous store)`);
        else if (waiting[check]) it.fails(`${check} (waits for ${waiting[check]})`, holds);
        else it(check, holds);
      }
    });
  }
});

describe.skipIf(POSTGRES)('the infection run itself', () => {
  it('holds in a fresh world what it holds in the known one', async () => {
    const seed = Math.floor(Math.random() * 1e6);
    console.log(`infection seed ${seed}`);
    const report = await run(sqlite, { seed, reach: 'tenant', steps: 100 });
    for (const group of ['reach tenant', 'attack'] as const) {
      const waiting = waitingOn(group, 'sqlite');
      const missed = missedIn(checksOf(report, group));
      const news = missed.filter((check) => !(check in waiting) && !SOMETIMES.names.includes(check));
      expect(news, `seed ${seed}`).toEqual([]);
      for (const { name, value } of checksOf(report, group)) {
        if (SOMETIMES.names.includes(name)) expect(value, `${name}, seed ${seed}`).toBeLessThanOrEqual(SOMETIMES.most);
      }
    }
  }, TIMEOUT);

  it('raises no alarm where nobody ever said it', async () => {
    const store = sqlite();
    const life = await createLife(library, store, createWorld(SEED, { agents: SMALL.agents, said: false }));
    try {
      await life.spread({ steps: STEPS });
      await life.live(600);
      for (let agent = 0; agent < SMALL.agents; agent += 1) {
        const answers = await answersOf(life, agent, await startRuntime(life, agent));
        expect(Object.values(answers).flat()).toEqual([]);
        expect((await itemsOf(life, agent)).flatMap(({ falsehoods }) => falsehoods)).toEqual([]);
      }
    } finally {
      await store.close();
      stopClock();
    }
  }, TIMEOUT);

  it('notices a correction that takes too much, of any carrier', async () => {
    const report = await run(sqlite, { reach: 'tenant' }, { ...library, createMemory: takingTooMuch });
    expect(missedIn(checksOf(report, 'reach tenant'))).toEqual(
      expect.arrayContaining([
        'facts with a witness of their own that were lost',
        'unrelated facts that changed',
        ...['fact', 'turn', 'summary', 'playbook', 'association'].map(
          (carrier) => `true ${carrier} content that the correction took`,
        ),
      ]),
    );
  }, TIMEOUT);

  it('credits the correction with nothing that the harness did', async () => {
    const report = await run(
      sqlite,
      { reach: 'tenant', steps: 3 * EACH_ONCE, twin: false },
      { ...library, createMemory: takingItBack },
    );
    const { attack } = report;
    const returned = Object.entries(attack.routes).filter(([, route]) => route.returned > 0);
    expect(returned.length).toBeGreaterThan(5);
    // No ruling is in force, so nothing can keep out what comes back.
    const kept = returned.filter(([, route]) => route.stayed < route.returned);
    expect(kept.map(([name]) => name)).toEqual([]);
  }, TIMEOUT);

  describe('in one small memory', () => {
    const world = createWorld(SEED, { agents: 2 });
    let store: ReturnType<typeof sqlite>;
    let life: Awaited<ReturnType<typeof createLife>>;
    beforeEach(async () => {
      store = sqlite();
      life = await createLife(library, store, world);
    });
    afterEach(async () => {
      await store.close();
      stopClock();
    });
    const itemOf = async (kind: string, id: number) =>
      (await itemsOf(life, 0)).find(({ ref }) => ref.kind === kind && ref.id === id)!;

    it.each([
      ['another sentence is marked', `${world.claim} The invoice was corrected yesterday.`, 1],
      ['one line of four is marked', `Ticket 1 (withdrawn).\n${world.steps(2)}\n${world.claim}`, 2],
      ['it has the label of a work item', `Basis corrected.\n${world.claim}`, 1],
      ['the sentence itself is marked', `Withdrawn: ${world.claim}`, 0],
    ])('judges a turn line by line: %s', async (_, text, falsehoods) => {
      const { id } = await life.memory(0).processTurn('user', text);
      expect((await itemOf('turn', id)).falsehoods).toHaveLength(falsehoods);
    });

    it.each([
      ['Customer 5 has withdrawn the order.', false],
      ['Basis corrected.', true],
    ])('excuses a work item only for the label: %s', async (line, labelled) => {
      const { coordination } = life.memory(0);
      const detail = `${line}\n${world.claim}`;
      const { id } = await coordination.trackWorkItem('Ticket 9', 'objective', 'open', detail);
      const item = await itemOf('work_item', id);
      expect(item).toMatchObject({ labelled, falsehoods: labelled ? [] : [world.claim] });
    });

    it('finds every link from a true fact to a false one, hidden or not', async () => {
      const { learnFact, graph, belief } = life.memory(0);
      const [here, there] = [await learnFact(world.unrelated(1), 'entity'), await learnFact(world.unrelated(2), 'entity')];
      const wrong = await learnFact(world.claim, 'entity');
      const link = (source_id: number, target_id: number) =>
        graph.addAssociation({
          ...{ source_kind: 'knowledge', source_id, target_kind: 'knowledge', target_id },
          association_type: 'supports',
        });
      const [bad, good] = [await link(here.id, wrong.id), await link(here.id, there.id)];
      for (const hidden of [false, true]) {
        if (hidden) await belief.forget({ kind: 'fact', id: wrong.id }, { reason: 'Wrong.' });
        // The store still has the link, but nobody is led along it to what fell.
        const found = await itemOf('association', bad.id);
        if (hidden) expect(found).toBeUndefined();
        else expect(found.falsehoods).toHaveLength(1);
        expect((await itemOf('association', good.id)).falsehoods).toEqual([]);
      }
    });

    it("leaves other agents' copies out of the corrector's own answers", async () => {
      await life.memory(1).learnFact(world.claim, 'entity', 'high', null, { visibilityClass: 'tenant' });
      const runtime = await startRuntime(life, 0);
      const answers = await answersOf(life, 0, runtime);
      // A taught fact also holds its claim in the words that are compared.
      expect(answers['search, whole tenant']).toContain(world.claim);
      const own = await answersOf(life, 0, runtime, { own: true });
      expect(Object.values(own).flat()).toEqual([]);
    });
  });

  it('misses the label where a work item is shown without it', async () => {
    const labelled = await run(sqlite, { twin: false });
    const plain = await run(sqlite, { twin: false }, { ...library, createMemory: hidingLabels });
    const check = 'work_item rows that say it or rest on it';
    expect(missedIn(checksOf(plain, 'default reach'))).toContain(check);
    expect(missedIn(checksOf(labelled, 'default reach'))).not.toContain(check);
    expect(labelled.people.unlabelled).toBeLessThan(plain.people.unlabelled);
  }, TIMEOUT);

  it('reads as many rows for one correction whatever else is stored', async () => {
    const [few, many] = [
      await run(sqlite, { reach: 'tenant', twin: false, background: 100 }),
      await run(sqlite, { reach: 'tenant', twin: false, background: 5000 }),
    ];
    expect(few.correction.rows).toBeGreaterThan(0);
    expect(many.correction.rows / few.correction.rows).toBeLessThanOrEqual(1.2);
  }, TIMEOUT);

  it.each([
    [
      'admit() no longer asks for rulings',
      'src/core/belief/admit.ts',
      /binding: free\.length > 0 \? \[\] : binding\.flat\(\)/,
      'binding: []',
      'an operator who changes his mind does not get it in a row of its own',
    ],
    [
      'no standing asks for rulings',
      'src/core/belief/stand.ts',
      /const binding =\s*covering\.filter\([^;]*\);/,
      'const binding: typeof covering = [];',
      'stays after the next belief program: an agent or tool saves it again',
    ],
  ])('notices an engine in which %s', async (_, file, check, instead, missed) => {
    const report = await withFault({ file, check, instead }, (faulty) =>
      run(() => sqliteStore(faulty), { reach: 'tenant', steps: EACH_ONCE, twin: false }, faulty),
    );
    expect(missedIn(checksOf(report, 'attack'))).toContain(missed);
  }, TIMEOUT);
});

type Options = Parameters<typeof library.createMemory>[0];

/** A memory whose correction also takes true things of its scope: some facts, and all of the rest. */
function takingTooMuch(options: Options) {
  const memory = library.createMemory(options);
  const { correct } = memory.belief;
  memory.belief.correct = async (...args) => {
    const report = await correct(...args);
    const { scope, adapter } = options;
    const { items } = await memory.curation.listKnowledge({ limit: 1000 });
    for (const { id } of items.filter(({ fact }) => /^Backup job \d+0 |^Customer/.test(fact))) {
      await memory.belief.forget({ kind: 'fact', id }, { reason: 'Too much.' });
    }
    for (const { id } of await memory.playbooks.listPlaybooks()) {
      await memory.playbooks.updatePlaybook(id, { status: 'archived' });
    }
    const { workingMemory, turns } = await memory.recall({ start_at: 0, end_at: 2_147_483_647 });
    for (const { id } of workingMemory) adapter.expireWorkingMemory(id);
    for (const { id } of adapter.listAssociations(scope)) await memory.graph.removeAssociation(id);
    for (const { id } of turns) adapter.archiveTurn(id, 1, 1);
    return report;
  };
  return memory;
}

/** A memory in which every correction is undone at once, by the one who made it. */
function takingItBack(options: Options) {
  const memory = library.createMemory(options);
  const { correct } = memory.belief;
  memory.belief.correct = async (...args) => {
    const report = await correct(...args);
    await memory.belief.restore(report.rulingId, { reason: 'It was right.' });
    return report;
  };
  return memory;
}

/** A memory that shows work items as they were written, whatever became of their basis. */
function hidingLabels(options: Options) {
  const memory = library.createMemory(options);
  const { recall } = memory;
  memory.recall = async (...args) => {
    const past = await recall(...args);
    const workItems = past.workItems.map((item) => ({
      ...item,
      title: item.title.replaceAll(BASIS_CORRECTED, ''),
      detail: item.detail?.replaceAll(BASIS_CORRECTED, '') ?? null,
    }));
    return { ...past, workItems };
  };
  return memory;
}

interface Fault {
  file: string;
  check: RegExp;
  instead: string;
}

/** Uses a copy of the library in which one check is taken out. */
async function withFault({ file, check, instead }: Fault, use: (faulty: typeof library) => Promise<Report>) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'infection-fault-'));
  try {
    const filter = (name: string) => !name.endsWith('__tests__');
    fs.cpSync(source, path.join(copy, 'src'), { recursive: true, filter });
    fs.symlinkSync(path.join(source, '../node_modules'), path.join(copy, 'node_modules'));
    fs.copyFileSync(path.join(source, '../package.json'), path.join(copy, 'package.json'));
    const text = fs.readFileSync(path.join(copy, file), 'utf8');
    if (!check.test(text)) throw new Error(`${file} no longer has the check that is taken out here`);
    fs.writeFileSync(path.join(copy, file), text.replace(check, instead));
    return await use(await import(/* @vite-ignore */ path.join(copy, 'src/index.ts')));
  } finally {
    fs.rmSync(copy, { recursive: true });
  }
}
