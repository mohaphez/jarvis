# English Coach for one voice session

## Status and scope

M8, checked 17 December 2026. A trusted embedding host can select the installed English
Coach for one explicitly approved practice conversation. Synthetic compiled journeys cover
installation, the host lifecycle and the exact signaling request. The terminal does not
offer this selection yet. Live tutoring, model adherence, pronunciation feedback, audio
quality and actual provider support are NOT VERIFIED. This does not pass the
[M8 tutor or M11 release gates](../DEFINITION_OF_DONE.md).

The skill is an external artifact, not bundled engine instructions. There is no learning
website, account, persistent progress, memory or second inference call. The engine and
terminal remain English. Spoken explanations and language switches depend on the selected
model's support, with no special language mode.

## Entry points and ownership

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
Skill text grants no tools, execution, memory or account access. No summaries, descriptions,
settings or history are added. Diagnostics contain no skill text, credentials or paths.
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

## Next consumer

The next consumer is the owner terminal. It must show a trusted disclosure and fresh
practice approval, use the existing profile lease and current destination, close abandoned
selections, and call `startCoach` directly once. It must not save a default Coach choice or
route it through untrusted control clients. Check this caller, the source, host and provider
together when changing the session contract or reviewed artifact. A different Coach artifact
or persistent learning state requires a separate product and security decision.
