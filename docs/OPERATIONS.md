# Operations Guide

## Health Endpoints

- `GET /healthz`: process liveness
- `GET /readyz`: process readiness and active scope count
- `GET /v1/health`: per-scope memory counters
- `GET /v1/events`: server-sent events for memory activity

## Compaction and Maintenance

Use the admin surface for lifecycle operations:

```bash
curl -X POST http://localhost:3100/v1/compact \
  -H "Authorization: Bearer $MEMORY_API_KEY" \
  -H "x-admin-key: $MEMORY_ADMIN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"scope":{"tenant_id":"acme","system_id":"ai-ide","scope_id":"task-42"}}'
```

```bash
curl -X POST http://localhost:3100/v1/maintenance \
  -H "Authorization: Bearer $MEMORY_API_KEY" \
  -H "x-admin-key: $MEMORY_ADMIN_API_KEY"
```

Maintenance looks only at what is due, writes in sets and lets other callers in between. It changes a
fact only if it is still as it was found, and it never takes back what a correction or a caller put away.
Call `runMaintenance()` on a schedule; it also gives facts from before an upgrade their records
([Facts from before the upgrade](UPGRADING.md#facts-from-before-the-upgrade)). On SQLite one process owns
the file, and a long operation of one caller is waited for by the others.

## Backends

| Backend | For | Install | Search |
|---|---|---|---|
| In memory | tests, prototypes | nothing | words |
| SQLite | one process that writes | `better-sqlite3` | FTS5 and local vectors |
| PostgreSQL | several writers | `pg` | full text and, with `pgvector`, vector search |

## Configuration

| Preset | For | Compacts at (soft/hard turns) | Looks | Context budget |
|---|---|---|---|---|
| `ai_ide` | coding assistants | 18 / 30 | workspace | 8,000 tokens |
| `chat_agent` (default) | conversations | 14 / 24 | own scope | 4,000 tokens |
| `autonomous_agent` | long-running loops | 10 / 18 | workspace | 6,000 tokens |

`getContext()` trims to the budget and says what it left out. Set `tokenBudget: UNLIMITED_TOKEN_BUDGET`
to turn trimming off. `qualityMode` (`fast_adoption`, `balanced_memory`, `high_fidelity_memory`) sets how
much trust a fact needs and how long it is kept. `policies` overrides single fields of the monitor,
extraction, context and maintenance policies. `resolveEffectiveConfig(options)` shows what a set of
options comes to, and where each value came from.

Tokens are estimated from the number of characters. For exact counts install `tiktoken` and pass
`createTiktokenEstimator()` as `tokenEstimator`.

With `OPENAI_API_KEY` or `VOYAGE_API_KEY` set, embeddings come from that provider, and your text is sent
to it. Each provider call has a circuit breaker; when it is open, memory carries on without and reports a
`degraded_mode` event.

## Watching it

```ts
const memory = createMemory({
  onEvent: (event) => console.log(event.type, event.scope.scope_id, event.durationMs),
  redactText: ({ text }) => text.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[redacted]'),
});
```

## Scope Routing

Requests can resolve scope three ways:

1. `scope` object in the JSON body
2. Query parameters: `tenant_id`, `system_id`, `workspace_id`, `scope_id`
3. Headers: `x-memory-tenant`, `x-memory-system`, `x-memory-workspace`, `x-memory-scope`

Use body scope when the request already has a JSON payload. Use headers for shared gateways or framework middleware.

## Recommended Alerts

- Sustained growth in `activeTurnCount`
- Low or zero `knowledgeCount` for a workload that should learn
- Repeated `compacted: false` results during forced compaction
- Large `expiredWorkingMemory` or `retiredKnowledge` spikes during maintenance

## Data Hygiene

- Redact sensitive text at ingest using `redactText`.
- Prefer tenant and workspace boundaries that match your product’s isolation model.
- Export memory before major schema or provider changes.

## Importing an older SQLite export

Run `scripts/import-memory.mjs` from a checkout. The import is a transaction. A matching
fact from before a correction cannot supply a new statement by an authorized speaker.
If an active fact has the same normalized wording as a rejection or closure still in force
in its scope, import stops before writing any row. This check also applies to `--remap-ids`.
That option resolves numeric ID collisions only. Review a conflicting export in a separate
database. A paraphrase with different wording can still require manual review.
