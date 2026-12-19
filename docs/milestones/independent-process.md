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

## Reviewed installed Timer source

The internal [Timer library](../../apps/cli/src/timer/README.md) composes the installed module
store, real sandbox and existing independent runner. Its English whole-proposal parser
produces only frozen canonical seconds for 1 through 86,400 seconds, including natural
English requests in seconds, minutes and hours. Both “set up one minute timer” and
“set a timer for one minute” produce 60 seconds. A leading “Hey Jarvis” is optional in
the connected command. A duration alone remains insufficient. The shared duration parser also supports
the typed `timer` command. Unsupported languages and partial or ambiguous forms
are refused. No transcript is forwarded, stored or treated as authority.

Opening is explicit and requires the caller's store, live owner permission and withdrawal
signal. It verifies the installed Timer 0.2.0 artifact and approved active snapshot, detects
the sandbox, verifies again and enables only the reviewed schema fingerprint on a fresh
dedicated executor. `reverify()` lets the owner await the same installation immediately
before accepting an exact job approval. `status` reflects process and authority liveness;
finite lifetime, invalidation and awaited idempotent close retire the source. A later
operation needs explicit reopening, with no replay of prior work.

`REVIEWED_TIMER` in the source library is the authoritative artifact and schema pin. The
owner checks that exact version and digest before advertising voice actions. Timer 0.2.0
replaces the large enumerated duration schema with a one-to-five-character string; its
Python executable validates canonical ASCII digits and the 86,400-second ceiling before
casting. The schema change intentionally retires the Timer 0.1.0 pin.

The owner gives each operation its duration plus a 60-second margin for setup, durable
claim and delivery. The independent job ceiling and manifest ceiling now permit 24 hours
plus that margin. The source explicitly narrows its MCP call limit to its remaining
lifetime. Default MCP calls, session work and the owner's pending approval window remain
60 seconds. Longer declarations are requests, never automatic permission. The synchronous
`TimerOwner.localProposal(seconds, signal, mode)` entry point validates canonical seconds and
uses the same exact intent, source verification and claim for reviewed and [hands-free
requests](background-work.md#production-owner-timer). It creates no fake delegation.
The maximum content-retention window also includes the one-minute margin, preventing a
24-hour countdown from expiring its result before completion. Approval shows the exact window.

An optional pure independent-MCP receipt predicate receives only immutable invocation
arguments and the raw error and structured-content fields. The Timer requires explicit
`isError: false` and exactly the matching canonical seconds with `status: "elapsed"`.
Rejected post-send receipts remain uncertain. Other MCP paths retain their existing result
semantics. The owner still matches operation and total before confirming start, and uses
only current-process success plus the runner's one-time generic notice before a local cue.

Reproduce the installed journey with the reviewed external Timer artifact already available
locally. Copy it into a disposable private root, install it with `ModuleStore`, explicitly
enable and approve only its `timer` capability, then remove the copied artifact and reopen
the store. Build the CLI, MCP, modules and agents packages. Import `openReviewedTimer` and
the proposal parser from the internal CLI library. Supply synthetic owner permission and
an independent withdrawal signal, open the real sandboxed source, and pass `source.tool`
to the existing runner with a disposable profile lease. Decline one 30-second intent and
approve the next only after re-verification. Close a synthetic conversation after its
correlated start, await the terminal record, offer its generic notice once and explicitly
read its result. Close both owners, reopen and inspect the saved job without starting it.
Finally await sandbox exits and remove the disposable profile and artifact copies.

On 18 December 2026 the packaged parser returned `"60"` for “Could you set timer for
1 minute” with or without the article. The previous build refused the article-free form.
Negation, a second clause, 25 hours and “I approve it” all returned `null`. This checks
proposal data only, not a live spoken turn or a grant.

Timer 0.2.0 was checked on 17 December 2026 on Linux x64 and Node 22.22.3:

| Journey | Observed result | Status |
| --- | --- | --- |
| Natural English minute, 55-second and two-hour requests | Canonical values were `"60"`, `"55"` and `"7200"`. Numeric and word forms reached the 24-hour boundary; negation, extra clauses, zero and overflow were refused. Existing Spanish, French and German seconds phrases still parsed. | PASS, synthetic software |
| New artifact and schema discovery in the real sandbox | Timer 0.2.0 matched the exported artifact digest and normalized schema fingerprint. Default discovery still bound a 60-second call; the explicit 61-second source limit remained separate. | PASS, synthetic software |
| Exact approved one-second request | One correlated start and exact elapsed receipt; saved success was visible after roughly 1.5 seconds. Duplicate reservation and reopening history caused no additional call. | PASS, synthetic software |
| Scoped builds, lint and typechecks | SDK, agents, MCP and CLI checks passed. No repository tests changed. Every disposable profile was removed and every launched sandbox exited. | PASS, local software |
| Installed owner, simulated desktop, real external Timer | `timer one minute` requested exactly 60 seconds. After fresh local approvals, the sandboxed Timer completed in 60.09 seconds and the owner saved the result. | PASS, silent software run |
| Full 24-hour countdown and physical speech or alerts | Not exercised by the short process journey. | NOT VERIFIED |

To reproduce the bounded process check, pack the external Timer 0.2.0 source with the
current CLI and compare its digest with `REVIEWED_TIMER`. Install it into a disposable
store, enable it, approve only the local Timer capability, then open the reviewed source
with an explicit 61-second lifetime. Approve an exact canonical `"1"` request through the
independent runner after `reverify()`. Expect one start with total 1, an exact elapsed
receipt after at least one second, and retained success without another call after reopening.
Close the runner and source, await sandbox exit and remove the disposable profile.

Historical Timer 0.1.0 checks on 17 December 2026 on Linux x64 and Node 22.22.3:

| Installed source journey | Observed result | Status |
| --- | --- | --- |
| Approved reviewed artifact, exact 30-second input, conversation ends first | Denial made zero calls; approval made one correlated call. Conversation ended at 23 ms; exact elapsed result arrived at 30,048 ms. One generic notice, explicit untrusted read, no replay after reopening. | PASS, synthetic software |
| Disabled, enabled without capability approval, absent or stale owner, unavailable sandbox | Refused before launch. Setup withdrawal and expiry also launched nothing. | PASS, synthetic software |
| Replaced snapshot, revoked approval, different artifact, changed installed bytes or changed schema | Old handles ended; re-verification or opening refused. Failed discovery awaited peer exit. | PASS, synthetic software |
| Cancel, owner withdrawal, lock during approval and process expiry | No elapsed result; dispatched effects remained unresolved when appropriate. Lock during approval made no call. | PASS, synthetic software |
| Missing or true error flag, wrong duration or status, extra structured fields, malformed, oversized or missing receipt | No successful job or elapsed notice; sent outcomes remained unknown. Throwing and nonliteral acceptance also failed closed. | PASS, synthetic peers |
| Wrong token, malformed, duplicate or late progress | No false start; only the first matching valid pending event reached the owner. Its operation and total still required exact owner comparison. | PASS, synthetic peers |
| Existing offline lookup and supplied public-page examples | Both retained their prior approval, result and no-replay behavior. | PASS, synthetic software |

These historical checks added no repository test cases. Parser, authority-race and receipt-contract
coverage remains available for a future approved test phase. Independent review, a full
integration gate and physical device evidence are not established by the current bounded checks.

See the [owner Timer](background-work.md#production-owner-timer) for terminal approval,
desktop observation, spoken proposals and notification rules. These library checks do not
establish physical audio delivery, live speech recognition or release readiness.

## Extension point

The trusted installed-module CLI host calls this library. It supplies installation ownership,
approval, lock withdrawal and operation-specific evidence checks through this interface.
Extend the shared lifecycle when both process and offline behavior change; extend connection
correlation when the pinned protocol changes. Broader capabilities require a separate
review of sandbox support and authorization, never a transport-based default.

## Local-actions module service update (19 December 2026)

Timer 0.3.0 moves from the single blocking `start_timer` exchange to a standalone stateful service plus the versioned `jarvis.local-actions/1` MCP contract (`timer.describe/start/list/status/cancel/events/ack`). The module owns stable IDs, optional titles, concurrent timers, alarms and durable events; `start` returns immediately. The engine's shared `LocalActionsSession` (`packages/mcp/src/local-actions.ts`) and sandbox `ReviewedModuleBroker` (`apps/cli/src/modules/broker.ts`) validate all action schemas, the aggregate fingerprint, receipts and notifications, mount a private work directory at `/work`, and reconcile after disconnect. Text Stats 0.2.0 is the second real consumer. The historical single-tool `IndependentMcpTool` library and Timer 0.2.0 artifacts remain for compatibility/rollback; the production pin is Timer 0.3.0. Jarvis-owned state is separate from standalone Timer state and lock/quit cancels only Jarvis-owned pending timers. See [local module service](local-module-service.md) for the working matrix, lifecycle and limitations.
