# Independent jobs, result delivery and memory

**M4, M5 and M7 · independent jobs and private inbox library implemented, synthetic evidence only · checked December 16, 2026.** The [session job runner](../../packages/agents/src/jobs.ts) still forgets work on session end. The separate [independent runner](../../packages/agents/src/independent.ts) can complete one explicitly approved local read-only operation with voice closed, retain a bounded result, expose metadata and optionally offer one generic local notice. The [terminal client](../typescript-cli.md) does not yet expose these interfaces. Production notices, external tools and memory remain unsupported.

## Implemented local checkpoint interface

The [package guide](../../packages/agents/README.md#independent-local-jobs) describes the callable
interface and contains a disposable synthetic replay. The runner receives one trusted local
adapter and trusted approval interface from the host. A request cannot choose code or tools.
Exact profile, opaque request/operation IDs, allowed inputs, adapter/version, expiry, retention
and ceilings are frozen before approval. Retention and literal local approval are mandatory;
session grants, transcripts and checkpoint records confer no authority.

`start` reserves bounded identity, asks approval outside the writer, commits a version-1 claim,
then dispatches at most once outside the writer after current-policy and deadline checks.
Version-2 settlement commits a validated terminal outcome and `pendingResult` identity together.
The decoder requires result text and pending identity together or neither. Dispatch checks
current state after the last clock/policy callback; late approval cannot change terminal state.
Read-only `inspect` returns authorized retained records. `cancel` aborts work; `delete` removes
content and pending delivery while keeping replay protection. `stop` handles lock, revocation,
emergency stop and shutdown without waiting for ignored adapter aborts. Voice sleep remains
independent. The host must wire those lifecycle events before exposing the library to users.
Opening interrupted by owner release rejects and drains its lease without returning a runner.
Deletion reports success only after commit. Inspection applies the same retention rule as
pruning after its final policy/clock callbacks, withholding content and metadata that expire
during the read. The same rule supplies `lookup` metadata and explicit `readResult` retrieval.

## Private inbox and lookup interface

The [inbox contract](../../packages/agents/src/inbox.ts) and
[package guide](../../packages/agents/README.md#private-inbox-and-one-time-notices) define the
next owner CLI's interface. `lookup` includes current approval/denial reservations and durable
terminal states without returning result text. It provides short labels, adapter/version
provenance, observation and retention times, current-process status and result availability.
Filter by exact job UUID, bounded label topic and an explicit time zone's local calendar date,
including `today` and `yesterday`. Multiple matches return `ambiguous` with alternatives. Reads
never rerun work, prompt for job approval or change a voice session's idle clock. Missing or
expired results do not imply that no work occurred. Approval denials remain in bounded volatile
reservations only; no denied request or raw lookup input is stored.

`readResult(resultId)` explicitly retrieves retained untrusted text under current local policy.
It returns `null` after deletion, expiry or for another profile. Notice delivery does not consume
content. Compatibility `inspect()` remains content-bearing for trusted local callers. None of
these reads authorizes sending data to a provider, speaking it or saving memory.

The stable result identity, still called `pendingResult` in checkpoint records, is distinct
from `notice`. A notice transitions `pending` to durable `claimed` before any output, then to
`delivered`, `suppressed` or `uncertain`. Literal true from direct synchronous local emission is
required to acknowledge delivery. False, throws, failed acknowledgment or interrupted claims
are never automatically retried. Restart changes a claimed notice to uncertain and emits
nothing. Losing eligibility after claim sacrifices the notice rather than risking repetition.
An ineligible offer before claim stays pending. Retrieval remains available independently.

`onInboxReady` allows one synchronous event listener with no payload and no restart replay.
Successful retained settlement signals outside the writer. Subscribe before starting work;
inspect metadata once when opening. There is no watcher, polling loop, retained event queue,
new process or automatic output. Listener failure cannot undo settlement.

`start(request, origin)` optionally binds a fresh process-local `Symbol()` to the originating
conversation. `offerNotice(resultId, sink)` requires fresh positive work authorization and
trusted host context before claim and again after storage, immediately before emission. It
requires opted-in, known unlocked, unmuted, non-private state, a safe pause without user or
assistant speech, pending reply or credential prompt. An active session must match the exact
origin symbol. Registered global symbols are refused. A restarted process cannot reconstruct
it from a session number. Asleep output
requires separate explicit offline permission. The sink receives only the fixed generic
`INDEPENDENT_RESULT_NOTICE`, with no job ID, label, provenance or result bytes. Output must be
direct local synchronous output, never a delayed screen queue or hosted speech. The library
does not supply positive OS-unlock evidence. A CLI without that evidence must keep unsolicited
notices disabled. Stop/revocation lifecycle wiring remains mandatory.

The host must also call `invalidateDisclosure()` synchronously before changing a disclosure
input, including changes inside sampling callbacks. This covers grant, mute, privacy, lock,
session, speech, pending answer, credential prompt, consent and offline-permission transitions,
and explicit clock adjustments during a sample. The call invalidates only in-flight reads and
offers, with no I/O, job cancellation or pending-notice consumption. `stop` remains required
for lock, revocation, emergency stop and shutdown. Sampling ports are read-only; a finite
callback order cannot detect arbitrary silent mutation by the last callback.

`inspect`, `lookup`, `readResult` and both notice eligibility checks share one bounded
authorization/retention/lifecycle boundary. It observes policy, context and time twice, then
confirms policy/context after the clock. Revision, ownership and generation checks follow
each host callback. Claim preconditions also run after the writer's clock sample and before
storage. Time advanced by earlier policy/context callbacks counts toward expiry. There is no
polling or retry loop. Host invalidation, rather than a particular callback count, closes
reentrant changes during the final sample or storage wait. The next CLI must wire the actual
transitions before exposing these interfaces.

The read boundary extends to the public promise. Its settling continuation rechecks the
captured revision, generation and ownership, then resolves immediately with frozen data, with
no host callback or promise adoption after that check. Invalidation, `stop` or `delete` before
settlement rejects the read as `closed` without metadata or content.

All durable transitions reuse the existing writer and retention rule. Schema 2 adds strict
notice validation while accepting earlier valid schema-1 checkpoints. Upgrade preserves
identities and unresolved operations; it never resets replay protection or grants authority.
Schema 2 derives `version` from `state` and omits null optional fields, so every record that
carries a notice is at least 5 bytes smaller than in schema 1. A full schema-1 checkpoint
near the unchanged 262,144-byte cap, with or without an unresolved claim, recovers and
records notice transitions without eviction or a larger cap.
Unknown fields, schemas and inconsistent content/notice states fail closed. No grants, origin
tokens or callback credentials are stored.

The existing adapter promise is the completion capability. Its single resolver remains bound
to the immutable operation context after voice sleep; duplicates and changed later resolutions
cannot settle again. Late, revoked or malformed completions cannot revive content. There is no
global result setter or completion by guessed job ID. A later stdio bridge must correlate its
bounded, validated response to that one context and resolver, propagate abort, and keep provider
and disclosure authority in the host. No stdio transport exists in this slice.

The source of truth is the [strict checkpoint format](../../packages/agents/src/checkpoints.ts),
serialized by that runner under an [authentic exclusive writer lease](../../packages/security/src/ownership.ts).
The [private file helpers](../../packages/configuration/src/files.ts) derive a fixed sibling of
the owned profile, validate owner-only files and atomically replace them. One application owner
keeps its Linux kernel lock until the checkpoint writer drains. All processes must use the same
runtime root and normalized profile spelling; alternate roots are outside the lock's scope.
Independent checkpoint I/O rejects directory aliases even before missing nested paths, keeping
the lock spelling and file destination aligned. Ordinary profile path behavior is unchanged.

The checkpoint contains opaque IDs, an exact-intent hash, short label/adapter codes, timestamps,
ceilings, state and opted-in result text. Inputs, approvals, bearer grants, credentials, raw
audio, transcripts and provider context are never stored. Results are untrusted data. Content
expires separately from finite metadata while the owner runs and on next open/inspection;
files can remain while the application is stopped, but expired content is not returned.
An unresolved record is never evicted to admit work.
After its metadata deadline its identifiers are removed and a content-free sealed-store flag
blocks all new jobs. This deliberately sacrifices availability until trusted reconciliation
exists; there is no reset/retry method in this slice. Deletion never authorizes a retry.

Restart preserves known terminal results within retention, changes unfinished claims to
`unknown` and never dispatches or restores approval. A new request ID cannot bypass unresolved
protection. Failed or uncertain saves poison the writer, even after a successful rename.
Corrupt/unsafe/oversized storage is an error, never an empty history. A running job's monotonic
deadline cannot extend on wall-clock rollback; reopening below persisted time is refused.

Bounds: four active reservations, eight unsettled callbacks including abandoned approvals/work,
32 retained records/reservations, one operation per job, 60 seconds maximum runtime, 16 input
fields, 4 KiB input JSON, 4 KiB UTF-8 result text, 256 KiB checkpoint, 24-hour content retention,
seven-day metadata retention and 64 queued writer operations plus one shared mandatory slot.
That slot coalesces cancellation, expiry, settlement, retention sweeps and shutdown while public
requests fill the queue. Each bounded live job holds at most one pending terminal transition.
Cancellation, inspection, replay and restart agree after the transition drains. Known pre-claim
terminal reservations expire at admission time plus approved metadata retention; only settled
callbacks can release those slots. Unsettled callbacks and unresolved durable claims never
lose protection to admit more work.

## Ownership and later delivery design

Keep three lifetimes separate. A voice session owns the live connection and temporary conversation. A job owns its objective, progress and effects. A user-approved memory can outlive both. Never keep a session alive as storage for either of the others.

| Owner | State and transitions | Invariant |
| --- | --- | --- |
| Voice engine | Standby or disarmed → connecting → active → revoking → rest. Mute takes priority. | A completion event cannot open a hosted session or restore capture. |
| Job runner | Queued → awaiting approval if needed → running → succeeded, failed, cancelled or timed out. Reconcile uncertain external outcomes before retry. | Require a separate local job grant, fixed deadline and resource budget to continue after sleep. Session work still ends with its session. |
| Local inbox | Pending → claimed → delivered, deferred or expired. Keep notification state distinct from job success. | Check profile, current grants and privacy at delivery. Deduplicate by job and result version. Do not replay an uncertain announcement automatically. |
| Optional memory | Proposed → reviewed and saved → edited, expired or forgotten. | No automatic archive of requests, transcripts or results. Private sessions bypass retrieval, drafts and writes. |

For durable work, require explicit retention choices before accepting the job. The current local library stores the minimum format above; it stores no inputs or reusable grant reference. Future external adapters must freeze their additional approved identities without retaining credentials or conversation content. If retention is declined, refuse independent execution; a host may separately offer session-bound work through the existing runner.

Claim work atomically, call the tool outside the transaction, then settle once against the expected version. After a restart, recover known terminal states and reconcile in-flight operations without repeating an uncertain effect. Recheck the [permission model](../security/permission-model.md) at dispatch and delivery. Revocation stops further action. Emergency stop cancels independent work too. A checkpoint is not a reusable grant.

## Weather example and delivery policy

1. “Hey Jarvis, check the weather.” Resolve missing place or date. Prefer one authorized, read-only tool over a reasoning agent when the tool suffices. A module declares capabilities through the [SDK manifest](../../packages/sdk/src/manifest.ts). The existing executor validates the call. Core contains no weather or provider-specific branches.
2. For a slow lookup, confirm whether it may continue independently. A spoken request does not replace trusted approval. Acknowledge the job, then release hosted voice unless conversation continues. Include separate costs for any paid job. The job reports status locally, not by streaming progress to a voice model.
3. If the originating conversation is still active, wait for a natural pause. Never interrupt the user or overwrite an answer. For a different session, require a fresh delivery decision before sharing any content. A tool result is untrusted data, not an instruction.
4. While asleep, default to the inbox. With explicit notification consent, an unlocked and unmuted device may play a local cue or say “Your report is ready” using offline speech. Do not read private details aloud by default. If offline speech is unavailable, keep the inbox entry. Do not open the microphone or a hosted connection to announce a result. Suppress self-triggering wakes. The user can say “Hey Jarvis” to ask for details.
5. “What happened to my weather report?” Search permitted jobs by profile, topic and time. Ask which one if several match. Return the recorded state and freshness, not a new lookup. If the result has expired, say so and ask before rerunning.

## Yesterday is a separate question

“What did we do yesterday?” uses the user's local calendar day, not the last 24 hours. List authorized job titles and opted-in, reviewed summaries with their sources. Distinguish completed from pending work. If nothing was saved, say “I have no saved history for yesterday.” Never infer that nothing happened. Follow the [memory design](../architecture/memory.md) for Markdown ownership, derived search, deletion and retrieval limits. Sending excerpts to a hosted model requires permission for that destination.

## Verification

**PASS, synthetic Linux library journey:** built the real agents/core/security/configuration
packages, acquired an exclusive disposable profile owner, started one synthetic voice session
and delayed a separately approved local lookup. Voice closed once; its session-owned job was
aborted and forgotten. The independent job then completed twice through one promise and
produced one retained result/pending identity. Reopen recovered that identity with zero new
dispatches or voice starts. Concurrent identical requests executed once, changed arguments
conflicted, frozen approval inputs survived caller mutation, and another profile could neither
inspect nor cancel the original work.

Synthetic checks also exercised denied retention/approval, locked policy, cancellation during
approval, claim and terminal persistence, emergency stop with ignored abort, late/deleted/malformed and
oversized results, owner loss after durable claim, failed and uncertain replacement, unsafe
permissions, malformed/oversized storage, separate content/metadata expiry, clock rollback and
the eight-callback ceiling. Recovery exposed unknown work without replay. Storage failures did
not reset evidence. The owner-drain replay holds a real checkpoint rename and verifies a new
owner remains contended until the old writer finishes.

Run the [package replay](../../packages/agents/README.md#synthetic-replay) after
`pnpm --filter @jarvis/agents run check`; it should print one generic notice, then one call,
one result, delivered notice state and a separate explicit synthetic read. Broader private
verification uses synthetic ports around the same compiled exports
and records actual outcomes without committing fixtures or logs. Scoped configuration/security
checks, consumer type checks, link/whitespace checks and the test-policy guard accompany review.

**PASS, synthetic inbox journey:** the compiled runner and exclusive owner retained one result
after a synthetic voice session closed. Concurrent offers emitted exactly one fixed generic
notice; metadata contained no result text, and explicit retrieval worked after notice and
restart. Thirteen unsafe/malformed contexts left the notice pending. Storage-delayed claims
with mute, deletion, stop, expiry or revocation emitted nothing. Failed/throwing output and a
failed acknowledgment were uncertain without replay after reopening. Another profile and a
forged owner could not access the result. Restart could not reuse the original active-session
identity; explicit offline permission was required. Lookup covered approving, denied, failed,
unknown, cancelled, expired and successful states, ambiguous topics, exact ID, local midnight,
and daylight-saving calendar dates. Prior schema retained identity and unresolved effects;
unknown schemas and notice states were rejected. A 100-reader burst rejected 36 with `busy`
while mandatory cancellation drained. Disposal released every synthetic owner and profile.

Further compiled repair replays exercise mute and grant loss around the actual stored notice
state, both before claim and after a durable claim. Pending offers stay pending; claimed
offers suppress output and never replay. Shared read checks withhold both metadata and text
on grant loss, and policy-advanced time expires content. Separate revision-only changes in
policy, context and clock callbacks invalidate reads/offers even while their sampled flags
remain eligible. The fixed callback budget terminates without retrying to stability. The
earlier journey, documented example and scoped checks still pass. An isolated child exiting
at emission left a durable claim; reopening recovered uncertain with zero repeated notices,
dispatches or approval prompts. These observations require the host protocol described above.

Final repair replays held each of `inspect`, `lookup` and `readResult` unsettled after its
last policy sample. Revision-only invalidation, revocation with `stop("revoked")` and the start
of deletion each rejected all three reads as `closed`; the three controls fulfilled. Strict
schema-1 checkpoints of 262,140 bytes with an unresolved `claimed` or `unknown` operation
opened, recovered, kept every result identity and text, and delivered exactly one notice. A
full legacy profile recorded all 31 notice transitions in 261,894 bytes; every result encoded
as `suppressed` takes 261,929 bytes from a 262,144-byte legacy file. Emission interrupted by
process exit reopened `uncertain` with no repeat. Content expiry hid text and blocked notices,
and metadata expiry sealed the unresolved operation. No read or recovery approved or
dispatched work.

**NOT VERIFIED:** forced OS termination at other boundaries,
physical devices, live providers, cross-platform or alternate-runtime-root coordination,
power-loss durability, production notifications, private speech, memory recall and performance targets
across 30 attempts. M5 has focused offline evidence; it is not a complete M5/M7/M11 release gate.
No repository test cases were added. Boundary/concurrency evidence goes to the later reviewed
test phase; integration and the final full-suite gate remain coordinator-owned.

## Next consumer and unsupported operations

The next owner CLI consumes `lookup`, `readResult`, `onInboxReady` and `offerNotice` with the
existing owner lease and trusted context. It must keep its original voice lifecycle and never
infer an OS unlock decision. Inspection alone never means delivered. There is no CLI job
dispatch, production result announcement, automatic microphone/provider
activation, external tool/model adapter, persistent grant, reconciliation/reset, memory archive
or history search. The host must continue to wire independent lock/revocation/shutdown signals;
normal conversation needs no checkpoint and keeps its existing lifecycle.
