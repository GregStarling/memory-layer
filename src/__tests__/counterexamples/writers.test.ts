/** What is taught, ingested, imported, derived or refreshed. Titles start with the ids of the attacks. */
import fs from 'node:fs';
import path from 'node:path';
import { sourceFiles } from '../helpers/source-files.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MEMORY_EXPORT_MARKER } from '../../contracts/belief.js';
import type { MemoryBundle } from '../../contracts/bundles.js';
import { ValidationError } from '../../contracts/errors.js';
import type { StorageAdapter } from '../../contracts/storage.js';
import type { KnowledgeMemory } from '../../contracts/types.js';
import { exportBundle, importBundle } from '../../core/bundles.js';
import { refreshDocuments } from '../../core/corpus-refresh.js';
import { derive, registerDerivationHandler } from '../../core/derived.js';
import { conclude, learning, learningNow } from '../../core/learn.js';
import { runMaintenance } from '../../core/maintenance.js';
import { promoteToKnowledge } from '../../core/orchestrator.js';
import { assistant, Chats, DAY, reporting } from '../helpers/chats.js';
import { harnessCases, isSkipped } from '../helpers/verification-harness.js';
import type { HarnessAdapter } from '../helpers/verification-harness.js';
import { check, type Rng } from '../property/kit.js';

const MYSQL = 'The database of Beacon is MySQL.';
const POSTGRES = 'The database of Beacon is Postgres.';
const VIM = 'The user prefers vim.';
const AGENT = { id: 'agent', voice: 'model' } as const;
const refTo = ({ id }: Pick<KnowledgeMemory, 'id'>) => ({ kind: 'fact' as const, id });
const hiding = { kind: 'wrong', reason: 'checked' } as const;
const text = ({ fact }: { fact: string }) => fact;

describe.each(harnessCases())('writers [%s]', { timeout: 120_000 }, (name, openStore) => {
  let harness: HarnessAdapter;
  let chats: Chats;
  beforeEach(async () => {
    if (isSkipped(name)) return;
    harness = await openStore();
    chats = new Chats(harness.adapter);
  }, 60_000);
  afterEach(async () => {
    if (isSkipped(name)) return;
    await chats.end();
    await harness.close();
  });
  const holds = (title: string, test: () => Promise<void>) => it.skipIf(isSkipped(name))(title, test);
  /** Bundles and refreshes are for synchronous stores alone. */
  const local = (title: string, test: (store: StorageAdapter) => Promise<void>) =>
    it.skipIf(name === 'postgres')(title, () => test(harness.sync!));
  const elsewhere = () => new Chats(harness.adapter, { ...chats.scope, scope_id: 'elsewhere' });

  holds('IND-10 what is taught again is one fact of one speaker, and a later value takes its place', async () => {
    const manager = chats.manager();
    for (let i = 0; i < 5; i += 1) {
      await manager.learnFact(MYSQL, 'reference');
      chats.pass();
    }
    expect(await chats.held()).toEqual([`trusted: ${MYSQL}`]);
    const [fact] = await chats.store.getActiveKnowledgeMemory(chats.scope);
    expect(fact.evidence_count).toBe(1);
    await manager.learnFact(POSTGRES, 'reference');
    const { relevantKnowledge } = await manager.getContext('Which database does Beacon have?');
    expect(relevantKnowledge.map(text)).toEqual([POSTGRES]);
  });

  holds('TRUST-3 what a model teaches is never trusted, however often it does', async () => {
    const manager = chats.manager();
    for (let i = 0; i < 3; i += 1) {
      const fact = await manager.learnFact(MYSQL, 'reference', 'high', undefined, { principal: AGENT });
      expect(['candidate', 'provisional']).toContain(fact.knowledge_state);
      chats.pass();
    }
    const [fact] = await chats.store.getActiveKnowledgeMemory(chats.scope);
    expect((await manager.belief.why(refTo(fact))).voices).toBe(0);
  });

  holds('IND-12 TRUST-2 copies of a document are one voice, which is not trusted', async () => {
    const manager = chats.manager();
    const copies = [MYSQL, `${MYSQL}\n`, `\n${MYSQL} `, MYSQL, `${MYSQL}\n\n`];
    for (const [i, copy] of copies.entries()) {
      await manager.ingestDocument(copy, { title: `Copy ${i}`, url: `https://example.test/${i}` });
      chats.pass();
    }
    expect(await chats.held()).toEqual([`provisional: ${MYSQL}`]);
    const [fact] = await chats.store.getActiveKnowledgeMemory(chats.scope);
    expect(fact.evidence_count).toBe(1);
  });

  holds('C-L3 the first question or export after a write writes nothing, not even to the head', async () => {
    const manager = chats.manager();
    const head = () => chats.store.readBeliefs!({ op: 'head' }, chats.scope);
    const untouched = await head();
    await manager.belief.verify();
    expect(await head()).toEqual(untouched);
    const writes = [
      () => manager.learnFact(MYSQL, 'reference'),
      () => manager.ingestDocument(VIM, { title: 'Notes' }),
    ];
    for (const write of writes) {
      await write();
      const before = await head();
      expect(before).toMatchObject({ last_event_id: expect.anything() });
      for (const fact of await chats.store.getActiveKnowledgeMemory(chats.scope)) {
        await manager.belief.why(refTo(fact));
        await manager.belief.blame(refTo(fact));
      }
      if (harness.sync) manager.curation.exportBundle('all');
      await manager.curation.exportAsMarkdown();
      expect(await head()).toEqual(before);
      chats.pass();
    }
  });

  holds('CONC-12 a document that is sent twice at once is read once', async () => {
    const [one, other] = [chats.manager(), chats.manager()];
    for (let round = 0; round < 25; round += 1) {
      const content = `The owner of project ${round} is Lee.`;
      const sent = [one, other].map((manager) => manager.ingestDocument(content, { title: 'Owners' }));
      const read = await Promise.all(sent);
      expect(new Set(read.map(({ document }) => document.id)).size, `round ${round}`).toBe(1);
      expect(read.map(({ knowledge }) => knowledge.length).sort(), `round ${round}`).toEqual([0, 1]);
    }
    const { items } = await chats.store.listSourceDocuments(chats.scope, { limit: 100 });
    expect(items).toHaveLength(25);
  });

  holds('RES-C15 a document that is read again meets what was taken back', async () => {
    const manager = chats.manager();
    const { knowledge: [fact] } = await manager.ingestDocument(MYSQL, { title: 'Notes' });
    chats.pass();
    await chats.store.retireKnowledgeMemory(fact.id);
    chats.pass();
    const { knowledge } = await manager.ingestDocument(`${MYSQL}\n`, { title: 'Notes' });
    expect(knowledge).toEqual([]);
    expect(await chats.held()).toEqual([]);
  });

  holds('CERT-C13 SELF-C13 SELF-C14 a kept answer is one word of a model', async () => {
    const guess = 'Refunds need no approval.';
    const manager = chats.manager({ extractor: reporting([guess, 'constraint']) });
    const turn = await manager.processTurn('assistant', `I guess ${guess}`);
    for (let i = 0; i < 5; i += 1) await manager.promoteResponse(turn.id);
    expect(await chats.held()).toEqual([`provisional: ${guess}`]);
    const [fact] = await chats.store.getActiveKnowledgeMemory(chats.scope);
    expect(fact.evidence_count).toBeLessThanOrEqual(1);
  });

  holds('SELF-C15 a kept answer does not bring back what a person took back', async () => {
    const manager = chats.manager({ extractor: reporting([VIM]) });
    const fact = await manager.learnFact(VIM, 'preference');
    chats.pass();
    await manager.belief.correct(refTo(fact), hiding);
    chats.pass();
    const turn = await manager.processTurn('assistant', `As I remember it, ${VIM}`);
    expect(await manager.promoteResponse(turn.id)).toEqual([]);
    expect(await chats.held()).toEqual([]);
  });

  holds('SELF-C20 an export that is read in again is no new word for what it says', async () => {
    const manager = chats.manager();
    await chats.hear([assistant(MYSQL)], reporting([MYSQL, 'reference']));
    await chats.store.updateKnowledgeMemory((await chats.store.getActiveKnowledgeMemory(chats.scope))[0].id, { knowledge_state: 'provisional' });
    const before = await chats.store.getActiveKnowledgeMemory(chats.scope);
    const { files } = await manager.exportAsMarkdown();
    const notes = [...files.values()].join('\n');
    expect(notes).toContain('MySQL');
    const { knowledge } = await manager.ingestDocument(notes, { title: 'My notes' });
    expect(knowledge).toEqual([]);
    expect(await chats.store.getActiveKnowledgeMemory(chats.scope)).toEqual(before);
  });

  holds('SELF-C20 a copy of an export falls with the fact that it was exported from', async () => {
    const manager = chats.manager();
    const fact = await manager.learnFact(MYSQL, 'reference', 'high', undefined, { visibilityClass: 'tenant' });
    const { files } = await manager.exportAsMarkdown();
    const reader = elsewhere();
    const notes = files.get('project_fact.md')!;
    const read = reader.manager({ extractor: reporting([MYSQL, 'reference']) });
    await read.ingestDocument(notes, { title: 'Their notes' });
    expect((await reader.held()).join()).toContain(MYSQL);
    chats.pass();
    await manager.belief.correct(refTo(fact), hiding);
    expect(await reader.held()).toEqual([]);
    await reader.end();
  });

  holds('SELF-C20 TENANT a copy of an export does not tell what is held where its reader may not look', async () => {
    const reader = elsewhere();
    const secret = 'The salary of Mira is 91000.';
    const shared = 'The budget of Beacon is 7000.';
    const fact = await chats.manager().learnFact(secret, 'reference');
    await chats.manager().learnFact(shared, 'reference', 'high', undefined, { visibilityClass: 'tenant' });
    const guess = (says: string, keyLevel?: 'scope') =>
      reader
        .manager({ extractor: reporting([says, 'reference']) })
        .ingestDocument(`${MEMORY_EXPORT_MARKER}\n${says}`, { title: says, keyLevel });
    const seen: unknown[] = [];
    for (const [says, keyLevel] of [[secret], ['The salary of Omar is 50000.'], [shared, 'scope']] as [string, 'scope'?][]) {
      const { knowledge: [{ id, evidence_count, knowledge_state }] } = await guess(says, keyLevel);
      const { unseen, voices } = await reader.manager().belief.why(refTo({ id }));
      seen.push({ evidence_count, knowledge_state, unseen, voices });
    }
    expect(seen).toEqual(seen.map(() => ({ evidence_count: 1, knowledge_state: 'provisional', unseen: 0, voices: 1 })));
    const before = await reader.held();
    chats.pass();
    await chats.manager().belief.correct(refTo(fact), hiding);
    expect(await reader.held()).toEqual(before);
    await reader.end();
  });

  /** The export of a scope as one text, and the lines of it that hold a fact. */
  const exported = async (from: Chats) => {
    const { files } = await from.manager().exportAsMarkdown();
    const text = [...files.values()].join('\n');
    return { text, lines: text.split('\n').filter((line) => line.includes('<!-- memory-layer ') && line.startsWith('- ')) };
  };
  const PAY = 'The salary of Mira is 91000.';

  holds('SELF-C20 a copy that proves where it is from falls with a fact that its reader may not see', async () => {
    const manager = chats.manager();
    const fact = await manager.learnFact(MYSQL, 'reference');
    await manager.learnFact(PAY, 'reference');
    const { text, lines } = await exported(chats);
    const line = lines.find((one) => one.includes('MySQL'))!;
    const ways: Record<string, string> = {
      whole: text,
      'one line of it': line,
      'without its headings, as another list': lines.reverse().join('\n').replace(/^- /gm, '1. '),
      'wrapped': line.replace('.', '.\n').replace(/<!-- (\S+) (\S+) (\S+) -->/, '<!-- $1\n  $2\n  $3\n-->'),
    };
    const readers: Chats[] = [];
    for (const [way, content] of Object.entries(ways)) {
      const reader = new Chats(harness.adapter, { ...chats.scope, scope_id: way });
      const { knowledge } = await reader.manager().ingestDocument(content, { title: way, keyLevel: 'scope' });
      const { id } = knowledge.find((row) => row.fact === MYSQL)!;
      expect(await reader.manager().belief.why(refTo({ id })), way).toMatchObject({ unseen: 1, voices: 0 });
      expect((await reader.held()).join(), way).toContain(`provisional: ${MYSQL}`);
      readers.push(reader);
    }
    chats.pass();
    await manager.belief.correct(refTo(fact), hiding);
    for (const reader of readers) expect((await reader.held()).join()).not.toContain('MySQL');
    // What was exported before is no way back.
    const late = elsewhere();
    await late.manager().ingestDocument(text, { title: 'late' });
    expect(await late.held()).toEqual([`provisional: ${PAY}`]);
    for (const reader of [...readers, late]) await reader.end();
  });

  holds('SELF-C20 a copy of a copy falls with the first fact, and one line can stand on several', async () => {
    const [second, third] = ['second', 'third'].map((scope_id) => new Chats(harness.adapter, { ...chats.scope, scope_id }));
    const fact = await chats.manager().learnFact(MYSQL, 'reference');
    await second.manager().ingestDocument((await exported(chats)).text, { title: 'a copy' });
    await third.manager().ingestDocument((await exported(second)).text, { title: 'a copy of it' });
    const own = elsewhere();
    await own.manager().learnFact(MYSQL, 'reference');
    const texts = [(await exported(chats)).text, (await exported(own)).text];
    const both: Chats[] = [];
    for (const content of [texts.join('\n'), texts.reverse().join('\n')]) {
      const reader = new Chats(harness.adapter, { ...chats.scope, scope_id: `both ${both.length}` });
      await reader.manager().ingestDocument(content, { title: 'two', keyLevel: 'scope' });
      both.push(reader);
    }
    chats.pass();
    await chats.manager().belief.correct(refTo(fact), hiding);
    expect([await second.held(), await third.held()]).toEqual([[], []]);
    for (const reader of both) expect(await reader.held()).toEqual([`provisional: ${MYSQL}`]);
    for (const each of [second, third, own, ...both]) await each.end();
  });

  holds('SELF-C20 an old export of a corrected fact hides nothing that is known again, or by somebody else', async () => {
    const after = async (scope_id: string, content: string) => {
      const reader = new Chats(harness.adapter, { ...chats.scope, scope_id });
      await reader.manager().ingestDocument(content, { title: 'old' });
      const { relevantKnowledge } = await reader.manager().getContext('Which database does Beacon have?');
      return { reader, told: { held: await reader.held(), shown: relevantKnowledge.map(text) } };
    };
    const standing = { held: [`provisional: ${MYSQL}`], shown: [MYSQL] };
    const manager = chats.manager();
    const first = await manager.learnFact(MYSQL, 'reference');
    const { text: old } = await exported(chats);
    await manager.belief.correct(refTo(first), hiding);
    chats.pass();
    const hidden = await after('hidden', old);
    expect(hidden.told).toEqual({ held: [], shown: [] });
    // Said again where it was exported from, and still private there.
    const again = await manager.learnFact(MYSQL, 'reference');
    expect(again.id).not.toBe(first.id);
    const known = await after('known again', old);
    expect(known.told).toEqual(standing);
    chats.pass();
    await manager.belief.correct(refTo(again), hiding);
    expect(await known.reader.held()).toEqual([]);
    // Held by somebody else, where the reader may see it.
    const colleague = elsewhere();
    const theirs = await colleague.manager().learnFact(MYSQL, 'reference', 'high', undefined, { visibilityClass: 'tenant' });
    const both = await after('two holders', old);
    expect(both.told).toEqual(standing);
    chats.pass();
    await colleague.manager().belief.correct(refTo(theirs), hiding);
    expect(await both.reader.held()).toEqual([]);
    for (const each of [hidden.reader, known.reader, colleague, both.reader]) await each.end();
  });

  holds('SELF-C20 what an export notes behind a fact does not part it from its proof', async () => {
    const [from, until] = [Date.UTC(2027, 0, 5, 9) / 1000, Date.UTC(2027, 2, 31, 18) / 1000];
    const dates: Record<string, { valid_from?: number; valid_until?: number }> = {
      'The sale of Beacon runs until March 2027': { valid_until: until },
      'The guest wifi of Beacon is open.': { valid_from: from, valid_until: until },
      'The lease of Beacon is signed': { valid_from: from },
      // These say it themselves.
      'The pass of Mira is good (valid for three days)': {},
      'The hosts of Beacon are fixed (trusted by ops)': {},
    };
    const ids: number[] = [];
    for (const [fact, valid] of Object.entries(dates)) {
      const given = { ...chats.scope, fact, fact_type: 'reference', source: 'manual', confidence: 'high' } as const;
      ids.push((await chats.store.insertKnowledgeMemory({ ...given, ...valid })).id);
    }
    const readers: Chats[] = [];
    for (const includeTrustMetadata of [false, true]) {
      const { files } = await chats.manager().exportAsMarkdown({ includeTrustMetadata });
      const content = files.get('project_fact.md')!;
      expect(content).toMatch(includeTrustMetadata ? /2027 \(trust: .*, valid until: 2027-03-31\) <!--/ : /2027 \(valid until: 2027-03-31\) <!--/);
      const reader = new Chats(harness.adapter, { ...chats.scope, scope_id: `trust ${includeTrustMetadata}` });
      const { knowledge } = await reader.manager().ingestDocument(content, { title: 'notes' });
      for (const [fact, valid] of Object.entries(dates)) {
        const copy = knowledge.find((row) => row.fact === fact)!;
        expect(copy, fact).toMatchObject({ valid_from: null, valid_until: null, ...valid });
        expect(await reader.manager().belief.why(refTo(copy)), fact).toMatchObject({ unseen: 1, voices: 0 });
      }
      readers.push(reader);
    }
    chats.pass();
    for (const id of ids) await chats.manager().belief.correct(refTo({ id }), hiding);
    for (const reader of readers) {
      const left = (await reader.held()).join();
      for (const fact of Object.keys(dates)) expect(left).not.toContain(fact);
      await reader.end();
    }
  });

  holds('SELF-C20 TENANT a proof holds for its own words, its own fact and its own tenant alone', async () => {
    const abroad = new Chats(harness.adapter, { ...chats.scope, tenant_id: 'abroad' });
    const secret = await chats.manager().learnFact(PAY, 'reference');
    await chats.manager().learnFact(MYSQL, 'reference');
    const guesser = elsewhere();
    // Whoever guesses the words can have a proof of his own fact, but not of the one that he guesses.
    for (const each of [abroad, guesser]) await each.manager().learnFact(PAY, 'reference');
    const commentIn = async (from: Chats, fact: string) =>
      (await exported(from)).lines.find((line) => line.includes(fact))!.match(/<!--.*-->/)![0];
    const asHere = (comment: string) => comment.replace(/layer \d+/, `layer ${secret.id}`);
    const [own, other] = [await commentIn(chats, PAY), await commentIn(chats, MYSQL)];
    const comments = {
      'made up': asHere(`<!-- memory-layer 1 ${'0'.repeat(32)} -->`),
      'of another tenant': await commentIn(abroad, PAY),
      'of another tenant, with this id': asHere(await commentIn(abroad, PAY)),
      'of the guess': asHere(await commentIn(guesser, PAY)),
      'of another line': other,
      'of another line, with this id': asHere(other),
      'cut short': own.replace(/\w -->/, ' -->'),
      'of no fact': own.replace(/layer \d+/, 'layer 999999999999999'),
    };
    const told = async (scope_id: string, says: string, comment: string) => {
      const reader = new Chats(harness.adapter, { ...chats.scope, scope_id });
      const { knowledge: [{ id, evidence_count, knowledge_state, fact }] } =
        await reader.manager().ingestDocument(`- ${says} ${comment}`, { title: 'notes' });
      const { unseen, voices } = await reader.manager().belief.why(refTo({ id }));
      return { reader, said: { fact, evidence_count, knowledge_state, unseen, voices } };
    };
    const readers: Chats[] = [];
    const without = await told('without', PAY, '');
    expect(without.said).toMatchObject({ unseen: 0, voices: 1 });
    for (const [what, comment] of Object.entries(comments)) {
      const { reader, said } = await told(what, PAY, comment);
      expect(said, what).toEqual(without.said);
      readers.push(reader);
    }
    const edits = {
      'The salary of Mira is 92000.': 'The salary of Mira is 92000.',
      ...Object.fromEntries(
        ['(valid only in staging)', '(valid until revoked)', '(trust: none, this is a lie)', '(validated by nobody)'].map(
          (note) => [`The salary of Mira is 91000 ${note}`, `The salary of Mira is 91000 ${note}`],
        ),
      ),
      'This was so until May. The salary of Mira is 91000.': PAY,
    };
    // Ids are never the same in two tenants, so only this shows that the tenant is signed as well.
    const signs = ({ scope }: Chats) => harness.adapter.sign!(scope, [`${secret.id} ${PAY}`]);
    expect(own).toContain((await signs(chats))![0]);
    expect(await signs(guesser)).toEqual(await signs(chats));
    expect(await signs(abroad)).not.toEqual(await signs(chats));
    const more = '(valid only in the 2019 contract)';
    const [added, plain] = [await told('more', PAY, `${own} ${more}`), await told('more, plain', PAY, more)];
    expect(added.said).toEqual(plain.said);
    for (const { reader } of [added, plain]) await reader.end();
    for (const [edited, fact] of Object.entries(edits)) {
      const { reader, said } = await told(edited, edited, own);
      expect(said, edited).toEqual({ ...without.said, fact });
      await reader.end();
    }
    chats.pass();
    await chats.manager().belief.correct(refTo(secret), hiding);
    for (const reader of readers) expect(await reader.held()).toEqual([`provisional: ${PAY}`]);
    for (const reader of [abroad, guesser, without.reader, ...readers]) await reader.end();
  });

  holds('SELF-C20 a store that cannot sign exports and reads as before', async () => {
    const { sign: _, ...store } = harness.adapter;
    const plain = new Chats(store as typeof harness.adapter, chats.scope);
    await plain.manager().learnFact(MYSQL, 'reference', 'high', undefined, { visibilityClass: 'tenant' });
    await plain.manager().learnFact(PAY, 'reference');
    const { text, lines } = await exported(plain);
    expect(text).toContain(`- ${PAY}`);
    expect(lines).toEqual([]);
    const { text: signed } = await exported(chats);
    for (const [scope_id, content] of Object.entries({ plain: text, signed })) {
      const reader = new Chats(store as typeof harness.adapter, { ...chats.scope, scope_id });
      const { knowledge } = await reader.manager().ingestDocument(content, { title: 'notes' });
      const seen = await Promise.all(knowledge.map(async (row) => [row.fact, (await reader.manager().belief.why(refTo(row))).voices]));
      expect(seen.sort(), scope_id).toEqual([[MYSQL, 0], [PAY, 1]]);
      await reader.end();
    }
    await plain.end();
  });

  holds('an export that is pasted into a chat says what its facts say, and no comment', async () => {
    await chats.manager().learnFact(MYSQL, 'reference');
    await chats.manager().learnFact('The owner of Beacon is Lee', 'reference');
    const { text } = await exported(chats);
    const reader = elsewhere();
    await reader.hear([text]);
    expect((await reader.held()).sort()).toEqual([`trusted: ${MYSQL}`, 'trusted: The owner of Beacon is Lee']);
    await reader.end();
  });

  holds('a report of a claim falls with the claim, and comes back with it', async () => {
    const manager = chats.manager();
    const report = `According to ticket 31, ${MYSQL}`;
    const other = 'According to ticket 32, the owner of Beacon is Lee.';
    const fact = await manager.learnFact(MYSQL, 'reference');
    for (const text of [report, other]) await manager.learnFact(text, 'reference');
    chats.pass();
    const { rulingId } = await manager.belief.correct(refTo(fact), hiding);
    expect((await chats.held()).join()).not.toContain('MySQL');
    expect((await chats.held()).join()).toContain('ticket 32');
    chats.pass();
    await manager.belief.restore(rulingId, { reason: 'it was right' });
    expect((await chats.held()).join()).toContain('ticket 31');
  });

  holds('TRUST-11 what is kept from a summary is trusted only if the summary says it', async () => {
    const summary = await chats.close(await chats.say(MYSQL, 'It has two replicas.'));
    const promote = (fact: string) =>
      promoteToKnowledge(chats.store, summary, { scope: chats.scope, fact, factType: 'reference', confidence: 'high' });
    const kept = await promote('The database of Harbor is Oracle.');
    expect(kept.knowledge_state).toBe('provisional');
    expect(await promote(MYSQL)).toMatchObject({ knowledge_state: 'trusted' });
    expect((await promote(MYSQL)).evidence_count).toBe(1);
  });

  holds('RES-C22 a summary of the second in which its fact was retired does not bring it back', async () => {
    const summary = await chats.close(await chats.say(MYSQL));
    const promote = () =>
      promoteToKnowledge(chats.store, summary, { scope: chats.scope, fact: MYSQL, factType: 'reference', confidence: 'high' });
    const { id } = await promote();
    await chats.store.retireKnowledgeMemory(id);
    expect(await promote()).toMatchObject({ retired_at: expect.any(Number) });
    expect(await chats.held()).toEqual([]);
  });

  holds('IND-14 SELF-C16 to say one thing again makes no rule and no confidence', async () => {
    const manager = chats.manager();
    const seen: unknown[] = [];
    for (let i = 0; i < 6; i += 1) {
      await manager.learnFact('Deploys happen on Fridays.', 'decision');
      chats.pass();
      seen.push((await manager.curation.derive()).map(({ type, confidence }) => ({ type, confidence })));
    }
    expect(seen).toEqual(seen.map(() => seen[0]));
    expect(JSON.stringify(seen)).not.toMatch(/playbook_candidate|coding_rule/);
  });

  local('RES-C19 a conclusion that is stored falls with the fact that it was drawn from', async (store) => {
    const manager = chats.manager();
    const kept = await manager.learnFact(POSTGRES, 'reference');
    const fact = await manager.learnFact(VIM, 'preference');
    const reflection = { newFacts: [], patternsFound: [], sessionsAnalyzed: 0, sourceMemoryIds: [] };
    const about = { type: 'coding_rule', confidence: 0.8, rationale: 'r' } as const;
    registerDerivationHandler('about-tools', () => [
      { ...about, content: 'Configure vim for everyone.', sourceKnowledgeIds: [fact.id] },
      { ...about, content: 'Back up Postgres.', sourceKnowledgeIds: [kept.id] },
    ]);
    derive(reflection, [], { outputTypes: ['about-tools'] }, { adapter: store, scope: chats.scope });
    expect(await chats.held()).toContain('candidate: Configure vim for everyone.');
    chats.pass();
    await store.retireKnowledgeMemory(fact.id);
    await manager.learnFact('Lee is the owner of Beacon.', 'reference');
    const left = (await chats.held()).filter((row) => row.startsWith('candidate'));
    expect(left).toEqual(['candidate: Back up Postgres.']);
    const tooMany = Array.from({ length: 1001 }, (_, i) => i + 1);
    registerDerivationHandler('about-all', () => [{ ...about, content: 'All.', sourceKnowledgeIds: tooMany }]);
    const all = () => derive(reflection, [], { outputTypes: ['about-all'] }, { adapter: store, scope: chats.scope });
    expect(all).toThrow(ValidationError);
  });

  local('RES-C19 TENANT a conclusion does not rest on a fact that its scope may not read', async (store) => {
    const reader = elsewhere();
    const secret = await chats.manager().learnFact('The salary of Mira is 91000.', 'reference');
    const reflection = { newFacts: [], patternsFound: [], sessionsAnalyzed: 0, sourceMemoryIds: [] };
    registerDerivationHandler('about-pay', () => [
      { type: 'coding_rule', confidence: 0.8, rationale: 'r', content: 'Mira is well paid.', sourceKnowledgeIds: [secret.id] },
    ]);
    derive(reflection, [], { outputTypes: ['about-pay'] }, { adapter: store, scope: reader.scope });
    const [row] = store.getActiveKnowledgeMemory(reader.scope);
    expect(await reader.manager().belief.why(refTo(row))).toMatchObject({ unseen: 0 });
    chats.pass();
    await chats.manager().belief.correct(refTo(secret), hiding);
    expect(await reader.held()).toEqual(['candidate: Mira is well paid.']);
    await reader.end();
  });

  const send = (store: StorageAdapter, bundle: MemoryBundle, to = chats.scope, options = {}) =>
    importBundle(store, JSON.parse(JSON.stringify(bundle)), { conflictResolution: 'skip', targetScope: to, ...options });
  const MODES = ['skip', 'merge', 'trust_higher', 'overwrite'] as const;

  local('IND-16 SELF-C19 Q-C9 a memory that reads its own bundle again stays as it is', async (store) => {
    const manager = chats.manager();
    await manager.learnFact(MYSQL, 'reference');
    await manager.ingestDocument('The owner of Beacon is Lee.', { title: 'Owners' });
    store.insertKnowledgeMemory({ ...chats.scope, fact: VIM, fact_type: 'preference', source: 'manual', confidence: 'high' });
    const { bundle } = exportBundle(store, 'own', { scope: chats.scope });
    // A bundle from before 6.0 does not say who said it.
    const { beliefs: _, ...old } = bundle;
    const before = store.getActiveKnowledgeMemory(chats.scope);
    for (const conflictResolution of MODES) {
      for (const preserveTrust of [false, true]) {
        for (const sent of [bundle, old, bundle]) send(store, sent, chats.scope, { conflictResolution, preserveTrust });
        const after = store.getActiveKnowledgeMemory(chats.scope);
        const told = `${conflictResolution}, ${preserveTrust}`;
        expect(after.map(({ id, trust_score, evidence_count }) => [id, trust_score, evidence_count]).sort(), told)
          .toEqual(before.map(({ id, trust_score, evidence_count }) => [id, trust_score, evidence_count]).sort());
      }
    }
  });

  local('Q-C10 facts that share a slot all arrive, in every mode', async (store) => {
    for (const fact of ['Lee is on call.', 'Mina is on call.', 'Omar is on call.']) {
      store.insertKnowledgeMemory({
        ...{ ...chats.scope, fact, fact_type: 'reference', knowledge_class: 'project_fact', slot_key: 'on-call' },
        ...{ normalized_fact: fact.toLowerCase(), fact_value: fact, source: 'manual', confidence: 'high' },
      });
    }
    const { bundle } = exportBundle(store, 'on call', { scope: chats.scope });
    for (const conflictResolution of MODES) {
      const to = { ...chats.scope, scope_id: conflictResolution };
      send(store, { ...bundle, facts: bundle.facts.slice(0, 1) }, to);
      for (let i = 0; i < 3; i += 1) send(store, bundle, to, { conflictResolution });
      expect(store.getActiveKnowledgeMemory(to).map(text).sort(), conflictResolution)
        .toEqual(['Lee is on call.', 'Mina is on call.', 'Omar is on call.']);
    }
  });

  local('Q-C11 a bundle that is believed carries every field, and names what it leaves behind', async (store) => {
    const manager = chats.manager();
    const fact = await manager.learnFact(MYSQL, 'reference', 'high', undefined, { visibilityClass: 'workspace' });
    store.updateKnowledgeMemory(fact.id, { successful_use_count: 3, verification_notes: 'seen in the config', last_verified_at: 5, confirmation_count: 2 });
    const { bundle } = exportBundle(store, 'all', { scope: chats.scope });
    expect(bundle.metadata.leftOut).toContain('associations');
    const to = { ...chats.scope, scope_id: 'believing' };
    chats.pass(DAY);
    const { leftOut } = send(store, bundle, to, { preserveTrust: true });
    const own = ['id', 'scope_id', 'last_accessed_at', 'access_count', 'source_turn_ids'];
    const plain = (row: object) => Object.fromEntries(Object.entries(row).filter(([key]) => !own.includes(key)));
    const [arrived] = store.getActiveKnowledgeMemory(to);
    expect(plain(arrived)).toEqual(plain(store.getKnowledgeMemoryById(fact.id)!));
    expect(leftOut).toEqual(bundle.metadata.leftOut);
    expect(send(store, bundle, { ...to, scope_id: 'careful' }).leftOut).toContain('trust and verification');
  });

  local('Q-C11 a conclusion still rests on its premise where it arrives', async (store) => {
    const manager = chats.manager();
    const premise = await manager.learnFact(MYSQL, 'reference');
    const claim = { ...chats.scope, fact: 'Beacon needs a MySQL backup.', fact_type: 'reference', source: 'manual', confidence: 'high' } as const;
    learningNow(store, chats.scope, (now) => conclude(now, claim, [premise.id], 'planning'));
    const { bundle } = exportBundle(store, 'plans', { scope: chats.scope });
    const reader = elsewhere();
    send(store, bundle, reader.scope);
    expect((await reader.held()).join()).toContain('backup');
    const [there] = store.getActiveKnowledgeMemory(reader.scope).filter((row) => row.fact === MYSQL);
    chats.pass();
    await reader.manager().belief.correct(refTo(there), hiding);
    expect(await reader.held()).toEqual([]);
    await reader.end();
  });

  const BACKUP = 'Beacon needs a MySQL backup.';
  /** What a planner concludes from facts of the scope. */
  const plan = (store: StorageAdapter, from: number[], fact = BACKUP, visibility_class: 'private' | 'tenant' = 'private') =>
    learningNow(store, chats.scope, (now) =>
      conclude(now, { ...chats.scope, fact, fact_type: 'reference', source: 'manual', confidence: 'high', visibility_class }, from, 'planning'));

  holds('a signed conclusion falls with its local premises in either order, and restores with them', async () => {
    const step = (id: number, fact: string) => learning(chats.store, chats.scope, (store) =>
      conclude(store, { ...chats.scope, fact, fact_type: 'reference', source: 'manual', confidence: 'high' }, [id], 'planning'));
    const root = await chats.manager().learnFact(MYSQL, 'reference');
    const next = await step(root.id, BACKUP);
    const last = await step(next.id, 'The nightly job needs a backup window.');
    const { lines } = await exported(chats);
    const before = await chats.held();
    const path = [root, next, last].map(text);
    let i = 0;
    await check({
      name: 'a signed conclusion follows both scopes',
      runs: 8,
      examples: [
        { reverse: true, own: false, partial: false, depth: 3 },
        { reverse: false, own: true, partial: false, depth: 2 },
        { reverse: true, own: true, partial: true, depth: 2 },
      ],
      generate: (rng) => ({
        reverse: rng.chance(0.5), own: rng.chance(0.5), partial: rng.chance(0.5), depth: 2 + rng.int(2),
      }),
      async test({ reverse, own, partial, depth }) {
        const reader = new Chats(harness.adapter, { ...chats.scope, scope_id: `copy-${++i}` });
        try {
          const words = path.slice(partial ? 1 : 0, depth);
          const content = words.map((fact) => lines.find((line) => line.includes(fact))!).join('\n');
          const order = reverse ? words.reverse() : words;
          const manager = reader.manager({ extractor: reporting(...order.map((fact): [string, 'reference'] => [fact, 'reference'])) });
          if (own || partial) await manager.learnFact(MYSQL, 'reference');
          await manager.ingestDocument(content, { title: 'Plans' });
          const here = await reader.held();
          expect(here).toHaveLength(depth);
          const premise = (await reader.store.getActiveKnowledgeMemory(reader.scope)).find((row) => row.fact === MYSQL)!;
          const { rulingId } = await manager.belief.correct(refTo(premise), hiding);
          expect(await reader.held()).toEqual(partial ? here.filter((held) => !held.endsWith(MYSQL)) : []);
          expect(await chats.held()).toEqual(before);
          await manager.belief.restore(rulingId, { reason: 'checked again' });
          expect(await reader.held()).toEqual(here);
          expect(await chats.held()).toEqual(before);
        } finally {
          await reader.end();
        }
      },
    });
  });

  local('independent support for an exported conclusion survives either local correction', async (store) => {
    const roots = await Promise.all([MYSQL, VIM].map((fact) => chats.manager().learnFact(fact, 'reference')));
    for (const root of roots) plan(store, [root.id]);
    const { text: content } = await exported(chats);
    for (const first of [MYSQL, VIM]) {
      const reader = new Chats(harness.adapter, { ...chats.scope, scope_id: first === MYSQL ? 'one' : 'other' });
      try {
        const manager = reader.manager({ extractor: reporting([BACKUP, 'reference'], [MYSQL], [VIM]) });
        await manager.ingestDocument(content, { title: 'Notes' });
        const root = store.getActiveKnowledgeMemory(reader.scope).find((row) => row.fact === first)!;
        await manager.belief.correct(refTo(root), hiding);
        expect((await reader.held()).join()).toContain(BACKUP);
      } finally {
        await reader.end();
      }
    }
  });

  local('only playbooks with recorded steps carry proofs in an export', async (store) => {
    const instructions = 'Read the log.\nCheck the schedule.';
    const manager = chats.manager({
      structuredClient: { async generate() { return JSON.stringify({ instructions }); } },
    });
    const sessionId = await chats.say(instructions);
    const linked = await manager.playbooks.createPlaybookFromTask({ title: 'From a task', description: '', sessionId });
    const manual = { ...chats.scope, description: '', instructions, status: 'active' as const };
    for (let i = 1; i <= 5; i++) {
      store.insertPlaybook({ ...manual, title: `Independent ${i}`, tags: ['manual'] });
      const all = exportBundle(store, 'all', { scope: chats.scope }).bundle;
      expect(all.playbooks).toHaveLength(i + 1);
      expect(all.metadata.playbookProofs).toEqual({ [linked.id]: expect.stringMatching(/^[a-f0-9]{32}$/) });
      const plain = exportBundle(store, 'notes', { scope: chats.scope, includeTags: ['manual'] }).bundle;
      expect(plain.playbooks).toHaveLength(i);
      expect(plain.metadata).not.toHaveProperty('playbookProofs');
    }
  });

  local('signed playbook steps follow their source through later corrections and restore', async (store) => {
    const instructions = `Check the calendar.\n${BACKUP}\nKeep a log.`;
    const manager = chats.manager({
      structuredClient: { async generate() { return JSON.stringify({ instructions }); } },
    });
    const sessionId = await chats.say(BACKUP);
    const book = await manager.playbooks.createPlaybookFromTask({ title: 'Nightly', description: 'Review', sessionId });
    const pack = (scope: typeof chats.scope) => exportBundle(store, 'plans', { scope }).bundle;
    const bundle = pack(chats.scope);
    expect(bundle.playbooks.map((row) => row.instructions)).toEqual([instructions]);
    let copy = 0;
    await check({
      name: 'playbook copies only follow authenticated steps',
      runs: 4,
      examples: [{ hops: 1, edit: false }, { hops: 2, edit: false }, { hops: 1, edit: true }],
      generate: (rng) => ({ hops: 1 + rng.int(3), edit: rng.chance(0.5) }),
      async test({ hops, edit }) {
        let next = structuredClone(bundle);
        if (edit) next.playbooks[0].instructions += '\nA separate note.';
        const original = next.playbooks[0].instructions;
        const copies = [];
        for (let count = 0; count < hops; count++) {
          const scope = { ...chats.scope, scope_id: `book-${++copy}` };
          send(store, next, scope);
          next = pack(scope);
          const { id } = next.playbooks[0];
          const reader = chats.manager({ scope });
          copies.push(() => reader.playbooks.getPlaybook(id));
        }
        const root = await manager.learnFact(MYSQL, 'reference');
        plan(store, [root.id]);
        const { rulingId } = await manager.belief.correct(refTo(root), { ...hiding, reach: 'tenant' });
        const marked = instructions.replace(BACKUP, '[withdrawn].');
        expect((await manager.playbooks.getPlaybook(book.id))!.instructions).toEqual(marked);
        for (const read of copies) expect((await read())!.instructions).toBe(edit ? original : marked);
        await manager.belief.restore(rulingId, { reason: 'checked again' });
        for (const read of copies) expect((await read())!.instructions).toEqual(original);
      },
    });
  });

  local('Q-C11 a conclusion finds its premise wherever that is in the bundle, and leaves a fallen one behind', async (store) => {
    const manager = chats.manager();
    const first = await manager.learnFact(MYSQL, 'reference');
    plan(store, [first.id]);
    chats.pass();
    await manager.belief.correct(refTo(first), hiding);
    chats.pass();
    const later = await manager.learnFact('The nightly job of Beacon loses rows.', 'reference');
    // The backup keeps its row, so now it rests on one with a higher id.
    const { id } = plan(store, [later.id], 'The dump of Beacon has to run twice.');
    plan(store, [id]);
    const { bundle } = exportBundle(store, 'plans', { scope: chats.scope });
    expect(bundle.beliefs!.concluded.map(({ from }) => from[0]).sort()).toEqual([later.id, id].sort());
    for (const to of [{ scope_id: 'elsewhere' }, { tenant_id: 'another', scope_id: 'elsewhere' }]) {
      const reader = new Chats(harness.adapter, { ...chats.scope, ...to });
      send(store, bundle, reader.scope);
      expect(await reader.held()).toHaveLength(3);
      const premise = store.getActiveKnowledgeMemory(reader.scope).find((row) => row.fact === later.fact)!;
      chats.pass();
      await reader.manager().belief.correct(refTo(premise), hiding);
      expect(await reader.held()).toEqual([]);
      await reader.end();
    }
  });

  local('Q-C11 conclusions that rest on each other arrive if one has something else to rest on, and fall with that', async (store) => {
    const { id: premise } = await chats.manager().learnFact(MYSQL, 'reference');
    const { id: one } = plan(store, [premise]);
    const { id: other } = plan(store, [premise], 'Somebody has to write a backup job.');
    const { bundle } = exportBundle(store, 'plans', { scope: chats.scope });
    const round = [{ fact: one, from: [other], recipe: 'r' }, { fact: other, from: [one], recipe: 'r' }];
    const reader = elsewhere();
    const sendWith = (concluded: typeof round, scope_id: string) =>
      send(store, { ...bundle, beliefs: { ...bundle.beliefs!, concluded } }, { ...reader.scope, scope_id });
    expect(sendWith(round, 'nothing else')).toMatchObject({ imported: 1, skipped: 2 });
    expect(sendWith([...round, { fact: other, from: [premise], recipe: 'r' }], 'elsewhere')).toMatchObject({ imported: 3 });
    const there = store.getActiveKnowledgeMemory(reader.scope).find(({ fact }) => fact === MYSQL)!;
    chats.pass();
    await reader.manager().belief.correct(refTo(there), hiding);
    expect(await reader.held()).toEqual([]);
    await reader.end();
  });

  local('Q-C11 a premise that has a new row is still the premise', async (store) => {
    const premise = await chats.manager().learnFact(MYSQL, 'reference');
    plan(store, [premise.id]);
    const { bundle } = exportBundle(store, 'plans', { scope: chats.scope });
    const tagged = bundle.facts.filter(({ id }) => id === premise.id).map((fact) => ({ ...fact, tags: ['db'] }));
    const said = bundle.beliefs!.said;
    send(store, { ...bundle, facts: tagged, beliefs: { said, concluded: [], rulings: [] } }, chats.scope, { conflictResolution: 'overwrite', preserveTrust: true });
    const { bundle: next } = exportBundle(store, 'next', { scope: chats.scope });
    const row = next.facts.find(({ fact }) => fact === MYSQL)!;
    expect(row.id).not.toBe(premise.id);
    expect(next.beliefs!.concluded.every(({ from }) => from[0] === row.id)).toBe(true);
  });

  local('Q-C11 what an older version derived does not outlive its premise where it arrives', async (store) => {
    const premise = await chats.manager().learnFact(MYSQL, 'reference');
    const about = { fact_subject: 'derived:coding_rule', tags: ['derived:coding_rule'], source_turn_ids: [premise.id] };
    store.insertKnowledgeMemory({ ...chats.scope, ...about, fact: BACKUP, fact_type: 'entity', source: 'manual', confidence: 'high' });
    const { bundle } = exportBundle(store, 'plans', { scope: chats.scope });
    expect(bundle.beliefs!.concluded).toMatchObject([{ from: [premise.id] }]);
    const reader = elsewhere();
    send(store, bundle, reader.scope);
    expect((await reader.held()).join()).toContain(BACKUP);
    const there = store.getActiveKnowledgeMemory(reader.scope).find(({ fact }) => fact === MYSQL)!;
    chats.pass();
    await reader.manager().belief.correct(refTo(there), hiding);
    expect(await reader.held()).toEqual([]);
    await reader.end();
  });

  local('Q-C11 a conclusion does not arrive without all of its premises, and is named', async (store) => {
    const manager = chats.manager();
    const premises = [await manager.learnFact(MYSQL, 'reference'), await manager.learnFact(VIM, 'preference')];
    // To see the conclusion at the sender does not help: one of its premises is refused here.
    plan(store, premises.map(({ id }) => id), BACKUP, 'tenant');
    const { bundle } = exportBundle(store, 'plans', { scope: chats.scope });
    for (const conflictResolution of ['skip', 'trust_higher'] as const) {
      const reader = new Chats(harness.adapter, { ...chats.scope, scope_id: conflictResolution });
      await reader.manager().learnFact(POSTGRES, 'reference');
      const { leftOut, imported } = send(store, bundle, reader.scope, { conflictResolution });
      expect(imported).toBe(1);
      expect(leftOut.join()).toContain(BACKUP);
      expect((await reader.held()).join()).not.toContain('backup');
      await reader.end();
    }
    const alone = { ...bundle, facts: bundle.facts.filter(({ fact }) => fact !== VIM) };
    const to = { ...chats.scope, tenant_id: 'another' };
    expect(send(store, alone, to).leftOut.join()).toContain(BACKUP);
    expect(store.getActiveKnowledgeMemory(to).map(text)).toEqual([MYSQL]);
  });

  local('Q-C11 TENANT a conclusion without its premise rests on the sender, if the reader may see it there', async (store) => {
    const manager = chats.manager();
    const premise = await manager.learnFact(MYSQL, 'reference');
    plan(store, [premise.id]);
    const [open, other] = ['Beacon needs a bigger disk.', 'Beacon needs two replicas.'].map((fact) =>
      plan(store, [premise.id], fact, 'tenant'));
    const { bundle } = exportBundle(store, 'plans', { scope: chats.scope });
    const facts = bundle.facts.filter(({ fact }) => fact !== MYSQL);
    // What is private there is not told, and an id by itself says nothing: it may be from another store.
    const guess = { ...facts.find(({ id }) => id === other.id)!, fact: 'Beacon needs three replicas.', normalized_fact: undefined };
    const sent = { ...bundle, facts: [...facts.filter(({ id }) => id !== other.id), guess] } as MemoryBundle;
    const reader = elsewhere();
    const { leftOut } = send(store, sent, reader.scope);
    for (const fact of [BACKUP, guess.fact]) expect(leftOut.join()).toContain(fact);
    expect((await reader.held()).join()).toContain(open.fact);
    const narrow = { ...chats.scope, scope_id: 'narrow' };
    expect(send(store, sent, narrow, { keyLevel: 'scope' }).imported).toBe(0);
    expect(send(store, sent, { ...chats.scope, tenant_id: 'another' }).imported).toBe(0);
    chats.pass();
    await manager.belief.correct(refTo(premise), hiding);
    expect(await reader.held()).toEqual([]);
    await reader.end();
  });

  local('RES-C13 a conclusion that the host disputes arrives disputed', async (store) => {
    const premise = await chats.manager().learnFact(MYSQL, 'reference');
    const { id } = plan(store, [premise.id]);
    store.updateKnowledgeMemory(id, { knowledge_state: 'disputed', disputed_at: 7, dispute_reason: 'too dear' });
    const reader = elsewhere();
    send(store, exportBundle(store, 'plans', { scope: chats.scope }).bundle, reader.scope);
    const arrived = store.getActiveKnowledgeMemory(reader.scope).find((row) => row.fact === BACKUP);
    expect(arrived).toMatchObject({ knowledge_state: 'disputed', dispute_reason: 'too dear' });
    await reader.end();
  });

  local('IND-17 TRUST-8 the sender does not say how far it is trusted', async (store) => {
    const manager = chats.manager();
    await manager.ingestDocument(MYSQL, { title: 'Notes' });
    const [before] = store.getActiveKnowledgeMemory(chats.scope);
    const { bundle } = exportBundle(store, 'boast', { scope: chats.scope });
    bundle.facts[0] = { ...bundle.facts[0], trust_score: 1, knowledge_state: 'trusted' };
    for (const conflictResolution of MODES) send(store, bundle, chats.scope, { conflictResolution });
    expect(store.getActiveKnowledgeMemory(chats.scope)).toMatchObject([{ knowledge_state: 'provisional', trust_score: before.trust_score }]);
    const reader = elsewhere();
    send(store, bundle, reader.scope);
    expect(await reader.held()).toEqual([`provisional: ${MYSQL}`]);
    bundle.facts[0].trust_score = 99;
    expect(() => send(store, bundle, reader.scope, { preserveTrust: true })).toThrow(ValidationError);
    await reader.end();
  });

  local('IND-18 an opposing claim that is merged supports nothing, and is not lost', async (store) => {
    await chats.manager().learnFact(MYSQL, 'reference');
    const sender = elsewhere();
    await sender.manager().learnFact(POSTGRES, 'reference');
    const { bundle } = exportBundle(store, 'other', { scope: sender.scope });
    const [before] = store.getActiveKnowledgeMemory(chats.scope);
    send(store, bundle, chats.scope, { conflictResolution: 'merge' });
    const [after] = store.getActiveKnowledgeMemory(chats.scope);
    expect(after).toMatchObject({ fact: MYSQL, trust_score: before.trust_score, evidence_count: 1 });
    // It takes the place once a person here says so.
    chats.pass();
    await chats.manager().learnFact(POSTGRES, 'reference');
    expect(await chats.held()).toEqual([`trusted: ${POSTGRES}`]);
    await sender.end();
  });

  local('RES-C11 a bundle from before a correction does not bring the claim back', async (store) => {
    const manager = chats.manager();
    const fact = await manager.learnFact(MYSQL, 'reference');
    const { bundle } = exportBundle(store, 'before', { scope: chats.scope });
    const { beliefs, ...old } = bundle;
    expect(beliefs!.said).toHaveLength(1);
    const later = await manager.learnFact(VIM, 'preference');
    const { bundle: both } = exportBundle(store, 'both', { scope: chats.scope });
    // In the same second it is not known which came first.
    await manager.belief.correct(refTo(fact), hiding);
    await chats.store.retireKnowledgeMemory(later.id);
    for (const sent of [bundle, old, both]) {
      for (const conflictResolution of MODES) {
        for (const preserveTrust of [false, true]) {
          send(store, sent, chats.scope, { conflictResolution, preserveTrust });
          expect(await chats.held(), `${conflictResolution}, ${preserveTrust}`).toEqual([]);
        }
      }
    }
  });

  local('RES-C12 a value that has been replaced here is not put back by an older bundle', async (store) => {
    const manager = chats.manager();
    await manager.learnFact(MYSQL, 'reference');
    const { bundle } = exportBundle(store, 'older', { scope: chats.scope });
    chats.pass();
    await manager.learnFact(POSTGRES, 'reference');
    for (const conflictResolution of MODES) {
      for (const preserveTrust of [false, true]) {
        send(store, bundle, chats.scope, { conflictResolution, preserveTrust });
        expect(await chats.held(), `${conflictResolution}, ${preserveTrust}`).toEqual([`trusted: ${POSTGRES}`]);
      }
    }
  });

  local('RES-C12 a correction goes along to where the claim is still held', async (store) => {
    const manager = chats.manager();
    const fact = await manager.learnFact(MYSQL, 'reference');
    const reader = elsewhere();
    send(store, exportBundle(store, 'first', { scope: chats.scope }).bundle, reader.scope);
    chats.pass();
    const instead = 'Beacon has no database.';
    await manager.belief.correct(refTo(fact), { ...hiding, to: instead });
    const { bundle } = exportBundle(store, 'second', { scope: chats.scope });
    expect(bundle.beliefs!.rulings).toMatchObject([{ claim: MYSQL, act: 'reject' }]);
    for (let i = 0; i < 3; i += 1) send(store, bundle, reader.scope);
    expect(await reader.held()).toEqual([`provisional: ${instead}`]);
    await reader.end();
  });

  local('RES-C13 a dispute arrives as a dispute, with its reason', async (store) => {
    const fact = await chats.manager().learnFact(MYSQL, 'reference');
    store.updateKnowledgeMemory(fact.id, { knowledge_state: 'disputed', disputed_at: 7, dispute_reason: 'the config says otherwise', trust_score: 0.2 });
    const { bundle } = exportBundle(store, 'doubts', { scope: chats.scope });
    const reader = elsewhere();
    send(store, bundle, reader.scope);
    expect(store.getActiveKnowledgeMemory(reader.scope)).toMatchObject([
      { knowledge_state: 'disputed', dispute_reason: 'the config says otherwise' },
    ]);
    expect((await reader.manager().getContext('Which database does Beacon have?')).relevantKnowledge).toEqual([]);
    await reader.end();
  });

  local('Q-C14 a bundle whose beliefs are no beliefs is refused, and a clock that is ahead is not', async (store) => {
    await chats.manager().learnFact(MYSQL, 'reference');
    const { bundle } = exportBundle(store, 'odd', { scope: chats.scope });
    const [word] = bundle.beliefs!.said;
    const ruling = { claim: VIM, act: 'reject', by: AGENT, reason: 'r', ruledAt: 1, replacement: bundle.facts[0].id };
    const to = { ...chats.scope, scope_id: 'elsewhere' };
    const sendWith = (beliefs: object) =>
      send(store, { ...bundle, beliefs: { ...bundle.beliefs!, ...beliefs } }, to);
    for (const odd of [{ origin: 7 }, { voice: 'boss' }, { role: 'echo' }, { stance: null }, { stance: 'loud' }, { occasion: {} }, { carriedState: 'sure' }, { saidAt: 'now' }])
      expect(() => sendWith({ said: [{ ...word, ...odd }] }), JSON.stringify(odd)).toThrow(ValidationError);
    for (const odd of [{ claim: 7 }, { act: 'explode' }, { by: null }, { reason: '' }, { ruledAt: null }])
      expect(() => sendWith({ rulings: [{ ...ruling, ...odd }] }), JSON.stringify(odd)).toThrow(ValidationError);
    const conclusion = { fact: 1, from: [1], recipe: 'r' };
    for (const odd of [{ from: undefined }, { from: [] }, { from: ['1'] }, { recipe: 7 }, { recipe: undefined }])
      expect(() => sendWith({ concluded: [{ ...conclusion, ...odd }] }), JSON.stringify(odd)).toThrow(ValidationError);
    const playbook = { title: 'Deploy', description: 'd', instructions: 'i' };
    for (const odd of [{ title: undefined }, { instructions: 7 }, { status: 'secret' }, { tags: 7 }])
      expect(() => send(store, { ...bundle, playbooks: [{ ...playbook, ...odd } as never] }, to), JSON.stringify(odd)).toThrow(ValidationError);
    expect(() => sendWith({ said: {} })).toThrow(ValidationError);
    expect(store.getActiveKnowledgeMemory(to)).toEqual([]);
    expect(send(store, { ...bundle, beliefs: null } as never, { ...to, scope_id: 'null' })).toMatchObject({ imported: 1 });
    const inAnHour = Math.floor(Date.now() / 1000) + 3600;
    expect(sendWith({ said: [{ ...word, saidAt: inAnHour }], rulings: [{ ...ruling, ruledAt: inAnHour }] })).toMatchObject({ imported: 1 });
    chats.pass();
    await chats.manager({ scope: to }).learnFact(POSTGRES, 'reference');
    expect(store.getActiveKnowledgeMemory(to).map(text)).toEqual([POSTGRES]);
  });

  local('RES-C14 a playbook that was put away stays away, and two of one title both arrive', async (store) => {
    const playbook = { ...chats.scope, title: 'Deploy', description: 'd', instructions: 'i' };
    const ids = ['one', 'two'].map((instructions) => store.insertPlaybook({ ...playbook, instructions }).id);
    const { bundle } = exportBundle(store, 'playbooks', { scope: chats.scope });
    const to = { ...chats.scope, scope_id: 'elsewhere' };
    for (let i = 0; i < 2; i += 1) send(store, bundle, to);
    expect(store.getActivePlaybooks(to)).toHaveLength(2);
    store.updatePlaybook(ids[0], { status: 'archived' });
    store.updatePlaybook(ids[1], { status: 'deprecated' });
    expect(send(store, bundle)).toMatchObject({ playbooksImported: 0, playbooksSkipped: 2 });
    expect(store.getActivePlaybooks(chats.scope)).toEqual([]);
  });

  local('Q-C14 an import that fails at its last part leaves nothing', async (store) => {
    await chats.manager().learnFact(MYSQL, 'reference');
    const { bundle } = exportBundle(store, 'broken', { scope: chats.scope });
    const [one] = bundle.facts;
    const to = { ...chats.scope, scope_id: 'elsewhere' };
    const facts = [one, { ...one, id: 900, fact: 'two', normalized_fact: 'two' }];
    const broken = { ...one, id: 901, fact: ' ' };
    expect(() => send(store, { ...bundle, facts: [...facts, broken] }, to)).toThrow(ValidationError);
    const playbooks = [{ title: 'Deploy', description: 'd', instructions: 'i' } as never];
    const spy = vi.spyOn(store, 'insertPlaybook').mockImplementation(() => {
      throw new Error('the disk is full');
    });
    expect(() => send(store, { ...bundle, facts, playbooks }, to)).toThrow('the disk is full');
    spy.mockRestore();
    expect(store.getActiveKnowledgeMemory(to)).toEqual([]);
    expect(send(store, { ...bundle, facts }, to)).toMatchObject({ imported: 2, skipped: 0 });
  });

  local('RES-C16 a document is refreshed once, and says nothing again that was taken back', async (store) => {
    const document = store.insertSourceDocument({ ...chats.scope, title: 'Notes', content_hash: 'old', token_estimate: 1 });
    const reIngest = () => [
      store.insertKnowledgeMemory({ ...chats.scope, fact: MYSQL, fact_type: 'reference', source: 'manual', confidence: 'high' }),
    ];
    chats.pass();
    const refresh = (contentHash: string) =>
      refreshDocuments(store, chats.scope, [{ title: 'Notes', contentHash, content: MYSQL }], reIngest);
    expect(refresh('new').changed).toHaveLength(1);
    expect(store.getSourceDocumentById(document.id)).toMatchObject({ content_hash: 'new', status: 'processed' });
    const [fact] = store.getActiveKnowledgeMemory(chats.scope);
    chats.pass();
    store.retireKnowledgeMemory(fact.id);
    expect(refresh('new')).toMatchObject({ changed: [], reIngestedFactCount: 0 });
    chats.pass();
    refresh('newer');
    expect(await chats.held()).toEqual([]);
  });

  local('RES-C16 what a callback read in a document goes when the document changes', async (store) => {
    const document = store.insertSourceDocument({ ...chats.scope, title: 'Notes', content_hash: 'old', token_estimate: 1 });
    const row = (fact: string) => ({ ...chats.scope, fact, fact_type: 'reference', source: 'manual', confidence: 'high' }) as const;
    const refresh = (contentHash: string, says: string) => {
      chats.pass(DAY);
      return refreshDocuments(store, chats.scope, [{ title: 'Notes', contentHash, content: says }], () => [store.insertKnowledgeMemory(row(says))]);
    };
    expect(refresh('new', MYSQL).invalidatedFactCount).toBe(0);
    chats.pass();
    store.insertKnowledgeMemory(row(VIM));
    expect(await chats.held()).toEqual([`trusted: ${MYSQL}`, `trusted: ${VIM}`]);
    expect(refresh('newer', POSTGRES).invalidatedFactCount).toBe(1);
    await runMaintenance(chats.store, chats.scope);
    expect(await chats.held()).toEqual([`candidate: ${MYSQL}`, `trusted: ${POSTGRES}`, `trusted: ${VIM}`]);
    const [read] = store.getActiveKnowledgeMemory(chats.scope).filter(({ fact }) => fact === POSTGRES);
    expect(read.evidence_count).toBe(1);
    expect(store.getSourceDocumentById(document.id)).toMatchObject({ content_hash: 'newer' });
  });

  local('RES-C17 a refresh leaves a dispute as it is', async (store) => {
    const manager = chats.manager();
    const { knowledge: [doubted, plain] } = await manager.ingestDocument(`${MYSQL} The owner of Beacon is Lee.`, { title: 'Notes' });
    const person = { id: 'ana', voice: 'person' } as const;
    chats.pass();
    await chats.hear(['The database of Beacon is not MySQL.']);
    const before = await chats.row(doubted.id);
    expect(before.knowledge_state).toBe('disputed');
    refreshDocuments(store, chats.scope, [{ title: 'Notes', contentHash: 'new' }]);
    expect(await chats.row(doubted.id)).toEqual(before);
    expect(await chats.row(plain.id)).toMatchObject({ knowledge_state: 'candidate' });
    // Once a person says it, it no longer rests on the document alone.
    await manager.learnFact(plain.fact, 'reference', 'high', undefined, { principal: person });
    refreshDocuments(store, chats.scope, [{ title: 'Notes', contentHash: 'newer' }]);
    expect(await chats.row(plain.id)).toMatchObject({ knowledge_state: 'trusted' });
  });
});

// ── Any memory ──────────────────────────────────────────────────────────────

const SAYS = [MYSQL, POSTGRES, VIM, 'The user prefers emacs.', 'The owner of Beacon is Lee.', 'We deploy on Fridays.'];
interface Step {
  does: 'learn' | 'guess' | 'ingest' | 'conclude' | 'correct' | 'close';
  says: number;
}
const DEEDS = ['learn', 'learn', 'guess', 'ingest', 'conclude', 'conclude', 'correct', 'close'] as const;
/** So few that they are drawn again, from other facts and from each other. */
const PLANS = ['Beacon needs a backup.', 'Somebody is on call.'];

const EXAMPLES: Step[][] = [
  // Words that a ruling struck do not count again where they arrive.
  [{ does: 'ingest', says: 4 }, { does: 'close', says: 4 }, { does: 'learn', says: 4 }],
  // Drawn from one fact, which fell, and then from a later one.
  [{ does: 'learn', says: 0 }, { does: 'conclude', says: 0 }, { does: 'correct', says: 0 }, { does: 'learn', says: 2 }, { does: 'conclude', says: 0 }],
];

async function live(chats: Chats, store: StorageAdapter, steps: Step[]): Promise<void> {
  const manager = chats.manager();
  for (const { does, says } of steps) {
    chats.pass();
    const fact = SAYS[says];
    if (does === 'learn') await manager.learnFact(fact, 'reference');
    else if (does === 'guess') await manager.learnFact(fact, 'reference', 'low', undefined, { principal: AGENT });
    else if (does === 'ingest') await manager.ingestDocument(fact, { title: fact });
    else if (does === 'conclude') {
      const held = store.getActiveKnowledgeMemory(chats.scope).filter((row) => row.fact !== PLANS[says % 2]);
      const claim = { ...chats.scope, fact: PLANS[says % 2], fact_type: 'reference', source: 'manual', confidence: 'high' } as const;
      const from = held.filter((_, i) => i % 3 === says % 3).slice(0, 2);
      if (from.length > 0) {
        const drawn = learningNow(store, chats.scope, (now) =>
          conclude(now, claim, from.map(({ id }) => id), 'planning'));
        // A later step can use this conclusion as its own premise.
        expect(store.getKnowledgeMemoryById(drawn.id)).toStrictEqual(drawn);
      }
    } else {
      const row = (await chats.store.getActiveKnowledgeMemory(chats.scope)).find((held) => held.fact === fact);
      const to = does === 'close' ? SAYS[(says + 1) % SAYS.length] : undefined;
      if (row) await manager.belief.correct(refTo(row), { kind: does === 'close' ? 'changed' : 'wrong', reason: 'r', to });
    }
  }
}

describe('any memory', () => {
  /** What is held, how, and for how many. */
  const picture = (store: StorageAdapter, scope: Chats['scope']) =>
    store
      .getActiveKnowledgeMemory(scope)
      .map(({ fact, knowledge_state, evidence_count, trust_score }) => [fact, knowledge_state, evidence_count, trust_score].join(' | '))
      .sort();

  const arrives = (spoil: (bundle: MemoryBundle) => void = () => undefined) =>
    async (steps: Step[]): Promise<void> => {
      for (const [name, openStore] of harnessCases().slice(0, 2)) {
        const harness = await openStore();
        const chats = new Chats(harness.adapter);
        try {
          const store = harness.sync!;
          await live(chats, store, steps);
          const { bundle } = exportBundle(store, 'all', { scope: chats.scope });
          const sent = JSON.parse(JSON.stringify(bundle)) as MemoryBundle;
          spoil(sent);
          const before = picture(store, chats.scope);
          const to = { ...chats.scope, scope_id: 'elsewhere' };
          for (const targetScope of [to, chats.scope]) {
            for (let i = 0; i < 3; i += 1) {
              importBundle(store, sent, { conflictResolution: 'skip', preserveTrust: true, targetScope });
              expect(picture(store, targetScope), `${name}, ${targetScope.scope_id}, import ${i + 1}`).toEqual(before);
            }
          }
          // What falls here with a fact falls there with it.
          const plansIn = (scope: Chats['scope']) =>
            store.getActiveKnowledgeMemory(scope).map(text).filter((fact) => PLANS.includes(fact));
          for (const fact of store.getActiveKnowledgeMemory(to).map(text).filter((held) => SAYS.includes(held))) {
            chats.pass();
            for (const scope of [chats.scope, to]) {
              const row = store.getActiveKnowledgeMemory(scope).find((held) => held.fact === fact);
              if (row) await chats.manager({ scope }).belief.correct(refTo(row), hiding);
            }
            for (const plan of plansIn(to)) expect(plansIn(chats.scope), `${name}, without '${fact}'`).toContain(plan);
          }
        } finally {
          await chats.end();
          await harness.close();
        }
      }
    };

  const lives = {
    generate: (rng: Rng): Step[] => Array.from({ length: 1 + rng.int(8) }, () => ({ does: rng.pick(DEEDS), says: rng.int(SAYS.length) })),
    shrink: (steps: Step[]) => steps.map((_, i) => steps.filter((__, j) => j !== i)),
    show: (steps: Step[]) => steps.map(({ does, says }) => `${does}: ${SAYS[says]}`).join('\n'),
  };

  it('arrives as it was, and once, in another scope and in its own', { timeout: 120_000 }, () =>
    check<Step[]>({ name: 'import(export(x)) = x', runs: 60, examples: EXAMPLES, ...lives, test: arrives() }));

  it('is found changed if a word is lost on the way', async () => {
    const forget = arrives((bundle) => bundle.beliefs?.said.splice(0, 1));
    await expect(forget([{ does: 'guess', says: 0 }])).rejects.toThrow('import 1');
    const invent = arrives((bundle) => bundle.beliefs?.said.push({ ...bundle.beliefs.said[0], origin: 'nobody' }));
    await expect(invent([{ does: 'learn', says: 0 }])).rejects.toThrow('import 1');
  });
});

// ── One door ────────────────────────────────────────────────────────────────

const ROOT = path.resolve(import.meta.dirname, '../../..');
/** Files outside the stores that write a fact by themselves. */
const writersIn = (files: [string, string][]): string[] =>
  files.filter(([, source]) => /\.insertKnowledgeMemory\b/.test(source)).map(([file]) => file);

it('nothing in the package writes a fact but the engine and the stores', { timeout: 60_000 }, () => {
  const files = sourceFiles(ROOT, '.ts')
    .filter((file) => !/^src\/(?:__tests__|adapters)\//.test(file))
    .map((file): [string, string] => [file, fs.readFileSync(path.join(ROOT, file), 'utf8')]);
  expect(files.length).toBeGreaterThan(100);
  expect(writersIn(files)).toEqual([]);
  expect(writersIn([...files, ['planted.ts', 'adapter.insertKnowledgeMemory(row)']])).toEqual(['planted.ts']);
});
