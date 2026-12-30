# What the memory debugger can fix

The speed and correction benchmarks compare local build `4bfbcf3` with 5.1.0 at `3e54869`. Commit `7a5d86d` fixed a stack overflow during a later exam. The demo at `358d21d` uses that fix. Earlier measurements keep their original build labels. The tests use generated histories and offline readers. No comparison with every other memory system was attempted.

**The biggest remaining problems are writes at scale, memory limits and incomplete corrections.** At one million memories, learning one fact took 435 seconds in the only sample. Bisect stopped without an answer. A separate recall exam ran out of memory while building its dataset. In a smaller eight-agent test, a tenant-wide correction removed every direct copy of the false fact but left four playbook entries that depended on it.

The library can keep the independent true part of a sentence active while retaining the complete original for an exact restore. The old-import test exercises conflicts, trust settings, older formats, imports into new scopes and corrections in the same second. In a separate replay of 20,000 actions, none of 767 imports revived the rejected claim.

## 1. Can it explain a decision?

| Check | 5.1.0 | Candidate | Goal | Verdict |
| --- | --- | --- | --- | --- |
| Bisect at one million memories | Unavailable | Worker crashed without a result | A usable explanation | Failed |
| Wrongly demonstrated causes in 5,000 histories | Unavailable | 0 | 0 | Met |
| Correct causes with links recorded | Unavailable | 18,750 of 18,750 | All | Met |
| Missing evidence recognized | Unavailable | 1,250 of 1,250 | All | Met |
| Disagreements with generated answers | Unavailable | 0 | 0 | Met |

The [cause check](../evals/causality/results/final.json) included 3,125 questions about why, 3,125 about who, 3,750 bisections, 2,500 smallest changes to beliefs, 5,000 smallest changes to decisions and 9,375 counterfactual replays. The generator knew which inputs mattered. The checker also found no overstated claims for coin flips or clock-based decisions. It cannot identify an unrecorded cause in a real application.

This check began at seed 739010871 on candidate `f8dd11e047ae38a9`, before the final SQLite and graph optimizations. The million-memory worker returned `exit null`. Its cause remains unknown. The scale comparison reports zero new failures because 5.1.0 had no bisect operation to compare.

## 2. Does a correction reach everything?

| Check | Before | After | Goal | Verdict |
| --- | --- | --- | --- | --- |
| Tenant-wide, 100,000 background facts | 662 copies and 3,802 dependent conclusions | 0 copies, 4 dependent playbook entries | 0 and 0 | Missed |
| Default scope, same test | 77 copies and 546 dependent conclusions | 0 copies and 300 dependent facts in scope | 0 and 0 | Missed |
| Interleaved quotations | 722 copies | 39 remain, or 5.4% | At most 1% | Missed |
| Compare tenant-wide correction with a history that never heard the claim | No operation in 5.1.0 | 1,403 text differences | 0 | Missed |
| True statements lost in tenant-wide run | 494 witnesses | 0 lost | 0 | Met |
| Work items missing a warning | 73 require one | 0 | 0 | Met |
| Copies outside the default scope | 532 | All 532 counted | Count all | Met |
| Reappearances after a correction | 98 in the earlier build `19471ac` | 0 in 20,000 actions | 0 | Met in replay |
| SQLite, one fact with 3,000 dependents at 100,000 | Unavailable | 850 and 865 ms | 1,000 ms | Met in both samples |
| Postgres, same fixture | Unavailable | Median 1,925 ms, maximum 1,931 ms, 5 samples | 4,000 ms | Met |

[The replay of the attack](../evals/infection/results/final-attack.json) tested 27 ways a claim could come back on seeds 64001 through 64020. In the repaired candidate `91b772ee5dc492a4`, all 767 old imports went through, none brought back the false claim and no rows had to be put away manually. This run preceded a return-value repair for a write helper and the two optimizations. A machine pause makes its elapsed time unusable. The final build also passed the separate generated import and restore tests. Bundle import is a synchronous API on memory and SQLite.

The larger correction test used seed 11 with eight agents and 4,000 items. A tenant-wide correction still exposed the rejected words in three bundle responses. Rulings retain the rejected claim so an importer can recognize it. The benchmark counts the words there as a failure. The default-scope run had five affected responses, including search, Markdown export and the view of facts at the current time. A comparison history had 113 text differences for that scope. No unrelated facts changed.

| Background facts | Tenant-wide time | Default scope time | Crossed quotes time | Checks passed |
| --- | --- | --- | --- | --- |
| [10,000](../evals/infection/results/final-sqlite.json) | 1121 ms | 236 ms | 942 ms | 35 of 42 |
| [100,000](../evals/infection/results/final-sqlite-100k.json) | 1228 ms | 260 ms | 976 ms | 35 of 42 |
| [1,000,000](../evals/infection/results/final-sqlite-1m.json) | 2491 ms | 677 ms | 2200 ms | 35 of 42 |

The same seven checks failed at all three sizes. The million-memory run and the recall exams ran alongside other work. The times on that row describe this run only. The one-minute load at the start was 3.26 for the correction and the first recall exam.

## 3. Speed, space and answer changes

SQLite times are in milliseconds. Each pair of sample counts gives 5.1.0 first. A dash means the benchmark did not estimate the percentile. A one-sample result is an observation only. The comparisons are descriptive because the two runs were interrupted.

| Operation | Target | 5.1.0 | New | Samples | Verdict |
| --- | --- | --- | --- | --- | --- |
| Learn one fact, 1M, median / p95 | 2 / 8 | 0.47 / 1.36 | 434,710 / — | 200 / 1 | Missed in the only sample |
| Maintenance, 100k | 5,000 | Error | 53,445 | 0 / 1 | Missed |
| Historical context, 100k, median / p95 | 100 / 300 | Error | 28,602 / — | 0 / 1 | Missed |
| Page of 1,000 past facts, 100k | 100 / 300 | Unavailable | No page option | — | Unmet |
| Context, 100k, median / p95 / p99 | 50 / 120 / 200 | 1,716 / — / — | 82 / 94 / — | 18 / 49 | Median missed, p95 met, p99 unknown |
| Context, 1M, median / p95 / p99 | 150 / 400 / 700 | 59,083 / — / — | 239 / — / — | 1 / 1 | Above goal in the only sample |
| Full turn, 100k, median / p95 / p99 | 5 / 40 / 200 | 2,101 / — / — | 153 / 178 / — | 10 / 22 | Median and p95 missed |
| Cold start, 100k | 1,100 | 2,396 | 3,039 | 10 / 8 | Missed and slower |
| Peak process memory during context, 100k | 200 MB | 834 MB | 307 MB | 18 / 49 | Missed |
| Search hit, 1M, median / p95 | 100 / 300 | 31,989 / — | 33 / — | 1 / 1 | Below median goal once, p95 unknown |
| No hit, 1M, median | 50 | 31,955 | 2 | 1 / 1 | Below goal once |
| Compaction, 100k | 150 | 2,106 | 148 | 10 / 23 | Met |
| Event payload per fact / context, bytes | 1,500 / 0 | 1,194 / 18,888 | 1,438 / 0 | 100 / 100 | Met |

The historical query that returns **all** facts took 13,236 ms at 100,000. The whole process is counted for peak memory. The [event measurement](../benchmarks/scale/results/final-event-bytes.json) counted UTF-8 payload bytes on fresh SQLite stores, alternating one 77-character decision about a numbered service and one request for context. It excludes database indexes, journaling and metadata.

A fresh copy of the older database must open and adopt existing data. The benchmark makes a write before timed reads. Those setup costs can consume the sampling budget. They are separate from the reported duration of the timed read. The first write is a real cost. The separate adoption operation took 461 seconds at 1M. At that size, maintenance took 2,031 seconds and the 3,000-dependent correction took 15.4 seconds. At 1,000 facts typical context also regressed from 14.6 to 50.1 ms across 200 samples per build.

### Postgres at 100,000 facts

| Operation | 5.1.0 median / p95, ms | New median / p95, ms | Samples per build |
| --- | --- | --- | --- |
| Search turns | 0.2 / 0.4 | 1.5 / 1.9 | 200 |
| Common words | 14.6 / 41.4 | 7.2 / 123 | 50 |
| Search facts | 28.4 / 30.2 | 17.1 / 80 | 200 |
| Context | 661.3 / 676.5 | 139.6 / 154.8 | 200 |
| Vector search | 39 / 42.7 | 3.5 / 7.2 | 50 |

The new build matched the SQLite result prefix in 120 of 120 comparisons, up from zero. Two searches included additional word forms in each build. Recall at eight was 100% for both on the generated vectors. Setup took 33,664 ms versus 237 ms, including different schema work. The local copy of the Postgres benchmark used the release schema SQL where 5.1.0 lacks the migration helper. The separate correction measurement imported the SQLite dependent fixture into five fresh schemas, completed adoption before timing and checked that all 3,001 rows were hidden. The private Postgres 16.13 test server had fsync, synchronous commits and full-page writes disabled. These are development measurements.

### What changed in the answers

| Facts | Answered before | Answered now | Same | Changed | Lost | Newly answered | Neither |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | 32 | 32 | 9 | 23 | 0 | 0 | 0 |
| 100,000 | 25 | 30 | 8 | 17 | 0 | 5 | 2 |
| 1,000,000 | 25 | 25 | 7 | 16 | 2 | 2 | 5 |

The [query list](RESULTS-QUERIES.md) records all 96 comparisons and 33 changes in work. We count all 56 changed answers and both lost answers as compatibility regressions. An answer change alone cannot tell us whether correctness improved. At 1M the query for early facts timed out. Its follow-up after a write was skipped under the existing rule for timeouts. At both large sizes the frozen-clock snapshot timed out and prevented its follow-up. The ordinary snapshot timing at 100,000 completed in 3.35 and 3.56 seconds.

### How to read these results

[SQLite release](../benchmarks/scale/results/final-5.1.0.json) · [SQLite new](../benchmarks/scale/results/final.json) · [Postgres release](../benchmarks/scale/results/final-5.1.0-postgres.json) · [Postgres new](../benchmarks/scale/results/final-postgres.json)

The test used Node 22.22.3 on an eight-core Apple M2 with 24 GiB of memory. Each launch of the SQLite and Postgres speed tests waited for a one-minute load below 2. Load rose during the tests, up to 7.90 on the release and 11.28 on the new build at individual operation boundaries. The 5.1.0 timing run stopped before the million-memory answer checks. Those ran separately. An app update stopped the new build after 38 operations. It resumed with the first unfinished operation, snapshot at 100,000. The runs used the same data digests, counts, sizes, 25 operations and 32 fixed queries per size. Both kept a one-hour sample limit and no overall benchmark deadline.

The [scale runner](../benchmarks/scale/README.md) targets 200 samples per operation within 30 seconds and limits repetitions of operations that change the database. An operation already in progress may finish after that window. File paths in the saved reports use revision names. Build digests are SHA-256 over the concatenated JavaScript files in sorted path order.

## 4. Size of the library

| Production lines | 5.1.0 | This build | Goal | Verdict |
| --- | --- | --- | --- | --- |
| Total | 40,894 | 49,411 | At most 36,000 | Missed by 13,411 |
| Added | — | 34,646 | At most 4,100 | Missed |
| Removed | — | 26,129 | At least 9,000 | Met |
| Average characters per code line | 32.72 | 34.34 | Growth at most 5% | Met |

The [counter](../scripts/count-code.mjs) excludes tests, blank lines, comments and generated files. Shared adapter operations removed duplication, but the net change is **8,517 additional lines**. In the clause repair, the parser, source tracking and division of corrected statements moved into a dedicated directory with a ceiling of 1,576 lines. The other three affected ceilings fell by 941 lines in total. The repair itself added 627 net production lines. The overall target and density test stayed fixed.

## 5. Which guarantees hold?

| Check | Starting point | This build | Goal | Verdict |
| --- | --- | --- | --- | --- |
| Laws pinned as broken | 33 combined | 3 manager and storage, 0 compiler | 0 | Missed |
| Laws without a passing property | All | P-L13 alone | 0 | Missed |
| Differences that break the contract | 42 | 3 | 0 | Missed |
| Allowed backend differences | — | 5 | At most 5 | Met |

The [law index](LAWS.md) covers 78 laws. The three remaining failures cover fractional times, batch-dependent local word weights and context reads that load every active fact. The follow-up tests now require all three stores to reject malformed scope names and allow just one promotion per candidate. The cache check requires a vector for every input even when the batch exceeds capacity. The [backend comparisons](../src/__tests__/property/differential.ts) still find differences in the Postgres server clock, empty turns and undated summary expiry. The five allowed differences cover search ranks and tie order, event IDs, claim tokens and monitor IDs, optional event fields, and async callbacks in synchronous transactions.

The [promise catalog](PROMISES.md) has **4 conditional proofs**, 247 bounded checks, 1 measurement, 6 conjectures and 24 broken promises. Passing generated examples gives evidence inside the stated bounds. It does not prove the general case.

The follow-up tests cover common family and group relationships where two names can both be correct. They also check that the manager applies the host’s work text redaction policy to playbooks and handoffs before writing events. The [catalog](PROMISES.md) lists the limits of each check.

## 6. Regression checks

| Check | Before | After | Goal | Verdict |
| --- | --- | --- | --- | --- |
| Known quality targets | — | 42 of 44 | 44 | Missed |
| Critical and high cases open in the catalog | 164 cases of all severities at intake | 0 critical and 0 high | 0 | Met in the catalog |
| Open cases of other severities in the catalog | — | 0 | List all | Met in the catalog |

All 180 listed counterexamples have checks, including 19 critical and 75 high. That count excludes the new scale failures above. The [original quality checks](MEMORY_QUALITY_RELEASE_GATE.md#two-exceptions-in-the-current-runner) missed contradiction resolution (0 against 0.85) and fidelity after maintenance (0.667 against 0.86). Four of 19 remeasured checks missed their targets, covering contradictions, false claims in prompts, graph token limits and source attribution. The offline checks were repeated after the five reliability fixes. The quality report still says `passed: false`. The automated release command passed under its two existing exceptions. The comparison with the stored baseline found no regressions or new misses. The threshold failures remain open.

The follow-up checks ran with the default configuration and the separate PostgreSQL configuration. Only the default suite collected line coverage.

| Suite | Files passed | Tests passed | Expected failures | Skipped tests | Line coverage |
| --- | --- | --- | --- | --- | --- |
| Memory and SQLite | 183 | 4,151 | 17 | 764 | 98.12% |
| Postgres configuration | 67 | 2,928 | 14 | 97 | — |

The earlier measurement had 22 expected failures in memory and SQLite and 23 in the PostgreSQL configuration, with 98.09% and 97.87% line coverage respectively. The follow-up demo passed all 48 checks. Of 2,070 false conclusions, none remained after correction. No true conclusion was lost.

Both follow-up runs had zero unexpected failures. Both runs include the [large ruling regression](../src/__tests__/property/wide-rulings.test.ts) and the final demo checks. The suites overlap. The TypeScript, build, boundaries and promise-reference checks passed. The original rows-read gate passed 24 operations. It excludes adoption. New checks include generated [compound sentences and stale imports](../src/__tests__/divided-facts.test.ts), [exact restore](../src/__tests__/counterexamples/admission.test.ts), [SQLite lookup equivalence](../src/__tests__/sqlite-beliefs.test.ts) and [graph scores](../src/__tests__/property/upkeep.test.ts).

## 7. What does an agent remember?

| Default setup | 5.1.0 development seeds | Final seeds, mean [95% interval] | Goal | Verdict |
| --- | --- | --- | --- | --- |
| Tokens per question | 1,982 | 1,592 [1,576, 1,608] | At most 600 | Missed |
| Accuracy averaged across situations | 38.18% | 97.72% [97.29, 98.14] | At least 92% | Met |
| Wrong-answer rate | 20.04% | 0.26% [0.09, 0.43] | At most 2% | Met |
| Still gives the false value after 90 days | 26.17% | 0% [0, 0] | 0% | Met in this sample |
| Stable facts after 100 compactions | 11% | 95.67% [94.06, 97.28] | At least 90% | Met |

The [offline evaluation](../evals/agent-life/results/hold-out.json) used the standard lives, conversation corrections, a 4,000-token budget, every system and every part. It ran 510 tasks once on seeds 9001–9010. The default setup averaged 1,818 questions per life. Accuracy weights situations equally. It need not add up with the wrong-answer rate to 100%. The [5.1.0 development results](../evals/agent-life/results/baseline-5.1.0-dev.json) use five different seeds, so the columns do not measure a paired improvement. The release has no score on these held-out seeds. The saved build, harness and criteria digests are `b56a4997f6d268db`, `2d8ea3ece4e005e3` and `7f2129916c27d341`.

### A million unrelated memories

**The additional-history exam failed during setup.** The goal was to lose at most two points of accuracy. No questions ran with the additional history, so the loss is unknown. All 100 tasks without it completed once. The defaults scored 78.75% [76.58, 80.92] with daily sessions and 79.43% [76.94, 81.93] with one session. These questions differ from those in the first exam.

The [exam record](../evals/agent-life/results/hold-out-further.json) includes both setup failures on `4bfbcf3`. Preparing the data hit an argument limit in `Graph.under`, and the queued runner hit the same error. Commit `7a5d86d` replaces those calls with iteration and verifies all 160,000 claims in a generated batch. The same setup then exhausted the original 8 GiB JavaScript heap. No memory limit was changed. This test builds a new database with the current library. The earlier speed test uses a populated 5.1.0 database, so that result cannot fill the gap.

The build digest after the stack repair is `734f3e06e3987a16`. The team harness digest is `c1956ebe874efee0`. All recorded results retain their own seeds, setup and criteria. No speed claim is based on this exam.

## 8. Does it call back when something changes?

| Measure | 5.1.0 | Earlier callback run, two groups | Goal | Verdict |
| --- | --- | --- | --- | --- |
| Share of work compared with asking everything again | Unavailable | 83.62% and 86.63% | At most 5% | Missed |
| Useful changes found | Unavailable | 99.33% and 99.78% | At least 95% | Met |
| Useful notices, lower bounds | Unavailable | 96.64% and 98.03% | At least 70% | Met |
| Useful events, lower bounds | Unavailable | 95.56% and 97.78% | At least 70% | Met |
| Advantage over two shared words, lower bounds | Unavailable | 26.17 and 27.49 points | At least 5 points | Met |

The [preregistered procedure](../evals/callback/PREREG.md) permits no fourth run. These are the saved [first group](../evals/callback/third-a.json) and [second group](../evals/callback/third-b.json) for seeds 7301–7306. This measures checks after sessions. A host has to call the API.

## Try the debugger

Build locally and run `node examples/debug-your-past/run.mjs`. The [demo](../examples/debug-your-past/run.mjs) constructs a history, locates the first wrong decision, tests an alternative, corrects the source and checks for returns.

The demo passed all 48 checks. Correcting one sentence removed 2,070 false conclusions and lost no true conclusions. Of 5,636 facts, 2,073 were withdrawn and 3,563 were untouched. That particular history has a complete evidence trail. The playbook cases above show the limits of that result. The demo prints fractional answer rates, a separate row for the median write and the sample count for each new result.
