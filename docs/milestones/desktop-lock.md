# Linux desktop lock observation

## Status and scope

M6 library capability, checked December 17, 2026 on the `dab8ca5` base. A trusted local host
can observe lock withdrawal through `@jarvis/security`. Synthetic login1 journeys over an
actual disposable private D-Bus connection are verified. The [owner terminal](background-work.md#production-owner-timer) now uses it. Physical
lock detection, production desktop compatibility, distribution installation and suspend on
real hardware remain NOT VERIFIED. This does not complete the M6 or M11 release gates.

## Entry points and ownership

[`observeDesktopLock`](../../packages/security/src/desktop-lock.ts) owns the synchronous
sample, subscription, freshness, lock-report verification and awaited close contract.
The fixed [GJS/Gio helper](../../packages/security/src/desktop-lock/helper.ts) owns one
authenticated connection to the fixed Linux system-bus socket, normal subscriptions and
bounded read-only login1 requests. TypeScript's
[protocol decoder](../../packages/security/src/desktop-lock/protocol.ts) validates property
types and identity before applying any trust decision. There are no new npm dependencies,
configuration fields, executable choices, CLI flags or production test overrides.

The [desktop jobs host](../../apps/cli/src/desktop-jobs.ts) combines this sample with
privacy, profile, withdrawal, emergency and shutdown rules; this signal alone authorizes
nothing. See the [security guide](../../packages/security/README.md#linux-desktop-lock-observation)
for the caller example, setup and reason-specific recovery.

The [verification policy](module-management.md#hands-free-verification) distinguishes
protected actions from opted-out hands-free requests. The latter can run with a missing
session or unavailable observer. A detected lock stops them and remains binding if the
observer subsequently fails. With a simulated lock during a two-second sandbox Timer,
the start cue arrived, the alarm was withheld and only verified unlock restored access.

The CLI waits for a valid session snapshot before asking the user to lock the computer
for three seconds and sign back in. A failed observer cannot recover from another screen lock.
The owner prints the failure when the private terminal can display it. Type `help` for current status. A blocked
Timer proposal explicitly reports that it did not start. On 18 December 2026 a synthetic desktop with verification required withheld both module flags
at the first connection and allowed them on the next wake after lock and unlock.
In an offline owner replay, each of the five simulated observer failures denied access
and printed the same recovery text shown by `help`. A private D-Bus service returning
`NoSessionForPID` reproduced the generic helper error. The fixed helper reports
`session_unavailable` for that reply without forwarding any OS error text or identifier.

## Invariants and decisions

The [permission model](../security/permission-model.md) owns authorization. Unknown, locked,
unavailable, stale, malformed or changed evidence denies private activity. No pending grant
or job is replayed after unlock. No observed property, session identity or personal text is
persisted or logged, per [retention policy](../security/privacy-and-retention.md).

The observer resolves the actual application's PID through login1, verifies the OS user,
local active graphical `user` session and matching seat, and keeps that identity fixed.
It never falls back to another logged-in session, inherited environment assertions or an
owner-supplied PID. Subscriptions are acknowledged before reads. The unique service owner is
pinned; replacement or disconnection disables the observer. Service activation and interactive
authorization are disabled. The helper does not invoke lock/unlock or inspect credentials.

`LockedHint=false` alone is not evidence that a locker reports state. Each new observer
requires a boolean locked update, a confirming locked snapshot, a boolean unlocked update
and a confirming unlocked snapshot. Hold the manual lock for at least one refresh. A request
to lock only withdraws. Any other property change or invalidation clears verification.
Lockers combining properties in the same update are conservatively unsupported. Loss of
session validity, helper, service owner or freshness is terminal until an explicit reopen.

There is one refresh batch every two seconds over one persistent connection. Each read
stage has a 1.5-second deadline. A signal increments a generation and discards older pending
reads. Samples expire after five seconds, with a synchronous expiry check as well as a timer.
Start is bounded to five seconds. There is no per-sample I/O, polling subprocess or automatic
restart. Signal payloads are checked before unpacking, properties are bounded to 2 KiB and
output records to 32 KiB. TypeScript bounds buffered output, event rate and subscribers.
Helper termination kills its process group, and close awaits the child and its pipes.

Tradeoff: conservative denial and explicit re-verification take precedence over availability
on desktops with incomplete lock integration. A single installed GJS helper avoids a new
D-Bus implementation or npm dependency; it adds a documented Linux system dependency.

## Verification

Run the security and CLI scoped checks and typechecks through an isolated environment.
For offline verification use `dbus-run-session` with a synthetic service owning
`org.freedesktop.login1`, implementing `GetSessionByPID`, the selected session and manager
properties, seat `ActiveSession`, property changes and lock/suspend signals. A private driver
uses the internal process-launch seam to run the fixed helper against that disposable socket.
The published package exports no transport or trust override. Never direct this reproduction
at the workstation system or personal session bus.

Expected sequence: initial false hint stays denied; emit true, wait for a corroborating
snapshot, emit false, then a fresh snapshot enables. Issue a lock while an operation is
pending; the synchronous subscriber must see an already-denied sample before any new work.
Returning another false snapshot must not restore access. Repeat the cycle, close twice and
check that no helper or listener survives. Capture each result and cleanup receipt privately.

| Journey | Software evidence |
| --- | --- |
| Default false hint, observed lock/unlock cycle, repeated synchronous reads | PASS on private IPC; default false stayed denied and the complete cycle enabled. |
| Lock request during pending work and a read racing a lock | PASS; withdrawal was synchronous and a stale read did not re-enable. |
| Wrong user, remote, inactive, detached, nongraphical, greeter, missing session or different active seat | PASS; all denied. |
| Property invalidation, unknown property, malformed or oversized signals | PASS; denied without private data in diagnostics. |
| Helper silence, failing subscriber, setup close, reentrant close and repeated close | PASS; denied and the helper was reaped. |
| Reentrant close with several listeners, a blocking subscriber, a blocked event loop, old/future records, partial pipes and generation mismatch | PASS; every remaining listener received denial, expired positive data was refused and close reaped each helper. |
| Forged bus environment variables, a missing helper or inaccessible bus, and a signal from a different sender | PASS; the public launcher kept its fixed command and environment, missing dependencies denied and the unrelated sender could not change trust. |
| Rapid changes, active-session loss, suspend/shutdown preparation, service owner loss and private-bus loss | PASS on private IPC; private work stayed denied after uncertainty and required fresh verification or reopen. |

No repository test cases were added. Boundary, race, decoder and cross-module host coverage
belong to the later reviewed test phase. A private process seam and synthetic service cannot
prove a real locker reports every physical lock. With consent, next verify the complete host
journey on a named desktop, including normal lock, lid/suspend, logout, service failure and
physical unlock. Do not advertise physical support before that evidence exists.

## Extension point

Compose the observer with the CLI owner's existing permission and withdrawal rules, not a
second authorization policy. Any support for another desktop source must establish both
trusted identity and complete lock reporting before replacing this evidence rule. A new
transport must preserve subscription ordering, pinned ownership, deadlines, synchronous
withdrawal and bounded cleanup. No future source should turn ambiguity into an unlocked state.
