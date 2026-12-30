# Security Guide

## Authentication

- `apiKey` (env `MEMORY_API_KEY`) protects the general HTTP surface with a single
  bearer token. This is the legacy mode: the key is treated as a **wildcard** —
  it may act on every tenant. On startup the server logs a one-time warning
  recommending migration to the tenant-bound registry below.
- `apiKeys` (env `MEMORY_API_KEYS`) is the tenant-bound key registry. Each key is
  pinned to a tenant (or `'*'`), a cross-scope ceiling, and an optional admin
  flag. Requests whose resolved scope names a **different** tenant are rejected
  with `403`. So are requests that would read wider than the key's ceiling,
  whether the level comes from the request, a profile view, a named contract or
  the server's own `crossScopeLevel`. The ceiling limits how far one request
  reads; it does not pin a key to one scope of its tenant. Prefer the registry
  for any multi-tenant deployment.
- `adminApiKey` (env `MEMORY_ADMIN_API_KEY`) separately protects force-compaction
  and maintenance endpoints via the `x-admin-key` header. This gate is
  independent of the registry `admin` flag and remains authoritative for admin
  routes. `preserveTrust` on a bundle import needs this key or a key marked
  `admin`.
- MCP transport is intended for local or already-trusted stdio integrations: any
  tool accepts a `scope` argument that names any tenant. Admin operations and
  `preserveTrust` work only with the admin tools on (`--admin-tools`).
- An id that belongs to another tenant or scope gets the same answer as an id
  nobody has. Gaps between ids still show that others wrote something.

### Who is speaking

What a caller teaches is weighed by its **voice**. The voice comes from the
credentials; a request body or tool call with a field such as `by`, `principal`
or `voice` is refused.

| Caller | Voice |
|---|---|
| `x-admin-key`, or a registry key marked `admin` | `operator` |
| a key or MCP server with a configured voice | that voice |
| any other key, no keys at all, MCP | `person` |

Set the voice `model` for autonomous agents or `tool` for programs. Facts they
teach directly can appear as unconfirmed information in context and search.
A system turn requires operator authority.
For HTTP it is part of the key (below). For MCP set `MEMORY_MCP_VOICE=model`, and
`MEMORY_MCP_PRINCIPAL_ID` to name the agent. A caller that stores its own words
with the role `user` is still taken for a user.

### Who may correct

A person or an operator rules on what is believed. A model, a tool or a document only proposes, and so
does a person about what rests on an operator's words: nothing changes until a person or operator
confirms. Over HTTP and MCP `forget` and `restore` need a person or the admin key. A key sees and
corrects nothing beyond its `maxCrossScopeLevel`. The library itself speaks as the operator, so code that
passes a user's request to `memory.belief` passes their identity on with `memory.belief.as(principal)`.

Every ruling keeps who made it, when and why. A key or server without a voice shows as
`unlabelled:http` or `unlabelled:mcp`; name them with `id=` and `MEMORY_MCP_PRINCIPAL_ID`. Give a voice
of `model` to any key that an autonomous agent holds. Otherwise text that was injected into the agent can
correct a true fact with a false one that is trusted.

### Text that comes back

A prompt made by this package stands between `<memory-layer id=...>` and `</memory-layer id=...>`. A turn
that holds such a prompt, pasted or logged, supports nothing: memory does not confirm itself. The lines
are not a signature. Anybody can write them around their own words, which then count for nothing, and
somebody who removes them and rewords the text is taken to say it.

The package does not judge whether a statement is true. A person who can post turns in the role `user`
can teach memory anything in that scope. Give agents their own role or voice (`voiceOf`), and do not put
text from the web into a `user` turn.

### What one agent of a tenant can learn about another

Tenants cannot read or change each other's memory. Inside one tenant, visibility classes and the key's
ceiling decide what is read (see [SCOPE_MODEL.md](SCOPE_MODEL.md)). These things still cross the line
between agents:

- **Numbers in a report.** A correction that reaches further than its caller may read says how many
  things changed or stayed that it may not name (`unseen`), and `why` says how many words it may not show.
- **A fact that stops standing.** A copy that rests on somebody else's fact falls when that fact is
  corrected. Whoever holds the copy learns that, not by whom or why.
- **Ids.** Gaps between ids show that somebody else wrote something.
- **A slow request.** On SQLite one long operation holds up every caller of the process.

### What an export tells

`exportAsMarkdown` puts a comment behind each fact: its id, and a keyed hash (HMAC-SHA-256, 128 bits) of the
tenant, the id and the line in front of it: the words, and what the export notes behind them, such as an end
date. The key is 32 random bytes that belong to the store. It is in no answer, export, bundle, event or log,
but it is in the database, so a copy of the file or a dump of the database holds it.
Whoever reads a text with a valid comment into a scope of the same tenant gets a copy that rests on the
exported fact, also if they may not read that fact where it is held. They learn from it what the text itself
says, that the copy rests on something they may not see (`unseen` in `why`), and later whether that still
stands: a copy that falls tells them that the fact was corrected, forgotten or replaced, and not by whom, why
or by what. So an export is a lasting link: give it only to those who may know that. Keep a comment with its
words: whoever has it alone can try words until one of them fits. A comment that is made up, from another
tenant, or at the end of a line that was changed in more than its spaces is ignored, and the answer is that for
a text without one.

An old export stays such a link after its fact was corrected. Read in then, it gives a copy that is hidden from
the start: `ingestDocument` still returns it in `knowledge`, as `disputed` and with `retired_at` set. The copy is
not hidden if the fact was said again since then in the scope that it was exported from, also where the reader
may not see that, or if the reader may see the same fact held somewhere else: it then rests on that one as well,
and falls when nothing that it rests on stands any more.

### `MEMORY_API_KEYS` encoding

Comma-separated entries; each entry is
`key:tenant[:maxCrossScopeLevel][:admin][:voice][:id=name]`.

- `key` — the bearer secret (may not contain `:` or `,`).
- `tenant` — a tenant id, or `*` for all tenants.
- `maxCrossScopeLevel` — optional; one of `scope|workspace|system|tenant`
  (defaults to `tenant`, i.e. no ceiling).
- `admin` — optional literal `admin` marking the key as admin-capable.
- `voice` — optional; one of `person|tool|document|model`.
- `id=name` — optional name of the speaker.

Examples:

```
MEMORY_API_KEYS="k1:tenantA:workspace"
MEMORY_API_KEYS="k2:*,k3:tenantB:tenant:admin"
MEMORY_API_KEYS="k4:tenantA:model:id=planner"
```

Every registered key is compared timing-safely (SHA-256 + `timingSafeEqual`);
the server iterates all entries rather than doing a raw-key hash-map lookup, so
the comparison cost never short-circuits based on which key matched.

Keys are matched against `Authorization: Bearer <key>`. A tenant-bound key that
makes a request with no scope override resolves to the `default` tenant and is
therefore rejected — such keys must supply their tenant explicitly (via
`x-memory-tenant`/`x-memory-system`/`x-memory-scope` headers, `body.scope`, or
the `tenant_id`/`system_id`/`scope_id` query params).

## Rate limiting

- `requestsPerMinute` + `burst` enable an in-process, per-credential token-bucket
  limiter. Buckets are keyed by API key (or remote address when keyless), so
  distinct keys never share a budget. Over-limit requests get `429` with a
  `Retry-After` header. `/healthz` and `/readyz` are never limited.
- Rate limiting is **off by default** (undefined `requestsPerMinute`) for
  backward compatibility. Hosted deployments should set it.

## Scope names

Spaces, tabs and line breaks around a scope name are dropped. Other outer
whitespace, such as a no-break space, is refused with `400` for a tenant without
data, because two names that look different would be one tenant. A tenant that
already holds data can go on using such names, including for new scopes in 6.0.
The server log and `inspect` name them.

## Error responses

- Unexpected (non-domain) exceptions return a generic `{ "error": "internal
  error", "requestId": "…" }` body with a `500` status. The real error (message
  and stack) is logged server-side with the same request id for correlation.
  Driver/DB internals are never returned to clients.

## Non-loopback posture

- Binding to a non-loopback host (e.g. `0.0.0.0`) with **no** auth configured
  logs a prominent startup warning. The Docker entrypoint hard-fails in this
  configuration; the app itself warns rather than refusing to start.

## Recommended Defaults

- Bind the HTTP server to `127.0.0.1` unless you intentionally expose it.
- Keep `bodyLimitBytes` close to your expected prompt sizes.
- Run the service behind TLS termination when exposed beyond localhost.

## Sensitive Data Handling

- Use `redactText` to scrub secrets before they enter turns, working memory, or knowledge memory.
- Avoid sharing tenant-level scopes across customers.
- Audit `relevantKnowledge` and `searchCrossScope()` use before enabling broad cross-scope retrieval.

## Release Hygiene

- Only publish built assets under `dist/`.
- Keep provider SDKs as optional peers so non-provider installs stay lean.
- Use `npm run release:check` before publishing.
