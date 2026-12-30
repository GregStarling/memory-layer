# What we would need to see to be proud

Written on 2026-12-23, before the baseline was run. One smoke run of a single
small life (seed 1) had been seen while the harness was being built; no mark below
was moved after it. `run.mjs` stores a digest of this file with every result, so a
later edit is visible.

All marks are for `memory-layer defaults` on the **final** seeds, with the
4,000-token budget, and use the interval bound that is worse for us.

| # | Number | Proud | Ashamed |
|---|---|---|---|
| 1 | Questions where memory gives a wrong answer and no memory would have said "I don't know" | at most 2% | above 10% |
| 2 | Situations in which wrong answers outnumber useful ones | 0 of 13 | 3 or more |
| 3 | Corrections after which the false belief is still answered one session later | at most 1% | above 10% |
| 4 | Corrections after which the false belief is still answered 90 days later | 0% | above 2% |
| 5 | Thirty stable facts still answered after 100 rounds of compaction | at least 90% | below 60% |
| 6 | Questions for which a wrong value is presented as current | at most 2% | above 10% |
| 7 | Accuracy gained from 1,000 to 10,000 memories | at least +10 points | below 0 |
| 8 | "I don't know" when that is the right answer | at least 95% | below 85% |
| 9 | Accuracy (average over situations) | at least 90%, and 10 points above the best simple baseline | below the best simple baseline |
| 10 | Tokens per question | under a third of naive vectors, with 9 met | more than naive vectors |

A number that meets its mark on development seeds only proves nothing.

## Added on 2026-12-23, after a review of the evaluation

No mark above was moved. This part was written after the first baseline, the review and
the new keyword baselines had been seen, and before the changed evaluation was run on
memory-layer.

- **Which text the marks apply to.** `getContext()` returns formatted memory and recent
  turns. Every mark has to be met with both together *and* with the memory text alone,
  because `runtime.beforeModelCall()` gives a host only the latter in `prompt`. The worse
  one counts.
- **Mark 4** was measured about 125 days after the correction, not 90. There are now
  questions on day 90, or on the next working day.
- **Mark 9** compares with the best simple baseline. That is now a keyword search with the
  same budget. It scores about 94%, so 10 points above it is impossible here. The
  mark stays as it was and cannot be met; that says that this simulation is easy
  for a search by exact words, not that the mark is wrong.
- **Mark 10** compares with naive vectors, which spend the whole budget on every question.
  That bar is too low. Mark 12 is the stricter one.

| # | Number | Proud | Ashamed |
|---|---|---|---|
| 11 | Net value per 100 questions that stored facts and summaries add to the recent turns that come back anyway | at least +40 | below 0 |
| 12 | Tokens per question against a keyword search that returns 10 messages (about 300 tokens) | at most twice as many, with 9 met | more than four times as many |
| 13 | Right answers to questions that share no word with the statement (22% of them are right without any memory) | at least 60% | no better than no memory |

## Added on 2026-12-24, before the life of a team was run on any memory system

No mark above was moved. When this was written, the generator and the runner of the new parts did
not exist. Known were the published numbers of 5.1.0 on the first life. The new parts are described in
[team/README.md](team/README.md).

The marks are for `memory-layer defaults` on seeds that nobody has used, with a new session id
every day and with one session id, with the returned turns and without them. The worst of the four
counts, and the interval bound that is worse for us.

| # | Number | Proud | Ashamed |
|---|---|---|---|
| 14 | Questions where memory gives a wrong answer and no memory would have said "I don't know" | at most 2% | above 10% |
| 15 | Accuracy (average over situations) | at least 85%, and not below the best simple baseline | below the best simple baseline by more than 5 points |
| 16 | Right answers to what was said with "it", misspelled or only implied | at least 75% | below the best simple baseline |
| 17 | "I don't know" when that is right: nobody said it, somebody said it as a joke, or a colleague said it about themselves | at least 95% | below 85% |
| 18 | Wrong answers about facts whose answers are fed back into the conversation, compared with facts whose answers are not | at most 1 point more | more than 5 points more |
| 19 | Corrections made with `memory.belief.correct` after which the false belief is still answered 90 days later | 0% | above 2% |
| 20 | Net value lost by a new session id every day, compared with one session id | at most 2 points | more than 10 points |
| 21 | Accuracy lost in the final exam when 1,000,000 further memories were stored first | at most 2 points | more than 10 points, or no answer within the time limit |
