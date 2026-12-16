# Offline adapters for approved work

**M5 and M7 · step 1 of 3, a declared local MCP tool read through an in-memory peer, implemented with synthetic evidence only · checked December 16, 2026.** A trusted host can discover one declared `local` tool of one module from an in-memory MCP peer, show its exact identity, schema and fingerprint for review, enable it only with that fingerprint, and let the [independent runner](../../packages/agents/src/independent.ts) call it once per separately approved job. The job can finish after the conversation has closed. No module process starts, nothing leaves the machine, and no session grant is involved. Real installed modules still run only through the session `McpHost` and the sandbox; this path does not run them. The two later steps, a read-only synthetic public-page reader and an external-worker completion adapter, are proposals, not features.

## Entry points

- [`OfflineMcpTool`](../../packages/mcp/src/offline.ts): `discover`, `review`, `enable(fingerprint)`, `status` and `close`. Its options and refusals are documented in the [package guide](../../packages/mcp/README.md#offline-tool-through-an-in-memory-peer).
- [`discovery.ts`](../../packages/mcp/src/discovery.ts): the one copy of the handshake, the tool-list checks, the fingerprint, the effective limits, the registration and the call-answer rules. The session [`McpHost`](../../packages/mcp/src/host.ts) and the offline path both use it.
- The binding comes from [`ToolExecutor.bindIndependentTool`](../../packages/security/src/executor.ts) and is passed to `IndependentJobRunner.open({ tool })` as an [`IndependentToolSource`](../../packages/agents/src/independent-tool.ts). See [Executor-backed local tool](background-work.md#executor-backed-local-tool) for the runner side.
- [`examples/offline-lookup.mjs`](../../packages/mcp/examples/offline-lookup.mjs): a runnable synthetic journey. No CLI command or production host uses this path.

States: `needs_approval` after discovery, `enabled` after `enable`, `ended` after `close`, the signal or any connection end. `ended` is final: discover again.

## Invariants and decisions

- **Two separate approvals.** The tool review approves module, version, server, tool name and normalized schema as one SHA-256 fingerprint. The job approval is the runner's own prompt with the exact canonical arguments. Neither implies the other, and nothing the peer answers approves anything. A changed schema or version is a different fingerprint and needs a new review.
- **Narrow input.** Only a `stdio` server declaration with capability kind `local`; that is checked before the peer is connected. One `tools/list` page without a cursor. Undeclared, duplicate or unsupported tools reject the whole discovery, and every failed discovery closes the peer before it returns.
- **One protocol, one connection.** The peer's lines pass through the client's framing (256 KiB per message), the connection's message policy and the pinned protocol subset. The in-memory streams deliver each client line on a later event-loop turn, so an answer can never precede its request.
- **No call path.** The binding is opaque and holds no grant. The dispatcher is private and reaches the peer only through the executor after the runner's durable claim, sharing the module's concurrency slots, call timeout and result bound with session calls. No session, ticket or grant is created or transferred.
- **Uncertain outcomes.** A call never written is not applied. A written call with no answer, a JSON-RPC error or a malformed result is `unknown`, never redispatched, and blocks new jobs for that source until reconciled. Results are `McpToolOutput`: untrusted data, read only on explicit request, never an instruction or a reason to wake the conversation.
- **Ending.** Cancellation, deadline, lock, `close` and the signal abort a call in flight and send `notifications/cancelled`. Any connection end retires the binding one event-loop turn later, so an answer that arrived first still settles; this matches how the session host handles a tool-list change. `removeModule` and emergency stop retire the binding but leave the idle peer until `close`, because the executor has no callback.
- **Registrations.** The executor adds a new registration and its binding together. An existing registration or a full binding table causes `enable` to return `conflict` without changing either table. Closing a peer after successful setup leaves the registration intact. The example owns the whole synthetic module and removes it before rediscovery on the same executor. A host must not remove a shared module to clear a conflict.
- **Why an in-memory peer.** The design needed one trusted fixture that both this example and the next synthetic page reader can supply, without a second protocol implementation, a launcher seam or a transport registry. The peer is a host-written object, so it cannot select an executable, use HTTP or replace `McpHost.start`.

Policies: [permission model](../security/permission-model.md), [privacy and retention](../security/privacy-and-retention.md), [tool execution](../architecture/tool-execution.md).

## Verification

Synthetic, offline, December 16, 2026. Compiled packages, disposable profiles and runtime directories, no network, process, device, account or credential. Evidence statuses follow the [release gates](../DEFINITION_OF_DONE.md).

| Journey | Expected | Observed | Status |
| --- | --- | --- | --- |
| Example as documented: review, enable, approve `atlas`, end conversation at 300 ms, answer at 1.5 s, second answer, explicit read, restart | One `tools/call` with the approved arguments, one bounded untrusted result, no conversation reopen, no redispatch after restart | One call `{"key":"atlas"}`; result read as untrusted text plus structured data; conversation opened 1, closed 1; second answer ended the tool; after restart the job stayed `succeeded` with the same fingerprint | PASS (synthetic) |
| Refusals: wrong server, undeclared tool, `network` and `read-private` capability, `http`, invalid manifest, incompatible engine | Refused before connecting the peer | Correct code each time, zero peer connections, nothing registered | PASS (synthetic) |
| Refusals after connecting: unsupported protocol version, undeclared or duplicate listed tool, missing tool, unsupported schema, cursor | Refused, peer closed, nothing registered | Correct code, every connected peer closed, zero calls | PASS (synthetic) |
| Missing, changed or differently cased fingerprint; changed schema; changed version | `not_approved`, nothing registered | As expected | PASS (synthetic) |
| Declined job approval; empty, too long, extra, missing and non-string input | No call | Job `denied`; each input refused before approval; zero calls | PASS (synthetic) |
| Tool-list change; module removal | Binding retired, no call, re-enable refused | Tool `ended`, new jobs refused, zero calls | PASS (synthetic) |
| Existing session registration of the same tool; second offline tool while enabled | `conflict`, the existing registration kept | As expected | PASS (synthetic) |
| Held answer, then cancel, lock, job timeout, `close`, module removal or runner stop | One call, `notifications/cancelled` sent, no late result | One call each, cancellation seen by the peer, no result text, released within the timeout | PASS (synthetic) |
| Closed before dispatch versus lost after dispatch, then restart | Not dispatched: `failed`, resolved. Lost: `unknown`, no redispatch, new job needs reconciliation | As expected | PASS (synthetic) |
| Malformed result, JSON-RPC error, result over `maxResultBytes`, frame over 256 KiB, text asking for another action | `unknown`, `unknown`, `result_too_large`, `unknown`, inert text | As expected, one call each, no second tool call | PASS (synthetic) |
| Session `McpHost` control with an in-memory launcher: discover, approve, grant, call, held call ended by `endSession` | Unchanged session behaviour | Call `succeeded`; held call `unknown`, server stopped; an enabled offline tool of another module stayed enabled | PASS (synthetic) |
| Seven earlier runner journeys with an executor-backed tool | Same results as before this change | Identical | PASS (synthetic) |
| A real module process, live peer, network isolation, page reading, charges | Not in scope | Not exercised | NOT VERIFIED |

Reproduce: build `@jarvis/mcp` and `@jarvis/agents`, then run the [example](../../packages/mcp/README.md#offline-example) with a short `TMPDIR`. No repository tests were added; permanent coverage is decided in the later test phase.

## Extension point

The next consumer is the synthetic public-page reader: it supplies its own `OfflinePeer` and manifest, keeps capability kind `local` over supplied data only, and reuses `discover` and `enable` unchanged. Check [`offline.ts`](../../packages/mcp/src/offline.ts), [`discovery.ts`](../../packages/mcp/src/discovery.ts) and the session host together when changing any discovery rule. A need for real processes, network capabilities, cursors or several tools per peer would overturn this design and needs its own review.
