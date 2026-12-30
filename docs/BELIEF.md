# Debugging what an agent believes

Everything memory holds came from something somebody said, or from something made of that.
`memory.belief` keeps the link. For each fact it can tell which sentences hold it up, who said them,
what speaks against them and what a person or operator has ruled about them.

That one record answers the questions you have when an agent acts on something false: why does it
believe this, since when, whose words were they, what else rests on them, and what changes if they go.

A correction is not an edit. It is one more thing that was said, with the weight of whoever said it.
The old words stay in the store; what rested on them is worked out again. So a correction can be tried
first, undone later and explained afterwards.

`memory.belief` is experimental: its shape may still change. It needs no model, no key and no network.
The blocks below are one program, from top to bottom, and the tests run it. Under a block stands what
it prints.

## A fact, and a decision made from it

```js
import { createMemory } from 'ai-memory-layer';

// Every turn is read for facts at once, so that this page can be followed from top to bottom.
const now = { softRetainTurns: 0, hardRetainTurns: 0, floorTurns: 0, floorTokens: 0 };
const memory = createMemory({ embeddingGenerator: false, policies: { monitor: now } });

await memory.processTurn('user', 'The billing database is MySQL.', 'ann');
await memory.processTurn('user', 'The office is in Paris.', 'bob');
await memory.forceCompact();

const question = 'Which database does billing use?';
const context = await memory.getContext(question);
await memory.processTurn('assistant', 'MySQL, so back it up with mysqldump.', 'assistant', context.receipt);

const facts = (await memory.listKnowledge()).items;
const mysql = { kind: 'fact', id: facts.find((fact) => fact.fact.includes('MySQL')).id };
for (const fact of facts) console.log(`${fact.knowledge_state}: ${fact.fact}`);
```

```text
trusted: The billing database is MySQL.
trusted: The office is in Paris.
```

The receipt is what the answer was built from. An answer that is stored with one can be replayed, and a
correction names it.

## Why do you believe that?

`why` gives the sets of statements that hold a fact up, each enough by itself. `blame` gives the words
that completed the first of them.

```js
const why = await memory.belief.why(mysql);
console.log(why.standing, `by ${why.voices} voice`);
for (const set of why.sets) for (const words of set) console.log(`${words.origin} (${words.voice}): ${words.text}`);

const blame = await memory.belief.blame(mysql);
console.log(`${blame.grade}: ${blame.cause.origin}`);
```

```text
trusted by 1 voice
ann (person): The billing database is MySQL.
recorded: ann
```

`when` gives the times in which it was believed, and `dependents` what rests on a fact, a turn or
everything one speaker said.

```js
for (const time of await memory.belief.when(mysql)) console.log(time.standing, time.to ? 'ended' : 'still');

const rests = await memory.belief.dependents({ origin: 'ann' });
console.log(rests.total, rests.byKind);
```

```text
trusted still
2 { summary: 1, fact: 1 }
```

## Since when, and what would have changed it?

`bisect` takes a test of the past and finds the event at which its answer changed, by trying about
twenty points in time for a million events.

```js
const saidMySQL = async (view) => (await view.facts()).items.some((fact) => fact.fact.includes('MySQL'));
const found = await memory.belief.bisect({
  good: { event: '0' },
  bad: { event: context.receipt.cut },
  test: saidMySQL,
});
console.log(`turned by an ${found.turnedBy}: ${found.cause.origin} said "${found.cause.text}"`);
```

```text
turned by an event: ann said "The billing database is MySQL."
```

`smallestChange` looks for the fewest words without which a belief, or a decision of yours, would have
been another.

```js
const smallest = await memory.belief.smallestChange({ ref: mysql });
console.log(smallest.claim, smallest.sets.map((set) => set.map((ref) => `${ref.kind} ${ref.id}`)));
```

```text
smallest [ [ 'turn 1' ] ]
```

## Try it first

A branch is a copy of memory, now or at an earlier point. Nothing done to it reaches the store.

```js
const fix = { kind: 'wrong', to: 'The billing database is PostgreSQL.', reason: 'checked the server' };
const branch = await memory.belief.branch();
await branch.correct(mysql, fix);
for (const change of await branch.diff()) console.log(change.ref.kind, change.before, '->', change.after);
console.log('memory itself:', (await memory.belief.why(mysql)).standing);
```

```text
summary provisional -> rejected
fact trusted -> rejected
fact null -> trusted
memory itself: trusted
```

`dryRun: true` on `correct` or `forget` gives the report of a correction without making it.

## Correct it once

```js
const report = await memory.belief.correct(mysql, fix);
console.log(report.status, 'hidden:', report.hidden.map((ref) => ref.kind));
console.log(report.leftTheStore);
console.log(report.notReproducible.map((item) => item.why));
for (const fact of (await memory.getContext(question)).relevantKnowledge) console.log(fact.fact);
```

```text
applied hidden: [ 'fact', 'summary' ]
[ 'turn 3 was answered with it' ]
[ 'what would have been written without these words is not known' ]
The billing database is PostgreSQL.
The office is in Paris.
```

The report names what changed, what stood on other support, which answers had already been given, and
what cannot be made again: here a summary that a model would have to write anew. `leftTheStore` is what
no correction can call back.

## Would the answer have been different?

`replay` goes through recorded history again, as if something had never been said. It first replays
with nothing left out: only what comes out as it was recorded can show a cause.

```js
const decide = (seen) => (seen.relevantKnowledge.some((fact) => fact.fact.includes('MySQL')) ? 'mysqldump' : 'ask first');
const replayed = await memory.belief.replay({ without: [blame.cause.ref], decide });
console.log(`control ${replayed.control}, ${replayed.grade}`);
for (const { receipt, before, after } of replayed.decisions) console.log(`${receipt.question} ${before} -> ${after}`);
```

```text
control reproduced, demonstrated
Which database does billing use? mysqldump -> ask first
```

## Review a saved answer

Use [a kept answer](../README.md#when-an-answer-changes) to check a decision against
the current memory. Replay asks a different question. It reruns the decision at the time
it was made, with selected evidence removed.

## Take it back

Nothing was erased, so a correction can be undone.

```js
const undone = await memory.belief.restore(report.rulingId, { reason: 'that was the staging server' });
console.log(undone.status, 'back:', undone.restored.map((ref) => ref.kind));
console.log((await memory.belief.why(mysql)).standing);
```

```text
applied back: [ 'fact', 'summary' ]
trusted
```

### When one sentence contains two facts

Suppose the memory holds “Ticket 39 moved to Friday, and the owner of Beacon is Lee.”
If you correct the claim about Beacon, the ticket date stays trusted on its own.
The full sentence stays on file under its original ID. Undoing the correction restores that
record and retires the separate date unless another source also supports it. A second
correction can still apply to what comes back.

The importer checks earlier corrections even if the bundle predates belief history.
When a bundle and a correction have the same timestamp, the correction wins the tie.
An explicit later statement from someone with enough authority can change the answer again.

This works for independent clauses the reader can recognize. A condition, a shared qualifier,
or a pronoun that depends on the other clause can make a split unsafe. Check the result on a
branch first if the wording matters. A paraphrase can still escape a correction.

## Who may correct

Whoever speaks has a voice: `operator`, `person`, `tool`, `document` or `model`. A library call speaks
as the operator, because the host is trusted. A transport speaks as its key says, see
[SECURITY.md](SECURITY.md#who-is-speaking). A person or operator rules; a model, a tool or a document,
and a person against a higher voice, only propose. `memory.belief.as(principal)` speaks for somebody
else.

```js
const agent = memory.belief.as({ id: 'planner', voice: 'model' });
const proposal = await agent.forget(mysql, { reason: 'I doubt it' });
console.log(proposal.status, '-', (await memory.belief.why(mysql)).standing);

for (const open of (await memory.belief.proposals()).items) console.log(`${open.by.id} wants to ${open.proposes}: ${open.reason}`);
console.log((await memory.belief.confirm(proposal.rulingId, { reason: 'agreed' })).status);
console.log((await memory.belief.why(mysql)).standing);
```

```text
proposed - trusted
planner wants to reject: I doubt it
applied
rejected
```

## Was wrong, or has changed?

`kind` is required, because the two leave different pasts. `wrong` means it was never so: the claim and
the words for it are hidden. `changed` means it was so and no longer is: it stays true for its time, and
a question about that time still gets it.

```js
await memory.processTurn('user', 'The deploy day is Tuesday.', 'bob');
await memory.forceCompact();
const tuesday = (await memory.listKnowledge()).items.find((fact) => fact.fact.includes('Tuesday'));
const deploy = { kind: 'fact', id: tuesday.id };

await memory.belief.correct(deploy, { kind: 'changed', to: 'The deploy day is Thursday.', reason: 'new schedule' });
const [then] = await memory.belief.when(deploy);
console.log('now:', (await memory.belief.why(deploy)).standing);
const past = await memory.belief.branch({ at: { event: then.from.event } });
for (const fact of (await past.facts()).items) if (fact.fact.includes('deploy')) console.log('then:', fact.fact);
```

```text
now: superseded
then: The deploy day is Tuesday.
```

## Check the record

`verify` works out every standing again from the sources and names what differs from the stored one.

```js
const check = await memory.belief.verify();
console.log(`${check.wrong.length} wrong of ${check.checked} looked at`);
await memory.close();
```

```text
0 wrong of 21 looked at
```

## How sure it is

Answers about causes carry a grade, so that a guess does not look like a proof.

| Grade | What it takes |
|---|---|
| `demonstrated` | A control run with nothing changed gave the recorded result again, and leaving out only the named words changed it, with every step deterministic |
| `sampled` | The same with a model in the path: how often each result came out, over a number of runs |
| `recorded` | The link was written down when the step ran |
| `attributed` | A model or shared words named the link |
| `coincident` | Shown together, nothing more |
| `not_recorded` | From before the upgrade |

`demonstrated` means demonstrated in this memory, with this code. It does not say that the world works
that way.

## What cannot be reproduced

- What a model would have written from other inputs. Give `replay` a `rederive` function to try.
- What the agent was thinking. Only what memory showed it, and what it said, is recorded.
- Anything about a fact from before the upgrade: its origin was not written down.
- The code of the time. The code that runs now is used.
- Embeddings of a remote provider, which are not computed again.

Each report says in `limits` or `notReproducible` what it could not do.

## What it does not do

- It does not know what is true. It knows who said what, and who ruled.
- It does not recognise meaning. A falsehood said again in words that share nothing with the claim is a
  new claim.
- Where one sentence says two things that cannot be told apart, taking back one takes back both, and the
  report says so in `alsoSaid`.
- It hides; it does not erase. To erase, see [Erasing a tenant](DEPLOYMENT.md#erasing-a-tenant).
- A claim that was taken back stays out when a conversation repeats it. `restore` brings it back, and so
  does `learnFact`, which is your code saying it.

The same operations are served over HTTP (`/v1/beliefs/...`), MCP and the Python client, and some from
the command line (`memory-layer why|when|correct|branch|bisect|proposals`). A larger example, three years of five
agents and one false sentence, is in [examples/debug-your-past](../examples/debug-your-past/README.md);
`npm run demo:past` runs it.
