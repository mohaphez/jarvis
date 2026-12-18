# Reviewed installed Timer contract

This internal library prepares data and one installed tool source for the trusted owner.
It adds no CLI command, menu, provider tool, permission prompt or speech dispatch.
Importing it does not read a store, discover a process or start a countdown.

## Proposal data

`parseTimerProposal` accepts only these complete English forms, ignoring ASCII letter
case, surrounding spaces and repeated spaces. A single final period, exclamation mark or
question mark is optional.

- `Set a timer for 30 seconds.`
- `Could you set timer for 1 minute?`
- `Hey Jarvis, could you set timer for one minute?`
- `Start a timer for one second`
- `Start a thirty-second timer`
- `Set a forty-five-second timer`
- `Could you set up one minute timer?`
- `Hello, could you set up a two minute timer for me please?`

Natural whole requests also include `Great, could you set up the timer for one minute`,
`Okay, timer for 55 second`, `Jarvis, set a timer for one minute`, `timer 2 minutes` and
`set a timer for two hours`. After `set`, `set up` or `start`, the article `a` or `the` is
optional in either word order. Before `timer`, a space or hyphen can separate the number
and unit. The parser accepts listed courtesy prefixes and a
single duration; it does not search arbitrary conversation text for a timer substring.

`parseTimerSeconds` is the shared duration parser for proposals and the typed owner command.
It accepts ASCII integers without leading zeroes, English number words through thousands,
and an optional `second`, `minute` or `hour` unit, singular or plural. Without a unit the
quantity is seconds. The result must be between 1 and 86,400 seconds inclusive. Compound
number words may use hyphens; hundreds may include `and`. It returns a canonical decimal string.
The proposal returns only a frozen `{ seconds: "30" }`, or `null` on refusal.

Both parsers bound input to 256 ASCII characters. Negations, quotations, multiple requests,
fractions, mixed duration units, controls, mixed tokens, unsupported languages and incomplete forms
fail. No translation or language mode exists here. Provider action text remains untrusted
partial context even when its current text matches a complete form. Parsing cannot determine
whether the provider has finished a turn. The [owner terminal](../../../../docs/typescript-cli.md#installed-timer-in-the-owner-terminal) requires
a completed local speech turn and a separate run grant or exact approval. These functions
grant nothing, make no request identity, retain no transcript and log nothing.

## Installed source and approval order

`openReviewedTimer({ store, isAllowed, signal, lifetimeMs, onStarted })` explicitly verifies
and opens the reviewed Timer. The owner supplies its own profile's `ModuleStore`, a live
literal-true permission check, and a withdrawal signal independent of voice. Abort it on
lock, permission withdrawal or shutdown. The lifetime includes setup and is an integral
1 through 86,460,000 milliseconds. Use enough time for discovery and the approved duration.

The authoritative `REVIEWED_TIMER` export requires Timer 0.2.0, artifact SHA-256
`5ce3c21b0a7c0e3e40b3442c05d5c738569981ac0eb8ba6049b36b249c95743c`, the active approved
local `timer` capability, server `timer` and tool `start_timer`. It re-verifies installed
files before and after detecting the real `ModuleLauncher`. The verified manifest and the
same store's active directory supply the launch inputs. The normalized tool fingerprint
must be the reviewed `a40847833809f034df25618d9fc388c28ce6221336fa6e6f994b74f8e178d410`.
Missing isolation, changed files, revoked snapshots and different schemas fail closed.
There is no native process fallback or automatic retry.

The module advertises a bounded one-to-five-character string schema. Its Python executable
strictly validates canonical ASCII seconds in range before casting and starting. The schema
change requires the new fingerprint; Timer 0.1.0 cannot satisfy the new pin. Voice support
checks the exact artifact identity and approved local capability before advertising availability.

The owner reserves the exact duration plus a 60-second setup, claim and delivery margin.
That deadline bounds the runner and sandbox; an explicit local MCP limit is narrowed to the
remaining source lifetime. Pending approval still expires after 60 seconds. Session work
and default MCP calls remain capped at 60 seconds. A manifest's larger ceiling grants no
authority and does not extend an existing session ticket.
The independent content-retention ceiling includes that same minute, so a 24-hour timer's
receipt can remain available when it finishes. The exact retention is shown for approval.

`TimerOwner.localProposal(seconds, signal, mode, outcome?)` synchronously reserves a validated canonical
local proposal through the same request path. The default is `review`. The CLI only passes
`hands-free` for a completed local speech turn under explicit run authorization. Withdrawal
cancels a pending question; after the exact grant the independent operation keeps its own
lifetime. A detected lock, revocation and shutdown still abort it. Desktop verification
defaults off only for hands-free voice Timer. The optional outcome callback ties local
events to the original request in the opted-in conversation archive.

On success, pass `source.tool` directly to `IndependentJobRunner.open({ tool, ... })`.
It fixes adapter `timer`, version `v1`, input field `seconds` and one opaque binding on a
fresh dedicated executor. The runner continues to own the profile writer lease, exact job
approval, durable claim, result retention and notices. This library supplies no runner and
has no call method.

For each exact approval, the owner must:

1. Freeze its own job request with fresh local request and operation UUIDs and the parser's
   canonical seconds. Validate the runner's exact intent, limits and deadline in both modes.
2. Check hands-free scope or obtain exact terminal approval, await `source.reverify()`, then recheck the same pending
   intent, current action-specific authority and approval signal before returning literal `true`.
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
