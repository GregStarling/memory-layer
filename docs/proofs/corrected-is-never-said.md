# What was corrected is as if it had never been said

Somebody corrects a claim. Afterwards every claim stands as it would if the words behind the wrong one
had never been heard and the correction had been said in their place. `core/belief/correct.ts` does
not recompute history for that. It withdraws the words, and this says why that is enough.

## Proof

Let `W` be the sources that say the claim within reach. The correction withdraws each of them, rejects
the claim, and says the new one.

1. A withdrawn source is `rejected` (`setSource`), so it lends nothing.
2. A support that has it among its inputs carries nothing, since a support is worth its weakest input.
   It lifts no node, and is no witness.
3. Its words do not count either: `judge` passes over a word that has a rejected source. So they
   deny nothing, hold no slot, and are nobody's last word.
4. The rules thus say the same as for a graph without `W` and without every support that has an input
   in `W`. That is the graph of a history in which the words were never heard: nothing else was ever
   drawn from them.
5. A graph has one grounded answer ([least-fixpoint.md](least-fixpoint.md)), so both have the same.
6. The ruling itself speaks only of the claim, to which without `W` there are no words. What was
   concluded for it before is struck by the ruling, so that it stays out as well.

Reading the same text again finds the same stretch, which overlaps the withdrawn one in whatever words
it is told, and is withdrawn by the same ruling.

## What it does not say

- The log, the rows and the receipts of the past stay as they were. That is what makes it possible to
  ask what was believed before.
- Later words of the same or a higher voice end the ruling. They are new, and count.
- Numbers of rows and times of writing differ from those of the history without the words.
- Rows from before the upgrade name no words of their own. They fall as one thing.

## Assumptions, and what fails without them

- Withdrawn words count for nothing.
  `src/__tests__/belief-correct.test.ts`: a correction leaves what there would be without the words, and reading them again brings nothing back
- A conclusion names everything that it was drawn from. For what a host stores itself, that is up to
  the host.
  `src/__tests__/belief-correct.test.ts`: a correction leaves what there would be without the words, and reading them again brings nothing back
- Words are known by where they were said, not by how they are told.
  `src/__tests__/property/belief-engine.test.ts`: never believes other words for a withdrawn stretch
- Who corrects has no lower voice than who spoke. A model only proposes.
  `src/__tests__/belief-correct.test.ts`: a model cannot change the standing of what people support
- All of a correction is stored, or none of it.
  `src/__tests__/belief-correct.test.ts`: a failure at any request leaves the store as it was
