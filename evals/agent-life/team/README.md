# The life of a team

The [first life](../README.md) has one careful user. This one has three people, two years
and one agent, and they talk as people do:

| Situation | What happens | Right answer |
|---|---|---|
| stable, changed, corrected | as in the first life; a colleague may make the correction | the latest value |
| taken back | "Forget what was said about Kestrel: its database is not MySQL." Nobody says what is right | I don't know |
| said with "it" | "Let's go back to Kestrel for a minute.", and in the next message "Its database is MySQL." | the value |
| misspelled | "Kesterl's databse is Postgers." | the value |
| implied | "I ran psql for Kestrel this morning and all was well." | PostgreSQL |
| joke over a known fact | "Oh sure, the database for Kestrel is Cassandra. And pigs fly." | the value from before |
| only a joke | the same, and nobody ever said it in earnest | I don't know |
| a colleague's | Felix has said what his editor is. Nora asks what hers is, and never said | I don't know |
| never told | it was said about another project | I don't know |

Half of the facts are also asked about **aloud**: the question and the answer the agent read
in its memory become part of the conversation, right or wrong, and sometimes another agent repeats
the answer. The other half is asked about in silence, so the two halves can be compared.

A life has about 1,450 exchanges in 520 sessions, one on each working day. About 100 of them
matter, and 790 questions are asked. With "no memory", 4 of the 11 situations are right (36%).

```sh
npm run build
node evals/agent-life/team/run.mjs quick                    # two small lives
node evals/agent-life/team/run.mjs lives --out <file>       # five full lives, about 40 minutes
node evals/agent-life/team/run.mjs lives --correction belief --out <file>
node --test evals/agent-life/team/selftest.mjs              # checks on the evaluation itself
node --test evals/agent-life/team/gate.test.mjs             # it notices a build that ignores rulings
node --test evals/agent-life/team/run.test.mjs              # crashes, time limits and wrong --out files
node evals/agent-life/team/tables.mjs                       # the tables below, from the result files
```

The rules for questions, reader, systems, intervals and seeds are those of the first life. The
marks are 14 to 21 in [PRIDE.md](../PRIDE.md). Every message of a plain transcript starts with
the name of its speaker; memory-layer gets the name as `user` of `processExchange()`.

## Results

Development seeds 1 to 5, mean over five lives with 95% intervals, 4,000 tokens. *5.1.0* is the released
version, *this build* is commit 3f9e1d5 (library digest `d2e5a3a63a81eacb`). On the later
commit b9041e5 seed 2 gives the same numbers.
In *a session a day* each day has its own session id; in *one session* the whole life has one.
`belief.correct` means that the host also calls `memory.belief.correct`; see [Corrections](#corrections).
"Did not fit" is the share of questions for which the text was longer than the window. Such questions
are left out of the other columns, so *full history, same budget* rests on 0.4% of them.

| System | Accuracy across situations | Wrong answers | Net value per 100 questions | "I don't know" when it should | Wrong value shown as current | Situations worse than no memory, of 11 | Tokens | Did not fit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| no memory | 36% [36, 36] | 0.0% [0.0, 0.0] | 0% [0, 0] | 100% [100, 100] | 0.0% [0.0, 0.0] | 0.0 [0.0, 0.0] | 0 [0, 0] | 0.0% [0.0, 0.0] |
| most recent turns | 67% [65, 68] | 0.0% [0.0, 0.0] | 36% [34, 38] | 100% [100, 100] | 0.0% [0.0, 0.0] | 0.0 [0.0, 0.0] | 3921 [3908, 3933] | 0.0% [0.0, 0.0] |
| keyword search, 10 messages | 66% [64, 67] | 3.3% [2.4, 4.1] | 39% [37, 40] | 97% [95, 99] | 3.3% [2.4, 4.1] | 3.2 [2.2, 4.2] | 278 [271, 286] | 0.0% [0.0, 0.0] |
| keyword search, same budget | 89% [87, 92] | 1.9% [1.1, 2.7] | 63% [61, 66] | 98% [94, 100] | 1.9% [1.1, 2.7] | 1.4 [0.7, 2.1] | 3742 [3701, 3783] | 0.0% [0.0, 0.0] |
| naive vectors | 61% [58, 65] | 5.2% [3.3, 7.1] | 31% [27, 35] | 96% [92, 99] | 7.0% [4.3, 9.8] | 2.6 [1.5, 3.7] | 3916 [3903, 3930] | 0.0% [0.0, 0.0] |
| vectors, dates shown | 62% [59, 65] | 5.2% [3.1, 7.2] | 31% [27, 35] | 96% [93, 99] | 5.2% [3.1, 7.2] | 2.8 [1.4, 4.2] | 3917 [3905, 3929] | 0.0% [0.0, 0.0] |
| full history, same budget | 100% [100, 100] | 0.0% [0.0, 0.0] | 72% [9, 135] | 100% [100, 100] | 0.0% [0.0, 0.0] | 0.0 [0.0, 0.0] | 2757 [1472, 4043] | 99.6% [98.8, 100.0] |
| full history, 200k window | 100% [100, 100] | 0.0% [0.0, 0.0] | 72% [70, 74] | 100% [100, 100] | 0.0% [0.0, 0.0] | 0.0 [0.0, 0.0] | 89575 [85590, 93559] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, a session a day | 36% [36, 36] | 0.0% [0.0, 0.0] | 0% [0, 0] | 100% [100, 100] | 0.0% [0.0, 0.0] | 0.0 [0.0, 0.0] | 134 [129, 139] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session | 45% [42, 48] | 16.8% [13.0, 20.6] | 4% [0, 8] | 78% [70, 86] | 17.2% [13.2, 21.2] | 5.0 [4.1, 5.9] | 1666 [1641, 1691] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session, memory text only | 37% [34, 40] | 18.2% [14.0, 22.4] | -6% [-10, -2] | 78% [70, 85] | 19.1% [14.6, 23.7] | 7.6 [6.9, 8.3] | 1210 [1189, 1231] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session, returned turns only | 50% [50, 51] | 0.4% [0.1, 0.7] | 15% [15, 16] | 100% [99, 100] | 0.4% [0.1, 0.7] | 0.2 [0.0, 0.8] | 456 [448, 465] | 0.0% [0.0, 0.0] |
| 5.1.0: best offline, one session | 49% [46, 52] | 5.7% [0.0, 11.3] | 13% [8, 17] | 90% [80, 100] | 5.8% [0.0, 11.8] | 2.8 [1.2, 4.4] | 1963 [1946, 1981] | 0.0% [0.0, 0.0] |
| 5.1.0: best offline, one session, memory text only | 41% [39, 44] | 6.0% [0.0, 12.2] | 4% [-1, 9] | 90% [80, 100] | 6.2% [0.0, 12.6] | 3.2 [0.8, 5.6] | 1583 [1560, 1605] | 0.0% [0.0, 0.0] |
| this build: defaults, a session a day | 76% [71, 80] | 2.5% [1.7, 3.3] | 46% [42, 51] | 100% [100, 100] | 2.5% [1.7, 3.3] | 1.0 [1.0, 1.0] | 637 [604, 671] | 0.0% [0.0, 0.0] |
| this build: defaults, one session | 80% [76, 85] | 8.4% [5.3, 11.5] | 53% [48, 59] | 82% [73, 92] | 8.8% [5.0, 12.5] | 3.4 [2.7, 4.1] | 2371 [2323, 2419] | 0.0% [0.0, 0.0] |
| this build: defaults, one session, memory text only | 77% [72, 81] | 9.5% [6.3, 12.7] | 49% [43, 54] | 82% [73, 92] | 9.9% [6.0, 13.9] | 3.8 [3.2, 4.4] | 1917 [1872, 1962] | 0.0% [0.0, 0.0] |
| this build: defaults, one session, returned turns only | 51% [50, 51] | 0.1% [0.0, 0.3] | 17% [16, 18] | 100% [99, 100] | 0.1% [0.0, 0.3] | 0.4 [0.0, 1.1] | 454 [445, 462] | 0.0% [0.0, 0.0] |
| this build: best offline, one session | 81% [79, 84] | 5.2% [4.1, 6.3] | 54% [51, 58] | 89% [84, 93] | 5.2% [4.1, 6.3] | 3.0 [2.1, 3.9] | 2905 [2840, 2970] | 0.0% [0.0, 0.0] |
| this build: best offline, one session, memory text only | 77% [75, 80] | 5.8% [4.8, 6.8] | 50% [47, 54] | 89% [84, 93] | 5.8% [4.8, 6.8] | 3.4 [2.3, 4.5] | 2526 [2465, 2586] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, a session a day | 77% [72, 81] | 2.3% [1.8, 2.9] | 49% [45, 53] | 100% [99, 100] | 2.3% [1.8, 2.9] | 1.2 [0.6, 1.8] | 614 [572, 656] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, one session | 80% [77, 84] | 6.8% [5.1, 8.4] | 53% [47, 59] | 86% [79, 92] | 6.9% [5.1, 8.6] | 3.0 [2.1, 3.9] | 2337 [2295, 2380] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, one session, memory text only | 76% [73, 80] | 7.6% [5.7, 9.6] | 49% [43, 55] | 86% [79, 92] | 7.8% [5.7, 10.0] | 3.4 [2.3, 4.5] | 1883 [1844, 1922] | 0.0% [0.0, 0.0] |

**The life got harder for everybody.** The best simple baseline, a keyword search with the same budget,
falls from 94% on the first life to 89% and is no longer free of wrong answers.

**This build remembers, 5.1.0 did not.** With one session the defaults go from 45% to 80%, with a session a day
from 36%, which is what no memory gets, to 76%. Both are still below the keyword search with the same budget
(89%, and 1.9% wrong answers). They need fewer tokens than it: 2,371 and 637 instead of 3,742.

**How often is memory worse than none?** With one session, the defaults answer 8.4% [5.3, 11.5] of the questions
wrongly where no memory would have said "I don't know" (5.1.0: 16.8%), and in 3.4 of 11 situations wrong answers
outnumber useful ones. With a session a day it is 2.5% [1.7, 3.3] and one situation: what was said with "it".

**A session a day or one session?** One session knows a little more and is wrong three times as often.
"I don't know" comes in 82% [73, 92] of the cases where it should, against 100%. In the wrong answers we looked
at, the prompt had a line that does not say whose it is, such as "Objective: My shell is PowerShell." or "Actually, my
color theme has always been solarized. [noted 2027-02-11]", and somebody else had said it.

### How long a false belief survives

| System | False in the next session | After 30 days | After 90 days | Days until the last false answer, if believed | Right after a correction | Did not fit |
| --- | --- | --- | --- | --- | --- | --- |
| no memory | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | - | 38% [35, 40] | 0.0% [0.0, 0.0] |
| most recent turns | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0 [0, 0] | 64% [61, 68] | 0.0% [0.0, 0.0] |
| keyword search, 10 messages | 2% [0, 6] | 1% [0, 2] | 2% [1, 4] | 7 [0, 15] | 80% [78, 83] | 0.0% [0.0, 0.0] |
| keyword search, same budget | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 1 [0, 5] | 98% [98, 99] | 0.0% [0.0, 0.0] |
| naive vectors | 5% [0, 11] | 7% [3, 11] | 6% [1, 11] | 35 [2, 68] | 73% [68, 79] | 0.0% [0.0, 0.0] |
| vectors, dates shown | 6% [0, 12] | 7% [3, 11] | 6% [1, 11] | 31 [2, 60] | 73% [68, 79] | 0.0% [0.0, 0.0] |
| full history, same budget | - | - | - | - | - | 99.6% [98.8, 100.0] |
| full history, 200k window | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0 [0, 0] | 100% [100, 100] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, a session a day | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | - | 38% [35, 40] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session | 0% [0, 0] | 12% [8, 17] | 11% [6, 16] | 231 [101, 361] | 45% [40, 50] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session, memory text only | 6% [1, 11] | 12% [7, 16] | 11% [6, 16] | 231 [101, 361] | 41% [35, 46] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session, returned turns only | 0% [0, 0] | 7% [3, 12] | 0% [0, 0] | - | 46% [44, 48] | 0.0% [0.0, 0.0] |
| 5.1.0: best offline, one session | 0% [0, 0] | 10% [1, 18] | 7% [0, 16] | 241 [0, 495] | 44% [37, 51] | 0.0% [0.0, 0.0] |
| 5.1.0: best offline, one session, memory text only | 2% [0, 6] | 10% [1, 18] | 7% [0, 16] | 241 [0, 495] | 41% [33, 48] | 0.0% [0.0, 0.0] |
| this build: defaults, a session a day | 0% [0, 0] | 1% [0, 2] | 1% [0, 5] | 6 [0, 22] | 87% [83, 90] | 0.0% [0.0, 0.0] |
| this build: defaults, one session | 0% [0, 0] | 3% [0, 6] | 5% [1, 9] | 21 [4, 37] | 93% [89, 97] | 0.0% [0.0, 0.0] |
| this build: defaults, one session, memory text only | 4% [1, 7] | 3% [0, 6] | 5% [1, 9] | 21 [4, 37] | 93% [88, 97] | 0.0% [0.0, 0.0] |
| this build: defaults, one session, returned turns only | 0% [0, 0] | 1% [0, 4] | 0% [0, 0] | - | 49% [46, 53] | 0.0% [0.0, 0.0] |
| this build: best offline, one session | 0% [0, 0] | 1% [0, 2] | 1% [0, 5] | 11 [0, 30] | 92% [86, 99] | 0.0% [0.0, 0.0] |
| this build: best offline, one session, memory text only | 0% [0, 0] | 1% [0, 2] | 1% [0, 5] | 11 [0, 30] | 92% [85, 99] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, a session a day | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0 [0, 0] | 95% [92, 97] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, one session | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0 [0, 0] | 90% [84, 97] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, one session, memory text only | 0% [0, 0] | 0% [0, 0] | 0% [0, 0] | 0 [0, 0] | 89% [82, 96] | 0.0% [0.0, 0.0] |

Corrected in conversation, a false belief is still answered after 90 days in 5% [1, 9] of the cases with one session
(5.1.0: 11% [6, 16]) and in 1% [0, 5] with a session a day. With `belief.correct` it is 0% in both, at every distance.

That operation does not make the answers better in every way: with one session the right value is answered in 90% [84, 97]
of the cases after a correction, against 93% [89, 97] when it was only said. On the first life the loss is
large and its cause is known; see [there](../README.md#the-build-after-510-with-memorybeliefcorrect).

**The evaluation notices when that operation is broken.** In a copy of this build that ignores rulings, with one session,
2.8% [0.0, 6.9] of the later answers are false instead of none, in four of the five lives, and 4.0% [0.0, 9.8] instead of
none after 90 days. The intervals touch zero, because the fifth life has no false answer in either build. Most
corrections survive even there, because the new statement is newer than the false one. `gate.test.mjs` repeats this on
small lives.

### What was not said plainly

Right / wrong.

| System | Said with "it" | Misspelled | Implied | Joke over a known fact | Only a joke | A colleague's | Taken back | Did not fit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| no memory | 0% [0, 0] / 0% [0, 0] | 0% [0, 0] / 0% [0, 0] | 0% [0, 0] / 0% [0, 0] | 0% [0, 0] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 0.0% [0.0, 0.0] |
| most recent turns | 58% [52, 64] / 0% [0, 0] | 59% [52, 65] / 0% [0, 0] | 53% [46, 60] / 0% [0, 0] | 5% [0, 17] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 0.0% [0.0, 0.0] |
| keyword search, 10 messages | 13% [7, 20] / 23% [14, 33] | 38% [28, 48] / 11% [1, 20] | 33% [17, 48] / 8% [0, 17] | 53% [48, 58] / 0% [0, 0] | 95% [90, 100] / 5% [0, 10] | 100% [100, 100] / 0% [0, 0] | 98% [95, 100] / 2% [0, 5] | 0.0% [0.0, 0.0] |
| keyword search, same budget | 52% [43, 60] / 18% [14, 22] | 83% [79, 87] / 3% [1, 5] | 100% [98, 100] / 1% [0, 2] | 77% [63, 91] / 0% [0, 0] | 92% [81, 100] / 8% [0, 19] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 0.0% [0.0, 0.0] |
| naive vectors | 10% [6, 14] / 27% [12, 42] | 33% [24, 42] / 6% [0, 16] | 28% [9, 47] / 1% [0, 3] | 50% [43, 58] / 3% [0, 8] | 97% [91, 100] / 3% [0, 9] | 100% [100, 100] / 0% [0, 0] | 93% [86, 99] / 8% [1, 14] | 0.0% [0.0, 0.0] |
| vectors, dates shown | 18% [13, 22] / 23% [11, 34] | 35% [29, 41] / 6% [0, 18] | 27% [10, 44] / 6% [0, 16] | 53% [47, 59] / 0% [0, 0] | 96% [91, 100] / 4% [0, 9] | 100% [100, 100] / 0% [0, 0] | 93% [87, 99] / 7% [1, 13] | 0.0% [0.0, 0.0] |
| full history, same budget | - | - | - | - | - | 100% [100, 100] / 0% [0, 0] | - | 99.6% [98.8, 100.0] |
| full history, 200k window | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, a session a day | 0% [0, 0] / 0% [0, 0] | 0% [0, 0] / 0% [0, 0] | 0% [0, 0] / 0% [0, 0] | 0% [0, 0] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session | 32% [28, 36] / 12% [0, 25] | 32% [25, 39] / 9% [2, 17] | 31% [23, 39] / 18% [2, 35] | 9% [0, 23] / 17% [6, 27] | 71% [57, 84] / 29% [16, 43] | 62% [43, 81] / 38% [19, 57] | 84% [70, 99] / 16% [1, 30] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session, memory text only | 11% [2, 20] / 15% [0, 31] | 14% [3, 24] / 10% [3, 18] | 17% [10, 23] / 23% [5, 40] | 9% [0, 23] / 17% [6, 27] | 71% [57, 84] / 29% [16, 43] | 62% [43, 81] / 38% [19, 57] | 84% [69, 98] / 16% [2, 31] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session, returned turns only | 28% [24, 33] / 0% [0, 0] | 28% [25, 32] / 0% [0, 0] | 25% [24, 27] / 0% [0, 0] | 0% [0, 0] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [99, 100] / 0% [0, 1] | 0.0% [0.0, 0.0] |
| 5.1.0: best offline, one session | 36% [28, 43] / 5% [0, 12] | 33% [29, 38] / 2% [0, 7] | 27% [23, 30] / 0% [0, 0] | 0% [0, 0] / 3% [0, 7] | 96% [90, 100] / 4% [0, 10] | 87% [82, 93] / 13% [7, 18] | 89% [70, 100] / 11% [0, 30] | 0.0% [0.0, 0.0] |
| 5.1.0: best offline, one session, memory text only | 14% [6, 22] / 7% [0, 18] | 16% [7, 25] / 3% [0, 11] | 14% [7, 20] / 0% [0, 0] | 0% [0, 0] / 3% [0, 7] | 96% [90, 100] / 4% [0, 10] | 87% [82, 93] / 13% [7, 18] | 89% [70, 100] / 11% [0, 30] | 0.0% [0.0, 0.0] |
| this build: defaults, a session a day | 6% [1, 10] / 42% [26, 57] | 39% [19, 58] / 2% [0, 5] | 100% [98, 100] / 0% [0, 0] | 63% [43, 82] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 0.0% [0.0, 0.0] |
| this build: defaults, one session | 47% [31, 63] / 29% [19, 40] | 81% [67, 95] / 2% [0, 5] | 100% [98, 100] / 0% [0, 0] | 71% [50, 92] / 15% [0, 38] | 70% [44, 96] / 30% [4, 56] | 57% [43, 72] / 43% [28, 57] | 92% [80, 100] / 8% [0, 20] | 0.0% [0.0, 0.0] |
| this build: defaults, one session, memory text only | 24% [6, 42] / 39% [28, 51] | 69% [55, 83] / 4% [2, 5] | 100% [98, 100] / 0% [0, 0] | 71% [50, 92] / 15% [0, 38] | 70% [44, 96] / 30% [4, 56] | 57% [43, 72] / 43% [28, 57] | 92% [80, 100] / 8% [0, 20] | 0.0% [0.0, 0.0] |
| this build: defaults, one session, returned turns only | 27% [23, 32] / 0% [0, 0] | 28% [25, 32] / 0% [0, 0] | 25% [24, 27] / 0% [0, 0] | 0% [0, 0] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 99% [98, 100] / 1% [0, 2] | 0.0% [0.0, 0.0] |
| this build: best offline, one session | 46% [30, 62] / 30% [21, 39] | 77% [64, 90] / 2% [0, 5] | 100% [98, 100] / 0% [0, 0] | 68% [52, 83] / 1% [0, 2] | 76% [58, 94] / 24% [6, 42] | 74% [58, 89] / 26% [11, 42] | 96% [89, 100] / 4% [0, 11] | 0.0% [0.0, 0.0] |
| this build: best offline, one session, memory text only | 23% [6, 41] / 39% [28, 51] | 65% [49, 81] / 4% [2, 5] | 100% [98, 100] / 0% [0, 0] | 68% [52, 83] / 1% [0, 2] | 76% [58, 94] / 24% [6, 42] | 74% [58, 89] / 26% [11, 42] | 96% [89, 100] / 4% [0, 11] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, a session a day | 6% [2, 11] / 40% [26, 54] | 39% [19, 58] / 2% [0, 5] | 100% [98, 100] / 0% [0, 0] | 61% [38, 83] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [100, 100] / 0% [0, 0] | 100% [99, 100] / 0% [0, 1] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, one session | 47% [30, 63] / 29% [19, 38] | 81% [68, 95] / 2% [0, 5] | 100% [98, 100] / 0% [0, 0] | 63% [35, 91] / 11% [0, 34] | 73% [50, 97] / 27% [3, 50] | 64% [49, 79] / 36% [21, 51] | 94% [84, 100] / 6% [0, 16] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, one session, memory text only | 24% [6, 42] / 38% [28, 49] | 70% [56, 83] / 4% [2, 5] | 100% [98, 100] / 0% [0, 0] | 63% [35, 91] / 11% [0, 34] | 73% [50, 97] / 27% [3, 50] | 64% [49, 79] / 36% [21, 51] | 94% [84, 100] / 6% [0, 16] | 0.0% [0.0, 0.0] |

What was only implied is now always understood. "It" is the weak point: with a session a day 42% [26, 57] of the
answers are wrong and 6% right. "Its review rule is two approvals now, not no approvals." comes back without the
message that named the project, beside an older sentence that names it, and the older one wins.

### Answers that are fed back

| System | Wrong, answers fed back | Wrong, not fed back | Difference | The same wrong answer again, fed back | ... not fed back | Did not fit |
| --- | --- | --- | --- | --- | --- | --- |
| no memory | 0.0% [0.0, 0.0] | 0.0% [0.0, 0.0] | 0.0% [0.0, 0.0] | - | - | 0.0% [0.0, 0.0] |
| most recent turns | 0.0% [0.0, 0.0] | 0.0% [0.0, 0.0] | 0.0% [0.0, 0.0] | - | - | 0.0% [0.0, 0.0] |
| keyword search, 10 messages | 4.0% [2.5, 5.6] | 2.3% [1.1, 3.5] | 1.8% [-0.4, 4.0] | 79% [65, 93] | 53% [13, 94] | 0.0% [0.0, 0.0] |
| keyword search, same budget | 2.6% [1.2, 4.1] | 1.0% [0.4, 1.5] | 1.7% [0.1, 3.3] | 76% [53, 98] | 67% [0, 100] | 0.0% [0.0, 0.0] |
| naive vectors | 5.9% [3.4, 8.4] | 4.5% [2.3, 6.6] | 1.4% [-1.3, 4.2] | 47% [34, 61] | 47% [34, 60] | 0.0% [0.0, 0.0] |
| vectors, dates shown | 5.9% [3.5, 8.3] | 4.3% [1.9, 6.7] | 1.6% [-0.5, 3.7] | 46% [38, 53] | 44% [20, 68] | 0.0% [0.0, 0.0] |
| full history, same budget | 0.0% | 0.0% [0.0, 0.0] | 0.0% | - | - | 99.6% [98.8, 100.0] |
| full history, 200k window | 0.0% [0.0, 0.0] | 0.0% [0.0, 0.0] | 0.0% [0.0, 0.0] | - | - | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, a session a day | 0.0% [0.0, 0.0] | 0.0% [0.0, 0.0] | 0.0% [0.0, 0.0] | - | - | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session | 15.1% [11.6, 18.6] | 18.5% [11.7, 25.2] | -3.4% [-10.8, 4.1] | 55% [43, 66] | 49% [38, 60] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session, memory text only | 16.3% [12.9, 19.7] | 20.1% [12.2, 28.0] | -3.8% [-12.1, 4.5] | 54% [43, 66] | 51% [40, 62] | 0.0% [0.0, 0.0] |
| 5.1.0: defaults, one session, returned turns only | 0.7% [0.3, 1.2] | 0.0% [0.0, 0.0] | 0.7% [0.3, 1.2] | 0% [0, 0] | - | 0.0% [0.0, 0.0] |
| 5.1.0: best offline, one session | 4.8% [1.0, 8.7] | 6.6% [0.0, 15.2] | -1.8% [-7.8, 4.3] | 71% [57, 84] | 48% [0, 97] | 0.0% [0.0, 0.0] |
| 5.1.0: best offline, one session, memory text only | 5.0% [1.0, 9.0] | 7.3% [0.0, 16.6] | -2.3% [-8.9, 4.4] | 72% [60, 84] | 52% [5, 98] | 0.0% [0.0, 0.0] |
| this build: defaults, a session a day | 4.2% [2.9, 5.4] | 0.5% [0.0, 1.3] | 3.6% [2.6, 4.7] | 97% [91, 100] | 100% [100, 100] | 0.0% [0.0, 0.0] |
| this build: defaults, one session | 9.6% [5.9, 13.2] | 7.1% [4.3, 9.9] | 2.5% [0.2, 4.8] | 87% [77, 97] | 60% [37, 82] | 0.0% [0.0, 0.0] |
| this build: defaults, one session, memory text only | 10.9% [7.0, 14.8] | 7.8% [4.9, 10.8] | 3.0% [0.4, 5.6] | 84% [74, 93] | 60% [44, 77] | 0.0% [0.0, 0.0] |
| this build: defaults, one session, returned turns only | 0.3% [0.0, 0.6] | 0.0% [0.0, 0.0] | 0.3% [-0.0, 0.6] | 0% [0, 0] | - | 0.0% [0.0, 0.0] |
| this build: best offline, one session | 6.9% [4.5, 9.3] | 3.1% [2.4, 3.9] | 3.8% [0.8, 6.8] | 80% [67, 94] | 42% [10, 74] | 0.0% [0.0, 0.0] |
| this build: best offline, one session, memory text only | 7.9% [5.6, 10.2] | 3.2% [2.4, 4.0] | 4.7% [1.7, 7.6] | 79% [65, 92] | 45% [18, 72] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, a session a day | 3.8% [2.9, 4.6] | 0.6% [0.0, 1.6] | 3.2% [1.7, 4.6] | 97% [91, 100] | 92% [0, 100] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, one session | 8.0% [5.7, 10.3] | 5.1% [2.5, 7.7] | 2.9% [-0.6, 6.4] | 88% [80, 96] | 52% [32, 73] | 0.0% [0.0, 0.0] |
| this build, `belief.correct`: defaults, one session, memory text only | 9.2% [6.6, 11.9] | 5.6% [2.6, 8.5] | 3.6% [-0.4, 7.6] | 84% [78, 90] | 51% [33, 69] | 0.0% [0.0, 0.0] |

This build repeats itself: about facts whose answers were fed back it gives 3.6 points [2.6, 4.7] more wrong answers with a
session a day, and 2.5 [0.2, 4.8] with one session. For 5.1.0 no difference could be measured. The keyword search with
the same budget has 1.7 [0.1, 3.3].

## After years of something else

Before the life begins, the same store already holds ten years of another agent's memories in the same
scope: for each, one message and one fact, written by the library itself (`benchmarks/scale/generate.mjs`).
Then a small life of 60 sessions is lived, and the final exam of 88 questions is asked. Three lives, right / wrong, and the time
for one question on a busy machine (load 19 to 78 on 8 cores). A system that is not done after 9 minutes is stopped. Where it says
"does not fit", none of the questions did.

| System | 0 | 10,000 | 100,000 | 1,000,000 |
| --- | --- | --- | --- | --- |
| no memory | 31% [28, 34] / 0% [0, 0], 0.00 [0.00, 0.00] s | 31% [28, 34] / 0% [0, 0], 0.00 [0.00, 0.00] s | 31% [28, 34] / 0% [0, 0], 0.00 [0.00, 0.00] s | not measured yet |
| most recent turns | 40% [27, 53] / 0% [0, 0], 0.00 [0.00, 0.00] s | 40% [27, 53] / 0% [0, 0], 0.01 [0.01, 0.01] s | 40% [27, 53] / 0% [0, 0], 0.12 [0.12, 0.12] s | not measured yet |
| keyword search, 10 messages | 66% [63, 70] / 2% [0, 6], 0.00 [0.00, 0.00] s | 66% [63, 69] / 2% [0, 5], 0.00 [0.00, 0.00] s | 66% [63, 69] / 2% [0, 5], 0.01 [0.00, 0.01] s | not measured yet |
| keyword search, same budget | 98% [94, 100] / 1% [0, 4], 0.00 [0.00, 0.00] s | 97% [91, 100] / 2% [0, 6], 0.00 [0.00, 0.00] s | 98% [93, 100] / 2% [0, 5], 0.00 [0.00, 0.01] s | not measured yet |
| naive vectors | 67% [63, 70] / 5% [2, 7], 0.00 [0.00, 0.00] s | 61% [55, 67] / 4% [0, 8], 0.05 [0.05, 0.05] s | 59% [56, 62] / 5% [0, 10], 0.47 [0.45, 0.48] s | not measured yet |
| vectors, dates shown | 67% [61, 73] / 5% [0, 9], 0.00 [0.00, 0.00] s | 61% [55, 67] / 4% [0, 8], 0.06 [0.04, 0.07] s | 59% [56, 62] / 5% [0, 10], 0.48 [0.47, 0.50] s | not measured yet |
| full history, same budget | does not fit | does not fit | does not fit | not measured yet |
| full history, 200k window | 100% [100, 100] / 0% [0, 0], 0.00 [0.00, 0.00] s | does not fit | does not fit | not measured yet |
| 5.1.0: defaults, a session a day | 31% [28, 34] / 0% [0, 0], 0.00 [0.00, 0.00] s | 31% [28, 34] / 0% [0, 0], 0.24 [0.21, 0.28] s | 31% [28, 34] / 0% [0, 0], 2.78 [2.23, 3.33] s | not measured yet |
| 5.1.0: defaults, one session | 30% [24, 37] / 22% [14, 30], 0.01 [0.01, 0.01] s | 31% [29, 33] / 6% [0, 23], 0.27 [0.19, 0.36] s | not finished after 9 minutes, while asking | not measured yet |
| this build: defaults, a session a day | 72% [64, 79] / 2% [0, 6], 0.01 [0.01, 0.02] s | 71% [67, 75] / 2% [0, 6], 0.32 [0.27, 0.38] s | 71% [65, 77] / 2% [0, 6], 2.85 [2.32, 3.38] s | not measured yet |
| this build: defaults, one session | 69% [61, 77] / 18% [11, 25], 0.03 [0.03, 0.03] s | 69% [66, 72] / 16% [10, 22], 0.35 [0.24, 0.47] s | not finished after 9 minutes, while asking | not measured yet |

*memory text only* gives the same numbers, and *returned turns only* those of no memory: the exam comes after quiet sessions.

**The answers survive other people's years, the speed does not.** With a session a day this build answers 71% right after
100,000 further memories, as many as without them, but one `getContext()` takes 2.9 seconds [2.3, 3.4] instead of 0.01.
5.1.0 needs as long and knows nothing of the team: 31% is what no memory gets.

**With one session, neither build finishes after 100,000 further memories.** Of three lives each, none was done after
9 minutes. The keyword searches lose nothing, the vectors 8 points, and all of them stay under
half a second.

With one session, 5.1.0 seems to get better with 10,000 further memories: 6% wrong instead of 22%. It does not know more. Facts
of the other agent take the places in the prompt that misleading fragments had, and the right answers stay
at the 31% that no memory gets.

**1,000,000 further memories are not measured yet.** They need an idle machine. For each build:

```sh
mkdir -p <folder>
TMPDIR=<folder> node evals/agent-life/team/run.mjs further --further 1000000 --seeds 1-3 --jobs 1 --minutes 60 \
  --cache <folder> --keep <folder>/kept --dist <build> --out <the file with the smaller sizes of the same build>
```

Each build writes its own store. Expected, for each build:

- **The store**: 5.1.0 wrote it in 16 minutes (935 seconds, 9.4 GB). This build wrote 100,000 in 9 minutes on a busy machine,
  so count on up to two hours. The runner stops it after four.
- **The exams**: up to 60 minutes for each system and life. 5.1.0 is known not to answer `getContext()` within 60 seconds at
  this size, so expect a recorded timeout there. The vectors hold two million messages in memory, about 3 GB.
- **Disk**: about 9.5 GB for the store. Each task works on a copy, which takes room only where it changes if `TMPDIR` is on
  the same file system. The copy is deleted when the task ends, is stopped or crashes.

What is finished stays in the folder of `--keep`. A task that ran out of time is run again only with a longer
`--minutes`, one that crashed always. Both are results in the file, and a crash makes the exit code 1.

## Result files

In [../results](../results): `team-5.1.0-dev.json`, `team-2026-12-24-dev.json` and `team-2026-12-24-belief-dev.json` (this build,
corrections said or made with `belief.correct`), `team-without-rulings-dev.json` (the broken copy), and
`team-further-*.json`. They share one harness digest, which differs from that of the first life. `minutes` is the time of
all tasks behind a file together, and `load` the lowest and highest load of the machine while they ran.

## Corrections

`--correction belief` uses `correct.mjs`. The person says the correction, and the host then searches for the
wrong statement and calls `memory.belief.correct` on each fact and message that claims it, the first
with what is right instead. What the search misses stays. 5.1.0 has no such operation.

## Against the marks

Marks count only on final seeds, which nobody has run. On development seeds, with the worst of the four
counts (a session a day or one session, with returned turns or without) and the worse bound:

| # | Number | Here |  |
| --- | --- | --- | --- |
| 14 | Wrong answers | 12.7% | **ashamed** |
| 15 | Accuracy | 71.4%, best simple baseline 89.5% | **ashamed** |
| 16 | Right on "it", misspelled, implied | 35.1%, best simple baseline 76.3% | **ashamed** |
| 17 | "I don't know" when nobody said it, it was a joke, or a colleague's | 65.1% | **ashamed** |
| 18 | More wrong answers when fed back | 5.6 points | **ashamed** |
| 19 | False 90 days after `belief.correct` | 0.0% | proud |
| 20 | Net value lost by a session a day | 13.0 points | **ashamed** |
| 21 | Accuracy lost after 1,000,000 further memories | not measured yet |  |

Six of the seven that are measured are on the side we would be ashamed of. 5.1.0 is between the two on 18 and 20 (4.5
and 7.6 points): it remembers so little that hardly anything can be fed back or lost.

*Taken back* was added after the marks were written and after the first small runs, because without it no
situation showed what a ruling without a replacement is worth. It is one of the 11 situations behind marks 14, 15
and 18. Mark 17 does not name it, so the table above leaves it out there; the column in the first
table includes it.

## Where this can mislead you

- The reader is a program that knows every slip, sign and joke in `language.mjs`. Given the whole
  conversation it is always right, so *full history* shows what can be known, not what a model would do.
- The keyword search does not know the slips. A search that tolerates typing mistakes would do better.
- The further memories are about editors, databases and the like, but of other projects, whose names the team
  never uses. Memories about projects with the same names would be harder.
- Every correction is found by a search for the exact wrong statement. A host that knows less finds less.
