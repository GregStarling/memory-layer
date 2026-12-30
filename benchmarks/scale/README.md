# Scale benchmark

How the library behaves with 1,000, 100,000 and 1,000,000 stored facts in a SQLite file, and
whether a later version returns the same answers. A second mode counts database work instead of
timing it, and CI fails when that grows.

```sh
npm run build
node benchmarks/scale/run.mjs --dist dist --sizes 1000,100000 --out after.json
node benchmarks/scale/compare.mjs benchmarks/scale/results/baseline-5.1.0.json after.json
node benchmarks/scale/gate.mjs          # what CI runs
```

A speed claim needs two runs made back to back on an idle machine, both measuring the same data:

```sh
node benchmarks/scale/run.mjs --dist <old>/dist --sizes 1000,100000,1000000 --out before.json
node benchmarks/scale/run.mjs --dist dist --data-dist <old>/dist --sizes 1000,100000,1000000 --out after.json
```

At 1,000,000 facts give `--sample-limit` enough time and no `--deadline`, or fingerprints and
later operations are recorded as timed out or not run.

`--dist` takes any built folder. It needs `node_modules` reachable from it (beside it is enough).
API keys are removed from the environment; nothing leaves the machine.

| Option | Default | Meaning |
|---|---|---|
| `--sizes` | `1000,100000` | facts per database |
| `--ops` | all, plus `fingerprint` | comma-separated operations |
| `--no-fingerprint` | off | leave the fingerprints out |
| `--counts` | off | count database work instead of timing it (below) |
| `--op-budget` | 30 s | stop sampling one operation after this long |
| `--sample-limit` | 120 s | a sample, or an open, that takes longer is killed and recorded as `timeout` |
| `--deadline` | none | whole-run limit in seconds; later operations are recorded as `not_run` |
| `--samples` | 200, or 5 with `--counts` | maximum samples per operation |
| `--data-dist` | `--dist` | build the data with another version, then measure `--dist` on it |
| `--cache` | `<os.tmpdir()>/memory-layer-scale` | generated databases, outside the repo |

Nothing is skipped silently: every operation ends as `ok`, `partial_errors`, `error`, `timeout`,
`crashed`, `no_samples`, `not_available` (the build lacks the operation) or `not_run`. A generated
size that does not fit on disk is recorded as `failed`.

## Postgres

```sh
node benchmarks/scale/postgres.mjs --url postgres://user@host:5432/database
```

copies the lives of 10,000 and 100,000 facts into schemas of their own, which it drops at the end,
and prints how long `getContext` and searches take, also those for words that most texts have, and in
how many of 120 searches the hits, their order or their ranks differ from those of SQLite. Postgres
may add texts behind them that only have another form of a word; `withOtherForms` counts these
searches. It also prints how many of the 8 nearest vectors are found among 100,000 beside a tenant
with 10. It needs pgvector. It prints the settings of the server that
make writes cheaper than they are in production.

## Data

`generate.mjs` writes a seeded agent life over ten years through the public storage adapter
(`insertTurn`, `insertKnowledgeMemory`, `supersedeKnowledgeMemory` and so on) inside large
transactions, under a fake clock. So rows, search indexes and the event log are written by the
library itself. Per fact there is one turn; a few topics get most of the talk; subjects change
value (about 70% of changes supersede the old fact, the rest leave it active); states, classes,
text lengths, retirements, summaries, associations, work items and playbooks are mixed in.

It follows what the real write path does:

- About 85% of facts are promoted at compaction and link to the summary covering their source
  turn; the rest, and those of the still-open last session, are written by hand.
- No two active facts have the same text. A repeat touches the existing row, as extraction does.
- Work items open, move through statuses and close; about 30 are unfinished at any time, so
  context does not grow just because to-dos are never closed.

At 1,000 facts `verify.mjs` checks integrity, foreign keys, full-text indexes, that the event log
agrees with the rows, the three rules above, and that the manager's own writes fill no column the
generator left empty.

The cache key covers every `.js` file of the data build, the SQLite driver version, `generate.mjs`
and `lib.mjs`. Each database also gets a `dataDigest` of its rows, and `compare.mjs` warns when two
results measured different data.

Limits of the data: one scope (the worst case for accumulation), no embeddings, one evidence row
per promoted fact with an independently drawn `evidence_count`, and no candidate or audit rows.

`datasets.mjs` builds three further stores for the operations that need them, facts only, and
records their digests under `datasets`:

| Store | Content |
|---|---|
| `equal` | up to 100,000 facts written in one second with one trust, so rank cannot tell them apart |
| `tenants` | the size's facts shared between 10 tenants of one file; the first tenant is measured |
| `dependents` | the agent life plus one fact that 3,000 derived facts name as their source |

## Measurements

- Each operation runs in its own process on its own copy of the database, because reads write.
- Timed reads ask a different question each sample and write one fact (untimed) before each, so a
  remembered answer does not stand in for the work. The clock is logical, so a rerun of the same
  build returns the same answers.
- `cold_start` is spawn to first `getContext` result, with import, open and first call split out.
- `maintenance` is the first pass on a fresh copy. A second pass is not measured: the first one
  retires most of the store, so a second would look fast for the wrong reason.
- `compaction` adds 40 turns (untimed), then times `forceCompact()` including extraction.
  `mean_extracted` shows that extraction really produced facts.
- p95 needs 20 samples and p99 needs 100; otherwise they are `null`. `compaction` and
  `turn_with_extraction` stop at 25 samples, because each one grows the database, so they have no p99.
- `get_context_idle_120d` and `_365d` read the same store with the clock that much later.
- `turn_with_extraction` queues 40 turns (untimed), then times the one `processTurn` that compacts
  them and extracts facts. `process_turn` is the everyday mix.
- `context_at_mid` is `getContextAt` halfway through the history.
- `why`, `bisect`, `branch`, `correct_dependents` and `adoption` use `memory.belief`. Where it
  needs an upgraded store, the upgrade runs first, untimed. `adoption` is the time from opening an
  older file to the first accepted correction, so it needs `--data-dist` with an older build.
- `diskBytes` is the database and its log after the operation; `diskGrowthBytes` is what the whole
  run of the operation added, untimed writes included.
- `mean_tokens` is the cost figure: the formatted context, at 4 characters per token.
  `sectionTokens` splits `get_context` by section, so growth can be attributed.
- `maxRssBytes` is the peak of the worker process, including opening the database.
- `load` is the machine's one-minute load average at the start and end of the operation.

## Counted work and the CI gate

`--counts` takes a fixed number of samples under a stopped clock and reports no timings. Per sample:

| Field | Meaning |
|---|---|
| `mean_statements` | statement runs, SQLite's internal full-text statements included |
| `mean_rows` | rows handed back to the library |
| `mean_scanned` | rows stepped over by full table scans |
| `mean_steps` | virtual machine steps, which grow with every row and index entry visited |
| `mean_bytesWritten` | bytes appended to the write-ahead log |

SQLite has no counter for rows read through an index, so `steps` stands for it. The counters come
from `stmtstats.c`, which `run.mjs` compiles with `cc`.

`gate.mjs` runs every operation at 1,000 facts and compares the counts with
`results/rows-read.json`. It fails when

- an operation ends in anything but `ok` or `not_available`, recorded or not, or one that was `ok`
  no longer is;
- `mean_statements` rises by more than 5, `mean_rows` by more than 20, `mean_steps` by more than
  500, or `mean_scanned` at all. The counts repeat exactly, and the cheapest walk of the 1,000
  facts is about 3,000 steps. `mean_bytesWritten` is reported and not gated.

So most changes to a query move a count past its allowance. When that is intended, or an operation
is new, run `node benchmarks/scale/gate.mjs --record` and commit the file. It also prints what fell
below the record; record that too, or the old number stays allowed.

Not caught: a `count(*)` with no `WHERE` clause is a single step whatever the table holds, and work
done in JavaScript on rows already read is not counted. Not gated: operations recorded as
`not_available`, which the last line names, and `adoption`, which needs data from an older build
that the gate does not have.

`node --test benchmarks/scale/gate.test.mjs` plants faults in a copy of `dist/` and checks that
they are caught.

## Fingerprints and what `compare.mjs` flags

A fixed query set records ids in order and a digest of the returned text, including the formatted
prompt: search (hit, rare term, no hit), `getContext`, `captureSnapshot`, `getContextAt` and
`getFactsAt`. The `after_*` entries read, write (`learnFact`, `processTurn`, compaction or
maintenance) and read again in the same process. Each entry runs on a fresh copy.

With `--fail-on-changed` the exit code is 1 when any of these is flagged:

- an answer is `CHANGED` or `LOST`;
- the work differs: tokens, result counts or extracted facts over the samples both runs took, or
  the maintenance report;
- an operation that was measured now fails, or fails more often. Its timing is shown with the
  failure count and no speed ratio.

A flag is not automatically a regression: a fixed correctness bug changes answers too.

## Recorded baseline: `results/baseline-5.1.0.json`

Taken from the build of HEAD 3e54869 on an 8-core machine that other agents were loading heavily.
One-minute load average, from the `load` field of each operation:

| entries | load |
|---|---|
| 1,000, all operations | 42 to 68 |
| 100,000 `search_*`, `learn_fact`, `compaction`, `maintenance`, temporal reads | 26 to 61 |
| 100,000 `cold_start`, `get_context`, `process_turn` | 46 to 114 |
| 1,000,000 | 7 to 12 |

So the timings are indicative only, and **ratios between sizes are not meaningful**: each size ran
under a different load. The same build rerun at load 7 to 23 was 1.7 to 1.8 times faster at the
100,000 p50 for `get_context` and `search_*` than the recorded figures at load 49 to 111. Earlier
reruns showed p95 differing by 3 times. Claim a speed-up only from a before and after pair run back
to back on an idle machine. Tokens, result counts and answers did repeat exactly across reruns.

- Context costs 930 tokens at 1,000 facts and 1,141 at 100,000 (mean of `get_context`).
- The 100,000 `cold_start`, `get_context` and `process_turn` entries come from a second run with a
  240 s budget (see the entry's `run`).
- At 100,000, `maintenance` fails with `too many SQL variables`, and `facts_at_mid`,
  `context_at_mid` and `snapshot` fail on the 5,000-event replay limit. These are failures
  of 5.1.0, recorded as such, and later versions have neither limit; 7 of the 32 fingerprints are unanswered for the same reasons.
- The 1,000,000 run had a 1,780 s deadline, 60 s sample limit and 20 s budget, and generation took
  24 minutes of it. `search_hit` (1 sample), `search_rare` (3), `search_miss` (1) and `learn_fact`
  completed; `cold_start`, `get_context` and `process_turn` timed out; the rest are `not_run`,
  including **all 1,000,000 fingerprints**. To get them, run `--ops fingerprint` with no deadline
  and a long `--sample-limit`.
- `process_turn` at 100,000 is bimodal (under 0.1 s, or several seconds when the turn compacts), so
  its percentiles depend on the sample count. Compare runs with equal `n`.
- The mean and per-section token rows of `compare.mjs` average each run's own samples. The
  "work done and returned" table compares the samples both runs took, and is what gets flagged.
