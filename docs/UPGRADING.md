# Upgrading from 5.1.0

This guide covers the upgrade from 5.1.0 to 6.0.0, changes in behavior and how to roll back.
If you installed 5.0.0 from npm, also review the [5.1.0 changes](../CHANGELOG.md#510---2026-12-23).

The current schemas are SQLite 25 and PostgreSQL 24. An upgrade keeps existing receipt
and notice history. Saved answers need an explicit reader. Automatic rechecking is off by default.
See [When an answer changes](../README.md#when-an-answer-changes).

## What you have to do

**In memory**: nothing.

**SQLite**: nothing before you start. Opening the file adds columns and empty tables. Back the file up
first: 5.1.0 does not open it afterwards without the step in [Going back](#going-back-to-510).

**Postgres**: run the upgrade once. The adapter never changes a schema by itself.

```bash
MEMORY_DATABASE_URL=postgres://user@host:5432/memory_layer node --input-type=module -e "
  import pg from 'pg';
  import { migratePostgres } from 'ai-memory-layer/adapters/postgres';
  const pool = new pg.Pool({ connectionString: process.env.MEMORY_DATABASE_URL });
  await migratePostgres(pool);
  await pool.end();
"
```

- Take a backup first. Connect directly to the server, not through a pooler that shares sessions between transactions.
- Run it as often as you like and from several processes at once: they take turns, and a finished upgrade is left alone.
- Writers wait while the tables are changed, which all happens in one transaction. Then the event log, the turns and the facts get their new indexes while others write, and last the words of all texts are indexed, 1,000 texts or 200 KB at a time. Each batch holds up the writers of one tenant only, for about a second on a busy laptop. If any of this is cut short, run the command again: it goes on where it was.
- Until all of it is done, contexts and searches read every fact or text of their scope: the same results, only slower.
- `psql -f src/adapters/postgres/schema.sql` gives the same schema, but writers wait until the indexes are built, and the words are left to later writes. Run `migratePostgres` afterwards to have them all at once.
- The word index takes about as much room as the event log: 820 MB for 100,000 facts and 100,000 turns of 30 words.
- `docker compose up` runs the command before it starts the server.

Until the database is upgraded, everything that 5.1.0 could do keeps working. What the facts of that
time rest on is held in the process and lost when it ends, with one warning. The new questions, such as
`memory.belief`, throw `SchemaUpgradeRequiredError`. No restart is needed after the upgrade, except
for adapters with `keepPlans`: each of their connections may refuse a query once with "cached plan
must not change result type".

**Then, for either database**, run `runMaintenance` once when nobody waits for it. It gives every
older fact the record of where it came from. See [Facts from before the upgrade](#facts-from-before-the-upgrade).

## What behaves differently

Numbers are stable names for the changes; the changelog and the tests use them.

| # | What changes for you | Why | To keep the old behaviour |
|---|---|---|---|
| B1 | What a document or a promoted answer says is `provisional`, not `trusted`. It is still shown, labelled with its source, and is not retired for being old | Text in a file is not somebody's word | Teach it with `learnFact`, or import a bundle with `preserveTrust` |
| B2 | Maintenance no longer retires trusted facts above `maxActiveKnowledgeItems` (500). The limit now applies to unconfirmed facts only | One pass retired most of a large memory | No setting |
| B3 | Reverification, time and reading never raise the trust of a fact. A dispute stays until somebody says something new | Trust grew without anybody saying anything | No setting |
| B4 | `evidence_count` and `confirmation_count` count independent voices. The same person saying a thing three times is one | Repetition made things look proven | No setting |
| B5 | `getContext` and `search` change no row and write no event. `access_count` counts answers that were given the fact; `successful_use_count` rises only through `recordDecision` | Looking something up changed what was kept | `touchSelectedKnowledge` is accepted and does nothing |
| B6 | Past answers are cut by the order in which things were recorded. `getFactsAt` returns each fact once, oldest first. `exact` is `false` for a second that is not over, for times before the upgrade and for times at which an older version wrote | Later knowledge appeared in answers about earlier times | No setting |
| B7 | Word search ranks the texts of a scope by those texts alone, in every script. Once, on SQLite and Postgres, close results may change places and `rank` has other numbers | The texts of one tenant moved the ranks of another | No setting |
| B8 | `debugTrace.excludedKnowledge` lists the 100 best facts that were weighed and left out, with `excludedTotal` | It grew with every fact | `getContext(question, { listAllExcluded: true })` |
| B9 | Over MCP, operations marked admin are refused unless the admin tools are on. `preserveTrust` counts only when it is exactly `true` and the caller may use it | A hidden tool could be called by name | `--admin-tools`, or `MEMORY_MCP_ADMIN_TOOLS=1` |
| B10 | `learnFact` with a fact that is already held returns the row that holds it | Each repeat made a new row | No setting |
| B11 | On Postgres a superseded row no longer has `retired_at` set, as on the other stores | The three stores disagreed | No setting |
| B12 | A fact that was corrected is left out of contexts, searches and lists. `memory.belief.why` still tells about it, and `memory.belief.branch({ at })` shows the time when it stood | A correction that leaves the old value in sight does not correct | No setting |
| B13 | Nothing changes: a raw adapter insert without `knowledge_state` still stores `trusted` in 6.0 | Listed because it was announced and then withdrawn | |
| B14 | A fact that your code retires stays out, also when an agent or a document repeats it, until a person says it again | A retired claim came back on the next compaction | No setting |
| B15 | One plain statement of a person is enough for a fact to be `trusted`. What an assistant says, or what is only supposed, planned or quoted, is not | Trust depended on how often a sentence was seen | No setting. `voiceOf` in `createMemory` says whose voice a turn is in |
| B16 | A key that names no voice, a server without a key, and MCP without a voice still speak as a person, as in 5.1.0. What a key or server with voice `model` or `tool` teaches is `provisional` | An agent could make its own guesses into facts | This is the default. Set the voice for autonomous agents: see [SECURITY.md](SECURITY.md#who-is-speaking) |
| B17 | `transaction()` of a wrapped synchronous adapter refuses an async body with `UnsupportedAsyncTransactionError` | It did not roll back, and said nothing | Pass a synchronous body, or use an asynchronous adapter |
| B18 | Turns, facts and documents with a NUL or half a surrogate pair are refused. Over HTTP and MCP a new tenant cannot have a scope name with unusual outer whitespace, such as a no-break space | Two names that look alike were one tenant, and one store could not hold the text | Tenants that already hold such names can still use them in 6.0 |
| B19 | A request that reads wider than its key's ceiling is answered with `403`, also when the width comes from a view, a contract or the server's default | A narrow key could read a whole tenant | Raise the key's `maxCrossScopeLevel` |
| B20 | Over HTTP and MCP, an id of another tenant or scope gets the same answer as an id nobody has. The library still throws `ScopeMismatchError` | The answer told whether the id existed | No setting |
| B21 | `derive` refuses a conclusion that names more than 1,000 facts, with a `ValidationError` | The list was cut without a word | No setting |
| B22 | `limit` must be a positive whole number. `getDueReverification` and `runReverification` refuse `0`, negatives, fractions and `Infinity`, on every store | Each store made something different of them | No setting |
| B23 | Facts that were `trusted` only because the 2.0.0 upgrade added the column are `provisional` | Nobody had judged them | Say them again, or `learnFact` them |
| B24 | Summaries that 5.1.0 never read for facts are read after the upgrade, a few at a time, so old facts may appear, dated when they were said | What was said had been lost | No setting |
| B25 | A playbook from a session without turns is a draft. A playbook that loses a line to a correction becomes a draft | A playbook kept saying what was corrected | Publish it again with `updatePlaybook` |

### Also different

**What goes into memory**

- The built-in extractors keep whole sentences as they were said, instead of fragments of a summary. Questions, and what an assistant says, are not kept as facts; the turns stay, and recall finds them. Code that matched the old fragments has to be adapted. The `legacy` option of `createRegexExtractor` does nothing.
- A later statement takes the place of an earlier one in more cases ("Omar leads the design team now"). Where that is not certain, both stay and the earlier one is `disputed`.
- Teaching, ingesting, importing, promoting, deriving and refreshing go through the same checks as compaction, so what was taken back stays out whichever way it comes.
- An import happens whole or not at all. Importing the same bundle again changes nothing, and a bundle from before a correction does not undo it. An imported fact is `trusted` only with `preserveTrust`.
- `processExchange` stores an answer without text as `(no text)` on every store.

**What comes out**

- With a question, the context also holds what was actually said that bears on it (`context.recall`, "What Was Said" in the prompt). `contextPolicy.recallTokenBudget: 0` turns it off.
- The prompt is shorter: empty sections are not printed and nothing is printed twice. Send `formatContextForPrompt` together with `context.activeTurns`, or pass a context with `activeTurns: []`.
- Prompts stand between two marker lines, `<memory-layer id=...>` and `</memory-layer id=...>`. A prompt that is logged or pasted back teaches nothing. A host that compares prompt text has to allow for them (18 tokens).
- `tokenBudget` counts the whole prompt, the active turns included, so with a very small budget less fits.
- The state of a session is worked out when it is read. No `session_state` rows are written; read `(await memory.getContext()).sessionState`.
- `context.receipt` says what an answer was built from, and the next assistant turn is stored with it.
- Facts that rank equal come in the same order on every store. Active facts come in order of last access, with the newest ID first on ties. Active summaries and evidence come newest first. If a prompt has space for one item, a different item can now fit.
- When inserting candidates or evidence directly, create the rows they refer to first. The in-memory adapter now checks those references before inserting any of the batch.
- PostgreSQL still stores creation times as whole seconds, rounded down. Keep your own finer timestamp if two writes within the same second need to be distinguished by time.
- In memory, turns and facts that are returned are frozen, and dates inside metadata come back as ISO strings. A `limit` of `0` is refused by lists that took it before.
- Work items, claims, handoffs, governance, playbooks, associations, documents, compaction logs and the monitor answer alike on all stores. The changelog lists each difference from 5.1.0.

**Servers**

- `GET /v1/search` without `q` for a tenant that the key may not use answers `403`, not `400`.
- A duplicate association is answered with `409` and a malformed bundle with `400`, not `500`.

**Your own SQL**

- The event log and the belief tables refuse changes to what was recorded. To erase a tenant with your own SQL, follow [Erasing a tenant](DEPLOYMENT.md#erasing-a-tenant).

## Facts from before the upgrade

Each older fact gets a record of where it came from. No fact changes its state by that, except as B23
says.

- Every write of a tenant does some of it, 200 facts in a file and 100 on Postgres, right after its own work. On Postgres a write inside `transaction()` does none.
- A retirement needs only the record of its own fact, so it does not wait for the others. What rests on the retired fact goes out with the next such call.
- An answer does not wait either. Until all facts of its tenant are done, it is stored without a receipt, so a later correction does not name it and `replay` leaves it out. The log says so each time (`memory.receipt.lost`).
- The first call that learns a fact, corrects something or asks about beliefs waits until all facts of its tenant are done: a tenth of a second for 1,000 facts, about half a minute for 100,000 on a busy laptop. `learnFact`, a compaction that extracts facts, an ingested document and `runMaintenance` are such calls. `runMaintenance` does all that is left, 1,000 at a time, each batch in a transaction of its own, so other processes can write in between and a process that is stopped goes on where it was. On SQLite the process that makes the call answers nothing else until it is done. Do not call it inside `transaction()`. An empty program is enough: `adapter.runBeliefProgram(function* () {}, scope)`.

Opening an old SQLite file changes no rows. Before its first write, two indexes on the event log are
created and the full-text indexes of 5.1.0 make way for one that ranks each scope by its own texts.
The indexes are created in one step, and nobody else can write until they are done: about 5 seconds
for a file of 1 GB, and nearly 3 minutes for one of 13 GB on a busy laptop. The words follow in
batches of 1,000 rows. Until they are complete, a search reads all texts of its scope: the same
results, only slower.

An older version did not record why a fact was retired, nor whether a summary was ever read.
`readUpgradeReport(store, scope)` lists both. Retire a listed fact once more if it was wrong: then it
stays out when somebody repeats it.

A question about a time before the upgrade is answered with `exact: false`, and may rank and count
tokens differently from what 5.1.0 said then.

## Running 5.1.0 and this version side by side

Both can use an upgraded Postgres database, for example during a rolling deployment.

- Events keep their order, whichever version writes them.
- A fact that 5.1.0 adds is used by its own state until this version learns something, corrects something or runs maintenance for that tenant. If it repeats a claim that was rejected, it goes out then.
- A fact that 5.1.0 retires is only put away: nothing records that it was wrong, and what was derived from it stays.
- A text that 5.1.0 writes is indexed with the next write of this version for that tenant. Until then, searches of the tenant read all of its texts.
- 5.1.0 may meet a deadlock error where this version tries again by itself. Repeat the call.
- An event of this version may leave out the state `before` and name the earlier event in `before_event_id`. Read events through this version when you need that state.

A SQLite file cannot be used by both: 5.1.0 refuses it until it is stamped back.

### Dates after 2038

Tables made by 5.1.0 or earlier hold dates and ids in 32 bits. A date that does not fit is left out of
the fact and reported. `widenPostgresColumns(pool)`, from `ai-memory-layer/adapters/postgres`, makes
room. It rewrites every table while nobody else can use it, so plan for downtime, and stop all
processes of 5.1.0 first: they cannot read the wider ids.

## Going back to 5.1.0

**Postgres**: start 5.1.0 on the upgraded database. It needs no change and ignores the new tables. Do
not go back after `widenPostgresColumns`.

For that, Postgres still fills the `search_vector` columns that 5.1.0 searches; this version does not
read them. Once no process of 5.1.0 is left and you will not go back,
`ALTER TABLE turns DROP COLUMN search_vector CASCADE` frees their room and makes writes cheaper, after
`DROP TRIGGER trg_turns_search ON turns`. The same goes for `knowledge_memory` and `playbooks`.

**SQLite**: stop every process that uses the file, copy it, and stamp it with the schema number of
5.1.0:

```bash
sqlite3 ./data/memory.db "UPDATE schema_meta SET schema_version = 22"
```

That also fills the word search of 5.1.0, which this version leaves empty. Any other SQLite client with
FTS5 will do.

While 5.1.0 runs, corrections are kept but not enforced, so a rejected claim can be learned again. When
you return to this version, the next correction, retirement or belief call takes up what was written in
between and applies the corrections to it. Until then, a rejected claim that was learned again is in
use.
