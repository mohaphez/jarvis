# Independent MCP process for local jobs

## Status and scope

M5/M7 library implementation, checked on 17 December 2026 with synthetic local inputs on
Linux and Node 22. An external module process can keep one separately approved local job
running after a conversation closes. This does not provide production installation,
permission UI, a lock monitor, CLI composition, voice delivery or physical device evidence.
It accepts no network, private-data or remote-effect capability.

## Entry points and ownership

[`IndependentMcpTool.discover`](../../packages/mcp/src/independent-process.ts) accepts a
trusted host's verified immutable installation, selected tool, explicit capability approval,
live authority check, revocation signal and finite process lifetime in milliseconds. Use
the [host example](../../packages/mcp/README.md#independent-tool-in-a-sandboxed-process).
The host owns pin and integrity verification and keeps the snapshot immutable until close
settles. It must abort the independent signal on withdrawal, replacement, lock or shutdown.
The voice session's signal is a separate lifetime.

The shared [single-tool lifecycle](../../packages/mcp/src/single-tool.ts) serves this process
adapter and `OfflineMcpTool`. It validates the local declaration, discovers one page,
computes the reviewed fingerprint, enables exactly one opaque binding and dispatches only
through the existing `ToolExecutor`. The `IndependentJobRunner` remains the sole per-job
approval and durable claim owner. No call method, grant, direct dispatch or retry is added.

## Invariants and decisions

The lifecycle is validate snapshot and authority, launch bounded sandbox, discover, review,
enable, runner claim, call, optional start evidence, terminal result, close. Withdrawal
interrupts work; stale messages cannot authorize or restart it. Authority is rechecked after
discovery and immediately before enable and dispatch. Missing isolation has no fallback.
`ModuleLauncher` provides read-only installation and system mounts, private temporary space,
and no writable work mount, network or host profile.

One fingerprint enables one tool. Atomic executor registration and binding refuse capacity
without publishing a partial registration. Existing tools survive setup failures. A
successful enable retains its registration after close under the frozen executor contract;
reopen on a fresh executor, or let the owner of the whole module explicitly remove its
registration before reopening. Never globally remove a module to recover partial setup.
Process exit, expiry and close retire the binding and await process cleanup.

Opt-in start evidence uses a fresh call-local `_meta.progressToken`. Only one matching
pending notification with zero progress and a bounded positive numeric total reaches the
host, as trusted operation identity and total. Module text stays out. The host compares
the operation and exact approved duration. Evidence neither completes work nor extends
authority. Terminal `isError` remains distinct; missing final acknowledgment stays uncertain
and cannot cause replay. Follow the [permission model](../security/permission-model.md) and
[retention policy](../security/privacy-and-retention.md).

## Verification

Reproduce with a synthetic installed local stdio module and an isolated profile:

1. Detect the real Linux `ModuleLauncher`. Verify and pin the module snapshot, review its
   discovered tool and enable the exact fingerprint.
2. Open `IndependentJobRunner` with the binding. Approve an exact 30-second request with
   enough call and process lifetime. Observe one start with that operation and total 30.
3. Close a synthetic `SessionEngine` conversation before expiry while keeping the owner,
   runner and sandbox open. Expect no early result. Explicitly read the one terminal
   elapsed result at or after 30 seconds; confirm its duration is exactly the approved value.
4. Close and reopen with a fresh executor and the saved fingerprint. Inspect the prior job;
   it remains succeeded without another call or start event.
5. Deny authority, change the fingerprint, fill capacity, revoke or lock while waiting,
   cancel, exit the module and lose the final answer. Expect refusal or an unresolved
   outcome, no replay, and reclaimed process resources. Send wrong, malformed, duplicate
   and late progress, and throw or reject in the observer. Expect no false start or
   completion and no arbitrary notification text in the callback.

Evidence statuses apply separately to software process behavior and the remaining M5/M7
release gates. A synthetic process journey does not prove installation, audible delivery,
device support or a production host. Existing offline examples remain reproducible via the
package README. Independent review and the integration full gate are required before release.

| Journey | Observed result | Status |
| --- | --- | --- |
| Real sandbox, approved 30-second countdown, conversation closes first | One correlated start for the approved operation with total 30; conversation closed at 153 ms; one explicitly read elapsed result at 30,038 ms with seconds `"30"`. Restart retained success without another call. | PASS, synthetic process |
| Missing or throwing authority, absent sandbox, aborted discovery, invalid lifetime, undeclared tool, nonlocal capability and HTTP | Every request refused before a module launch. Cancelled and stale setup awaited process exit. | PASS, synthetic |
| Wrong fingerprint, full binding capacity and same-tool conflict | Refused without a partial registration; capacity retry succeeded after a slot opened and prior bindings stayed enabled. | PASS, synthetic |
| Wrong, malformed, duplicate and late progress; no observer; throwing, rejecting or closing observer | No false confirmation; callback received only operation ID and numeric total; no observer sent no token; terminal outcomes and cleanup remained independent. | PASS, synthetic |
| Cancellation, lock, revocation, lost response and unexpected exit | No replay or fabricated success. Cancelled or expired jobs retained unresolved state where appropriate; lost final responses remained unknown. Process lifetime ended the binding. | PASS, synthetic |
| Session host and both current offline MCP examples | Session discovery, approval, grant and call succeeded; session shutdown stopped its process. Both offline examples passed, including explicit read and restart without replay. | PASS, synthetic |
| Cleanup and scoped checks | All 28 tracked sandbox processes exited; disposable profiles were removed; the three input fixture hashes were unchanged. MCP, security and agents checks and typechecks passed. | PASS, local software |

## Extension point

The next caller is the trusted installed-module CLI host. It supplies installation ownership,
approval, lock withdrawal and operation-specific evidence checks through this interface.
Extend the shared lifecycle when both process and offline behavior change; extend connection
correlation when the pinned protocol changes. Broader capabilities require a separate
review of sandbox support and authorization, never a transport-based default.
