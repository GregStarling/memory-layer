/** A database as logical rows: `{ table, row }`, in an order that does not depend on the machine. */
import Database from 'better-sqlite3';

/** What the word indexes hold is made from other rows, and helpers/indexes.ts compares it with them. */
const WORD_INDEX = /_(fts|words)(_data|_idx|_content|_docsize|_config)?$|^word_(index|shelf|count|entry|backlog)$/;

const sqliteTables = (db) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map(({ name }) => name)
    .filter((name) => !WORD_INDEX.test(name));

/** Tables without a row: an upgrade could lose or spoil what they hold and no fixture would show it. */
export function emptySqliteTables(path) {
  const db = new Database(path);
  try {
    return sqliteTables(db).filter((table) => !db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get());
  } finally {
    db.close();
  }
}

export function sqliteRows(path) {
  const db = new Database(path);
  try {
    return sqliteTables(db).flatMap((table) =>
      db
        .prepare(`SELECT * FROM "${table}" ORDER BY rowid`)
        .all()
        .map((row) => ({ table, row: JSON.parse(JSON.stringify(row, encodeBlob)) })),
    );
  } finally {
    db.close();
  }
}

function encodeBlob(key, value) {
  return value?.type === 'Buffer' ? Buffer.from(value.data).toString('base64') : value;
}

export async function postgresRows(client, schema) {
  await client.query("SET TimeZone = 'UTC'");
  const tables = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
    [schema],
  );
  const rows = [];
  for (const { table_name: table } of tables.rows) {
    if (WORD_INDEX.test(table)) continue;
    const result = await client.query(`SELECT to_jsonb(t)::text AS row FROM "${schema}"."${table}" t ORDER BY to_jsonb(t)::text COLLATE "C"`);
    rows.push(...result.rows.map(({ row }) => ({ table, row: JSON.parse(row) })));
  }
  return rows;
}
