# A context without reading every fact

`core/select.ts` chooses the best facts for a context. It reads them by cells and stops early. What it
chooses is what scoring every fact would choose, in the same order.

## Proof

All facts of a cell are alike in what a score is made of, but for three things: the words of the
question, the link to an objective, and when the fact was used last. A cell gives its facts used last
first, and states the best numbers that any of them has.

**No unread fact scores more than the bound of its cell.** Hits of the question are read before
anything else, so an unread fact has nothing for words. The bound counts trust as the upper end of its
grade and contradiction as the lower. The use counts as that of the last fact read, or of the cell
before the first, and what is unread was not used later. Every weight is zero or more, so better
numbers give no lower score. The penalty for the type is the same for the whole cell, and one for a
taken slot only takes away.

The link to an objective counts as full, until the store is asked. It then names the facts that are
linked the most, which are read, and says how much any other can be. It is asked twice, for all facts
and for those outside of the slots that were taken by then. So there are two bounds: one for facts in
these slots, less the least penalty that any of them has now, and one for all others.

**The loop stops with the best.** It reads on while the bound of some cell is above the best score
that is known, or equal to it while the next unread fact could win the tie. When it stops, every unread fact
scores less, or the same and comes later. Each round reads a fact, finishes a cell, or asks for links,
and it asks again only after twice as many facts, so it does stop.

**The next choice begins as well.** A choice only takes facts away, the chosen one and those of
other scopes that say the same, and adds penalties. Bounds hold for what is unread, whatever was taken.

With a weight below zero the bound is infinite, and everything is read.

## Assumptions, and what fails without them

- A page holds the facts used last, and the bound is that of its last fact.
  `src/__tests__/model/selector.test.ts`: chooses what it would with every fact read, however long a cell is
- Of equal scores the one used last wins, then the newest.
  `src/__tests__/model/selector.test.ts`: chooses what it would with every fact read, however long a cell is
- A cell says no less than its best fact has, no fact is outside of the cells, and no page leaves one
  out.
  `src/__tests__/property/selection.test.ts`: notices a cell that is said to hold less trust than it does
  `src/__tests__/property/selection.test.ts`: notices a missing cell
  `src/__tests__/property/selection.test.ts`: notices a page without its last fact
- No fact that the store did not name is linked more than it says.
  `src/__tests__/property/selection.test.ts`: notices a link that is said to be lower than it is
- Hits are read first.
  `src/__tests__/property/selection.test.ts`: are those that scoring every fact would choose
- No weight is below zero, or all is read.
  `src/__tests__/property/selection.test.ts`: are those that scoring every fact would choose
