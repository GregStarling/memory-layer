# ai-memory-layer

Store an agent's conversations and facts in memory, SQLite or PostgreSQL. When an answer looks
wrong, trace it back to the words the agent saw. Try a correction on a copy, inspect what would
change, then apply it once to the facts and decisions that depend on it.

## Five minutes offline

These examples use ai-memory-layer 6.0.0. Version 5.1.0 predates the debugger.
Use Node.js 20 or later. To install from the [GitHub release](https://github.com/GregStarling/memory-layer/releases/tag/6.0.0), run
`npm install https://github.com/GregStarling/memory-layer/releases/download/6.0.0/ai-memory-layer-6.0.0.tgz`.

If you have an existing database, back it up and read the [upgrade guide](docs/UPGRADING.md)
before opening it. For a fresh start, save the JavaScript blocks below in order in a new
`try.mjs`, then run `node try.mjs` with an empty `memory.db`. SQLite needs the optional
`better-sqlite3` dependency. The examples disable remote embeddings and use no model or API key.

```js
import { createMemory, createMemoryRuntime } from 'ai-memory-layer';

const memory = createMemory({ adapter: 'sqlite', path: 'memory.db', scope: 'my-agent', embeddingGenerator: false });

await memory.processExchange('The billing database is MySQL.', 'Noted.');
await memory.learnFact('Deploys happen on Tuesdays.', 'constraint');

async function show() {
  const context = await memory.getContext('Which database does billing use?');
  for (const fact of context.relevantKnowledge) console.log(`${fact.knowledge_state}: ${fact.fact}`);
  for (const said of context.recall?.statements ?? []) console.log(`said by ${said.speaker}: ${said.text}`);
}
await show();
```

```text
trusted: Deploys happen on Tuesdays.
said by user: The billing database is MySQL.
```

The agent learned the wrong database. Correct it and ask why it changed.

```js
const fact = await memory.learnFact('The billing database is MySQL.', 'reference');
const mysql = { kind: 'fact', id: fact.id };
await memory.belief.correct(mysql, {
  kind: 'wrong',
  to: 'The billing database is PostgreSQL.',
  reason: 'checked the server',
});
await show();

const why = await memory.belief.why(mysql);
console.log(why.standing, `because: ${why.rulings[0].reason}`);
```

```text
trusted: Deploys happen on Tuesdays.
trusted: The billing database is PostgreSQL.
rejected because: checked the server
```

The agent no longer recalls the old sentence. The original stays in the log so you can undo the correction.

This example uses a stand-in for a model. The runtime builds the prompt and stores the reply.

```js
const runtime = createMemoryRuntime(memory);
const model = async ({ prompt }) => (prompt.includes('PostgreSQL') ? 'Use pg_dump.' : 'Use mysqldump.');
const { result } = await runtime.wrapModelCall(model, 'How do I back up the billing database?');
console.log(result);
await memory.close();
```

```text
Use pg_dump.
```

## Debug your past

Run `npm run demo:past` from this checkout. Five agents share a greenhouse for three simulated
years. A false claim from the first month leads to a flood. The [demo](examples/debug-your-past/README.md)
finds the source, tries the correction on a copy, then compares the repaired history with a run
where nobody made that claim. [The debugger guide](docs/BELIEF.md) walks through each operation.

### When an Answer Changes

Use `keep` to save an answer. Supply a reader that returns the answer from the context or
`null` when it cannot tell. Run this short example separately. It reads the last weekday
mentioned in a prompt and prints the old and new deploy days.

```typescript
import { createMemory, formatContextForPrompt } from 'ai-memory-layer';
const memory = createMemory({
  embeddingGenerator: false,
  answerFrom: (context) => formatContextForPrompt(context).match(/(?:Mon|Tues|Wednes|Thurs|Fri)day/g)?.at(-1) ?? null,
});
await memory.processExchange('We deploy on Friday.', 'Noted.');
await memory.getContext('When do we deploy?', { keep: 'release plan' });
await memory.processExchange('We deploy on Monday now.', 'Noted.');
const changed = await memory.callbacks.recheck('release plan');
console.log(changed?.said, changed?.now);
await memory.callbacks.close('release plan');
```

```text
Friday Monday
```

A change prompts review. Your application decides what to do. Saving an answer may call the
reader twice. `callbacks.pending()` checks up to 100 saved answers. Ordinary context reads make
no extra reader calls by default. The experimental `experimentalAutoRecheck: true` option adds
up to three checks per request and reports changes in `lookAgain`.

**Automatic checks missed the work target.** In [six simulated lives](evals/callback/PREREG.md),
a draft found 99.6% of useful changes and 98.0% of notices were accurate. After each session
it used 85.2% of the reader calls needed to ask everything again. The target was 5%.
That measure excludes calls during the session. The runs used a rule-based reader.
A model may give different answers and charge for every call.

## What it does

- **Keeps what was said, word for word**, with speaker, date and stance. A question brings back the
  sentences that bear on it, archived ones included.
- **Trusts by who said it.** One plain statement of a person is trusted. What a document says is shown,
  marked as unconfirmed. What an agent with the voice `model` teaches stays provisional. A question
  teaches nothing, and a supposition or a quotation replaces nothing.
- **Replaces only where it is sure.** Where only one value can stand, such as the billing database or the
  deploy day, the later one takes its place. Otherwise both are kept.
- **Explains a fact** by showing its source, when it became trusted and what depends on it
  (`memory.belief`, experimental).
- **Looks back.** `getContextAt`, `getFactsAt`, `diffState` and an append-only event log say what was
  known at a time, and `exact: false` where that cannot be told.
- **Coordinates agents** with work items, claims, handoffs and playbooks, and narrows what each may see
  with context contracts. See [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

## Where it runs

| Backend | For | Needs |
|---|---|---|
| In memory | tests, prototypes | nothing |
| SQLite | one process that owns the file | `better-sqlite3` |
| PostgreSQL | several processes that write | `pg`, and `pgvector` for vector search. Run `migratePostgres` once |

| Surface | Start |
|---|---|
| Node package | `createMemory()` |
| HTTP API | `npx memory-layer serve --transport http` |
| MCP server | `npx memory-layer serve --transport mcp` |
| Command line | `npx memory-layer inspect knowledge --db memory.db`, `npx memory-layer why 12 --db memory.db` |
| Python client of the HTTP API | `pip install ai-memory-layer-client` |

Default local search compares words and short character sequences. It can miss paraphrases.
**If `OPENAI_API_KEY` or `VOYAGE_API_KEY` is set, `createMemory()` uses that provider for embeddings and
sends it your text.** A model writes summaries and extracts facts only when you ask for it
(`summarizer: 'claude'` or `'openai'`, `extractor` likewise). `reflect`, `searchEpisodes`,
`summarizeEpisode` and `createPlaybookFromTask` need one.

Every record belongs to a scope of tenant, system, workspace, collaboration and task. A tenant is never
crossed, and a fact is private to its scope unless it is shared on purpose. The library trusts the code
that calls it. For server authentication, see [docs/SECURITY.md](docs/SECURITY.md) before you expose one,
and [docs/SCOPE_MODEL.md](docs/SCOPE_MODEL.md) for who sees what.

## Where it falls short

A correction follows recorded dependencies and recognized copies. A paraphrase can escape it.
A decision already acted on outside memory needs separate review. Historical queries can be
inexact when the original sources or their dates are missing. Replay checks what your code
would have done with different inputs. It cannot establish what would have happened in the world.

The implementation is still larger than 5.1.0. The [measurements](docs/RESULTS.md) show faster
retrieval on large stores and slower writes on small ones. Million-memory replay remains unverified.

## Handing experience to another agent

*Experimental.* If an agent makes the same kind of decision many times, `npx memory-layer experience`
compiles its log of decisions and outcomes into at most 2,048 tokens of lessons that another agent can
follow with an empty memory. It does not read what the memory manager stores. See
[docs/EXPERIENCE_COMPILER.md](docs/EXPERIENCE_COMPILER.md).

## Documents

| | |
|---|---|
| [BELIEF.md](docs/BELIEF.md) | why, since when, correct, try first, undo, and who may |
| [UPGRADING.md](docs/UPGRADING.md) | upgrading from 5.1.0 and going back |
| [INTEGRATIONS.md](docs/INTEGRATIONS.md) | runtimes, frameworks, coordination, governance, configuration |
| [DEPLOYMENT.md](docs/DEPLOYMENT.md), [OPERATIONS.md](docs/OPERATIONS.md) | servers, Docker, upkeep, erasing a tenant |
| [SECURITY.md](docs/SECURITY.md), [SCOPE_MODEL.md](docs/SCOPE_MODEL.md) | keys, voices, tenants, visibility |
| [API_TIERS.md](docs/API_TIERS.md) | what is in the package, and what is experimental |
| [PROMISES.md](docs/PROMISES.md) | guarantees, evidence, assumptions and known failures |
| [CHANGELOG.md](CHANGELOG.md) | every release |

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under MIT.
