# Experience Compiler

An agent's decisions and their outcomes go in. At most 2,048 tokens of plain text
come out, which a different agent with an empty memory can act on.

```text
# Lessons from experience. The first line whose conditions all hold decides.
# If no line matches, nothing was learned: use your own judgment. "?" = weak evidence.
day=friday service=billing -> wait
service=billing -> deploy
region=north tier=free -> escalate ?
```

**Status: experimental.** It does its main job in invented worlds: a program that reads only
the 2,048 tokens keeps about 98% of the advantage of the best reader of all 100,000
decisions. It does not beat that reader. Two of six pre-registered hypotheses failed in the
final run. Whether paid language models inherit as well has not been measured; an informal
check with Claude Sonnet is encouraging. See [Results](#results) and
[What it cannot do](#what-it-cannot-do).

## Use it

From the command line. Everything is a plain file; there is no server or database.

```bash
npx memory-layer experience record --log ana.jsonl --decision '{"id":"ana-1","source":"ana/2026-03-10","at":1773133200000,"situation":{"service":"billing","day":"friday"},"action":"deploy","outcome":0,"correction":"wait"}'
npx memory-layer experience compile --log ana.jsonl --out lessons.txt
npx memory-layer experience decide --from lessons.txt --situation '{"service":"billing","day":"friday"}'
npx memory-layer experience explain --from lessons.txt
npx memory-layer experience revoke --log ana.jsonl --out lessons.txt --source ana/2026-03-10 --reason "monitoring was broken"
```

Repeat `record` for every decision. A lesson needs about ten that agree, so after the single
one above `compile` writes an empty file and says so.

`npx memory-layer experience --help` lists the rest: `dream`, `sources`, `merge` and
`trim`.

A log whose last line was cut off while being written still opens. Commands name the line
they left out, and those that write a log, that one or another from it, wait until you have
completed or deleted the line. Read it: if it was a revocation, its source counts until the
line is whole again.

From code:

```ts
import { compileExperience, createExperienceLedger, readExperience } from 'ai-memory-layer/experience';

const ledger = createExperienceLedger();
ledger.observe(decisions);
const { artifact, provenance } = compileExperience(ledger.lived(), { revocations: ledger.revocations() });

// Anywhere else, with nothing but the text:
readExperience(artifact.text).decide({ service: 'billing', day: 'friday' });
```

A host that reads a log with `parseExperienceLedger` should check `ledger.cutLine` before
writing `toJSONL()` back, which would drop the cut line for good.

Give a language model `artifact.text` in its system prompt. Keep `provenance` for people:
it holds the evidence, the counterexamples and the names of your sources, and is not meant
for the model or for anyone outside.

**Before sharing lessons**, compile with `minSources: 2` or more (`--min-sources 2`). Every
lesson then has to have worked for that many sources, which keeps out words only one of them
used and claims only one of them makes. The default keeps both.

A decision told under two source names, with the same situation, action, outcome and `at`,
then counts once and vouches for neither, since nothing says who lived it. So copying a log
under another name, whole or in part, does not make two sources of one. Two sources that
record `at` coarsely, as a day number say, can lose a lesson they both lived: record it
finely. `compile` says how many decisions were told twice. Lessons already inherited carry no
decisions to compare, so compile with it at the origin.

## Primitives

| Primitive | Meaning |
| --- | --- |
| `observe` | Append one lived decision: situation, action, outcome, optional correction, source. |
| `compile` | Pure function from lived evidence to an artifact plus a provenance sidecar. |
| `decide` | Pure function from artifact text and a situation to an action, or silence. |
| `merge` | Set union keyed by decision. Hearing the same evidence twice counts once. |
| `revoke` | Tombstone a source. Compiling again must equal never having observed it. |
| `refile` | File a decision under what was really so. Added to the log; what was believed then stays in it. |

Two rules hold everywhere:

1. **Dreams are not evidence.** Dreamed situations have their own type. The
   ledger rejects them. A dream can raise a question about a lesson; only lived
   decisions can answer it.
2. **Repetition is not evidence.** Support is counted per lived decision and
   source, never per agent or generation that passed a lesson on.

## How it works

Each decision has a fixed worth: how much better than guessing its action did, counted up
when that action was rarely tried and down when it is old. A set of lessons is worth the
total of the decisions that agree with its advice. The compiler adds the lesson that raises
that total most per token, at the priority where it adds most, and only when the gain is
larger than chance would explain. When the budget is full it swaps weak lessons for better
ones, and it merges fragments of one rule into that rule. Outcomes from before a lesson
stopped holding are set aside. Room left over goes to likely but unproven lessons, marked `?`.

When several conditions explain the same outcomes equally well, the lesson uses the one that
claims least. When nothing matches, the artifact is silent rather than guessing. A lesson is
marked `?` while it rests on fewer than 30 cases.

An heir compiles its own decisions on top of what it inherited. An inherited lesson starts
with a small credit in proportion to its record, at most ten successes, and lived outcomes
have to beat that credit to replace it. A lesson whose record turns bad is dropped, even
when each generation saw only a few of its failures. The provenance carries that record from
heir to heir, with the ids of the decisions counted, so that new cases add up and cases heard
again do not. An heir that is given only the text cannot tell its own agents what already
failed, so in a chain that drops the provenance every time, a rarely tested falsehood lives on.

**Revoking.** Where the decisions are kept, revoking a source and compiling again is exact:
the artifact is byte for byte what it would have been without that source. An heir that holds
only lessons can remove what rested on the source, but cannot bring back what the source had
suppressed, so its result is *not* the same as never having inherited it. To make a chain of
heirs exact, revoke at the origin and let each heir compile again from the corrected lessons.

## Pre-registration

Written before any benchmark number existed. The benchmark records the SHA-256
of this section, so a later edit to it is visible in the results.

<!-- prereg:start -->

**Seeds.** Worlds 1-5 are for development. Worlds 1001-1012 are the final
evaluation and are run once the compiler is frozen. If the compiler changes
after that, the results must say so and use new seeds.

**World.** Invented words for every attribute, value and action, so nothing can
be known from training data. Six actions, one correct per situation. Rules
have exceptions, and exceptions have exceptions. Outcomes are noisy. One
irrelevant attribute tracks a relevant one during the career and stops doing so
at test time. Some rules reverse partway through the career. Three whole problem
families never appear in the career.

**Career.** 100,000 decisions made by a learner that starts ignorant and is
sometimes corrected. The compiler sees only what that learner saw: never the
rules, the test situations or the held-out families.

**Agents.**

- A: nothing.
- B: vector retrieval, 2,048 tokens of past episodes.
- C: the strongest full-history reader, taken as the best of memory-layer's
  own retrieval with 16,384 tokens, relevance-weighted nearest neighbours over
  every record, an additive model and a tree ensemble trained on every record,
  and this compiler with no token limit. "Best" is chosen per world on the test
  score, which favours C.
- D and E: compiled artifact at 2,048 and 512 tokens.
- F: artifact compiled from a different kind of learner's career.
- G: artifact after 100 generations.

D to G receive artifact text only. The reader parses that text and has no other
input.

**Primary measure.** Retention = (D - A) / (C - A) on unseen situations, pooling
unseen combinations in known families with the held-out families. The interval is
a 95% bootstrap over worlds.

| Hypothesis | Passes when |
| --- | --- |
| H1 Inheritance | Lower bound of D's retention is at least 0.95 |
| H2 Less baggage | Lower bound of D - C is above 0 |
| H3 Revocation | Artifact after revoking equals an artifact compiled without the source, in every world |
| H4 Lineage | Mean score over generations 91-100 is at least that of generations 1-10, and above a lineage that inherits nothing |
| H5 No false credibility | A planted misconception is gone within 5 generations without revocation, and in the same generation with it |
| H6 No harm | In a world with an unrelated vocabulary, D scores no more than 0.02 below A |

H1 and H2 are judged against the best reader of any kind. The same comparison
against conventional readers only, leaving out the unlimited compiler, is
reported beside it.

**Limits to report whatever the outcome.** Retention as the number of true rules
grows past what 2,048 tokens can hold, and in worlds whose rules are weighted
sums, which this compiler's lesson format cannot express exactly.

**Real models.** The readers above are programs, so they cannot show that one
language model inherits from another. A second benchmark gives the same artifact
text and situations to real models from two providers, with agents A to F. It uses
worlds 1001 onward and the same primary measure, with a 95% bootstrap over
situations. Agent C is the larger-budget retrieval that fits in a prompt.

| Hypothesis | Passes when |
| --- | --- |
| R1 Models inherit | For each model, lower bound of D's retention is at least 0.95 |
| R2 Small beats teacher | A small model with D scores above a large model with nothing |
| R3 No harm | In an unrelated world, D scores no more than 0.05 below A |

**Spending.** At most $100 per provider, enforced before each call.

**Amendments, all made before any world from 1001 on was run.** Agent C gained
the unlimited compiler, the additive model and a much stronger tree ensemble,
after a development check showed the first ensemble was poorly configured and
flattered the artifact. The real-model section was added when spending was
approved. No pass mark was changed.

<!-- prereg:end -->

## Two runs

The first compiler was frozen and run once on worlds 1001-1012, as registered. While it ran,
an independent reviewer and a first-time user went looking for faults and found real ones.
Passing a weak lesson on removed its `?`. A narrow falsehood that failed every time it was
tried could survive 100 generations, because each generation gave it fresh credit; H5 did not
notice, since it only plants a broad one. A value starting with `->` made a whole artifact
unreadable. Revocations did not reach inherited lessons.

The repairs were attacked in turn, by that reviewer and by twelve more agents, each followed
by a skeptic who had to reproduce every finding. One repair could loop forever, and a
falsehood could still survive when the same source name came back in every generation. A
second look at those repairs found that good advice was not passed on where even the best
action works less than half the time. All of this was repaired before the second run, each
with a test that fails without the repair.

A changed compiler needs new seeds by the rule above, so everything was run again on worlds
2001-2012, with the same hypotheses and the same pass marks. Both runs are below and in
`evals/experience/results/`. No result was replaced by a rerun. Two lineages were replayed
with the same compiler to trace one sentence, as explained under the results. Development used
worlds 1-18, more than the five registered, all of them outside both final sets.

The ledger and `minSources` were repaired after both runs: merging carries revoked decisions,
a revocation needs a finite time, a cut last line no longer stops a log from opening, and with
`minSources` above 1 a decision told under two source names vouches for neither. The
registration asks for new seeds when the compiler changes, and none were run. The lessons of
the worlds compiled again with both versions are byte-identical.

## Results

<!-- results:start -->

### Hypotheses, repaired compiler, worlds 2001-2012

| Hypothesis | Needed | Measured | Result |
| --- | --- | --- | --- |
| H1 Inheritance | lower bound of retention at least 0.95 | 0.982 (0.966 to 0.995) | **Pass** |
| H2 Less baggage | lower bound of D - C above 0 | -0.0123 (-0.0223 to -0.0034) | **Fail** |
| H3 Revocation | identical in every world | 12 of 12 worlds | **Pass** |
| H4 Lineage | generations 91-100 at least 1-10, and above the orphan | 0.490 to 0.688; orphan 0.376 | **Pass** |
| H5 No false credibility | gone within 5 generations; at once when revoked | after at most 1; when revoked, at once and for good in 10 of 12 worlds | **Fail** |
| H6 No harm | at most 0.02 below nothing in an unrelated world | 0.0000 (0.0000 to 0.0000) | **Pass** |

Against conventional full-history readers only, leaving out this compiler without its limit: retention 0.998 (0.975 to 1.023), D - C -0.0012 (-0.0168 to 0.0151).

### Hypotheses, first compiler, worlds 1001-1012

| Hypothesis | Needed | Measured | Result |
| --- | --- | --- | --- |
| H1 Inheritance | lower bound of retention at least 0.95 | 0.992 (0.977 to 1.001) | **Pass** |
| H2 Less baggage | lower bound of D - C above 0 | -0.0054 (-0.0149 to 0.0008) | **Fail** |
| H3 Revocation | identical in every world | 12 of 12 worlds | **Pass** |
| H4 Lineage | generations 91-100 at least 1-10, and above the orphan | 0.452 to 0.562; orphan 0.356 | **Pass** |
| H5 No false credibility | gone within 5 generations; at once when revoked | after at most 2; when revoked, at once and for good in 12 of 12 worlds | **Pass** |
| H6 No harm | at most 0.02 below nothing in an unrelated world | 0.0000 (0.0000 to 0.0000) | **Pass** |

### Agents

| Agent | New situations | Unseen families | Mean | Retention |
| --- | --- | --- | --- | --- |
| A: nothing | 0.167 | 0.167 | 0.167 | - |
| B: vector retrieval, 2,048 tokens | 0.674 | 0.350 | 0.512 | 0.520 (0.475 to 0.570) |
| C: strongest full-history reader | 0.970 | 0.692 | 0.831 | - |
| D: compiled, 2,048 tokens | 0.961 | 0.677 | 0.819 | 0.982 (0.966 to 0.995) |
| E: compiled, 512 tokens | 0.808 | 0.497 | 0.653 | 0.732 (0.698 to 0.764) |
| F: compiled from another learner's career | 0.958 | 0.684 | 0.821 | 0.985 (0.955 to 1.008) |
| G: after 100 generations | 0.801 | 0.516 | 0.658 | 0.740 (0.693 to 0.784) |

### Readers of the whole history

| Reader | New situations | Unseen families | Best in |
| --- | --- | --- | --- |
| tree ensemble | 0.963 | 0.677 | 5 worlds |
| additive model | 0.701 | 0.397 | 0 worlds |
| weighted nearest neighbours | 0.745 | 0.434 | 0 worlds |
| this compiler, no limit | 0.963 | 0.680 | 7 worlds |
| memory-layer retrieval, 16,384 tokens | 0.739 | 0.389 | 0 worlds |

Vector and memory-layer retrieval answered 60 situations of each kind per world, every other reader 600.

### Where it struggles

| Agent | Exceptions to exceptions, unseen families | Reversed rules, unseen families | Value seen only on the bad day |
| --- | --- | --- | --- |
| D | 0.954 | 0.868 | 0.167 |
| E | 0.508 | 0.590 | 0.807 |
| F | 0.940 | 0.883 | 0.162 |
| G | 0.628 | 0.698 | 0.165 |
| D after revoking the bad day | 0.950 | 0.876 | 0.961 |
| Tree ensemble | 0.836 | 0.766 | 0.825 |

Revoking one day in 1,000 changed 1.6% of advice elsewhere and reworded lessons: on average 12 of 85 went and 11 came.

Compiling 100,000 decisions took 30 s on average and recompiling after revocation 28 s, with several benchmarks sharing the machine. The artifact averaged 1691 tokens and 85 lessons.

### One hundred generations

| Lineage | 1-10 | 21-30 | 31 (falsehood planted at 30) | 32-41 | 91-100 |
| --- | --- | --- | --- | --- | --- |
| compiled: tests what it inherits | 0.490 | 0.624 | 0.594 | 0.619 | 0.688 |
| tradition: never questions it | 0.392 | 0.387 | 0.316 | 0.310 | 0.301 |
| orphan: inherits nothing | 0.347 | 0.370 | 0.333 | 0.378 | 0.376 |
| compiled, falsehood revoked | 0.490 | 0.624 | 0.629 | 0.643 | 0.689 |

### Ten agents who each saw part of the work

| Agent | Mean of both splits |
| --- | --- |
| One agent alone, average | 0.581 (0.564 to 0.598) |
| One agent alone, best of the ten | 0.663 (0.646 to 0.681) |
| Lessons handed from one to the next | 0.838 (0.827 to 0.849) |
| One compile over all their decisions | 0.831 (0.818 to 0.843) |

Hearing the same decisions again changed nothing in any world. A value seen once by one source never leaked. A client name used often by a single source leaked in 12 of 12 worlds by default and in 0 with `minSources: 2`.

### Which of 100,000 decisions matter

| Decisions kept | 100 | 317 | 1,000 | 3,000 | 10,000 |
| --- | --- | --- | --- | --- | --- |
| Corrected mistakes, newest first | 0.06 (0.02 to 0.09) | 0.26 (0.22 to 0.29) | 0.75 (0.70 to 0.79) | 1.01 (0.99 to 1.03) | 1.02 (1.00 to 1.04) |
| Most often retrieved | 0.07 (0.05 to 0.09) | 0.19 (0.14 to 0.23) | 0.36 (0.32 to 0.41) | 0.55 (0.50 to 0.59) | 0.71 (0.67 to 0.76) |
| Newest | 0.11 (0.07 to 0.17) | 0.33 (0.28 to 0.39) | 0.51 (0.44 to 0.57) | 0.73 (0.64 to 0.79) | 0.94 (0.93 to 0.95) |
| Random | 0.09 (0.06 to 0.12) | 0.33 (0.27 to 0.38) | 0.49 (0.44 to 0.54) | 0.70 (0.66 to 0.74) | 0.90 (0.87 to 0.92) |

Share of the full career's advantage that survives when the compiler sees only the decisions kept.

### A newcomer after the rules changed

| Decisions lived | 0 | 250 | 500 | 1000 | 2000 | 4000 |
| --- | --- | --- | --- | --- | --- | --- |
| Heir, all situations | 0.911 | 0.911 | 0.914 | 0.919 | 0.924 | 0.936 |
| Orphan, all situations | 0.167 | 0.317 | 0.485 | 0.621 | 0.761 | 0.847 |
| Heir, where a rule changed | 0.017 | 0.017 | 0.054 | 0.126 | 0.192 | 0.419 |
| Orphan, where a rule changed | 0.167 | 0.181 | 0.302 | 0.327 | 0.559 | 0.700 |

| Per 100 decisions | Heir | Orphan |
| --- | --- | --- |
| Mistakes | 16.0 (14.7 to 17.3) | 49.4 (48.6 to 50.0) |
| Mistakes the veteran had been corrected on | 11.0 (10.1 to 11.8) | 45.6 (44.8 to 46.4) |

| Calibration | Gap between claimed and actual success | Firm lessons right | "?" lessons right | Silent |
| --- | --- | --- | --- | --- |
| New situations | 0.013 (0.009 to 0.016) | 0.962 | 0.872 | 0.0% |
| Unseen families | 0.236 (0.220 to 0.253) | 0.677 | 0.631 | 0.0% |

### Beyond what 2,048 tokens can hold

| World | D | C | Best conventional reader | Retention | Retention against conventional |
| --- | --- | --- | --- | --- | --- |
| 40 rules (12 worlds) | 0.819 | 0.831 | 0.820 | 0.982 (0.966 to 0.995) | 0.998 (0.975 to 1.023) |
| 100 rules (4 worlds) | 0.736 | 0.758 | 0.748 | 0.962 (0.950 to 0.980) | 0.979 (0.953 to 1.008) |
| 250 rules (4 worlds) | 0.633 | 0.695 | 0.695 | 0.883 (0.850 to 0.913) | 0.883 (0.850 to 0.913) |
| weighted sums, no rules (4 worlds) | 0.699 | 0.955 | 0.955 | 0.674 (0.639 to 0.710) | 0.674 (0.639 to 0.710) |

Every table except the first compiler's comes from one compiler, SHA-256 `63d816c16bbe3365`. **The compiler in this repository has changed since**. The pre-registration is unchanged since they ran.

<!-- results:end -->

## What the results mean

**The main claim holds.** Lessons of at most 2,048 tokens kept 98% of the advantage of the best
full-history reader, and at least 95% within the margin of error, in both runs. An agent
compiled from a different learner's career did equally well. With 512 tokens it is 73%.

**Beating the full history failed,** in both runs. Against either strong reader alone the
lessons are level: -0.001 (-0.017 to 0.015) against the tree ensemble and -0.003 (-0.012 to
0.002) against this compiler without a limit. The gap of -0.012 appears because agent C is the
better of the two in each world, chosen on the test itself. That rule was set in advance, so
the result stands as a failure. The idea behind the hypothesis, that a career holds harmful
baggage which compiling removes, found no support. The lessons did do better than the tree
ensemble on exceptions and reversed rules, and far worse on what only one bad day had taught.

**A falsehood goes, but its sentence can come back.** The planted falsehood was gone after one
generation without help, and at once when its source was revoked. In 2 of 12 worlds the same
sentence later returned, marked `?`, and stayed. It did not rest on the revoked source: real
decisions had taught it, as a weak guess where no better lesson spoke, although it was right in
only 7 to 20% of the situations it names. The registered test counts that as a failure, so H5
fails. Revoking a source removes what it taught. It does not forbid the sentence. The trace is
in `results/lineage-relearned.json`.

**About 3% of the decisions carry the career.** For 95% of the advantage it takes between 1,000
and 3,000 of 100,000 decisions, chosen as the newest corrected mistakes. 317 decisions keep a
quarter. How often a decision was retrieved is a poor guide: 3,000 chosen that way keep 55%,
less than 3,000 random ones.

**Two of the passes prove little.** H3 follows from compiling being a pure function of the
decisions, so it could only fail through a programming error. H6 cannot fail as long as the
reader stays silent when no condition matches, and in a world of unknown words none does.

**One language model, informally.** Twelve Claude Sonnet agents each answered 40 questions
about one of six further invented worlds. Those given the lessons got 201 of 240 right, those
given nothing 35, and the program that reads the lessons 203. On 238 questions Sonnet chose
what the program chose. This is one reply per agent from one model, not the registered
benchmark, and it had no retrieval or teacher to compare with. Answers are in
`results/sonnet-heirs.json`.

**The limits are real.** With 100 rules instead of 40 the lessons still keep 96%, with 250 rules
88%: the budget is full and the rest does not fit. Where the right action follows from a
weighted sum of many facts, and not from rules, they keep 67%, and a plain additive model gets
96% right against 70%. Each of these was measured on four worlds only.

**The strongest alternative** is a tree ensemble trained on the whole career, if the history can
be kept and a program makes the decision. It scores the same here and better with 250 rules. It
cannot be put in a prompt, handed over as text, read by a person or corrected one lesson at a
time. If none of those matter to you, use it instead. If the facts simply add up, use an
additive model.

## What it cannot do

- **Say "don't".** A lesson names the action to take. If the only action ever tried in some
  circumstance failed, there is nothing better to write there and a broader lesson may still
  cover it. `compile` warns about this and asks for a correction.
- **Read free text.** Decisions have to be described by named facts. Nothing here turns
  conversations into facts, and nothing reads what the memory manager stores.
- **Notice a changed world by itself.** Where a rule has changed since the lessons were
  written, an heir does worse than a beginner until it has lived enough to overrule them.
- **Know what it does not know.** In a kind of problem nobody has met, general lessons still
  speak, and with more confidence than they deserve.
- **Hold on to advice that often fails.** Where even the best action works only 30 to 40% of the
  time, an heir with few decisions of its own may take ordinary bad luck for a change and drop
  the lesson. In a reviewer's check with four actions, 18 of 35 such lessons were left after 20
  generations. With six actions and 80% success, all 40 were.
- **Weigh very uneven sources.** Known fault: when one source with many cases succeeded almost
  every time and several others rarely, an heir can lose the lesson although it is still far
  better than guessing. It was found after the final run and left in, so that the compiler here
  is the one that was measured.
- **Protect one busy source by default.** What a single source repeats often enough becomes a
  lesson, names included. Use `minSources: 2` before sharing.
- **Judge an action against the right alternatives.** "Better than guessing" means one over the
  number of actions in the whole log, so unrelated actions lower the bar. Set `guessValue`, or
  keep unrelated kinds of decision in separate logs.

## Reproduce

```bash
npm ci
npm run experience:demo   # the ten steps, about two minutes
npm run eval:experience   # every benchmark on three development worlds, summaries only
```

To rebuild the tables above, build and run each final benchmark into its result file:

```bash
npm run build
cd evals/experience
for name in amnesia lineage sharing memory-value newcomer; do
  node $name.mjs --worlds 2001-2012 --jobs 4 --out results/$name.json
done
node amnesia.mjs --worlds 2101-2104 --skip-retrieval --rules 100 --out results/stress-100-rules.json
node amnesia.mjs --worlds 2101-2104 --skip-retrieval --rules 250 --out results/stress-250-rules.json
node amnesia.mjs --worlds 2101-2104 --skip-retrieval --kind additive --out results/stress-additive.json
node report.mjs           # --check only compares
```

## Resume here

**State on 2026-12-23.** Everything above is built and tested, and released in 5.1.0 as
experimental.

**Open: the real-model benchmark.** `real-models.mjs` is written and has never run: on that day
the Anthropic key was refused (401) and the OpenAI account had no credit (429). Nothing was
spent. With working accounts:

```bash
node evals/experience/real-models.mjs --models claude-haiku-5-5,claude-opus-5-6,gpt-6-luna,gpt-6.3-astra --worlds 2001-2003 --dry-run
```

shows the number of calls and their highest cost; without `--dry-run` it runs them. The approved
limit is $100 per provider. `results/spend.jsonl` holds the running total: never delete it, and
make paid calls from one checkout only. Check the prices in `models.mjs` first.

**If the compiler changes again,** the final worlds 1001-1012, 2001-2012 and 2101-2104 are used
up. Say so in "Two runs" and take new seeds.
