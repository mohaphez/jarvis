# English Coach for one voice session

## Status and scope

M8, checked 17 December 2026. A trusted embedding host can select the installed English
Coach for one explicitly approved practice conversation. Inside `jarvis run`, type `coach`
while idle or say “Start English Coach” to propose it. Synthetic compiled journeys cover installation, the owner terminal,
the host lifecycle and the exact signaling request. Live tutoring, model adherence, pronunciation feedback, audio
quality and actual provider support are NOT VERIFIED. This does not pass the
[M8 tutor or M11 release gates](../DEFINITION_OF_DONE.md).

The skill is an external artifact, not bundled engine instructions. There is no learning
website, account, skill-owned progress store or second inference call. The engine and
terminal remain English. Spoken explanations and language switches depend on the selected
model's support, with no special language mode.

## Entry points and ownership

The [`owner terminal`](../../apps/cli/src/owner.ts) accepts `coach` only from its existing
local input receiver. It takes no arguments and has no socket equivalent. A fresh completed
speech turn can instead propose a switch. The existing session stays open during review.
New speech, session loss or withdrawal invalidates the pending proposal. After checking run
authorization or terminal approval and verifying installation, the owner ends that session before requesting the
new one. A question about English or ordinary practice does not request the switch. Enter,
`start` and wake remain ordinary conversations. Quit Jarvis before using the
[module manager](../typescript-cli.md#external-modules) to install and enable the exact
reviewed artifact. `jarvis modules status english-coach` shows its installed identity.
Installation and enablement alone never approve a practice conversation.

Coach requires the current private terminal, an unmuted owner, remaining voice starts
and, by default, [verified desktop observation](desktop-lock.md). Only a spoken hands-free
switch can use the [module or action override](module-management.md#hands-free-verification).
With a missing login session the default policy denied Coach while allowing voice Timer
in the 18 December 2026 offline run. Live switching remains unverified.

`--hands-free` authorizes only the spoken switch without a code. On 18 December 2026,
synthetic speech switched the ordinary session to one verified 3,571-character Coach
session on a fake route. A repeated “Hey Jarvis, start English Coach” also switched
successfully. A simulated desktop lock ended it. No provider was contacted.

For typed commands and ordinary runs the owner shows the reviewed module, version and full artifact digest, the exact voice
provider, environment and model, data sent, possible charges, the one-session scope and
maximum lifetime. Approve with the exact positive word and fresh code shown in the terminal.
Anything else declines. The prompt drains queued input and refuses marked paste and reused
codes. Identical unmarked bytes cannot establish physical typing; the local terminal is
the trusted input. Ordinary microphone and hosted connection permissions still apply
independently, including their ordinary saved policies. Neither is Coach approval. Coach
approval is never saved and grants no action, lesson or memory permission.

The CLI's [`openReviewedCoach`](../../apps/cli/src/coach/source.ts) accepts the store already
opened under the owner's profile lease, the exact voice destination, a trusted `isAllowed`
callback, an owner-controlled abort signal and `expiresAt`. The expiry is an integral Unix
timestamp in milliseconds, later than now and at most 120,000 ms away. It covers preparation
and the selected session, not only the selection prompt. The source returns either a
one-use `CoachSession` or a fixed refusal code. It reads no caller path or catalog prose and
launches no executable.

[`REVIEWED_COACH`](../../packages/providers/src/coach.ts) is the authoritative pin for
`english-coach` version `0.1.0`, artifact SHA-256
`d04235442547c08ec6423c98788879408cfc97bca8b7156c1acad0710ffc7fef`.
The artifact must be enabled, verified and compatible, with exactly the `coach` skill and
no executable capabilities or MCP servers. The provider separately requires exactly 3,571
UTF-8 bytes with SHA-256
`7227f561fd25d60b1900572a14372cc58fca0c1d8f31e32deafb029735984102`.
Changing either reviewed identity requires a new review, not a caller-supplied digest.

The trusted caller obtains fresh approval to send this skill to the disclosed destination
for this practice session. Its callback returns literal `true` only while that separate
grant remains valid. It must abort immediately on lock, revocation, loss of grant or shutdown.
The caller closes a selection it abandons. Enabling the module, saved connection consent,
transcripts and spoken agreement cannot provide practice approval. The existing
[permission](../security/permission-model.md) and
[retention](../security/privacy-and-retention.md) rules still apply.

[`ConversationHost.startCoach`](../../packages/conversation/src/host.ts) claims the capability
for that invocation. `CoachStartResult` adds `coach_unavailable` to the ordinary start
results. The ordinary `start()` contract remains unchanged. The selected destination must
match the profile through `sameDestination`, and injected provider resolvers refuse Coach.
Connection consent, usage limits and completed local-turn action authorization remain
separate and authoritative.

## State and invariants

The selection moves from verified and available to claimed for one explicit start, then
retired on refusal, end or withdrawal. A failed or interrupted start consumes it. There is
no pending next-session option or silent downgrade to plain conversation. Claiming a
selection does not authorize capture or signaling.

The owner reserves one request before preparing its disclosure. It uses the existing
single prompt, fresh-input barrier, profile lease, store path and desktop observer. The
120-second ceiling starts at this request, so disclosure, verification and microphone
approval use that same window. The existing startup deadline, quiet limit, shorter session
ceiling and accepted-start accounting still apply. Read-only `usage` retains the pending
question with its original timeout and drains queued responses before restoring it.

Stop, mute, shutdown, closed input, loss of a safe terminal, lock, stale observation and
withdrawal retire the request or end its selected session. The owner checks terminal
availability every 250 ms while practice is pending or active, without disk or provider I/O.
It rechecks authority after asynchronous preparation and immediately before the direct
`startCoach` invocation. Competing ordinary starts cannot consume that selection. Later
valid consent questions do not revoke an active practice merely by existing. Listeners and
timers are removed on retirement. Shutdown waits up to ten seconds for Coach preparation.
If opening the module store stalls, Jarvis closes desktop observation and returns a failure
without waiting a second time. An embedded caller keeps the profile locked until preparation
settles. If the CLI exits first, the kernel releases its lock at process exit. A late store
result cannot start a conversation.

The engine resolves its provider synchronously before awaiting connection consent. The host
captures the claimed selection in that provider instance and binds revocation to the
resulting local session. An interrupted, nested or refused start cannot give the selection
to an ordinary or wake start. Session invalidation detaches the listener before retiring the
selection. A late abort cannot stop a replacement conversation.

The installed source uses the existing module store's verification and active-entry signal.
It rechecks installed bytes and the same active identity at the final send boundary. The
provider checks authority after each preparation wait and synchronously just before
signaling. Startup keeps the original 15,000 ms absolute deadline; no step renews it.
Cancellation abandons late results and releases the peer. Neither refusal nor timeout retries.
The store has no file watcher: changes are detected at verification or through owner-routed
store changes. The owner must retain the existing single-profile lease discipline.

Only the verified skill reaches the provider, once, within explicit untrusted teaching-data
delimiters. Original plain or client-action constraints and language guidance remain intact.
Skill text grants no tools, execution, memory or account access. The host's separate
[conversation archive](reviewed-memory.md#conversation-archive) choices apply to lessons,
including route-bound recall. The skill itself supplies no prior history. Diagnostics contain no skill text, credentials or paths.
After signaling, withdrawal ends the local session; it cannot recall data already sent.
Ordinary conversations perform no module reads.

## Synthetic verification

Build the affected packages with serial workspace checks, then exercise the compiled
source, host and provider with a disposable private profile. Use the paired reviewed
artifact, synthetic voice, a fake credential reader, an in-memory peer and controlled
signaling transport. No network, account, paid operation or device is needed.

1. Install and enable the artifact, delete the disposable installation source, then obtain
   a fresh practice selection. Start with `startCoach`, inspect the create-session request
   and confirm the exact skill occurs once, the original constraints remain, only the chosen
   model is named, and no tools, metadata, history or arbitrary settings are present. Repeat
   with client actions enabled. End, try the spent selection, then start ordinarily and by
   wake. Expect refusal of reuse and byte-identical ordinary instructions in both successors.
2. Refuse missing, disabled or changed installations, wrong identity, absent or nonliteral
   authority, abort, expiry, unsupported route, wrong destination and injected providers.
   Exercise busy, muted, exhausted and denied-consent starts. Change installed bytes during
   preparation; disable before and after activation. Interrupt or reenter a selected start
   and start a replacement. Expect no unauthorized guidance, retry or queued selection, and
   no old callback ending the replacement.
3. Hold verification, credentials, the peer offer or signaling. Revoke authority or advance
   the original startup deadline. Release late results. Expect no delayed signaling before
   an authorized send, no attached late response, released media and peer resources, removed
   authority listeners and diagnostics without private fields. Revocation after an authorized
   request ends the session without claiming to erase that request.

These journeys passed with the real compiled installed source, module store, conversation
host, instruction builder and signaling validator. The transport and peer were synthetic.
Wrong version and digest refusals also used modified records returned after real store
verification; actual installed-file tampering was checked separately. No fixture proves
model behavior, remote retention, live transport, audible delivery or physical-device support.
New repository test cases were not added. Durable regression coverage remains DEFERRED to
the integration test phase; independent review and the final full gate remain pending.

For the terminal journey, install and enable the independently packed reviewed artifact in
a disposable profile, then remove the disposable source artifact. Run the compiled owner
through a PTY with controlled desktop-lock protocol data, synthetic capture and peer,
fake credentials and intercepted signaling. Establish observation, type `coach`, approve
its word and fresh code, then separately approve ordinary voice permissions. Observe one
accepted start and one request containing exactly the reviewed guidance. Stop, press Enter
for a plain successor and restart the owner. Both ordinary requests must omit the guidance.
Check help at narrow and normal widths under a non-English locale. These terminal journeys
passed without devices, network or accounts. The evidence is synthetic and makes no live
teaching, retention, pronunciation, billing or physical lock claim.

Terminal refusal checks also covered missing, disabled, wrong-pin and modified installed
files, an invalid route, unsafe output, unavailable or unverified desktop observation,
mute, exhaustion, default decline, bare `yes`, old and wrong codes, queued input and
fragmented marked paste. Saved ordinary voice permissions still required a fresh Coach
decision. Socket requests and spoken transcripts could not select Coach.

Held input, store verification, credentials, peer offers and signaling were interrupted
by stop and lock. Releasing late work caused no fallback or second request. The original
15-second startup deadline was exercised with a held credential read. Active practice
closed on lock, stale observation and unsafe terminal output; a later ordinary conversation
survived retirement of an older request. The absolute request expiry was checked by advancing
only the owner's clock in the private runner. It was simulated, not a 120-second wall-clock
endurance run. A pending Timer approval kept one prompt, and an independently approved
Timer could finish during practice. Delayed successful terminal writes were drained before
private disclosure or prompt restoration; output timeout and partial output refused safely.

With the store open held past shutdown, the compiled terminal previously announced exit
but was still running after 12 seconds. The repaired terminal exited with status 1 after
10.03 seconds without releasing the hold. A second owner could not take the profile while
the first process still had pending work. A separate run released the hold after the
command returned and reacquired the same profile in that process. Neither run read a key,
opened capture or sent a request. Both allowed a new owner after process exit. These checks
held a promise, not a kernel I/O operation.

Durable cases for prompt freshness, permission separation, lifecycle races, limits and
Timer coexistence remain DEFERRED to the integration test phase. The private checks do not
replace independent review or the final full gate.

## Extension point

The owner terminal is the current consumer. Its request state keeps fresh practice
approval separate from pending microphone and connection prompts, uses the current
destination and closes abandoned selections. Keep the direct one-use `startCoach` call;
do not save a default Coach choice or route it through untrusted control clients.
Check this caller, the source, host and provider
together when changing the session contract or reviewed artifact. A different Coach artifact
or persistent learning state requires a separate product and security decision.
