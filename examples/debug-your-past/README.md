# Debug your past

Three years in the memory of five agents. In the first month one person says one sentence that is
not so. Agents quote it, copy it into a handbook, a playbook and a work item, and draw more than
2,000 conclusions from it. Three years later one of them makes a decision because of it, and a
greenhouse is flooded.

The demo starts from the bad decision. It finds the sentence, who said it and when, tries the
correction on a branch of memory, corrects that one sentence, and compares what is left with a twin:
the same three years, step for step, in which nobody said it.

```sh
npm run build
node examples/debug-your-past/run.mjs
```

It needs no key, no network and no database, and takes about a minute on SQLite. On Postgres it takes
two to three times as long. `--small` takes a few seconds. It exits 1 when one of its checks is
missed, among them:

- a claim comes back that had been corrected
- something is written to the real memory while a branch of it is looked at
- the correction takes something true with it
- memory differs from that of the twin

## Do not take its word for it

| Option | |
|---|---|
| `--seed n` | another life: other dates, halls and valve types, and another hall is flooded |
| `--hall n` | what is decided for this hall after the correction |
| `--valve n` | why this valve was thought to need no visit |
| `--question "..."` | your own words, asked on the night of the flood and again after the correction |
| `--sabotage` | makes one fallen conclusion stand again, by SQL. The run has to find it and exit 1 |
| `--keep folder` | leaves the databases, the text and `evidence.json`: every check, report and prompt |
| `--store memory` or `postgres` | the same story on another store. Postgres takes `--url`, and uses schemas of its own, `demo_*`, that it drops. It leaves the extension `vector` |
| `--old dist` | lives the same life on a build of version 5.1.0, for any seed. Not with Postgres |

With `--keep folder` the comparison with the twin can be made by hand. `corrected.db` is the memory
right after the correction, and the only line that differs is the new sentence:

```sh
all="SELECT system_id, fact FROM knowledge_memory
  WHERE retired_at IS NULL AND superseded_by_id IS NULL ORDER BY 1, 2"
diff <(sqlite3 folder/corrected.db "$all") <(sqlite3 folder/twin.db "$all")
```

## What is not real, and what it does not show

- The clock is simulated. The library has no option for that, so the demo replaces `Date`.
- The rule that decides is a few lines of code and not a model. With a model there would be nothing
  to replay exactly. Step 13 shows what memory says about a rule that tosses a coin.
- The conclusions do not cause the bad decision. The sentence does. They are what else it reached.
- The question decides what is found. "Power cut in hall 87: do its valves need a visit?" does not
  bring back the sentence in the large life, so by luck somebody is sent. Try it with `--question`.
- The three years pass without maintenance. Step 11 runs it once, a month after the correction.
- One life is an example. The proofs over many are in `evals/causality` for steps 3 to 6 and 13, in
  `evals/infection` for steps 8 to 11, and in the laws of `src/__tests__` for branches and replay.

## The numbers at the end

What is missed comes first, then what is worse than in 5.1.0, then what is met. The verdicts are
computed, and a time from a busy machine gets none. Rows with a letter are read from the files of the
last full measurement, and a file that is not there is reported as not measured:

| File | Written by |
|---|---|
| `benchmarks/scale/results/final.json`, `final-5.1.0.json` | `benchmarks/scale/run.mjs --out` |
| `benchmarks/scale/results/final-postgres.json`, `final-5.1.0-postgres.json` | `benchmarks/scale/postgres.mjs`, in the form of the two above, with `commonWords` as an operation |
| `evals/agent-life/results/hold-out.json` | by hand, scores only: `{ date, commit, seeds, systems: { now, "5.1.0" } }`, each with `right`, `wrong` and `tokens` |
| `evals/infection/results/final-sqlite.json`, `final-attack.json` | `evals/infection/run.mjs --out` |
| `evals/causality/results/final.json` | `evals/causality/run.mjs`: `{ date, commit, cases, wronglyDemonstrated }` |

The life on 5.1.0 is recorded in `recorded/5.1.0.json` for the default seed, on SQLite. Its figures
are marked on the screen, and its file is not compared with that of another store. When the plan in
`world.mjs` changes, record it again:

```sh
mkdir -p /tmp/old
git archive 3e54869 | tar -x -C /tmp/old && ln -s "$PWD/node_modules" /tmp/old && (cd /tmp/old && npx tsc)
node examples/debug-your-past/run.mjs --old /tmp/old/dist --record
```
