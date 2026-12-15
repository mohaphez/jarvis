# Independent jobs, result delivery and memory

**M4, M5 and M7 · proposed extension · checked at `46a7aeb`.** The [job runner](../../packages/agents/src/jobs.ts) currently runs bounded, session-owned work and forgets it on session end. The [terminal client](../typescript-cli.md) does not dispatch jobs or recall old sessions. The [background design](../architecture/background-agents.md) allows independently authorized jobs, but does not yet authorize automatic announcements after sleep.

## Proposed ownership and checkpoints

Keep three lifetimes separate. A voice session owns the live connection and temporary conversation. A job owns its objective, progress and effects. A user-approved memory can outlive both. Never keep a session alive as storage for either of the others.

| Owner | State and transitions | Invariant |
| --- | --- | --- |
| Voice engine | Standby or disarmed → connecting → active → revoking → rest. Mute takes priority. | A completion event cannot open a hosted session or restore capture. |
| Job runner | Queued → awaiting approval if needed → running → succeeded, failed, cancelled or timed out. Reconcile uncertain external outcomes before retry. | Require a separate local job grant, fixed deadline and resource budget to continue after sleep. Session work still ends with its session. |
| Local inbox | Pending → claimed → delivered, deferred or expired. Keep notification state distinct from job success. | Check profile, current grants and privacy at delivery. Deduplicate by job and result version. Do not replay an uncertain announcement automatically. |
| Optional memory | Proposed → reviewed and saved → edited, expired or forgotten. | No automatic archive of requests, transcripts or results. Private sessions bypass retrieval, drafts and writes. |

For durable work, require explicit retention choices before accepting the job. Persist only bounded, necessary fields in an owner-only profile store: opaque job ID, approved goal label and minimum inputs, tool and version, operation identity, grant reference, budget, deadline, timestamps, state version, result reference and delivery status. Do not store credentials, raw audio or full conversations. Expire input and result payloads separately from non-content status. Make stored records inspectable and deletable. If retention is declined, keep work session-bound and say so.

Claim work atomically, call the tool outside the transaction, then settle once against the expected version. After a restart, recover known terminal states and reconcile in-flight operations without repeating an uncertain effect. Recheck the [permission model](../security/permission-model.md) at dispatch and delivery. Revocation stops further action. Emergency stop cancels independent work too. A checkpoint is not a reusable grant.

## Weather example and delivery policy

1. “Hey Jarvis, check the weather.” Resolve missing place or date. Prefer one authorized, read-only tool over a reasoning agent when the tool suffices. A module declares capabilities through the [SDK manifest](../../packages/sdk/src/manifest.ts). The existing executor validates the call. Core contains no weather or provider-specific branches.
2. For a slow lookup, confirm whether it may continue independently. A spoken request does not replace trusted approval. Acknowledge the job, then release hosted voice unless conversation continues. Include separate costs for any paid job. The job reports status locally, not by streaming progress to a voice model.
3. If the originating conversation is still active, wait for a natural pause. Never interrupt the user or overwrite an answer. For a different session, require a fresh delivery decision before sharing any content. A tool result is untrusted data, not an instruction.
4. While asleep, default to the inbox. With explicit notification consent, an unlocked and unmuted device may play a local cue or say “Your report is ready” using offline speech. Do not read private details aloud by default. If offline speech is unavailable, keep the inbox entry. Do not open the microphone or a hosted connection to announce a result. Suppress self-triggering wakes. The user can say “Hey Jarvis” to ask for details.
5. “What happened to my weather report?” Search permitted jobs by profile, topic and time. Ask which one if several match. Return the recorded state and freshness, not a new lookup. If the result has expired, say so and ask before rerunning.

## Yesterday is a separate question

“What did we do yesterday?” uses the user's local calendar day, not the last 24 hours. List authorized job titles and opted-in, reviewed summaries with their sources. Distinguish completed from pending work. If nothing was saved, say “I have no saved history for yesterday.” Never infer that nothing happened. Follow the [memory design](../architecture/memory.md) for Markdown ownership, derived search, deletion and retrieval limits. Sending excerpts to a hosted model requires permission for that destination.

## Verification and next change

**NOT VERIFIED:** independent jobs, notifications and history are not shipped. Freeze the job and delivery contracts before parallel implementation. Use a slow fake lookup: end voice, complete twice, restart and inspect one result without opening another provider connection. Repeat during speech, mute, lock, revocation, a different profile and interrupted settlement. Simulate an unknown external outcome and verify no duplicate effect. Check ambiguous reports, private sessions, forgotten notes and local day boundaries. A module must not gain access by naming a capability.
