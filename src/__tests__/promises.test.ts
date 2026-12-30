import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { problemsOf, readCatalog, render } from '../../scripts/check-promises.mjs';
import { createInMemoryAdapter } from '../adapters/memory/index.js';
import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { createMemory, type CreateMemoryOptions } from '../composition/quick.js';
import { check } from './property/kit.js';
import { MEMORY_EVENT_TYPES } from '../contracts/observability.js';
import type { StorageAdapter } from '../contracts/storage.js';
import type { MemoryManager } from '../core/manager.js';
import { startHttpServer } from '../server/http-server.js';

const catalog = readCatalog();

describe('the catalog of promises', () => {
  it('has no broken public statement or unaddressed high priority case', () => {
    expect(problemsOf(catalog)).toEqual([]);
  });

  it('CTX-29 the quick start names the release and its installable package', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    const { name, version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(readme).toContain(`These examples use ${name} ${version}.`);
    expect(readme).toContain('Version 5.1.0 predates the debugger.');
    expect(readme).toContain(`npm install https://github.com/GregStarling/memory-layer/releases/download/${version}/${name}-${version}.tgz`);
    expect(readme).not.toContain('These examples use the development branch.');
  });

  it('is what docs/PROMISES.md prints', () => {
    const printed = readFileSync(new URL('../../docs/PROMISES.md', import.meta.url), 'utf8');
    expect(printed).toBe(render(catalog));
  });

  it('holds at least 60 promises that no document stated before', () => {
    const unstated = catalog.promises.filter(
      ({ stated, status }) => stated.length === 0 && status !== 'broken',
    );
    expect(unstated.length).toBeGreaterThanOrEqual(60);
  });
});

describe('the check of the catalog', () => {
  const root = mkdtempSync(join(tmpdir(), 'promises-'));
  afterAll(() => rmSync(root, { recursive: true }));
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
    return join(root, file);
  };
  put('docs/laws.json', JSON.stringify({ laws: [], counterexamples: [{ id: 'X-C1' }] }));
  put('README.md', 'Nothing is ever\nlost.');
  const entry = { id: 'X-1', theme: 'x', promise: 'A.', stated: [] as string[][] };
  const test = 'a.test.ts :: X-C1 keeps %s';
  const bounded = { ...entry, status: 'bounded check', bound: 'one', tests: [test] };

  const problems = (
    promise: object,
    source = "it.each(['a'])('X-C1 keeps %s', () => {});",
    results: string[] = [],
    counterexample: object = { severity: 'high', status: 'closed', tests: [test] },
    notRun: object[] = [],
  ) => {
    put('src/__tests__/a.test.ts', source);
    const small = {
      themes: { x: 'X' },
      questions: [],
      promises: [promise],
      counterexamples: { 'X-C1': counterexample },
      notRun,
    };
    return problemsOf(small as never, { root, results }).filter((one) => /^X-/.test(one));
  };

  it('accepts a test that is there', () => {
    expect(problems(bounded)).toEqual([]);
  });

  it.each([
    ['deleted', ''],
    ['renamed', "it('X-C1 keeps something else', () => {});"],
    ['skipped', "it.skip('X-C1 keeps %s', () => {});"],
    ['in a skipped group', "describe.skip('g', () => { it('X-C1 keeps %s', () => {}); });"],
    ['pinned as failing', "it.fails('X-C1 keeps %s', () => {});"],
  ])('fails when a named test is %s', (_how, source) => {
    expect(problems(bounded, source)).toEqual([
      expect.stringContaining('X-1 names a test that'),
      expect.stringContaining('X-C1 has a test that'),
    ]);
  });

  /** What one run says of the tests of a.test.ts, each as [group, title, status]. */
  const run = (file: string, ...tests: [string, string, string][]) =>
    put(
      file,
      JSON.stringify({
        testResults: [
          {
            name: '/repo/src/__tests__/a.test.ts',
            assertionResults: tests.map(([group, title, status]) => ({
              ancestorTitles: [group],
              fullName: `${group} ${title}`,
              title,
              status,
            })),
          },
        ],
      }),
    );
  const bothSay = (what: string) => [
    `X-1 names a test that ${what}`,
    `X-C1 has a test that ${what}`,
  ];

  it.each([
    ['passed', []],
    ['failed', bothSay(`failed: ${test}`)],
    ['skipped', bothSay(`did not run: ${test}`)],
  ])('reads from the results of a run that a test %s', (status, expected) => {
    const report = run('run.json', ['on memory', 'X-C1 keeps a', status]);
    expect(problems(bounded, undefined, [report])).toEqual(expected);
  });

  const memory: [string, string, string] = ['on memory', 'X-C1 keeps a', 'passed'];
  const postgres: [string, string, string] = ['on postgres', 'X-C1 keeps a', 'skipped'];
  const excused = [{ group: 'on postgres', why: 'Not there.', tests: [test] }];

  it('fails when a named test passed on one store and was skipped on another', () => {
    const report = run('run.json', memory, postgres);
    expect(problems(bounded, undefined, [report])).toEqual(
      bothSay(`did not run in on postgres: ${test}`),
    );
    const second = run('second.json', ['on postgres', 'X-C1 keeps a', 'passed']);
    expect(problems(bounded, undefined, [report, second])).toEqual([]);
  });

  it('accepts a store that is listed as not run, as long as it is not run', () => {
    const report = run('run.json', memory, postgres);
    expect(problems(bounded, undefined, [report], undefined, excused)).toEqual([]);
    const second = run('second.json', ['on postgres', 'X-C1 keeps a', 'passed']);
    expect(problems(bounded, undefined, [report, second], undefined, excused)).toEqual(
      bothSay(`is listed as not run in on postgres, and ran there: ${test}`),
    );
  });

  it('fails when a suite declared a placeholder in place of the named tests', () => {
    const report = run('run.json', memory, ['on postgres', 'needs POSTGRES_TEST_URL', 'skipped']);
    expect(problems(bounded, undefined, [report])).toEqual(
      bothSay(`did not run in on postgres: ${test}`),
    );
    const second = run('second.json', ['on postgres', 'X-C1 keeps a', 'passed']);
    expect(problems(bounded, undefined, [report, second])).toEqual([]);
  });

  it('refuses to check results when it is given none', () => {
    const script = fileURLToPath(new URL('../../scripts/check-promises.mjs', import.meta.url));
    const { status, stderr } = spawnSync(process.execPath, [script, '--results']);
    expect([status, String(stderr)]).toEqual([1, expect.stringContaining('needs at least one')]);
  });

  it('fails for a serious counterexample that is not closed', () => {
    const open = { severity: 'critical', status: 'open' };
    expect(problems(bounded, undefined, [], open)).toEqual(['X-C1 is critical and not closed']);
  });

  it('fails for a proof without its text or its assumptions', () => {
    const proved = { ...entry, status: 'proved', tests: [test], proof: 'proofs/none.md' };
    expect(problems(proved)).toEqual([
      'X-1 is proved and has no assumes',
      'X-1 has no proof text: proofs/none.md',
    ]);
  });

  it('fails when a document states what is broken', () => {
    const broken = { ...entry, status: 'broken', breaks: 'It is.', since: 'always' };
    const stated = [['README.md', 'Nothing is ever lost.']];
    expect(problems({ ...broken, stated })).toEqual([
      'X-1 is broken and README.md states it: Nothing is ever lost.',
    ]);
  });

  it('fails when a broken entry quotes what a document no longer says', () => {
    const broken = { ...entry, status: 'broken', breaks: 'It is.', since: 'always' };
    const stated = [['README.md', 'Version 4']];
    expect(problems({ ...broken, stated })).toEqual([
      'X-1 quotes what README.md does not say: Version 4',
    ]);
  });
});

/**
 * What the catalog lists as broken on the evidence of one run. Each case states the promise and
 * fails; when one passes, its entry is out of date.
 */
describe('regressions and open issues from the catalog', () => {
  afterEach(() => void vi.useRealTimers());

  const scope = { tenant_id: 't', system_id: 's', workspace_id: 'w', scope_id: 'x' };
  const EVERY = { floorTurns: 1, floorTokens: 1, softRetainTurns: 0, hardRetainTurns: 0 };
  const open = (
    options: CreateMemoryOptions = {},
    adapter: StorageAdapter = createInMemoryAdapter(),
  ) => {
    const memory = createMemory({
      adapter,
      scope,
      sessionId: 's1',
      autoCompact: false,
      embeddingGenerator: false,
      policies: { monitor: EVERY },
      ...options,
    });
    const facts = () => adapter.getActiveKnowledgeMemory(scope);
    const hear = async (...turns: string[]) => {
      for (const turn of turns) await memory.processTurn('user', turn);
      await memory.forceCompact();
    };
    const trusted = async (...turns: string[]) => {
      await hear(...turns);
      return facts()
        .filter(({ knowledge_state: state }) => state === 'trusted')
        .map(({ fact }) => fact);
    };
    return { adapter, memory, facts, hear, trusted };
  };
  const MONDAY = 'The deploy day of Beacon is Monday.';
  const MYSQL = 'The production database is MySQL.';

  it('COR-25 keeps both sisters', async () => {
    const { memory, trusted } = open();
    const kept = await trusted('My sister is Anna.', 'My sister is Berta.');
    await memory.close();
    expect(kept).toContain('My sister is Anna.');
    expect(kept).toContain('My sister is Berta.');
    await check({
      name: 'two members of the same group can both be trusted',
      runs: 24,
      examples: ['sister', 'brother', 'colleague', 'customer'].map((role) => ({ role, owner: 'My', reverse: false })),
      generate: (rng) => ({
        role: rng.pick(['sister', 'brother', 'child', 'son', 'cousin', 'friend', 'colleague', 'customer', 'client']),
        owner: rng.pick(['My', 'Our']),
        reverse: rng.chance(0.5),
      }),
      test: async ({ role, owner, reverse }) => {
        const { memory, trusted } = open();
        const pair = ['Anna', 'Berta'].map((name) => owner + ' ' + role + ' is ' + name + '.');
        if (reverse) pair.reverse();
        try {
          expect(await trusted(...pair)).toEqual(expect.arrayContaining(pair));
        } finally {
          await memory.close();
        }
      },
    });
  });

  it('TRUST-1 hears the doubt in the sentence that follows', async () => {
    const said = 'The system must use MySQL. But that is only a guess.';
    expect(await open().trusted(said)).not.toContain('The system must use MySQL.');
  });

  it('TRUST-9 drops what the speaker calls wrong', async () => {
    const claim = 'We use Redis for caching.';
    const kept = await open().trusted(claim, 'Actually no, that is wrong.');
    expect(kept).not.toContain(claim);
  });

  it('a speaker can explicitly retract the previous statement', () =>
    check({
      name: 'an explicit retraction leaves no trusted claim',
      runs: 8,
      generate: (rng) => ({
        lead: rng.pick(['No, ', 'Actually no, ', 'Actually, no, ']),
        pronoun: rng.pick(['that', 'this', 'it']),
        adjective: rng.pick(['wrong', 'not true', 'false']),
      }),
      test: async ({ lead, pronoun, adjective }) => {
        const { trusted, memory } = open();
        try {
          const claim = 'We use Redis for caching.';
          expect(await trusted(claim, lead + pronoun + ' is ' + adjective + '.')).not.toContain(claim);
        } finally {
          await memory.close();
        }
      },
    }));

  it('TRUST-10 does not believe a pasted text', async () => {
    const pasted = '"""\nThe owner of Beacon is Omar.\n"""';
    expect(await open().trusted(pasted)).not.toContain('The owner of Beacon is Omar.');
  });

  it('TRUST-41 keeps a fact when the next answer is no to something else', async () => {
    const { memory, facts } = open();
    await memory.processTurn('user', MONDAY);
    await memory.processTurn('assistant', 'Shall I also rename the branch?');
    await memory.processTurn('user', 'No.');
    await memory.forceCompact();
    expect(facts().map(({ fact }) => fact)).toContain(MONDAY);
  });

  it.fails('TRUST-38 retires a trusted constraint after the 60 days of fast adoption', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 });
    const { memory, facts } = open({ qualityMode: 'fast_adoption' });
    await memory.learnFact('Always use TypeScript strict mode.', 'constraint');
    vi.setSystemTime(1_700_000_000_000 + 61 * 86_400_000);
    await memory.runMaintenance();
    expect(facts()).toEqual([]);
  });

  it.fails('TRUST-39 audits a fact that is taught', async () => {
    const { adapter, memory } = open();
    await memory.learnFact(MONDAY, 'reference');
    expect(adapter.getRecentKnowledgeMemoryAudits(scope)).not.toEqual([]);
  });

  it.fails('TEN-24 shows a neighbour in the workspace what was taught', async () => {
    const { adapter, memory } = open({ crossScopeLevel: 'workspace' });
    await memory.learnFact(MONDAY, 'reference');
    const neighbour = open(
      { crossScopeLevel: 'workspace', scope: { ...scope, scope_id: 'y' } },
      adapter,
    );
    const found = await neighbour.memory.searchCrossScope('deploy day of Beacon', 'workspace');
    expect(found.knowledge).not.toEqual([]);
  });

  it('TEN-26 redacts a playbook before it is stored', async () => {
    const { memory } = open({ redactText: ({ text }) => text.replaceAll('hunter2', '[gone]') });
    const playbook = await memory.createPlaybook({
      title: 'Login',
      description: 'How to log in.',
      instructions: 'The password is hunter2.',
    });
    expect(playbook.instructions).not.toContain('hunter2');
    expect(playbook.instructions).toContain('[gone]');
    await memory.close();
    await check({
      name: 'work text is redacted before playbook, revision, handoff and event writes',
      runs: 8,
      generate: (rng) => 'private-' + rng.int(100000),
      test: async (secret) => {
        const prompts: string[] = [];
        const fields = { title: secret, instructions: secret, description: secret, tags: [secret],
          templates: [secret], scripts: [secret], references: [secret], assets: [secret], rationale: secret };
        const { adapter, memory } = open({
          redactText: ({ text }) => text.replaceAll(secret, '[gone]'),
          structuredClient: { generate: async ({ userPrompt }) => {
            prompts.push(userPrompt);
            return JSON.stringify(fields);
          } },
        });
        try {
          const book = await memory.playbooks.createPlaybook(fields);
          await memory.playbooks.updatePlaybook(book.id, { title: 'edited ' + secret, instructions: 'use ' + secret });
          const revised = await memory.playbooks.revisePlaybook(book.id, 'do ' + secret, 'because ' + secret);
          const draft = await memory.playbooks.createPlaybookFromTask({ ...fields, sessionId: 's1' });
          const item = await memory.coordination.trackWorkItem(secret);
          await memory.coordination.updateWorkItem(item.id, { detail: secret });
          const fromActor = { actor_kind: 'agent', actor_id: 'one', system_id: null, display_name: null, metadata: null } as const;
          const toActor = { ...fromActor, actor_id: 'two' };
          const out = await memory.coordination.handoffWorkItem({ workItemId: item.id, fromActor, toActor, summary: secret });
          const accepted = await memory.coordination.acceptHandoff(out.id, toActor, secret);
          expect(out.summary).toBe('[gone]');
          expect(draft.instructions).toBe('[gone]');
          expect(revised.playbook.instructions).toBe('do [gone]');
          expect(revised.revision?.instructions).toBe('use [gone]');
          expect(fields.title).toBe(secret);
          const events = adapter.listMemoryEvents(scope, { limit: 500 }).events;
          expect(events.length).toBeGreaterThan(0);
          expect(JSON.stringify([book, revised, draft, out, accepted, prompts, events,
            adapter.getPlaybookRevisions(book.id), adapter.getHandoffById(out.id)])).not.toContain(secret);
        } finally {
          await memory.close();
        }
      },
    });
  });

  it.fails('CTX-34 sends the kinds of events that the README lists', () => {
    expect(MEMORY_EVENT_TYPES).toContain('retrieval');
  });

  it('COR-29 does not give a retired claim to a model that drafts a playbook', async () => {
    const prompts: string[] = [];
    const structuredClient = {
      generate: async ({ userPrompt }: { userPrompt: string }) => {
        prompts.push(userPrompt);
        return '{"instructions":"x","summary":"x","references":[],"templates":[],"scripts":[]}';
      },
    };
    const { adapter, memory, facts, hear } = open({ structuredClient });
    await hear(MYSQL);
    adapter.retireKnowledgeMemory(facts()[0].id);
    for (const { id } of adapter.getActiveWorkingMemory(scope)) adapter.expireWorkingMemory(id);
    await memory.createPlaybookFromTask({ title: 'T', description: 'D', sessionId: 's1' });
    expect(prompts.join()).not.toContain('MySQL');
  });

  it('DOC-12 leaves a dispute that the host wrote as it is', async () => {
    const { adapter, memory } = open();
    const { knowledge } = await memory.ingestDocument(MYSQL, { title: 'Notes' });
    adapter.updateKnowledgeMemory(knowledge[0].id, { knowledge_state: 'disputed' });
    await memory.refreshDocuments([{ title: 'Notes', contentHash: 'new', content: 'Other.' }]);
    expect(adapter.getKnowledgeMemoryById(knowledge[0].id)?.knowledge_state).toBe('disputed');
  });

  it('RES-C17 a host dispute survives refresh on both synchronous stores', () =>
    check({
      name: 'refresh respects the host and counts only undisputed facts',
      runs: 8,
      generate: (rng) => ({
        id: rng.int(100_000),
        first: rng.chance(0.5),
      }),
      test: async ({ id, first }) => {
        for (const adapter of [createInMemoryAdapter(), createSQLiteAdapter(':memory:')]) {
          const { memory } = open({}, adapter);
          try {
            const title = 'Document ' + id;
            const { knowledge } = await memory.ingestDocument(MYSQL + ' ' + MONDAY, { title });
            expect(knowledge.length).toBe(2);
            const [doubt, other] = first ? knowledge : [...knowledge].reverse();
            adapter.updateKnowledgeMemory(doubt.id, { knowledge_state: 'disputed' });
            const before = adapter.getKnowledgeMemoryById(doubt.id);
            const result = await memory.refreshDocuments([{ title, contentHash: 'changed' }]);
            expect(result.invalidatedFactCount).toBe(1);
            expect(adapter.getKnowledgeMemoryById(doubt.id)).toEqual(before);
            expect(adapter.getKnowledgeMemoryById(other.id)?.knowledge_state).toBe('candidate');
          } finally {
            await memory.close();
          }
        }
      },
    }));

  it('DBG-17 replays without a source what a life without it gives', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 });
    const bob = async (memory: MemoryManager) => {
      for (const said of ['The port of Harbor is 9090.', 'The port of Harbor is not 9090.']) {
        await memory.processTurn('user', said, 'bob');
        await memory.forceCompact();
      }
    };
    const lived = open();
    const taught = await lived.memory.learnFact('The port of Harbor is 8080', 'reference', 'high');
    await bob(lived.memory);
    const without = open();
    await bob(without.memory);
    const replay = await lived.memory.belief.replay({ without: [{ kind: 'fact', id: taught.id }] });
    const claim = 'The port of Harbor is 9090.';
    const changes = replay.standings.filter(({ ref }) => ref.id !== taught.id);
    expect(changes).toHaveLength(1);
    const [{ ref, after: replayed }] = changes;
    expect(ref.kind).toBe('fact');
    expect(lived.adapter.getKnowledgeMemoryById(ref.id)?.fact).toBe(claim);
    const [there] = without.facts().filter(({ fact }) => fact === claim);
    expect(there.knowledge_state).toBe('disputed');
    expect(replayed).toBe(
      (await without.memory.belief.why({ kind: 'fact', id: there.id })).standing,
    );
  });

  it.fails(
    'COR-30 brings nothing back that was forgotten when an older dump is merged',
    async () => {
      const folder = mkdtempSync(join(tmpdir(), 'promises-dump-'));
      const file = join(folder, 'memory.db');
      const dump = join(folder, 'dump.json');
      const run = (script: string, ...args: string[]) =>
        spawnSync(process.execPath, [
          fileURLToPath(new URL(`../../scripts/${script}-memory.mjs`, import.meta.url)),
          ...args,
          '--tenant',
          't',
        ]);
      const { memory, facts } = open({}, createSQLiteAdapter(file));
      try {
        const taught = await memory.learnFact(MONDAY, 'reference');
        expect(run('export', file, dump).status).toBe(0);
        await memory.belief.forget({ kind: 'fact', id: taught.id }, { reason: 'wrong' });
        const status = run('import', file, dump, '--remap-ids').status;
        expect(facts().map(({ fact }) => fact)).toEqual([]);
        expect(status).toBe(0);
      } finally {
        await memory.close();
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  it('SRV-13 answers a path that cannot be decoded with a client error', async () => {
    const { server, close } = await startHttpServer({ port: 0, host: '127.0.0.1' });
    const { port } = server.address() as AddressInfo;
    const read = (part: string) => fetch(`http://127.0.0.1:${port}/v1/sessions/${part}/snapshot`);
    try {
      const answer = await read('%zz');
      expect(answer.status).toBeLessThan(500);
      await check({
        name: 'undecodable path parameters return a client error',
        runs: 12,
        generate: (rng) => rng.pick(['%', '%a', '%zz', '%e2%80']) + '-' + rng.int(1000),
        test: async (part) => {
          expect((await read(part)).status).toBe(400);
        },
      });
    } finally {
      await close();
    }
  });
});
