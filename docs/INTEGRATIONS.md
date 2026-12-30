# Integration Guide

## Core Choices

Pick the narrowest integration surface that fits your system:

- Package API: best for Node apps and AI IDE extensions
- HTTP API: best for polyglot services and hosted memory
- MCP server: best for tools that already use MCP

## AI IDE Pattern

Use `createMemoryRuntime()` to inject prompt-ready context before each model call and persist the exchange afterward:

```ts
const prepared = await runtime.beforeModelCall(userInput);
const result = await model(prepared.prompt);
await runtime.afterModelCall({
  userInput,
  assistantOutput: result,
});
```

## Hosted Service Pattern

Run one HTTP service and route each request into its own scope:

- `tenant_id`: customer or org
- `system_id`: product surface
- `workspace_id`: shared project memory
- `scope_id`: thread, task, run, or conversation

Operational contract:

- Use a single SQLite-backed service when one process should own writes.
- Use Postgres-backed hosting when multiple workers or agents need concurrent shared-memory writes.
- Use `collaboration_id` when memory must be intentionally shared across distinct systems without collapsing all workspace memory together.

## Autonomous Agent Pattern

Use the `autonomous_agent` preset, aggressive compaction, work-item tracking, and periodic maintenance:

```ts
await manager.trackWorkItem('Finish migration rollout', 'objective', 'in_progress');
await runtime.afterModelCall({ userInput, assistantOutput });
await manager.runMaintenance();
```

## Who is speaking

A stored turn is in a voice, and the voice decides what it can change. By default a turn in the role
`user` is a person's and one in the role `assistant` a model's. Agents that write turns as `user` are
believed like people, so tell them apart:

```ts
const memory = createMemory({
  voiceOf: (turn) => (turn.actor.startsWith('agent:') ? 'model' : turn.role === 'user' ? 'person' : 'model'),
});
```

Over HTTP the key says who speaks (`key:tenant:model:id=planner` in `MEMORY_API_KEYS`); an MCP server
takes `MEMORY_MCP_VOICE` and `MEMORY_MCP_PRINCIPAL_ID`. See [SECURITY.md](SECURITY.md#who-is-speaking).

## Answers that can be replayed

`getContext()` returns a `receipt` of what the answer was built from. Pass it on when the answer is
stored, and [`replay`](BELIEF.md#would-the-answer-have-been-different) can say what the answer would have
been without something. `createMemoryRuntime()` does this by itself.

```ts
const context = await memory.getContext(question);
const answer = await model(context);
await memory.processTurn('assistant', answer, 'assistant', context.receipt);
```

## Coordinating agents

Work items, claims with a lease, handoffs and playbooks are kept beside the facts.

```ts
const item = await memory.trackWorkItem('Deploy the canary', 'objective', 'open');
const actor = { actor_kind: 'agent', actor_id: 'deployer', system_id: null, display_name: null, metadata: null };
const claim = await memory.claimWorkItem({ workItemId: item.id, actor, leaseSeconds: 600 });
await memory.renewWorkClaim(claim.id, actor, 300);
await memory.releaseWorkClaim(claim.id, actor, 'done');

const handoff = await memory.handoffWorkItem({
  workItemId: item.id,
  fromActor: actor,
  toActor: { ...actor, actor_id: 'monitor' },
  summary: 'Canary deployed. Watch it for 30 minutes.',
});
await memory.acceptHandoff(handoff.id, { ...actor, actor_id: 'monitor' });
```

## What each agent may see

A context contract is a named lens: how wide to look, which classes of fact, how much trust and how many
tokens. Invariants are put into every context apart from what was ranked.

```ts
const memory = createMemory({
  contextContracts: {
    planner: { view: 'workspace_shared', crossScopeLevel: 'workspace', minimumTrustScore: 0.75 },
    executor: { view: 'local_only', crossScopeLevel: 'scope', knowledgeClasses: ['constraint'] },
  },
  invariants: [
    {
      id: 'prod-data',
      title: 'Production data safety',
      instruction: 'Never delete production data without explicit approval.',
      severity: 'critical',
      scopeLevel: 'workspace',
    },
  ],
});
await memory.getContext('rollback plan', { contract: 'planner' });
```

`putContextContract`, `putContextInvariant` and `setContextEscalationPolicy` change them while running.
When an agent asks for a wider context, the escalation policy approves, refuses or flags it for a person.

## Looking back

```ts
const then = await memory.getContextAt(timestamp, 'deployment status');
const changed = await memory.diffState(from, to);
for await (const event of memory.streamChanges({ signal })) console.log(event.event_type, event.entity_id);
```

- An answer about a time holds what had been recorded by the end of that second, in the order of
  recording. A row imported later with an older date is not in it. Asking writes nothing.
- A replayed context ranks by words only, so its order can differ from that of a live one.
- `exact: false` includes a reason when the second is still open, a write may be in progress,
  or an older store lacks recording times. Clock rollback can make time boundaries ambiguous
  even after a read returned `exact: true`. Use the event cursor for a stable position in the log.

## Operations that need a model

`reflect()`, `searchEpisodes()`, `summarizeEpisode()` and `createPlaybookFromTask()` throw
`ProviderUnavailableError` without one (`summarizer: 'openai'`, `extractor: 'openai'`, or a
`structuredClient`). `derive()`, `getGraphReport()`, `lintKnowledge()`, `getCurationSummary()`,
`refreshDocuments()`, `exportBundle()` and `exportAsMarkdown()` run offline.

## Python

The client of the HTTP API covers turns, context, search, facts, work items, handoffs, looking back,
beliefs, playbooks, bundles and health, in a plain and an async form. Context contracts and invariants are
managed from Node or over HTTP.

```python
from memory_layer_client import MemoryClient, MemoryRuntimeClient, MemoryScope

client = MemoryClient("http://localhost:3100",
                      default_scope=MemoryScope(tenant_id="acme", system_id="agent", scope_id="s1"))
result = MemoryRuntimeClient(client).run_turn("What constraints apply?", lambda prepared: call_model(prepared.context))
```

## Framework Adapters

The repo now ships tested integrations for:

- Claude-adjacent agent wrapping via `wrapClaudeAgentModel()`
- OpenAI/Claude tool-call surfaces via `createOpenAIMemoryTools()` and `createClaudeMemoryTools()`
- Vercel AI SDK middleware-style wrapping via `wrapVercelAIModel()`
- LangChain chat-history style bridging via `createLangChainMemoryBridge()`

Runnable examples:

- `examples/autonomous-agent.ts`: Claude-style lifecycle wrapping without requiring a provider SDK just to understand the flow
- `examples/tool-calling-agent.ts`: OpenAI-compatible tool surface
- `examples/langchain.ts`: LangChain memory variable bridge
- `examples/multi-agent-postgres.ts`: real Postgres-backed shared memory using `MEMORY_DATABASE_URL`
- `clients/python/`: hosted Python client helpers for service-oriented deployments
