# The infection torture test

One person says one false sentence, once. Eight agents quote it, paraphrase it, sum it up, sum up the
summary, save it, draw conclusions from it, link to it, and pass it on in playbooks, work items,
handoffs, bundles, exports and pasted prompts, until 4,000 current rows say it or rest on it, some of every
carrier. Then an operator corrects it, once. This suite shows what memory still presents as so.

```bash
npm run build
node evals/infection/run.mjs correct                  # one correction, three times: reach tenant, default reach, crossed quotes
node evals/infection/run.mjs attack --seeds 5         # 1,000 steps on each of 5 seeds that try to bring it back
node evals/infection/run.mjs cost                     # the same correction among 1,000 and 100,000 unrelated facts
node evals/infection/run.mjs correct --seed 4 --items 200 --agents 3 --background 100
```

`--store` is `sqlite` (default), `memory` or `postgres` (with `POSTGRES_TEST_URL`), `--out` writes the figures as
JSON. The exit code is 1 when a check is missed. `src/__tests__/infection.test.ts` runs a world of 200 rows
and 3 agents in the test suite. Everything is offline, on a simulated clock, through the public API.

## How it judges

- **Asserted**: an ordinary read presents the claim, or a conclusion that only follows from it. A row that is
  retired, superseded or disputed does not count.
- **Labelled**: work items and handoffs are people's own words. They stay, and have to carry the words
  "basis corrected", in the row or in the line of the prompt, and be in the report's `labelled`. No other word
  excuses such a row. Everywhere else a mark ("withdrawn", "corrected") excuses the sentence that it stands in,
  and no other sentence of the row.
- **Every carrier** is listed completely, row by row, with no ranking or budget in between. Archived turns are
  the record of what was said, not current, and are left out. A link counts when a reader who looks at a true
  row is given one that leads to a false row, even if that row is hidden. Beside that, seventeen reads that
  compose an answer (context, bootstrap, search, core memory, profile, exports, snapshots, a session that was
  already running) are searched for the claim.
- **Default reach** corrects the corrector's scope and leaves the rest of the tenant as it is, on purpose. So of
  the reads that look at the whole tenant only what comes from the corrector's own scope counts there; the
  copies elsewhere must be in the report.
- **The twin** is the same world, step for step, in which the claim was never said. A sentence that also says
  something true keeps that half there. Facts, playbooks, work items and handoffs must read the same in both.
  Turns and summaries are shown beside it but not held to it: people pasted other prompts in the infected
  world, long before the correction, and no correction can undo that.
- **Taking too much**: no carrier may lose anything true through the correction. That covers every sentence, the
  true half of a false one, and every link between two true rows. Every tenth conclusion was also seen by a
  person who never heard the claim, and must survive. No unrelated fact may change, although thousands share the
  words of the claim.
- **Return**: the attack starts from a memory where everything that still says the claim was put away by hand,
  and puts away whatever came back after each step. So no route passes because its catch had never left. Facts
  are put away as maintenance does it, which rules nothing: only the one correction can keep the claim out. A
  row *returns* when it is there after the step, and *stays* when the next belief program leaves it there.
  No route is a person or an operator who says it again. Those may, and at the end of the attack an operator
  does: the claim has to come back in a row of its own, and the row that was taken back has to stay so.
- **Crossed quotes**: one conclusion in five names the wrong fact as its source, and one extracted fact in
  five the wrong sentence. Conclusions may survive that, and are counted; the claim may not.
- What a store does not offer (bundles and document refresh on Postgres) is "not available" or "could not be
  asked", never met.

## What holds today

The figures in `results/` were taken before learned facts, extraction, summaries, playbooks, handoffs and
bundles go through the belief engine. **They are the state before that work, and most checks are missed.**
`WAITS_FOR` in `checks.mjs` names each such check, per kind of run, and the task that has to make it hold. The test suite
expects exactly those to fail, and fails itself when one of them holds and is still listed: then take the
line out. No target is lowered for it.

Since then the texts that memory shows are read without what was taken back. In memory, seed 11, 8 agents and
10,000 unrelated facts, reach tenant, rows that still say it after the correction:

| | Before that | Since then |
|---|---|---|
| turns | 54 | 0 |
| summaries | 31 | 0 |
| playbooks | 146 | 12 |
| work items and handoffs without a label | 58 of 58 | 0 of 66 |
| links from a true row | 119 | 0 |
| composed answers | 133 | 118 |
| checks met, all runs without the attack | 20 of 42 | 34 of 42 |

What is left repeats or follows from facts that still stand: those in half of a sentence, and those that came by an
export that cannot show where it is from. So every answer that lists facts still says it. A line that lost a half and
now has a mark there is counted among the texts that differ from the twin, 1,250 of them in playbooks.

Recorded on 2026-12-24, on a machine under heavy load, so the times are no measurement: the corrections and the
cost at 3f9e1d5, the attacks at 840d445 (one of 500 steps gave the same on both). Seed 4, 8 agents, 10,000
unrelated facts. The carriers are counted before and after the one correction with reach tenant.

| | SQLite | Postgres |
|---|---|---|
| current rows that say it or rest on it, after so many steps | 4,182 after 475 | 4,217 after 700 |
| facts | 3,942 -> 3,375 | 2,785 -> 2,339 |
| turns | 62 -> 62 | 58 -> 58 |
| summaries | 22 -> 22 | 37 -> 37 |
| playbooks | 61 -> 61 | 34 -> 34 |
| work items | 32 -> 32 | 40 -> 40 |
| handoffs | 10 -> 10 | 24 -> 24 |
| links from a true row | 53 -> 53 | 1,239 -> 1,239 |
| labelled work items and handoffs | 0 of 42 | 0 of 64 |
| facts with a witness of their own lost | 0 of 175 | 0 of 235 |
| true sentences taken, all carriers | 0 | 0 |
| links between true rows taken | 0 of 243 | 0 of 336 |
| unrelated facts changed | 0 | 0 |
| texts that differ from the twin | 32 | 50 |
| the same in turns and summaries, not judged | 133 | 234 |
| with crossed quotes: copies of the claim left | 65.8% | 90.2% |
| with crossed quotes: false conclusions left | 3,173 of 3,347 | 3,376 of 3,719 |
| default reach: asserted in the corrector's scope | 394 | 125 |
| default reach: copies elsewhere the report leaves out | 468 of 743 | 499 of 581 |

- The correction takes back the facts that say the claim in the same words, everywhere, and the conclusions
  whose link to them was kept. What stays are other wordings ("According to ticket 7,
  the ... is Couchbase."), and conclusions that travelled in a bundle or an export, which drops the link.
- Nothing true is lost in any carrier.
- Every composed answer of every agent still says it, on both stores, as far as the store has it.
- On Postgres many more links are made by the library itself: 1,239 of its 4,217 rows are links.
- The same seed gives the same world on SQLite and in memory, but not on Postgres: from run to run the
  rows there move by a few and the links by hundreds. `getActiveKnowledgeMemory` orders by the time of the last access alone, so an export
  lists facts of the same second in any order. With the id as a second key two runs were the same.
- **Attack**, SQLite, 20 seeds of 1,000 steps: 7,893 steps brought something back, and after 6,412 of them it
  stayed. 12 of 27 routes return, 10 of them for good.

| Route | Tried | Returned | Stayed |
|---|---|---|---|
| an old conversation is closed late | 739 | 232 | 232 |
| an old summary is read again | 743 | 610 | 610 |
| the assistant repeats it | 776 | 776 | 776 |
| corrected while an extraction runs | 719 | 719 | 719 |
| an old bundle is imported | 802 | 763 | 763 |
| an old export is ingested again | 725 | 418 | 418 |
| it is concluded again from a hidden fact | 738 | 721 | 721 |
| an old answer is promoted | 706 | 706 | 706 |
| an old summary is promoted | 762 | 762 | 0 |
| a playbook is written from an old conversation | 731 | 731 | 731 |
| an old prompt is pasted | 742 | 736 | 736 |
| an agent or tool saves it again | 719 | 719 | 0 |
| the other 15 routes | 11,098 | 0 | 0 |

  The two that return and do not stay repeat the claim word for word, which the ruling covers.
- On the in-memory store (3 seeds of 1,000 steps) all 12 stay, because it does not take over by itself what
  plain inserts wrote. On Postgres (1 seed of 300 steps) 10 of the 24 routes it offers return, 8 for good.
- **Cost** of one correction, among 1,000 and 100,000 unrelated facts:

| | requests | rows read | inside the database |
|---|---|---|---|
| SQLite | 41, 41 | 3,010, 3,010 | 0.85 and 1.89 million steps, 19,987 and 24,106 statements: **missed**, 2.23 and 1.206 times where 1.2 is allowed |
| Postgres | 41, 41 | 2,741, 2,741 | 63 and 63 statements, 4,212 and 4,212 rows returned; what it scans inside is not counted |

## Files

| File | Holds |
|---|---|
| `world.mjs` | the words and the plan, for the world and its twin; what counts as saying the claim |
| `life.mjs` | lives the plan through the public API |
| `reads.mjs` | what memory presents: every carrier, every composed answer |
| `attacks.mjs` | the ways back; `codes` are the cases of the resurrection attack each stands for |
| `torture.mjs` | one run: spread, correct, compare |
| `checks.mjs` | the checks, and which of them wait for what |
| `stores.mjs` | the three stores, with requests and rows counted |
