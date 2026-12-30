# What stands is one answer, and nothing holds itself up

`core/belief/graph.ts` computes what each claim is worth from what was said. Claims may rest on each
other in circles. This says why there is one right answer all the same, and why the engine gives it.

## Terms

The value of a node is the rank of the best voice behind it: 0 for none, then `model` as 1 up to
`operator` as 5. A source that was not withdrawn has the rank of its speaker, a withdrawn one has 0.
A support carries the least that any of its inputs lends. An input lends its value while it stands
for the reader (`stands`), and else 0. A node that is not ruled out has the value of the best support
that counts, and 0 without one. A **witness** is a support that carries that value.

Call values **grounded** if they obey these rules and every node above 0 has a witness whose inputs
all have a lower level than the node, for some levels.

## There is exactly one grounded answer

What rules a node out, which supports count, and who holds its slot follow from the stored rows and
from which sources are withdrawn (`judge`, `holderOf`). They do not depend on any value. So whether a
node stands depends on its own value and on nothing else that is still open.

Go through the ranks from 5 down to 1. Assume that it is settled which nodes have more than `r`, and
how much. An input lends no more than its value, so a support that carries `r` has inputs of value
`r` or more. Of those above `r` we know already whether they stand. Those of value `r` stand or not
by a rule that no longer changes. The nodes of value `r` are therefore the smallest set `S` with:

> a node that has no more than `r` yet and is not ruled out is in `S` if it has a support that counts,
> of which every input stands and is either above `r` or in `S`.

One more node in `S` never makes this false for another, so there is one smallest such set.
Every grounded answer agrees with it. A node of `S` has value `r` in it, step by step as it enters
`S`. A node outside of `S` that had value `r` would need a witness with an input that is outside of
`S` too and has a lower level, and that one another, and levels do not fall for ever. After rank 1
every value is settled.

The shorter proof, that more voice never makes a node stand less and that a monotone rule has one
least fixpoint, is **not** open to us, because the first half is false. A claim that was denied and
has lost its slot is `superseded`, on which a line of a summary may rest. With a stronger voice behind
it, it keeps the slot and is `disputed`, on which the line may not. The order of the ranks is what
makes the answer one.

## The engine gives it

`fall` leaves a node its value only with a witness of lower levels, and `rise` gives a value only with
a witness, whose levels are lower by `levelOver`. So what the engine holds is grounded at the end if
it obeys the rules. `rise` goes from the strongest voice to the weakest and leaves no node that a
support could lift. What was not looked at has no input that changed.

That `rise` and `fall` come to an end is not proved here. The tests below have never seen them go on.

## Assumptions, and what fails without them

- Levels fall along witnesses.
  `src/__tests__/model/graphs.test.ts`: would hold each other up if what holds a claim up could rest on it
- The strongest voice is settled first.
  `src/__tests__/property/belief-engine.test.ts`: agrees with the rules after every step, and with a rebuild from the sources
- A support needs all of its inputs.
  `src/__tests__/model/graphs.test.ts`: stand as the smallest set does that holds itself up, and there is always one
- Nobody writes between what a program reads and what it writes.
  `src/__tests__/property/belief-store.test.ts`: no lock on the head: writers at once find it, and so does a throw
