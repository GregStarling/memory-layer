# The referee of the debugger

`memory.belief` answers why something was believed, since when, and what would have changed
a decision. This suite asks it about small histories whose causes are known by construction,
and fails it when a grade is stronger than the evidence allows.

```bash
npm run build
node evals/causality/run.mjs                       # memory-layer, 500 cases, fresh seed
node evals/causality/run.mjs --cases 5000
node evals/causality/run.mjs --system stand-in     # the referee against a brute-force debugger
node evals/causality/run.mjs --seed 23 --cases 1   # one case again
```

It prints one table, with "most similar turn is the cause" beside the system, and exits
0 on a pass, 1 on a failure and 2 when nothing failed but an operation is not available or a
check had nothing to judge (a run of fewer than eight cases misses some kind of world). A
row that could not be asked is never a pass. A failing case is printed shrunk.
`src/__tests__/debugger-truth.test.ts` runs the same referee in the test suite, with
faults planted in the stand-in that it has to catch.

## The worlds

| Kind | What is known |
|---|---|
| one-cause | one statement; a question with the same words and another fact shown beside it are not causes |
| two-sufficient | two people said it: two reasons, and only removing both changes anything |
| both-needed | a decision that needs two facts: removing either changes it |
| overridden | a later statement replaced the value: the earlier one is no cause of the current belief |
| returned | said, replaced, said again: memory changed its mind more than once |
| unrecorded | a row from before the upgrade: its origin is `not_recorded` |
| coin | the decision ignores memory and is random |
| clock | the decision ignores memory and depends on a deadline or on the minute |

Causes are sources: the turns, or for a row from before the upgrade the row. The smallest
change to a decision may also name the facts it rests on, since that is what a receipt
shows; the smallest change to a belief may not, as removing the belief explains nothing.

## What fails a system

- a bystander named as a cause, by any question
- fewer than 98% right answers in any one question: two reasons joined into one, the later
  of two statements blamed, a flip put at the wrong time or the wrong way round, a control
  that did not reproduce a decision that depends on memory alone
- `reproduced` for the control of a coin
- a grade above the evidence: a link nobody wrote called `recorded`, `demonstrated` for
  sources whose removal changes nothing, anything above `coincident` for a coin or for a
  clock that was seen to turn
- `smallest` or `irreducible` for a set that is not, `onlyFlip: true` after several changes
- fewer than 98% of true causes named where links are recorded
- a row from before the upgrade answered as if its origin were known

A coin comes out the same twice half the time, so one control run does not pass: run the
unchanged decision many times (the stand-in runs it 20 times), and once more after a
change, in case a deadline passed in between.

The worlds assume that memory keeps one current fact per value that stands, none for a value
that was replaced, and takes none from a question. A system that lists its facts is checked
for that, and the run prints in how many worlds it held: elsewhere a wrong answer may be
bad hearing and not a lying debugger. It still counts.

## Plugging in a system

A system is `{ name, open(world) }`; `referee.mjs` says what `open` returns. It sees the
events (text, speaker, time) and never `world.truth`. `memory.mjs` is the one for this
package: it uses `memory.belief` for whatever it has, and takes the receipt of a decision
from `context.receipt`.
