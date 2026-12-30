# Who has seen an event has seen all before it

Events of a tenant are numbered. Whoever reads up to one number and later goes on from there misses
nothing, also while others write, and also while a process of 5.1.0 is one of them.

## Proof for Postgres

A write is one transaction. Before it takes a number it holds the row of its tenant in `memory_head`,
and Postgres lets go of that row when the transaction ends. For this version that is `lockHeads`. For
5.1.0, which knows nothing of the row, the trigger `memory_event_order` does it, and gives the event
another number once it has the row.

Let `a < b` be the numbers of two events of a tenant.

- Both in one transaction: they become visible together.
- In two: each held the row from before it took its number until its commit, so one had it first. The
  sequence only grows, so that was the one with `a`. It had ended before the other took `b`.

So `a` is visible wherever `b` is. The last number that somebody has read therefore stands for all
below it.

**The first event of a tenant** finds no row. Its number is the default of the column, which was taken
before the lock. It is kept only by the transaction that makes the row, so nothing of the tenant was
committed before. All who come later wait for that row, and then take a number that is higher.

**Times.** The trigger writes the later of the clock and the time of the last event, under the same
lock. So `recorded_at` never falls as the numbers rise. `created_at` is what the writer says, and may.

**A second that is over** is called exact in two cases: the log has an event of a later second, after
which none can have an earlier one, or nobody holds the row, and whoever takes it next reads a clock
that has gone on. The second case fails if the clock is set back in between. The model has the way
there, in eight steps, and nothing in the store prevents it.

## Proof for the others

On SQLite each write begins with `BEGIN IMMEDIATE`, which one connection to the file can hold at a
time. It stands for the row. In memory a call runs to its end before another begins.

## Assumptions, and what fails without them

- The number is taken under the lock.
  `src/__tests__/model/stores.test.ts`: gives who follows the log every event once, in order, at later writes, though 5.1.0 writes too
  `src/__tests__/model/stores.test.ts`: gives who follows the log every event once, in order, at the first writes of a tenant, though 5.1.0 writes too
- This also holds for the model of it.
  `src/__tests__/model/models.test.ts`: would lose an event for who follows when its id was taken before the lock
- The time is never before that of the last event.
  `src/__tests__/model/stores.test.ts`: never lets the time of the log fall, though the clock is set back
- Who asks about a second waits for whoever is writing.
  `src/__tests__/model/stores.test.ts`: calls a second exact only when nobody can still commit what was recorded in it
- SQLite takes its lock before it reads.
  `src/__tests__/model/stores.test.ts`: end as the model says, wherever one comes in between
