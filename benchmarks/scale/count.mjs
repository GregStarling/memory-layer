// Counts the work a build asks of SQLite: statements run, virtual machine steps and rows stepped by
// full scans (stmtstats.c), rows handed back to the library, and bytes appended to the write-ahead log.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const driver = (dist) => createRequire(path.resolve(dist, 'index.js'));

/** Needs a C compiler; the headers ship with better-sqlite3. */
export function compileCounter(dist, outDir) {
  const headers = path.join(path.dirname(driver(dist).resolve('better-sqlite3/package.json')), 'deps/sqlite3');
  const out = path.join(outDir, 'stmtstats.so');
  execFileSync('cc', ['-shared', '-fPIC', '-I', headers, fileURLToPath(new URL('stmtstats.c', import.meta.url)), '-o', out]);
  return out;
}

/** Call before the library opens `dbPath`. The returned function gives the work since its last call. */
export function countWork(dist, counter, dbPath) {
  const Database = driver(dist)('better-sqlite3');
  const prepare = Database.prototype.prepare;
  const probes = new Map(); // connection -> its stmt_work() statement
  // SQLite drops a statement's counters when it is finalized, so keep each one until it is read.
  let held = [];
  let rows = 0;
  let logged = 0;
  let countingRows = false;

  Database.prototype.prepare = function counted(sql) {
    if (!probes.has(this)) {
      this.loadExtension(counter);
      this.pragma('wal_autocheckpoint = 0'); // so the log only grows, by every page written
      probes.set(this, prepare.call(this, 'SELECT stmt_work()').pluck());
    }
    const statement = prepare.call(this, sql);
    held.push(statement);
    if (!countingRows) countRows(Object.getPrototypeOf(statement));
    return statement;
  };

  function countRows(prototype) {
    countingRows = true;
    const { all, get, iterate } = prototype;
    prototype.all = function (...args) {
      const found = all.apply(this, args);
      rows += found.length;
      return found;
    };
    prototype.get = function (...args) {
      const found = get.apply(this, args);
      if (found !== undefined) rows += 1;
      return found;
    };
    prototype.iterate = function* (...args) {
      for (const row of iterate.apply(this, args)) {
        rows += 1;
        yield row;
      }
    };
  }

  return function take() {
    const work = { statements: 0, steps: 0, scanned: 0 };
    const returned = rows;
    for (const [db, probe] of probes) {
      if (!db.open) continue;
      const [statements, steps, scanned] = JSON.parse(probe.get());
      work.statements += statements;
      work.steps += steps;
      work.scanned += scanned;
    }
    const size = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    const bytesWritten = Math.max(0, size - logged);
    logged = size;
    held = [];
    rows = 0;
    return { ...work, rows: returned, bytesWritten };
  };
}
