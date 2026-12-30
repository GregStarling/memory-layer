# Laws

Generated from `laws.json` by `src/__tests__/property/law-index.ts`; do not edit.
Each law was read out of bugs that this project once had, and names the tests that hold it.
The whole suite fails when one of them is skipped or does not run. The job with a Postgres
server makes the same check of what it runs.

Laws: 78. Tests that pin a law as broken: 3 in manager and storage,
0 in the Experience Compiler.
Laws that only such a test speaks of, so that nothing holds them yet: P-L13.

## R1

Of any set of concurrent writers that each assume the same prior state, at most one commits; a finished or expired holder never blocks or overwrites the next one.

Held by:

- `laws.test.ts`: C-L2 R1 P-L3 XC11: an item has at most one holder, and a free one can always be claimed (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3 XC11: of several callers who race for one change, one wins (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3 XC11: the watermark ends at the newest event (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3 XC11: two calls at once end well, whatever the order of their statements (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3 XC11: who reads the events during two writes and goes on from there misses none (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3: an edit that names a version that has passed is refused (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3: two different contents of a work item never share a version (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- 8c81a6f 0.1: expired/released claim kept the UNIQUE(work_item_id) slot, item unclaimable forever
- 8c81a6f 0.2: PG claim check-then-write, a second actor silently stole an active claim
- 8c81a6f 0.2 race: stale expire stomped a fresh winner, all N racers succeeded
- 8c81a6f 0.7: optimistic lock had no version guard in the UPDATE
- reviewer finding (work-claims-sqlite.test.ts:515): the lock test was sequential and could not fail
- experience-spend.test.ts:73: releasing a guard removed another process's lock

## R2

Every logical operation leaves either all of its effects (rows, events, derived rows, files) or none, at every possible failure point.

Held by:

- `history.test.ts`: R2 E-L3 C-L1 P-L4 XC10: over a life, a correction whose write fails is made whole or not at all (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: a missing or foreign summary leaves no part of a fact batch (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: an operation that fails leaves nothing behind (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: processExchange stores both turns or neither (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: R2 XC1 E-L3: a revocation that cannot rewrite every file rewrites none

Bugs behind it:

- 19c11e9 2.1: row and event written separately (PG could use two connections)
- 19c11e9 2.2: promotion flipped the candidate outside the knowledge-insert transaction
- memory-phase2-foundations.test.ts:186 finding 6: in-memory batch left a partial prefix
- 8c81a6f 0.3: interrupted v17->v18 rebuild stranded data
- corpus-refresh.test.ts:243: failed restore masked the original error
- experience-cli read-only file: partial multi-file update
- ops-scripts.test.ts:237: colliding import must write nothing

## R3

A read changes nothing observable, and every read path reports the same effective state at the same instant.

Held by:

- `history.test.ts`: E-L7 R3: over a life, a dry run and a branch write nothing (in a life on memory; a life on postgres; a life on sqlite)
- `history.test.ts`: R3 C-L3 P-L6: over a life, a question whose answer is to be kept writes its receipt, the event of that and nothing else
- `history.test.ts`: R3 C-L3 P-L6: over a life, a question writes nothing (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L3 R3 P-L6: reading twice gives the same and writes nothing (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L3 R3: a claim, handoff or fact that has ended stays as it ended (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: R3 P-L6: making a context, searching, recalling and looking back write nothing (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- 19c11e9 2.5: claim list reads wrote expiry and double-emitted events under two readers
- 19c11e9 2.5/D5: handoff list reads still wrote on read
- memory-phase2-foundations.test.ts:301 finding 5 (D6): by-id read returned stored 'active' while list said 'expired'
- 758f836: exact replay returned expired coordination state un-normalized
- 19c11e9 2.5 / audit 2.5 (lazy-expiry.concurrency.test.ts:2): N concurrent reapers must emit one event

## R4

State reconstructed for time or cursor T equals the live state observed at T, at any log size, page size, timestamp skew or surface, and never consults anything written after T.

Held by:

- `history.test.ts`: R4 E-L5 C-L7 P-L5 XC14: over a life, what was so at a time stays what memory says was so then (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L4 C-L7 R4 P-L5 XC14: the events up to any moment rebuild what was live at that moment (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- 19c11e9 D1: playbook revision replayed with revision_count 0
- 19c11e9 2.3/D4: cursor on event_id but ordering on created_at skipped/repeated events
- 9fa8b71: snapshot watermark leaked same-second later writes
- 1eb4df6: HTTP/MCP snapshot watermark not the latest cursor; runtime asOf used live bootstrap (future leakage); large exact snapshots hit diff caps
- 758f836: replay consulted live semantic retrieval; diffState did not paginate; pre-cutover snapshot incoherent
- b18f27f: PG rejected an unbounded time range (-Infinity bound)
- core-cross-scope-leaks.test.ts:157: replay rank 1.25 broke the (0,1] contract

## R5

Nothing a caller can observe depends on data it is not entitled to see, on every read, write-by-id, export and transport path; data it is entitled to see is reachable.

Held by:

- `http-security.test.ts`: route-table sweep
- `history.test.ts`: R5 E-L1 C-L5 P-L7 XC13: over a life, what another tenant does changes nothing here (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L5 E-L1 R5 R8 P-L10: an export of a tenant holds every row of its own and none of another
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: a manager neither shows nor changes a thing of another scope by its id (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: malformed scope names are rejected before encoding (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: private things of other scopes change nothing that a scope shows (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: tenants with different names never share anything (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5: a fact shows at a level exactly when its scope and visibility allow it (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- 612ad96 F4: semantic, event-log and temporal cross-scope reads leaked private facts
- 612ad96 P6: visibility_class dropped on SQLite/PG, searchKnowledge applied no visibility gate
- 612ad96: learnFact could only write private facts, so sharing broke once gates worked
- core-cross-scope-leaks.test.ts:40: manager hydrated a private id leaked by the embedding index
- e912a53: association expansion matched scope_id only (cross-tenant leak); by-id scope checks
- 89a15d7 1.1: API did not bind keys to tenants
- 89a15d7 ops: unscoped export; import accepted other-tenant rows in tables outside the checked list (finding 4)

## R6

Once a fact, vector, source, playbook or claim is retired, superseded, deleted or revoked, no read path or derived artifact presents or counts it, including after re-derivation.

Held by:

- `history.test.ts`: R6 C-L4 P-L2 XC1: over a life, what was corrected or forgotten is not shown again until it is said again (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L4 R6 P-L2 XC1: reading the same summary again does not restore retired facts (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: C-L4 R6 P-L2: what is retired, superseded, archived or deleted is in no default read (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: R8 R6 P-L10: an export holds what was ruled, and on whose word
- `laws.test.ts`: XC1 C-L4 R6: after revoking a source everything is as if it had never been heard

Bugs behind it:

- 8c81a6f 0.4: PG search returned superseded/retired rows by default
- 8c81a6f 0.6: SQLite vector search returned retired knowledge
- 8c81a6f 0.5: PG scoped deleteEmbedding was a silent no-op
- e912a53: getActivePlaybooks returned deprecated/archived
- experience.test.ts: revoked source still cited as counterexample; revocations of inherited lessons; revoked source's ids not released / records lost after id reuse; minSources not re-applied after revoke; revoked source listed while its own lessons rest on it
- experience-cli: revoked inheritance came back on recompile; revoking 'ana/*'
- experience-cli: recording from a revoked source silently looked counted

## R7

The same operation sequence yields the same observable results (result sets, fields, ordering, rank range, errors) on memory, SQLite, PostgreSQL and the sync/async wrappers.

Held by:

- `differential.test.ts`: memory/sqlite

Bugs behind it:

- 612ad96 P1/F1: multi-term search implicit-AND on FTS/tsquery vs any-term elsewhere
- 612ad96 P2: SQLite rank constant 1.0; playbook rank was the array index (0)
- 612ad96 P3: ordering differed (PG updated_at DESC)
- 612ad96 P4: trust/state/tag filters applied after LIMIT starved results
- 612ad96 P5/F5: PG dropped created_at, visibility_class, source_working_memory_id, compaction error; float created_at broke INTEGER column
- 81b1814: compaction_log.model_call_made true/false/NULL-crash; double close
- F2-class: empty/punctuation/CJK query crashed to_tsquery
- 1c24096/317d99f/942e3bf: hosted PG schema and features lagged SQLite

## R8

Export then import (and backup/restore, bundle, cutover) preserves every entity, link and tenant boundary, or refuses loudly.

Held by:

- `laws.test.ts`: C-L5 E-L1 R5 R8 P-L10: an export of a tenant holds every row of its own and none of another
- `laws.test.ts`: C-L8 R8 P-L10 XC8: every field that is accepted reads back as it was given (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: R8 R6 P-L10: an export holds what was ruled, and on whose word
- `laws.test.ts`: XC8 C-L8 R8: ledgers and lessons read back exactly, whatever words they hold

Bugs behind it:

- 89a15d7 finding 6: export silently omitted playbooks and associations
- 89a15d7: import with remap must rewrite foreign keys
- e912a53: removeAssociation/lineage looked at knowledge only
- 758f836: maintenance deleted lineage associations to retired-but-existing knowledge

## R9

No input string, number, key or stored config can change the meaning of a query or format, crash an operation, leak internals or be silently misread.

Held by:

- `laws.test.ts`: C-L9 R12 R9 E-L13: postgres compares the vectors that can be compared, of the dimension that is asked for if one is (needs Postgres)
- `laws.test.ts`: E-L13 C-L10 R9 P-L9: search takes any text and ranks within (0, 1], best first (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: an odd value is stored as it is or refused with a typed error (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: preserves or refuses large priorities (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: records fractional fact dates at the precision of the store (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: rejects NaN as a turn date (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: rejects an infinite turn date (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9: a limit is a positive whole number or refused, everywhere with the same words (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Broken today:

- `laws.test.ts`: E-L14 XC9 R9 P-L9 is broken: a time with a fraction is cut to a whole second. (needs Postgres) (owner: one-store-the-rest)

Bugs behind it:

- 89a15d7 finding 5: JSON keys interpolated into SQL identifiers
- 612ad96 P1: FTS5 operator syntax from user text
- 1eb4df6: malformed numeric transport input not rejected
- 2b1b720: malformed persisted alias/ontology config accepted
- 89a15d7 1.3: 500s and SSE mid-stream errors leaked driver text; 404 reflected path
- experience: words like '->', quotes, lone surrogates and __proto__ broke round-trip; unknown field 'corection' and numeric situation values silently misread; extreme timestamps
- playbook.test.ts:125: JSON extraction failed with braces in trailing prose

## R10

A guard, limit or setting is evaluated from the same effective inputs as the code it protects, fails closed on ambiguity, and persisting an override never erases other configuration.

Held by:

- `docker-entrypoint.test.ts`: docker-entrypoint guard matrix
- `http-security.test.ts`: cross-scope level ceiling
- `laws.test.ts`: E-L8 P-L11 R10: what a manager cleared or deleted stays so for the next one (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- 89a15d7 finding 1: Docker guard read env while the server obeyed --transport/--host
- finding 2: empty MEMORY_HOST treated as loopback but bound all interfaces
- 89a15d7: CORS wildcard by default; health probes required auth
- a20fe62: presets silently had unlimited token budget
- e5be709: persisted governance overlays erased config governance; __default__ name collision
- 2b1b720: implicit vs explicit default scope used different caches
- 89a15d7: rate-limiter bucket map unbounded

## R11

Opening any older (or half-migrated, or newer) database either yields all prior data in the current shape or refuses without changing it; reopening is a no-op.

Held by:

- `history.test.ts`: R11 E-L10: over a life, opening the same file again changes nothing
- `laws.test.ts`: E-L10 R11 P-L15 E-L8: opening it again changes nothing, rules and settings included
- `sqlite-upgrade.test.ts`: leaves it as it was when any statement of the upgrade fails

Bugs behind it:

- 8c81a6f 0.3: version stamped before destructive work; no downgrade guard; ALTER errors swallowed
- 8c81a6f: recovery must not overwrite user rows written after a crash (quarantine)
- 19c11e9 item 6: v21 was a bare version stamp, columns created only by the embedding adapter
- 612ad96: v22 guard of the same kind
- 942e3bf/e5be709: governance v17->v18
- 67ef502: HNSW DDL failed on untyped vector column
- 1328a7d: PG confidence constraint migration not idempotent

## R12

Semantic search compares a vector exactly when it is comparable with the query, and never silently loses stored knowledge because metadata is unknown or the provider changed.

Held by:

- `laws.test.ts`: C-L2 R12: postgres holds no lock once it has stored vectors of new sizes (needs Postgres)
- `laws.test.ts`: C-L9 R12 E-L13: memory compares exactly the vectors that can be compared
- `laws.test.ts`: C-L9 R12 E-L13: sqlite compares exactly the vectors that can be compared
- `laws.test.ts`: C-L9 R12 P-L11: in memory, a vector is deleted however its scope is spelled
- `laws.test.ts`: C-L9 R12 R9 E-L13: postgres compares the vectors that can be compared, of the dimension that is asked for if one is (needs Postgres)
- `laws.test.ts`: E-L13 C-L9 R12: a cache with room for the batch gives what the generator gives

Bugs behind it:

- 19c11e9 2.4: mixed dimensions threw; PG HNSW built but unused; advisory lock leaked across pooled connections
- 19c11e9 D2: model='unknown' used as a strict filter killed semantic search
- 19c11e9 D3: same-dimension model swap not detected as stale

## R13

Every operation behaves identically through manager, HTTP, MCP, Python client and the published spec, including errors and limits.

Held by:

- `laws.test.ts`: E-L1 P-L11 R13: two spelled scopes share a fact exactly when they mean the same scope (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L8 P-L11 R13: saved rules reach every manager and leave configured ones in place (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: P-L11 R13: a scope spelled with or without its defaults is the same scope (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- a20fe62: five documented routes did not exist; five served routes undocumented; hand YAML parser silently dropped paths
- e912a53: not-found mapped to 500; six Python client calls raised TypeError; OpenAPI omitted scope fields
- 1eb4df6: transport diff caps and watermark parity
- 942e3bf: hosted (async) deployments missing phase-5 operations
- a20fe62: examples imported a nonexistent package
- 3e54869/8299fb7: CI-only breakage (lint rules unpinned, boundary job matrix), not memory behaviour

## R14

The cost and memory of an operation grow at most near-linearly with what it must return or process, never with the square of scope size or of accumulated memory.

Held by:

- `laws.test.ts`: R14: ten times the facts take at most about ten times the storage work
- `laws.test.ts`: XC6 R14: inherited conditions there is no room to search change nothing that is learned

Bugs behind it:

- cbc0009: SQLite planner re-ran MATCH per row (400 ms at 4k turns)
- experience.test.ts 'hundreds of conditions': memory blow-up
- 89a15d7: unbounded rate-limit buckets
- 81b1814: 5k-turn transport tests (timeouts, test-only)

## R15

Repeating, relaying, inheriting or re-reading the same evidence never raises support, and one source cannot outvote what independent evidence or later contrary evidence shows.

Held by:

- `history.test.ts`: R15 E-L11 C-L11 XC4: over a life, nothing is trusted that no person and no host said (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L11 C-L11 R15 XC2 XC4: the same sentence said twice by one person counts as one piece of evidence (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: P-L15 E-L11 R15: one candidate can produce only one promoted fact (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: XC2 R15 E-L11: telling the same decisions again, in any batches, adds nothing
- `laws.test.ts`: XC4 C-L11 R15: passing lessons on without new evidence never makes a guess firm, and soon changes nothing

Bugs behind it:

- experience.test.ts: weak lesson firmed up by passing on; narrow falsehood survived generations; one source with a huge invented record; same decision counted many times; half-repeated cases from restarting clocks; repeated source name across generations; old lessons outvoting their own log; failed source treated as vouching; fewer sources than minSources leaking into shared artifact
- episodic.test.ts:372: episode summaries silently promoted to trusted

## R16

A compiled artifact contains only lessons the data supports, within budget, readable back exactly, independent of input order, duplication, clock values and merge direction.

Held by:

- `laws.test.ts`: R16 E-L12: what a budget leaves out of an inheritance is reported
- `laws.test.ts`: XC12 E-L12 R16: lessons fit the budget by the reader's own count
- `laws.test.ts`: XC3 R16: arrival order and merge direction do not matter to what counts
- `laws.test.ts`: XC7 R16: every lesson can be reached and rests on enough tried cases

Bugs behind it:

- experience: lesson resting on <4 trials; lesson nobody tried; search stopped at a dead candidate; unreachable shadowed line; neutral outcomes dropped; budget exceeded under another token counter; hunches:false still emitting weak lessons; unconditional lesson not inherited
- experience: rare fact's action advised to all; limit not reported for a fact no longer seen; bad luck reported as a failing circumstance; dispute hidden when one side louder; established lesson lost after corrections elsewhere; best advice dropped where success is low; broadest-vs-narrowest tie; unsearchable inherited conditions swaying results
- experience: revocation merge order-dependent; trials/corrections confused; missing provenance accepted; equal timestamps

## R17

Compaction, maintenance and migration never make still-valid memory or its lineage unreachable.

Held by:

- `history.test.ts`: R17: over a life, a ruling takes the claim it names and no other (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: R17: default maintenance keeps every fresh trusted fact, above 500 too

Bugs behind it:

- 2426dff: episode summaries lost content once turns were archived
- 758f836: maintenance removed lineage to retired knowledge
- parallel compaction: no turn may be lost

## R18

Every possibly billed attempt is reserved before it is made and never recorded below what it could have cost (evaluation harness).

Held by:

- `experience-spend.test.ts`: paid calls
- `experience-spend.test.ts`: spending guard

Bugs behind it:

- experience-spend.test.ts: retries not counted; missing/null usage settled low; non-ASCII text under-reserved; corrupted ledger line without cost accepted

## R19

A fact says one thing. What one sentence says of several things is held, corrected and given back claim by claim, each on its own words; a sentence whose parts need each other stays whole.

Held by:

- `claims.test.ts`: R19: takes a sentence apart where each part can be read alone
- `divided-facts.test.ts`: R19: an old bundle in a new scope cannot revive a rejected clause after correction by operator (in a fact that says two things on memory; a fact that says two things on sqlite)
- `divided-facts.test.ts`: R19: an old bundle in a new scope cannot revive a rejected clause after correction by person (in a fact that says two things on memory; a fact that says two things on sqlite)
- `divided-facts.test.ts`: R19: whatever way a sentence comes in, one claim of it falls alone and comes back as it was (in a fact that says two things on memory; a fact that says two things on postgres; a fact that says two things on sqlite)

Bugs behind it:

- 431475d, infection seed 11: 80 facts still said a corrected claim beside a true one ("Ticket 41 moved to Friday, and the search engine is Solr")
- 431475d: a fact read from one half of a labelled sentence rested on all of it, so its correction took the other half
- 431475d: a sentence of two claims held the slot of its first one, so whoever stated that claim again was given the whole sentence, and lost all of it with a correction
- An older bundle exported in the second of the correction could bring back the rejected clause in another scope.

## E-L1

Every read, write, delete, traversal, stream and aggregate touches only rows visible to the caller's full scope (tenant, system, workspace, collaboration, scope, visibility, session where given), and widening the scope level only adds rows.

Held by:

- `history.test.ts`: R5 E-L1 C-L5 P-L7 XC13: over a life, what another tenant does changes nothing here (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L5 E-L1 R5 R8 P-L10: an export of a tenant holds every row of its own and none of another
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: a manager neither shows nor changes a thing of another scope by its id (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: malformed scope names are rejected before encoding (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: private things of other scopes change nothing that a scope shows (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: tenants with different names never share anything (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5: a fact shows at a level exactly when its scope and visibility allow it (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 P-L11 R13: two spelled scopes share a fact exactly when they mean the same scope (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- e912a53 association expansion checked scope_id only
- e912a53 removeAssociation scanned only knowledge
- 784d9f0 collaboration_id missing from columns, unique keys and audit/search mappers
- 8a838a6 optional scope on WM and archived-turn reads
- 8a838a6 active turns not session-filtered, so compaction archived another session's turns
- 8a838a6 inspect/reverify by id unchecked
- 8a838a6 pg mapper and string-scope shorthand put values in the wrong field
- af87e63/a0d39c2/8a838a6 workspace widening keyed on the wrong column and differed by adapter
- a0d39c2 deleteEmbedding unscoped
- 1eb4df6 four divergent visibility matchers, tenant-visible items dropped
- d7f1e5f episodic/reflect read WM across sessions
- b0ffc92 SSE with no scope was unfiltered
- af87e63 expansion used caller scope not the item's
- b0ffc92 association endpoints accepted from other scopes
- 9b5982e/21c8737 scope normalization depended on Object.values order
- 2c41f3e lineage filter

## E-L2

The same operation history gives the same observable results, errors and ordering on in-memory, SQLite, PostgreSQL, their async wrappers and replay.

Held by:

- `differential.test.ts`: memory/sqlite

Bugs behind it:

- 1c24096 pg insert omitted columns
- b0ffc92 pg placeholder numbering after a new column, unserialized source_turn_ids, missing columns, NOT NULL and CHECK mismatches
- 317d99f pg playbooks missing schema_version/FK, SQLite missing status check
- e912a53 deprecated playbooks returned as active
- 1eb4df6/8a838a6 different duplicate-error types
- 2ca7988 SourceDocument methods missing in two adapters
- 942e3bf features threw on async adapters
- 2c41f3e pg search skipped filters, supersede recorded differently
- c14c66a pg association visibility not inserted
- 3a471d4 default confidence differed
- 758f836 pg event_id compared without bigint
- 9fa8b71 batch event insert

## E-L3

Every multi-row operation is all-or-nothing, and concurrent calls end in a state some sequential order could produce.

Held by:

- `history.test.ts`: R2 E-L3 C-L1 P-L4 XC10: over a life, a correction whose write fails is made whole or not at all (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: a missing or foreign summary leaves no part of a fact batch (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: an operation that fails leaves nothing behind (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: processExchange stores both turns or neither (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: R2 XC1 E-L3: a revocation that cannot rewrite every file rewrites none

Bugs behind it:

- 8a838a6 pg BEGIN/COMMIT ran on the pool, nesting broken
- af87e63 two turns of an exchange not atomic, pool.query patch leaked across adapters, expired claim stayed active and blocked
- 3a471d4 SQLite claim/accept check-then-write outside a transaction
- 784d9f0/1eb4df6 candidate+evidence+promotion not atomic
- a0d39c2 failed ROLLBACK masked the original error
- 794ecdb/3f8a05a corpus refresh invalidated facts then failed to re-ingest
- af87e63/b0ffc92 bare catch swallowed every insert error

## E-L4

Folding the events up to any watermark reproduces exactly the live state that existed at that watermark, and history never deletes what is still live.

Held by:

- `laws.test.ts`: E-L4 C-L7 R4 P-L5 XC14: the events up to any moment rebuild what was live at that moment (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- a0d39c2 WM expire/promote, knowledge update/touch/retire, work status, playbook and association changes emitted no event
- a0d39c2 cutover bootstrap
- af87e63 fold deleted a work item whose event had no `after`
- 758f836 maintenance deleted associations whose endpoints were merely inactive
- 758f836 projection built through the full context builder

## E-L5

A read as of T depends only on events at or before T and on the configuration in force then, and every part of one snapshot shares one watermark.

Held by:

- `history.test.ts`: R4 E-L5 C-L7 P-L5 XC14: over a life, what was so at a time stays what memory says was so then (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L5 XC14 P-L5: the state at a past moment does not depend on what was recorded later, whatever date that has (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- de6b8f6 asOf did not filter turns/WM/knowledge
- b0ffc92 current work items, unfiltered turns, ignored time range
- af87e63 fallback used latest 500 events or current rows
- 758f836 claim/handoff expiry not evaluated at T, live relevance query and embeddings used in replay
- 9fa8b71/b0ffc92 bootstrap, context and watermark taken at different moments
- 1eb4df6 historical bootstrap used current data
- 1e2c549 replay ignored contract filters

## E-L6

Following cursors yields every item exactly once in order, a cursor always advances, ids survive unchanged, and nothing is silently truncated.

Held by:

- `laws.test.ts`: E-L6 C-L7: editing a fact leaves the order of the facts as it was (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L6 C-L7: pages of any size give every item once, in order (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- af87e63 one 500-row page treated as all
- af87e63/1eb4df6 SSE and snapshot watermark took the oldest event as latest
- b725d09/758f836 event_id as number lost precision, pg id derived from watermark+1
- 3a471d4 polling by created_at seconds missed or repeated changes
- 758f836 timeline one page only
- 1eb4df6 unbounded accumulation and non-advancing cursor
- Python client cursor typing

## E-L7

An option or configured limit accepted by any entry point changes the result the same way through every surface and code path, or is rejected.

Held by:

- `history.test.ts`: E-L7 R3: over a life, a dry run and a branch write nothing (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L7 P-L1: HandoffQuery.limit is kept (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L7 P-L1: MemoryEventQuery.visibilityClass is kept (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L7 P-L1: WorkClaimQuery.limit is kept (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L7 P-L1: a filter gives exactly the items it describes, and a limit the first of them (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L7 P-L1: a search by meaning gives exactly the facts that pass its filters (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- 2c41f3e formatter flags not passed to bootstrap, search options ignored by semantic path
- b0ffc92 activeOnly not passed to turn search
- 0284e96 activeOnly ignored for WM
- ee740a9 snapshotMode not passed to tools
- 1e2c549 contract not applied to replay/profile/associations
- 3a471d4 options dropped for string input
- af87e63/b725d09 cross-scope level applied to knowledge but not work items, playbooks or operator view
- 1eb4df6 profile-at-time used another scope filter
- 5b4b99c governance not loaded before the first context call

## E-L8

Every configuration change or deletion survives restart, cache eviction and reopen, reaches every live manager for that scope, and is never undone by constructor defaults.

Held by:

- `laws.test.ts`: E-L10 R11 P-L15 E-L8: opening it again changes nothing, rules and settings included
- `laws.test.ts`: E-L8 P-L10 C-L8: a rule that is saved is read back (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L8 P-L11 R10: what a manager cleared or deleted stays so for the next one (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: E-L8 P-L11 R13: saved rules reach every manager and leave configured ones in place (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- 5b4b99c governance lived in memory only, delete before load was lost
- e5be709 cleared default and deleted contracts/invariants came back from config, sentinel name collided
- 942e3bf aliases/ontology lost on eviction
- 8abf13b/942e3bf session managers missed updates

## E-L9

Closing or evicting anything releases only what it created, leaves shared adapters usable, and always terminates.

Held by:

- `laws.test.ts`: E-L9: closing one manager leaves an adapter it does not own open (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- af87e63 evicted manager closed the shared adapter
- adapter close ended a pool it did not own
- b725d09/af87e63 MCP close created the adapter in order to close it
- SSE poll loop ignored abort
- server close not awaited

## E-L10

Applying schema or migrations any number of times to any prior version preserves every user-written value and makes legacy rows visible.

Held by:

- `history.test.ts`: R11 E-L10: over a life, opening the same file again changes nothing
- `laws.test.ts`: E-L10 R11 P-L15 E-L8: opening it again changes nothing, rules and settings included

Bugs behind it:

- 1328a7d pg constraint migration not idempotent
- 794ecdb/3a471d4/3f8a05a legacy 'default' collaboration rows invisible, backfill used an identifier-quoted "default" and missed a column, then ran unconditionally
- e5be709 governance table migration
- b0ffc92 forward-only pg columns
- 3a471d4 confidence backfill (LIVE, defect 2)

## E-L11

Derived knowledge cites only real in-scope inputs, preserves polarity, counts only genuinely independent verification, and conflicting values are never labelled support.

Held by:

- `history.test.ts`: R15 E-L11 C-L11 XC4: over a life, nothing is trusted that no person and no host said (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L11 C-L11 R15 XC2 XC4: the same sentence said twice by one person counts as one piece of evidence (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: P-L15 E-L11 R15: one candidate can produce only one promoted fact (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: XC2 R15 E-L11: telling the same decisions again, in any batches, adds nothing

Bugs behind it:

- b0ffc92 LLM recap sources accepted fabricated ids
- 2c41f3e human feedback counted as tool verification
- 2c41f3e "must" matched before "must not", inverting polarity
- 2c41f3e high-priority ties
- e912a53 divergent values auto-linked as supports, expansion followed one direction
- 3a471d4 derived outputs duplicated
- af87e63 traversal returned edges to excluded nodes

## E-L12

The output never exceeds its budget counting every section, drops lowest priority first, ranks by descending relevance, and its trace describes the selection actually made.

Held by:

- `history.test.ts`: E-L12 C-L12 XC12: over a life, a context keeps its token budget, or says what it left out (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L12 C-L12 XC12: context stays within its token budget, or says what it could not leave out (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: R16 E-L12: what a budget leaves out of an inheritance is reported
- `laws.test.ts`: XC12 E-L12 R16: lessons fit the budget by the reader's own count

Bugs behind it:

- de6b8f6 trimming dropped oldest rather than lowest priority
- fa965f2/e912a53 playbook and associated knowledge tokens uncounted
- a0d39c2 unbounded expansion
- 1eb4df6/b0ffc92 selection traced twice and diverging
- 0284e96 results sorted worst first with arbitrary rank
- 2426dff/b0ffc92 recall after compaction lost archived turns

## E-L13

Any user string is a safe query and any text gets the same full-size vector regardless of cache, batch or neighbours; provider failure or bad model output degrades with a typed result, never an empty or wrong one.

Held by:

- `laws.test.ts`: C-L9 R12 E-L13: memory compares exactly the vectors that can be compared
- `laws.test.ts`: C-L9 R12 E-L13: sqlite compares exactly the vectors that can be compared
- `laws.test.ts`: C-L9 R12 R9 E-L13: postgres compares the vectors that can be compared, of the dimension that is asked for if one is (needs Postgres)
- `laws.test.ts`: E-L13 C-L10 R9 P-L9: search takes any text and ranks within (0, 1], best first (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L13 C-L9 R12: a cache with room for the batch gives what the generator gives
- `laws.test.ts`: E-L13 C-L9: a batch larger than the cache retains every vector in order

Broken today:

- `laws.test.ts`: E-L13 C-L9 is broken: local embeddings weigh words by the batch they are in, so stored vectors and queries are on different scales. (owner: answer-quality)

Bugs behind it:

- 2c41f3e/a0d39c2 raw FTS syntax threw
- de6b8f6/8a838a6 embedding failures broke the call
- 784d9f0/3a471d4 behavior switched on ambient provider env keys
- a0d39c2 cache eviction returned empty vectors (still LIVE, defect 1) and dimension mismatch scored silently
- f792aeb batch-local IDF (LIVE, defect 3)
- 3a471d4 fenced or wrapped JSON from models unparsed, rate-limit map unbounded

## E-L14

Invalid input on any transport or client is rejected with a typed 4xx-class error, never coerced, leaking internals, or reported as 500 or silence.

Held by:

- `laws.test.ts`: E-L14 XC9 R9 P-L9: an odd value is stored as it is or refused with a typed error (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: preserves or refuses large priorities (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: records fractional fact dates at the precision of the store (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: rejects NaN as a turn date (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: rejects an infinite turn date (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9: a limit is a positive whole number or refused, everywhere with the same words (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: XC9 XC10 E-L14: a batch with one bad decision is refused and changes nothing

Broken today:

- `laws.test.ts`: E-L14 XC9 R9 P-L9 is broken: a time with a fraction is cut to a whole second. (needs Postgres) (owner: one-store-the-rest)

Bugs behind it:

- 8a838a6 String(undefined) coercion, bad JSON 500, oversize, URI decode throw, unchecked enum casts, trailing slash
- c14c66a scope override cast
- 1eb4df6/9fa8b71 NaN numbers
- b0ffc92 bad ids/confidence/self-links
- e912a53 not-found as 500
- a0d39c2 errors classified by message regex
- e912a53 Python client TypeError on six calls, spec/server field-name mismatches
- 3a471d4 MCP parse errors unanswered, unsolicited notification, javascript: links in export
- af87e63/942e3bf non-timing-safe key compare

## E-L15

From a fresh clone every CI and release step runs in order, can be re-run, and every published name and version agrees.

Held by:

- `index.test.ts`: E-L15 C-L13 P-L16: every suite that waits for a database server is one the job with one runs

Bugs behind it:

- 3fed5b8/41b932d tests needed a prior build
- 4e9f74d provenance on private repo
- 7e9cbbd Python package name
- 7653501 non-idempotent release
- 3db5f24 fork published to PyPI
- 41a31fe release automation
- a4f4489 wrong bin target and stale MCP version string
- 942e3bf CI image without pgvector
- 10/784d9f0 Python tests never ran in CI
- 27fe814/5cdffad artifacts and node_modules committed

## C-L1

Atomic: a logical operation, with its events, happens entirely or not at all, on every adapter and through every wrapper.

Held by:

- `history.test.ts`: R2 E-L3 C-L1 P-L4 XC10: over a life, a correction whose write fails is made whole or not at all (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: a missing or foreign summary leaves no part of a fact batch (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: an operation that fails leaves nothing behind (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: processExchange stores both turns or neither (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- 19c11e9 row write and event write could land on different pg connections
- 19c11e9 candidate promotion not transactional with knowledge insert
- 19c11e9 memory batch inserts left partial rows
- 19c11e9 SQLite nested atomic() reused the ambient transaction, so a caught inner throw kept inner writes
- 612ad96/9504142 sync-to-async transaction() had no rollback (fixed for sync bodies only)
- 8c81a6f SQLite table rebuild migration not transactional
- 89a15d7 import could write partially

## C-L2

Linearizable: N concurrent calls give a state some sequential order could give; an exclusive transition has exactly one winner and one event.

Held by:

- `laws.test.ts`: C-L2 R1 P-L3 XC11: an item has at most one holder, and a free one can always be claimed (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3 XC11: of several callers who race for one change, one wins (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3 XC11: the watermark ends at the newest event (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3 XC11: two calls at once end well, whatever the order of their statements (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3 XC11: who reads the events during two writes and goes on from there misses none (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3: an edit that names a version that has passed is refused (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3: two different contents of a work item never share a version (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R12: postgres holds no lock once it has stored vectors of new sizes (needs Postgres)

Bugs behind it:

- 8c81a6f two pg actors both won a claim
- 8c81a6f updateWorkItem checked version before, not in, the UPDATE
- 19c11e9 pg advisory lock taken and released on different pooled connections
- 19c11e9 pg lock-order inversion on the watermark row (review finding; final state not verified)
- 96f45e1 parallel harnesses installed pgvector into one ephemeral schema, teardown removed it from the others
- d8689d7 npm publish check-then-act race

## C-L3

Lifecycle: status is a function of stored facts and the clock, identical on every read path; reads never write; an ended record neither revives, nor blocks a successor, nor is rewritten.

Held by:

- `history.test.ts`: R3 C-L3 P-L6: over a life, a question whose answer is to be kept writes its receipt, the event of that and nothing else
- `history.test.ts`: R3 C-L3 P-L6: over a life, a question writes nothing (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L3 R3 P-L6: reading twice gives the same and writes nothing (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L3 R3: a claim, handoff or fact that has ended stays as it ended (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: P-L15 C-L3: cleaning up a second time does nothing (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- 8c81a6f expired or released claim held the UNIQUE slot; item unclaimable forever
- 19c11e9 claim list reads wrote and double-emitted expiry
- 19c11e9 handoff list reads did the same
- 19c11e9 by-id claim/handoff returned raw status, lists returned effective status

## C-L4

Exclusion: what is retired, superseded, deleted or revoked never influences any output again, by any path, including what was derived from it and what is re-derived later.

Held by:

- `history.test.ts`: R6 C-L4 P-L2 XC1: over a life, what was corrected or forgotten is not shown again until it is said again (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L4 R6 P-L2 XC1: reading the same summary again does not restore retired facts (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: C-L4 R6 P-L2: what is retired, superseded, archived or deleted is in no default read (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: XC1 C-L4 R6: after revoking a source everything is as if it had never been heard

Bugs behind it:

- 8c81a6f pg search returned superseded/retired by default
- 8c81a6f pg scoped deleteEmbedding was a silent no-op ($n offset)
- 8c81a6f SQLite vector search returned retired knowledge
- 3fe5a4e revocations did not reach inherited lessons
- 3fe5a4e a revoked source was still cited as counterexample / listed revoked while its lessons rested on it / lost its content when its id was reused (experience.test.ts names)

## C-L5

Disclosure: no path (lexical, semantic, event, replay, export, import, HTTP, error text) gives a reader more than its tenant, scope and visibility allow; and what is declared shared is reachable.

Held by:

- `history.test.ts`: R5 E-L1 C-L5 P-L7 XC13: over a life, what another tenant does changes nothing here (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L5 E-L1 R5 R8 P-L10: an export of a tenant holds every row of its own and none of another
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: a manager neither shows nor changes a thing of another scope by its id (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: malformed scope names are rejected before encoding (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: private things of other scopes change nothing that a scope shows (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: tenants with different names never share anything (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5: a fact shows at a level exactly when its scope and visibility allow it (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- 89a15d7 API key not bound to tenant; client-supplied scope trusted
- 89a15d7 Docker started unauthenticated; review found fail-open via command-line override and empty host
- 89a15d7 wildcard CORS
- 89a15d7 500s and SSE errors leaked internals; 404 echoed path
- 89a15d7 health probes required auth (inverse case)
- 89a15d7 export dumped all tenants
- 89a15d7 import INSERT OR REPLACE overwrote other rows/tenants; non-allow-listed tables, cross-tenant rows, SQL identifiers from JSON keys accepted
- 9504142/612ad96 private facts leaked through semantic search, manager hydration, event log payloads, temporal replay
- 9504142/612ad96 learnFact could only write private, so sharing broke once gates were right
- 612ad96 pg row with unknown visibility_class vanished from its own scope

## C-L6

Equivalence: one history gives the same observable results (sets, order, defaults, fields, errors) on in-memory, SQLite and PostgreSQL.

Held by:

- `differential.test.ts`: memory/sqlite

Bugs behind it:

- 9504142 SQLite rank clamped to constant 1.0; playbook rank was the array index
- 9504142 filters applied after LIMIT on SQLite and pg
- 9504142 orderings differed per adapter
- 9504142 pg dropped created_at, visibility_class, source_working_memory_id, compaction error
- 9504142 SQLite and pg dropped knowledge visibility_class; 612ad96 pg dropped playbook visibility_class
- 9504142 governance never persisted on pg
- 612ad96 multi-term search AND on SQLite, OR elsewhere
- 612ad96 replay rank above 1; playbook rank 0
- 81b1814 compaction_log.model_call_made default true / false / NULL crash
- b18f27f pg rejected the ±Infinity default range bind

## C-L7

History: fold(events up to T) equals live state at T; every mutation of a replayable kind emits a full after-snapshot; order is event_id; paging neither skips nor repeats.

Held by:

- `history.test.ts`: R4 E-L5 C-L7 P-L5 XC14: over a life, what was so at a time stays what memory says was so then (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L4 C-L7 R4 P-L5 XC14: the events up to any moment rebuild what was live at that moment (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L6 C-L7: editing a fact leaves the order of the facts as it was (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L6 C-L7: pages of any size give every item once, in order (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- 19c11e9 missing events for candidates, governance, source documents
- 19c11e9 playbook revision bumped revision_count with no after-snapshot
- 19c11e9 cursor on event_id while ordering on (created_at, event_id)

## C-L8

Preservation: every accepted field and row survives read-back, upgrade, crash and export/import with links intact; a failed or older binary never destroys data.

Held by:

- `laws.test.ts`: C-L8 P-L10: changing a returned row does not change the store (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L8 R8 P-L10 XC8: every field that is accepted reads back as it was given (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L8 P-L10 C-L8: a rule that is saved is read back (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: XC8 C-L8 R8: ledgers and lessons read back exactly, whatever words they hold

Bugs behind it:

- 8c81a6f schema version stamped before destructive work
- 8c81a6f no crash recovery for stranded _v17 tables (and recovery must not clobber live rows)
- 8c81a6f no downgrade guard
- 8c81a6f all ALTER errors swallowed
- 19c11e9 schema v21 stamped by paths that never added the columns
- 89a15d7 export omitted playbooks and associations; remap broke evidence links

## C-L9

Derived structures (indexes, embeddings, caches, persisted config) change speed only: never answers; incompatible entries are excluded and repairable; new writes reach all holders.

Held by:

- `history.test.ts`: C-L9 XC3: over a life, the standing kept along the way is the one computed from the sources anew (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L9 R12 E-L13: memory compares exactly the vectors that can be compared
- `laws.test.ts`: C-L9 R12 E-L13: sqlite compares exactly the vectors that can be compared
- `laws.test.ts`: C-L9 R12 P-L11: in memory, a vector is deleted however its scope is spelled
- `laws.test.ts`: C-L9 R12 R9 E-L13: postgres compares the vectors that can be compared, of the dimension that is asked for if one is (needs Postgres)
- `laws.test.ts`: E-L13 C-L9 R12: a cache with room for the batch gives what the generator gives
- `laws.test.ts`: E-L13 C-L9: a batch larger than the cache retains every vector in order

Broken today:

- `laws.test.ts`: E-L13 C-L9 is broken: local embeddings weigh words by the batch they are in, so stored vectors and queries are on different scales. (owner: answer-quality)

Bugs behind it:

- 19c11e9 mismatched vector dimensions threw
- 19c11e9 model='unknown' used as strict filter, semantic search returned nothing
- 19c11e9 reembed missed same-dimension model change
- 19c11e9 pg HNSW index built but query did not match its expression
- 19c11e9 caller-supplied metadata.dimensions trusted over vector length
- 67ef502 HNSW DDL on untyped vector column failed schema init
- 2b1b720 implicit and explicit default scope got different manager cache keys, so alias/ontology updates did not propagate
- cbc0009 SQLite planner repeated the whole FTS match per scope row

## C-L10

Total on input: any input or missing dependency yields a result or a typed error, never a crash, hang, or stored value that later breaks reading.

Held by:

- `laws.test.ts`: E-L13 C-L10 R9 P-L9: search takes any text and ranks within (0, 1], best first (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- 9504142 FTS5 operator characters threw
- 612ad96 pg to_tsquery('') crashed on empty/punctuation/non-Latin queries
- 612ad96 float created_at rejected by pg INTEGER
- 2b1b720 malformed alias/ontology config persisted and loaded
- b37f837 provider failures were bare 500s; unknown tool names bare Error
- 3fe5a4e a value starting with '->' made the whole artifact unreadable

## C-L11

Earned confidence: repetition, inheritance or recompilation of the same evidence never raises confidence or erases doubt; contrary evidence eventually wins; no single source manufactures support.

Held by:

- `history.test.ts`: R15 E-L11 C-L11 XC4: over a life, nothing is trusted that no person and no host said (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L11 C-L11 R15 XC2 XC4: the same sentence said twice by one person counts as one piece of evidence (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: XC4 C-L11 R15: passing lessons on without new evidence never makes a guess firm, and soon changes nothing

Bugs behind it:

- passing a weak lesson on removed its '?'
- a narrow falsehood survived 100 generations on fresh credit
- it still survived when the same source name recurred each generation
- good advice not passed on when the best action works under half the time
- from test names: one huge invented record could overrule; a failing source counted as vouching; cases recounted by clock; minSources broken by revocation from lessons alone

## C-L12

Bounded: time, memory and output stay bounded as history, keys or generations grow.

Held by:

- `history.test.ts`: E-L12 C-L12 XC12: over a life, a context keeps its token budget, or says what it left out (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L12 C-L12 XC12: context stays within its token budget, or says what it could not leave out (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- 89a15d7 rate-limiter bucket map unbounded
- a20fe62 no default token budget: context grew with the corpus
- 3fe5a4e a review repair could loop forever; inherited conditions could exceed search room / size
- cbc0009 quadratic full-text search (also under L9)

## C-L13

Gates are real: every advertised surface is exercised, every check runs in CI and can fail, and builds do not depend on things that drift.

Held by:

- `index.test.ts`: E-L15 C-L13 P-L16: every suite that waits for a database server is one the job with one runs

Bugs behind it:

- a20fe62 five documented routes 404; five routes undocumented
- a20fe62 false README claims; examples with wrong package and nonexistent API
- afbb730 2-fact retrieval eval; capped, fitted quality scores; 1-example metrics; class-blind ranker passed; regex "tests" of pg
- afbb730/81b1814 pg suites never ran in CI; pg coverage excluded; coverage glob included schema.sql; pool double close; slow tests at 5 s timeout
- afbb730 compaction benchmark passed a raw sync adapter and was broken
- 19c11e9 cursor test vacuous; mocked pg suite red from the new transaction path
- 9504142 conformance suite bound >int4 literals and was not wired into CI
- b37f837 hand-duplicated sync/async and Python client could drift
- 8299fb7 boundary lint crashed node 20 job
- 3e54869 new ruff default rules would fail CI
- dabff0e git install lacked built dist
- 0e4b3d1 vulnerable dependencies (maintenance, not a logic bug)

## P-L1

The same history gives the same observable result (same set, order, field values, error type) on every adapter.

Held by:

- `differential.test.ts`: memory/sqlite
- `laws.test.ts`: E-L7 P-L1: HandoffQuery.limit is kept (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L7 P-L1: MemoryEventQuery.visibilityClass is kept (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L7 P-L1: WorkClaimQuery.limit is kept (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L7 P-L1: a filter gives exactly the items it describes, and a limit the first of them (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L7 P-L1: a search by meaning gives exactly the facts that pass its filters (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- P0.4 pg search returned superseded/retired rows by default (8c81a6f)
- P3.1 option resolver and scorer copied per adapter, missing on pg (612ad96)
- P3.2 SQLite lexical rank constant 1.0; searchPlaybooks returned the array index as rank; pg AND vs OR matching; FTS operators parsed differently (612ad96)
- P3.3 SQLite/pg filtered after LIMIT and starved results (612ad96)
- P3.4 ordering differed for working memory, time ranges, work items (612ad96)
- P5 compaction_log.model_call_made default true / false / NULL crash (81b1814)
- CL 4.4.0 multi-term search standardized to any-term
- P6.1 sync/async storage hand-duplicated, free to diverge (b37f837)
- P3 deferred: handoff batch-atomicity parity nuances; P2 deferred single-watermark serialization (open, not verified)

## P-L2

An item that is retired, superseded, revoked, deleted or below the default trust bar appears on no default read path and in no artifact derived from it, and replaying old sources does not bring it back.

Held by:

- `history.test.ts`: R6 C-L4 P-L2 XC1: over a life, what was corrected or forgotten is not shown again until it is said again (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L4 R6 P-L2 XC1: reading the same summary again does not restore retired facts (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: C-L4 R6 P-L2: what is retired, superseded, archived or deleted is in no default read (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- P0.4 superseded/retired returned by pg search
- P0.5 scoped pg deleteEmbedding was a silent no-op (8c81a6f)
- P0.6 SQLite vector search returned retired knowledge (8c81a6f)
- CL 3.0.0 getProfile showed provisional knowledge by default
- CL 3.1.0 unpromoted candidates were never cleaned up (lifecycle leak)

## P-L3

Every concurrent execution equals some serial one: at most one live owner per work item, a released or expired item is claimable again, and each transition emits exactly one event.

Held by:

- `laws.test.ts`: C-L2 R1 P-L3 XC11: an item has at most one holder, and a free one can always be claimed (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3 XC11: of several callers who race for one change, one wins (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3 XC11: the watermark ends at the newest event (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3 XC11: two calls at once end well, whatever the order of their statements (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3 XC11: who reads the events during two writes and goes on from there misses none (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3: an edit that names a version that has passed is refused (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3: two different contents of a work item never share a version (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- P0.1 SQLite item unclaimable forever after expiry/release (8c81a6f)
- P0.2 pg two actors both win a claim (8c81a6f)
- P0.7 optimistic lock without version guard, both adapters (8c81a6f)
- P2.5 concurrent reads emitted duplicate expiry events (19c11e9)
- P2 review: pg advisory lock leaked across pooled connections (19c11e9)

## P-L4

If any step of a mutation, migration or import fails or the process dies, the store equals its state before (or after) it, never between.

Held by:

- `history.test.ts`: R2 E-L3 C-L1 P-L4 XC10: over a life, a correction whose write fails is made whole or not at all (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: a missing or foreign summary leaves no part of a fact batch (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: an operation that fails leaves nothing behind (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: processExchange stores both turns or neither (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- P0.3 SQLite version stamped before destructive work, v17 to v18 rebuild not atomic, ALTER errors swallowed (8c81a6f)
- P0.3 accepted deviation: ALTER probes still tolerate `no such table` (open)
- P2.1 row and event written separately, pg on different connections (19c11e9)
- P2.2 promotion flipped candidate and inserted knowledge non-atomically (19c11e9)
- P3.7 in-memory and wrapped adapters had no rollback (612ad96)
- P1.5 import overwrote on id collision with INSERT OR REPLACE (89a15d7)
- CL 4.4.0 destructive migration ordering

## P-L5

Folding the event log to watermark T equals the live state observed at T, and nothing written after T is visible.

Held by:

- `history.test.ts`: R4 E-L5 C-L7 P-L5 XC14: over a life, what was so at a time stays what memory says was so then (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L4 C-L7 R4 P-L5 XC14: the events up to any moment rebuild what was live at that moment (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L5 XC14 P-L5: the state at a past moment does not depend on what was recorded later, whatever date that has (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- CL 3.0.0 snapshot watermark wrong; historical bootstrap leaked later knowledge
- P2.2 mutation classes emitted no events (19c11e9)
- P2.3 cursor on event_id while ordering on (created_at, event_id): skips/repeats (19c11e9)
- P2 review: playbook revision replayed with wrong revision_count (19c11e9)
- P5.3 replay equivalence only tested in memory (afbb730)

## P-L6

No read changes any stored row, event, or later read's result.

Held by:

- `history.test.ts`: R3 C-L3 P-L6: over a life, a question whose answer is to be kept writes its receipt, the event of that and nothing else
- `history.test.ts`: R3 C-L3 P-L6: over a life, a question writes nothing (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L3 R3 P-L6: reading twice gives the same and writes nothing (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: R3 P-L6: making a context, searching, recalling and looking back write nothing (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- P2.5 list claims expired rows and emitted events (19c11e9)
- P2 review: handoff list still wrote on read (19c11e9)

## P-L7

What scope B reads or loses is unchanged by anything done in scope A unless A's data is explicitly visible to B.

Held by:

- `history.test.ts`: R5 E-L1 C-L5 P-L7 XC13: over a life, what another tenant does changes nothing here (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: a manager neither shows nor changes a thing of another scope by its id (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: malformed scope names are rejected before encoding (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: private things of other scopes change nothing that a scope shows (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: tenants with different names never share anything (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- P3.6 visibility_class dropped on insert (SQLite, pg); cross-scope search unfiltered; view filter only when view set (612ad96)
- CL 4.4.0 pg insertPlaybook dropped visibility_class
- P3 learnFact could only write private facts (612ad96)
- P3.9 widening matrix undocumented; collaboration never filtered; workspace defaulted to 'default'; source_documents tenant_id DEFAULT '' (612ad96)
- P1.1 any key could name any tenant (89a15d7)
- P1.5 export included all tenants; import accepted foreign-scope rows (89a15d7)
- CL 3.1.0 cross-scope writes on work items, claims, handoffs accepted
- CL 3.0.0 operator_supervisor widens to tenant by default (behaviour change, check intent)

## P-L8

With missing or odd configuration, or any internal failure, the server grants no extra access and discloses no internal detail.

Held by:

- `docker-entrypoint.test.ts`: docker-entrypoint guard matrix
- `http-security.test.ts`: cross-scope level ceiling

Bugs behind it:

- P1.2 wildcard CORS; Docker served 0.0.0.0 without a key; review found guard fail-open on transport override and empty host; health probes required auth (89a15d7)
- P1.3 500s leaked driver text (89a15d7)
- P1.4 no rate limit (89a15d7)

## P-L9

No input, stored value or provider failure produces an untyped crash or poisons later calls.

Held by:

- `laws.test.ts`: E-L13 C-L10 R9 P-L9: search takes any text and ranks within (0, 1], best first (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: an odd value is stored as it is or refused with a typed error (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: preserves or refuses large priorities (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: records fractional fact dates at the precision of the store (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: rejects NaN as a turn date (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: rejects an infinite turn date (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Broken today:

- `laws.test.ts`: E-L14 XC9 R9 P-L9 is broken: a time with a fraction is cut to a whole second. (needs Postgres) (owner: one-store-the-rest)

Bugs behind it:

- CL 4.4.0 pg to_tsquery crash on empty/non-Latin query
- CL 4.4.0 / b18f27f unbounded time range bound -Infinity to INTEGER
- P3.2 SQLite FTS5 operator characters threw
- F5 float created_at gave 22P02 on pg (612ad96); P3 deferred: Y2038 INTEGER, coercion of other INTEGER binds (open)
- CL 3.0.0 malformed numeric/identifier input diverged between HTTP and MCP
- CL 3.1.0 scope fields blindly cast
- CL 4.1.0 malformed stored alias/ontology config not rejected (2b1b720)
- CL 5.0.0 provider failures were bare 500s; unknown tool name not 400 (b37f837)

## P-L10

Every field accepted on write survives read, reopen, upgrade, export and import.

Held by:

- `laws.test.ts`: C-L5 E-L1 R5 R8 P-L10: an export of a tenant holds every row of its own and none of another
- `laws.test.ts`: C-L8 P-L10: changing a returned row does not change the store (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L8 R8 P-L10 XC8: every field that is accepted reads back as it was given (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L8 P-L10 C-L8: a rule that is saved is read back (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: R8 R6 P-L10: an export holds what was ruled, and on whose word

Bugs behind it:

- P3.5 pg dropped work item visibility_class/source_working_memory_id/created_at, turn created_at, compaction error (612ad96)
- P2 deferred: pg input.created_at dropped on domain inserts (closed by 3.5)
- P3.6 visibility_class dropped on two adapters
- P1.5 export missed tables; remap broke evidence links (89a15d7 review findings, visible in ops-scripts tests)
- P3.8 pg silently did not persist governance (612ad96)
- CL 4.4.0 optional created_at added and honoured
- P2.4 model/dimensions not stored with embeddings

## P-L11

Two spellings of one request (implicit or explicit scope, HTTP, MCP, SDK, shim or namespace) reach the same state and return the same shape.

Held by:

- `laws.test.ts`: C-L9 R12 P-L11: in memory, a vector is deleted however its scope is spelled
- `laws.test.ts`: E-L1 P-L11 R13: two spelled scopes share a fact exactly when they mean the same scope (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L8 P-L11 R10: what a manager cleared or deleted stays so for the next one (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: E-L8 P-L11 R13: saved rules reach every manager and leave configured ones in place (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: P-L11 R13: a scope spelled with or without its defaults is the same scope (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- CL 4.1.0 implicit vs explicit scope got separate cached managers, so alias/ontology updates did not propagate (2b1b720, 942e3bf)
- CL 3.1.0 getProfile MCP shape differed; lease_seconds vs leaseSeconds
- CL 3.0.0 HTTP/MCP validation misaligned
- CL 5.0.0 hand-written Python client and route tables drifted

## P-L12

Every documented path, export, option, example and claim is executable, and everything served is documented.

Held by:

- `openapi-contract.test.ts`: OpenAPI contract validation

Bugs behind it:

- P4.1 five phantom spec paths, five undocumented routes (a20fe62)
- P4.3 examples imported the wrong package and a nonexistent property
- P4 review: README documented tokenBudget 'unlimited' that did not exist; UNLIMITED_TOKEN_BUDGET unexported
- P4.2 README overclaimed contradiction detection, semantic similarity, Python parity, self-graded score
- P4.4 presets set no token budget
- CL 3.0.0 publish rewrote the CLI bin target; CL 3.1.0 factType enum narrowed
- P4.6 undocumented MEMORY_PORT, stray nested test dir, .npmignore vs files, two PyPI names

## P-L13

The work and memory to answer a request grows with the answer and budget, not with all that was ever stored.

Held by nothing yet.

Broken today:

- `laws.test.ts`: P-L13 is broken: getContext loads every active fact to choose a few, so its cost follows what is stored. (owner: bounded-selection)

Bugs behind it:

- CL 5.1.0 SQLite full-text search quadratic in scope size (cbc0009)
- CL 3.1.0 N+1 in hybrid search
- P2.4 HNSW built but never used by the query (19c11e9)
- P1.4 rate-limiter buckets unbounded
- P4.4 context unbounded by default
- OPERATIONS alert: active turns growing without bound

## P-L14

Whenever a filter, mismatch, cap or lifecycle step removes results or memory, the caller can see that it did.

Held by:

- `laws.test.ts`: P-L14 P-L15: maintenance reports every fact it takes away, and each once (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- P2.4 embeddings of a different dimension/model compared or excluded without signal (19c11e9)
- P2 review: default embedding filter silently killed semantic search
- CL 4.4.0/4.5.0 offline paraphrase weakness reported as known-weak
- OPERATIONS alerts: knowledge stays zero; compacted:false under forced compaction; spikes of retirement

## P-L15

Re-applying a schema, migration, reaper, ingestion, import or release changes nothing further.

Held by:

- `laws.test.ts`: E-L10 R11 P-L15 E-L8: opening it again changes nothing, rules and settings included
- `laws.test.ts`: P-L14 P-L15: maintenance reports every fact it takes away, and each once (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: P-L15 C-L3: cleaning up a second time does nothing (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: P-L15 E-L11 R15: one candidate can produce only one promoted fact (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- CL 4.0.0 pg confidence constraint migration failed on re-apply (1328a7d)
- CL 4.0.0 release re-run failed; parallel repos raced npm/PyPI publish (7653501, d8689d7, 3db5f24; P4.6)
- CL 3.1.0 document dedup by content hash (added with the feature)
- P2.5 expiry must be exactly once

## P-L16

Every gate has a known-bad implementation it rejects, and every suite has a job that executes it.

Held by:

- `index.test.ts`: E-L15 C-L13 P-L16: every suite that waits for a database server is one the job with one runs
- `kit.test.ts`: bugs that this project once had

Bugs behind it:

- P5.1 retrieval gate had 2 facts and 1 query
- P5.2 scores min-capped to 100; metrics from 1-3 examples; threshold below baseline
- P5 review: class-blind cosine ranker passed the cross-class gate
- P5.3 regex-on-schema pseudo-tests; pg excluded from coverage; three pg suites never ran in CI
- P5 pg pool double-close; coverage crashed on schema.sql; blind debut thresholds (81b1814)
- 96f45e1 pgvector installed into an ephemeral schema and dropped under parallel workers
- P0 status: pg concurrency tests were gated and unrun at close
- 3e54869 / 8299fb7 CI broke from an unpinned lint rule set and a matrix-leg tool (from git log, outside the three documents)

## XC1

After a source or claim is retracted, every derived thing (lessons, counterexamples, rivals, source counts, inherited copies, recompiles, facts, summaries, playbooks) equals what would exist had it never been seen, or says explicitly which part cannot be restored.

Held by:

- `history.test.ts`: R6 C-L4 P-L2 XC1: over a life, what was corrected or forgotten is not shown again until it is said again (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: C-L4 R6 P-L2 XC1: reading the same summary again does not restore retired facts (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: R2 XC1 E-L3: a revocation that cannot rewrite every file rewrites none
- `laws.test.ts`: XC1 C-L4 R6: after revoking a source everything is as if it had never been heard

Bugs behind it:

- 3fe5a4e experience.test.ts:487 (doc "Two runs"): revocations did not reach inherited lessons
- 3fe5a4e experience.test.ts:495: revoked source still cited as counterexample
- 3fe5a4e experience.test.ts:612: revoking from lessons alone broke the minSources promise
- 3fe5a4e experience.test.ts:644: revocations made by an earlier heir were lost
- 3fe5a4e experience.test.ts:743: source listed as revoked while own lessons rest on it
- 3fe5a4e experience.test.ts:540: id held by a revoked source stayed blocked
- 3fe5a4e experience.test.ts:628: revoked record lost once its id was reused
- 3fe5a4e experience-cli.test.ts:70: recompile after revoke did not repeat compile options
- 3fe5a4e experience-cli.test.ts:88: revoke dropped the inheritance
- 3fe5a4e experience-cli.test.ts:226: revoked inheritance returned on recompile
- 3fe5a4e experience-cli.test.ts:173: compile waiting on the lock brought a revoked source back
- 3fe5a4e experience-cli.test.ts:210: record from a revoked source gave no notice
- 3fe5a4e experience-cli.test.ts:220: one person behind many source names could not be revoked at once
- 3fe5a4e experience-cli.test.ts:99: log tombstoned although the lessons could not be rebuilt
- doc What it cannot do / inherit.ts:22: heir cannot restore what the revoked source suppressed (open, documented)
- doc Results H5: revoked sentence relearned from other decisions in 2 of 12 worlds (open, by design)
- BRIEF F3/F4: retired knowledge re-extracted as trusted; summary and playbook keep the claim (open, manager)

## XC2

Support for a belief is a function of the set of distinct decisions and sources behind it: retelling, re-importing, re-inheriting or re-compiling adds nothing, and genuinely new cases always add.

Held by:

- `laws.test.ts`: E-L11 C-L11 R15 XC2 XC4: the same sentence said twice by one person counts as one piece of evidence (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: XC2 R15 E-L11: telling the same decisions again, in any batches, adds nothing

Bugs behind it:

- 3fe5a4e experience.test.ts:48: same decision told repeatedly
- 3fe5a4e experience.test.ts:249: evidence handed down and re-observed counted twice
- 3fe5a4e experience.test.ts:508: duplicates in compile input
- 3fe5a4e experience.test.ts:639: two different decisions under one id, one silently dropped
- 3fe5a4e experience.test.ts:88: history rewritten under an existing id
- 3fe5a4e experience.test.ts:557 (doc "Two runs"): falsehood survived because a repeated source name hid new failures
- 3fe5a4e experience.test.ts:726: per-source clocks starting at zero made new cases look old or counted twice
- compiler.ts:372, 1069: guards for the same
- BRIEF F8: three statements give evidence_count 9 and trust 1 (open, manager)

## XC3

The result depends on what was recorded, never on arrival order, merge direction, timestamp ties or clock magnitude.

Held by:

- `history.test.ts`: C-L9 XC3: over a life, the standing kept along the way is the one computed from the sources anew (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: XC3 R16: arrival order and merge direction do not matter to what counts
- `laws.test.ts`: XC3 XC8: a revocation reads back from the log as it was, or is refused
- `laws.test.ts`: XC3: merge copies the revoked decisions of the other ledger
- `replacements.test.ts`: XC3: the later of two statements in one second holds, in whichever order they are read (in replacements [in-memory]; replacements [postgres]; replacements [sqlite])

Bugs behind it:

- 3fe5a4e experience.test.ts:57: merge order
- 3fe5a4e experience.test.ts:157: decision arrival order
- 3fe5a4e experience.test.ts:841: revocation merge order (first revocation must stand)
- 3fe5a4e experience.test.ts:514: nothing learned when all share one timestamp
- 3fe5a4e experience.test.ts:819: overflow with times at both ends of the number range
- temporal.ts:237 and sqlite/index.ts:644,1842 (19c11e9): backdated created_at must not order event folds or cursors
- adapters/shared/ordering.ts:11: tie-break order had diverged across adapters
- NEW, confirmed by probe/exp-laws.mjs: ledger.merge copies only lived() and revocations, not the other side's revoked decisions, so A.merge(B) keeps 1 revoked decision and B.merge(A) keeps 0; `experience merge` (cli/experience.ts:537) rewrites the log without them
- NEW, confirmed: revoke(src,reason,NaN|Infinity) is accepted and reads back from the log as at:null (ledger.ts revoke does not check at)

## XC4

Certainty rises only through new, independent, successful lived evidence; passing on, imagining, loudness of one source or lack of alternatives never turns a guess into a firm claim.

Held by:

- `history.test.ts`: R15 E-L11 C-L11 XC4: over a life, nothing is trusted that no person and no host said (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L11 C-L11 R15 XC2 XC4: the same sentence said twice by one person counts as one piece of evidence (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: XC4 C-L11 R15: passing lessons on without new evidence never makes a guess firm, and soon changes nothing

Bugs behind it:

- 3fe5a4e experience.test.ts:392 (doc "Two runs"): passing a weak lesson on removed its "?"
- 3fe5a4e experience.test.ts:230: heirs that lived nothing gained credibility
- 3fe5a4e experience.test.ts:418: one source with a huge invented record could not be overruled
- 3fe5a4e experience.test.ts:620: a source where the action failed counted as vouching
- 3fe5a4e experience.test.ts:778: lesson rested on fewer trials than promised
- 3fe5a4e experience.test.ts:791: lesson nobody ever tried
- 3fe5a4e experience.test.ts:759: hunches:false still emitted inherited weak lessons
- 3fe5a4e experience.test.ts:767: dispute hidden by a much louder side
- 3fe5a4e experience.test.ts:437: corrections confused with attempts
- 3fe5a4e experience.test.ts:80,193,330 and contracts/experience.ts:7: dreams must never be evidence
- 3fe5a4e experience.test.ts:503: lesson written from failures only must not exist

## XC5

Whatever way a belief arrived, enough contrary lived outcomes remove it, and ordinary noise or failures elsewhere do not remove a belief that still beats the alternatives.

Held by:

- `laws.test.ts`: XC5: a lesson that heirs keep failing with is given up, however few failures each saw
- `laws.test.ts`: XC5: a lesson that keeps failing is given up, however it came

Bugs behind it:

- 3fe5a4e experience.test.ts:244: inherited misconception must yield
- 3fe5a4e experience.test.ts:403 (doc): narrow falsehood survived 100 generations on fresh credit each time
- 3fe5a4e experience.test.ts:557: failures did not add up across generations
- 3fe5a4e experience.test.ts:568: old inherited lessons outvoted the log they came from
- 3fe5a4e experience.test.ts:183: reversed rule must follow the present
- 3fe5a4e experience.test.ts:709 (doc): good advice not passed on where the best action works under half the time
- 3fe5a4e experience.test.ts:751: established lesson lost because failures elsewhere were corrected
- 3fe5a4e experience-cli.test.ts:276: bad luck reported as a failing circumstance
- doc What it cannot do: very uneven sources can lose a still-good lesson (open, known); heir worse than a beginner after a rule change (open)

## XC6

Inherited or bounded-out material changes the result only through its recorded evidence: conditions the compiler cannot search, lines it cannot reach and lessons without provenance must not perturb what is learned.

Held by:

- `laws.test.ts`: XC6 R14: inherited conditions there is no room to search change nothing that is learned
- `laws.test.ts`: XC6: inherited lessons about things that never occur change nothing that is learned

Bugs behind it:

- 3fe5a4e experience.test.ts:582: inherited conditions with no room to search swayed learning
- 3fe5a4e experience.test.ts:805: line written that a line above always answers
- 3fe5a4e experience.test.ts:604: lesson without conditions not accepted/passed on
- 3fe5a4e experience.test.ts:237: lessons about unvisited places must be kept
- 3fe5a4e experience.test.ts:313: provenance belonging to another artifact accepted
- 3fe5a4e experience-cli.test.ts:294: provenance lacking part of the evidence

## XC7

Every written lesson is reachable, supported by tried cases, stated no wider than the evidence, and the search does not stop while a supported lesson remains.

Held by:

- `laws.test.ts`: XC7 R16: every lesson can be reached and rests on enough tried cases
- `laws.test.ts`: XC7: a rule with exceptions is written once, however many groups have one

Bugs behind it:

- 3fe5a4e experience.test.ts:198: exceptions forced a broad rule to be rewritten per group
- 3fe5a4e experience.test.ts:463: chose a wider condition among equally explanatory ones
- 3fe5a4e experience.test.ts:687: rare case fell through and its action was advised to everyone
- 3fe5a4e experience.test.ts:798: search stopped when the best candidate no longer held
- 3fe5a4e experience.test.ts:697 (and 341): suspected limit missed when the fact was early or rare
- 3fe5a4e experience.test.ts:811: partial outcomes miscounted
- 3fe5a4e experience.test.ts:445: effect estimate
- 3fe5a4e experience.test.ts:514: see XC3

## XC8

Anything accepted on write reads back identical through every serialization and backend, for any string or number.

Held by:

- `laws.test.ts`: C-L8 R8 P-L10 XC8: every field that is accepted reads back as it was given (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: XC3 XC8: a revocation reads back from the log as it was, or is refused
- `laws.test.ts`: XC8 C-L8 R8: ledgers and lessons read back exactly, whatever words they hold

Bugs behind it:

- 3fe5a4e experience.test.ts:430 and 107 (doc): value starting "->" made a whole artifact unreadable
- 3fe5a4e experience.test.ts:826 / artifact.ts:15: lone surrogate changed when saved
- 3fe5a4e experience.test.ts:834, 116: __proto__ and constructor as fact names
- 3fe5a4e experience.test.ts:95: log round trip
- 3fe5a4e experience.test.ts:628: revoked records survive re-serialization
- adapters/postgres/index.ts:795,1801,2456,3282,3320 (612ad96): pg dropped error, visibility_class, source_working_memory_id, created_at
- postgres/index.ts:156,1082 (b18f27f, 81b1814): float/Infinity rejected by pg integer columns, silently stored by SQLite
- adapters/sqlite/embeddings.ts:124 and schema.ts:401: errors swallowed as "already migrated"

## XC9

Input the system does not understand or cannot honour is rejected loudly and changes nothing; it is never silently ignored.

Held by:

- `laws.test.ts`: E-L14 XC9 R9 P-L9: an odd value is stored as it is or refused with a typed error (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: preserves or refuses large priorities (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: records fractional fact dates at the precision of the store (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: rejects NaN as a turn date (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9 P-L9: rejects an infinite turn date (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L14 XC9 R9: a limit is a positive whole number or refused, everywhere with the same words (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: XC9 XC10 E-L14: a batch with one bad decision is refused and changes nothing

Broken today:

- `laws.test.ts`: E-L14 XC9 R9 P-L9 is broken: a time with a fraction is cut to a whole second. (needs Postgres) (owner: one-store-the-rest)

Bugs behind it:

- 3fe5a4e experience.test.ts:552 and experience-cli.test.ts:200: misspelled "correction" would vanish
- 3fe5a4e experience.test.ts:122: non-artifact text
- 3fe5a4e experience-cli.test.ts:200: numeric situation values silently misread
- 3fe5a4e experience-cli.test.ts:303: budget cut lessons silently
- 3fe5a4e experience.test.ts:80: dreamed entry in a batch
- schema.ts:10,50: disk full/locked swallowed; newer database re-stamped down

## XC10

An operation that fails or crashes partway leaves the previous state intact; a mutation and its audit event exist together or not at all.

Held by:

- `history.test.ts`: R2 E-L3 C-L1 P-L4 XC10: over a life, a correction whose write fails is made whole or not at all (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: a missing or foreign summary leaves no part of a fact batch (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: an operation that fails leaves nothing behind (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L3 C-L1 R2 P-L4 XC10: processExchange stores both turns or neither (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: XC9 XC10 E-L14: a batch with one bad decision is refused and changes nothing

Bugs behind it:

- 3fe5a4e experience.test.ts:80: rejected batch changed nothing
- 3fe5a4e experience-cli.test.ts:188: read-only file caused partial write
- 3fe5a4e experience-cli.test.ts:125: output could overwrite the log or an unrelated file
- 3fe5a4e experience-cli.test.ts:99: log changed before provenance was checked
- cli/experience.ts:134: half-written files
- ledger.ts merge rollback on id conflict
- adapters/sqlite/index.ts:449 and postgres "Phase 2.1/2.2" sites (19c11e9): row without event, partial promotion
- sqlite/schema.ts:61-71,913-1063,1132 (8c81a6f): interrupted migration stranded or overwrote user rows
- adapters/memory/index.ts:464,736: mid-batch throw left rows
- sync-to-async.ts:63 (open): async transaction body on a sync adapter is not atomic
- cli replaceFiles renames files one by one, so a crash between renames leaves provenance and lessons mismatched (detected by digest, not repaired; not probed)

## XC11

Concurrent operations produce only states that some sequential order could: one winner, one event, no lost write, no deadlock, no lock left or stolen.

Held by:

- `laws.test.ts`: C-L2 R1 P-L3 XC11: an item has at most one holder, and a free one can always be claimed (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3 XC11: of several callers who race for one change, one wins (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: C-L2 R1 P-L3 XC11: the watermark ends at the newest event (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3 XC11: two calls at once end well, whatever the order of their statements (needs Postgres)
- `laws.test.ts`: C-L2 R1 P-L3 XC11: who reads the events during two writes and goes on from there misses none (needs Postgres)

Bugs behind it:

- 3fe5a4e experience-cli.test.ts:159: concurrent records lost decisions, also via symlinked path
- 3fe5a4e experience-cli.test.ts:173: compile used a ledger read before the lock
- 3fe5a4e experience-spend.test.ts:73: release removed another process's lock
- experience-spend.test.ts:65: two processes spending at once
- postgres/index.ts:1389,1427,2696 (8c81a6f): duplicate expiry events and claim overwrite
- sqlite/index.ts:2293 and postgres 2595: optimistic lock check outside the UPDATE
- sqlite/index.ts:2625,3037 and postgres 2885: write-on-read double emission
- postgres/index.ts:1985: ABBA deadlock on candidate promotion
- postgres/index.ts:4222: session advisory lock leaked across pool connections and hung later writers
- postgres/index.ts:4211: index creation race
- BRIEF F6 (open): reads still append events and rewrite access counts

## XC12

Output never exceeds its budget by the caller's own measure, and time, memory and money stay within a stated bound however large or odd the input.

Held by:

- `history.test.ts`: E-L12 C-L12 XC12: over a life, a context keeps its token budget, or says what it left out (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L12 C-L12 XC12: context stays within its token budget, or says what it could not leave out (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: XC12 E-L12 R16: lessons fit the budget by the reader's own count

Bugs behind it:

- 3fe5a4e experience.test.ts:519 and 149: budget passed with a tokenizer that prices the whole above its lines; whitespace undercounted
- 3fe5a4e experience.test.ts:532: hundreds of inherited conditions blew memory
- doc "Two runs": one repair could loop forever (no named test)
- compiler.ts:191: overflow (see XC3)
- cbc0009 sqlite full-text search quadratic in scope size
- context.ts:1217: playbooks pushed context over budget
- contracts/policy.ts:86 and composition/presets.ts:43: unbounded context by default
- server/http-server.ts:742: rate-limit map grew without bound
- core/aliases.ts:224 quadratic comparison; manager.ts:990 N+1
- experience-spend.test.ts:35,58,83,115,129,139,151: spend limit must be checked before the call, assume worst case on unknown usage or retries, count non-ASCII tokens, charge nothing for refusals
- BRIEF baseline (open): getContext 2 s at 100k, getFactsAt throws over 5,000 events

## XC13

Nothing an observer is not entitled to see (another scope or tenant, a private fact, a lone source's words, secrets in errors or paths) changes or appears in anything that observer receives.

Held by:

- `history.test.ts`: R5 E-L1 C-L5 P-L7 XC13: over a life, what another tenant does changes nothing here (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: a manager neither shows nor changes a thing of another scope by its id (in manager on 'memory'; manager on 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: malformed scope names are rejected before encoding (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: private things of other scopes change nothing that a scope shows (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L1 C-L5 R5 P-L7 XC13: tenants with different names never share anything (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')

Bugs behind it:

- 3fe5a4e experience.test.ts:263 and 472: client name from a single source leaked into shared lessons (12 of 12 worlds by default, doc Results)
- 3fe5a4e experience-cli.test.ts:256: private log became public or unrelated provenance overwritten
- 3fe5a4e experience-cli.test.ts:88: provenance must not contain local paths
- manager.ts:1003 and adapters/sqlite/embeddings.ts:39, postgres 4392: semantic search leaked private facts cross-scope (612ad96)
- sqlite/index.ts:286,668 and postgres 1314: event log leaked full fact text
- temporal.ts:442: replay widened scope without the visibility gate
- adapters/shared/visibility.ts:17,63; context.ts:176 duplicate visibility copies
- episodic.ts:256,388: unrelated sessions leaked into recap/reflection
- capabilities/graph.ts:77,112: cross-scope or orphan edges
- http-server.ts:623-635,1068,2088,2587 (89a15d7): key comparison timing, 400-before-403 route disclosure, internal errors in 500s

## XC14

State reconstructed for time T equals what was live at T, uses nothing recorded after T, and says so when it cannot be exact.

Held by:

- `history.test.ts`: R4 E-L5 C-L7 P-L5 XC14: over a life, what was so at a time stays what memory says was so then (in a life on memory; a life on postgres; a life on sqlite)
- `laws.test.ts`: E-L4 C-L7 R4 P-L5 XC14: the events up to any moment rebuild what was live at that moment (in storage contract: 'memory'; storage contract: 'postgres'; storage contract: 'sqlite')
- `laws.test.ts`: E-L5 XC14 P-L5: the state at a past moment does not depend on what was recorded later, whatever date that has (in manager on 'memory'; manager on 'sqlite')

Bugs behind it:

- temporal.ts:237 (19c11e9): fold order followed backdated created_at
- temporal.ts:279: replayed playbook revision_count/updated_at differed from live
- temporal.ts:767: fast path missed retired facts or replay missed windowed ones
- manager.ts:1476-1521: live embedding index leaked future data into historical context (pre-cutover remains best-effort, open)
- temporal.ts:105: replay rank exceeded 1
- postgres/index.ts:1217 (b18f27f): unbounded time range bound -Infinity
- 3fe5a4e experience.test.ts:697: outcomes before a lesson changed must still be explainable

## XC15

Every backend and every code path for the same question applies the same rules and returns the same answers.

Held by:

- `differential.test.ts`: memory/sqlite

Bugs behind it:

- adapters/shared/search.ts:10-12: copied option resolver drifted; Postgres regressed activeOnly
- search.ts:84, memory/index.ts:181,189, postgres 3383: rank was array index, clamped to a constant, or 0
- search.ts:65, sqlite 1885, postgres 1582/2158/3388: raw query operators and empty-token queries
- memory/embeddings.ts:37 and manager.ts:833, postgres 229: model="unknown" filter killed semantic search
- curation.ts:346, embeddings.ts:75: same-dimension model swap compared incompatible vectors
- postgres 4267: metadata.dimensions trusted over the column
- 67ef502: HNSW index on a vector column without dimensions
- sqlite 342: post-filter starved matches beyond LIMIT
- server/operations/types.ts:40, mcp-server.ts:1158: registry vs tool drift
- cbc0009: search plan differed by level

# Counterexamples

Cases reproduced against 5.1.0: 180. A test in the repository
names 180 of them today.
The law is the one that a case breaks.

| Case | Law | Owner | Test |
|---|---|---|---|
| FL-2 | R4 | memory-adapter-and-recorder, past-by-event-cut | `src/__tests__/counterexamples/temporal-and-memory.test.ts` |
| FL-3 | R4 | memory-adapter-and-recorder, past-by-event-cut | `src/__tests__/counterexamples/temporal-and-memory.test.ts` |
| FL-4 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-5 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-6 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-8 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-9 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-11 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-12 | R4 | past-by-event-cut, statements-and-recall | `src/__tests__/counterexamples/past.test.ts` |
| FL-13 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-14 | R4 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| FL-16 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-17 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| FL-21 | R4 | memory-adapter-and-recorder | `src/__tests__/counterexamples/temporal-and-memory.test.ts` |
| FL-22 | R4 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| FL-23 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| CERT-C1 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| CERT-C2 | R15 | statements-and-recall | `src/__tests__/counterexamples/correction-boundaries.test.ts` `src/__tests__/counterexamples/statements.test.ts` |
| CERT-C3 | R15 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| CERT-C4 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| CERT-C5 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| CERT-C6 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| CERT-C7 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| CERT-C8 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| CERT-C9 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| CERT-C10 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| CERT-C11 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| CERT-C12 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| CERT-C13 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| CERT-C14 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| CERT-S1 | R15 | formation-repairs | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/correction-boundaries.test.ts` |
| CERT-S2 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| IND-1 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| IND-2 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| IND-3 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/formation.test.ts` |
| IND-24 | R15 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| IND-29 | R15 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| IND-5 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| IND-5b | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| IND-5c | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| IND-6 | R15 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| IND-7 | R15 | formation-repairs | `src/__tests__/counterexamples/admission.test.ts` |
| IND-8 | R15 | formation-repairs | `src/__tests__/counterexamples/admission.test.ts` |
| IND-30 | R15 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| IND-10 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| IND-12 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| IND-14 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| IND-16 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| IND-17 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| IND-18 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| IND-21 | R15 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| IND-23 | R15 | formation-repairs, carriers | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/carriers.test.ts` |
| IND-26 | R15 | experience-ledger-repairs | `src/__tests__/counterexamples/experience.test.ts` |
| IND-34 | R15 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| SELF-C1 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| SELF-C2 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| SELF-C4 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| SELF-C5 | R15 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| SELF-C6 | R15 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| SELF-C7 | R15 | formation-repairs | `src/__tests__/counterexamples/admission.test.ts` |
| SELF-C8 | R15 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| SELF-C9 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| SELF-C11 | R15 | pure-reads-and-receipts | `src/__tests__/counterexamples/receipts.test.ts` |
| SELF-C12 | R15 | pure-reads-and-receipts, bounded-selection | `src/__tests__/counterexamples/receipts.test.ts` |
| SELF-C13 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| SELF-C14 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| SELF-C15 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| SELF-C16 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| SELF-C17 | R15 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| SELF-C18 | R15 | pure-reads-and-receipts | `src/__tests__/counterexamples/receipts.test.ts` |
| SELF-C19 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| SELF-C20 | R15 | every-other-writer | `src/__tests__/counterexamples/server.test.ts` `src/__tests__/counterexamples/writers.test.ts` |
| SELF-C22 | R15 | carriers, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/carriers.test.ts` |
| SELF-C23 | R15 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| RES-C1 | R6 | formation-repairs, sqlite-store, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/formation.test.ts` `src/__tests__/counterexamples/postgres.test.ts` `src/__tests__/sqlite-beliefs.test.ts` |
| RES-C2 | R6 | formation-repairs, sqlite-store, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/postgres.test.ts` `src/__tests__/sqlite-beliefs.test.ts` |
| RES-C3 | R6 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| RES-C4 | R6 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| RES-C5 | R6 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| RES-C6 | R6 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| RES-C7 | R6 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| RES-C8 | R6 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| RES-C9 | R6 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| RES-C10 | R6 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| RES-C11 | R6 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| RES-C12 | R6 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| RES-C13 | R6 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| RES-C14 | R6 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| RES-C15 | R6 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| RES-C16 | R6 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| RES-C17 | R6 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` `src/__tests__/promises.test.ts` |
| RES-C18 | R6 | statements-and-recall, server-isolation, live-indexes-and-adoption | `src/__tests__/counterexamples/adapters.test.ts` `src/__tests__/counterexamples/server.test.ts` |
| RES-C19 | R6 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| RES-C20 | R6 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| RES-C21 | R6 | correct-forget-restore | `src/__tests__/counterexamples/correct.test.ts` |
| RES-C22 | R6 | admission-and-standing, every-other-writer | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/writers.test.ts` |
| RES-C23 | R6 | carriers | `src/__tests__/counterexamples/carriers.test.ts` `src/__tests__/counterexamples/correction-boundaries.test.ts` |
| RES-C24 | R6 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| RES-C26 | R6 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| CONC-1 | R1 | postgres-repairs, model-checking | `src/__tests__/counterexamples/postgres.test.ts` |
| CONC-2 | R1 | postgres-repairs, model-checking | `src/__tests__/counterexamples/postgres.test.ts` |
| CONC-3 | R1 | postgres-repairs, model-checking | `src/__tests__/counterexamples/postgres.test.ts` |
| CONC-4 | R1 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| CONC-5 | R2 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| CONC-6 | R4 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| CONC-7 | R1 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| CONC-8 | R1 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| CONC-9 | R1 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| CONC-10 | R1 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| CONC-11 | R1 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| CONC-12 | R2 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| CONC-13 | R1 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| CONC-15 | R1 | sqlite-repairs, pure-reads-and-receipts | `src/__tests__/counterexamples/sqlite.test.ts` |
| CONC-16 | R1 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| CONC-17 | R1 | sqlite-repairs, sqlite-store | `src/__tests__/counterexamples/sqlite.test.ts` |
| CONC-19 | R1 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| CONC-25 | R9 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| CONC-26 | R1 | pure-reads-and-receipts | `src/__tests__/counterexamples/receipts.test.ts` |
| CONC-27 | R1 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| TENANT-T1 | R5 | sqlite-bounded-indexes | `src/__tests__/counterexamples/postgres.test.ts` `src/__tests__/counterexamples/sqlite.test.ts` |
| TENANT-T2 | R5 | sqlite-bounded-indexes | `src/__tests__/counterexamples/postgres.test.ts` `src/__tests__/counterexamples/sqlite.test.ts` |
| TENANT-T3 | R5 | server-isolation | `src/__tests__/counterexamples/server.test.ts` |
| TENANT-T4 | R5 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| TENANT-T5 | R5 | server-isolation | `src/__tests__/counterexamples/server.test.ts` |
| TENANT-T7 | R5 | postgres-repairs, postgres-bounded-indexes | `src/__tests__/counterexamples/postgres.test.ts` |
| TENANT-T8 | R5 | bounded-upkeep | `src/__tests__/upkeep-cost.test.ts` |
| TENANT-T9 | R5 | server-isolation | `src/__tests__/counterexamples/server.test.ts` |
| TENANT-T10 | R5 | server-isolation | `src/__tests__/counterexamples/server.test.ts` |
| TENANT-T11 | R5 | pure-reads-and-receipts | `src/__tests__/counterexamples/receipts.test.ts` |
| TENANT-T12 | R5 | server-isolation, past-by-event-cut | `src/__tests__/counterexamples/server.test.ts` |
| TENANT-T14 | R5 | sqlite-bounded-indexes | `src/__tests__/counterexamples/sqlite.test.ts` |
| TENANT-T15 | R5 | server-isolation | `src/__tests__/counterexamples/server.test.ts` |
| TENANT-T16 | R5 | server-isolation | `src/__tests__/counterexamples/server.test.ts` |
| TRUST-1 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/promises.test.ts` |
| TRUST-2 | R15 | formation-repairs, every-other-writer | `src/__tests__/counterexamples/formation.test.ts` `src/__tests__/counterexamples/writers.test.ts` |
| TRUST-3 | R15 | every-other-writer, server-isolation, public-surfaces | `src/__tests__/counterexamples/server.test.ts` `src/__tests__/counterexamples/surfaces.test.ts` `src/__tests__/counterexamples/writers.test.ts` |
| TRUST-4 | R15 | formation-repairs | `src/__tests__/counterexamples/admission.test.ts` |
| TRUST-5 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/formation.test.ts` |
| TRUST-6 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/counterexamples/correction-boundaries.test.ts` |
| TRUST-7 | R15 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| TRUST-8 | R15 | every-other-writer, server-isolation | `src/__tests__/counterexamples/server.test.ts` `src/__tests__/counterexamples/writers.test.ts` |
| TRUST-9 | R15 | formation-repairs, admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` `src/__tests__/promises.test.ts` |
| TRUST-10 | R15 | server-isolation | `src/__tests__/counterexamples/server.test.ts` `src/__tests__/promises.test.ts` |
| TRUST-11 | R15 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| TRUST-13 | R15 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| TRUST-16 | R15 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| TRUST-17 | R15 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| TRUST-18 | R15 | sqlite-repairs, postgres-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| TRUST-19 | R15 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| TRUST-20 | R15 | server-isolation | `src/__tests__/counterexamples/server.test.ts` |
| Q-C1 | R14 | formation-repairs, postgres-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| Q-C2 | R9 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| Q-C3 | R9 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| Q-C4 | R9 | memory-adapter-and-recorder | `src/__tests__/counterexamples/temporal-and-memory.test.ts` |
| Q-C5 | R14 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| Q-C6 | R10 | formation-repairs, postgres-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| Q-C7 | R12 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| Q-C8 | R9 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| Q-C9 | R14 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| Q-C10 | R14 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| Q-C11 | R14 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| Q-C12 | R4 | past-by-event-cut | `src/__tests__/counterexamples/past.test.ts` |
| Q-C13 | R14 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| Q-C14 | R2 | every-other-writer | `src/__tests__/counterexamples/writers.test.ts` |
| Q-C15 | R9 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| Q-C16 | R9 | memory-adapter-and-recorder | `src/__tests__/counterexamples/temporal-and-memory.test.ts` |
| Q-C17 | R9 | sqlite-repairs, postgres-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| Q-C18 | R14 | statements-and-recall | `src/__tests__/counterexamples/statements.test.ts` |
| Q-C19 | R17 | carriers | `src/__tests__/counterexamples/carriers.test.ts` |
| Q-C20 | R9 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| Q-C21 | R9 | postgres-repairs | `src/__tests__/counterexamples/postgres.test.ts` |
| Q-C22 | R14 | admission-and-standing | `src/__tests__/counterexamples/admission.test.ts` |
| Q-C23 | R3 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| Q-C24 | R6 | sqlite-repairs | `src/__tests__/counterexamples/sqlite.test.ts` |
| Q-C25 | R9 | memory-adapter-and-recorder, server-isolation | `src/__tests__/counterexamples/server.test.ts` `src/__tests__/counterexamples/temporal-and-memory.test.ts` |
| Q-C26 | R15 | formation-repairs | `src/__tests__/counterexamples/formation.test.ts` |
| Q-C27 | R14 | memory-adapter-and-recorder | `src/__tests__/contracts-input.test.ts` `src/__tests__/counterexamples/temporal-and-memory.test.ts` `src/__tests__/property/laws.test.ts` |
| Q-C28 | R9 | memory-adapter-and-recorder | `src/__tests__/contracts-input.test.ts` `src/__tests__/counterexamples/temporal-and-memory.test.ts` |
| Q-C30 | R14 | bounded-selection | `src/__tests__/counterexamples/reads.test.ts` |
| Q-C31 | R9 | experience-ledger-repairs | `src/__tests__/counterexamples/experience.test.ts` |
