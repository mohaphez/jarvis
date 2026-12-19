# @jarvis/security

`createX11DesktopSurface(environment)` provides the X11-only desktop observation/action boundary: bounded helper queries, exact window identity/focus checks, relative click, bounded ASCII typing and allowlisted app launch using a minimal X11 child environment. No Wayland backend or screenshot capture is offered.

Local authority for provider consent, operating-system credentials, profile ownership and
same-user control. Consent is deny-by-default and binds the exact provider, endpoint
environment, model and role. No microphone or wake permission creates hosted consent.

## Connection consent

`ConsentPrompt.askConnection` returns `once`, `process`, `always` or `false`:

- `once` covers one session and is cleared by `ConsentPolicy.endSession`, including a failed
  start. `ConversationHost` calls this when the engine invalidates the session.
- `process` remains until runtime revocation or process exit. The existing public
  `ConsentPolicy.grant(destination)` keeps this lifetime.
- `always` is accepted only for the voice role. The trusted caller must save the exact
  destination in the separate owner-only permissions file before returning this answer, then
  load it through the policy's `saved` constructor option on a later run. The policy itself
  performs no file I/O.

Lock and abort deny pending and new requests. Revocation removes every runtime lifetime for
the exact destination and aborts its open prompt; emergency revocation clears all runtime
consent. Removing the persistent choice is a separate locked settings operation. Credential
readers still recheck `covers` before and after key lookup, so a later answer, changed route or
revoked grant cannot release a key.

## Linux desktop lock observation

`observeDesktopLock()` returns one `DesktopLockObserver` immediately, initially denied.
It is a library capability. No production command uses it yet. The observer contributes only
the desktop fact to the [permission model](../../docs/security/permission-model.md); it never
grants permission, opens a credential store, locks a screen or replays interrupted work.

```ts
import { observeDesktopLock } from "@jarvis/security";

const desktop = observeDesktopLock();
const unsubscribe = desktop.subscribe((sample) => {
  if (!sample.available) {
    withdrawPendingApprovals();
    interruptPrivateWork();
  }
});

function available(): boolean {
  return desktop.sample().available === true && profileAllowed() && !privateMode() && !stopping();
}

// Recheck available() immediately before each protected read, write, approval and output.
// On owner shutdown, withdraw first, then drain the runner and close the observer.
unsubscribe();
await desktop.close();
```

The host supplies the functions in this example. In the CLI, compose this with
`TrustedJobHost.available` and `TrustedJobHost.subscribe` in
[`ports.ts`](../../apps/cli/src/ports.ts); propagate denial through the existing job host
change path and executor lock path. Also subscribe to profile, privacy, withdrawal and
emergency state. An unlock permits a new authorization attempt, never reuse of an old grant.

For `TrustedJobHost.subscribe`, map every unavailable desktop sample to `"locked"`, including
the observer's reason `"changed"`. That retires the runner and cancels work. A literal
available sample maps to `"changed"`. Keep the two contracts explicit:

```ts
function subscribeDesktop(listener: (change: "locked" | "changed") => void): () => void {
  return desktop.subscribe((sample) => {
    listener(sample.available === true ? "changed" : "locked");
  });
}
```

The host must also call `ToolExecutor.lock()` on denial. Call `unlock()` only after the
desktop sample and all host rules permit it. The host owns the runner, executor and other
subscriptions; it must drain them before completing shutdown.

`sample()` does constant work without I/O and returns a frozen `{ available, reason }`.
Only `unlocked` has `available: true`. `subscribe` immediately reports the current sample,
then reports changes synchronously after replacing that sample. Inside a withdrawal callback,
`sample().available` is already false. Its unsubscribe function is idempotent. At most 32
subscribers are allowed. A throwing subscriber disables the observer; reentrant sampling,
unsubscription and close are supported. `close()` withdraws synchronously, clears listeners
and awaits process and pipe closure. Repeated calls return the same promise.

### Requirements and lock reporting

Linux needs `/usr/bin/gjs`, Gio, GioUnix and a running system login1 service. Install the
distribution's GJS/GObject-introspection packages through the normal system administrator.
No additional npm package or bus-policy permission is needed. The fixed helper uses normal
signal subscriptions on `unix:path=/run/dbus/system_bus_socket`, ignores inherited bus
addresses and does not activate services or request interactive authorization. It starts
once per observer, not per sample. No shell, sudo, arbitrary helper path or configuration
switch can replace it. Helper errors and observed user/session fields never reach logs.

Start the application inside the owner's local graphical login session. login1 resolves
the actual application process ID, supplied internally, and must report the same OS user,
class `user`, type `x11` or `wayland`, a nonempty seat, active state and a matching seat active
session. SSH, text consoles, detached user-manager services, greeters and sessions without
this evidence are unsupported. There is no selection of another session from an environment
variable, a list of logged-in users or a command-line argument.

login1's `LockedHint=false` can be a default on a desktop without a locker integration.
This observer therefore starts with `verification_required`. After observation starts:

1. Manually lock the desktop using its normal controls. Its locker must publish a
   `PropertiesChanged` update containing only boolean `LockedHint=true` on that session.
2. Keep it locked for at least one successful refresh, normally two seconds.
3. Unlock normally. The locker must publish the corresponding `LockedHint=false` update.
   A fresh matching unlocked snapshot then permits access.

Both updates need matching fresh snapshots on the same connection. Merely receiving a
`Lock` or `Unlock` request never proves the locker acted. A lock request, invalidation,
other property update or uncertain event immediately withdraws availability and clears
verification. A new complete cycle is required. This conservative integration does not
support lockers that omit hints, combine the lock update with other properties or fail to
report every lock. Do not change permission policy to bypass this limit.

The helper subscribes before the first snapshot and checks the service's unique owner.
It performs one bounded batch of read-only refreshes every two seconds over the same
connection. Signals invalidate pending batches. Reads time out after 1.5 seconds per stage;
no batch overlaps another. Snapshots expire after five seconds, checked both by a timer
and synchronously by `sample()` using elapsed and wall time. Silence, observer exit, service
owner loss, session/seat changes, inactive status, suspend and shutdown deny access. Terminal
failures need `close()` and an explicit new observer, followed by verification again.

### Diagnosing denial

| Reason | Next step |
| --- | --- |
| `starting`, `changed` | Wait for a fresh read. Private actions remain denied. |
| `verification_required`, `locked` | Complete the manual cycle above. Leave ordinary conversation available under its own permissions. |
| `observer_unavailable` | Check GJS, GioUnix, system D-Bus and login1 availability. Restart explicitly after fixing the dependency. Do not loosen system-bus policy or redirect its address. |
| `session_unavailable` | Launch from the active graphical user's session. After suspend, logout or a seat change, reopen and verify again. |
| `invalid_observation`, `stale` | Stop private work, close, diagnose the source and reopen. Never treat a timeout as an unlock. |
| `subscriber_failed` | Repair the trusted host callback or subscriber count, then reopen. |
| `closed` | The observer is permanently denied. |

The bound is to software observation, not physical access. Hints depend on the locker telling
the truth and on the OS delivering events. A disabled or broken locker, compromised same-user
process, screen-reader exposure, unlocked second display or undelivered hardware event cannot
be ruled out by this library. Real desktop, suspend and installation behavior are NOT VERIFIED.
The [feature record](../../docs/milestones/desktop-lock.md) separates private IPC evidence
from the physical acceptance still required.

## Independent writer ownership

`claimIndependentWriter(ownership, profilePath)` accepts only a live ownership object returned
by `acquireProfileOwnership` for that exact normalized profile path. It returns one revocable
lease, or `null` for a copied/forged/released owner, another profile or an existing writer.
Its signal aborts before owner release begins. `release()` drains the application lock only
after the writer releases its lease, so a pending checkpoint rename cannot overwrite a new
owner's state. With no writer, normal startup and release keep the existing behavior.

The [independent runner](../agents/README.md#independent-local-jobs) drains its serialized
writes and releases its lease in `stop`. Stop it before releasing the application owner.
Neither a lease nor a checkpoint grants job permission. The host still needs exact local
approval and must stop independent work on lock, revocation, emergency stop or shutdown.
Voice sleep does not release the application owner or this separately approved work.

All processes must use the same private runtime root and normalized profile spelling for the
Linux ownership lock. Alternate runtime roots do not share that kernel lock; this library
does not claim cross-root or cross-platform coordination. Independent checkpoint opening and
replacement reject directory aliases, including links before missing nested paths; ordinary
owner and profile handling preserve their existing path rules. Synthetic contention, forged-owner,
writer-drain and separate-profile checks are recorded in the
[background work milestone](../../docs/milestones/background-work.md).

## Independent local tool binding

`ToolExecutor.bindIndependentTool({ manifest, engineVersion?, tool, dispatch })` is the only
way a tool call can run as separately approved work after a session. The trusted host
supplies the decoded manifest it already holds, a `{ module, server, tool }` reference and
its one local implementation. The executor binds the tool only when all of these hold:

- `parseModuleManifest` accepts the manifest.
- `checkEngineCompatibility` accepts it for `engineVersion`, by default this SDK's engine.
- It declares the tool on a `stdio` server under a capability of kind `local`.
- The current registration matches it exactly: module version, capability, local target, and
  limits no higher than the manifest requests.

`read-private`, `network` and `remote-effect` tools are refused (`not_local`) even with a
local target. Local transport alone is never enough. A tool can have one live binding
(`busy`), and the executor holds at most 16.

With one argument, `bindIndependentTool` uses an existing registration. A host enabling a
new tool can pass its `ToolRegistration` as the second argument. The executor checks the
same declaration and limits, then adds the registration and binding together. An existing
key or full binding table returns `busy`. An invalid registration, a different tool key or
a full registry returns `registration_refused`. A refusal leaves both tables unchanged.

The public binding exposes only its frozen `definition` and `close()`. It has no grant or
execution methods. Pass that exact binding to `IndependentJobRunner.open({ tool, ... })`.
Only one live runner can attach, and copying the definition does not copy the binding.
The runner freezes the validated arguments before approval. It uses the matching proposal
once, after approval and a durable claim. Dispatch shares this executor's argument
validation, the module's `maxConcurrentCalls` slots with session operations, the call timeout
and the result bound. When the module is full, the call is refused `busy` and nothing is
queued. A proposal used once, for another job, from another handle or after a lock is refused.

`endSession` and grant revocation do not affect independent work. Lock and emergency stop
abort its in-flight calls and void earlier proposals. `removeModule`, any later `register` of
the tool (even an identical one), emergency stop and `binding.close()` retire the binding;
the host binds again to continue. The executor keeps no unknown independent outcomes: the
runner's durable records own them, so there is one recovery authority. Usage and the full
state machine are in the
[agents guide](../agents/README.md#executor-backed-local-tool).
