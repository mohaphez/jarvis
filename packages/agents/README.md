# @jarvis/agents

Bounded, cancellable jobs that run while a voice conversation continues. A job belongs to one
engine session. It has an absolute deadline, typed progress, duplicate suppression and exactly
one terminal outcome, delivered once to a narrow sink. Two job kinds are included: an MCP tool
call through the local executor, and model work behind its own destination, consent and budget.

Nothing runs on import. Only trusted local code starts a job. Nothing in a transcript, model
output, manifest or server starts, grants or extends one. Jobs never start jobs, and no job runs
after its session ends.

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

## Integration gaps and unsupported capabilities

- **`ConversationHost` does not expose `beginWork`.** `attach` needs a work source bound to the
  engine session. The integration must add a host method that forwards to
  `SessionEngine.beginWork()` (conversation package), or compose the engine directly.
- **Ordering contract.** `jobs.endSession` must run from the synchronous session-end hook, so
  it runs before any newer session can start. Delivery is deferred by one microtask so that hook
  has detached the ended session before anything is delivered.
- **No production model worker.** No reasoning provider adapter exists. With no route, model
  work is unavailable. Model cost units are not modelled; the budget counts handoffs only.
- **No work past session end.** Results of an ended session are discarded, not kept for later.
- **Job grants exist only for tool jobs.** Local callbacks are trusted caller code and run in
  this process. They are not sandboxed and must not block the event loop.
- **No persistence.** Jobs, keys and results live in memory for one session.
- **No live verification.** Every journey used a synthetic engine session, synthetic voice and
  provider adapters, a synthetic stdio MCP server and a synthetic model worker.
