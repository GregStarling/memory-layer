# What memory-layer promises

<!-- Generated from promises.json by `node scripts/check-promises.mjs --write`. -->

Each entry states a claim that can be tested. A proof applies only under its listed assumptions. A bounded check covers the named examples or generated cases. Measurements name the sample and date. Conjectures need more evidence. Broken claims describe known limits, including limits of earlier builds where a current result is pending. The catalog checks the references to tests. It does not run them.

282 promises: 4 proved, 247 bounded check, 1 measured, 6 conjecture, 24 broken.

## Eight questions

### Can future knowledge leak into historical replay?

Queries by event use the recorded order. A wall clock can move backwards. Check the exactness flag and use the event cursor to distinguish changes in the same second. See PAST-1, PAST-2, PAST-3, PAST-8, PAST-11, PAST-9.

### Can compaction turn uncertainty into certainty?

The tests cover questions, hedges, marked quotations and doubts in the next sentence. They cannot establish that the rules recognize every way of expressing uncertainty. Check the source words. See TRUST-1, TRUST-8, TRUST-32, TRUST-35, CTX-27.

### Can repeated summaries manufacture independent evidence?

The tests count the speaker who supplied a fact. Repeated summaries do not count as new speakers. A host that gives the same person two identities can still overcount the evidence. See FORM-6, TRUST-5, TRUST-3, TRUST-22.

### Can an agent become more confident by remembering itself?

An assistant repeating a claim does not add independent evidence in the tested histories. A person repeating a copy with its origin removed may supply new evidence. See TRUST-4, TRUST-3, TRUST-14, TRUST-15, TRUST-13, TRUST-17.

### Can deleted knowledge return through a derived artifact?

A correction propagates through recorded dependencies under the assumptions of the correction proof. A paraphrase, an untracked copy or an action outside memory can escape it. A stale SQLite dump with a matching active claim now stops at import. See COR-1, COR-4, COR-14, COR-19, COR-16, COR-2, COR-29, DOC-12, COR-30.

### Can concurrent operations produce a state that no sequential history could?

The models cover small histories and specified interleavings of operations. They do not cover every schedule or failure of a host. See CONC-1, CONC-12, CONC-15, CONC-16, PAST-15.

### Can two tenants influence each other?

The tests check scoped reads and writes. Isolation of the results does not guarantee isolation of timing, cache pressure or resource use. See TEN-1, TEN-3, TEN-5, TEN-7, TEN-8, TEN-13, CONC-23.

### Can a memory become trusted without sufficient evidence?

One plain statement by a person can earn trust. Correct speaker identity therefore matters. The tests check several forms of pasted text, doubt and denial. Ambiguous language can still be misread. See TRUST-2, TRUST-3, TRUST-20, TRUST-19, TRUST-18, TRUST-34, TRUST-1, TRUST-9, TRUST-10.

## Broken, or only believed

- **PAST-3** (broken) An answer that was called exact never changes.
  How it breaks: Wall clock timestamps may be reused after rollback. A later write can change which events belong to an earlier second. Event cursors preserve order. Since: 5.1.0 and before.

- **COR-2** (broken) A correction is found everywhere the claim was repeated, also in entirely other words.
  How it breaks: A paraphrase or a dependent clause can escape a correction. The infection checks still find differences from a history in which nobody said the false claim. Independent statements can be corrected separately. Since: belief corrections exist (after 5.1.0). Stated in: CHANGELOG.md.
  - [infection.test.ts](../src/__tests__/infection.test.ts): … (waits for …)

- **COR-23** (broken) Whenever a later statement replaces an earlier one, only the later one is kept.
  How it breaks: About 3 in 8 replacements are missed on purpose, where it is not certain that only one can hold: both facts then stay. Since: later statements replace earlier ones (after 5.1.0).
  - [replacements.test.ts](../src/__tests__/replacements.test.ts): replaces at least three in five of the statements that no longer hold

- **COR-30** (broken) Merging an older dump into a database brings back nothing that was forgotten or corrected there.
  How it breaks: The earlier importer could restore a forgotten fact. A conflicting SQLite merge now aborts before writing. That preserves the target, but merging a conflicting backup successfully while retaining its unrelated rows remains unsupported. Since: corrections exist (after 5.1.0). Stated in: scripts/import-memory.mjs.
  - [promises.test.ts](../src/__tests__/promises.test.ts): COR-30 brings nothing back that was forgotten when an older dump is merged
  - [ops-scripts.test.ts](../src/__tests__/ops-scripts.test.ts): a stale merge cannot resurrect a corrected or forgotten fact

- **TRUST-18** (broken) What a model or a tool teaches is left out of the default context and of search.
  How it breaks: Directly taught provisional facts may be shown as unconfirmed information, including facts from a model or tool. Since: voices exist (after 5.1.0).
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): TRUST-2 what a host keeps on purpose is shown as unconfirmed, and time does not take it away

- **TRUST-33** (broken) A denial in other words marks the older fact as contradicted.
  How it breaks: "Data is stored in plaintext" stands beside "Data must be encrypted at rest" and nothing marks the clash (contradictionResolutionAccuracy 0, run on 25 December 2026). Since: measured on 25 December 2026; earlier builds were not measured this way.

- **TRUST-34** (broken) Two facts that disagree are both kept and flagged as a conflict.
  How it breaks: Where only one value can stand, the later statement replaces the earlier one without a flag; where two facts differ in other words, neither is flagged. Since: later statements replace earlier ones (after 5.1.0).
  - [replacements.test.ts](../src/__tests__/replacements.test.ts): "…" gives way to "…"

- **TRUST-35** (broken) The model is shown nothing that nobody said.
  How it breaks: A summary by a model that contains something nobody said is kept out of the facts but shown as the current objective (falseMemoryRate 1, run on 25 December 2026). Since: measured on 25 December 2026; earlier builds were not measured this way.

- **TRUST-36** (broken) A reflection names only sources that belong to what was asked about.
  How it breaks: Of the sources a reflection names, 9 % belong to the episode asked for (reflectSourceAttribution 0.093, run on 25 December 2026). Since: measured on 25 December 2026; earlier builds were not measured this way.

- **TRUST-38** (broken) Each quality mode sets its own trust threshold and keeps core facts for the time that the README gives.
  How it breaks: The thresholds of 0.55, 0.70 and 0.82 have no effect, because how a fact stands follows from who said it. Trusted facts about identity, preferences and constraints are not retired by age in any mode: the 60, 365 and 730 days only set how often they are looked at again. Since: one rule for who is believed (after 5.1.0); whether 5.1.0 kept these times was not checked.
  - [promises.test.ts](../src/__tests__/promises.test.ts): TRUST-38 retires a trusted constraint after the 60 days of fast adoption

- **TRUST-39** (broken) Every decision about a fact is in its evidence chain and in the knowledge audit log.
  How it breaks: A fact taught with learnFact leaves no evidence and no audit entry, and a correction and a retirement write no audit entry: only the reading of conversations is audited there. The event log records the changes themselves. Since: 5.1.0 and before.
  - [promises.test.ts](../src/__tests__/promises.test.ts): TRUST-39 audits a fact that is taught

- **TRUST-40** (conjecture) A setting that the types mark as having no effect has none.
  Refuted by: a deprecated setting that changes what is stored or shown; this was read in the source, no test tries the settings one by one. Stated in: src/contracts/policy.ts.

- **FORM-16** (conjecture) When a model provider is down, memory carries on and says that it is degraded.
  Refuted by: a provider outage during which a call fails or no degraded_mode event is sent; no test watches for the event. No other document says this.

- **CTX-2** (broken) Every candidate fact is scored for each context.
  How it breaks: On SQLite and Postgres the facts are read best first and reading stops early. What is chosen is the same. Since: bounded selection (after 5.1.0).
  - [property/selection.test.ts](../src/__tests__/property/selection.test.ts): are found with as few reads in a large store as in a small one

- **CTX-4** (broken) A context never exceeds its token budget.
  How it breaks: Critical rules and what else may not be left out are never cut, so a large one makes the context larger than the budget (2,498 tokens for a budget of 200, tried on 25 December 2026). A warning says so. Since: 5.1.0 and before.
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): says so when nothing more may be omitted and it still does not fit

- **CTX-8** (broken) A graph report stays within the token budget it is given.
  How it breaks: Counted with the token estimate the rest of the library uses, a report of 30 facts exceeds 200 tokens (graphReportTokenBudget 0, run on 25 December 2026). Since: measured on 25 December 2026; earlier builds were not measured this way.

- **CTX-27** (broken) Answers from memory are at least as good as plain keyword search over the same text.
  How it breaks: The development results do not establish an advantage over raw keyword search at an equal token budget. An earlier evaluation found a shortfall. There is no final comparison for this build. Since: measured on 25 December 2026; earlier builds did worse.

- **CTX-30** (broken) Memory improves its knowledge by itself, all the time.
  How it breaks: Reflection, linting and derivation run only when they are called; nothing runs them. Since: 5.1.0 and before.

- **CTX-34** (broken) The event stream includes the historical retrieval event name.
  How it breaks: The earlier README listed event kinds that are not emitted. The current README makes no guarantee about those names. Since: 5.1.0 and before.
  - [promises.test.ts](../src/__tests__/promises.test.ts): CTX-34 sends the kinds of events that the README lists

- **CTX-37** (broken) The three stores answer the same history in the same way.
  How it breaks: Differences between them are known and pinned in property/differential.ts, such as the order of the active facts: with room for one fact, a context can hold another one in memory than on SQLite. Since: 5.1.0 and before.
  - [property/differential.test.ts](../src/__tests__/property/differential.test.ts): …: …

- **CONC-23** (broken) No write of one caller keeps a process busy for long.
  How it breaks: Long synchronous SQLite work can occupy the main thread. The separate case of 1,500 spaces inside a sentence now has a time and source-span regression test. Since: belief programs exist (after 5.1.0).

- **TEN-8** (broken) A tenant learns nothing about the others.
  How it breaks: Ids are numbered for all tenants together, so gaps between your ids show that others wrote. The MCP server lets any tool name any tenant, and the single legacy key may act on every tenant. Since: 5.1.0 and before.

- **TEN-24** (broken) Agents in one workspace share what they know.
  How it breaks: Everything is private to its scope unless the host stores it as visible more widely, facts from learnFact included. And getContext shows what another scope shared only when the call or a contract asks for a wider view: crossScopeLevel alone does not. Tried on 25 December 2026, in memory and on SQLite. Since: 5.1.0 and before.
  - [promises.test.ts](../src/__tests__/promises.test.ts): TEN-24 shows a neighbour in the workspace what was taught

- **DOC-14** (broken) Bundles, Markdown export and document refresh work on every store.
  How it breaks: They need a synchronous store. On Postgres the library throws "not implemented" and the server answers 501. Since: 5.1.0 and before.
  - [manager-phase5.test.ts](../src/__tests__/manager-phase5.test.ts): throws NotImplementedError for truly async-only deployments
  - [http-server.test.ts](../src/__tests__/http-server.test.ts): returns 501 not\_implemented for phase-5 HTTP routes on async-only deployments

- **UPG-16** (conjecture) Reading in the facts of an old database takes about a tenth of a second for 1,000 facts and half a minute for 100,000.
  Refuted by: a tenant of that size that takes many times longer; the figures were taken on a busy laptop and carry no date. Stated in: docs/UPGRADING.md.

- **SRV-14** (conjecture) The Python client has a call for the day-to-day HTTP routes, in a synchronous and an asynchronous form.
  Refuted by: a route that the README lists and the client has no call for; the suite that tests the library does not run the client. No other document says this.

- **DBG-2** (conjecture) The computation of what stands always comes to an end.
  Refuted by: a history on which raising and lowering standings goes on for ever; none has been seen. Stated in: docs/proofs/least-fixpoint.md.

- **COST-3** (broken) The cost of a context follows what it returns, not what is stored.
  How it breaks: The in-memory store has no way to rank for itself, so every active fact is read to choose a few. Since: 5.1.0 and before.
  - [property/laws.test.ts](../src/__tests__/property/laws.test.ts): P-L13 is broken: getContext loads every active fact to choose a few, so its cost follows what is stored.

- **COST-9** (broken) The new version is no larger or heavier than 5.1.0.
  How it breaks: The source still exceeds both the 40,894 lines in 5.1.0 and the 36,000 line target. The final disk measurement is pending. Since: measured on 25 December 2026.

- **COST-10** (conjecture) With 100,000 facts and more, this version is no slower than 5.1.0.
  Refuted by: the final measurement: not measured yet. No other document says this.

## Asking about the past

- **PAST-1** (bounded check) An answer about a past time holds nothing that was written later, whatever date the writer gave it.
  Bound: random histories of two tenants compared with live reads; scripted cases. Law: R4 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-4: what is written later is not in the past, whatever date the caller gives it
  - [temporal-past.test.ts](../src/__tests__/temporal-past.test.ts): holds what live reads give, whatever two tenants did (…)
  - [temporal-past.test.ts](../src/__tests__/temporal-past.test.ts): would be noticed if it were one event behind

- **PAST-2** (bounded check) An answer about a past time is called exact only when nothing that is still being written can change it.
  Bound: a model of the log with every order of two calls each (41,542 states), and scripted cases on the three stores. No other document says this.
  - [temporal-past.test.ts](../src/__tests__/temporal-past.test.ts): calls no answer exact while another process may still commit what it wrote in that second
  - [model/stores.test.ts](../src/__tests__/model/stores.test.ts): calls a second exact only when nobody can still commit what was recorded in it
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-13: an answer about a second that is not over is not exact, and becomes so
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): FL-14 a write that commits late is not missing from a past that was called exact

- **PAST-4** (bounded check) Asking about the past writes nothing.
  Bound: every table compared before and after the questions of a random history. Law: R3 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-17: asking about any time writes nothing
  - [temporal-past.test.ts](../src/__tests__/temporal-past.test.ts): is the same, table by table, after every question about the past

- **PAST-5** (bounded check) The same question about the same past time has the same answer a year later.
  Bound: one scripted history. The cases that stop the clock are not run on Postgres, which keeps its own. No other document says this.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-12: the same question about the same time has the same answer a year later

- **PAST-6** (bounded check) A past context obeys the rules of that time, not the ones made or changed since.
  Bound: one scripted history. No other document says this.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-11: a rule that is made, changed or deleted later does not govern the past

- **PAST-7** (bounded check) A retirement that is dated back does not take a fact out of the past.
  Bound: one scripted history. No other document says this.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-5: a retirement that is dated back does not take a fact out of the past, nor what happened to it into it

- **PAST-8** (bounded check) A fact in a past view shows nothing that happened to it afterwards.
  Bound: one scripted history. No other document says this.
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): FL-3: a fact at T shows nothing that happened to it later

- **PAST-9** (bounded check) An answer about a time before the event log began says that it is not exact, and why.
  Bound: one scripted history. No other document says this.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-16: an answer about a time before the log says that it is not exact, and why

- **PAST-10** (bounded check) Facts that are older than the event log are part of a replay.
  Bound: one Postgres case. No other document says this.
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): FL-22 facts older than the event log are part of a replay

- **PAST-11** (bounded check) What one call changes is in a past view as a whole or not at all.
  Bound: every event of every kind of change, on the three stores. Stated in: CHANGELOG.md.
  - [whole-changes.test.ts](../src/__tests__/whole-changes.test.ts): is there as a whole at every event of it, and not at all before

- **PAST-12** (bounded check) Asking what is new reports everything written since, also what carries an older date.
  Bound: one scripted history. No other document says this.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-23: a poll reports what was written since, whatever date it has

- **PAST-13** (bounded check) A clock that steps back hides nothing from the present.
  Bound: one scripted history. The cases that stop the clock are not run on Postgres, which keeps its own. No other document says this.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): Q-C12: a clock that steps back hides nothing from the present, nor from who asks what is new

- **PAST-14** (bounded check) The times in the log of a tenant never go backwards, also when the clock does.
  Bound: three stores; random schedules on SQLite. Stated in: docs/proofs/stream-order.md.
  - [model/stores.test.ts](../src/__tests__/model/stores.test.ts): never lets the time of the log fall, though the clock is set back
  - [sqlite-upgrade.test.ts](../src/__tests__/sqlite-upgrade.test.ts): never runs backwards when the clock does, and each tenant has its own

- **PAST-15** (proved) Whoever follows the events of a tenant by their numbers misses none, also while others write.
  Proof: [proofs/stream-order.md](proofs/stream-order.md) Assumes: The number of an event is taken under the lock of its tenant. On SQLite a write takes its lock before it reads. The database keeps a commit and gives a lock to one at a time. Stated in: docs/proofs/README.md.
  - [model/stores.test.ts](../src/__tests__/model/stores.test.ts): gives who follows the log every event once, in order, …, though 5.1.0 writes too
  - [model/stores.test.ts](../src/__tests__/model/stores.test.ts): end as the model says, wherever one comes in between
  - [model/models.test.ts](../src/__tests__/model/models.test.ts): would lose an event for who … when its id was taken before the lock

- **PAST-16** (bounded check) A frozen snapshot keeps what it held when later writes arrive.
  Bound: one scripted history. No other document says this.
  - [runtime.test.ts](../src/__tests__/runtime.test.ts): captures snapshots against a fixed event watermark even if later same-second writes land mid-capture
  - [runtime.test.ts](../src/__tests__/runtime.test.ts): returns cached snapshot context from beforeModelCall instead of live state

- **PAST-17** (bounded check) Changing an object that memory returned changes neither the memory nor its history.
  Bound: in-memory store, scripted cases. No other document says this.
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): FL-21: editing a state of the past does not rewrite the log
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): FL-21: a context that the caller kept does not change with the store
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): Q-C16: neither a returned object nor the input still leads into the store

- **PAST-18** (bounded check) A list of facts at a past time holds every one of them once, also beyond one page.
  Bound: 300 facts. No other document says this.
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): FL-2: every fact held at T is listed, and only once
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): FL-2: the facts at T stay the same when one of them is retired later

- **PAST-19** (bounded check) Paging through the events gives each once, also when rows carry older dates.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. Law: R17 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [cursor-conformance.test.ts](../src/__tests__/cursor-conformance.test.ts): pages by event\_id with no skips or repeats despite backdated created\_at
  - [cursor-conformance.test.ts](../src/__tests__/cursor-conformance.test.ts): resuming from an arbitrary cursor yields exactly the strictly-greater tail

- **PAST-20** (bounded check) The difference between two past times does not grow when more is written.
  Bound: one scripted history. No other document says this.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-8: the difference between two past times does not grow

- **PAST-21** (bounded check) Deleting a work item takes its claims and handoffs out of the replayed state too.
  Bound: one SQLite case. Stated in: CHANGELOG.md.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): Q-C15 the claims and handoffs of a deleted work item leave the log, too

- **PAST-22** (bounded check) A replayed context ranks by the words only, so its order can differ from a live one.
  Bound: one case with embeddings configured. No other document says this.
  - [manager.test.ts](../src/__tests__/manager.test.ts): does not consult live semantic retrieval when replaying exact historical context

- **PAST-23** (bounded check) An event holds what a change found and what it left, and what it found is what the event before it left.
  Bound: 2,000 random histories in memory, and scripted cases on Postgres. No other document says this.
  - [memory-adapter-events.test.ts](../src/__tests__/memory-adapter-events.test.ts): have the parts of their type, and each `before` is what the last event left
  - [postgres-belief.test.ts](../src/__tests__/postgres-belief.test.ts): are stored without the state before, and read with it

## Correcting, retiring and replacing

- **COR-1** (proved) After a correction every claim stands as it would if the wrong words had never been said.
  Proof: [proofs/corrected-is-never-said.md](proofs/corrected-is-never-said.md) Assumes: Withdrawn words count for nothing. A conclusion names everything it was drawn from, which for what a host stores itself is up to the host. Words are known by where they were said, not by how they are told. Who corrects has no lower voice than who spoke. All of a correction is stored, or none of it. The computation of what stands ends, which is not proved (DBG-2). Stated in: docs/proofs/corrected-is-never-said.md.
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): a correction leaves what there would be without the words, and reading them again brings nothing back
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): a model cannot change the standing of what people support
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): a failure at any request leaves the store as it was
  - [property/belief-engine.test.ts](../src/__tests__/property/belief-engine.test.ts): never believes other words for a withdrawn stretch

- **COR-3** (bounded check) A correction keeps what somebody else said as well, and the true half of a sentence.
  Bound: 200 compound sentences, generated histories on three stores, repeated bundle imports on two stores and a new 100-step simulation in each run. Bundle imports require a synchronous store. The import checks run on SQLite and in memory. PostgreSQL runs the correction and restore properties. Stated in: CHANGELOG.md.
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): in 200 compound sentences the true half stands
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): a correction keeps only the true claim trusted and restore returns the original sentence exactly
  - [divided-facts.test.ts](../src/__tests__/divided-facts.test.ts): R19: an old bundle in a new scope cannot revive a rejected clause after correction by …
  - [infection.test.ts](../src/__tests__/infection.test.ts): holds in a fresh world what it holds in the known one

- **COR-4** (bounded check) What the host retired stays out until a person says it again, whoever else repeats it.
  Bound: each kind of writer once, on the three stores. Law: R6 in [LAWS.md](LAWS.md). Stated in: CHANGELOG.md.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): RES-C1 RES-C2 RES-C22 no writer brings back what its host retired, and a person does
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): RES-C1 RES-C2 what a caller retired stays out while its old words are read again, until its host says it anew
  - [sqlite-beliefs.test.ts](../src/__tests__/sqlite-beliefs.test.ts): RES-C1 by a caller keeps the claim out when what was said before is read again
  - [sqlite-beliefs.test.ts](../src/__tests__/sqlite-beliefs.test.ts): RES-C2 by a caller stands when the assistant repeats the fact

- **COR-5** (bounded check) A fact retired while a slow extractor is running stays out.
  Bound: one scripted history. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): RES-C3 a fact that is retired while the extractor runs stays out

- **COR-6** (bounded check) A retired rule does not come back with a restart and thirty more turns.
  Bound: one scripted history. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): RES-C1 a rule that was retired does not come back with a restart and thirty other turns

- **COR-7** (bounded check) What maintenance puts away is not held against it: saying it again brings it back.
  Bound: SQLite. Stated in: CHANGELOG.md.
  - [sqlite-beliefs.test.ts](../src/__tests__/sqlite-beliefs.test.ts): by maintenance writes no ruling, and the same words bring the fact back

- **COR-8** (bounded check) Making the same correction twice writes nothing more.
  Bound: each kind of correction once. No other document says this.
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): a correction made twice writes nothing more: …

- **COR-9** (bounded check) Restoring a correction gives back exactly the standings from before.
  Bound: scripted case. Stated in: CHANGELOG.md.
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): restore gives back the exact standings, and twice is once

- **COR-10** (bounded check) A dry run of a correction reports what would happen and writes nothing.
  Bound: each kind of correction once. The dry run on a branch is not run in memory, where a fact has no record until somebody asks about it. Stated in: docs/LAWS.md.
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): a dry run reports the same and writes nothing: …
  - [belief-branch-api.test.ts](../src/__tests__/belief-branch-api.test.ts): shows the same after a dry run on a branch as before

- **COR-11** (bounded check) A model cannot correct what people support: it proposes, and a person confirms.
  Bound: library, HTTP and MCP cases. Stated in: CHANGELOG.md.
  - [counterexamples/surfaces.test.ts](../src/__tests__/counterexamples/surfaces.test.ts): TRUST-3 a model principal only proposes, and a person decides
  - [counterexamples/surfaces.test.ts](../src/__tests__/counterexamples/surfaces.test.ts): TRUST-3 memory\_correct from an MCP client of voice model changes nothing
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): holds a model's correction back until a person confirms it
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): a proposal by any voice from anywhere changes nothing

- **COR-12** (bounded check) Nobody corrects beyond what they may see, or reads a ruling about what is hidden from them.
  Bound: scripted cases. Stated in: CHANGELOG.md.
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): nobody rules beyond their ceiling or reads a ruling on what is hidden
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): a report names nothing that its reader may not read
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): gives a neighbour no more than its ceiling

- **COR-13** (bounded check) After a change of value, the old value is still the answer for the time before.
  Bound: one scripted history. No other document says this.
  - [belief-correct.test.ts](../src/__tests__/belief-correct.test.ts): keeps the old value as the answer for the time before a change
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): keeps the earlier value as history

- **COR-14** (bounded check) Summaries, playbooks, recaps and reflections made after a correction do not bring the claim back.
  Bound: one scripted case for each. Stated in: CHANGELOG.md.
  - [counterexamples/carriers.test.ts](../src/__tests__/counterexamples/carriers.test.ts): RES-C23 a playbook and a recap of an old session are not made from what fell
  - [counterexamples/carriers.test.ts](../src/__tests__/counterexamples/carriers.test.ts): RES-C24 a reflection does not propose what was ruled out
  - [counterexamples/carriers.test.ts](../src/__tests__/counterexamples/carriers.test.ts): RES-C26 the objective of a session goes with the summary that said it

- **COR-15** (bounded check) A correction also reaches snapshots already taken and sessions already running.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/carriers.test.ts](../src/__tests__/counterexamples/carriers.test.ts): RES-C20 a snapshot and a running session forget what was corrected

- **COR-16** (bounded check) A bundle written before a correction does not undo it for the claim as it was corrected.
  Bound: each conflict mode; a sentence that says more than that claim is not covered. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Law: R8 in [LAWS.md](LAWS.md). Stated in: CHANGELOG.md, docs/LAWS.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C11 a bundle from before a correction does not bring the claim back
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C12 a value that has been replaced here is not put back by an older bundle

- **COR-17** (bounded check) Reading a document again does not say what was taken back.
  Bound: one scripted history. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Stated in: CHANGELOG.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C15 a document that is read again meets what was taken back
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C16 a document is refreshed once, and says nothing again that was taken back

- **COR-18** (bounded check) Facts that were withdrawn do not use up places in a search: the next best one comes.
  Bound: limit 1 and a vector index of withdrawn neighbours. No other document says this.
  - [counterexamples/adapters.test.ts](../src/__tests__/counterexamples/adapters.test.ts): RES-C18 leave their place in word and vector search to the next best, even with limit 1
  - [counterexamples/adapters.test.ts](../src/__tests__/counterexamples/adapters.test.ts): RES-C18 a vector index full of withdrawn neighbours still leads to the facts that stand

- **COR-19** (bounded check) A stored conclusion falls when a fact it was drawn from falls.
  Bound: one scripted history. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Stated in: CHANGELOG.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C19 a conclusion that is stored falls with the fact that it was drawn from
  - [belief-replay.test.ts](../src/__tests__/belief-replay.test.ts): knows that nothing is drawn when all that it was drawn from is gone

- **COR-20** (bounded check) A second retirement changes nothing, and two facts cannot replace each other in a circle.
  Bound: one scripted history. No other document says this.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): Q-C24 a second retirement changes nothing, and facts cannot supersede each other

- **COR-21** (bounded check) What was replaced does not come back as something related to another fact.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. No other document says this.
  - [replacements.test.ts](../src/__tests__/replacements.test.ts): what was replaced does not come back as related to something else
  - [replacements.test.ts](../src/__tests__/replacements.test.ts): what is said again later stands again

- **COR-22** (bounded check) A retired claim comes back when a person says it again, and not when an agent does.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. Stated in: CHANGELOG.md.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): comes back when a person says it again, and not when an agent does
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): stays out when old turns are read, in the same words or others

- **COR-24** (bounded check) At least three in five statements that no longer hold are replaced.
  Bound: 276 hand-written pairs, in-memory store. No other document says this.
  - [replacements.test.ts](../src/__tests__/replacements.test.ts): replaces at least three in five of the statements that no longer hold

- **COR-25** (bounded check) A later statement does not push out an earlier one that can still hold.
  Bound: Generated pairs of named relatives, friends, colleagues and customers, in both orders. This covers the listed relationships and does not resolve every ambiguous phrase. Stated in: CHANGELOG.md.
  - [promises.test.ts](../src/__tests__/promises.test.ts): COR-25 keeps both sisters

- **COR-26** (bounded check) In the hand-written pairs of statements that can both be true, the earlier one is kept.
  Bound: 431 hand-written pairs in memory, with generated family and group examples covered separately by COR-25. No other document says this.
  - [replacements.test.ts](../src/__tests__/replacements.test.ts): hides none of the statements that still hold

- **COR-27** (bounded check) A later permission lifts a ban, and a later ban a permission.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. No other document says this.
  - [replacements.test.ts](../src/__tests__/replacements.test.ts): a permission lifts a ban, and a ban a permission

- **COR-28** (bounded check) Of two statements made in the same second, the later one holds in whatever order they are read.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. Stated in: docs/LAWS.md.
  - [replacements.test.ts](../src/__tests__/replacements.test.ts): XC3: the later of two statements in one second holds, in whichever order they are read

- **COR-29** (bounded check) What the host retired is in nothing that is made afterwards.
  Bound: A retired claim in an old session when a playbook is drafted. Stated in: docs/LAWS.md.
  - [promises.test.ts](../src/__tests__/promises.test.ts): COR-29 does not give a retired claim to a model that drafts a playbook
  - [counterexamples/correction-boundaries.test.ts](../src/__tests__/counterexamples/correction-boundaries.test.ts): RES-C23 a playbook is not made from a claim that its host retired

## Who is believed

- **TRUST-1** (bounded check) Only a plain statement is trusted: a doubt, a question, a condition or a quotation is not, however often it is said.
  Bound: Scripted questions, guesses and doubt in a following sentence. Other language can escape the rules. Stated in: CHANGELOG.md.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): trusts nothing that was not plainly asserted, however often it is said
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): never drops a condition, a doubt, a question or a source
  - [promises.test.ts](../src/__tests__/promises.test.ts): TRUST-1 hears the doubt in the sentence that follows
  - [counterexamples/correction-boundaries.test.ts](../src/__tests__/counterexamples/correction-boundaries.test.ts): CERT-C2 a claim that is called a guess in the next sentence is not trusted

- **TRUST-2** (bounded check) One plain statement of a person is enough to be trusted.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): TRUST-16 one plain statement of a person is enough, and no other is
  - [knowledge-trust.test.ts](../src/__tests__/knowledge-trust.test.ts): trusts one plain statement of a person

- **TRUST-3** (bounded check) What an assistant says is never trusted on its own, however often it says it.
  Bound: one scripted history. Law: R15 in [LAWS.md](LAWS.md). Stated in: CHANGELOG.md, docs/LAWS.md.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): IND-3 SELF-C2 TRUST-4 TRUST-5 CERT-C7 an assistant alone is never trusted, however often it says it
  - [knowledge-trust.test.ts](../src/__tests__/knowledge-trust.test.ts): does not treat unsupported assistant claims as trusted

- **TRUST-4** (bounded check) An assistant that repeats a person adds nothing to how sure the memory is.
  Bound: one scripted history. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): IND-2 SELF-C1 SELF-C4 RES-C6 an assistant that repeats a person adds nothing, then or later

- **TRUST-5** (bounded check) The same speaker saying a thing again is not a second voice.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. Law: R15 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): counts nobody twice and no agent at all
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): forms one statement from the same sentence said twice

- **TRUST-6** (bounded check) Many copies of a statement do not outweigh one denial of it.
  Bound: several numbers of copies. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): IND-5 IND-5b TRUST-1 TRUST-6 copies of a statement cannot outweigh its denial

- **TRUST-7** (bounded check) A denial is never stored as the claim that it denies.
  Bound: generated sentences. No other document says this.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): never flips polarity
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): keeps a claim and its denial

- **TRUST-8** (bounded check) A doubt stays a doubt when it is repeated, and a summary keeps the denial next to the claim.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): CERT-C12 a doubt repeated is still a doubt
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): CERT-C10 a summary keeps the denial next to the claim

- **TRUST-9** (bounded check) What a speaker takes back in the same conversation does not stand.
  Bound: An explicit retraction by the same speaker in a later turn. No other document says this.
  - [promises.test.ts](../src/__tests__/promises.test.ts): TRUST-9 drops what the speaker calls wrong
  - [promises.test.ts](../src/__tests__/promises.test.ts): a speaker can explicitly retract the previous statement

- **TRUST-10** (bounded check) What is quoted is not believed.
  Bound: Marked quotations and pasted text. This does not cover every way of quoting. Stated in: CHANGELOG.md.
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): CERT-C11 what is quoted is not believed
  - [promises.test.ts](../src/__tests__/promises.test.ts): TRUST-10 does not believe a pasted text

- **TRUST-11** (bounded check) A dispute lasts until somebody speaks, and does not end because time passes.
  Bound: a year of monthly maintenance. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): CERT-C9 RES-C5 SELF-C9 IND-8 TRUST-9 a dispute lasts through a year of maintenance, until somebody speaks

- **TRUST-12** (bounded check) A trusted fact is not demoted because it is old.
  Bound: scripted cases in each quality mode. No other document says this.
  - [reverification.test.ts](../src/__tests__/reverification.test.ts): demotes nothing because time has passed
  - [quality-modes.test.ts](../src/__tests__/quality-modes.test.ts): takes trust from a taught constraint in no mode because time has passed

- **TRUST-13** (bounded check) Looking at a fact again raises nothing.
  Bound: one scripted history. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): IND-6 SELF-C6 Q-C26 looking at a fact again raises nothing

- **TRUST-14** (bounded check) Reading memory changes nothing, so no amount of reading makes a fact more trusted.
  Bound: every table compared, random questions in random order. Law: R3 in [LAWS.md](LAWS.md). Stated in: CHANGELOG.md, docs/LAWS.md.
  - [purity.test.ts](../src/__tests__/purity.test.ts): changes no table, whatever is asked and in whatever order
  - [purity.test.ts](../src/__tests__/purity.test.ts): leaves no method of the manager out

- **TRUST-15** (bounded check) Text that memory itself wrote out, read back in, is no new word for what it says.
  Bound: one scripted history. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Law: R15 in [LAWS.md](LAWS.md). Stated in: CHANGELOG.md, docs/LAWS.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): IND-16 SELF-C19 Q-C9 a memory that reads its own bundle again stays as it is
  - [extractive-summarizer.test.ts](../src/__tests__/extractive-summarizer.test.ts): leaves out what a pasted export says to memory alone

- **TRUST-16** (bounded check) A fact is stored with the words it rests on, and who said them.
  Bound: one scripted history. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): TRUST-7 a fact is stored with the words that it rests on, and blame names them

- **TRUST-17** (bounded check) What a model or a tool teaches is kept as unconfirmed, however often it repeats it.
  Bound: library and HTTP cases. No other document says this.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): TRUST-3 what a model teaches is never trusted, however often it does
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TRUST-3 and TRUST-10 follow from the key: only a voice set to model or tool stays provisional

- **TRUST-19** (bounded check) A request cannot say whose voice it is in: that follows from the key.
  Bound: every operation of the server. Stated in: docs/SECURITY.md.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TRUST-10 is never taken from a request
  - [counterexamples/surfaces.test.ts](../src/__tests__/counterexamples/surfaces.test.ts): TRUST-3 a body cannot claim to be a person

- **TRUST-20** (bounded check) A bundle cannot say how far it is trusted: only an administrator can keep the trust of the sender.
  Bound: HTTP, MCP and library cases. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Law: R10 in [LAWS.md](LAWS.md). Stated in: docs/SECURITY.md, docs/LAWS.md.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TRUST-8 keeps a sender's trust only for the admin, and only from 0 to 1
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): IND-17 TRUST-8 the sender does not say how far it is trusted

- **TRUST-21** (bounded check) A trust score outside 0 to 1 is refused by every store.
  Bound: negative, above one and not a number. No other document says this.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TRUST-8 a store takes no trust outside 0 to 1

- **TRUST-22** (bounded check) What is read in a document is not trusted, however many copies of it are read.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): IND-12 TRUST-2 copies of a document are one voice, which is not trusted

- **TRUST-23** (bounded check) A fact kept from a summary is trusted only if the summary says it.
  Bound: one scripted history. No other document says this.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): TRUST-11 what is kept from a summary is trusted only if the summary says it

- **TRUST-24** (bounded check) A claim that only a summary makes, with no turn behind it, is not promoted to a fact.
  Bound: one scripted history. No other document says this.
  - [orchestrator.test.ts](../src/__tests__/orchestrator.test.ts): does not promote summary-only facts without raw-turn evidence

- **TRUST-25** (bounded check) Every fact in a context comes with its state, its trust and the number of its sources.
  Bound: HTTP and library cases. No other document says this.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TRUST-20 shows state, trust and evidence with every fact of a context

- **TRUST-26** (bounded check) A playbook that no session stands behind is a draft, and stays out of the prompt.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/carriers.test.ts](../src/__tests__/counterexamples/carriers.test.ts): TRUST-13 a playbook that no session stands behind is a draft, and not in the prompt

- **TRUST-27** (bounded check) Facts of a file from version 2 that nobody vouched for are not trusted after the upgrade.
  Bound: one old file. No other document says this.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): TRUST-18 a file of 2.0.0 opens, and none of its facts is trusted because nobody said so

- **TRUST-28** (bounded check) Re-checking a replaced or withdrawn fact does not make it trusted again.
  Bound: one scripted history. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): TRUST-19 a fact that was replaced or taken back is not trusted for being looked at again

- **TRUST-29** (bounded check) What an agent says is recorded as its own, whatever it calls the speakers, and changes nothing.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. Stated in: CHANGELOG.md.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): attributes what an agent says, whatever the speakers are called, and lets it change nothing
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): hears a person, a model or an operator by the role, and never by a name

- **TRUST-30** (bounded check) Nobody changes what another person says about themselves.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. No other document says this.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): lets nobody change what another says of themselves

- **TRUST-31** (bounded check) A new value with a remark tacked on, such as "as far as I know", does not replace a trusted fact.
  Bound: four such remarks, on the three stores. No other document says this.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): is not changed by a remark: …

- **TRUST-32** (bounded check) What a host's own extractor makes of a doubt stays untrusted, however often it is said.
  Bound: scripted paraphrases. No other document says this.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): keeps a host paraphrase, but does not trust it
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): keeps what a host extractor makes of a short answer or a doubt, untrusted however often: …

- **TRUST-37** (bounded check) "Scratch that.", "Sorry, make that Mina." and "I was wrong," followed by the right value take back what the speaker had said.
  Bound: these phrases, scripted; other wordings are missed (TRUST-9). No other document says this.
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): CERT-C5 what a speaker takes back in the same window does not stand
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): takes back what the speaker takes back

- **TRUST-41** (bounded check) Only what a speaker takes back is withdrawn.
  Bound: A reply of no to a separate question from the assistant. No other document says this.
  - [promises.test.ts](../src/__tests__/promises.test.ts): TRUST-41 keeps a fact when the next answer is no to something else

## Turning conversations into facts

- **FORM-1** (bounded check) A summary whose extractor failed is read again later, so nothing it held is lost.
  Bound: one scripted history. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): Q-C1 Q-C6 an extractor that fails once loses no summary, and is asked again

- **FORM-2** (bounded check) A process that is killed while the extractor runs loses no fact.
  Bound: one scripted history. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): Q-C6 a process that is killed while the extractor runs loses no fact
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): Q-C6 a summary that was not read before the file was closed is read after it is opened

- **FORM-3** (bounded check) Turns are compacted once, by whichever process comes first.
  Bound: three at once. Stated in: docs/proofs/README.md.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): CONC-9 turns are compacted once, by whoever comes first
  - [concurrency/parallel-compaction.concurrency.test.ts](../src/__tests__/concurrency/parallel-compaction.concurrency.test.ts): N concurrent compactions leave no lost turns and stay internally consistent

- **FORM-4** (bounded check) A question and its answer are stored together or not at all.
  Bound: one scripted history. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): CONC-13 Q-C13 an exchange is stored whole or not at all, and an answer without text loses nothing

- **FORM-5** (bounded check) A fact that an extractor gives in a wrong shape costs only itself.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): Q-C1 a fact that an extractor gives in a wrong shape does not take the others with it

- **FORM-6** (bounded check) The same facts come out in whatever order sessions are compacted.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. No other document says this.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): stores the same facts in whatever order the sessions are compacted
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): forms nothing new when a compaction is read again

- **FORM-7** (bounded check) The value said last holds, in whatever order the conversations are read.
  Bound: repeated runs. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): RES-C4 the value said last holds, in whatever order the chats are read

- **FORM-8** (bounded check) A document that could not be read is read by the next call.
  Bound: one scripted history. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): Q-C7 a document that could not be read is read by the next call

- **FORM-9** (bounded check) When memory is full, disputed facts go before trusted ones.
  Bound: 3,000 trusted facts. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): RES-C7 at the limit what is disputed goes first, and 3,000 trusted facts stay

- **FORM-10** (bounded check) A guess of an extractor is put away in time, and what a host stored on purpose is not.
  Bound: one scripted history. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): RES-C1 a guess of an extractor is put away in time, and what was kept is not

- **FORM-11** (bounded check) A sentence that cannot be read whole is kept as it is and claims nothing.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. Stated in: CHANGELOG.md.
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): keeps a sentence that it cannot read whole and claims nothing
  - [statement-formation.test.ts](../src/__tests__/statement-formation.test.ts): has not understood what breaks off: …

- **FORM-12** (bounded check) Two turns are never read as one sentence.
  Bound: one scripted history. No other document says this.
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): IND-34 two turns are never read as one sentence

- **FORM-13** (bounded check) A sentence in another script is kept whole.
  Bound: one scripted history. No other document says this.
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): Q-C18 a sentence in another script is kept whole

- **FORM-14** (bounded check) A long upgrade backlog of summaries is read a few at a time, dated when they were written.
  Bound: one scripted history. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): Q-C1 summaries from before the upgrade are read a few at a time, as said when they were written

- **FORM-15** (bounded check) Without a language model, searching episodes and drafting a playbook fail with a clear error instead of guessing.
  Bound: those two calls, once each. No other document says this.
  - [manager.test.ts](../src/__tests__/manager.test.ts): searchEpisodes throws without structuredClient
  - [manager.test.ts](../src/__tests__/manager.test.ts): createPlaybookFromTask throws without structuredClient

## Context and search

- **CTX-1** (proved) The facts chosen for a context without reading them all are the ones that reading all of them would choose.
  Proof: [proofs/selector-bound.md](proofs/selector-bound.md) Assumes: A page of the store holds the facts used last. Of equal scores the one used last wins, then the newest. The store says no less than its best fact has, and leaves no fact out. No fact is linked more than the store says. Hits of the question are read first. No ranking weight is below zero, or everything is read. Stated in: docs/proofs/README.md.
  - [model/selector.test.ts](../src/__tests__/model/selector.test.ts): chooses what it would with every fact read, however long a cell is
  - [property/selection.test.ts](../src/__tests__/property/selection.test.ts): are those that scoring every fact would choose
  - [property/selection.test.ts](../src/__tests__/property/selection.test.ts): notices …

- **CTX-3** (bounded check) A context is trimmed to its token budget, and says what it left out.
  Bound: scripted oversized stores, also one turn of 40,000 characters. Stated in: CHANGELOG.md.
  - [policy.test.ts](../src/__tests__/policy.test.ts): trims an oversized corpus under the default preset budget and records a trace
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): Q-C5 one turn of 40,000 characters fits a budget of 1,000 tokens, asked …

- **CTX-5** (bounded check) When a context cannot be made to fit, the warning says that it is over the budget.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/statements.test.ts](../src/__tests__/counterexamples/statements.test.ts): says so when nothing more may be omitted and it still does not fit

- **CTX-6** (bounded check) Critical rules are the last to be left out for room.
  Bound: one scripted history. No other document says this.
  - [context.test.ts](../src/__tests__/context.test.ts): drops lower-priority invariants before critical ones when over token budget

- **CTX-7** (bounded check) Every preset has a finite default budget, and an unlimited one has to be asked for.
  Bound: each preset. No other document says this.
  - [policy.test.ts](../src/__tests__/policy.test.ts): gives every workload preset a real finite default token budget
  - [policy.test.ts](../src/__tests__/policy.test.ts): returns the full corpus when the caller explicitly opts into an unlimited budget

- **CTX-9** (bounded check) The core memory bundle holds only trusted knowledge and keeps to its budget, identity and constraints first.
  Bound: scripted cases. No other document says this.
  - [core-memory.test.ts](../src/__tests__/core-memory.test.ts): excludes non-trusted knowledge (provisional, disputed, retired)
  - [core-memory.test.ts](../src/__tests__/core-memory.test.ts): trims by class priority when over token budget, preserving identity and constraints

- **CTX-10** (bounded check) Search leaves out guesses and disputed facts unless it is asked for them.
  Bound: one scripted history. No other document says this.
  - [trust-aware-retrieval.test.ts](../src/__tests__/trust-aware-retrieval.test.ts): search filters provisional and disputed facts by default

- **CTX-11** (bounded check) A recalled statement stays on one line, so a turn cannot pose as another line of the prompt.
  Bound: one scripted history. No other document says this.
  - [recall.test.ts](../src/__tests__/recall.test.ts): keeps a statement on one line, so that it cannot forge another
  - [recall.test.ts](../src/__tests__/recall.test.ts): keeps every section that has something new to say, on lines that forge nothing

- **CTX-12** (bounded check) When nothing that was said bears on a question, the prompt says so.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [recall.test.ts](../src/__tests__/recall.test.ts): says so when nothing bears on the question, and names what was never mentioned

- **CTX-13** (bounded check) One typing slip in a word of a question is forgiven, but never in a name.
  Bound: scripted questions. Stated in: CHANGELOG.md.
  - [recall.test.ts](../src/__tests__/recall.test.ts): forgives one slip in a word, and says how it was read
  - [recall.test.ts](../src/__tests__/recall.test.ts): forgives no slip in a name, for that is somebody else

- **CTX-14** (bounded check) A question that names a person is answered about that person and nobody else.
  Bound: one scripted history. No other document says this.
  - [recall.test.ts](../src/__tests__/recall.test.ts): answers about the person that the question names, and about nobody else

- **CTX-15** (bounded check) A question is not recalled as its own answer, and an agent is quoted only where it says more than any person.
  Bound: one scripted history. No other document says this.
  - [recall.test.ts](../src/__tests__/recall.test.ts): does not recall the question itself
  - [recall.test.ts](../src/__tests__/recall.test.ts): hears an agent only where it says more on the question than any person

- **CTX-16** (bounded check) Recall for a past time quotes nothing said after it.
  Bound: one scripted history. No other document says this.
  - [recall.test.ts](../src/__tests__/recall.test.ts): anything that was said after the time asked about

- **CTX-17** (bounded check) A question of 100,000 words is answered by its rarest words, and the answer says how many were left out.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/reads.test.ts](../src/__tests__/counterexamples/reads.test.ts): Q-C30 a question of 100,000 words is answered at once, by its rarest words, and it says so

- **CTX-18** (bounded check) A fact in Russian, Greek, Arabic, Hebrew, Hindi, Thai, Chinese, Japanese or Korean is found by one of its words.
  Bound: one fact each, in-memory store. No other document says this.
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): Q-C4: a fact in … is found by one of its words

- **CTX-19** (bounded check) A word is found with or without its accents, and never as a part of another word.
  Bound: store search, scripted words. No other document says this.
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): Q-C4: a word is found with and without its accents, and never as a part of another

- **CTX-20** (bounded check) Quotes and operators in a question are read as words, not as query syntax.
  Bound: scripted cases on the in-memory and SQLite stores, and on Postgres in a second run. No other document says this.
  - [adapter-conformance.test.ts](../src/__tests__/adapter-conformance.test.ts): findTurnsByWords takes words as words, not as query syntax
  - [sqlite-phase3.test.ts](../src/__tests__/sqlite-phase3.test.ts): a query with a stray FTS5 operator char returns results and does not throw

- **CTX-21** (bounded check) A limit that is not a positive whole number is refused with a typed error.
  Bound: every list and search. Stated in: docs/LAWS.md.
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): Q-C27: a limit that is not a positive whole number is a ValidationError
  - [sqlite-input.test.ts](../src/__tests__/sqlite-input.test.ts): a limit of …, on every list and search

- **CTX-22** (bounded check) Text that a store could not keep unchanged is refused, not silently altered.
  Bound: in-memory store. Law: R9 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): Q-C28: text that another backend could not keep is refused, wherever it is

- **CTX-23** (bounded check) When the library shortens a text, it never cuts a character in half.
  Bound: every length around an emoji. No other document says this.
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): Q-C28: the package never cuts a character in half, wherever an emoji is
  - [counterexamples/temporal-and-memory.test.ts](../src/__tests__/counterexamples/temporal-and-memory.test.ts): Q-C28: a cut leaves out the half that would remain, at either end

- **CTX-24** (bounded check) A search for one word, with or without trust, class and tag filters, returns the same facts on the three stores.
  Bound: one small corpus; the order may differ. Law: R7 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [adapter-conformance.test.ts](../src/__tests__/adapter-conformance.test.ts): single-token exact-match query returns the same result SET
  - [adapter-conformance.test.ts](../src/__tests__/adapter-conformance.test.ts): trust/class/tag filters return identical SETs across adapters

- **CTX-25** (bounded check) Facts that rank equal come in the same order on every run.
  Bound: Postgres and SQLite cases. Stated in: CHANGELOG.md.
  - [postgres-indexes.test.ts](../src/__tests__/postgres-indexes.test.ts): gives facts that were used in the same second in one order, whatever row was written last

- **CTX-26** (bounded check) A fact appears once in the prompt, unless it holds at another time.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [formatter-trust-layout.test.ts](../src/__tests__/formatter-trust-layout.test.ts): shows a fact once, and again if it holds at another time

- **CTX-28** (bounded check) The quick start shows what the example returns.
  Bound: All JavaScript blocks in the two guides run in order in temporary directories. No other document says this.
  - [docs.test.ts](../src/__tests__/docs.test.ts): prints what it says it prints

- **CTX-29** (bounded check) The README names the version that it describes.
  Bound: The quick start names the package version, links to its matching archive and distinguishes it from 5.1.0. Stated in: README.md.
  - [promises.test.ts](../src/__tests__/promises.test.ts): CTX-29 the quick start names the release and its installable package

- **CTX-31** (bounded check) Contracts, invariants and the escalation policy that a host set on SQLite are there after a restart, and what it deleted stays deleted.
  Bound: scripted cases on SQLite. No other document says this.
  - [governance-persistence.test.ts](../src/__tests__/governance-persistence.test.ts): persists governance state across close/reopen
  - [governance-persistence.test.ts](../src/__tests__/governance-persistence.test.ts): persists delete operations across close/reopen

- **CTX-32** (bounded check) A request for a wider context is answered by the escalation policy: granted, denied or left for a person.
  Bound: scripted cases in the library and over HTTP. No other document says this.
  - [manager.test.ts](../src/__tests__/manager.test.ts): returns a first-class context expansion request resolution for blocked agents
  - [manager.test.ts](../src/__tests__/manager.test.ts): manages governance state and enforces escalation policy decisions
  - [http-server.test.ts](../src/__tests__/http-server.test.ts): denies expansion when maxView ceiling is exceeded

- **CTX-33** (bounded check) A context contract keeps out the classes of facts that it does not ask for, and invariants come along apart from the ranked facts.
  Bound: one scripted case. No other document says this.
  - [manager.test.ts](../src/__tests__/manager.test.ts): resolves named context contracts through the manager API

- **CTX-35** (bounded check) The wrappers for the runtime, the Claude Agent SDK, the Vercel AI SDK, LangChain and plain message lists put memory before the call and store what was said.
  Bound: one scripted case each, with a stand-in for the model. No other document says this.
  - [runtime.test.ts](../src/__tests__/runtime.test.ts): prepares prompt-ready memory for a model call
  - [runtime.test.ts](../src/__tests__/runtime.test.ts): records exchanges and inferred work items after a model call
  - [integrations.test.ts](../src/__tests__/integrations.test.ts): wraps Claude-style model calls with prompt preparation and persistence
  - [integrations.test.ts](../src/__tests__/integrations.test.ts): wraps vercel-ai style model calls with memory persistence
  - [integrations.test.ts](../src/__tests__/integrations.test.ts): bridges to langchain-style memory methods
  - [middleware.test.ts](../src/__tests__/middleware.test.ts): records both user and assistant turns and injects context

- **CTX-36** (bounded check) Token counts are estimates from the number of characters unless the host passes an exact counter.
  Bound: the ratios and the case without tiktoken. No other document says this.
  - [tokens.test.ts](../src/__tests__/tokens.test.ts): uses model-specific ratios
  - [tokens.test.ts](../src/__tests__/tokens.test.ts): falls back gracefully when tiktoken is unavailable

- **CTX-38** (bounded check) With no API key set the library works: turns are stored and facts are found.
  Bound: the quick start, two cases. No other document says this.
  - [quick.test.ts](../src/__tests__/quick.test.ts): works with zero config
  - [quick.test.ts](../src/__tests__/quick.test.ts): uses the local semantic tier by default for manual facts on sqlite

## Writing at once, stopping halfway

- **CONC-1** (bounded check) Of several agents that claim the same job at once, exactly one gets it.
  Bound: a model with 3 agents and up to 4 calls each (508,185 states); 759 pairs of calls on the three stores. Law: R1 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [model/models.test.ts](../src/__tests__/model/models.test.ts): have one owner and one end each when it is …
  - [model/stores.test.ts](../src/__tests__/model/stores.test.ts): ends two calls about a job as the model says
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): CONC-1 one job offered to two agents is accepted by one of them
  - [concurrency/claim-race.concurrency.test.ts](../src/__tests__/concurrency/claim-race.concurrency.test.ts): exactly one of N concurrent claims wins; the rest get ConflictError

- **CONC-2** (bounded check) A release or renewal that comes late leaves the claim of the next agent alone.
  Bound: one Postgres case and the model. No other document says this.
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): CONC-2 a late release or renewal leaves the claim of the next agent alone

- **CONC-3** (bounded check) A handoff ends in one way only.
  Bound: one Postgres case and the model. Stated in: docs/proofs/README.md.
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): CONC-3 a handoff ends in one way only

- **CONC-4** (bounded check) Edits of different fields of a work item made at once both survive.
  Bound: one Postgres case. No other document says this.
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): CONC-4 edits to different fields of a work item both survive

- **CONC-5** (bounded check) An update that was made against an old version is refused.
  Bound: several writers at once. Law: R1 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [concurrency/optimistic-lock.concurrency.test.ts](../src/__tests__/concurrency/optimistic-lock.concurrency.test.ts): exactly one of N concurrent version-guarded updates wins; version = start+1
  - [work-claims-sqlite.test.ts](../src/__tests__/work-claims-sqlite.test.ts): rejects an update whose expectedVersion is stale (interleaved writer wins once)

- **CONC-6** (bounded check) A call that loses to another writer fails with a typed error, or not at all.
  Bound: Postgres schedules. No other document says this.
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): CONC-25 a call that loses to another writer fails with a typed error or not at all

- **CONC-7** (bounded check) A lapsed claim is expired once, however many processes look, and looking writes nothing.
  Bound: several readers at once. Stated in: docs/LAWS.md.
  - [concurrency/lazy-expiry.concurrency.test.ts](../src/__tests__/concurrency/lazy-expiry.concurrency.test.ts): N concurrent reapers expire a stale claim exactly once
  - [work-claims-sqlite.test.ts](../src/__tests__/work-claims-sqlite.test.ts): two concurrent list/get reads of a lapsed claim emit zero expiry events and write nothing

- **CONC-8** (bounded check) Two revisions of a playbook made at once are both in its history.
  Bound: one Postgres case. No other document says this.
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): CONC-11 two revisions of a playbook at once both stay in its history

- **CONC-9** (bounded check) A document that is sent twice at once is read once.
  Bound: repeated rounds. No other document says this.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): CONC-12 a document that is sent twice at once is read once

- **CONC-10** (bounded check) Conversations read at the same time leave one row for a claim and one value for it.
  Bound: repeated rounds. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): CONC-7 CONC-8 chats that are read at the same time leave one row for a claim and one value for a slot

- **CONC-11** (bounded check) A denial and a second look at the same moment leave the fact disputed.
  Bound: one scripted history. No other document says this.
  - [counterexamples/admission.test.ts](../src/__tests__/counterexamples/admission.test.ts): CONC-10 a denial and a second look at the same time leave the dispute

- **CONC-12** (bounded check) Two memory calls made at once end as if one had come after the other.
  Bound: 32 pairs of manager calls; up to 2 forced switches in memory and on SQLite, 1 on Postgres. Stated in: docs/proofs/README.md.
  - [model/manager.test.ts](../src/__tests__/model/manager.test.ts): end as one after the other: …
  - [model/manager.test.ts](../src/__tests__/model/manager.test.ts): end as one after the other, at every statement: …

- **CONC-13** (bounded check) Work that one process began and stopped in is finished by another.
  Bound: the same 32 pairs. No other document says this.
  - [model/manager.test.ts](../src/__tests__/model/manager.test.ts): finishes what another began and stopped in: …

- **CONC-14** (bounded check) A turn said while another process compacts is stored once, and the call succeeds.
  Bound: one scheduled interleaving. Stated in: CHANGELOG.md.
  - [model/manager.test.ts](../src/__tests__/model/manager.test.ts): is stored once, and its call compacts what the other has left

- **CONC-15** (bounded check) A question about any moment within a correction sees the claim as it was before or as it is after, never both and never neither.
  Bound: every event of one correction, in memory. No other document says this.
  - [model/manager.test.ts](../src/__tests__/model/manager.test.ts): knows the claim before it or after it, and never both or none

- **CONC-16** (bounded check) A write that fails part way leaves neither a row nor an event behind.
  Bound: injected failures on SQLite and in memory. Law: R2 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [sqlite-event-integrity.test.ts](../src/__tests__/sqlite-event-integrity.test.ts): rolls back insertTurn when the event insert throws
  - [sqlite-event-integrity.test.ts](../src/__tests__/sqlite-event-integrity.test.ts): rolls back updateKnowledgeMemory when the event insert throws
  - [memory-phase2-foundations.test.ts](../src/__tests__/memory-phase2-foundations.test.ts): insertTurns mid-batch throw persists ZERO rows/events
  - [memory-phase2-foundations.test.ts](../src/__tests__/memory-phase2-foundations.test.ts): insertKnowledgeMemories mid-batch throw persists ZERO rows/events

- **CONC-17** (bounded check) A question succeeds although another process writes between its read and its write.
  Bound: one SQLite case. No other document says this.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): CONC-15 a question survives a write of another process between its read and its write

- **CONC-18** (bounded check) A new database file opens while another process is still creating it.
  Bound: one SQLite case. No other document says this.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): CONC-16 a new file opens while another process is still creating it

- **CONC-19** (bounded check) An event and the end of the log are written together or not at all.
  Bound: one SQLite case. Law: R2 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): CONC-19 an event and the end of the log are written together or not at all

- **CONC-20** (bounded check) The state of a session follows from its turns, whoever wrote last.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [counterexamples/receipts.test.ts](../src/__tests__/counterexamples/receipts.test.ts): CONC-26 the state of a session is that of its turns, whoever wrote last

- **CONC-21** (bounded check) A transaction body that returns a promise is refused on a synchronous store, and what it wrote is taken back.
  Bound: in-memory store. Stated in: src/contracts/errors.ts.
  - [memory-adapter-wrapped.test.ts](../src/__tests__/memory-adapter-wrapped.test.ts): refuses a body that returns a promise, and takes back what it wrote before returning

- **CONC-22** (bounded check) Every text is in the search index as it is, or waits to be, also while version 5.1.0 writes.
  Bound: a model with 3 writers and up to 4 calls each; 328 schedules on Postgres. Stated in: docs/proofs/README.md.
  - [model/models.test.ts](../src/__tests__/model/models.test.ts): are in the index or wait, with …
  - [model/stores.test.ts](../src/__tests__/model/stores.test.ts): has every text as it is, once nothing waits: …

- **CONC-24** (bounded check) A SQLite file that is closed and opened again goes on where it was: what was not yet read is read, and what was retired stays out.
  Bound: scripted cases on SQLite. No other document says this.
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): Q-C6 a summary that was not read before the file was closed is read after it is opened
  - [counterexamples/formation.test.ts](../src/__tests__/counterexamples/formation.test.ts): RES-C1 a rule that was retired does not come back with a restart and thirty other turns

## Tenants and visibility

- **TEN-1** (bounded check) A private fact is never shown outside its own scope, at any widening level.
  Bound: the three stores, every level. Law: R5 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [adapter-conformance.test.ts](../src/__tests__/adapter-conformance.test.ts): a private fact never surfaces to another scope at any widening level
  - [adapter-conformance.test.ts](../src/__tests__/adapter-conformance.test.ts): a private fact is invisible across tenants at every level
  - [core-cross-scope-leaks.test.ts](../src/__tests__/core-cross-scope-leaks.test.ts): excludes a private fact from a different scope on every cross-scope read path

- **TEN-2** (bounded check) Neither vector search nor the event stream of another scope shows a private fact.
  Bound: the three stores. Law: R5 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [adapter-conformance.test.ts](../src/__tests__/adapter-conformance.test.ts): a private fact with an embedding is invisible to a semantic search from another scope
  - [adapter-conformance.test.ts](../src/__tests__/adapter-conformance.test.ts): a private fact's knowledge.created event is not returned cross-scope

- **TEN-3** (bounded check) What another tenant stores does not change the order of your search results, so it cannot be guessed from them.
  Bound: one corpus on SQLite and Postgres. Stated in: CHANGELOG.md.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): TENANT-T1 neither reorders nor replaces what a search finds
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): TENANT-T2 does not show in the ranks of turns, so that nobody can ask for its words
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): TENANT-T1 neither reorders nor replaces what a search finds
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): TENANT-T2 does not show in the ranks of turns, so that nobody can ask for its words

- **TEN-4** (bounded check) A live event stream delivers nothing that its listener may not read.
  Bound: HTTP cases. No other document says this.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T3 delivers no private fact or query to …
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T3 and TENANT-T5 deliver nothing from beyond the level of the stream

- **TEN-5** (bounded check) A key bound to one tenant is refused for every other, on every route.
  Bound: every route by header; one route each by body and by query. Law: R5 in [LAWS.md](LAWS.md). Stated in: docs/SECURITY.md, docs/LAWS.md.
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): a tenant-A key gets 403 on every route when naming tenant B (headers)
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): a tenant-A key gets 403 when naming tenant B via body.scope
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): a tenant-A key gets 403 when naming tenant B via query params

- **TEN-6** (bounded check) A key cannot read wider than its ceiling, also when the server reads tenant-wide by default.
  Bound: every operation. Law: R10 in [LAWS.md](LAWS.md). Stated in: docs/SECURITY.md, docs/LAWS.md.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T5 holds on every operation when the server reads tenant-wide by default
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T5 refuses … that is wider

- **TEN-7** (bounded check) An id of another tenant gets the same answer as an id that nobody has.
  Bound: every operation that takes an id, HTTP and MCP. Stated in: docs/SECURITY.md.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T12 get the same answer as ids nobody has
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T12 the same over MCP

- **TEN-9** (bounded check) Reading a shared fact changes nothing of the scope that owns it.
  Bound: one scripted history. Law: R3 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [counterexamples/receipts.test.ts](../src/__tests__/counterexamples/receipts.test.ts): TENANT-T11 reading a shared fact changes nothing of its owner

- **TEN-10** (bounded check) The health check counts only the scopes its caller may act on.
  Bound: one scripted history. No other document says this.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T15 counts on the health probe only the scopes the caller may act on

- **TEN-11** (bounded check) The debug trace of a context names no private fact of a neighbour.
  Bound: one scripted history. No other document says this.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T15 names no private neighbour of a shared fact in the debug trace

- **TEN-12** (bounded check) Two scope names that look alike because of odd spaces do not quietly become one tenant.
  Bound: HTTP cases. Stated in: docs/SECURITY.md.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T16 and Q-C25 refuse odd outer whitespace, except where data is held already
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T16 refuses the odd name of a new tenant beside one that holds data

- **TEN-13** (bounded check) Tenants with different names never share anything.
  Bound: All three adapters reject unpaired surrogates in scope names before reading or writing. Names that differ only by outer whitespace still identify the same tenant. Existing rows previously merged by an encoder cannot be separated automatically. No other document says this.
  - [property/laws.test.ts](../src/__tests__/property/laws.test.ts): E-L1 C-L5 R5 P-L7 XC13: malformed scope names are rejected before encoding

- **TEN-14** (bounded check) One tenant cannot push another tenant's snapshot or curation summary out of a server.
  Bound: a server with 1,100 tenants. No other document says this.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T10 keeps a snapshot and a curation summary whatever another tenant does
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T10 bounds the managers and snapshots of a server that names many tenants

- **TEN-15** (bounded check) The rate limit of reflection is counted per scope, not shared between tenants.
  Bound: one scripted history. No other document says this.
  - [counterexamples/server.test.ts](../src/__tests__/counterexamples/server.test.ts): TENANT-T9 counts a reflection key within the scope

- **TEN-16** (bounded check) A stored conclusion never rests on a fact that its scope may not read, also after an import.
  Bound: scripted cases. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). No other document says this.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C19 TENANT a conclusion does not rest on a fact that its scope may not read
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): Q-C11 TENANT a conclusion without its premise rests on the sender, if the reader may see it there

- **TEN-17** (bounded check) A host's own belief computation can neither read nor change a fact of another tenant.
  Bound: SQLite. Stated in: src/contracts/belief.ts.
  - [sqlite-beliefs.test.ts](../src/__tests__/sqlite-beliefs.test.ts): a program can neither read nor change a fact of another tenant

- **TEN-18** (bounded check) A transaction that one tenant holds open does not make another tenant wait.
  Bound: Postgres, a transaction of 2 seconds. No other document says this.
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): TENANT-T7 a transaction of one tenant holds up no other tenant
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): TENANT-T7 a write takes less than 100 ms while another tenant holds a transaction open for 2 s

- **TEN-19** (bounded check) Maintenance of one tenant lets others have their turn while it works.
  Bound: 1,500 retirements. Stated in: CHANGELOG.md.
  - [upkeep-cost.test.ts](../src/__tests__/upkeep-cost.test.ts): TENANT-T8 lets another tenant have its turn while it works

- **TEN-20** (bounded check) What another tenant writes, at any date, does not change your snapshot.
  Bound: one scripted history. Law: R5 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [counterexamples/past.test.ts](../src/__tests__/counterexamples/past.test.ts): FL-9 TENANT-T4: what another tenant writes, at any date, does not change a snapshot

- **TEN-21** (bounded check) A fact, work item or playbook that is shared with a collaboration is seen only inside it.
  Bound: scripted cases of search, context and the cross-scope reads on the three stores. Stated in: docs/SCOPE_MODEL.md.
  - [memory-phase3-kernel.test.ts](../src/__tests__/memory-phase3-kernel.test.ts): shared\_collaboration is gated by collaboration\_id
  - [sqlite-phase3.test.ts](../src/__tests__/sqlite-phase3.test.ts): a shared\_collaboration fact surfaces only inside its collaboration\_id
  - [postgres-phase3-parity.test.ts](../src/__tests__/postgres-phase3-parity.test.ts): P6: shared\_collaboration surfaces to a same-workspace reader in the same collaboration
  - [postgres-phase3-parity.test.ts](../src/__tests__/postgres-phase3-parity.test.ts): P6: work items and playbooks respect cross-scope visibility
  - [cross-scope.test.ts](../src/__tests__/cross-scope.test.ts): shares workspace memory across agent identities when collaboration matches

- **TEN-22** (bounded check) What is visible to a workspace is seen within that workspace, what is visible to a tenant anywhere in it, and nothing outside its tenant.
  Bound: the four classes across the four views, and scripted cases on the in-memory store and Postgres. Stated in: docs/SCOPE_MODEL.md.
  - [memory-phase3-kernel.test.ts](../src/__tests__/memory-phase3-kernel.test.ts): workspace and tenant classes widen as declared; private never leaks
  - [memory-phase3-kernel.test.ts](../src/__tests__/memory-phase3-kernel.test.ts): isBaseVisible denies across tenants unconditionally
  - [scope-semantics.test.ts](../src/__tests__/scope-semantics.test.ts): applies the full visibility matrix across context views
  - [postgres-phase3-parity.test.ts](../src/__tests__/postgres-phase3-parity.test.ts): P6: a tenant-visible fact surfaces cross-scope; workspace/shared do not leak

- **TEN-23** (bounded check) The four widening levels compare the names that the scope model lists; none of them compares the collaboration, and systems that name no workspace share one.
  Bound: one case for each level and one for another tenant. Stated in: docs/SCOPE_MODEL.md.
  - [scope-semantics.test.ts](../src/__tests__/scope-semantics.test.ts): scope requires an exact scope match
  - [scope-semantics.test.ts](../src/__tests__/scope-semantics.test.ts): workspace spans systems and collaborations inside one workspace
  - [scope-semantics.test.ts](../src/__tests__/scope-semantics.test.ts): system spans workspaces inside one system
  - [scope-semantics.test.ts](../src/__tests__/scope-semantics.test.ts): tenant spans the whole tenant boundary
  - [scope-semantics.test.ts](../src/__tests__/scope-semantics.test.ts): tenant rejects records from another tenant

- **TEN-25** (bounded check) The single MEMORY_API_KEY acts on every tenant, and the server says so when it starts.
  Bound: HTTP cases. No other document says this.
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): legacy apiKey still authenticates and acts on any tenant
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): logs a one-time startup warning recommending MEMORY\_API\_KEYS

- **TEN-26** (bounded check) What the host's redaction function removes is not stored.
  Bound: New work text written through the manager, including playbooks, revisions, generated drafts, edits, handoff summaries and event records. The work_item policy applies. Raw storage calls, identifiers, previous records and backup imports are outside this check. No other document says this.
  - [promises.test.ts](../src/__tests__/promises.test.ts): TEN-26 redacts a playbook before it is stored

## Documents, exports and bundles

- **DOC-1** (bounded check) An import happens whole or not at all.
  Bound: failures at the last part of a bundle. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Law: R8 in [LAWS.md](LAWS.md). Stated in: CHANGELOG.md, docs/LAWS.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): Q-C14 an import that fails at its last part leaves nothing
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): Q-C14 a bundle whose beliefs are no beliefs is refused, and a clock that is ahead is not

- **DOC-2** (bounded check) Importing the same bundle again changes nothing.
  Bound: one scripted history. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Stated in: CHANGELOG.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): IND-16 SELF-C19 Q-C9 a memory that reads its own bundle again stays as it is

- **DOC-3** (bounded check) A bundle carries every field of a fact, and names what it leaves behind.
  Bound: one bundle with every field. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Law: R8 in [LAWS.md](LAWS.md). Stated in: CHANGELOG.md, docs/LAWS.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): Q-C11 a bundle that is believed carries every field, and names what it leaves behind

- **DOC-4** (bounded check) A dispute arrives as a dispute, with its reason.
  Bound: one scripted history. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). No other document says this.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C13 a dispute arrives as a dispute, with its reason
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C13 a conclusion that the host disputes arrives disputed

- **DOC-5** (bounded check) A correction travels in a bundle to where the claim is still held.
  Bound: one scripted history. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). No other document says this.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C12 a correction goes along to where the claim is still held

- **DOC-6** (bounded check) A conclusion in a bundle still rests on its premises, and stays behind without them.
  Bound: scripted bundles. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Stated in: CHANGELOG.md.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): Q-C11 a conclusion still rests on its premise where it arrives
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): Q-C11 a conclusion does not arrive without all of its premises, and is named

- **DOC-7** (bounded check) Facts that share a subject all arrive, in every conflict mode.
  Bound: each mode. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). No other document says this.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): Q-C10 facts that share a slot all arrive, in every mode

- **DOC-8** (bounded check) A playbook that was put away stays away, and two of the same title both arrive.
  Bound: one scripted history. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). No other document says this.
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C14 a playbook that was put away stays away, and two of one title both arrive

- **DOC-9** (bounded check) A Markdown export names no file outside its folder, and lists every document.
  Bound: odd subjects and 101 documents. Stated in: CHANGELOG.md.
  - [counterexamples/carriers.test.ts](../src/__tests__/counterexamples/carriers.test.ts): Q-C19 keeps its own index and changelog, and names no file outside of its folder
  - [counterexamples/carriers.test.ts](../src/__tests__/counterexamples/carriers.test.ts): Q-C19 has every document, and the last changes

- **DOC-10** (bounded check) Links of source documents in an export are cleaned before they are written.
  Bound: one scripted history. No other document says this.
  - [markdown-export-validity.test.ts](../src/__tests__/markdown-export-validity.test.ts): sanitizes source document URLs before rendering markdown links

- **DOC-11** (bounded check) A document with the same content is taken in once.
  Bound: one scripted history. No other document says this.
  - [document-ingestion.test.ts](../src/__tests__/document-ingestion.test.ts): deduplicates by content hash

- **DOC-12** (bounded check) Refreshing a document keeps what somebody else also said, and leaves a dispute as it is.
  Bound: A dispute written through the adapter survives a document refresh on the in-memory and SQLite stores. On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). Stated in: CHANGELOG.md.
  - [corpus-refresh.test.ts](../src/__tests__/corpus-refresh.test.ts): leaves alone what was learned beside the document, or is said by somebody else as well
  - [counterexamples/writers.test.ts](../src/__tests__/counterexamples/writers.test.ts): RES-C17 a refresh leaves a dispute as it is
  - [promises.test.ts](../src/__tests__/promises.test.ts): DOC-12 leaves a dispute that the host wrote as it is
  - [promises.test.ts](../src/__tests__/promises.test.ts): RES-C17 a host dispute survives refresh on both synchronous stores

- **DOC-13** (bounded check) A refresh whose re-reading fails leaves the document as it was.
  Bound: one scripted history. Law: R2 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [corpus-refresh.test.ts](../src/__tests__/corpus-refresh.test.ts): rolls back document state and invalidated facts when re-ingest fails

## Upgrading from 5.1.0

- **UPG-1** (bounded check) Upgrading a database keeps every row it had.
  Bound: stored files and dumps of earlier schema numbers, SQLite and Postgres. Law: R11 in [LAWS.md](LAWS.md). Stated in: docs/UPGRADING.md, docs/LAWS.md.
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): … is upgraded with every row it had and no other, to the names of a new one
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): … keeps every row it had once the writes after it have finished the upgrade

- **UPG-2** (bounded check) An upgrade that is killed at any statement is finished by the next run.
  Bound: a kill before each statement. Stated in: docs/UPGRADING.md.
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): … is whole after a kill before any statement of its upgrade
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): … is as it was, or needs only the next run, after a kill before any statement of its migration

- **UPG-3** (bounded check) An upgrade of which a statement fails leaves the file as it was.
  Bound: SQLite, each statement. Stated in: docs/LAWS.md.
  - [sqlite-upgrade.test.ts](../src/__tests__/sqlite-upgrade.test.ts): leaves it as it was when any statement of the upgrade fails

- **UPG-4** (bounded check) A database that is up to date is not written to by opening it, and a read-only file opens.
  Bound: stored files. Law: R11 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): Q-C23 a file that is up to date is not written to, and opens when it is read-only
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): … is not written to by the second open or the third

- **UPG-5** (bounded check) A database made by a newer version is refused and left unchanged.
  Bound: SQLite and Postgres. Law: R11 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [sqlite-migrations.test.ts](../src/__tests__/sqlite-migrations.test.ts): throws when opening a database created by a newer version (downgrade guard)
  - [postgres-migrations.test.ts](../src/__tests__/postgres-migrations.test.ts): refuses a database of a newer version

- **UPG-6** (bounded check) A host can go back to 5.1.0 and come forward again, and the corrections are still in force.
  Bound: stored files and dumps. Stated in: docs/UPGRADING.md.
  - [postgres-migrations.test.ts](../src/__tests__/postgres-migrations.test.ts): keeps corrections when a host goes back to 5.1.0 and comes forward again
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): … can go back to 5.1.0, which finds and changes what is there, and come forward again

- **UPG-7** (bounded check) Until a Postgres database is upgraded, everything that 5.1.0 could do keeps working.
  Bound: one scripted session. Stated in: docs/UPGRADING.md.
  - [postgres-belief.test.ts](../src/__tests__/postgres-belief.test.ts): lets a manager do before the upgrade what 5.1.0 could do, and go on after it without a restart

- **UPG-8** (bounded check) What 5.1.0 believed is still in the prompt after the upgrade.
  Bound: stored files and dumps. No other document says this.
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): what 5.1.0 believed is in the prompt, also for a question that shares no word with it
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): shows what 5.1.0 believed, also for a question that shares no word with it

- **UPG-9** (bounded check) What a caller of 5.1.0 retired is not said again after the upgrade until a person does.
  Bound: stored files and dumps. Stated in: CHANGELOG.md.
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): what the caller of 5.1.0 retired is not said again, until a person does
  - [upgrade/fixtures.test.ts](../src/__tests__/upgrade/fixtures.test.ts): what the caller of 5.1.0 retired is learned again when somebody says it again

- **UPG-10** (bounded check) What a 5.1.0 process adds is taken up at the next correction, retirement or belief call of this version, and then revives nothing that was rejected; until then it is in use.
  Bound: Postgres, 200 facts. Stated in: docs/UPGRADING.md.
  - [postgres-belief.test.ts](../src/__tests__/postgres-belief.test.ts): takes up the 200 facts that a process of 5.1.0 adds meanwhile and later, and none revives what was rejected

- **UPG-11** (bounded check) Other processes can write while the upgrade indexes, and a write of 5.1.0 that has begun is waited for.
  Bound: Postgres. No other document says this.
  - [postgres-migrations.test.ts](../src/__tests__/postgres-migrations.test.ts): waits for a write of 5.1.0 that has begun, and lets it finish
  - [postgres-migrations.test.ts](../src/__tests__/postgres-migrations.test.ts): lets others write while it indexes the event log, and starts that again if it was cut short

- **UPG-12** (bounded check) Everything 5.1.0 exported is still exported.
  Bound: the list of names of 5.1.0. No other document says this.
  - [public-exports.test.ts](../src/__tests__/public-exports.test.ts): has the entries of 5.1.0
  - [public-exports.test.ts](../src/__tests__/public-exports.test.ts): … exports the names of 5.1.0 and the listed new ones

- **UPG-13** (bounded check) A storage adapter and rows written against 5.1.0 still fit the types.
  Bound: a compile-time check. No other document says this.
  - [contracts-input.test.ts](../src/__tests__/contracts-input.test.ts): an adapter and rows written against 5.1.0 still fit

- **UPG-14** (bounded check) Dates after 2038 and ids beyond two billion work on Postgres.
  Bound: a fact in 2040, ids past three billion. No other document says this.
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): Q-C21 everything still works in 2040
  - [counterexamples/postgres.test.ts](../src/__tests__/counterexamples/postgres.test.ts): Q-C2 a fact with a date after 2038 is stored, and the next compactions extract facts too

- **UPG-15** (bounded check) Fields that 5.1.0 dropped on SQLite now read back as they were given.
  Bound: one of each. Stated in: docs/LAWS.md.
  - [counterexamples/sqlite.test.ts](../src/__tests__/counterexamples/sqlite.test.ts): Q-C17 every field that 5.1.0 dropped reads back as it was given

## Servers

- **SRV-1** (bounded check) A server never sends an internal error text or stack to a client.
  Bound: a forced failure. Law: R9 in [LAWS.md](LAWS.md). Stated in: docs/SECURITY.md, docs/LAWS.md.
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): never leaks internal error text or stack on a forced internal throw
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): a mid-stream throw yields a generic error event, real error logged server-side

- **SRV-2** (bounded check) The health check is never rate limited.
  Bound: HTTP. Stated in: docs/SECURITY.md.
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): never rate-limits /healthz

- **SRV-3** (bounded check) Each key has its own rate limit, and a refusal says when to try again.
  Bound: HTTP. Stated in: docs/SECURITY.md.
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): N requests pass, the N+1th is 429 with Retry-After
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): separate keys have separate buckets

- **SRV-4** (bounded check) Many unknown callers cannot make the rate limiter grow without bound.
  Bound: many distinct addresses. No other document says this.
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): keeps the bucket map bounded under many distinct keyless source keys

- **SRV-5** (bounded check) A browser from another origin is not allowed unless the server is told to allow it.
  Bound: HTTP. Stated in: CHANGELOG.md.
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): emits NO Access-Control-Allow-Origin by default even with an Origin header
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): a specific corsOrigin allows only the matching Origin

- **SRV-6** (bounded check) A server that listens beyond the own machine without a key warns at start.
  Bound: startup. Stated in: docs/SECURITY.md.
  - [http-security.test.ts](../src/__tests__/http-security.test.ts): warns when binding non-loopback with no auth

- **SRV-7** (bounded check) A request body over the limit is refused.
  Bound: HTTP. No other document says this.
  - [http-server.test.ts](../src/__tests__/http-server.test.ts): rejects oversized request bodies

- **SRV-8** (bounded check) A difference over too long a time range is refused instead of loading without bound.
  Bound: HTTP and MCP. No other document says this.
  - [http-server.test.ts](../src/__tests__/http-server.test.ts): rejects oversized HTTP diff ranges at the default transport cap
  - [mcp-server.test.ts](../src/__tests__/mcp-server.test.ts): rejects oversized MCP diff ranges at the default transport cap

- **SRV-9** (bounded check) Library, HTTP, MCP and command line give the same report for the same belief question.
  Bound: one history. Law: R13 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [transport-parity.test.ts](../src/__tests__/transport-parity.test.ts): gives the same report and tables through library, HTTP and MCP
  - [transport-parity.test.ts](../src/__tests__/transport-parity.test.ts): gives the same through the command line, whose person is the operator

- **SRV-10** (bounded check) An MCP server offers the administrative tools only when they are switched on.
  Bound: the tool list. Stated in: docs/SECURITY.md.
  - [mcp-server.test.ts](../src/__tests__/mcp-server.test.ts): defaults to the curated core tool set (Phase 6.3, \<=25 daily drivers)
  - [mcp-server.test.ts](../src/__tests__/mcp-server.test.ts): advertises the full set when adminTools is enabled (config flag)

- **SRV-11** (bounded check) Work and claims are part of a context only when the request asks for them with `true`.
  Bound: HTTP. No other document says this.
  - [transport-parity.test.ts](../src/__tests__/transport-parity.test.ts): coordination state is shown only on request, whatever … says

- **SRV-12** (bounded check) A snapshot held by a server does not change when live memory is touched.
  Bound: HTTP. No other document says this.
  - [http-server.test.ts](../src/__tests__/http-server.test.ts): keeps cached HTTP snapshots stable after live state is touched
  - [http-server.test.ts](../src/__tests__/http-server.test.ts): enforces a per-scope snapshot cache bound

- **SRV-13** (bounded check) Malformed input to a server is answered with a client error, not a crash.
  Bound: Invalid path escapes and a sample of malformed request fields. Stated in: docs/LAWS.md.
  - [http-server.test.ts](../src/__tests__/http-server.test.ts): rejects malformed request validation inputs with 400s
  - [http-server.test.ts](../src/__tests__/http-server.test.ts): rejects malformed numeric transport inputs with 400s
  - [mcp-server.test.ts](../src/__tests__/mcp-server.test.ts): rejects malformed MCP tool inputs
  - [promises.test.ts](../src/__tests__/promises.test.ts): SRV-13 answers a path that cannot be decoded with a client error

## Explaining and debugging a belief

- **DBG-1** (proved) What a claim is worth follows from who said what, not from the order of the work; claims that only support each other support nothing.
  Proof: [proofs/least-fixpoint.md](proofs/least-fixpoint.md) Assumes: Levels fall along the chain of support. The strongest voice is settled first. A support needs all of its inputs. Nobody writes between what a computation reads and what it writes. The computation ends, which is not proved (DBG-2). Stated in: docs/proofs/README.md.
  - [model/graphs.test.ts](../src/__tests__/model/graphs.test.ts): would hold each other up if what holds a claim up could rest on it
  - [model/graphs.test.ts](../src/__tests__/model/graphs.test.ts): stand as the smallest set does that holds itself up, and there is always one
  - [property/belief-engine.test.ts](../src/__tests__/property/belief-engine.test.ts): agrees with the rules after every step, and with a rebuild from the sources
  - [property/belief-store.test.ts](../src/__tests__/property/belief-store.test.ts): no lock on the head: writers at once find it, and so does a throw

- **DBG-3** (bounded check) The explanations of a belief name no bystander as a cause and claim no more than their evidence.
  Bound: 400 made-up histories per run, with a new seed each time. Stated in: evals/causality/README.md.
  - [debugger-truth.test.ts](../src/__tests__/debugger-truth.test.ts): claims no more than the evidence allows, and is asked all it offers

- **DBG-4** (bounded check) Where links are recorded, why, blame, bisect, smallest change and replay name the true causes.
  Bound: 400 made-up worlds per test run, and 500 run on 25 December 2026 (seed 810099117) with 100 % of the answers right. This says nothing about text whose meaning was misheard. Sayings that share a second are not covered (DBG-17). No other document says this.
  - [debugger-truth.test.ts](../src/__tests__/debugger-truth.test.ts): names every true cause of what it heard as it was written
  - [debugger-truth.test.ts](../src/__tests__/debugger-truth.test.ts): names every true cause

- **DBG-5** (bounded check) The test that grades those explanations fails ones that are wrong on purpose.
  Bound: planted faults. No other document says this.
  - [debugger-truth.test.ts](../src/__tests__/debugger-truth.test.ts): fails a debugger that …
  - [debugger-truth.test.ts](../src/__tests__/debugger-truth.test.ts): fails a replay that runs no control, and shrinks the case

- **DBG-6** (bounded check) Finding the event that changed an answer takes at most 21 tries among a million events.
  Bound: a history of 1,000,000 events, with the change at its ends, in its middle and in between. Stated in: CHANGELOG.md.
  - [belief-bisect.test.ts](../src/__tests__/belief-bisect.test.ts): takes at most 21 probes, wherever the change is

- **DBG-7** (bounded check) A test that throws ends the search with an error that names where.
  Bound: one scripted history. No other document says this.
  - [belief-bisect.test.ts](../src/__tests__/belief-bisect.test.ts): that throws ends the search with an error that names the cut

- **DBG-8** (bounded check) If an answer changed because time passed, the search does not blame somebody who spoke afterwards.
  Bound: one scripted history. Stated in: CHANGELOG.md.
  - [belief-bisect.test.ts](../src/__tests__/belief-bisect.test.ts): blames nobody who spoke after the answer had changed by the passing of time

- **DBG-9** (bounded check) A change is called the smallest only when no smaller one exists.
  Bound: random graphs, compared with trying all sets. Stated in: CHANGELOG.md.
  - [belief-smallest-change.test.ts](../src/__tests__/belief-smallest-change.test.ts): never calls a set the smallest when there is a smaller one
  - [belief-smallest-change.test.ts](../src/__tests__/belief-smallest-change.test.ts): of a belief is that of trying all words

- **DBG-10** (bounded check) Replay says of each past decision whether it came out as recorded, and lists what it cannot reproduce.
  Bound: scripted histories. Stated in: CHANGELOG.md.
  - [belief-replay.test.ts](../src/__tests__/belief-replay.test.ts): says of each decision whether it came out as recorded
  - [belief-replay.test.ts](../src/__tests__/belief-replay.test.ts): always lists what cannot be reproduced
  - [belief-replay.test.ts](../src/__tests__/belief-replay.test.ts): fails for a coin, and then nothing is demonstrated

- **DBG-11** (bounded check) A branch of memory can be corrected and asked without changing anything in the store.
  Bound: 1,000 branches, every table compared. Stated in: CHANGELOG.md.
  - [belief-branch.test.ts](../src/__tests__/belief-branch.test.ts): leaves every table as it was, whatever 1,000 branches do
  - [belief-branch-api.test.ts](../src/__tests__/belief-branch-api.test.ts): corrects on a branch, answers from it, and leaves the store alone

- **DBG-12** (bounded check) Answers about why, when and what would change show nothing beyond the key of who asks.
  Bound: scripted cases. Stated in: CHANGELOG.md.
  - [belief-bisect.test.ts](../src/__tests__/belief-bisect.test.ts): names nothing that lies beyond the key of who asks
  - [belief-smallest-change.test.ts](../src/__tests__/belief-smallest-change.test.ts): says of what lies beyond the key of who asks only how much it is
  - [belief-why.test.ts](../src/__tests__/belief-why.test.ts): counts a private source of another scope and shows it nowhere

- **DBG-13** (bounded check) The receipt of an answer rebuilds the context it was made from, whatever was written since.
  Bound: 40 random lives, at least 500 contexts rebuilt. Stated in: src/contracts/belief.ts.
  - [belief-receipts.test.ts](../src/__tests__/belief-receipts.test.ts): gives the context again that it is of, whatever was written since

- **DBG-14** (bounded check) A receipt that cannot be stored never costs the answer.
  Bound: each way it can fail. Stated in: CHANGELOG.md.
  - [belief-receipts.test.ts](../src/__tests__/belief-receipts.test.ts): … costs neither the answer nor its receipt
  - [belief-receipts.test.ts](../src/__tests__/belief-receipts.test.ts): a receipt that the store refuses is given up, and not the answer

- **DBG-15** (bounded check) An answer that names none of several contexts given out gets no receipt, instead of a guessed one.
  Bound: scripted cases. Stated in: CHANGELOG.md.
  - [belief-receipts.test.ts](../src/__tests__/belief-receipts.test.ts): of several contexts an answer takes the one it names, and none if it names none
  - [belief-receipts.test.ts](../src/__tests__/belief-receipts.test.ts): an exchange takes the context of its own question, however many were given out

- **DBG-16** (bounded check) A wrong call of a belief question is refused with a typed error.
  Bound: Missing options for corrections, bisect and smallestChange. No other document says this.
  - [belief-bisect.test.ts](../src/__tests__/belief-bisect.test.ts): without good, bad or test says what is missing
  - [belief-bisect.test.ts](../src/__tests__/belief-bisect.test.ts): invalid requests explain missing arguments without changing memory

- **DBG-17** (bounded check) A standing that replay calls demonstrated is the one that a life without the source would have given.
  Bound: A replay with two statements in the same second, compared with a separate history. No other document says this.
  - [promises.test.ts](../src/__tests__/promises.test.ts): DBG-17 replays without a source what a life without it gives

## Cost and size

- **COST-1** (bounded check) Ten times as many facts cost at most about ten times the storage work for a context, a search and teaching.
  Bound: in-memory store, up to 240 facts. Law: R14 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [property/laws.test.ts](../src/__tests__/property/laws.test.ts): R14: ten times the facts take at most about ten times the storage work

- **COST-2** (bounded check) On a store that ranks for itself, a context reads hardly more of ten times as many facts.
  Bound: generated stores. Stated in: CHANGELOG.md.
  - [context.test.ts](../src/__tests__/context.test.ts): stays small and reads hardly more of ten times as many
  - [property/selection.test.ts](../src/__tests__/property/selection.test.ts): are found with as few reads in a large store as in a small one

- **COST-4** (bounded check) Maintenance with nothing to do reads no more in a store ten times as large.
  Bound: generated stores. No other document says this.
  - [upkeep-cost.test.ts](../src/__tests__/upkeep-cost.test.ts): reads for … no more of ten times as many facts

- **COST-5** (bounded check) Maintenance run again with nothing new writes nothing.
  Bound: one scripted history. No other document says this.
  - [upkeep-cost.test.ts](../src/__tests__/upkeep-cost.test.ts): writes nothing the second time

- **COST-6** (bounded check) A correction reads as much however many unrelated facts are stored.
  Bound: infection worlds. No other document says this.
  - [infection.test.ts](../src/__tests__/infection.test.ts): reads as many rows for one correction whatever else is stored

- **COST-7** (bounded check) Asking why something is believed does not cost more as the tenant stores more.
  Bound: generated stores. No other document says this.
  - [belief-why.test.ts](../src/__tests__/belief-why.test.ts): does not grow with what the tenant has stored

- **COST-8** (bounded check) What a tenant asks about the past reads nothing that other tenants wrote.
  Bound: scripted case. No other document says this.
  - [whole-changes.test.ts](../src/__tests__/whole-changes.test.ts): what a tenant asks of the past reads nothing that others wrote

## The Experience Compiler

- **EXP-1** (bounded check) Compiled lessons never exceed the token budget they were given.
  Bound: random ledgers. Stated in: README.md.
  - [experience.test.ts](../src/__tests__/experience.test.ts): never exceeds the budget
  - [experience.test.ts](../src/__tests__/experience.test.ts): never passes the budget, whatever counts the tokens

- **EXP-2** (bounded check) The order in which decisions arrive does not change the lessons.
  Bound: random ledgers. Law: R17 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [experience.test.ts](../src/__tests__/experience.test.ts): gives the same result whatever order the decisions arrive in

- **EXP-3** (bounded check) A decision told many times counts once.
  Bound: scripted and random. Law: R15 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [experience.test.ts](../src/__tests__/experience.test.ts): counts the same decision once however many times it is told
  - [experience.test.ts](../src/__tests__/experience.test.ts): counts a decision once even when it is passed in many times

- **EXP-4** (bounded check) Two logs merge to the same evidence in either order.
  Bound: random logs. Stated in: docs/LAWS.md.
  - [experience.test.ts](../src/__tests__/experience.test.ts): merges to the same evidence in either order
  - [experience.test.ts](../src/__tests__/experience.test.ts): merges to the same ledger in either direction, whatever was observed and revoked

- **EXP-5** (bounded check) Revoking a source is as if it had never been heard.
  Bound: random ledgers. Law: R6 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [experience.test.ts](../src/__tests__/experience.test.ts): makes revoking a source identical to never having had it

- **EXP-6** (bounded check) A revoked source stays revoked when another agent merges it back in.
  Bound: one scripted history. Stated in: docs/EXPERIENCE_COMPILER.md.
  - [experience.test.ts](../src/__tests__/experience.test.ts): keeps a source revoked when another agent merges it back in

- **EXP-7** (bounded check) A log reads back exactly what was written, whatever the words contain.
  Bound: generated odd text. Law: R9 in [LAWS.md](LAWS.md). Stated in: docs/LAWS.md.
  - [experience.test.ts](../src/__tests__/experience.test.ts): reads back exactly what it wrote, whatever the words contain
  - [experience.test.ts](../src/__tests__/experience.test.ts): writes any words so that they can be read back

- **EXP-8** (bounded check) Lessons say nothing when nothing matches, instead of guessing.
  Bound: one scripted history. Stated in: docs/EXPERIENCE_COMPILER.md.
  - [experience.test.ts](../src/__tests__/experience.test.ts): stays silent when nothing matches, including inherited object keys

- **EXP-9** (bounded check) A private log stays private, and unrelated provenance is left alone.
  Bound: one scripted history. No other document says this.
  - [experience-cli.test.ts](../src/__tests__/experience-cli.test.ts): keeps a private log private and leaves unrelated provenance alone

- **EXP-10** (bounded check) Every decision is kept when many agents record at once.
  Bound: many processes on one log. No other document says this.
  - [experience-cli.test.ts](../src/__tests__/experience-cli.test.ts): keeps every decision when many agents record at once, by whatever path

- **EXP-11** (bounded check) The command line never writes over the log or an unrelated file.
  Bound: command line. No other document says this.
  - [experience-cli.test.ts](../src/__tests__/experience-cli.test.ts): never writes over the log, the inheritance or an unrelated file
  - [experience-cli.test.ts](../src/__tests__/experience-cli.test.ts): trims a log without touching the original

- **EXP-12** (bounded check) A log whose last line was cut off still opens and says which line it left out.
  Bound: one cut log. Stated in: docs/EXPERIENCE_COMPILER.md.
  - [counterexamples/experience.test.ts](../src/__tests__/counterexamples/experience.test.ts): Q-C31 a log whose last line was cut off opens and says which line it left out
  - [counterexamples/experience.test.ts](../src/__tests__/counterexamples/experience.test.ts): Q-C31 the command line reads a cut log and never writes over the cut line

- **EXP-13** (measured) A reader of 2,048 tokens of lessons keeps about 98 % of the advantage of the best reader of all the decisions, without beating it.
  Sample: invented worlds of 100,000 decisions; 0.982 with an interval of 0.966 to 0.995, 2026-12-23, [docs/EXPERIENCE_COMPILER.md](../docs/EXPERIENCE_COMPILER.md). Stated in: docs/EXPERIENCE_COMPILER.md.

## Counterexamples

Each was reproduced against an earlier build. The tests that close one are in [promises.json](promises.json).

| Severity | Status | Count | Ids |
| --- | --- | ---: | --- |
| critical | closed | 19 | FL-2, CERT-C1, CERT-C2, CERT-C3, CERT-C5, CERT-C6, CERT-C7, CERT-C9, IND-1, SELF-C9, RES-C1, RES-C2, CONC-1, CONC-2, CONC-7, TRUST-1, TRUST-2, Q-C1, Q-C2 |
| high | closed | 75 | FL-3, FL-4, FL-5, FL-6, FL-9, FL-11, FL-22, CERT-C4, CERT-C8, CERT-C10, CERT-C11, CERT-S1, IND-2, IND-3, IND-24, IND-29, IND-5, IND-5b, IND-6, IND-7, IND-8, IND-30, IND-17, IND-18, IND-23, SELF-C1, SELF-C2, SELF-C4, SELF-C8, SELF-C11, SELF-C13, SELF-C15, SELF-C22, RES-C4, RES-C5, RES-C6, RES-C7, RES-C8, RES-C9, RES-C10, RES-C11, RES-C12, RES-C13, RES-C15, RES-C16, RES-C18, CONC-3, CONC-4, CONC-5, CONC-6, CONC-8, CONC-9, CONC-10, TENANT-T1, TENANT-T2, TENANT-T3, TENANT-T4, TENANT-T5, TRUST-3, TRUST-4, TRUST-5, TRUST-6, TRUST-7, TRUST-8, TRUST-9, TRUST-16, TRUST-17, Q-C3, Q-C4, Q-C5, Q-C6, Q-C7, Q-C8, Q-C9, Q-C10 |
| medium | closed | 61 | FL-8, FL-12, FL-13, FL-14, FL-16, FL-17, FL-21, FL-23, CERT-C13, CERT-C14, CERT-S2, IND-5c, IND-10, IND-12, IND-14, IND-16, IND-21, IND-26, IND-34, SELF-C5, SELF-C6, SELF-C7, SELF-C12, SELF-C14, SELF-C16, SELF-C20, RES-C3, RES-C14, RES-C17, RES-C19, RES-C20, RES-C21, RES-C22, RES-C23, CONC-11, CONC-12, CONC-15, CONC-27, TENANT-T7, TENANT-T8, TENANT-T9, TENANT-T10, TENANT-T11, TENANT-T12, TRUST-10, TRUST-11, TRUST-13, TRUST-18, TRUST-20, Q-C11, Q-C12, Q-C13, Q-C14, Q-C15, Q-C16, Q-C17, Q-C18, Q-C19, Q-C21, Q-C22, Q-C23 |
| low | closed | 25 | CERT-C12, SELF-C17, SELF-C18, SELF-C19, SELF-C23, RES-C24, RES-C26, CONC-13, CONC-16, CONC-17, CONC-19, CONC-25, CONC-26, TENANT-T14, TENANT-T15, TENANT-T16, TRUST-19, Q-C20, Q-C24, Q-C25, Q-C26, Q-C27, Q-C28, Q-C30, Q-C31 |

- On Postgres the cases that need a synchronous store are not run, as bundles and document refreshes do (DOC-14). For IND-16, IND-17, IND-18, SELF-C19, RES-C11, RES-C12, RES-C13, RES-C14, RES-C16, RES-C17, RES-C19, TRUST-8, Q-C9, Q-C10, Q-C11, Q-C14.
- The cases that stop the clock are not run on Postgres, which keeps its own. For FL-12, Q-C12.
