# What was checked in every order, and what was proved

Memory is written by several processes at once, and each may stop at any point. Tests that race real
processes find some of what can go wrong. The checks here look at every order there is, within bounds
that are named below. Where no bound would do, there is a proof.

| Proof | Says |
| --- | --- |
| [least-fixpoint.md](least-fixpoint.md) | Claims that rest on each other have one right standing, and none holds itself up. |
| [corrected-is-never-said.md](corrected-is-never-said.md) | After a correction everything stands as if the words had never been said. |
| [stream-order.md](stream-order.md) | Who has read up to an event has missed none before it. |
| [selector-bound.md](selector-bound.md) | A context chosen without reading every fact is the one that reading them all gives. |

Each proof lists what it assumes, with a test that fails without it.

## The models

`src/__tests__/model/explore.ts` visits every state that a model can reach, the nearest first, so that
what it finds comes with a shortest way there. `npm test` lets everybody call twice. With
`MODEL_COMPLETE=1`, everybody calls four times:

| Model | Who | States, 2 calls each | States, 4 calls each | Faults |
| --- | --- | ---: | ---: | ---: |
| Claims and handoffs of a job, free at first | 3 agents, who may stop | 34,006 | 508,185 | 0 |
| The same, held at first | | 38,069 | 523,039 | 0 |
| The same, lapsed at first | | 8,820 | 120,925 | 0 |
| The event log, for who follows it | this version, 5.1.0 and a reader | 3,927 | 60,555 | 0 |
| for who asks about a second | | 41,542 | 2,685,031 | 0 |
| for who goes back to an event | | 10,731 | 374,427 | 0 |
| The first writes of a tenant, for who follows | | 6,741 | 114,693 | 0 |
| for who asks | | 75,589 | 5,063,449 | 0 |
| for who goes back | | 17,044 | 610,030 | 0 |
| Saying, compacting, extracting, correcting | a person and 2 processes, who may stop | 6,745 | 3,838,705 | 0 |
| The word index of Postgres | this version once, 5.1.0 twice | 182,990 | 4,058,078 | 0 |
| | this version twice, 5.1.0 once | 112,153 | 1,941,167 | 0 |

The model of claims and handoffs has no rules of its own: it runs the operations of
`adapters/shared/domain/coordination.ts`, and models only the tables, the lock and the commit. The
other three are written after the code that they name.

What must hold: a job has one owner, who is the one that was told so. An offer ends once. An event
never turns up where the log was read already. A second that is over stays as it was. A cut has all
of a change or nothing. A turn is under one summary. Of two answers to one question one is true, the
last that nobody took back. No summary counts as read before its facts are there. Every text is in the
index as it is, or waits.

Each rule that this rests on can be switched off, and then the model finds the fault:

| Without | Steps | What happens |
| --- | ---: | --- |
| the lock and the comparison (check, then write) | 4 | an offer is turned down that was taken back |
| asking which claim it is, not only whose (no token) | 5 | somebody was told that a job is theirs, and it is not |
| the lock before the number of an event | 5 | an event comes in where the log was read already |
| looking again whether turns are free | 5 | a turn is under two summaries |
| reading facts and rulings at the commit | 3 | two answers are true |
| marking a summary in the transaction of its facts | 3 | it counts as read, and nobody knows what it says |
| the trigger of the word index waiting for who indexes | 8 | the index has a text as it was |

## The real code

The same calls on real stores. What both callers are told, every row and every event has to be one of
the ends that the model has.

| What | Schedules | Not as the model |
| --- | ---: | ---: |
| 759 pairs of calls about a job, in memory, both orders | 1,518 | 0 |
| on SQLite, one call let in before each statement of the other | 24,150 | 0 |
| on Postgres, every order of the statements | 29,174 | 0 |
| Two writers, one of them 5.1.0, and a reader of the log on Postgres | 672 | 0 |
| This version and 5.1.0 writing texts, for the word index of Postgres | 328 | 0 |
| 32 pairs of manager calls in memory, and each stopped everywhere, at most 2 switches forced | 6,935 | 0 |
| the same on SQLite | 12,376 | 0 |
| the same pairs on Postgres, at every statement, at most 1 switch forced | 4,198 | 0, see below |

5.1.0 had 26,551, 5,181 and 3,947 schedules on Postgres, on SQLite and for the manager, of other calls
and with another explorer, so the numbers do not compare one by one.

The rows for the manager are from after the repair of the first fault below. On Postgres the six pairs
that start from a conversation were run again after it, 1,515 schedules. The other pairs, which the
repair does not touch, are counted as they ended before it.

On Postgres, orders that differ only in steps that cannot matter to each other count once. A manager
schedule stops at each call of the store or a model, on Postgres at each statement. Its ends are
compared with those of the two calls made one after the other.

## Found

- **A turn that was stored failed its call**, up to ba66689. Two processes work on one session. One says
  something while the other compacts, and both would compact. If the other took some of the turns but
  not all, `processTurn` and `processExchange` failed with a conflict although the turn was stored. Who
  tried again said it twice, and what this compaction would have learned waited for the next turn. Now
  the manager looks at what is left and compacts that, if it is still due. "a turn that is said while
  another process compacts" in `manager.test.ts` is its smallest schedule. `commitCompaction` and
  `compactTurns`, called by a host with turns of its own choice, still refuse turns that are partly taken.
- **A branch at an event inside a correction showed both answers**, up to d0022ca. Since events that are
  written at once are one cut (d4e4155), it does not, and the test for it passes.

## Outside of the bounds

- More than three callers, four calls each or two calls at once on a real store. More forced switches.
- More than one job, one question, one tenant, or three texts. Calls of different tenants share no row
  but the sequence of event ids.
- Sentences whose meaning has to be understood. The models start where it is settled which facts
  contradict each other.
- What a database may do that it promises not to: losing a commit, or giving a lock twice.
- A clock that is set back between two events of one second. See [stream-order.md](stream-order.md).
- Ends of calls that take forever. The explorer notices when nobody can go on, not when somebody is
  never let on.

## What other tests prove already

These are not repeated here.

- `property/laws.test.ts` races two random calls of every kind on Postgres and asks for less: that both
  end well, that a reader misses no event, that the watermark is the last one.
- `counterexamples/postgres.test.ts` has the smallest schedule of each fault that 5.1.0 had (CONC-1 to
  CONC-6, CONC-11, CONC-25, FL-14).
- `concurrency/` runs many callers at full speed, without a chosen order.
- `property/belief-engine.test.ts` and `belief-correct.test.ts` hold the engine against a second
  implementation of its rules, on random histories with all voices.
- `whole-changes.test.ts` looks at every event of every kind of change, on all three stores.
- `belief-branch.test.ts` compares a branch with the store that did the same.

## Running it

```sh
npx vitest run src/__tests__/model                # the small bounds, without Postgres
export POSTGRES_TEST_URL=postgres://…
MODEL_COMPLETE=1 npx vitest run --config vitest.postgres.config.ts src/__tests__/model --maxWorkers=2
```

The complete run of 25 December 2026, at ba66689, took 39 minutes with two workers on a laptop that had
other work. All 155 tests passed; one of them held the first fault above as it was then. The manager
was swept again after its repair, as said above.
