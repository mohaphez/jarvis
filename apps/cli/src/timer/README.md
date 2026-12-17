# Reviewed installed Timer contract

This internal library prepares data and one installed tool source for the trusted owner.
It adds no CLI command, menu, provider tool, permission prompt or speech dispatch.
Importing it does not read a store, discover a process or start a countdown.

## Proposal data

`parseTimerProposal` accepts only these complete English forms, ignoring ASCII letter
case, surrounding spaces and repeated spaces. A single final period, exclamation mark or
question mark is optional.

- `Set a timer for 30 seconds.`
- `Start a timer for one second`
- `Start a thirty-second timer`
- `Set a forty-five-second timer`

The verbs are `set` and `start`. The first form accepts `second` or `seconds`; the second
requires `-second timer`. `parseTimerSeconds` is the shared duration parser for these
proposals and the typed owner command. It accepts ASCII integers 1 through 45 without
leading zeroes, English words `one` through `nineteen`, and `twenty`, `thirty` or `forty`
with a permitted unit, separated by a space or hyphen. It returns a canonical decimal string.
The proposal returns only a frozen `{ seconds: "30" }`, or `null` on refusal.

Both parsers bound input to 256 ASCII characters. Negations, quotations, multiple requests,
fractions, other units, controls, mixed tokens, unsupported languages and incomplete forms
fail. No translation or language mode exists here. Provider action text remains untrusted
partial context even when its current text matches a complete form. Parsing cannot determine
whether the provider has finished a turn. The [owner terminal](../../../../docs/typescript-cli.md#installed-timer-in-the-owner-terminal) requires
complete client delegation and separate trusted owner approval. These functions
grant nothing, make no request identity, retain no transcript and log nothing.

## Installed source and approval order

`openReviewedTimer({ store, isAllowed, signal, lifetimeMs, onStarted })` explicitly verifies
and opens the reviewed Timer. The owner supplies its own profile's `ModuleStore`, a live
literal-true permission check, and a withdrawal signal independent of voice. Abort it on
lock, permission withdrawal or shutdown. The lifetime includes setup and is an integral
1 through 120,000 milliseconds. Use enough time for discovery and the approved duration.

The source requires Timer 0.1.0 from reviewed catalog revision `ff2c9fe`, artifact SHA-256
`d7342a1f4cf579d16aba419f1accb3515288c8a45c40b449acb926ace53dce17`, the active approved
local `timer` capability, server `timer` and tool `start_timer`. It re-verifies installed
files before and after detecting the real `ModuleLauncher`. The verified manifest and the
same store's active directory supply the launch inputs. The normalized tool fingerprint
must be the reviewed `c2c5f91a0ee59d63011af3cc114746f26e39fec0a978fcadcb2317de9238b4df`.
Missing isolation, changed files, revoked snapshots and different schemas fail closed.
There is no native process fallback or automatic retry.

On success, pass `source.tool` directly to `IndependentJobRunner.open({ tool, ... })`.
It fixes adapter `timer`, version `v1`, input field `seconds` and one opaque binding on a
fresh dedicated executor. The runner continues to own the profile writer lease, exact job
approval, durable claim, result retention and notices. This library supplies no runner and
has no call method.

For each exact approval, the owner must:

1. Freeze its own job request with fresh local request and operation UUIDs and the parser's
   canonical seconds. Display the runner's exact intent, limits and deadline in trusted UI.
2. Obtain the user's exact approval, await `source.reverify()`, then recheck the same pending
   intent, current unlocked authority and approval signal before returning literal `true`.
   A successful re-verification is installation evidence, not consent.
3. Keep the runner and source alive after voice ends. Read `source.status` for current
   process and authority liveness. `reverify()` performs bounded disk verification only at
   explicit owner checkpoints, never per audio frame. A false result awaits retirement.
4. After the operation settles or is cancelled, stop the runner as appropriate and await
   `source.close()`. It is idempotent and awaits sandbox exit. For another operation, explicitly
   open a fresh source and runner using the owner's lease. Do not retain the old binding or
   retry an uncertain call. Restarted runner records never replay a countdown.

## Start, elapsed and notice evidence

`onStarted` exposes only the frozen operation ID and numeric total from one correlated
pending MCP progress notification. Before confirming start, the owner must match both to
its immutable pending operation and `Number(pending.inputs.seconds)`. Ignore evidence for
a different operation or total. Consent, a transport write, generic success and progress
do not establish elapsed time.

The source accepts terminal success only when that same `tools/call` explicitly returns
`isError: false` and exactly `{ status: "elapsed", seconds: "30" }` as structured content,
where seconds equals the actual immutable invocation's canonical input. Missing fields,
extra structured fields, wrong values and errors remain uncertain after dispatch. Text is
inert and never enters automatic notice logic. This receipt check is a pure predicate on
the existing independent MCP path.

For automatic delivery, consider only a succeeded, current-process record from this
dedicated source, then ask the unchanged runner for its one-time generic notice. Offer a
local cue only after that generic claim is delivered and current host policy still permits
it. Never parse retained text into a notice, render it as trusted instructions, or infer
audible delivery from a successful software call. Explicit result reads and all existing
lock, disclosure, expiry and retention checks still apply.
