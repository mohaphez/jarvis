# Independent jobs, result delivery and memory

**M4, M5 and M7 · independent local library implemented, synthetic evidence only · checked December 15, 2026.** The [session job runner](../../packages/agents/src/jobs.ts) still forgets work on session end. The separate [independent runner](../../packages/agents/src/independent.ts) can complete one explicitly approved local read-only operation with voice closed and retain a bounded result. The [terminal client](../typescript-cli.md) does not dispatch these jobs or recall old sessions. Inbox delivery, notifications, external tools and memory remain proposals.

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
during the read.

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
`pnpm --filter @jarvis/agents run check`; it should print one call, one result and a pending
identity. Broader private verification uses synthetic ports around the same compiled exports
and records actual outcomes without committing fixtures or logs. Scoped configuration/security
checks, consumer type checks, link/whitespace checks and the test-policy guard accompany review.

**NOT VERIFIED:** actual OS process death (owner loss represents the durable-claim boundary),
physical devices, live providers, cross-platform or alternate-runtime-root coordination,
power-loss durability, notifications, private speech, calendar recall and performance targets
across 30 attempts. M5 has focused offline evidence; it is not a complete M5/M7/M11 release gate.
No repository test cases were added. Boundary/concurrency evidence goes to the later reviewed
test phase; integration and the final full-suite gate remain coordinator-owned.

## Next consumer and unsupported operations

P1.2 consumes the exported `IndependentRecord`: `job`, `version`, `pendingResult`, adapter
provenance, state and expiry plus explicitly retained untrusted text. It must add reviewed
delivery transitions and current-profile disclosure checks. Inspection alone never means
delivered. There is no CLI job dispatch, result announcement, automatic microphone/provider
activation, external tool/model adapter, persistent grant, reconciliation/reset, memory archive
or history search. The host must continue to wire independent lock/revocation/shutdown signals;
normal conversation needs no checkpoint and keeps its existing lifecycle.
