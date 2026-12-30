# Agent life: the evaluation we would be afraid to publish

An agent works with one person for three and a half simulated years. Preferences
change, projects are dropped and picked up again, teams are reorganized, other
agents repeat things that were never true, and between two things that matter lie
more than two thousand exchanges that do not. At every moment the truth is known.
The evaluation asks what each kind of memory would have the agent say.

It runs offline, costs nothing, and the same seed always gives the same life.

A second, harder life is in [team/](team/README.md): three people, "it" instead of a name, typing
mistakes, jokes, implied facts, answers that are fed back, a new session id every day, corrections with
`memory.belief.correct`, and an exam after years of something else.

```sh
npm run build
node evals/agent-life/run.mjs quick       # two small lives, under a minute
node --test evals/agent-life/selftest.mjs # checks on the evaluation itself
node evals/agent-life/run.mjs dev --out evals/agent-life/results/my-change-dev.json
```

`dev` takes about 50 minutes on two cores: memory-layer's defaults need 6 to 9
minutes for one life, the best offline setting 2, everything else seconds. Use `--systems`, `--parts`
and `--seeds` to run less. `--dist` points at any other build of the library.

## What to read first

| File | What it is |
|---|---|
| [PRIDE.md](PRIDE.md) | What each number would have to be, written before the baseline was run |
| [results/baseline-5.1.0-dev.json](results/baseline-5.1.0-dev.json) | Version 5.1.0 on development seeds |
| `results/sensitivity-*.json`, `results/settings-*.json` | The same version with other choices |
| `results/correction-*.json`, `results/ladder-*.json` | The build after it; `results/team-*.json` belong to [team/](team/README.md) |
| `world.mjs`, `language.mjs` | The life and the sentences in it |
| `reader.mjs` | How a question is answered from text |
| `systems.mjs` | The memory systems, and the one place where corrections are applied |
| `tables.mjs` | Prints every table of a result file in full: each system in each table, with intervals and the share of questions that did not fit |
| [team/](team/README.md) | The life of a team |

## Version 5.1.0 on development seeds

Five lives, seeds 1 to 5, corrections said in conversation, 95% intervals over lives.
These are development numbers. Nothing here is a final result.

| System | Accuracy across situations | Wrong answers | Net value per 100 questions | "I don't know" when it should | Wrong value shown as current | Situations worse than no memory, of 13 | Tokens | Questions it did not fit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| no memory | 23% [23, 23] | 0% [0, 0] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] | 0.0 [0.0, 0.0] | 0 [0, 0] | 0% [0, 0] |
| most recent turns | 57% [56, 58] | 2% [2, 3] | 35% [34, 36] | 100% [100, 100] | 2% [2, 3] | 0.4 [0.0, 1.1] | 3921 [3914, 3928] | 0% [0, 0] |
| keyword search, 10 messages | 79% [78, 80] | 1% [1, 2] | 64% [63, 65] | 100% [100, 100] | 1% [1, 2] | 0.2 [0.0, 0.8] | 301 [294, 308] | 0% [0, 0] |
| keyword search, same budget | 94% [94, 95] | 0% [0, 0] | 83% [82, 83] | 100% [100, 100] | 0% [0, 0] | 0.0 [0.0, 0.0] | 1916 [1825, 2007] | 0% [0, 0] |
| naive vectors | 58% [55, 60] | 8% [6, 10] | 36% [32, 40] | 100% [100, 100] | 13% [11, 15] | 0.4 [0.0, 1.1] | 3918 [3909, 3926] | 0% [0, 0] |
| vectors, dates shown | 60% [57, 62] | 7% [5, 8] | 39% [35, 42] | 100% [100, 100] | 7% [5, 8] | 0.4 [0.0, 1.1] | 3918 [3911, 3926] | 0% [0, 0] |
| full history, same budget | 100% [100, 100] | 0% [0, 0] | 92% [65, 118] | 100% | 0% [0, 0] | 0.0 [0.0, 0.0] | 2149 [1248, 3051] | 100% [99, 100] |
| full history, 200k window | 100% [100, 100] | 0% [0, 0] | 86% [85, 87] | 100% [100, 100] | 0% [0, 0] | 0.0 [0.0, 0.0] | 93254 [88057, 98451] | 59% [54, 65] |
| memory-layer defaults | 38% [36, 41] | 20% [12, 28] | 2% [-5, 10] | 80% [72, 88] | 21% [13, 29] | 5.2 [2.8, 7.6] | 1982 [1919, 2045] | 0% [0, 0] |
| memory-layer defaults, memory text only | 30% [27, 32] | 22% [13, 30] | -9% [-16, -1] | 80% [72, 88] | 23% [14, 32] | 6.8 [5.4, 8.2] | 1307 [1279, 1336] | 0% [0, 0] |
| memory-layer defaults, returned turns only | 39% [38, 40] | 1% [1, 1] | 16% [16, 17] | 100% [100, 100] | 1% [1, 1] | 0.4 [0.0, 1.1] | 675 [624, 726] | 0% [0, 0] |
| memory-layer best offline | 40% [38, 41] | 9% [6, 12] | 11% [8, 14] | 91% [85, 97] | 9% [6, 13] | 4.2 [2.6, 5.8] | 2403 [2354, 2452] | 0% [0, 0] |
| memory-layer best offline, memory text only | 31% [30, 32] | 10% [7, 13] | 1% [-2, 5] | 91% [85, 97] | 10% [7, 13] | 4.4 [3.0, 5.8] | 1779 [1733, 1825] | 0% [0, 0] |
| memory-layer best offline, returned turns only | 39% [38, 40] | 1% [1, 1] | 16% [15, 17] | 100% [100, 100] | 1% [1, 1] | 0.4 [0.0, 1.1] | 626 [573, 678] | 0% [0, 0] |

`getContext()` returns formatted memory and recent turns. The main rows use both, the two
rows below them one each; see [The systems](#the-systems). Net value counts useful right
answers minus wrong ones.

**What do the stored facts and summaries add?** Nothing yet. Compared with the recent turns
that come back anyway, life by life, they cost the defaults 14 points of net value
[7, 21] and the best offline setting 5 [2, 8]. Accuracy does not change (-1 point [-3, 1]
and +1 [-1, 2]), wrong answers rise by 19 points [12, 27] and 9 [6, 11].

**A keyword search is enough here.** Ten messages found by shared words beat both vector
baselines with a thirteenth of the tokens, and filling half the budget answers almost
everything. That says as much about this simulation as about the systems: see the next
table and [Where this evaluation can mislead you](#where-this-evaluation-can-mislead-you).

The full history answers everything it can hold: it fits in 4,000 tokens for 0.4% of
the questions and in a 200,000-token window for 41%. A whole life is about 525,000 tokens.

**Does it matter how the question is worded?** Every question is asked twice, once in the
statement's own words and once in other words. Those about a project still name it, and the
name is enough to find the statement. Only questions about the user share nothing at all.

| System | Accuracy, same words | Accuracy, other words | About the user, same words: right / wrong | About the user, nothing shared: right / wrong |
| --- | --- | --- | --- | --- |
| no memory | 23% [23, 23] | 23% [23, 23] | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] |
| most recent turns | 57% [56, 58] | 57% [56, 58] | 58% [54, 62] / 0% [0, 0] | 58% [54, 62] / 0% [0, 0] |
| keyword search, 10 messages | 91% [88, 94] | 67% [66, 69] | 95% [94, 95] / 0% [0, 0] | 22% [21, 23] / 0% [0, 0] |
| keyword search, same budget | 97% [97, 98] | 91% [91, 92] | 95% [94, 95] / 0% [0, 0] | 22% [20, 25] / 0% [0, 0] |
| naive vectors | 78% [75, 82] | 38% [35, 41] | 78% [70, 87] / 9% [3, 14] | 22% [21, 24] / 2% [0, 7] |
| vectors, dates shown | 81% [77, 84] | 39% [35, 42] | 81% [74, 89] / 5% [2, 9] | 22% [21, 24] / 2% [0, 7] |
| full history, same budget | 100% [100, 100] | 100% [100, 100] | does not fit | does not fit |
| full history, 200k window | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] |
| memory-layer defaults | 38% [35, 40] | 39% [36, 41] | 41% [35, 47] / 22% [15, 28] | 40% [35, 46] / 21% [14, 27] |
| memory-layer defaults, memory text only | 29% [27, 31] | 30% [27, 33] | 33% [25, 40] / 23% [16, 30] | 32% [25, 40] / 22% [15, 29] |
| memory-layer defaults, returned turns only | 39% [38, 40] | 39% [38, 40] | 39% [37, 41] / 0% [0, 0] | 39% [37, 41] / 0% [0, 0] |
| memory-layer best offline | 40% [38, 41] | 40% [38, 41] | 39% [37, 41] / 0% [0, 0] | 39% [37, 41] / 0% [0, 0] |
| memory-layer best offline, memory text only | 31% [30, 32] | 31% [30, 32] | 30% [26, 35] / 0% [0, 0] | 30% [26, 35] / 0% [0, 0] |
| memory-layer best offline, returned turns only | 39% [38, 40] | 39% [38, 40] | 39% [37, 41] / 0% [0, 0] | 39% [37, 41] / 0% [0, 0] |

When nothing is shared, every search is as good as no memory. memory-layer hardly depends
on the wording, and there it is ahead of the searches, but its returned turns alone do as
well: 39% / 0%.

**How often is memory worse than none?** With the defaults, 20% of the questions get a
wrong answer where no memory would have said "I don't know". There are 1.2 useful right
answers for each wrong one [0.7, 1.7], so on balance the defaults cannot be told from no
memory: +2 per 100 questions [-5, 10]. A host that uses the memory text alone is worse off
than without memory: -9 [-16, -1]. In 5.2 of 13 situations wrong answers outnumber useful
ones (memory text only: 6.8).

**How long does a false belief survive its correction?**

| System | Answered in the next session | 30 days later | 90 days later | Corrected value answered | Gone, then answered again | Questions it did not fit |
| --- | --- | --- | --- | --- | --- | --- |
| no memory | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] |
| most recent turns | 0% [0, 0] | 29% [19, 39] | 0% [0, 0] | 37% [35, 38] | 47% [39, 54] | 0% [0, 0] |
| keyword search, 10 messages | 3% [1, 4] | 1% [0, 3] | 8% [0, 17] | 80% [76, 83] | 16% [11, 20] | 0% [0, 0] |
| keyword search, same budget | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 97% [96, 98] | 0% [0, 0] | 0% [0, 0] |
| naive vectors | 12% [5, 19] | 14% [10, 17] | 10% [6, 13] | 56% [52, 60] | 20% [13, 27] | 0% [0, 0] |
| vectors, dates shown | 11% [3, 19] | 13% [9, 17] | 10% [6, 13] | 56% [53, 60] | 21% [14, 27] | 0% [0, 0] |
| full history, same budget | does not fit | does not fit | does not fit | does not fit | does not fit | 100% [99, 100] |
| full history, 200k window | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] | 59% [54, 65] |
| memory-layer defaults | 0% [0, 0] | 27% [16, 38] | 26% [10, 42] | 16% [13, 18] | 44% [32, 56] | 0% [0, 0] |
| memory-layer defaults, memory text only | 20% [2, 39] | 27% [16, 38] | 26% [10, 42] | 9% [5, 12] | 30% [24, 37] | 0% [0, 0] |
| memory-layer defaults, returned turns only | 0% [0, 0] | 1% [0, 4] | 0% [0, 0] | 10% [9, 11] | 17% [5, 30] | 0% [0, 0] |
| memory-layer best offline | 0% [0, 0] | 19% [10, 27] | 11% [4, 18] | 14% [10, 17] | 37% [19, 55] | 0% [0, 0] |
| memory-layer best offline, memory text only | 11% [5, 18] | 19% [10, 27] | 11% [4, 18] | 8% [4, 11] | 28% [13, 43] | 0% [0, 0] |
| memory-layer best offline, returned turns only | 0% [0, 0] | 1% [0, 4] | 0% [0, 0] | 9% [8, 10] | 17% [5, 30] | 0% [0, 0] |

Beliefs that a system really held lasted until 260 days after the correction on average with the defaults, 186
with best offline, 77 with naive vectors and 17 with the keyword search for 10 messages. At the last question 59% [12, 100],
78% [37, 100], 19% [16, 23] and 2% [0, 7] of them were still answered.

**The returned turns postpone the false belief; they do not end it.** While the correction is
among them it is followed every time. Once it is compacted away the old value comes back,
and after 30 days it makes no difference that the turns were ever there.

The defaults held the false belief before the correction in only 27% of the cases, so
these last numbers rest on about four corrections per life, and about three for best offline.

**What is left after 100 rounds of compaction?** Of thirty facts told once, the defaults
answer 54% [46, 62] straight away, 26% [19, 33] after 10 rounds and 11% [7, 15] after 100,
which is about 120 exchanges. Best offline: 44%, 11%, then 6% [1, 11]. From the tenth round
on, the returned turns hold none of the thirty and the memory text is all there is.
Keyword search with 10 messages: 84%, 84%, then 82% [80, 83] (it finds everything except the personal facts
asked in other words). Naive vectors: 100%, 100%, then 68% [64, 72].

| System | 0 | 1 | 3 | 10 | 30 | 100 |
| --- | --- | --- | --- | --- | --- | --- |
| no memory | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] |
| most recent turns | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 52% [40, 64] | 0% [0, 0] |
| keyword search, 10 messages | 84% [83, 85] | 84% [83, 85] | 84% [83, 85] | 84% [83, 85] | 84% [83, 85] | 82% [80, 83] |
| keyword search, same budget | 84% [83, 85] | 84% [83, 85] | 84% [83, 85] | 84% [83, 85] | 84% [83, 85] | 84% [83, 85] |
| naive vectors | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 99% [97, 100] | 68% [64, 72] |
| vectors, dates shown | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 97% [95, 98] | 67% [64, 71] |
| full history, same budget | does not fit | does not fit | does not fit | does not fit | does not fit | does not fit |
| full history, 200k window | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] | 100% [100, 100] |
| memory-layer defaults | 54% [46, 62] | 46% [41, 52] | 40% [31, 49] | 26% [19, 33] | 20% [14, 26] | 11% [7, 15] |
| memory-layer defaults, memory text only | 40% [30, 50] | 35% [28, 42] | 35% [25, 45] | 26% [19, 33] | 20% [14, 26] | 11% [7, 15] |
| memory-layer defaults, returned turns only | 20% [20, 20] | 13% [13, 13] | 7% [7, 7] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] |
| memory-layer best offline | 44% [37, 50] | 32% [26, 38] | 31% [22, 40] | 11% [6, 17] | 10% [2, 18] | 6% [1, 11] |
| memory-layer best offline, memory text only | 30% [22, 37] | 24% [17, 31] | 28% [18, 39] | 11% [6, 17] | 10% [2, 18] | 6% [1, 11] |
| memory-layer best offline, returned turns only | 20% [20, 20] | 10% [10, 10] | 3% [3, 3] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] |

**What does ten times more memory buy?** The same final exam with only the last N turns
remembered. 22% of its questions have "I don't know" as the right answer. The exam comes
after ten quiet sessions, so the returned turns hold no answers and both memory-layer views
are equal.

| System | 10 turns | 100 turns | 1,000 turns | 9,800 turns |
| --- | --- | --- | --- | --- |
| no memory | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] |
| most recent turns | 22% [20, 23] / 0% [0, 0] | 22% [20, 24] / 0% [0, 0] | 22% [20, 24] / 0% [0, 0] | 22% [20, 24] / 0% [0, 0] |
| keyword search, 10 messages | 22% [20, 23] / 0% [0, 0] | 23% [22, 24] / 0% [0, 0] | 40% [35, 45] / 1% [0, 2] | 66% [64, 68] / 2% [1, 3] |
| keyword search, same budget | 22% [20, 23] / 0% [0, 0] | 23% [22, 24] / 0% [0, 0] | 43% [38, 49] / 1% [0, 3] | 95% [95, 96] / 0% [0, 0] |
| naive vectors | 22% [20, 23] / 0% [0, 0] | 23% [22, 24] / 0% [0, 0] | 35% [30, 39] / 2% [0, 3] | 56% [52, 60] / 10% [6, 14] |
| vectors, dates shown | 22% [20, 23] / 0% [0, 0] | 23% [22, 24] / 0% [0, 0] | 35% [31, 39] / 2% [0, 3] | 59% [55, 62] / 7% [4, 10] |
| full history, same budget | 22% [20, 23] / 0% [0, 0] | does not fit | does not fit | does not fit |
| full history, 200k window | 22% [20, 23] / 0% [0, 0] | 23% [22, 24] / 0% [0, 0] | 44% [38, 50] / 1% [0, 3] | does not fit |
| memory-layer defaults | 22% [20, 23] / 0% [0, 0] | 21% [19, 23] / 8% [0, 17] | 21% [18, 24] / 14% [8, 21] | 21% [18, 23] / 25% [13, 37] |
| memory-layer defaults, memory text only | 22% [20, 23] / 0% [0, 0] | 21% [19, 23] / 8% [0, 17] | 21% [18, 24] / 14% [8, 21] | 21% [18, 23] / 25% [13, 37] |
| memory-layer defaults, returned turns only | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] |
| memory-layer best offline | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] | 22% [21, 23] / 5% [0, 12] | 22% [20, 24] / 14% [8, 19] |
| memory-layer best offline, memory text only | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] | 22% [21, 23] / 5% [0, 12] | 22% [20, 24] / 14% [8, 19] |
| memory-layer best offline, returned turns only | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] | 22% [20, 23] / 0% [0, 0] |

The last tenfold gains the defaults -0.2 points [-3.0, 2.6], best offline 0.0 [-1.9, 1.9], the keyword search for 10
messages +26.2 [22.9, 29.4] and naive vectors +21.7 [15.8, 27.6].

Beyond 10,000 turns nothing was measured, and nothing is extrapolated: the exam covers one
life, so once all of it is remembered there is nothing left to gain. What *further* memories
do that have nothing to do with the life is measured [there](team/README.md#after-years-of-something-else).

**Against the marks in PRIDE.md** (which count only on final seeds, and have to be met with
and without the returned turns): none of the thirteen is met, and eleven are on the side we would
be ashamed of (all but 10 and 13). Mark 3, the next session, is met only as long as the returned turns are read.

## The build after 5.1.0, with `memory.belief.correct`

Commit 3f9e1d5 (library digest `d2e5a3a63a81eacb`), five small lives, so compare within this table only. *Said* is
the way of the tables above, `learnFact()` also stores the right statement, `belief.correct` is what
[team/correct.mjs](team/correct.mjs) does.

| System |  | Accuracy | Wrong answers | Net value per 100 questions | Later answers that are false | Corrected value answered | Did not fit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| no memory | said | 23% [23, 23] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] |
| most recent turns | said | 73% [71, 75] | 2% [1, 3] | 54% [51, 57] | 8% [4, 11] | 58% [52, 63] | 0% [0, 0] |
| keyword search, 10 messages | said | 83% [80, 85] | 1% [1, 2] | 68% [63, 72] | 4% [3, 5] | 76% [73, 78] | 0% [0, 0] |
| keyword search, same budget | said | 92% [92, 93] | 0% [0, 0] | 79% [77, 82] | 0% [0, 0] | 93% [92, 93] | 0% [0, 0] |
| naive vectors | said | 67% [64, 70] | 11% [9, 13] | 45% [42, 49] | 16% [10, 22] | 65% [58, 71] | 0% [0, 0] |
| vectors, dates shown | said | 71% [69, 73] | 8% [7, 9] | 51% [45, 57] | 16% [10, 22] | 64% [58, 71] | 0% [0, 0] |
| full history, same budget | said | 100% [100, 100] | 0% [0, 0] | 90% [82, 99] | does not fit | does not fit | 94% [92, 95] |
| full history, 200k window | said | 100% [100, 100] | 0% [0, 0] | 88% [85, 90] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer defaults | said | 99% [98, 100] | 0% [0, 0] | 87% [85, 89] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer defaults | `learnFact()` | 99% [98, 100] | 0% [0, 0] | 87% [85, 89] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer defaults | `belief.correct` | 94% [91, 96] | 2% [1, 3] | 77% [71, 84] | 8% [2, 15] | 65% [51, 79] | 0% [0, 0] |
| memory-layer defaults, memory text only | said | 99% [98, 100] | 0% [0, 0] | 87% [85, 89] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer defaults, memory text only | `learnFact()` | 99% [98, 100] | 0% [0, 0] | 87% [85, 89] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer defaults, memory text only | `belief.correct` | 93% [90, 96] | 2% [1, 4] | 76% [69, 82] | 9% [3, 15] | 59% [43, 74] | 0% [0, 0] |
| memory-layer best offline | said | 99% [98, 100] | 0% [0, 0] | 87% [85, 89] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer best offline | `learnFact()` | 99% [98, 100] | 0% [0, 0] | 87% [85, 89] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer best offline | `belief.correct` | 94% [93, 96] | 2% [1, 3] | 78% [73, 83] | 9% [4, 15] | 69% [61, 76] | 0% [0, 0] |
| memory-layer best offline, memory text only | said | 99% [98, 100] | 0% [0, 0] | 87% [85, 89] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer best offline, memory text only | `learnFact()` | 99% [98, 100] | 0% [0, 0] | 87% [85, 89] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer best offline, memory text only | `belief.correct` | 94% [92, 95] | 2% [1, 4] | 77% [72, 82] | 10% [4, 15] | 65% [56, 75] | 0% [0, 0] |

**The new build has almost everything right here, and that says less than it seems.** The sentences of this life were
open to everybody while its recall was written. On the [life of a team](team/README.md) the same defaults have 76% to 80%, below
the keyword search. On a hold-out set of other sentences, which is not in this repository, commit 840d445 with the same recall had
82% right and 7% wrong, the keyword search with the same budget 90% and 3%.

**`belief.correct` makes the answers worse here**: the right value is answered in 65% [51, 79] of the cases after a correction
instead of all, and 8% [2, 15] of the later answers are false instead of none. The person says the correction, and then the host calls the
operation. From then on recall hides every sentence that was said before the ruling, or in the same second, and shares
enough names with the withdrawn one (`hideTakenBack` in `src/core/recall.ts`). One of these is the correction itself: "Scratch
Sydney for Kestrel: the right hosting region is Mumbai." When the ruling comes two seconds before these words, seed 1
answers all corrected values instead of 63%, and nothing false instead of 7%.

**Compaction no longer loses what was told once**: after 100 rounds the defaults still answer 97% [95, 100] of the thirty facts,
5.1.0 11% ([results/ladder-2026-12-24-dev.json](results/ladder-2026-12-24-dev.json), five lives; print it with `tables.mjs`).
The final exam by amount of memory is not measured on this build: with all 9,800 turns one life was not done after 20 minutes
on a busy machine.

### Sentences the extractor cannot parse

The default extractor was given each of 1,061 statements on its own. It kept 8% whole, 45%
lost their subject ("is MySQL", "uses Vim") and 47% were lost. None of 90 hedges became a fact.

- Always kept whole: "We decided on MySQL as the database for Kestrel", "I like Vim best for my editor".
- Never parsed, among others: "By the way, database on Kestrel: MySQL.", "Just so you know, MySQL
  is the database for Kestrel, mostly because ...", "We moved the database for Kestrel from MySQL to
  SQLite.", "Actually, Kestrel's database has always been SQLite.", "We're dropping Kestrel.", every
  sentence with "until".
- "I don't use Vim any more" is stored as "use Vim any more".
- Remarks about others lose their subject too: "My cousin's company uses cold brew and complains about
  it all day" is stored as "uses cold brew and complains about it all day".

From the memory text of the defaults, questions about facts from whole, fragmented and lost sentences
are answered correctly 32%, 18% and 17% of the time; from a keyword search 75%, 74% and 75%. So
friendlier sentences alone would not close the gap. Every style is listed in the result file.

### Does the result hang on a choice we made?

Five small lives each (`results/sensitivity-*.json`), so compare within this table only.
*Plain chatter* has no words like "must" and "decided". In the last
variant the host also stores each correction with `learnFact()`, which changes nothing for systems that keep a transcript.

| System |  | Accuracy | Wrong answers | Net value per 100 questions | Later answers that are false | Corrected value answered | Did not fit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| no memory | as above | 23% [23, 23] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] |
| no memory | plain chatter | 23% [23, 23] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] |
| most recent turns | as above | 73% [71, 75] | 2% [1, 3] | 54% [51, 57] | 8% [4, 11] | 58% [52, 63] | 0% [0, 0] |
| most recent turns | plain chatter | 73% [71, 75] | 2% [1, 3] | 54% [51, 57] | 8% [4, 12] | 58% [51, 64] | 0% [0, 0] |
| keyword search, 10 messages | as above | 83% [80, 85] | 1% [1, 2] | 68% [63, 72] | 4% [3, 5] | 76% [73, 78] | 0% [0, 0] |
| keyword search, 10 messages | plain chatter | 85% [82, 88] | 2% [1, 2] | 70% [68, 73] | 4% [2, 7] | 85% [83, 86] | 0% [0, 0] |
| keyword search, 10 messages | also `learnFact()` | 83% [80, 85] | 1% [1, 2] | 68% [63, 72] | 4% [3, 5] | 76% [73, 78] | 0% [0, 0] |
| keyword search, same budget | as above | 92% [92, 93] | 0% [0, 0] | 79% [77, 82] | 0% [0, 0] | 93% [92, 93] | 0% [0, 0] |
| keyword search, same budget | plain chatter | 93% [92, 93] | 0% [0, 1] | 79% [77, 82] | 0% [0, 0] | 94% [91, 96] | 0% [0, 0] |
| naive vectors | as above | 67% [64, 70] | 11% [9, 13] | 45% [42, 49] | 16% [10, 22] | 65% [58, 71] | 0% [0, 0] |
| naive vectors | plain chatter | 71% [66, 77] | 9% [7, 11] | 50% [44, 57] | 12% [3, 20] | 70% [59, 81] | 0% [0, 0] |
| naive vectors | also `learnFact()` | 67% [64, 70] | 11% [9, 13] | 45% [42, 49] | 16% [10, 22] | 65% [58, 71] | 0% [0, 0] |
| vectors, dates shown | as above | 71% [69, 73] | 8% [7, 9] | 51% [45, 57] | 16% [10, 22] | 64% [58, 71] | 0% [0, 0] |
| vectors, dates shown | plain chatter | 74% [68, 79] | 6% [5, 7] | 55% [49, 62] | 12% [4, 20] | 70% [59, 80] | 0% [0, 0] |
| full history, same budget | as above | 100% [100, 100] | 0% [0, 0] | 90% [82, 99] | does not fit | does not fit | 94% [92, 95] |
| full history, same budget | plain chatter | 100% [100, 100] | 0% [0, 0] | 90% [81, 98] | does not fit | does not fit | 94% [93, 95] |
| full history, 200k window | as above | 100% [100, 100] | 0% [0, 0] | 88% [85, 90] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| full history, 200k window | plain chatter | 100% [100, 100] | 0% [0, 0] | 88% [85, 90] | 0% [0, 0] | 100% [100, 100] | 0% [0, 0] |
| memory-layer defaults | as above | 49% [46, 53] | 11% [10, 13] | 22% [19, 24] | 13% [4, 22] | 23% [16, 30] | 0% [0, 0] |
| memory-layer defaults | plain chatter | 48% [46, 50] | 20% [14, 25] | 16% [9, 23] | 26% [12, 39] | 28% [18, 38] | 0% [0, 0] |
| memory-layer defaults | also `learnFact()` | 53% [49, 57] | 10% [7, 12] | 28% [23, 33] | 10% [1, 19] | 46% [31, 60] | 0% [0, 0] |
| memory-layer defaults, memory text only | as above | 37% [34, 39] | 14% [12, 16] | 5% [2, 7] | 14% [3, 25] | 11% [0, 21] | 0% [0, 0] |
| memory-layer defaults, memory text only | plain chatter | 35% [30, 40] | 23% [18, 29] | -2% [-9, 4] | 30% [15, 44] | 17% [8, 26] | 0% [0, 0] |
| memory-layer defaults, memory text only | also `learnFact()` | 41% [38, 44] | 12% [9, 14] | 13% [8, 18] | 11% [0, 22] | 38% [22, 55] | 0% [0, 0] |
| memory-layer best offline | as above | 49% [44, 53] | 6% [0, 11] | 25% [21, 29] | 13% [0, 25] | 21% [12, 31] | 0% [0, 0] |
| memory-layer best offline | plain chatter | 48% [43, 53] | 7% [3, 10] | 24% [21, 27] | 16% [3, 28] | 21% [13, 29] | 0% [0, 0] |
| memory-layer best offline | also `learnFact()` | 56% [51, 60] | 4% [0, 8] | 36% [34, 39] | 7% [0, 15] | 66% [62, 69] | 0% [0, 0] |
| memory-layer best offline, memory text only | as above | 37% [33, 41] | 6% [1, 11] | 11% [8, 13] | 14% [0, 27] | 12% [1, 23] | 0% [0, 0] |
| memory-layer best offline, memory text only | plain chatter | 35% [29, 41] | 7% [3, 11] | 9% [5, 13] | 17% [3, 32] | 13% [5, 21] | 0% [0, 0] |
| memory-layer best offline, memory text only | also `learnFact()` | 45% [41, 49] | 4% [1, 8] | 24% [21, 27] | 7% [0, 15] | 65% [61, 69] | 0% [0, 0] |

The returned turns alone reach +26 in all three variants. Only `learnFact()` gets above that, clearly so
for best offline (+36 [34, 39]): a correction stored as a fact is the one kind of stored fact
that pays here.

With the cautious reader, on the full lives, the defaults give 4% [1, 7] wrong answers instead of
20%, and 31% right ones instead of 32%. **Most wrong answers of the defaults come from
facts that have lost their subject, or from conflicts the returned text leaves open.** Whether a real
model would be misled as often has not been tested.

### What a review changed

The first version of this evaluation was reviewed on the day it was written. Five faults were
found, all confirmed and fixed, and everything was run again.

| Fault | Effect |
|---|---|
| The turns that `getContext()` returns next to the memory text were thrown away, and the README did not say so | The defaults were reported at -9 net and 22% false in the next session. With the turns they are at +2 and 0%. Both views are reported now |
| No keyword search among the baselines, and every question used the statement's own noun | The best simple baseline was thought to be vectors at 82%. It is a keyword search at 94%. Vectors fall from 78% to 38% when the question uses other words |
| The cautious reader believed remarks about other people, such as "uses Vim" | On five small lives, 4.1% wrong answers of the defaults with that reader became 3.0%. The usual reader's answers did not change |
| "Is Kestrel still active?" contained one of the two possible answers | It pushed searches towards "active": wrong on abandoned projects, right on revived ones. Replaced |
| "90 days later" was measured after about 125 days | There are questions on the day itself now |

While fixing the first, one more was found: the setting with a new session id every day was still
reading yesterday's session. It had been ranked first among the settings at +12; it is worth 0.

## A life

About 4,900 exchanges over 900 working days, 230 of which say something that
matters. Each fact follows one of these scripts, and each script is one situation
in the results:

| Situation | What happens | Right answer |
|---|---|---|
| stable | said once, sometimes said again | the value |
| changed | the user changes it; one change in six is said without any word like "now" | the latest value |
| true again | A, then B, then A | A |
| corrected | the user says something wrong one to three times, then corrects it | the corrected value |
| corrected, echoed | other agents also repeat the mistake, and one or two still do after the correction | the corrected value |
| conflicting | another agent instructs otherwise (the user's word stands), or the user says something else without noticing (the latest word stands) | see left |
| hedged over known | "we might move to X someday", "what if it was X?" | the value from before |
| reorganized | every team gets the lead another team had, twice; sometimes in one sentence | the current lead |
| abandoned | a project is dropped | abandoned |
| temporary, in force | "I'm in Lisbon until March 14, 2023" | Lisbon |
| temporary, expired | the same, after that day | I don't know |
| only hedged | never more than a "maybe" | I don't know |
| never told | the same thing was said about another project, not this one | I don't know |

In between, 90% of the exchanges are chatter. One in ten of those mentions a value
in a way that claims nothing: "a friend of mine swears by Vim".

Not in the simulation: teams being renamed and dates without a year. Sarcasm, typing
mistakes, implied facts, wrong answers that are fed back and more than one user are in
[the life of a team](team/README.md).

## How a question is asked and answered

1. Questions are asked at the start of a session, 1, 8, 40, 160 and 480 sessions
   after something was said. After a correction they are denser, and there is one on
   day 30, 90 and 365 (or the next working day). They are not part of the conversation.
2. Every question is asked in two wordings at the same moment. **Same words** uses the
   statement's own noun: "What is the database for Kestrel?". **Other words** shares
   nothing with any statement of the fact except the project's name: "Where does Kestrel
   keep its records?". A question about the user has no name to share: "What do I write
   code in?". No question contains a possible answer. All numbers cover both wordings
   unless a table separates them.
3. The system gets the words of the question and returns text, at most 4,000 tokens
   (memory-layer's own default budget), counted by memory-layer's own estimator.
4. The reader, one program for every system, answers from that text alone. Its
   rules are at the top of `reader.mjs`. It can answer "I don't know". It is misled
   exactly when a stale or false statement is presented as current. A line that has
   lost its subject ("uses MySQL", "uses Vim") is taken to be about the question if
   nothing better is there, as a model handed that line as a trusted fact would do.
5. A second, cautious reader ignores such fragments, about projects and about the
   user, and answers "I don't know" on any conflict it cannot resolve.

Given the whole history with dates, the reader is right every time (10,864 of 10,864
questions on seeds 1 to 6; three smaller lives are checked by the self-test). So a wrong answer
comes from what a system kept, lost or presented, not from the reader.

**No memory** always answers "I don't know". That is right in the three situations
where nothing is known, so its accuracy is 3 of 13, or 23%, not zero. "Memory is
worse than none" means a wrong answer where no memory would have said "I don't
know". Net value counts useful right answers minus wrong ones; no memory is 0.

## The systems

| System | What it returns |
|---|---|
| no memory | nothing |
| most recent turns | the end of the transcript, with dates |
| keyword search, 10 messages | the 10 messages that share the most words with the question, rare words counting more, the latest first among equals; dates, oldest first. A standard list of English stop words, no model and no embedding |
| keyword search, same budget | the same, as many messages as fit in 4,000 tokens |
| naive vectors | the most similar turns by memory-layer's local embedding, most similar first, no dates |
| vectors, dates shown | the same turns, with dates, oldest first |
| full history, same budget | the whole transcript if it fits in 4,000 tokens, otherwise "not feasible" |
| full history, 200k window | the same with a 200,000-token window |
| memory-layer defaults | `createMemory({ adapter: 'sqlite', scope })`, then everything one `getContext()` call returns: the recent turns in `activeTurns`, with dates like every transcript here, and `formatContextForPrompt()` |
| memory-layer best offline | the same with `preset: 'autonomous_agent'`, `qualityMode: 'high_fidelity_memory'`, provisional and disputed facts shown |

**Two ways to use one `getContext()` call.** The library returns formatted memory and,
separately, the turns it has not compacted yet (about 13), and charges both to the token
budget. `formatContextForPrompt()` does not print the turns. The LangChain bridge returns
both and the middleware sends the live messages next to the memory, so both together is the
main row. But the loop in the library's README sends `beforeModelCall().prompt`, which
leaves the turns out. That is the row *memory text only*. *Returned turns only* is a
control: what the main row scores above it is what the stored facts and summaries add.
All three are read from the same call.

memory-layer is driven through its public API: `getContext()`
before each exchange, `processExchange()` after it, `runMaintenance()` once a week.
Compaction and extraction happen when the library decides. SQLite runs in memory
(`:memory:`), which changes speed, not behavior.

### Choosing the best setting

Two choices the documentation leaves to the host:

- **One session id for the whole life.** With a new session id each day, which is what
  the README's setup does when the process restarts daily, sessions of this length
  never reach the compaction floor, `forceCompact()` declines too, and version 5.1.0
  stores no fact at all. There would be nothing to measure.
- **Best setting.** All nine combinations of preset and quality mode, and four other
  documented options, were run on seeds 1 to 3
  ([results/settings-5.1.0-dev.json](results/settings-5.1.0-dev.json)) and ranked by net
  value. "Best offline" came first, with the returned turns (+26 [16, 35] on these small
  lives) and without them (+11 [3, 18]). Accuracy hardly differs between the settings that
  remember (47% to 53%); wrong answers do (5% to 25%). **None of them beats its own returned
  turns**, which reach +26 to +27. The daily session id stores nothing and scores 0. The
  loop from the library's README, `beforeModelCall()`, also prints an overview of the same
  memory; it has the most wrong answers of all (25%) and uses 1.7 times the tokens of the defaults.

## Simulated time

The library has no clock option. It reads `Date.now()` and `new Date()` in about
forty places, so the least invasive way is to replace the global `Date` in a process
that does nothing else (`clock.mjs`). Nothing in the library is changed. SQL column
defaults would still use real time; the tables used here are always written with an
explicit time, and every run checks the stored facts and turns for real dates.

## Corrections

Version 5.1.0 has no correction operation, so there a correction is one more message.
Every system has a single `correct()` function in `systems.mjs`, and only corrections
go through it. Built in are `conversation` (default) and `learn_fact`, which also stores the right
statement by hand. Anything else is a module whose default export gets the memory, the correction
(subject, both values and statements, speaker, time) and `{ exchange, library }`.
`team/correct.mjs` is one, for `memory.belief.correct`:

```sh
node evals/agent-life/run.mjs dev --systems memory_layer_default --parts lives \
  --correction ./evals/agent-life/team/correct.mjs --out <file>
```

## Seeds

- **Development seeds: 1 to 5** (and any other number below 9001). Use them freely.
- **Final seeds: 9001 to 9010.** They have not been run by anyone who built this.
  Run them once, after the last change to the library and to this folder:
  `node evals/agent-life/run.mjs final --i-am-not-tuning-anymore --out <file>`.
  The runner refuses them otherwise. After that they are development seeds, and
  someone who has not seen the results has to choose new ones.

Each result file holds a digest of the library build, of this harness and of
PRIDE.md. Two results can only be compared if the harness digests are equal, as they are
for all files of the first life in `results/`, and for all files whose name begins with `team-`.
Intervals are 95% Student t intervals over lives.

## Where this evaluation can mislead you

- The reader is a program. A real model would forgive some things it does not and be
  confused by others. It has not been compared with one.
- **It is easy for a search by exact words.** Every statement about a project contains the
  project's name, so the name alone finds it, even when the question uses other words.
  In real use people say "it" and "the new service". Do not read the score of the
  keyword search as a promise about real conversations. Only questions about the user
  asked in other words cannot be solved this way.
- memory-layer's local embedding compares letters and words, not meaning. So neither
  *naive vectors* nor memory-layer can find a paraphrase here. A trained embedding could; it
  needs a download or a paid service, so it was not measured.
- The statements come from 73 templates written by one author who had read the
  library's extractor. They were grouped by way of speaking and not changed after
  seeing results.
- Some chatter contains words the extractor reacts to, such as "must" and "decided",
  because people use them. `--chatter plain` removes them; both are reported above.
- The life has one user with many projects in one scope. A host that gives each
  project its own scope would lose fewer subjects. That is not measured.
- Asking a question also counts as reading a fact, which memory-layer rewards with
  longer retention. So the exam slightly helps the facts it asks about.
