# Changelog

All notable changes to `memory-layer` are documented here.

## 6.0.0 - 2026-12-30

Trace a decision to the words that led to it, try a different history and correct what depended on a false fact. The [offline demo](examples/debug-your-past/README.md) shows the full workflow.

### Before upgrading

Back up your data and read the [upgrade guide](docs/UPGRADING.md). SQLite upgrades the file on open. PostgreSQL requires a schema migration. Review changes to trust, ranking and validation below. The [results](docs/RESULTS.md) include known performance limits and the two existing quality exceptions.

### Fixed

- Refuse the entire fact batch if a source summary is missing or belongs to another tenant.
- Avoid false PostgreSQL word matches caused by a trailing vowel after accent removal.
- Keep a correction as a proposal when a higher authority has rejected its replacement in another scope.
- Reject invalid turn token estimates before writing a turn or recording an event.
- Reject malformed scope names before database encoding can merge distinct tenant identities.
- Apply the work text redaction policy to playbooks, revisions, edits, handoffs and their event records.
- Preserve compatible facts about multiple members of the same family or group.
- Allow a candidate to be promoted only once, including when several callers race.
- Return every embedding in input order when a batch exceeds the cache capacity.

### Added

- `memory.belief`: why something is believed. `why` names the smallest sets of statements that hold it up, who said them and what speaks against it; `when` the times in which it was believed; `blame` the statement that completed the first sufficient set; `dependents` what rests on it; `verify` recomputes every standing from the sources. `correct`, `forget`, `restore`, `proposals` and `confirm` change what is believed, and keep the record of it. A fact from before the upgrade answers that its origin was not recorded. Experimental.
- `memory.belief.branch({ at })`: a copy of the memory as it is, or as it was at a time or after an event, that can be corrected without writing anything. A branch answers `getContext`, `search`, `facts`, `standing` and `why`, and `diff()` lists what stands differently. Opening one reads the past once. Experimental.
- `memory.belief.replay({ without })`: goes through recorded history again as if something had never been said. It first replays with nothing left out: only what comes out as recorded can show a cause. The report says what it could not reproduce and why. The decisions taken again are those of the answers that were stored with a receipt, or of the `receipts` that are handed in. Experimental.
- `memory.belief.bisect({ good, bad, test })`: finds the event at which a test of the past changes its answer, in about 20 tries for a million events, and whose words it came from. If the answer changed because something ran out and not because of an event, it says so and names nobody. Each try builds the memory of that time. Experimental.
- `memory.belief.smallestChange(target)`: the fewest words without which a belief, or the fewest shown things without which a decision, would have been another. `claim` says whether every smaller set was tried (`smallest`) or not (`irreducible`, `gave_up`). A context from `getContext(question)`, of the memory or of an unchanged branch, carries the `receipt` that it takes. Experimental.
- `memory.belief` over HTTP (`/v1/beliefs/...`, fourteen routes), MCP, the Python client and the command line (`memory-layer why|when|correct|branch|bisect|proposals`). `memory_correct` joins the core MCP tools (25 now); the other thirteen come with the admin tools. Over the wire `bisect` asks since when the context for a question has shown some words, and `smallestChange` takes a belief and at most 50 tries. Over the wire a model, a tool or a document only proposes and a person confirms; `forget` and `restore` need a person or the admin key; and a key sees and corrects nothing beyond its `maxCrossScopeLevel`. A branch is one request: the corrections to try and, if wanted, a question; the answer has the context before and after.
- Recall: when `getContext` is given a question, the context now also holds what was actually said that bears on it, archived turns included, word for word with speaker and date (`context.recall`, and "What Was Said" in the prompt). A slip of one letter in a word of 5 to 15 letters is forgiven, for at most three words of a question and never in a name; the prompt says which word was read as which. An answer comes with what was said about it later, and a sentence with the next one, which may complete, limit or end it. When nothing bears on the question, the prompt says so. `contextPolicy.recallTokenBudget` sets the room for it (default 800 tokens, never more than a quarter of `tokenBudget`); 0 turns it off. A frozen session snapshot holds no recall, because it is shown for every later question.
- `readStatement(sentence)`: how a sentence is meant (asserted, denied, hedged, asked, quoted, ...) and, where it can be read whole, what it says about what. Experimental.
- `findRulings`, `getTurnsBeside` and `findRetiredWithoutReason`, three optional storage adapter methods. `findRulings` tells what was taken back, `findRetiredWithoutReason` what an older version retired. Recall needs it and `findTurnsByWords`; on an adapter without them the context is what it was. Experimental.
- `voiceOf` in the options of `createMemory` and `createMemoryManager`: whose voice a stored turn is in, for hosts whose agents write turns in the role `user`. By default the role says it. Experimental.
- `runRankProgram`, an optional storage adapter method through which `getContext` reads facts best first. SQLite and Postgres have it. On an adapter without it, all facts of the scope are read as before, with the same result. Where many facts are trusted alike, it asks SQLite which of them share the most words with the question, so those need not all be read either. Experimental.
- `listAllExcluded` in the options of `getContext`, and `debugTrace.excludedTotal`. Experimental.
- `getContext` returns `context.receipt`: what the context was built from. The next assistant turn is stored together with it, in one transaction, so `memory.belief.replay` can go through the answers that were given, and a correction names the answers that were given the wrong fact. An answer can name its receipt (`processTurn('assistant', text, actor, receipt)`, and the last argument of `processExchange`). An exchange that names none takes the context that was given out for its question. Any other answer that names none is stored with the receipt of the one context that was given out since the last answer, and without a receipt if there were several, as with several clients on one server: whose answer it is is not guessed. `getContext(question, { inspectOnly: true })` only looks, and takes no part in this; `/v1/health` and `/v1/inspect/...` read that way. A receipt that cannot be kept never costs the answer: the turn is stored without it, and the log says so (`memory.receipt.lost`). `recordDecision({ receipt, outcome })` keeps the receipt of a decision that is no turn, and a good outcome counts as a successful use of its facts. Experimental.
- A bundle also carries why its facts are believed (`bundle.beliefs`): who said them and when, what was concluded from what, and which claims they took the place of. Both `metadata.leftOut` of a bundle and `leftOut` of an import name what does not come along. Experimental.
- `principal` in the options of `ingestDocument` and `importBundle`: who hands it in. The servers give the principal of the key. `keyLevel`, there and in `promoteResponse`: the widest level that they may read. Experimental.
- `derive()` stores its conclusions on an asynchronous store too: with `{ asyncAdapter, scope }` in place of `{ adapter, scope }` it returns a promise. Experimental.
- `scripts/export-memory.mjs` and `import-memory.mjs` carry the beliefs, so a restored copy keeps out what was corrected.
- `disputedKnowledge` in the context over HTTP and MCP: facts that a later statement contradicts. The prompt named them already.
- `examples/debug-your-past`: a demo that lives three years of five agents, finds the one false sentence behind a wrong decision, corrects it and shows what changed and what did not. `node examples/debug-your-past/run.mjs`, no key and no network.
- Save an answer with `getContext(question, { keep: 'label' })`, then ask `memory.callbacks.recheck(label)` what changed. `pending()` checks a batch and `close(label)` stops watching. Kept answers can add database work when facts change. Automatic checks require `experimentalAutoRecheck: true` because they missed the work target. The draft benchmark counts calls after each session and excludes in-session calls. Measured on 6 lives of `evals/agent-life` with marks fixed beforehand, and rules in place of a model to read the answers (`evals/callback`): 98.0% of the notices are true (95% interval 97.3 to 98.9, mark 70), 99.6% of the changes are found (98.9 to 100, mark 95), 29.8 points more than by two shared words (27.5 to 32.8, mark 5). **The mark for work was missed by far**: 85.2% of the kept answers are asked again after a session (83.7 to 86.5), and it should have been 5%. So it saves little over asking everything again; what it adds is that nobody has to remember to ask. This is the third run. The first, of a rule that went by shared words, asked 34.2% again and could not see a change in other words. The second missed the mark for true notices when they are counted by what changed (78.9%, 66.8 to 93.6), because of a fault that is repaired. Experimental.
- `ledger.refile(id, situation, reason)`: files a decision under what was really so, when memory had been told something false. It adds a record and changes none. Experimental.

### Changed

- Correcting one independent claim in a stored sentence keeps the other claim active. The original stays in the history for restore. Importing an older bundle checks the ruling on each claim, including when the export and correction share a timestamp.

- The in-memory, SQLite and PostgreSQL adapters now share the rules for reading and writing turns, summaries, facts, candidates and evidence. Active facts come in order of last access, newest ID first on ties. Active summaries and evidence come newest first. This can change which fact fits in a short context.
- The in-memory adapter now rejects missing references when inserting candidates or evidence, including a bad reference in the middle of a batch. Create the referenced records first.

- A later statement takes the place of an earlier one in more cases: "Omar leads the design team now" after "Lena leads the design team", "The deadline is 19 May" after "The deadline is 12 May". It does so only where one value can stand, or one at a time and the later one says "now"; the places are listed in `src/core/frames.ts`. Where that is not certain both stay, and the earlier one is `disputed` or marked "in conflict with a later one" in the prompt. "Nadia speaks Turkish now" takes nothing from her Dutch.
- The prompt is shorter: a section with nothing in it is not printed, and nothing is printed twice. `formatContextForPrompt` is meant to be sent together with `context.activeTurns`: what one of those turns says is not repeated, except blockers. A host that sends the text alone passes a context with `activeTurns: []`.
- With a question, at least one place among the facts is kept for what the question finds, however many trusted facts there are, and under a tight budget the fact that answers outlives those that do not.
- `processExchange` stores an answer without text, for example one that only called tools, as `(no text)` on every store. 5.1.0 refused the whole exchange in memory and on SQLite, and stored an empty turn on Postgres.
- Work items, claims, handoffs, governance, scope settings, playbooks, associations, documents, compaction logs and the context monitor are written once for all three stores, so they answer alike. What differs from 5.1.0:
  - All stores: a claim that had lapsed when it is released comes back as `expired`, and ended when it lapsed.
  - SQLite and in memory: lists of handoffs keep their `limit`; claims and handoffs carry `source_event_id`; a playbook with an earlier date has `updated_at` equal to `created_at`.
  - SQLite: `updateWorkItemStatus` raises the version of the item, so an `expectedVersion` read before it is a conflict; playbooks no longer carry the raw `references_json`; a severity or scope level that an invariant does not have is absent, not null.
  - In memory: claims, handoffs, active playbooks and associations come newest first; deleting a work item deletes its claims and handoffs; renewing or releasing a claim that somebody else took over gives null instead of a `ConflictError`; a monitor write that leaves out the last compaction keeps it.
  - Postgres: searches find and rank as on SQLite, by the texts of the scope alone, and give equal hits in the same order; the numbers in `rank` are others. What 5.1.0 found by another form of an English word still comes, after the hits that have the word itself. A context and a search read a bounded number of rows once `migratePostgres` has run, which also builds the word index (about 820 MB for 100,000 facts and as many turns; a write takes 2 to 4 ms more). Vectors of several dimensions can be stored side by side, and an HNSW index that 5.1.0 made is better dropped and made anew. `createPostgresAdapter(pool, { keepPlans: true })` is new. See DEPLOYMENT.md.
  - Postgres: null for the last compaction of a monitor clears it; an unknown visibility class of a work item and an unknown compaction state are refused. On a database that is still at the schema of 5.1.0, a claim over an ended one gets a new id.
  - SQLite and Postgres: a contract named `__proto__` is read back; a limit of 0 or null in a list of claims is refused.
- Reading writes nothing: `getContext`, `search`, `searchCrossScope`, `getSessionBootstrap` and `memory.belief.proposals` change no row and append no event. `access_count` and `last_accessed_at` count recorded answers that were given the fact, no longer look-ups, and only for facts of the scope that answers; `successful_use_count` rises only through `recordDecision`, which is for decisions that are no turns, so a chat never raises it. A host that sorts or cleans up by them sees lower counts than before. `touchSelectedKnowledge` is accepted and does nothing.
- The state of a session is worked out when it is read, from all of its active turns and summaries, also from those that find no room in the token budget. The package no longer writes `session_state` rows or `session_state.updated` events, so event ids run lower. What `getSessionState` of an adapter returns is what the host itself stored, or what an older version left behind: read `(await memory.getContext()).sessionState` instead.
- After an upgrade, answers are stored without a receipt until the older facts of their tenant have their records. Each write does some of them and `runMaintenance` now does the rest at once, which can take half a minute for 100,000 facts: see [Facts from before the upgrade](docs/DEPLOYMENT.md#facts-from-before-the-upgrade).
- A store that is decorated with a `Proxy` or `Object.create` around `wrapSyncAdapter(...)` sees every turn that is stored, `processExchange` included. The writes of an exchange go through it one by one, as they did for a decorated copy.
- Facts that rank equal in a context come in the same order on every store: the one last given to an answer first, then the newest.
- The built-in extractors form facts from the turns themselves: whole sentences as they were said, each with its stance, instead of fragments of a summary. A question stays with its answer, and "sorry, make that Tuesday" with what it corrects. One plain statement of a person is enough to be trusted, if the whole sentence was understood. What is supposed, planned, quoted, told by somebody else or only partly understood is kept as provisional, and changes nothing that is known. Questions, and what an assistant says, are not kept as facts; the turns stay, and recall finds them.
- A fact takes the place of another if both give the same subject and attribute a value of the same kind ("the owner of Beacon is Lee", then "... is Mina", but not "... is on holiday"), or if it says that the old value is gone ("we replaced Lee with Mina as ..."). Facts that only look alike stand side by side.
- `createRegexExtractor`, `createEnhancedRegexExtractor` and `createHeuristicExtractor` return whole sentences now, and all read the same way. Code that matched the old fragments has to be adapted. The option `legacy` of `createRegexExtractor` is accepted, does nothing and is deprecated.
- What a caller retired stays out until a person says it again: compaction, an ingested document, a promoted answer or an agent that repeats it does not bring it back, and recall shows neither the words behind it, nor the replies to them, nor the same answer in other words. Maintenance takes nothing back. 5.1.0 did not note why it retired a fact, so after the upgrade the words behind such a fact are not recalled either, unless the fact had outlived its time; they may be learned again.
- With a question, the prompt keeps all its sections and has "What Was Said" in addition. Facts carry the date on which they were noted, the latest last, and a fact whose words are all in a recalled statement is printed once. A fact is left out of the prompt only if it was formed from turns of this scope, where recall looks for its words, and neither shares a word with the question nor is similar to it. Selected constraints, preferences and identity facts, facts that were taught or come from documents, and invariants are always printed. The prompt says how many facts were left out, `context.recall.leftOutKnowledgeIds` and `debugTrace.excludedKnowledge` (`off_question`) say which, and they stay in the context object. Summaries and quoted open points without a word of the question are left out too. Without a question the prompt is unchanged.
- `tokenBudget` counts the whole prompt: every section with its headings, and the active turns. A long text that is only quoted, such as the objective or the title of a work item, is cut, and work items go last when room is short (`debugTrace.tokenTrimming.droppedWorkItemIds`). `token_budget_trimmed` and `degradedContext` now also report dropped turns, and `tokenEstimate` is the size of all of it. The fact that bears most on the question stays longer than what was said about it (`droppedStatementTurnIds`). If nothing more can be left out and it still does not fit, the warning says so. With a very small budget less fits than before.
- One extracted fact with an unknown `confidence` is left out; before, it made `parseExtractionResponse` refuse the whole answer. The extraction and summary prompts (version v3) ask for whole sentences word for word, with their doubts and denials.
- On SQLite, `getContext` and search no longer read every fact of the scope, so they stay fast as it grows. A file of 5.1.0 is indexed before its first write; see "Facts from before the upgrade" in `docs/DEPLOYMENT.md`.
- On SQLite, a search ranks the texts of a scope by those texts alone. Before, the texts of other tenants moved its ranks, and could be guessed from them. `rank` has other values than in 5.1.0, and close results may change places.
- What one transaction of the store writes is one change of memory. All its events have the same `causation_id` (`after:12`, where 12 was the last event before it), unless the host gave one (of another form: a cause like `after:12` from a host is replaced). A cut inside a change, by event or by time, is taken to the end of it, so a branch never shows a state that nobody could have read; `when` and `bisect` name its first event. When that change said or learned several things, `bisect` also runs its test on parts of it, to tell whose words turned the answer. Such a view has `exact: false`, these runs are not in `probes`, and if the test throws there `cause` is null. `resolveCut` of a storage adapter takes an event as well as a time. A log without these marks is cut where it is asked for.
- The schema number of a SQLite file is 25. 5.1.0 refuses such a file until it is stamped back; see "Going back to 5.1.0" in `docs/DEPLOYMENT.md`.
- A search counts the 256 rarest words of a longer question. The search event tells how many were left out (`wordsLeftOut`).
- `debugTrace.excludedKnowledge` lists the 100 best of the facts that were weighed and not chosen, instead of every fact left out. `listAllExcluded` brings back the full list.
- Teaching, ingesting, importing, promoting, deriving and refreshing all go through the same door as compaction. The same thing from the same speaker is one fact with one origin, and what was taken back stays out. The facts of a document and of a promoted answer are provisional and shown.
- An import happens whole or not at all, and tells everything anew in the words and at the time of the bundle: to import a bundle again changes nothing, and one from before a correction does not undo it. An imported fact is trusted only with `preserveTrust`. `overwrite` replaces the value here, without saying that it was wrong. A conclusion arrives after what it was drawn from and falls with it. One whose premises are not in the bundle or are not accepted stays behind, and `leftOut` of the import names it, unless the importer may read it where it comes from: then it rests on that.
- A stored conclusion of `derive` stands as long as every fact it was drawn from does. One that names more than 1,000 facts is refused with a `ValidationError`; before, the list was cut without a word.
- `refreshDocuments` finds the facts of a document by where they were read, those of a `reIngest` callback included, not by when they were stored. For a document that an older version read, or a host that stores the facts itself, the event log says which facts were stored while it was read; what was taught in the same second is no longer taken for a part of it. It stores the new hash and leaves alone what somebody else also said, and what is disputed.
- A fact that only reports another ("According to ticket 31, the database is MySQL") falls when the claim that it reports is corrected, and comes back with it.
- A correction reaches every text that repeats the claim: conversations, summaries, playbooks, work items, handoffs, associations, snapshots and the frozen prompt of a running session, also where it is said in other words. The words are stored as they were. Reads give `[withdrawn]` in place of what was taken back and keep the rest, or put `[basis corrected]` before it; a playbook that loses a line becomes a draft. An association with a fact that fell is not listed. `restore` brings all of it back. Of a sentence that says two things only the false half goes.
- The prompts of `formatContextForPrompt`, `formatBootstrapForPrompt` and `createMemoryRuntime` stand between two lines, `<memory-layer id=...>` and `</memory-layer id=...>`. A prompt that is logged as a turn, or pasted into one, teaches nothing by that. A host that compares the text of a prompt has to allow for them (18 tokens).
- Where several scopes hold the same fact, a wide context gives it one place and names who else holds it (`context.copies`, "also held by" in the prompt).
- `createPlaybookFromTask` for a session without turns gives a draft that is not in the prompt. `revisePlaybook` with the text that is there already changes nothing and gives `revision: null`.
- `exportAsMarkdown` lists every document, not the first 100, and its changelog has the latest events. A file name keeps letters of every script, stays inside the folder and never takes the place of `index.md`, `changelog.md` or `sources.md`.
- A text made by `exportAsMarkdown` starts with a marker. Ingested again, it is no new word for what it says. Behind each fact stands a comment with its id and a proof: the store signs the line for the tenant, with a secret of its own (`sign`, an optional storage adapter method, experimental). A copy that is read in elsewhere in the tenant, also from a part of the text, rests on the fact that it was exported from, and on the same fact where the reader may see it, and falls when none of them stands. It keeps the dates between which the fact holds. A line that was changed proves nothing: its copy rests only on what the reader may see, and nothing tells what else is held. See "What an export tells" in `docs/SECURITY.md`.
- Maintenance on SQLite asks for what is due instead of reading every fact, writes in sets and lets others in between. It retires and deletes only what is still as it was found. A fact that loses its place to another in a pass is reported as demoted. On a store without the new optional methods it works as before.
- `processTurn` and `processExchange` no longer fail with a conflict when another process compacts some of the same turns at that moment. The turn was stored, so a caller that tried again said it twice. The manager now compacts what is left, if that is still due.
- `getDueReverification` and `runReverification` refuse a `limit` that is not a positive whole number, on every store.
- `discover` follows the paths from a sample of the facts when there are more than 5,000 and says so (`sampledNodes`).
- `UniqueConstraintError` is now a `ConflictError`, so a duplicate association is answered with 409 and no longer with 500. A bundle with malformed facts, playbooks or beliefs is answered with 400.
- Undoing a proposal that was confirmed undoes the correction it became.
- What a person confirms is said by that person: `why` and `blame` of the replacement name who confirmed it. `rulings` in `why` still has the proposal, with who made it and when.
- Maintenance no longer puts a conclusion away for its age, or because there are more than `maxActiveKnowledgeItems` facts, as long as what it was drawn from is trusted, was stored on purpose, or is itself such a conclusion. It goes when that falls. `maxActiveKnowledgeItems` no longer counts such conclusions either, so they take no room from what people said. A conclusion that needs a guess, or that names a fact which is not there or may not be read, still goes after `provisionalRetentionDays`. A memory that concludes a lot therefore grows with its conclusions, as it does with its trusted facts.
- The prompt says "Never mentioned here" only of names that neither a turn nor anything in the context has. "T-4", "T4" and "T4s" are one name there.
- The grade of a decision in `replay` and `smallestChange` is no longer lowered by a fact of which nobody knows what it would say, if the asker could have been shown neither it nor anything that rests on it, no line of a text rests on it, and no correction has to do with it. The report counts such things as before.

## 5.1.0 - 2026-12-23

### Added

- Experience Compiler (experimental): turns a log of decisions and outcomes into at most 2,048 tokens of lessons that another agent can use with no other memory. Each lesson keeps its evidence beside it, and a source can be revoked later. Available as `ai-memory-layer/experience` and `npx memory-layer experience`. It works on plain files and changes nothing in the existing API. What was measured, including what failed, is in [docs/EXPERIENCE_COMPILER.md](docs/EXPERIENCE_COMPILER.md).

### Fixed

- Full-text search on SQLite no longer slows down with the square of a scope's size. Searching a scope of 4,000 turns took about 400 ms and now takes about 3 ms; knowledge and playbook searches had the same fault. Results and their order are unchanged.

## 5.0.0 - 2026-07-15

Architecture consolidation. The public behavior of every existing API is preserved this major — all flat `MemoryManager` methods remain as deprecated delegating shims — but the default MCP surface and two error/status details change (below).

### Breaking

- MCP servers now advertise a curated core set of 24 tools by default (previously 62). Every tool remains callable and the full set is restored with the `--admin-tools` CLI flag or `MEMORY_MCP_ADMIN_TOOLS=1`.
- The redundant `estimateTokensLocal` root export is removed; use `estimateTokens`.
- Provider failures (summarizer/embedding SDK errors, missing keys) now surface as typed `ProviderUnavailableError` (HTTP 503 where previously a bare 500), and unknown tool names in the integration dispatchers raise `ValidationError` (400). Error messages are unchanged.

### Changed

- `MemoryManager` is organized into capability namespaces — `coordination`, `governance`, `temporal`, `playbooks`, `curation`, `graph` — with 15 daily-driver methods at the top level. All 93 flat methods remain as `@deprecated` delegating shims scheduled for removal in 6.0.0.
- HTTP dispatch and MCP tool membership are driven by a single operation registry (87 operations): adding an operation is one registry entry, and registry ⇆ OpenAPI parity is enforced structurally in tests.
- `AsyncStorageAdapter` is now derived from `StorageAdapter` via a mapped type, and the sync-to-async wrapper is a mechanical loop — adding a storage method in one place is a compile error until every adapter implements it (~460 lines of hand-maintained duplication removed).
- Composition wiring (`createMemory`, provider managers, presets) moved to `src/composition/`; core imports contracts only, enforced by a dependency-cruiser boundary check in CI. Root import paths are unchanged.
- The Python client's request methods are generated from the operation registry (sync + async from one template, replacing ~1,400 duplicated lines); CI fails if the checked-in client drifts from the registry. Python client version now tracks the npm package (5.0.0).
- Root exports are organized into documented tiers (see `docs/API_TIERS.md`); `qualityTier` is deprecated in favor of `qualityMode`; new `resolveEffectiveConfig()` reports the merged config with per-field provenance.

## 4.5.0 - 2026-07-15

### Added

- Retrieval quality eval rebuilt as a 102-case categorized dataset (exact-term, paraphrase, distractor-resistance, cross-class, trust-vs-recency) scoring MRR/recall@k against an in-run exact-token baseline the gate must demonstrably beat. Paraphrase performance under the offline tier is reported honestly as known-weak.
- Temporal replay equivalence property test: seeded random operation sequences checkpointed and replayed over SQLite and Postgres event logs, asserting live-vs-replayed state equality.
- Concurrency test tier (Postgres-only, CI): claim races, optimistic-lock races, lazy-expiry double-emission, and parallel compaction now have real multi-connection race tests.
- Postgres adapter behavioral coverage is measured in CI via a dedicated vitest config that runs every pg-gated suite — including the three 4.3.0-era verification suites whose Postgres legs had never executed in CI.
- Benchmark tracking: per-release results under `benchmarks/results/`, with a warn-only CI comparison against the previous release.

### Changed

- Memory-quality evals report raw per-metric actuals with explicit pass/fail and `knownWeak` flags; the former min-capped 0-100 score is replaced by a pass rate explicitly labeled as such. Metrics previously computed from 1-3 examples now use 20+ materially distinct cases.
- Regex-against-schema pseudo-tests for the Postgres adapter removed in favor of the live behavioral suites.

## 4.4.0 - 2026-07-14

Consolidated release covering the security, data-integrity, adapter-parity, and honest-surfaces work landed since 4.1.0.

### Added

- Tenant-bound API keys (`MEMORY_API_KEYS`), secure-by-default CORS (`MEMORY_CORS_ORIGIN`), rate limiting, `MEMORY_ALLOW_UNAUTHENTICATED` opt-out, Docker startup guard, and `docs/SECURITY.md`.
- Atomic mutation+event writes, event-cursor pagination correctness, embedding dimension/model versioning with real HNSW usage, and an `expireStaleHandoffs`/`expireStaleClaims` reaper replacing side-effectful reads.
- Cross-adapter conformance suite pinning search semantics, rank scale (0,1], ordering, filters-before-LIMIT, and visibility across the in-memory, SQLite, and Postgres adapters — running against real Postgres in CI.
- Visibility classes enforced end-to-end on every cross-scope read path (lexical, semantic, event-log, and temporal replay). `learnFact`, MCP `memory_learn_fact`, and `POST /v1/facts` accept an optional visibility class so facts can be shared deliberately (`workspace`, `shared_collaboration`, `tenant`); facts remain private by default.
- The five documented-but-unimplemented HTTP endpoints are now real: `POST /v1/documents`, `GET /v1/documents/{id}`, `GET /v1/export/markdown`, `POST /v1/lint/knowledge`, `POST /v1/promote-response`. Five served-but-undocumented routes added to the OpenAPI spec, with a bidirectional spec-to-route parity test.
- Presets set real default context token budgets (ai_ide 8000, chat_agent 4000, autonomous_agent 6000) with a trim trace; `UNLIMITED_TOKEN_BUDGET` is exported as the explicit unbounded opt-in.
- Optional `created_at` on `NewKnowledgeMemory`, honored by all adapters with integer coercion on Postgres.

### Fixed

- Postgres: concurrent claim race, optimistic locking without a version guard, search returning superseded records by default, scoped `deleteEmbedding` no-op, `insertPlaybook` dropping `visibility_class`, `to_tsquery` crashes on empty or non-Latin queries, and unbounded time ranges binding non-finite values to INTEGER columns.
- SQLite: work items permanently unclaimable after lease expiry, destructive migration ordering, vector search returning retired knowledge, and multi-term search standardized to any-term semantics across all adapters.
- Examples import the correct package name and typecheck in CI; README claims corrected to match the code (contradiction detection scope, offline-tier retrieval, replay limits, multi-tenancy trust model).

## 4.1.0 - 2026-04-08

### Fixed

- Hosted manager caches now normalize equivalent implicit and explicit scopes to the same cache key, so live alias and ontology updates propagate consistently across transports.
- Durable alias and ontology config now validates payload shape before persistence and safely ignores malformed stored config during reloads.

## 4.0.0 - 2026-04-08

### Added

- **Phase 5 features**: temporal event log, session state projections, coordination visibility with work claims and handoffs.
- SQLite migration hardening with forward-only schema versioning (v13-v14).
- Technical debt cleanup for 100/100 codebase score.

### Fixed

- Postgres confidence constraint migration now drops by name instead of pattern-matching the definition, fixing idempotency on repeated schema applies.
- Release workflow made idempotent: npm publish skips if version already exists, PyPI uses `skip-existing`.
- PyPI publishing restricted to canonical repo (GregStarling/memory-layer).

## 3.1.0 - 2026-04-06

### Added

- **Source document ingestion** with content-hash deduplication, token estimation, and per-scope document listing.
- **Knowledge linting** for quality analysis — detects orphan knowledge, trust distribution skew, evidence concentration, contradiction clusters, and stale provisional facts.
- **Markdown export** of the knowledge base, grouped by class, topic, or flat, with optional evidence, trust metadata, and changelog sections.
- **Promote response** — elevate knowledge from assistant turns into the knowledge store.
- **Scope isolation guards** on work items, claims, handoffs, and related mutations so cross-scope writes are rejected at the manager level.
- `deleteExpiredKnowledgeCandidates` maintenance step cleans up unpromoted candidates older than 30 days.
- `getWorkClaimById`, `getHandoffById` adapter methods for direct ID lookups.
- Batch-fetch optimisation in hybrid search to avoid N+1 queries on semantic-only hits.
- `visibility_class` column on associations and `source_document_id` on knowledge evidence (Postgres schema v15).
- New OpenAPI endpoints: `/v1/documents`, `/v1/documents/{id}`, `/v1/export/markdown`, `/v1/lint/knowledge`, `/v1/promote-response`.

### Changed

- `getProfile` MCP response now wraps the profile under a `profile` key for transport consistency.
- Scope validation in HTTP and MCP servers now explicitly validates field types instead of blind casts.
- `factType` enum narrowed to `preference | entity | decision | constraint | reference`.
- OpenAPI work-claim fields normalised from `lease_seconds` to `leaseSeconds`.

## 3.0.0 - 2026-04-05

### Breaking

- **`getProfile` / `memory_get_profile` / `GET /v1/profile` now default to trusted knowledge only.** Callers that relied on provisional-state knowledge appearing by default must now opt in with `includeProvisional: true` or `?includeProvisional=true`.
- **`operator_supervisor` now widens further by default.** When no explicit `crossScopeLevel` is configured, `operator_supervisor` now defaults to tenant-level fetch and can surface `tenant`-visibility knowledge, work items, playbooks, claims, and handoffs.

### Changed

- Hardened snapshot, replay, and historical bootstrap behavior so temporal reads use more consistent historical state.
- Added stronger HTTP and MCP validation, bounded diff/reporting flows, transport parity updates, and batch maintenance lookups.
- Expanded coverage around the in-memory adapter and temporal replay stack so the package clears the release gate with the existing threshold policy.

### Fixed

- Corrected snapshot watermark handling and historical bootstrap leakage in runtime and transport snapshot flows.
- Aligned HTTP and MCP validation behavior for malformed numeric and identifier inputs.
- Cleaned up release metadata so publish-time package normalization no longer rewrites the CLI bin target.

## 2.0.0

- Repositioned `memory-layer` as a standalone memory platform for AI systems, with reusable manager, runtime, HTTP, and MCP surfaces.
- Added multi-scope request routing for HTTP and MCP servers, plus stronger scope-aware retrieval behavior.
- Introduced pluggable token estimation, richer extraction and monitor customization, batch storage operations, and pagination support.
- Improved retrieval quality with hybrid ranking updates, semantic defaults, embedding retry/caching helpers, and a local embedding fallback.
- Added provenance-backed knowledge metadata, confidence scoring, verification state, contradiction auditing, and consolidation during maintenance.
- Hardened runtime behavior with circuit breakers, admin separation, body limits, health endpoints, and event streaming.
- Expanded the evidence layer with evaluation fixes, coverage thresholds, snapshot coverage, and cross-adapter validation.
- Added OpenAPI, Docker, release automation, product docs, and a larger example/integration surface for adoption.
