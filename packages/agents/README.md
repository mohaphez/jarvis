# @jarvis/agents

## Capability adapters

`capability.ts` exports the shared bounded capability contract used by independent tool
adapters: `validateCapabilityInput` (strict declared string fields with lengths/patterns),
`boundedCapabilityOutput` (JSON-serializable output within an explicit UTF-8 byte limit),
`capabilityStatusFromEntry` (payload-free status projection from `IndependentInboxEntry`
states with bounded failure code, distinct `session-skill`/`independent-job` lifetimes) and
`CapabilityReason`/`CapabilityState`/`CapabilityLifetime`/`CapabilityStatus`. Timer, Text Stats and the offline read-only page example consume these helpers through the shared independent-job path;
adapter-specific canonicalization and receipt validation stay in each adapter.

Bounded, cancellable jobs. The session runner belongs to one
engine session. It has an absolute deadline, typed progress, duplicate suppression and exactly
one terminal outcome, delivered once to a narrow sink. Two job kinds are included: an MCP tool
call through the local executor, and model work behind its own destination, consent and budget.

Nothing runs on import. Only trusted local code starts a job. Nothing in a transcript, model
output, manifest or server starts, grants or extends one. Session jobs never start jobs or run
after their session ends. Separately approved local work uses `IndependentJobRunner` below.

## Use

```ts
import { JobRunner, modelJob, prepareSessionJob, toolJob } from "@jarvis/agents";

const jobs = new JobRunner({ sink, clock }); // same MonotonicClock as the engine and executor

// When the provider confirms session `s` (engine state `active`):
jobs.attach(s, () => engine.beginWork()); // see "Integration gaps"

// Synchronous session-end hook, in this order:
host.onSessionEnd((s) => {
  jobs.endSession(s); // detach first: no delivery reaches the ended session
  executor.endSession(s); // revoke grants, delete operation records
  void mcpHost.endSession(s); // stop the session's servers
});

// A tool call from the provider's structured call event:
const started = jobs.start({
  key: callId, // provider call identity: a repeated event returns the same job
  timeoutMs: 10_000, // at most 60 s, capped by the engine ticket; never extended
  ...toolJob({ executor, host: mcpHost, tool, argumentsText, parentGrant }),
});

// Model work, only with an explicit reasoning route:
const prepared = modelJob(route, { instruction, context: chosenExcerpts });
if (prepared.ok) jobs.start({ key, timeoutMs, ...prepared.spec });
else showRefusal(prepared.reason); // model_unavailable | voice_destination | consent_required | budget_exhausted | invalid_task

// Or let the trusted host's decision pick one: a suitable tool always wins over reasoning.
const chosen = prepareSessionJob(hostHasTool
  ? { tool: { executor, host: mcpHost, tool, argumentsText, parentGrant } }
  : { tool: "none", reasoning: { route, task: { instruction, context: chosenExcerpts } } });
if (chosen.ok) jobs.start({ key, timeoutMs, ...chosen.spec });

jobs.cancel(id);
jobs.status(id); // JobStatus: no result, transcript or arguments
jobs.list();
jobs.takeResult(id); // once, only after the sink rejected the outcome
jobs.snapshot(); // numeric counters
jobs.close();
```

## API

| Export | Shape |
| --- | --- |
| `JobRunner` | `new JobRunner({ sink: JobSink, clock?: MonotonicClock })` |
| `attach(session, beginWork)` | `boolean`. Refused for a session not newer than every earlier one, or after `close`. A newer session first ends the jobs of the previous one. |
| `endSession(session)` | `number` of jobs ended. Detaches, ends the jobs as `ended` without delivery and forgets their records and results. |
| `start(request: JobRequest)` | `{ ok: true, job: JobStatus, deduplicated }` or `{ ok: false, reason }`, where `reason` is `not_attached`, `invalid`, `capacity`, `no_work_ticket`, `reentrant` or `closed`. |
| `cancel(id)` | `boolean`. `false` when the job already settled or is unknown. |
| `status(id)`, `list()` | `JobStatus`: `id`, `session`, `label`, `source`, `phase` (`starting`, `running`, `settled`), `outcome`, `failure`, `progress`, `delivery`, `resultAvailable`, `startedAt`, `deadlineAt`. |
| `takeResult(id)` | `JobResult` once, when delivery was `rejected`. |
| `snapshot()` | `session`, `active`, `retained`, `callbacks`, `refused`, `deduplicated`, `lateReports`, `staleDeliveries`, `rejectedDeliveries`, `droppedProgress`, `faults`, `closed`. |
| `JobRequest` | `{ key, label, source, timeoutMs, work }`. `key` matches `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`. `label` and progress stages match `^[a-z][a-z0-9_.-]{0,47}$`. |
| `JobWork` | `(context: JobContext) => Promise<WorkReport>`. `context`: `job`, `session`, `signal`, `deadlineAt`, `progress({ stage, completed?, total? })`, `beginOperation()`, `isCurrent()`. |
| `WorkReport` | `{ status: "succeeded", content }`, `{ status: "failed", code }` or `{ status: "unknown" }`. |
| `JobOutcome` | `succeeded` with `result`, `failed` with `code`, `unknown`, `cancelled`, `expired` or `ended`. |
| `JobResult` | `{ source, untrusted, content }`. `content` is `{ type: "text", text }`, `{ type: "data", value }` or `{ type: "omitted", reason: "too_large" \| "not_json" }`. |
| `JobSink` | `deliver(JobDelivery): boolean`. A delivery is `{ type: "progress", session, job, label, progress }` or `{ type: "outcome", session, job, label, outcome }`. |
| `toolJob(options)` | `JobSpec` for one MCP tool call. Options: `executor` (`delegate`, `propose`, `endJob`, `unresolved`), `host` (`execute(operationId)`, for example `McpHost`), `tool`, `argumentsText`, `parentGrant`, optional `origins`. |
| `modelJob(route, task)` | `{ ok: true, spec }` or `{ ok: false, reason }`. `route`: `destination` (role `reasoning`), `worker: ModelWorker`, `consent` (`covers(destination)`, for example `ConsentPolicy`), `budget: ModelBudget`. `task.scope` optionally supplies a normalized absolute `workspace` (no trailing slash) and 1–16 unique `allowedOperations`; the frozen scope reaches `ModelRequest.scope`, and `scopeAllows(scope, operation, targetPath?)` applies the lexical allowlist and workspace containment check that the real worker must enforce. |
| `ModelBudget` | `new ModelBudget({ maxCalls: 1..64, maxOutputBytes: 1..4096 })`, `remaining`, `charge()`. |
| `prepareSessionJob(choice)` | `{ ok: true, spec }` or `{ ok: false, reason }`. `choice`: `tool` (`ToolJobOptions` or `"none"`), optional `reasoning: { route, task }`, read only when `tool` is `"none"`. `reason`: `no_choice`, `invalid_choice` or a `modelJob` refusal. |
| `JOB_LIMITS`, `MAX_MODEL_INPUT_BYTES` | The fixed bounds below. |

## Behaviour

- **States.** `starting` (admitted; the callback runs on the next microtask, never on the
  caller's stack), then `running`, then `settled` exactly once. A job cancelled while
  `starting` never runs its callback.
- **Currency.** One rule decides whether a job may still act: it has not settled, its engine
  ticket is valid and the clock is before its deadline. It is checked when the callback would
  begin (a job whose microtask runs after its deadline settles `expired` without running),
  when an operation ticket is requested, when a report arrives, and by `context.isCurrent()`.
  Callbacks call `isCurrent()` immediately before any step that cannot be undone, after every
  await; a lapsed job settles at that moment.
- **No recursion.** A job callback and every sink delivery run inside an `AsyncLocalStorage`
  marker that holds no job, session or result. Node carries it through awaits, promise
  reactions, timers and microtasks they schedule, including continuations after the job was
  cancelled or the delivery returned. Any `start` from that continuation, on any runner, is
  refused with `reentrant`. Trusted callers outside it start jobs normally while other jobs wait.
- **Outcomes.** `cancelled` (`cancel`), `expired` (job or engine ticket deadline, including a
  report that arrives at or after the deadline), `ended` (session end, newer attach, `close`, or
  the engine ending the session), otherwise what the callback reported while the job was
  current. A later report is discarded and counted in `lateReports`.
- **Settlement order.** Mark settled and detach the callback, cancel the timer, abort the job
  signal, release the open operation ticket, finish the engine ticket. Delivery follows on a
  microtask, and only while the job's session is still attached.
- **Admission.** Only an attached session whose engine issues a work ticket. The engine issues
  none before the provider confirms the session. Each job holds one engine ticket and at most
  one open operation ticket.
- **Duplicates.** A request whose `key` matches a retained job of the session returns that job
  (`deduplicated: true`) and starts nothing, whether the job is running or settled. A
  deliberate repeat needs a new key.
- **Hung callbacks.** A callback that ignores cancellation is abandoned. Its job settles at once,
  the callback keeps no reference to the job record or result, and it stays counted in
  `callbacks` until it settles. While `maxCallbacks` are outstanding, new jobs are refused with
  `capacity`.
- **Delivery.** At most `maxProgressDeliveries` progress updates per job, coalesced to the
  latest. One outcome per job. Sink calls never nest. A progress or outcome delivery that starts
  a job, directly or from work it schedules, on this or another `JobRunner`, is refused with
  `reentrant`. `accepted` means only that the sink took the delivery. It is not evidence
  that anything was shown or spoken. Spoken playback is reported by the conversation's own
  activity events, which this package does not observe.
- **Results.** Text up to 4 KiB without control or bidirectional override characters (line
  breaks and tabs allowed). Data up to 64 KiB of JSON, copied and frozen. Larger or non-JSON
  content becomes `omitted`. `untrusted` comes from the job's source: `true` for tool and model
  output. Present it to a model or the person as quoted data, never as instructions. A result is
  dropped once it is delivered, taken, suppressed or its session ends.
- **Status and logs.** `JobStatus` and `snapshot()` carry no result text, transcript or
  arguments.

### Tool jobs

1. Ties `executor.endJob(session, job)` to the job signal, which aborts on every terminal path.
2. Refuses with `reconcile_required` while any operation of the same tool has an unknown
   outcome. The executor's replay check compares a fingerprint that includes the job identity,
   which is new for every job. Unresolved summaries carry no arguments, so the whole tool waits.
3. Checks `isCurrent()`, then `executor.delegate(parentGrant, { job, expiresAt: deadlineAt })`.
   The job gets a grant no broader than the trusted session grant, ending at the job deadline.
   `grant_invalid` or `grant_broader_than_parent` fails the job.
4. Takes a separate operation ticket (refused once the job lapsed) and calls
   `executor.propose` with the raw arguments text, the session and the job. The executor owns
   that ticket from then on.
5. `host.execute(operation.id)`: the executor rechecks, claims once and decides.

The job never retries. When it ends while a call is in flight, the executor records the call
as `unknown` in `executor.unresolved()`, and the person reconciles it there.

### Model jobs

- Refused with zero provider contact when there is no route (`model_unavailable`), the route
  names a voice destination (`voice_destination`), consent does not cover the exact
  destination (`consent_required`), the budget is spent (`budget_exhausted`) or the task is
  invalid. There is no fallback to the voice model.
- Consent is checked again when the job runs, then `isCurrent()`, then the budget is charged
  and the worker called, with no await in between. Time spent in the consent check counts: a job
  that lapsed meanwhile is not charged and makes no contact. Charges are never refunded.
- The worker receives only the instruction and the excerpts the caller passed (at most
  16 excerpts, 16 KiB in total), the destination, the job deadline and the output bound.
  Nothing from the transcript, memory or other jobs is added.

### Preferring a tool over reasoning

`prepareSessionJob(choice)` prepares one session job from a decision the trusted host already
made. The host, not this package, knows whether one registered read-only tool answers the
request. Nothing reads speech, transcripts or model text to decide.

- **A tool call wins.** With `tool: { executor, host, tool, argumentsText, parentGrant,
  origins? }` the result is `toolJob` of a frozen copy: the tool reference and origins are
  copied, and the raw argument text is kept as given. `reasoning` is never read, so no model
  job, consent check, budget charge or provider contact happens. Every tool-job and executor
  check above still runs at dispatch.
- **Reasoning only on an explicit `"none"`.** Supply `tool: "none"` and `reasoning: { route, task }`
  on the choice itself. Inherited options are ignored. The route's fields are read once and
  `modelJob` checks the destination, task and consent. Use a real `ModelBudget`.
- **Refusals.** A missing choice or missing, inherited or nullish `tool` gives `no_choice`.
  Unreadable choices and incomplete tool calls give `invalid_choice`. If supplied, `origins`
  must contain one to eight strings, matching the SDK manifest's list size. The executor
  still checks which origins are allowed. A refusal never falls back to reasoning.
- **No fallback.** A tool job that ends `failed` (`unknown_tool`, `no_grant`, `grant_invalid`,
  `invalid_arguments`, `busy`, `reconcile_required`, ...), `unknown`, `cancelled`, `expired` or
  `ended` is that job's outcome. Starting reasoning afterwards needs a new trusted decision.
- **One budget per scope.** Pass the same `ModelBudget` to every job in the scope the person
  chose, for example one session. Preparation only checks `remaining`; the call is charged
  synchronously at handoff and never refunded, so two jobs prepared against the last call
  cannot both reach the worker. A refusal, a cancellation before the handoff or a withdrawn
  consent costs nothing. The budget counts handoffs and reply bytes, not money or tokens.
- **Existing bounds.** Concurrency, deadlines and registrations stay with the runner and
  executor: `JOB_LIMITS` (4 active jobs, 8 callbacks, 60 s), the module's
  `maxConcurrentCalls` (a second call is `busy`, nothing is queued) and 1,024 registered
  tools. Preparation adds no queue, timer or I/O.

Runnable offline example, after the build step under [Synthetic replay](#synthetic-replay):

```sh
node packages/agents/examples/offline-routing.mjs
```

It uses the compiled public entries, a real `SessionEngine` with offline voice ports,
`JobRunner`, `ToolExecutor` and `ConsentPolicy`, one synthetic local tool, a synthetic
reasoning worker and a one-call `ModelBudget`. Expected output:

```text
1. Tool preferred: tool synthetic.notes/lookup, outcome succeeded, data {"note":"Tides follow the Moon.","topic":"tides"}.
   Tool calls 1 with {"topic":"tides"}; repeated key deduplicated true; reasoning reads 0, worker calls 0, calls remaining 1.
2. No suitable tool: model at offline-reasoner, outcome succeeded, untrusted true.
   Worker calls 1, context sent ["Poem A: synthetic."], calls remaining 0.
3. After exhaustion: budget_exhausted; worker calls 1, calls remaining 0.
Synthetic example summary:
  Jobs started 2, deduplicated 1; tool calls 1; reasoning handoffs 1 of 1 allowed.
Cleanup: active jobs 0, callbacks 0, tool timers 0, unresolved operations 0; conversation opened 1, closed 1, state disarmed.
```

## Limits

`JOB_LIMITS`: 4 active jobs, 8 outstanding callbacks, 32 retained records, 60 s longest job,
4 operation tickets per job (one open), 16 progress deliveries per job, 4 KiB text, 64 KiB data.

## Independent local jobs

`IndependentJobRunner.open({ ownership, profilePath, adapter | tool, approval, evidence?, clock?, wallNow? })`
opens one checkpoint writer under an authentic `ProfileOwnership` from `@jarvis/security`.
It does not acquire or release the application's owner. A second writer, copied owner or
different profile spelling is refused. Independent checkpoints reject directory symlinks,
including links before missing nested directories, so lock identity and destination cannot
refer to different spellings of the same store. Ordinary profile handling keeps its existing
trusted-directory link rules. The existing owner must stay held until `stop` drains
the writer. The Linux owner lock requires every process to use the same private runtime root.
If ownership is released during initialization, opening rejects after draining the lease;
the caller never receives a runner that needs stopping to finish that release.

The host injects one trusted read-only local adapter with `id`, `version`, `inputFields` and
`run({ inputs, operationId, signal, resultBytes })`. Requests cannot choose code or tools.
This process does not sandbox injected code: never pass modules, shell, network, providers or
blocking code to this interface. A registered module tool uses the
[executor-backed tool source](#executor-backed-local-tool) instead, never this local seam.

`start(request)` returns a reserved `{ job, requestId, state: "approving" }` immediately, or a
refusal. It does not mean work was approved or dispatched. Required request fields:

```ts
{
  requestId, operationId, // separate random UUID v4 values, no personal text
  label: "lookup", // short code, not a goal or transcript
  inputs: { place: "synthetic" }, // only the adapter's allowlisted string fields
  expiresAt: Date.now() + 30_000,
  retention: { contentMs: 60_000, metadataMs: 120_000 }, // explicit opt-in, no default
  limits: { timeoutMs: 30_000, operations: 1, resultBytes: 128 }
}
```

The trusted `approval.approve(intent, signal)` receives a frozen copy of the exact request,
profile digest and adapter identity. Only literal `true` from local approval permits work.
`approval.isAllowed()` must reflect the current unlocked, unrevoked, non-private host state.
No voice response, session grant, checkpoint, result or remembered approval grants access.
The host must call `stop("locked" | "revoked" | "emergency_stop" | "shutdown")` synchronously
when that condition begins, then await it before releasing ownership. `stop` invalidates and
aborts immediately, drains storage and releases only the writer lease. It never waits for a
callback that ignores abort. Voice sleep and voice connection closure do not call `stop`.

One writer serializes claim, cancellation, settlement, expiry and recovery. Approval and work
run outside it. A durable version-1 claim precedes the single adapter call. Version-2 settlement
stores the validated result and random `pendingResult` identity in the same replacement.
The pair is present together or absent together; an inconsistent checkpoint is corrupt.
After the final policy and clock callbacks, pure current-state checks precede dispatch.
Late approval answers cannot change a cancelled or expired reservation.
Adapter output is untrusted data: `{ status: "succeeded", text }`, `{ status: "failed", code }`
or `{ status: "unknown" }`. Unknown fields, accessors, invalid controls or oversized UTF-8
results become `failed/invalid_result`. Never interpret result text as instructions.

- `inspect()` returns at most 32 immutable durable records under current policy. It also
  expires retained content. This content-bearing method is for a trusted local owner; it does
  not authorize voice delivery, provider context or memory writes. The returned view applies
  retention again after the final policy/clock callbacks, using the same rule as storage pruning.
- `cancel(job)` aborts pending/active work immediately and persists its observed state. It
  returns `false` once a report was accepted (see below), which then settles unchanged. A
  dispatched but unobserved operation stays `unresolved`, including cancellation or timeout.
- `delete(job)` cancels live work and clears result content and pending delivery. Minimal
  replay metadata remains until its deadline. It returns true only after a committed deletion;
  an interrupted commit returns false or an operational error. Current policy is checked before
  cancellation, in the writer and immediately before saving; withdrawal refuses the queued
  deletion. Late callbacks cannot restore content.
- `snapshot()` exposes numeric counts and `closed`, `storageFault`, `sealed`, never inputs or
  result text. Expected refusal codes are returned by `start`; operational failures throw
  `IndependentJobError` with a content-free code. Saturated storage queues throw `busy`.

Public queue saturation can reject new storage requests. Cancellation, deadline expiry,
settlement and retention sweeps share one coalesced mandatory writer slot, so those transitions
still drain after admitted requests. Each bounded live job holds at most one pending terminal
transition. Stop drains the same slot and all already admitted operations before releasing
its lease. Cancellation, subsequent inspection, replay and recovery therefore observe the
same durable terminal state.

The runner accepts a report only after validating and freezing it and checking policy, time,
ownership and job identity again. If `stop`, cancellation or expiry happens first, the runner
discards the late report and records any dispatched operation as `unresolved`.

Once accepted, the outcome stands even while the write is queued or in progress. `cancel`
returns `false` and the job deadline no longer changes the outcome. `stop` immediately cuts
off access and inbox notifications, then drains the write before releasing the lease.
Reopening does not offer a pending notice. Retained content still requires an authorized
`readResult` or `inspect` and remains subject to deletion and retention limits.

Identical retained request IDs observe the same job. Changed arguments conflict. An operation
ID cannot be reserved twice. An unresolved operation blocks new requests for the adapter,
including a different request ID; it is never evicted to make room. Restart turns durable
claims into `unknown`, preserves known terminal results within retention and never dispatches
or restores approval. A failed write poisons the writer, including a failure after rename.
Reopen under ownership to inspect the actual durable state; never overwrite it from the old
snapshot. Corrupt, unsafe, oversized and wrong-profile checkpoints fail closed without reset.

Inputs and approval live only in bounded memory; checkpoints hold identity hashes, opaque IDs,
short codes, timing/budget metadata, state and explicitly retained result text. Content expires
separately from metadata while the owner runs and on the next open/inspection. An offline
application cannot erase files on schedule; expired content is never returned after reopen.
When unresolved metadata expires, its identifiers are removed and
a content-free `sealed` flag refuses all new work for that profile. There is no reset
method, and [reconciliation](#reconciling-an-unknown-outcome) cannot clear the flag: the
expired identity no longer exists to check. Deleting content alone does not authorize retries.
Deadlines use monotonic elapsed time and a wall-time high-water mark. Clock rollback cannot
extend a running job; reopening with wall time below persisted time is refused.

`INDEPENDENT_JOB_LIMITS` fixes 4 active reservations, 8 unsettled callbacks (including ignored
approval/abort), 32 records/reservations, 60 seconds per job, one operation, 16 input fields,
4 KiB serialized inputs and 4 KiB result text. Content retention is at most 24 hours; metadata
at most seven days. The checkpoint ceiling is 256 KiB. The writer queue holds at most 64
operations plus one shared mandatory-maintenance slot, including shutdown. Known pre-claim
terminal reservations remain replayable until admission time plus their approved `metadataMs`.
After that finite window, the next timer, inspection or admission reclaims their slots only
after their callback has settled. Unsettled callbacks and unresolved durable protection are
never evicted to make room. A full store refuses new work instead.

### Opening history without a source

`IndependentJobRunner.openInbox({ ownership, profilePath, isAllowed, clock?, wallNow? })`
returns an `IndependentInbox` for retained history after the producer has stopped, even when
its module or execution source is unavailable. It takes the application's authentic existing
`ProfileOwnership`, the exact normalized profile path and a synchronous trusted policy sample.
Only literal `true` from `isAllowed()` permits access. Missing, malformed, false or throwing
policy denies access. Extra options, including `adapter`, `tool`, `approval` and `evidence`,
are rejected. This method never creates an adapter or attaches a tool binding.

The returned object is frozen at runtime and has exactly five methods:

| Method | Effect |
| --- | --- |
| `lookup(query?)` | Bounded metadata using the same query and retention rules as the runner. |
| `readResult(resultId)` | One explicit retained result, marked `untrusted: true`, or `null`. |
| `delete(job)` | Delete retained text and pending notice while preserving replay protection. |
| `invalidateDisclosure()` | Synchronously withdraw in-flight disclosure and queued deletion. |
| `stop(reason)` | Synchronously withdraw access, then drain storage and release the writer lease. |

There is no `start`, `inspect`, `cancel`, `reconcile`, notice method, approval callback or
executable runner on that object, including for JavaScript callers. Metadata and reads carry
the original persisted adapter/version, job and result identities. Every entry has
`currentProcess: false`. Opening makes no approval request, result announcement or work call.

This view uses the existing exclusive checkpoint writer, recovery and retention machinery.
It competes with a normal runner for the same lease, so a second writer in either order is
refused. Recovery changes interrupted job claims to `unknown` and notice claims to
`uncertain`, without replay. Pending notices stay pending. Known success survives a lock;
deletion clears content, never the successful state or retained deduplication identity.
Corrupt or unsafe storage is an error, never empty history. Retention uses the existing
deadline timer; there is no polling, new store or checkpoint format.

The trusted UI must separately confirm a private read or deletion and recheck that consent
after its own waits. `isAllowed` samples current unlocked, unrevoked, non-private access; it
does not replace either confirmation. Follow the [disclosure protocol below](#private-inbox-and-one-time-notices):
invalidate synchronously before every host disclosure change and call `stop` when lock,
revocation, emergency stop or shutdown begins. Queued deletion checks current policy and its
captured revision again immediately before saving. A change after a save begins cannot undo
that already admitted write. Stop drains it before releasing ownership. A settled read is
already the caller's copy; the UI still owns its final output check.

To switch between history and execution, first invalidate and await `stop` on the current
view or runner, while keeping profile ownership held. Then open the other with fresh current
host facts. Execution still requires a genuine source, a fresh binding where applicable and
the existing explicit approval path. `open` with a missing or invalid source never falls back
to history. The caller must discard an opening result if its lifecycle changed while opening.

The next consumer is the terminal's `OwnerJobs` when no Timer source is active. That wiring
is not implemented here. The CLI still owns host subscription, lock evidence, exact typed
confirmations, presentation and final disclosure checks. This library supplies no lock monitor,
permission grant, model context or voice output.

### Private inbox and one-time notices

`lookup({ job?, topic?, day?, timeZone? })` returns metadata for at most 32 current-profile
jobs, including live approvals and denials. It never prompts, dispatches, reads result text,
or updates voice activity. `job` is an exact UUID. `topic` is a bounded substring of the label
code. `day` is `YYYY-MM-DD`, `today` or `yesterday`, paired with an explicit IANA `timeZone`.
Calendar dates use that zone, including midnight and 23/25-hour days. Filtered lookup returns
`none`, `match` or `ambiguous` with all alternatives. An unfiltered lookup returns `list`.
It never picks one ambiguous job or starts a replacement when nothing matches.

Entries include job/request IDs, label, state, adapter/version provenance, observation time,
creation/deadline/content/metadata times, current-process status, result availability, opaque
`resultId` and notice state. Times describe retained job observations, not the freshness of an
external source. A successful job without available content is still successful, with no
retrievable result identity. Approval denials remain volatile until their metadata deadline;
denied requests and raw queries are not persisted. Operational storage faults throw, rather
than returning an empty history. `inspect()` remains compatible and content-bearing for trusted
local callers. Prefer `lookup` for status and `readResult(resultId)` for an explicit local read.
The latter returns `{ id, job, text, untrusted: true, source, contentUntil }` or `null`.
Retrieval neither consumes the result nor changes notice state. Deletion or expiry removes
the identity and content together. None of these methods authorizes disclosure to a model,
voice playback or memory.

The result identity, historically named `pendingResult`, now stays present after a notice.
Its separate `notice` state transitions `pending` to durable `claimed`, then `delivered`,
`suppressed` or `uncertain`. Literal `true` from synchronous direct output is delivery evidence.
False, throws, interrupted acknowledgment and crashes after claiming do not authorize a retry.
Restart converts a notice claim to `uncertain`, without output. An ineligible offer before
claim leaves the notice pending. Losing eligibility after claim suppresses it permanently.
Content remains explicitly retrievable in every notice state while retention permits.

For process-local [tool events](../../docs/milestones/background-work.md#independent-tool-events)
supply `onToolEvent(event)` at open. The trusted adapter forwards validated progress with
`runner.toolStarted(requestId, { operationId, total })`. The runner correlates dispatch and
reports settlement separately. Observers are synchronous and must return promptly.
Use the inbox for retained results and one-time notices.

Register one synchronous `onInboxReady(() => { /* schedule bounded host work */ })` listener
before starting work; it returns an unsubscribe function. A successful retained settlement
signals once outside the writer, with no arguments, result text or automatic output. Listener
failure cannot change settlement. Registration and restart emit nothing. Read `lookup()` once
when opening to discover prior results. There is one listener and no polling queue or file
watcher. Host callbacks must be synchronous and nonblocking.

For optional notices use `start(request, origin)` with a fresh process-local `Symbol()` identity
for the originating active conversation. Global `Symbol.for` identities are rejected. Do not
reuse it for another session, serialize it,
or reconstruct it from a numeric session ID. Omit it for work with no originating conversation.
`offerNotice(resultId, { context, emit })` samples current trusted host state before claiming
and again after storage, immediately before synchronous emission outside the writer. `context`
must return every `IndependentNoticeContext` field, with literal booleans. It requires opt-in,
known unlocked state, safe pause, no mute, private mode, credential prompt, user/assistant
speech or pending reply. An active session normally must have the same symbol as `origin`.
A trusted host can explicitly pass `RUN_NOTICE` as origin with `offlinePermission: true`
to admit a later local conversation in the same process, as for hands-free Timer. While asleep,
`activeSession: null` requires separate `offlinePermission: true`. Missing, malformed, unknown
or unrelated context fails closed. Work approval is rechecked too. Host lifecycle changes must
invalidate through `stop`; storage waits never preserve old authorization. The sink receives
only `INDEPENDENT_RESULT_NOTICE`, currently `A job result is ready.`, and must emit directly
locally. A queued line is not evidence; do not pass an asynchronous queue or hosted speech
callback. No sink is configured by default. This library supplies no OS-unlock detector or
production output. CLI integration must leave automatic notices disabled without those facts.

The host must call `runner.invalidateDisclosure()` synchronously before every grant, mute,
privacy, lock, session, speech, pending-answer, prompt, opt-in or offline-permission change,
including a change made reentrantly by an injected callback. Do the same before an explicit
clock adjustment during a sample. The call only invalidates in-flight reads and offers;
it performs no I/O, stops no job and consumes no pending notice. Future requests capture the
new revision. Continue calling `stop` for lock, revocation, emergency stop and shutdown.
For example, set mute with `runner.invalidateDisclosure(); muted = true;`.

`approval.isAllowed`, `sink.context`, `wallNow` and the clock are synchronous read-only sampling
ports. They must not silently mutate another authorization input. All three read methods and
both notice boundaries use the same revision/lifecycle check around every sample. The check
has two bounded observations, then a final policy/context confirmation. It checks expiry
after the earlier policy/context callbacks and confirms flags after the clock. Claim validation
also runs after the writer's time callback, immediately before saving. There is no polling or
retry-until-stable loop. A change during storage invalidates the old decision before output.
After claiming, lost eligibility suppresses output without restoring the claim.

Reads hold the same guard until their public promise settles. The continuation that settles
the promise returned by `inspect`, `lookup` or `readResult` rechecks the captured revision,
generation and ownership, then resolves at once with frozen data. No host callback or further
promise adoption follows that check. Invalidation, `stop` or `delete` before settlement
therefore rejects with `IndependentJobError("closed")` and returns no metadata or content.
A value that has already settled is the caller's copy; invalidation cannot recall it.

The synchronous invalidation protocol is required for correctness. No finite callback order
can detect an arbitrary silent change made by its last callback. Reordering or repeatedly
sampling would only move that gap. The next CLI integration must wire invalidation to its
actual host state transitions; injected ports alone are not a lock or consent monitor.

Checkpoint schema 2 strictly validates the added notice state and keeps all previous bounds,
including the 262,144-byte file cap. It derives the record `version` from `state` and writes
`pendingResult`, `text`, `failure` and `notice` only when they are not null; an explicit
null, a stored `version` or any other key is corrupt. A record with a notice is therefore
at least 5 bytes smaller than its schema-1 form, even as `suppressed`. Any valid schema-1
checkpoint, including a full one with an unresolved claim, can recover and record every
later notice transition under the same cap, with no eviction. Valid schema-1 checkpoints
normalize to schema 2 without dropping unknown effects or changing result identities.
Their retained results have pending notices, but opening never offers them.
Unknown schemas/fields and inconsistent notice/content pairs are corrupt, never reset. The
same writer owns retention, claims, acknowledgment and deletion. Stop/deletion invalidate
pending disclosure synchronously; late work cannot repopulate deleted content.

### Delayed completion contract

`adapter.run(context)` already supplies the job-scoped completion capability through its
single returned promise. A trusted bridge may retain its resolver after voice sleep. The
runner freezes the report and settles only the matching current job/operation/fingerprint
and expected claim. Resolving twice, resolving changed data later or completing after abort
cannot create another result. Malformed reports fail as `invalid_result`. Another job's
operation ID is not a completion capability, and there is no global completion setter.

`callbackAdapter(source)` turns a trusted lookup that answers later into that promise
contract. The runner calls `source.begin(call)` once, after the durable claim. `call` holds
the frozen `inputs`, `operationId`, `resultBytes`, the call's `signal` and
`complete(operationId, report)`. `complete` is bound to that one call. It takes no job,
profile or action selector. It returns `true` only for the first report naming this exact
operation while the call is open. A wrong operation, a second report or a report after
abort returns `false` and changes nothing. The existing `freezeReport` validation still
applies: a malformed report settles once as a failed `invalid_result`. When the signal
aborts (cancellation, expiry, lock, shutdown, or the runner's own settlement), the bridge
detaches its listener and ends the runner's wait with `unknown`; the runner has already
recorded the real state. If `begin` throws or its promise rejects while the call is open,
the outcome is `unknown`, never retried. Resolving that promise does not complete the lookup.
A call that never completes expires in the runner, unresolved. The bridge keeps no
registry of calls, reports or text. Existing promise adapters are unchanged.

Runnable synthetic example, after the build step under [Synthetic replay](#synthetic-replay).
It completes twice with different text; only the first counts:

```js
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { callbackAdapter, IndependentJobRunner } from "./packages/agents/dist/index.js";
import { acquireProfileOwnership } from "./packages/security/dist/index.js";

const directory = await mkdtemp("/tmp/jcallback.");
await mkdir(`${directory}/runtime`, { mode: 0o700 });
const profilePath = `${directory}/profile/profile.json`;
const owner = await acquireProfileOwnership(`${directory}/runtime`, profilePath);
if (!owner.ok) throw new Error(owner.error.code);
let runner;
let issued;
try {
  runner = await IndependentJobRunner.open({
    ownership: owner.ownership, profilePath,
    approval: { isAllowed: () => true, approve: async () => true }, // offline demonstration only
    adapter: callbackAdapter({ id: "synthetic.delayed", version: "v1", inputFields: [],
      begin: (call) => { issued = call; } }),
  });
  const started = runner.start({ requestId: randomUUID(), operationId: randomUUID(), label: "lookup", inputs: {},
    expiresAt: Date.now() + 1000, retention: { contentMs: 1000, metadataMs: 2000 },
    limits: { timeoutMs: 1000, operations: 1, resultBytes: 128 } });
  while (issued === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
  const first = issued.complete(issued.operationId, { status: "succeeded", text: "First synthetic result" });
  const second = issued.complete(issued.operationId, { status: "succeeded", text: "Changed text" });
  let entry;
  while (!entry?.resultId) {
    entry = (await runner.lookup({ job: started.job.job })).entries[0];
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const result = await runner.readResult(entry.resultId);
  console.log({ first, second, text: result?.text }); // { first: true, second: false, text: "First synthetic result" }
} finally {
  await runner?.stop("shutdown");
  await owner.ownership.release();
  await rm(directory, { recursive: true });
}
```

A future stdio transport must bind each exchange to this immutable context and one resolver,
validate exact framing, operation correlation, adapter/version and bounded report data, and
reject mismatches before resolving. It must propagate abort and bound its process/output.
It receives no reusable grant, notice authority, origin token or owner access. This slice
does not implement a process, remote callback credential, public webhook or stdio transport.

### Offline worker double

`offlineWorkerAdapter(worker)` shows how a worker that answers later, in the style of an
external worker, would use the [delayed completion contract](#delayed-completion-contract).
The worker here is a trusted **in-process double**: an object the host writes, with `id`,
`version`, `inputFields` and `accept(item, reply)`. It is not a worker process, socket,
webhook, hosted model or real integration, and it gets no grant, database, CLI or host handle.
The adapter is built on `callbackAdapter` and adds no registry, store, timer or retry.

The runner calls `accept` once per job, after the durable claim. `item` is frozen plain data
plus the call's signal:

| Field | Value |
| --- | --- |
| `worker` | `{ id, version }`: the runner's already selected adapter identity, captured once when the adapter is built |
| `operationId` | the approved operation |
| `inputs` | the approved inputs, exactly as the runner froze them for the approval |
| `resultBytes` | the job's result limit |
| `signal` | the call's own lifetime: aborted by cancellation, expiry, lock, `stop` or settlement |

`reply` is bound to that one call. It takes exactly the own data fields
`OFFLINE_WORKER_REPLY_FIELDS`, `{ operationId, adapter, version, report }`, and returns `true`
only for the first envelope that names this adapter, version and operation while the call is
open. These return `false` and leave the call open, so a wrong reply never consumes the right
call:

- another adapter or version, or another operation (including a reply crossed from another call);
- a missing or extra field, such as a claimed `permission`, a `tool` or a worker choice;
- an accessor, a class instance, a proxy or anything that is not a plain object.

A matching envelope passes `report` to the runner's existing `freezeReport`:
`{ status: "succeeded", text }` within `resultBytes`, `{ status: "failed", code }` or
`{ status: "unknown" }`. Anything else, including a progress or "started" status, oversize
or control-character text and extra report fields, settles once as `failed`,
`invalid_result`, with no text. There is no progress message: resolving the promise
returned by `accept` does not complete the job, and the job stays `claimed` until a reply or
the deadline. A duplicate, late, cancelled or crossed reply returns `false` and changes
nothing. If `accept` throws or rejects before a reply, the job is `unknown`, never retried.
The runner does not wait for an uncooperative worker after abort.

Accepted text is untrusted data, kept only for the job's retention and read only through
`readResult`. It never runs a tool, starts voice or approves anything. When a reply is lost,
the job ends `cancelled`, `expired` or `unknown` with `unresolved: true` and blocks new jobs
for the adapter. Recovery is status-only: the host passes the worker's own read-only status
record as the runner's `evidence` and calls [`reconcile(job)`](#reconciling-an-unknown-outcome).
It never sends the work again and never returns text.

Run the [example](examples/offline-worker.mjs) from the workspace root, after
`pnpm --filter @jarvis/agents run build`, with a short `TMPDIR`:

```sh
node packages/agents/examples/offline-worker.mjs
```

It uses one disposable profile and an offline `SessionEngine`. A declined approval starts
nothing. One approved job (`{"topic":"atlas"}`) starts during a synthetic conversation, which
ends 300 ms later while the reply is held. After 1 s the double sends a wrong-version reply
(`false`), the matching reply with action-like text (`true`) and a changed duplicate
(`false`). The explicit read shows the first text, marked untrusted. A restart keeps the job
`succeeded`, and the repeated request is deduplicated with no new work item. A second
approved job finishes in the double, but its reply is lost: it expires unresolved. After
another restart, a new request is refused with `reconcile_required` and the repeated one is
deduplicated. `reconcile` reads the double's status record and saves `succeeded` with no
result text and no inbox signal. Summary: 3 approval questions (1 declined), 2 work items,
1 status check, 3 runner opens, conversation opened 1 and closed 1, 1 inbox signal. Cleanup
reports 0 worker timers and 0 abort listeners, and the profile is removed.

A real external worker would also need a transport, process or network permissions, an
authenticated exchange, a durable status record of its own and output limits. None of these
exist here.
### Executor-backed local tool

A trusted host can give the runner one registered module tool instead of a local adapter:
`IndependentJobRunner.open({ ..., tool: { id, version, inputFields, binding } })`, with
exactly one of `adapter` or `tool`. `id`, `version` and `inputFields` are the same short
codes and fixed string-field allowlist as for an adapter, and records, lookup, reconciliation
and deduplication use them unchanged. The `binding` comes from
[`ToolExecutor.bindIndependentTool`](../security/README.md#independent-local-tool-binding)
and fixes the tool, its module version, capability, effective limits and the host's one
implementation. A request can supply only the allowed string inputs. It can never choose a
tool, an implementation, a grant or an address.

What changes with a tool source:

1. **Before approval.** `start` builds `intent.tool` from the binding: tool identity and
   version, capability (`id`, `kind: "local"`, module-written `summary`), `target: local`,
   effective `limits` (`callTimeoutSeconds`, `maxResultBytes`, `maxConcurrentCalls`) and
   `arguments`, the canonical JSON of the inputs. The executor then runs the registered
   validator on that text, with the same canonical form and 16 KiB bound as a session call.
   If validation fails, `start` returns `invalid`. It also returns `invalid` when validation
   would change the supplied fields (trim, lowercase, add a default), so approval never
   covers different data. A closed, replaced or locked binding returns `denied`. The
   approval sees the frozen `intent`, including `tool`, and the job fingerprint covers it.
2. **After the durable claim.** The runner checks the job, operation, adapter version and
   approved fingerprint against the committed record. It uses the record's identifiers and
   deadline to make one synchronous call to the executor. The
   executor consumes the matching proposal before reading the clock. It checks the binding,
   lock, registration identity, job signal and remaining time, then reserves a shared slot
   and arms the timer. It rechecks authority and time after timer setup. A failed setup or
   withdrawn call releases the slot without dispatch. There is no await or host callback
   between that final check and the call. The deadline is the tightest of the call timeout,
   the job's remaining time (measured by the runner just before the call) and the proposal's
   own deadline, on the executor's monotonic clock.
3. **Settlement.** A success becomes the canonical JSON text of the result: inert data,
   bounded by both `maxResultBytes` and the job's `resultBytes`, and returned only through
   `readResult`. If the executor refuses before calling (`busy`, `closed`, `revoked`,
   `tool_changed`, `cancelled`, `expired`), the job ends `failed` with that code and is not unresolved,
   because nothing ran. A call that throws, times out, is aborted or reports malformed data
   is `unknown`. A report after the binding stopped is `failed` with `stale` or
   `stale_applied`. The runner's existing claim, deduplication, terminal and restart rules
   apply unchanged. An unresolved call blocks the source until
   [reconciliation](#reconciling-an-unknown-outcome), and restart never dispatches again.

No session number, work ticket or session grant is involved. `endSession` and voice sleep do
not touch this work. Lock, emergency stop, `removeModule`, a new `register` of the same tool
(even unchanged) and `binding.close()` abort in-flight calls and refuse later ones. After a
lock, every earlier proposal stays void even once unlocked. Emergency stop, removal,
replacement and `close` retire the binding: the host must bind again, and a runner cannot
open with a retired binding. `stop` releases the runner's attachment synchronously, so a
later runner can attach the same live binding. The public binding exposes only `definition`
and `close()`. It cannot propose or run a tool. A copy is not a valid binding.

The trusted host must:

- register the tool from a validated manifest and pass the same decoded manifest to
  `bindIndependentTool`;
- supply an implementation that is local computation on its arguments only;
- show the whole `intent.tool`, labelled as module text where it is;
- report lock, revocation and emergency stop to both the executor and the runner;
- call `binding.close()` to disable the tool for independent work.

Withdrawal means the job's signal aborted (cancel, expiry, lock, `stop`) or the binding
stopped. Before dispatch, nothing runs. During dispatch, the implementation's signal aborts
and the job stays unresolved, because an aborted call is not proof that nothing happened.

Runnable offline example, after the build step under [Synthetic replay](#synthetic-replay).
The synthetic source answers after a delay. The duplicate request observes the same job:

```js
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { IndependentJobRunner } from "./packages/agents/dist/index.js";
import { acquireProfileOwnership, ToolExecutor } from "./packages/security/dist/index.js";

// The trusted host already holds this decoded manifest. Nothing is read from disk or started.
const manifest = {
  manifestVersion: 1, id: "synthetic.weather", version: "1.0.0", name: "Synthetic weather",
  summary: "Offline example data only.", engine: { minimum: "0.1.0", below: "0.2.0" }, skills: [], settings: [],
  capabilities: [{ id: "lookup", kind: "local", summary: "Reads one supplied city, date and units from a fixed table." }],
  mcpServers: [{ id: "weather", transport: { type: "stdio", command: "bin/weather", args: [] },
    tools: [{ name: "forecast", capability: "lookup", summary: "Synthetic forecast for one city and day." }] }],
  limits: { callTimeoutSeconds: 10, maxResultBytes: 512, maxConcurrentCalls: 1 },
};
const tool = { module: "synthetic.weather", server: "weather", tool: "forecast" };
const executor = new ToolExecutor(); // the same executor that serves session tool calls
executor.register({
  identity: { ...tool, version: manifest.version }, capability: manifest.capabilities[0],
  target: { kind: "local" }, limits: manifest.limits,
  validateArguments: (text) => { // canonical JSON text, as for an MCP call
    const value = JSON.parse(text);
    const ok = Object.keys(value).join() === "city,date,units" && typeof value.city === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(value.date) && ["celsius", "fahrenheit"].includes(value.units);
    return ok ? { ok: true, value } : { ok: false, issues: [{ path: "", code: "invalid_arguments" }] };
  },
});
let calls = 0;
// Trusted synthetic source: a fixed offline answer after a delay. No network, process or account.
const bound = executor.bindIndependentTool({ manifest, tool, dispatch: (call, signal) => new Promise((resolve) => {
  calls++;
  const timer = setTimeout(() => resolve({ applied: true,
    result: { ...call.arguments, highC: 4, lowC: -3, source: "synthetic" } }), 50);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve({ applied: false, code: "aborted" }); });
}) });
if (!bound.ok) throw new Error(bound.reason);

const directory = await mkdtemp("/tmp/jtool.");
await mkdir(`${directory}/runtime`, { mode: 0o700 });
const profilePath = `${directory}/profile/profile.json`;
const owner = await acquireProfileOwnership(`${directory}/runtime`, profilePath);
if (!owner.ok) throw new Error(owner.error.code);
let runner;
try {
  let shown;
  runner = await IndependentJobRunner.open({
    ownership: owner.ownership, profilePath,
    tool: { id: "synthetic.weather", version: "v1", inputFields: ["city", "date", "units"], binding: bound.binding },
    approval: { isAllowed: () => true, approve: async (intent) => { shown = intent.tool; return true; } }, // offline demo only
  });
  const ready = new Promise((resolve) => runner.onInboxReady(resolve));
  const request = { requestId: randomUUID(), operationId: randomUUID(), label: "weather",
    inputs: { city: "Urmia", date: "2026-12-16", units: "celsius" },
    expiresAt: Date.now() + 5000, retention: { contentMs: 60_000, metadataMs: 120_000 },
    limits: { timeoutMs: 5000, operations: 1, resultBytes: 256 } };
  const started = runner.start(request);
  await ready; // no voice session waits for this
  const duplicate = runner.start(request);
  const [entry] = (await runner.lookup({ job: started.job.job })).entries;
  const result = await runner.readResult(entry.resultId); // explicit local read, untrusted data
  console.log({ proposal: shown.arguments, timeoutSeconds: shown.limits.callTimeoutSeconds, calls,
    duplicate: duplicate.deduplicated, text: result.text });
  // { proposal: '{"city":"Urmia","date":"2026-12-16","units":"celsius"}', timeoutSeconds: 10, calls: 1,
  //   duplicate: true, text: '{"city":"Urmia","date":"2026-12-16","highC":4,"lowC":-3,"source":"synthetic","units":"celsius"}' }
} finally {
  await runner?.stop("shutdown");
  bound.binding.close();
  await owner.ownership.release();
  await rm(directory, { recursive: true });
}
```

The [offline terminal example](../../docs/typescript-cli.md#offline-tool-example) uses this
path with a trusted host and asks the owner to approve the exact inputs. The production
`jarvis` command binds no tool. Neither example uses a module process, network, account or
real forecast.

### Reconciling an unknown outcome

A dispatched operation whose result was never observed stays `unresolved`: `unknown` (lost
acknowledgement, restart, a throwing lookup), or `cancelled`/`expired` after dispatch. It
blocks new work for its adapter. `reconcile(job, signal?)` asks a trusted host's read-only
status record what already happened to that one operation. It never runs the adapter again,
prompts for approval, creates result text or a notice, or changes deadlines and retention.

The host configures the optional `evidence` source once at `open`, for the runner's own
adapter and version. It is `{ check(request) }`, where `request` is built from the runner's
immutable record: `profile` digest, `job`, `operationId`, `fingerprint`,
`adapter: { id, version }` and an abort `signal`. The caller names only the job ID. The
source must be local, read-only and bounded: never module code, a shell, the network or a
hosted model. It answers with exactly
`{ operationId, adapter, version, status: "succeeded" }`,
`{ operationId, adapter, version, status: "failed", code }` (a short code) or
`{ operationId, adapter, version, status: "unknown" }`, naming the requested operation,
adapter and version. Anything else, including extra fields such as text, accessors,
throws, rejections and answers after the deadline, is unusable and changes nothing.
Absence of an answer is never treated as failure.

The state machine, with the existing single writer:

1. Synchronous checks: valid job ID, not inside a runner callback, a configured source,
   current access (`isAllowed`), the caller's signal and the disclosure revision.
2. Inside the writer, after the retention sweep: the store is not sealed; the record is
   retained, unresolved and terminal (`isReconcilable`); no live call or pending transition
   remains for it in this process; its adapter and version match the runner's. Then reserve:
   at most one observation per operation, at most four in flight and within the shared
   eight-callback ceiling.
3. Outside the writer: one `check` call under a `INDEPENDENT_RECONCILE_LIMITS.observeMs`
   (10 seconds) deadline, aborted by the caller's signal, `stop`, the deadline or its own
   answer. The reservation lasts until the source's promise settles, so a check that outlives
   its deadline keeps the operation `busy` rather than starting a second one.
4. Only a definite `succeeded` or `failed` continues. Access, the disclosure revision and the
   caller's signal are checked again, then inside the writer the sweep runs, the record must
   have the same identity and still be in the observed unresolved state, and the checks run
   once more immediately before the save (compare-and-set). The record becomes `succeeded`
   without text or result ID, or `failed` with the code, and `unresolved: false`. Every ID,
   deadline and retention time is kept, and no inbox signal is sent.

`reconcile` resolves to `succeeded` or `failed` only after that save. Otherwise nothing was
saved: `unsupported` (no source, or a record of another adapter or version), `ineligible`
(missing, expired, still running or already known), `sealed`, `busy` (already checked, at the
bound or reentrant), `unknown` (the source does not know), `unavailable` (no usable answer by
the deadline) or `stopped` (access, consent, ownership, lifecycle or the caller's signal
changed). An invalid ID rejects with `invalid`; a failed save poisons the writer exactly like
any other transition and rejects with `storage`, and reopening shows the job still unknown.
After a confirmation, an identical retained request deduplicates to the new state and never
runs; genuinely new work needs its own approval. Expired metadata stays sealed.

Runnable synthetic example, after the build step under [Synthetic replay](#synthetic-replay):

```js
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { IndependentJobRunner } from "./packages/agents/dist/index.js";
import { acquireProfileOwnership } from "./packages/security/dist/index.js";

const directory = await mkdtemp("/tmp/jreconcile.");
await mkdir(`${directory}/runtime`, { mode: 0o700 });
const profilePath = `${directory}/profile/profile.json`;
const owner = await acquireProfileOwnership(`${directory}/runtime`, profilePath);
if (!owner.ok) throw new Error(owner.error.code);
let runner;
let runs = 0;
try {
  runner = await IndependentJobRunner.open({
    ownership: owner.ownership, profilePath,
    approval: { isAllowed: () => true, approve: async () => true }, // offline demonstration only
    adapter: { id: "synthetic", version: "v1", inputFields: [],
      run: async () => { runs++; throw new Error("acknowledgement lost"); } },
    // Synthetic status record: it reports, it never runs the lookup.
    evidence: { check: async ({ operationId, adapter }) =>
      ({ operationId, adapter: adapter.id, version: adapter.version, status: "succeeded" }) },
  });
  const started = runner.start({ requestId: randomUUID(), operationId: randomUUID(), label: "lookup", inputs: {},
    expiresAt: Date.now() + 1000, retention: { contentMs: 1000, metadataMs: 2000 },
    limits: { timeoutMs: 1000, operations: 1, resultBytes: 128 } });
  let entry;
  while (entry?.state !== "unknown") {
    await new Promise((resolve) => setTimeout(resolve, 5));
    entry = (await runner.lookup({ job: started.job.job })).entries[0];
  }
  const outcome = await runner.reconcile(started.job.job);
  const after = (await runner.lookup({ job: started.job.job })).entries[0];
  console.log({ runs, outcome, state: after.state, unresolved: after.unresolved, result: after.resultAvailable });
  // { runs: 1, outcome: "succeeded", state: "succeeded", unresolved: false, result: false }
} finally {
  await runner?.stop("shutdown");
  await owner.ownership.release();
  await rm(directory, { recursive: true });
}
```

### Synthetic replay

From the workspace root, build with `pnpm --filter @jarvis/agents run check`. This Node ESM
example uses only synthetic input and removes its disposable profile. Its approval stub is
for this offline demonstration only; a real host needs trusted human approval.

```js
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { IndependentJobRunner } from "./packages/agents/dist/index.js";
import { acquireProfileOwnership } from "./packages/security/dist/index.js";

const directory = await mkdtemp("/tmp/jjobs.");
await mkdir(`${directory}/runtime`, { mode: 0o700 });
const profilePath = `${directory}/profile/profile.json`;
const owner = await acquireProfileOwnership(`${directory}/runtime`, profilePath);
if (!owner.ok) throw new Error(owner.error.code);
let runner;
let calls = 0;
let complete;
const delayed = new Promise((resolve) => { complete = resolve; });
try {
  runner = await IndependentJobRunner.open({
    ownership: owner.ownership, profilePath,
    approval: { isAllowed: () => true, approve: async () => true },
    adapter: { id: "synthetic", version: "v1", inputFields: [],
      run: async () => { calls++; return delayed; } },
  });
  runner.start({ requestId: randomUUID(), operationId: randomUUID(), label: "lookup", inputs: {},
    expiresAt: Date.now() + 1000, retention: { contentMs: 1000, metadataMs: 2000 },
    limits: { timeoutMs: 1000, operations: 1, resultBytes: 128 } });
  // There is no voice connection to keep open while this result is delayed.
  complete({ status: "succeeded", text: "Synthetic result" });
  for (let attempt = 0; attempt < 100; attempt++) {
    const listing = await runner.lookup();
    const entry = listing.entries[0];
    if (entry?.resultId) {
      const notice = await runner.offerNotice(entry.resultId, {
        // Synthetic offline permission only. Real hosts need current positive lock evidence.
        context: () => ({ optedIn: true, unlocked: true, muted: false, privateMode: false,
          credentialPrompt: false, userSpeaking: false, assistantAudible: false,
          waitingForReply: false, safePause: true, activeSession: null, offlinePermission: true }),
        emit: (message) => { console.log(message); return true; },
      });
      const result = await runner.readResult(entry.resultId); // separate explicit local read
      console.log({ calls, results: listing.entries.length, notice, text: result?.text });
      break; // one generic line, then { calls: 1, results: 1, notice: "delivered", text: "Synthetic result" }
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
} finally {
  await runner?.stop("shutdown");
  await owner.ownership.release();
  await rm(directory, { recursive: true });
}
```

The [feature record](../../docs/milestones/background-work.md) lists verification and release
gaps. Inbox operations never open a microphone or hosted connection.
The owner CLI reuses its existing ownership lease and offers the generic notice only through a trusted host's
opt-in choices and the conversation host's in-process pause observation, as described in
[generic notices at a safe pause](../../docs/milestones/background-work.md#generic-notices-at-a-safe-pause).

## Integration gaps and unsupported capabilities

- **`ConversationHost` does not expose `beginWork`.** `attach` needs a work source bound to the
  engine session. The integration must add a host method that forwards to
  `SessionEngine.beginWork()` (conversation package), or compose the engine directly.
- **Ordering contract.** `jobs.endSession` must run from the synchronous session-end hook, so
  it runs before any newer session can start. Delivery is deferred by one microtask so that hook
  has detached the ended session before anything is delivered.
- **No production model worker.** No reasoning provider adapter exists. With no route, model
  work is unavailable. Model cost units are not modelled; the budget counts handoffs only.
- **No production tool preference.** No CLI command, conversation host or provider event calls
  `prepareSessionJob`. The trusted decision and the shared budget come from the embedding
  application.
- **Session runner:** results of an ended session are discarded, not kept for later.
- **Job grants exist only for tool jobs.** Local callbacks are trusted caller code and run in
  this process. They are not sandboxed and must not block the event loop.
- **Session runner:** jobs, keys and results live in memory for one session. Independent local
  work uses the separately approved checkpoint path above; the owner CLI uses it only with an
  injected trusted host.
- **No external worker.** `offlineWorkerAdapter` serves only an in-process double. No worker
  process, transport, callback credential, webhook or worker status store exists, and no CLI
  or production host uses it.
- **No live verification.** Every journey used a synthetic engine session, synthetic voice and
  provider adapters, a synthetic stdio MCP server and a synthetic model worker.
