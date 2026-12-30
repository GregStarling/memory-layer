# Deployment Guide

`memory-layer` can run embedded in-process or as a standalone HTTP/MCP service.

## Embedded Package

Use the package directly when your application already runs in Node.js:

```ts
import { createMemory } from 'ai-memory-layer';

const memory = createMemory({
  adapter: 'sqlite',
  path: './data/memory.db',
  preset: 'ai_ide',
  scope: 'default',
});
```

This is the lowest-friction option for AI IDEs, copilots, and single-service agents.

The zero-config quick path is pure-JS and ephemeral. For durable local storage, install the optional `better-sqlite3` package and pass `adapter: 'sqlite'` with a file path.

## Standalone HTTP Service

Run the built-in server when multiple processes need shared memory:

```bash
npx memory-layer serve \
  --transport http \
  --db ./data/memory.db \
  --preset autonomous_agent \
  --host 0.0.0.0 \
  --port 3100
```

Recommended environment variables:

```bash
MEMORY_DB_PATH=./data/memory.db
MEMORY_TRANSPORT=http
MEMORY_HOST=0.0.0.0
MEMORY_PORT=3100
MEMORY_API_KEY=replace-me
MEMORY_ADMIN_API_KEY=replace-me-admin
```

## Docker

Build and run the provided image:

```bash
docker build -t memory-layer .
docker run --rm \
  -p 3100:3100 \
  -v "$(pwd)/data:/data" \
  -e MEMORY_HOST=0.0.0.0 \
  -e MEMORY_API_KEY=local-dev-key \
  -e MEMORY_ADMIN_API_KEY=local-dev-admin \
  memory-layer
```

The container persists SQLite data under `/data/memory.db`.

## Upgrading

Back up the store first. SQLite upgrades a file when you open it. On PostgreSQL, run
`migratePostgres` before starting the new application. Read the [upgrade guide](UPGRADING.md)
for the behavior changes and rollback procedure.

### Facts from before the upgrade

The debugger can only trace evidence that was recorded. See [how older facts are adopted](UPGRADING.md#facts-from-before-the-upgrade)
for the limits on explanations and replay.

## Erasing a tenant

A correction or `memory.belief.forget` hides information and keeps the original in history.
Physical deletion is irreversible. The following SQLite example assumes a file used **only**
by this library. It removes a tenant from every table with a `tenant_id` column and rebuilds
shared indexes. Stop all users of the file and test on an isolated copy first. A backup or
an export can contain its own copy of the data.

Save this as `erase.mjs` and give it the SQLite filename and exact tenant ID.

```js
import Database from 'better-sqlite3';

const [file, tenant] = process.argv.slice(2);
if (!file || !tenant) throw new Error('Expected a database file and tenant ID');
const db = new Database(file, { fileMustExist: true });
const guards = db
  .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name GLOB '*_no_delete'")
  .all();
const tables = db
  .prepare(
    `SELECT m.name FROM sqlite_master AS m, pragma_table_info(m.name) AS c
     WHERE m.type = 'table' AND m.sql NOT LIKE 'CREATE VIRTUAL%' AND c.name = 'tenant_id'`,
  )
  .pluck()
  .all();
db.transaction(() => {
  db.pragma('defer_foreign_keys = ON');
  for (const { name } of guards) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
  db.prepare(
    `DELETE FROM knowledge_embeddings
     WHERE knowledge_memory_id IN (SELECT id FROM knowledge_memory WHERE tenant_id = ?)`,
  ).run(tenant);
  for (const table of tables) db.prepare(`DELETE FROM "${table.replaceAll('"', '""')}" WHERE tenant_id = ?`).run(tenant);
  // The word indexes keep copies of the words. The next write builds them again from what is left.
  db.exec(`
    INSERT INTO turns_fts (turns_fts) VALUES ('rebuild');
    INSERT INTO knowledge_memory_fts (knowledge_memory_fts) VALUES ('rebuild');
    INSERT INTO playbooks_fts (playbooks_fts) VALUES ('rebuild');
    INSERT INTO fact_words (fact_words) VALUES ('delete-all');
    INSERT INTO turn_words (turn_words) VALUES ('delete-all');
    DELETE FROM word_count;
    DELETE FROM word_shelf;
  `);
  for (const { sql } of guards) db.exec(sql);
})();
db.exec('VACUUM');
db.pragma('wal_checkpoint(TRUNCATE)');
db.close();
```

This example applies to SQLite only. Do not run it against a shared application database.

## What the debugger costs

`bisect`, `branch`, `replay` and `smallestChange` can rebuild historical state multiple times.
The cost depends on how much history must be read and how many alternatives you try.
For large histories, use a copy of the store or schedule the work when other requests can wait.

## MCP Transport

Use the MCP server when integrating with AI tools that speak the Model Context Protocol:

```bash
npx memory-layer serve --transport mcp --db ./data/memory.db --preset ai_ide
```

The server reads and writes on stdio, so it fits directly into MCP-compatible runtimes.

## Production Notes

- Use a file-backed SQLite database or Postgres for durable deployments.
- Install `better-sqlite3` only when you want the durable SQLite path.
- Install `pg` only when you want the hosted Postgres path.
- Treat SQLite as the lowest-friction embedded path. Its semantic retrieval is an in-process scan over local embeddings, which is appropriate for local and moderate-sized workloads but not the strongest scaling path.
- Treat SQLite HTTP/MCP deployments as a single-process service contract. It is the right fit when one runtime owns writes and other components talk to that one service.
- Use Postgres when multiple processes, workers, or hosted instances need to write shared memory concurrently. That is the operationally safe multi-writer path.
- For the strongest hosted retrieval path, use Postgres with the `pgvector` extension enabled and keep the HNSW index that the adapter makes for each dimension. It finds nearly all of the nearest vectors when these lie in groups, as those of texts do, and far fewer when they are scattered evenly. An index that 5.1.0 made misses more; drop it, for example `DROP INDEX emb_hnsw_1536`, and restart the processes: the first vector that one of them stores makes a better index, and no others can be stored meanwhile.
- `createPostgresAdapter(pool, { keepPlans: true })` lets Postgres keep the plan of each query on each connection, which made a context 15 to 20% faster. Leave it off behind a pooler that hands connections from one transaction to another and does not know prepared statements, such as PgBouncer before 1.21.
- Put `MEMORY_API_KEY` behind an API gateway or private network if the service is shared.
- Reserve `MEMORY_ADMIN_API_KEY` for compaction and maintenance automation.
- Keep `bodyLimitBytes` low unless you intentionally ingest large prompts or transcripts.
- Enable SSE consumers on `/v1/events` when you want real-time observability hooks.
