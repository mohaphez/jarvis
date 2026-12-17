# @jarvis/mcp

The MCP client for installed Jarvis modules. It runs a module's declared stdio server in the
`@jarvis/security` sandbox, discovers only the tools the manifest declares, and connects them
to the one `ToolExecutor`. It grants nothing and approves nothing. Every call goes through the
executor's proposal, grant, confirmation and claim.

Nothing starts when the package is imported, when a manifest is parsed or listed, or during
ordinary chat. Trusted hosts start session processes with `McpHost.start` or separately
approved independent processes with `IndependentMcpTool.discover`. Both use `ModuleLauncher`.

## Use

```ts
import { McpHost } from "@jarvis/mcp";
import { ModuleLauncher, ToolExecutor } from "@jarvis/security";

const executor = new ToolExecutor({ confirmer });
const host = new McpHost({
  executor,
  launcher: await ModuleLauncher.detect(), // null: every start is refused
  onServerEnded: ({ module, server, session, reason }) => showStatus(module, server, reason),
});

const started = await host.start({
  manifest, // validated SDK ModuleManifest of the installed, enabled module
  moduleDirectory, // absolute installed directory
  server: "main", // mcpServers[].id
  session, // engine session generation
  lifetimeMs, // the sandbox is killed after this
  signal, // aborting cancels the start or stops the server
  approved, // fingerprints the person approved before (persisted by the caller)
  limits, // optional local policy; the lower of this and the manifest applies
});
if (started.ok) {
  // started.tools: DiscoveredTool[] { identity, capability, summary, inputSchema, fingerprint, status }
  // Show each `needs_approval` tool in trusted UI, then:
  host.approve({ module: manifest.id, server: "main" }, approvedFingerprints);
}

executor.grant({ module, version, capability, session, expiresAt }); // trusted UI only
// `argumentsText`: the model's tool-call arguments exactly as received, a string of JSON text.
const proposal = executor.propose({ tool: { module, server, tool }, arguments: argumentsText, session, ticket });
if (proposal.ok) {
  const outcome = await host.execute(proposal.operation.id);
}

await host.stop({ module, server }); // registrations stay; calls fail with server_unavailable
await host.disable(module); // disable, removal or update: unregister, revoke grants, stop
await host.endSession(session); // with executor.endSession(session)
await host.close();
```

For session tools, `execute` hands the executor a private dispatcher, which sends a
call only when the invocation matches a tool that this process listed and that was approved
with the same fingerprint.

## Behaviour

- **Transport.** Only `stdio`. An `http` server is refused with `remote_transport_unsupported`
  before any connection, because its egress cannot be confined to the declared origin. The
  sandbox refuses a server whose tools need `network` or `remote-effect` capabilities.
- **Protocol.** Messages are newline-delimited JSON-RPC, at most 256 KiB each, processed in
  arrival order. The client offers protocol version `2025-11-25` and accepts `2025-11-25`,
  `2025-06-18` or `2025-03-26`. It uses `initialize`, `notifications/initialized`,
  `tools/list` (at most four pages), `tools/call` and `notifications/cancelled`. Each message
  must be exactly one of response, error, request or notification; a mix (such as `result`
  with `error`) is a protocol violation. It declares no
  client capabilities. The server's `ping` is answered and every other server request gets
  "method not found", so a server has no roots, sampling or elicitation. Server
  `instructions`, tool descriptions, titles and annotations are dropped.
- **Discovery.** A listed tool the manifest does not declare, a duplicate name, an
  unsupported input schema, a malformed page or a repeated cursor rejects the whole server. A
  declared tool that the server does not list is reported in `missing` and cannot be called.
- **Approval.** A tool's fingerprint is SHA-256 over module, version, server, tool name and
  the normalized input schema. If a tool this host registered comes back changed or missing,
  or the server sends `notifications/tools/list_changed`, the module is removed from the
  executor. That revokes its grants, so its tools need fresh approval and grants.
- **Input schemas.** A strict JSON Schema subset, described in `src/schema.ts`. Unknown
  properties are always rejected, a keyword present as `null` is unsupported, and nothing is
  coerced.
- **Argument input contract.** For an MCP tool, `proposal.arguments` must be the call's
  arguments as a string of JSON text, as providers deliver them. Any other value, including an
  already-decoded object, is refused (`invalid_arguments`, issue `expected_json_text`) without
  being read. Text longer than the executor's 16 KiB argument limit is refused by its length
  and UTF-8 size before parsing (`too_large`). Only the decoded, bounded value is checked
  against the schema. The executor then freezes, shows and sends the validated object, so the
  confirmation view and the `tools/call` arguments are unchanged. Jobs and the CLI must pass
  the text they received and must not serialize objects to fit this contract.
- **Results.** A result becomes `McpToolOutput`, which keeps the text blocks, the structured
  content and `isError`. Other block types are counted, not kept. All of it is untrusted
  server output: present it to a model as quoted tool data, never as instructions.
- **Uncertain effects.** A call that was sent and got no answer (abort, revocation, deadline,
  session end, process exit, malformed result) gives the executor no report, so the outcome is
  `unknown`. A JSON-RPC error response is `unknown` too: no error code proves the tool did not
  run. The call is never sent again, and the executor refuses the same call until `reconcile`.
  Only a call that was never written to the server is reported as not applied.
- **Sessions.** A host serves one engine session at a time. Starting a server for a newer
  session first removes every module this host registered from the executor (tools and all
  their grants) and stops every older server; a start for an older session is refused with
  `stale_session`. Issue the new session's grants after its servers have started.
- **Stopping.** An abandoned call is announced with `notifications/cancelled`. If the server
  does not answer that request within 1 s it is killed. Close ends standard input, waits
  0.5 s, then kills the whole sandbox, descendants included. A server is also stopped by its
  lifetime, its start signal, write backpressure over 512 KiB, more than 1024 unsolicited
  messages, or any protocol violation. Late responses are dropped.

## Offline tool through an in-memory peer

`OfflineMcpTool` offers one declared tool of one module to the
[independent job runner](../agents/src/independent.ts) without a process, so a slow
lookup can finish after the conversation has closed. The server is an `OfflinePeer`: an
in-memory object written by the trusted host itself, such as a synthetic fixture. It is never
module code, an executable or a network endpoint. It speaks the same pinned protocol through
the same framing, connection and discovery rules as a sandboxed server, and gains no
authority. Installed modules use the sandboxed process interface below.

```ts
import { OfflineMcpTool } from "@jarvis/mcp";

const discovered = await OfflineMcpTool.discover({
  manifest, // the module's SDK manifest
  tool: { module, server, tool }, // stdio server, capability kind `local`
  peer, // OfflinePeer: connect(link) returns the handler for each client line
  executor, // the engine's one ToolExecutor
  signal, // aborting cancels discovery, or later ends the tool
  limits, // optional local policy; the lower of this and the manifest applies
});
if (discovered.ok) {
  const { review } = discovered.tool; // identity, capability, summary, inputSchema, fingerprint
  // Review 1: show `review` in trusted local UI. Only its exact fingerprint enables the tool.
  const enabled = discovered.tool.enable(approvedFingerprint);
  if (enabled.ok) {
    // Review 2 happens per job: the runner asks `approval.approve(intent)` for each one.
    const runner = await IndependentJobRunner.open({
      ownership, profilePath, approval,
      tool: { id, version, inputFields: ["key"], binding: enabled.binding },
    });
  }
  await discovered.tool.close();
}
```

**Two approvals, for different things.** The first approves the tool: its module, version,
server, name and normalized input schema, as the fingerprint. Discovery registers nothing.
`enable` needs the exact discovered fingerprint, so a changed schema or version is a new
review, and nothing the peer answers approves anything. The second approves one job: the
runner shows the exact canonical arguments, limits and deadline, and only that job may call
the tool once. A registered tool is never a job approval.

**Narrow by design.** Discovery reads one `tools/list` page without a cursor. The tool must be
declared on a `stdio` server with capability kind `local`; anything else is refused before the
peer is connected. Every listed tool must be declared and have a supported schema, and the
requested one must be listed. Failures (`not_local`, `unknown_server`, `undeclared_tool`,
`missing_tool`, `too_many_pages`, `unsupported_protocol_version`, `timeout` and the others in
`OfflineDiscoveryError`) close the peer before returning. Discovery has the same 10 s limit as
`McpHost`.

**Calls.** There is no call method. The binding's dispatcher is private: the executor uses it
after the runner's durable claim, with the shared concurrency slots, call timeout and result
bound. The arguments are the runner's fixed string fields, validated against the discovered
schema as JSON text. The result is the same `McpToolOutput` as a session call: untrusted tool
data, retained under the job's policy and shown only on explicit read. A call never written to the peer is not
applied; a written call without a valid answer is `unknown`, is never sent again, and blocks
new jobs for that source until reconciled.

**Ending.** Cancellation, the job deadline, an executor lock, `close` and the signal abort a
call in flight: the client sends `notifications/cancelled`, and a peer that does not answer
within 1 s ends the connection. Any connection end (a tool-list change, a second answer to
one call, a malformed result, an oversized frame) retires the binding, so the tool must be
discovered and enabled again. `executor.removeModule` and emergency stop retire the binding
too, but the idle peer stays connected until `close`. A host restart discovers again and
enables only with the fingerprint the person approved earlier; the runner never redispatches.

**Registrations.** `enable` refuses with `conflict` if the executor already has this tool
or all 16 binding slots are occupied. A refusal leaves no new registration. When a slot
opens, the host can retry with the same reviewed fingerprint while the peer is still open.
Closing the binding does not remove its registration. Only the host that owns the entire
synthetic module should call `executor.removeModule(module)` before enabling it again on
the same executor. This removes every tool and grant for that module. Do not share that
module with a session host. `status` describes the peer, not the executor's current permission.

**Not supported.** Real module processes, `http` servers, cursors, more than one tool per
peer, sessions, grants, network or private-data capabilities, retries and spoken results.

## Independent tool in a sandboxed process

`IndependentMcpTool` connects one declared `local` tool from an installed module to the same
independent runner. It shares the offline tool's discovery, fingerprint, enable, binding and
result rules. It starts an actual sandbox process, with a read-only module mount, private
temporary directory, no work mount, no host profile and no network. There is no direct call
method or session grant. Closing voice does not stop it.

```ts
import { IndependentMcpTool } from "@jarvis/mcp";
import { ModuleLauncher } from "@jarvis/security";

const discovered = await IndependentMcpTool.discover({
  installation: { manifest, moduleDirectory },
  tool: { module: manifest.id, server: "main", tool: "run" },
  executor,
  launcher: await ModuleLauncher.detect(),
  approvedCapability: "compute",
  isCurrent: () => installationStillPinnedAndApproved(),
  signal: installationRevoked.signal,
  lifetimeMs: 120_000,
  onStarted: ({ operationId, total }) => {
    // Match your pending approved operation and its exact expected total before showing it.
    showStartEvidenceIfExpected(operationId, total);
  },
});
if (discovered.ok) {
  const tool = discovered.tool;
  const enabled = tool.enable(approvedFingerprint);
  if (enabled.ok) {
    const runner = await IndependentJobRunner.open({
      ownership, profilePath, approval,
      tool: { id, version, inputFields: ["seconds"], binding: enabled.binding },
    });
    // runner.start receives the exact fixed string fields shown in per-job approval.
    // Keep tool and runner open until the independent job finishes or is withdrawn.
  }
  await tool.close();
}
```

The host must verify the installed files and pin before discovery, own an immutable
installation snapshot until `close()` settles, and obtain explicit local approval for that
installation's selected capability. `approvedCapability` is that exact manifest capability
ID, not a grant derived from module text. `isCurrent` synchronously checks the installation,
enabled state and approval. It must return literal `true`; a thrown check fails closed.
The adapter checks it before launch, after discovery, before enable and before dispatch.
The host must also abort `signal` immediately on withdrawal, removal, replacement, lock or
shutdown. This is how idle and pending work are interrupted without polling. That signal
must be independent of voice lifetime. Never let a model or module supply these host inputs.

Discovery refuses missing authority, nonlocal capabilities, undeclared tools, unsupported
transports and unavailable isolation before launch. The manifest supplies the validated
command and argument vector. There is no native-spawn fallback. The process lifetime is a
positive integer in milliseconds, at most 2,147,483,647; the launcher kills it at expiry.
Job deadlines, executor limits and revocation can end a call sooner. Every failed discovery
awaits sandbox cleanup. Close, expiry and process exit retire the binding; closing is
idempotent and settles after the sandbox exits.

`enable` registers only the selected reviewed fingerprint and atomically reserves a binding.
A conflict or full binding table leaves no new registration and preserves existing tools.
After a successful enable the executor retains the registration when the binding closes,
as for offline tools. Reopening on a fresh host executor requires fresh discovery and the
saved reviewed fingerprint. Reopening on the same executor can conflict with that retained
registration. Only a host that owns the whole module may explicitly remove it before
re-enabling. Never use global module removal to recover from failed setup, and never share
that ownership with a session host.

### Optional correlated start evidence

Only when `onStarted` is supplied does a call carry a fresh opaque UUID in
`params._meta.progressToken`. It conveys no stable operation ID, transcript or authority to
the module. One `notifications/progress` may confirm start while that call is still pending,
with the matching token, numeric `progress: 0` and a finite positive numeric `total` no
greater than `Number.MAX_SAFE_INTEGER`. The callback receives only the executor's frozen
`operationId` and that total. The host checks both against the exact approved operation
and duration. Module text is discarded.

Wrong tokens, malformed values, duplicates, cancellation and notifications after a result
cannot confirm start. Observer throws, rejected promises or synchronous close cannot break
cleanup. Notifications count against the existing unsolicited-message budget. Evidence
does not dispatch another call, settle a result, extend a deadline or prove completion.
`isError` remains part of terminal `McpToolOutput`; a sent call without a valid final answer
remains uncertain and is never retransmitted.

### Optional terminal receipt acceptance

`IndependentMcpTool.discover` alone accepts an optional synchronous `acceptResult` predicate.
It receives a frozen container with the actual immutable invocation's `arguments`, raw
`isError` and raw `structuredContent`. It receives no result text, authority or transport.
Keep it pure. When configured, the raw reply must explicitly contain `isError: false` and
the predicate must return literal `true` before the call can succeed. Missing or true
`isError`, a throw, a nonboolean return or a rejected receipt leaves the sent effect
uncertain, never reported as not applied. The ordinary output parser and size limits still
apply. Omitting the predicate preserves existing independent, offline and session behavior,
including inert `isError: true` output.

An installed host can use this to require an exact structured receipt for the approved
invocation. Tool-specific policies belong in that host. Progress does not satisfy this
predicate and cannot complete a job. The runner still owns terminal claims, retention and
one-time generic notices; result text never supplies automatic notice instructions.

This is a trusted-host library interface. Installation, pinning, permission UI, lock
monitoring, CLI composition, voice and notification delivery need their own host. It does
not implement a Timer parser. The internal [installed Timer contract](../../apps/cli/src/timer/README.md)
composes this library without CLI wiring. See the [feature record](../../docs/milestones/independent-process.md)
for the synthetic process verification and release limits.

### Offline example

[`examples/offline-lookup.mjs`](examples/offline-lookup.mjs) runs the whole journey with
synthetic data. Build `@jarvis/mcp` and `@jarvis/agents`, then run it from the repository root:

```sh
pnpm --filter @jarvis/mcp --filter @jarvis/agents run build
node packages/mcp/examples/offline-lookup.mjs
```

It discovers `synthetic.catalog`, prints the review and fingerprint, enables the tool, opens a
runner in a new disposable profile and approves one lookup of the key `atlas`. The example
stops `SessionEngine` with a synthetic provider and audio ports after 300 ms. The peer answers after 1.5 s with a text item and structured
data whose text asks for more lookups. The inbox signals once, the result is read explicitly
and shown as untrusted data, and nothing reopens the conversation or calls again. The peer then
answers the same call a second time: the client treats it as a protocol violation and ends
the tool. Finally the runner restarts on the same profile, the host discovers again and
enables with the saved fingerprint, and the job is still `succeeded` with one call in total.
The profile and runtime directory are removed at the end. Ownership uses a socket in the
temporary directory, so run it with a short `TMPDIR` such as `/tmp`.

## Supplied public-page fields

`projectPublicPage` selects approved fields of one entry from page data that the trusted host
supplies. It is the answer logic of a host-written `OfflinePeer`, reached only through
`OfflineMcpTool` and the independent runner, as above. It reads nothing itself. It does not fetch,
navigate, follow redirects, run selectors, click, keep a page or use an account. Jarvis cannot
browse websites: this is computation over supplied data, not a website permission or a network
capability.

```ts
import { projectPublicPage, PUBLIC_PAGE, PUBLIC_PAGE_INPUT_SCHEMA } from "@jarvis/mcp";

// In the peer: list PUBLIC_PAGE_INPUT_SCHEMA as the tool's input schema, then for each tools/call
const projected = projectPublicPage(observation, params.arguments);
// { ok: true, entry: { title?, availability? } } or { ok: false, reason }
```

**One page, one layout.** `PUBLIC_PAGE` is the only accepted identity,
`https://www.example.com/catalog` on a reserved example domain, with layout
`synthetic-catalog/1`. The observation is plain data with exactly
`{ url, redirected, access, layout, entries }`, and each entry has exactly
`{ key, title, availability, shelf }`. `shelf` belongs to the layout but cannot be selected.

**Bound to both approvals.** The input schema fixes `page` to that one URL and `fields` to
`title`, `availability` or `title,availability`, so the tool fingerprint covers the page and the
selections. A different page, selection or module version is a new fingerprint and a new
review. `key` is a string of 1 to 32 characters. The job approval shows the exact page, key and
selection as the call's arguments. Any other argument, such as `shelf`, a reordered
selection or a query string, is refused before approval.

**Checked at the call, fail closed.** Discovery never reads page data. When the approved call
arrives the projection checks, in order:

1. the arguments;
2. the shape and string bounds of the page;
3. the exact URL, redirect, `access: "public"` and the layout;
4. at most 16 entries;
5. every row.

Only then does it look for the key. It answers only when exactly one entry matches. The result
holds only the selected fields, as one JSON text block and the same structured
content. Page text is untrusted data, never an instruction. Byte bounds are UTF-8:
256 for a title, 128 for a key and 64 for availability and shelf.

Every failure has a fixed code and no page text. The peer returns it as an `isError` result,
`Refused: <code>`. A `succeeded` job means the exchange finished. Check `isError` on the
explicitly read result before using any fields. The lookup key is never part of the output.

| Code | Cause |
| --- | --- |
| `invalid_request` | The arguments are wrong. |
| `malformed` | Wrong keys, a non-string, an empty value or a control character, a getter, a sparse array or an unknown access state. |
| `too_large` | More than 16 entries, or a value over its byte bound. |
| `wrong_origin` | A different origin or scheme. |
| `wrong_page` | The same origin with another path, query or spelling. |
| `redirected` | The page was redirected. |
| `not_public` | Access is `private`. |
| `login_required` | Access is `login`. |
| `challenge` | Access is `challenge`. |
| `layout_changed` | A different layout. |
| `not_found` | No entry matches the key. |
| `ambiguous` | Several entries match the key. |

Nothing is trimmed, case-folded or guessed.

**Not supported.** Real websites, browsing, live pages, other origins or layouts, HTML or DOM,
cookies, logins, selectors, clicks and any write. The browser rules in
[browser isolation](../../docs/security/browser-isolation.md) still need their own enforcement
before a real page could be read.

### Page example

[`examples/offline-page.mjs`](examples/offline-page.mjs) reuses the catalog example's
in-memory protocol double and job request. Build as above, then run:

```sh
TMPDIR=/tmp node packages/mcp/examples/offline-page.mjs
```

The example runs these steps:

1. It discovers `synthetic.page`, prints the review and fingerprint, and reports zero page
   reads during discovery.
2. It enables the tool and opens a runner in a new disposable profile.
3. It approves one job: `atlas` with `title,availability` on the fixed page.
4. The page has two entries. The peer answers after 0.5 s with only atlas's title and
   availability. The title mixes Persian and Latin text and carries a sentence asking for
   another action, which stays inert data.
5. It reads the result explicitly.
6. It restarts on the same profile with the saved fingerprint and confirms the job is still
   `succeeded`.

The summary shows the approved and observed arguments are identical, with one call and one
projection. Then it removes the profile.

It has no conversation: the catalog example above shows the job finishing after voice closes.

## Example module server contract (for a future Timer module)

This section documents the contract a minimal module server must meet. It is not a Timer
implementation. The module ships `jarvis.module.json`:

```json
{
  "manifestVersion": 1,
  "id": "example.timer",
  "version": "0.1.0",
  "name": "Timer",
  "summary": "Starts a countdown and reports when it ends.",
  "engine": { "minimum": "0.1.0", "below": "0.2.0" },
  "skills": [],
  "capabilities": [{ "id": "timer", "kind": "local", "summary": "Counts down locally; no data leaves the device." }],
  "mcpServers": [
    {
      "id": "main",
      "transport": { "type": "stdio", "command": "bin/server", "args": [] },
      "tools": [{ "name": "start_timer", "capability": "timer", "summary": "Start a countdown of the given seconds." }]
    }
  ],
  "settings": [],
  "limits": { "callTimeoutSeconds": 10, "maxResultBytes": 1024, "maxConcurrentCalls": 1 }
}
```

The server process must:

- be the executable file `bin/server` inside the module directory. It runs with no shell, no
  network, an empty environment apart from `PATH`, `HOME`, `TMPDIR` and `LANG`, a private
  `/tmp`, the module directory mounted read-only at `/module`, and read-only system
  libraries. Its interpreter must come from `/usr` (for example `#!/usr/bin/node`);
- read JSON-RPC from standard input and write one message per line to standard output.
  Anything written to standard error is discarded. Lines are at most 256 KiB;
- answer `initialize` with one of the supported protocol versions and a `tools` capability,
  then answer `tools/list` with exactly the declared tools. For example:
  `{"name":"start_timer","inputSchema":{"type":"object","properties":{"seconds":{"type":"integer","minimum":1,"maximum":3600}},"required":["seconds"],"additionalProperties":false}}`;
- answer `tools/call` within the call timeout with
  `{"content":[{"type":"text","text":"Timer set for 90 seconds."}]}`. A tool failure is
  `isError: true`. Avoid JSON-RPC errors for calls: Jarvis treats them as an unknown outcome
  that the person must reconcile;
- answer a request named in `notifications/cancelled` promptly, or expect to be killed. It must
  hold no state that a restart would lose, and exit when standard input closes;
- send no requests other than `ping`, and no `notifications/tools/list_changed` unless it
  accepts being stopped and re-approved.

A timer using the independent process interface keeps `tools/call` pending until expiry.
It may first send the correlated start evidence described above, then return an elapsed
result with the actual approved duration. Returning a terminal result that says "set"
does not schedule a second result. Session processes still stop with their session.
