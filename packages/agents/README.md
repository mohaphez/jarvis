# @jarvis/agents

Bounded, cancellable jobs. The session runner belongs to one
engine session. It has an absolute deadline, typed progress, duplicate suppression and exactly
one terminal outcome, delivered once to a narrow sink. Two job kinds are included: an MCP tool
call through the local executor, and model work behind its own destination, consent and budget.

Nothing runs on import. Only trusted local code starts a job. Nothing in a transcript, model
output, manifest or server starts, grants or extends one. Session jobs never start jobs or run
after their session ends. Separately approved local work uses `IndependentJobRunner` below.

## Use

```ts
import { JobRunner, modelJob, toolJob } from "@jarvis/agents";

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
| `modelJob(route, task)` | `{ ok: true, spec }` or `{ ok: false, reason }`. `route`: `destination` (role `reasoning`), `worker: ModelWorker`, `consent` (`covers(destination)`, for example `ConsentPolicy`), `budget: ModelBudget`. |
| `ModelBudget` | `new ModelBudget({ maxCalls: 1..64, maxOutputBytes: 1..4096 })`, `remaining`, `charge()`. |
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
- **No recursion.** A job callback runs inside an `AsyncLocalStorage` marker that holds no job,
  session or result. Node carries it through awaits, promise reactions, timers and microtasks
  the callback schedules, including continuations after the job was cancelled. Any `start`
  from that continuation, on any runner, is refused with `reentrant`. Trusted callers outside
  it start jobs normally while other jobs wait.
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
  latest. One outcome per job. Sink calls never nest; a sink call that starts a job is refused
  with `reentrant`. `accepted` means only that the sink took the delivery. It is not evidence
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

## Limits

`JOB_LIMITS`: 4 active jobs, 8 outstanding callbacks, 32 retained records, 60 s longest job,
4 operation tickets per job (one open), 16 progress deliveries per job, 4 KiB text, 64 KiB data.

## Independent local jobs

`IndependentJobRunner.open({ ownership, profilePath, adapter, approval, clock?, wallNow? })`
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
blocking code to this interface. The next tool adapter must use the existing executor and OS
restrictions, not this local seam.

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
- `cancel(job)` aborts pending/active work immediately and persists its observed state. A
  dispatched but unobserved operation stays `unresolved`, including cancellation or timeout.
- `delete(job)` cancels live work and clears result content and pending delivery. Minimal
  replay metadata remains until its deadline. It returns true only after a committed deletion;
  an interrupted commit returns false or an operational error. Late callbacks cannot restore content.
- `snapshot()` exposes numeric counts and `closed`, `storageFault`, `sealed`, never inputs or
  result text. Expected refusal codes are returned by `start`; operational failures throw
  `IndependentJobError` with a content-free code. Saturated storage queues throw `busy`.

Public queue saturation can reject new storage requests. Cancellation, deadline expiry,
settlement and retention sweeps share one coalesced mandatory writer slot, so those transitions
still drain after admitted requests. Each bounded live job holds at most one pending terminal
transition; cancellation overrides a pending result. Stop drains the same slot and all already
admitted operations before releasing its lease. Cancellation, subsequent inspection, replay
and recovery therefore observe the same durable terminal state.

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
a content-free `sealed` flag refuses all new work for that profile. This slice deliberately
has no reconciliation or reset method. A later trusted reconciliation design must resolve
that flag before more work can run; deleting content alone does not authorize retries.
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
    const records = await runner.inspect();
    if (records[0]?.state === "succeeded") {
      console.log({ calls, results: records.length, pending: records[0].pendingResult !== null });
      break; // expected: { calls: 1, results: 1, pending: true }
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
} finally {
  await runner?.stop("shutdown");
  await owner.ownership.release();
  await rm(directory, { recursive: true });
}
```

The [feature record](../../docs/milestones/background-work.md) lists broader verification
and release gaps. P1.2 consumes `IndependentRecord.job`, `version`, `pendingResult`, provenance,
expiry and untrusted text. It still needs a reviewed delivery transition; this slice neither
claims inbox delivery nor opens a microphone, emits a notification or makes a hosted call.

## Integration gaps and unsupported capabilities

- **`ConversationHost` does not expose `beginWork`.** `attach` needs a work source bound to the
  engine session. The integration must add a host method that forwards to
  `SessionEngine.beginWork()` (conversation package), or compose the engine directly.
- **Ordering contract.** `jobs.endSession` must run from the synchronous session-end hook, so
  it runs before any newer session can start. Delivery is deferred by one microtask so that hook
  has detached the ended session before anything is delivered.
- **No production model worker.** No reasoning provider adapter exists. With no route, model
  work is unavailable. Model cost units are not modelled; the budget counts handoffs only.
- **Session runner:** results of an ended session are discarded, not kept for later.
- **Job grants exist only for tool jobs.** Local callbacks are trusted caller code and run in
  this process. They are not sandboxed and must not block the event loop.
- **Session runner:** jobs, keys and results live in memory for one session. Independent local
  work uses the separately approved checkpoint path above; CLI wiring remains absent.
- **No live verification.** Every journey used a synthetic engine session, synthetic voice and
  provider adapters, a synthetic stdio MCP server and a synthetic model worker.
