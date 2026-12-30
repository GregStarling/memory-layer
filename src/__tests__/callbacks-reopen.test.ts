import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import { createSQLiteAdapter } from '../adapters/sqlite/index.js';
import { wrapSyncAdapter } from '../adapters/sync-to-async.js';
import { memoryOn } from './belief-past.js';
import { latestWord } from './property/kept.js';
import { check } from './property/kit.js';

it('SQLite keeps every changed answer through a reopen before and after checking, until closed', async () => {
  const rooms = ['Oslo', 'Lima', 'Cairo'];
  await check({
    name: 'SQLite pending and recheck survive reopening the file',
    runs: 24,
    generate: (rng) => ({
      number: rng.int(10_000),
      birch: rng.chance(0.5),
      from: rng.int(rooms.length),
      shift: rng.int(rooms.length - 1),
    }),
    test: async ({ number, birch, from, shift }) => {
      const name = birch ? 'Birch' : 'Alder';
      const question = `What is the room of ${name}?`;
      const labels = [`booking ${number}`, `route ${number}`];
      const said = rooms[from];
      const now = rooms[(from + 1 + shift) % rooms.length];
      const directory = mkdtempSync(join(tmpdir(), 'callback-reopen-'));
      const file = join(directory, 'memory.db');
      const later = () => vi.setSystemTime(Date.now() + 60_000);
      // No manager, connection or cached answers pass from one opening to the next.
      const usingFile = async <T>(body: (memory: ReturnType<typeof memoryOn>) => Promise<T>) => {
        const adapter = createSQLiteAdapter(file);
        try {
          return await body(memoryOn(wrapSyncAdapter(adapter), { answerFrom: latestWord }));
        } finally {
          adapter.close();
        }
      };

      vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 5, 9) });
      try {
        const id = await usingFile(async (memory) => {
          await memory.processExchange(`The room of ${name} is ${said}.`, 'Noted.');
          for (const keep of labels) {
            later();
            await memory.getContext(question, { keep });
          }
          expect(await memory.callbacks.pending()).toEqual([]);
          later();
          const { userTurn } = await memory.processExchange(`The room of ${name} is ${now}.`, 'Noted.');
          return userTurn.id;
        });
        const because = { kind: 'superseded', ref: { kind: 'turn', id } };
        const expected = labels.map((label) => ({ label, question, said, now, because }));
        later();
        await usingFile(async ({ callbacks }) => {
          expect(await callbacks.pending()).toEqual(expected);
        });
        await usingFile(async ({ callbacks }) => {
          for (const entry of expected) expect(await callbacks.recheck(entry.label)).toEqual(entry);
          expect(await callbacks.pending()).toEqual(expected);
          await callbacks.close(labels[0]);
        });
        await usingFile(async ({ callbacks }) => {
          expect(await callbacks.pending()).toEqual([expected[1]]);
          await expect(callbacks.recheck(labels[0])).rejects.toThrow('no answer is kept');
          expect(await callbacks.recheck(labels[1])).toEqual(expected[1]);
        });
      } finally {
        vi.useRealTimers();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  });
}, 120_000);
