# Independent jobs, result delivery and memory

M4, M5 and M7 capabilities, checked December 17, 2026 with synthetic evidence only. The
[independent runner](../../packages/agents/src/independent.ts) supports separately approved
local work, private retained results, metadata and one-time generic notices. The production
Linux owner now composes the installed reviewed Timer, desktop lock observation and
source-free history described below. Physical desktop observation, speech and audible
delivery remain unverified. These checks do not establish a release gate.

Existing injected hosts, the [offline example](../typescript-cli.md#offline-tool-example),
[callback bridge](../../packages/agents/src/independent-callback.ts),
[offline worker double](#offline-worker-double) and [session tool preference](#preferring-a-tool-over-reasoning)
retain their contracts. The [session runner](../../packages/agents/src/jobs.ts) still forgets
work on session end. Production has no general tool picker, external worker, private spoken
result or general job-history sharing. The [conversation archive](reviewed-memory.md#conversation-archive) can record local spoken Timer events.

## Independent tool events

M5/M7, checked 18 December 2026. A trusted host can observe a tool without keeping a
provider session open. [IndependentJobRunner](../../packages/agents/src/independent.ts)
accepts a synchronous `onToolEvent` callback. Each frozen `IndependentToolEvent` has
`version: 1`, `job`, `requestId` and `operationId`. The two event kinds are

- `started` with a positive integer `total` in the tool's units. The trusted adapter calls
  `toolStarted(requestId, progress)` after validating the source and units. The runner
  requires a matching operation, current dispatch and live authority. This progress is optional.
- `settled` with terminal `state` and `resultAvailable`. A pre-dispatch denial has no
  result. A successful result becomes available only after storage. The host must check both
  fields and the operation identity before announcing completion.

The runner emits each kind at most once per live operation. It sends no arguments, module
text or grants, and never replays events on restart. A lost observer or revoked runner can
miss events. The checkpoint remains authoritative. Another adapter supplies its own
progress validation, result check and presentation. It cannot grant itself access to speech.

The [Timer owner](../../apps/cli/src/timer/owner.ts) accepts only the requested total in
seconds. It uses monotonic elapsed time since verified start, reports pending before start
or at zero without settlement, and confirms completion only after a saved exact receipt.
Only the latest hands-free outcome can outlive its alert deadline within this run. A new
operation or withdrawal clears it. [Status sharing](voice-actions.md#hands-free-timer-status)
is independent of delivery.

To reproduce, install the pinned Timer in a disposable profile, simulate a complete
one-minute request and close voice after start. Open a second simulated conversation,
request status and let the job settle. The real sandbox reported one start, decreasing
time and one saved completion. The new session received one alarm. A second six-second
run completed with voice closed. Simulated lock suppressed the next alarm. Physical
speakers and hosted model behavior remain unverified.

## Production owner Timer

The [owner terminal](../../apps/cli/src/owner.ts) composes one process-owned
[`DesktopJobs`](../../apps/cli/src/desktop-jobs.ts) policy from `observeDesktopLock`,
its current private terminal and its profile ownership lifetime. It starts denied, subscribes
before trust, and requires a fresh unlocked sample after a corroborated lock/unlock
cycle for typed requests and history. Hands-free speech uses the [action policy](module-management.md#hands-free-verification). Missing helpers, unsupported sessions, stale samples, lock and observer failure
withdraw pending questions and output authority synchronously. Sources and checkpoint
writers drain before the profile owner releases. Plain voice does not depend on local execution.

[`TimerOwner`](../../apps/cli/src/timer/owner.ts) owns the current operation and the exclusive
writer handoff. Typed `timer <duration>` and fresh completed speech proposals share it. The CLI's
parsers convert seconds, minutes and hours to 1 through 86,400 canonical seconds. The shared
module store locator resolves the private installed source under the existing owner lease.
No operation is selected by shell arguments, the control socket, model-written commands,
catalog descriptions or module text. Read [the command journey](../typescript-cli.md#installed-timer-and-standalone-timer-service)
for installation, local confirmations, retention, history and cancellation.

With `--hands-free`, the run choice covers discovery, one exact countdown and alerts for
each recognized spoken request. The pending grant stays bound to its original conversation.
On 18 December 2026, with a missing login session and verification off, a real sandbox
countdown triggered one start cue and one alarm at a silent sink about 60 seconds apart.
Reopening the disposable conversation archive returned both events with their original
request. The typed Timer and history stayed blocked. With verification required a synthetic turn started a real three-second sandbox Timer without a
prompt. A second offline journey using “Hey Jarvis, could you set timer for one minute”
confirmed a 60-second start only after desktop verification. Both results were saved and
announced to a silent sink after sleep. Regular standby
requested discovery and honored denial. The following prompt sequence describes the default.

The state sequence is unavailable, explicit bounded discovery choice, verified reviewed
source, fresh UUID reservation, exact runner approval, durable claim, at most one dispatch,
terminal outcome and optional one-time notice. Discovery checks the existing Timer artifact
pin and fingerprint in [source.ts](../../apps/cli/src/timer/source.ts), without duplicating
those rules here. The exact frozen intent shows module/tool version, local capability,
canonical arguments, limits, retention and cancellation. Source re-verification runs after
owner choices and before approval returns true; elapsed approval time must leave room for
the countdown inside its duration plus a 60-second margin. No per-frame verification or polling
is added. An uncertain claim is never retried or reset.

The owner retains one line receiver, one question and the existing fresh-input barrier and
urgent controls. Before checking for fresh input, the desktop owner waits up to one second
for queued output, including the paste-mode control, to finish. This wait counts against
the original deadline. A timeout refuses the question without queuing private text.
New desktop positive choices require the exact word and an unpredictable
short numeric code generated after the barrier for that one current prompt. The word and
code are displayed separately and are neither persisted nor sent to providers. Bracketed
paste rejects marked, fragmented and multiline paste. Stale input, wrong codes, control
characters, partial display, lock, timeout and withdrawal cannot accept. Identical unmarked
input cannot prove physical typing. The local terminal, rather than a hostile emulator,
is the trust boundary. Injected hosts keep their existing behavior.

For terminal review, alerts default off. One explicit choice authorizes only this operation's generic notice and
nonverbal cue, including with voice closed. Explicit silent mode is required to continue
without alerts; a failed optional question cancels pending execution permission. Ending voice
while waiting withdraws the prompt. After independent permission, voice end does not cancel
the Timer or open another connection. Quit, lock, revocation and explicit job cancellation do.

Reservation, approval, dispatch, correlated start progress, exact elapsed receipt, successful
durable saving and playback are distinct facts. The unchanged source validates the exact
receipt. Only a matching current-process succeeded job with its retained result can confirm
completion. A withdrawn provider response stays withdrawn even if the independent job later
succeeds. The existing single [`JobNotices`](../../apps/cli/src/job-notices.ts) listener observes
bounded metadata and filters to that exact job. The runner owns eligibility and its durable
one-time claim; `ConversationHost.timerAlert` is called only inside a permitted generic
emission, using revocable operation authority. The host accepts an explicit trusted
`localFallback` option only for bounded hands-free status, refusal, clarification and start
cues after the owner's 600 ms wait; completion keeps the ordinary safe-pause rule. No result
text is read for automatic delivery. A refused start or completion cue reports a fixed
terminal line, never delivery. Busy, suppressed, uncertain and failed output never proves
playback and is never retried.

A fresh safe pause must belong to the originating conversation, or to no conversation with
this operation's explicit offline permission. Only a hands-free Timer uses `RUN_NOTICE`
with offline permission to allow a later conversation in the same process. Mute, a question, expired
content or authority, and lock withhold delivery. The original operation deadline bounds its
notice authority. Starting a new Timer retires the previous pending alert. These are deliberate
safe limits. Private result lookup and explicit read remain available independently of alerts.

When no execution source is active, OwnerJobs opens the restricted inbox. It uses its existing
grammar for list, status, topic, day, explicit read and deletion, with fresh code-bearing
confirmations for content or mutation. History after module removal starts no sandbox, loads
no credential and offers no replay. Active Timer history uses that Timer's runner. Both paths
use the same checkpoint and exclusive writer, with synchronous invalidation and awaited stop
before handoff. Timer has no reconciliation service; unknown outcomes block new work.

## Host capability inventory and shared adapter contract

Checked 19 December 2026 with synthetic local inputs. [`buildCapabilityInventory`](../../apps/cli/src/capabilities.ts) is the single host view used for run guidance, help and model capability flags. Each entry carries separate install, enable, reviewed pin, capability approval, integrity, per-action verification requirement, current desktop allowance, provider-route, hands-free run mode and provider-status-sharing fields, with one explicit reason (`not_installed`, `pin_mismatch`, `disabled`, `damaged`, `incompatible`, `capability_not_approved`, `integrity_unavailable`, `desktop_verification_required`, `desktop_locked`, `desktop_unavailable`, `provider_unavailable`, `no_production_route` or `configuration_unreadable`). Generic installed modules are listed without sending their descriptions to a model. [DesktopJobs](../../apps/cli/src/desktop-jobs.ts) distinguishes a pending desktop check from a detected lock. An initial check that finds no session preserves an eligible hands-free countdown. A lock or loss of a previously verified desktop withdraws work. Coach requires verification by default. `liveDesktopCapability` checks current policy when showing startup guidance and publishing tool availability. Fixed desktop messages wait behind active prompts. Private results cannot enter this queue.

`@jarvis/agents` exports `validateCapabilityInput`, `boundedCapabilityOutput` and `capabilityStatusFromEntry` plus named capability lifetime/state/reason types. Two concrete consumers demonstrate the shared path: Timer 0.3.0 through the real sandbox local-actions broker and the existing offline read-only page example through its in-memory peer. Both used the same `IndependentJobRunner`, durable approval, typed fixed inputs, bounded result and status mapping in a disposable profile; no repository test files were added. `LocalCapabilities.tools` gives curated additional-tool entries to the provider, which emits one generic guidance paragraph rather than a new hard-coded branch per tool; schema/format errors fail closed and raw module text never enters guidance.

Numeric diagnostics are exposed at `host.capabilities`: `requests`, `clarifications`, `dispatches`, `starts`, `settled`, `cancelled`, `failures`, `refusals`, `deliveryAttempts`, `deliveryAccepted`, `deliveryRefused`, `lastStage` (0 none, 1 request, 2 preparing, 3 approved, 4 dispatch granted, 5 verified start, 6 settled, 7 delivery) and `lastRefusal` (0 none, 1 installation, 2 policy, 3 busy, 4 preparation/claim, 5 approval, 6 settlement, 7 delivery), plus `timerClarificationsAsked`/`timerClarificationAnswers` and owner proposal routing counters `localProposalTurns`, `localProposalStale`, `localProposalUndisclosable`, `localProposalStatus`, `localProposalTimer`, `localProposalClarify`, `localProposalOther`, `localProposalAmbiguous`. The conversation host also exposes `host.turnRejects` with separate numeric counts for `closed`, `overlap`, `blocked`, `noSpeech`, `control`, `invalid` and `stale` completed-turn rejections, so a missing local proposal can be attributed without transcript text. The conversation host keeps only 64 safe letter-only keys (`A-Za-z`, 1–48 characters) with finite non-negative numbers; text, negative values and malformed keys are dropped. These counters never carry transcripts, arguments, identifiers, paths or result text.

## Reviewed installed adapter registry (19 December 2026)

`apps/cli/src/adapters/registry.ts` is the reviewed registry for installed local tool adapters beyond Timer. `Text Stats` (`text-stats` 0.1.0, artifact SHA-256 `5a68c591535b95b45d24e6f893cfbd6d044702aafdbdd5e22efcb4480bb4ca98`, tool `analyze_text` capability `text-stats` local) is the second installed tool consumer. `openReviewedInstalledAdapter` owns the shared source path used by both Timer and Text Stats: exact module/version/digest verification, active snapshot/capability approval, stdlib stdio discovery, pinned tool fingerprint and fresh dedicated executor binding. Each adapter supplies its own fixed input fields, receipt validator and result projector; provider guidance and owner routing derive from the same capability inventory. Text Stats accepts one bounded printable text field (1–300 chars) and a receipt that must report exactly matching word/character counts. The app exposes `wordcount <text>` and the reviewed English phrase “Count the words in <text>” (including split speech fragments). The second concrete installed tool passed real Linux sandbox execution, typed confirmation and hands-free voice routing in synthetic evidence; raw module text never enters prompt guidance. Owner capability decisions use exact reviewed entries (never an any-adapter shortcut), refresh before starts and real wake-authorization callbacks, fail closed on refresh error, and re-evaluate current lock/authority when publishing tool flags; a Text Stats-only installation never advertises Timer and vice versa.

Timer completion/start/reply audio delivery revalidates expiry, current lock/authority and private-terminal policy after the private `showPrivate` output attempt (including partial/refused output). A lock or output refusal during that attempt skips submitting the completion cue; numeric counters record `deliveryRefused` without pretending success. A refused audio attempt is reported in the terminal. During shutdown the owner suppresses the playback fault from teardown and the manual-ready prompt.

## History without an execution source

The [agents library](../../packages/agents/README.md#opening-history-without-a-source) now
exports `IndependentInbox` and `IndependentInboxOptions` with
[`IndependentJobRunner.openInbox`](../../packages/agents/src/independent.ts). It lets a
trusted owner open retained history after the producer stops or its module disappears.
Previously, `open` required an adapter or bound tool even to inspect old metadata. The
production terminal now adopts `openInbox` without inventing a source. The existing `open`
contract still refuses a missing or malformed source.

The caller supplies authentic profile ownership, its exact normalized path and a synchronous
literal-true `isAllowed` sample for current unlocked, unrevoked, non-private access, plus
optional clock ports. A frozen runtime facade exposes only `lookup`, `readResult`, `delete`,
`invalidateDisclosure` and `stop`. It exposes no execution runner, adapter, raw inspection,
approval, reconciliation or notice delivery, including to JavaScript. Reads preserve the
persisted source/version and result identities, with `currentProcess: false` and explicit
untrusted result text. No executable source is constructed or attached.

One existing exclusive writer owns recovery, retention and deletion for either opening path.
An active runner prevents opening history, and an active history view prevents opening a
runner. Interrupted claims become `unknown`; interrupted notice claims become `uncertain`;
pending notices are never played. The checkpoint format, wall-clock safeguards, bounded
queue, timer and 32-record ceiling are unchanged. Deletion rechecks current policy and the
captured disclosure revision in the writer and immediately before saving. Success and
deduplication survive content deletion. Losing authorization or ownership withholds stale
reads and refuses queued deletion. A save already admitted before withdrawal drains on stop.

The host follows the existing [permission](../security/permission-model.md) and
[retention](../security/privacy-and-retention.md) rules. It owns separate deliberate read
and delete confirmations, synchronous disclosure invalidation and a final output check.
`stop` withdraws synchronously, drains the writer and releases only its lease. To hand off,
await stop before opening the other view under the still-held profile owner. A real runner
still requires the actual source, its binding and fresh approval. A lifecycle change while
opening requires the caller to discard and stop that opening result.

`OwnerJobs` consumes this facade after restart or when Timer is unavailable. There is no new
store, dependency, automatic execution grant, polling or automatic result output. Physical
desktop readiness and release qualification require separate evidence.

## Terminal owner jobs

[`OwnerJobs`](../../apps/cli/src/owner-jobs.ts) is the only CLI consumer. It holds the single
jobs grammar used by both `help` and dispatch, the fixed proposal and every job text. The
[owner](../../apps/cli/src/owner.ts) routes lines whose first word is `jobs` to it. Session
commands and the control-socket contract are unchanged, so no job command, field or result
crosses the socket.

Facts come from the optional [`TrustedJobHost` port](../../apps/cli/src/ports.ts): exactly one
fixed source, a synchronous `available()` sample, and `subscribe(listener)`. The source is
either `adapter`, a read-only adapter proposed with no inputs, or `tool`, a
`TrustedJobTool` pairing one `IndependentToolSource` from `bindIndependentTool` with the
string inputs it always receives. The host
calls the listener with `changed`, `locked`, `revoked`, `private` or `emergency_stop` before
the change applies. `main.ts` instead supplies the production desktop observer described
above. With neither interface, the CLI refuses explicitly.
When standard output is redirected, the host cannot be subscribed or sampled, or the host
reports no access, the CLI refuses before reading storage. An invalid adapter is rejected before storage.

`OwnerJobs` reads the source once, when it is constructed, and keeps that copy for the run.
Every runner opens with it and `jobs submit` proposes exactly its inputs, so the pair never
changes while a runner lives. Both kinds, neither, a getter that throws, a non-plain object,
extra or missing source fields, or inputs that do not name each declared field exactly once as
a string make the source invalid: jobs answer that the source is invalid before storage, with
no dispatch and no fallback to the other kind. The runner itself still checks the codes and
attaches the binding after loading the checkpoint. A copied or retired binding fails at
attachment, before any dispatch.

The approval text is built from the runner's frozen `IndependentIntent`, never from the host
object again. An adapter intent must have no `tool` view and no inputs. A tool intent must
carry `intent.tool`, its arguments must equal the canonical JSON of the host's fixed inputs
and of `intent.inputs`, capability and target must both be `local` and the limits positive
integers. The proposal shows source, module, version, server, tool, capability, destination,
the module's summary labelled as its own untrusted text, the arguments, effective limits,
one operation, deadline, retention, cancellation and explicit read. Every value is shown
unchanged or the job is refused before any question, with a fixed line: no truncation, no
terminal escaping of tool data and nothing longer than 128 characters per name, 512 for the
summary or 1,024 for the arguments. The runner rejects bidirectional overrides and other
unsupported controls at `start`. Tabs and newlines appear escaped in canonical JSON.
Displayed text is never kept or parsed back; approval is
still only the runner's `approve` callback.

Lifecycle: dormant, opening, open, stopping, closed. The first explicit command subscribes,
checks access and opens one `IndependentJobRunner` under the process's existing profile lease
and normalized profile path. Overlapping commands are refused. A lock, revocation or
private transition invalidates disclosure, withdraws any job question, increments the
lifecycle and calls `stop("locked" | "revoked")`. The next command after access returns
reopens. An open that finishes after access ended is stopped, never used. An emergency stop
closes jobs for the run. Shutdown invalidates synchronously when it is requested, stops the
runner and waits for it before the owner releases the profile. Voice sleep, idle closure and
`stop` never stop independent work.

Disclosure facts are host access, mute, any question being prepared or open, a usage or job
read during a question, owner shutdown and the runner lifecycle. Each change calls
`OwnerJobs.invalidate()` before it applies, which also calls `runner.invalidateDisclosure()`.
Commands capture the revision after their confirmation and recheck everything at the single
output point after all waits. Private output never enters [`Screen`](../../apps/cli/src/screen.ts)'s
held lines or the [`TerminalOutput`](../../apps/cli/src/output.ts) retry queue. `writeNow`
makes one nonblocking write on the terminal's own description only when nothing is queued
or in flight. A pipe, file, closed or busy output refuses. A partial write is reported and
its remainder dropped. The earliest applicable content or metadata deadline bounds a list:
if any included entry expires before output, the entire stale response is withheld.

Questions share the owner's single slot and its serialized fresh-input barrier. A job
question requires the exact typed word (`approve`, `show`, `cancel` or `delete`). The owner
accepts an answer only after writing the complete question directly to the terminal. Microphone
and connection questions take priority and withdraw it. The controller keeps the confirmation's
abort signal through the last wait. Before approval, read, cancellation or deletion it checks
the host, the terminal and that signal together. Host changes, mute, stop and shutdown withdraw
the answer even if it was just typed. Restoring access requires a fresh command and answer.
During any question, a `jobs` line is refused without parsing, and pasted answers after it
are drained like `usage`. Approval comes
only from the runner's `approve` callback for the frozen intent and is never stored. Jobs
never call `interact`, open capture or a connection, or change voice limits. Automatic notices
are separate and opt-in; see the next section.

Extension point: a trusted application with a real lock monitor implements `TrustedJobHost`
and passes it to `runCli`, with either source kind. Changing the fixed proposal, letting
anything typed choose inputs, a second source per run or exposing jobs on the socket needs a
new design decision.

## Generic notices at a safe pause

A job can finish independently and call back once. Jarvis can report it later at a pause
without keeping or opening a voice connection. It shows a generic local line only; the content
stays behind an explicit `jobs read`.

**One call-bound completion.** [`callbackAdapter`](../../packages/agents/src/independent-callback.ts)
adapts a trusted lookup that answers later to the runner's existing promise contract. The
runner still owns the durable claim, the single dispatch, `freezeReport`, expiry and
deduplication. Each issued call gets `complete(operationId, report)`, bound to that call: the
first report naming its operation while open settles it; a wrong operation, a later report or
a report after abort returns `false`. Abort detaches the listener and ends the runner's wait.
If `begin` throws or rejects before completion, the outcome is `unknown`. A later rejection
cannot replace a completion or cancellation. A missing callback expires unresolved. No registry, grant
or second store. Details and a runnable example are in the
[package guide](../../packages/agents/README.md#delayed-completion-contract).

**Turn state from the conversation host.** [`ConversationHost.pause()`](../../packages/conversation/src/host.ts)
is an in-process observation with no text. Its `kind` is `shut_down`, `revoking`, `muted`,
`connecting`, `resting`, `silent` (no user turn yet), `user_speaking`, `unanswered` (including
the five seconds before the waiting notice), `waiting`, `cancelled` (after “stop talking”),
`check_in`, `control`, `assistant_audio` (answer audio queued, audible or not yet drained) or
`ready`. Only `ready` and `resting` are `safe`. The turn phase comes from
[`ReplyWait.phase`](../../packages/conversation/src/reply-wait.ts), separate from its delayed
display, so late fragments and early answers keep their existing rules. `conversation` is a
fresh unregistered symbol created once per session and retired synchronously at
invalidation; it is exposed only while the session is active and is never derived from the
session number. `status()`, its wire shape, the event feed, timers, prompts and usage are
unchanged.

**Owner delivery.** The optional [`TrustedJobHost.notices`](../../apps/cli/src/ports.ts)
supplies `optedIn()` and a separate `offline()`; changes are reported first as `changed`.
Each sample reads the host's current choices. Missing or unreadable choices withhold the notice.
[`OwnerJobs`](../../apps/cli/src/owner-jobs.ts) captures `pause().conversation` when
`jobs submit` is typed and passes it to `runner.start` as the origin. When the runner opens
and the host has notice choices, [`JobNotices`](../../apps/cli/src/job-notices.ts) registers
the runner's single `onInboxReady` listener. That listener only marks a metadata refresh.
A coalesced pass, woken by the listener, by the owner after each displayed conversation event
and after questions or job commands end, never by a timer:

1. reads metadata with `lookup()`, keeping only `currentProcess` entries with a pending notice;
2. continues only while the pause is safe, no question is open, access holds and the opt-in
   is literally `true`;
3. waits for the existing bounded output drain, rechecks, then calls `offerNotice`. The
   runner applies the full context rule, claims once and calls the direct sink, which writes
   `INDEPENDENT_RESULT_NOTICE` plus fixed guidance in one nonblocking attempt.

Every conversation event, question, mute, lifecycle or host change advances the pass
generation synchronously; any change during an offer makes the sink's fresh context unsafe,
and the runner suppresses the claimed notice. `ineligible` keeps the result pending;
`delivered`, `suppressed`, `uncertain` and `unavailable` are never offered again. A lock,
revocation or shutdown closes the pass and unsubscribes before the runner stops. A reopened
runner or a restart has no `currentProcess` results, so restored notices are never shown
automatically. In a different conversation the runner's origin check fails; at rest the
separate offline choice is required. Notices never call `interact`, open capture or a
connection, add a timer or reach the socket.

Trade-offs, recorded once: a reply answered only by text stays `assistant_audio` until the
next turn, so its notice waits (correctness over promptness). Invalidating the runner's
disclosure on turn events happens only while an offer is in flight, so ordinary `jobs`
reads are not withheld by transcript fragments. An ordinary line written by a command during
the claim's storage write can make the direct attempt refuse; that claim is then recorded
`uncertain` and not repeated, and the result stays readable. A host whose opt-in turns on
later may show a still-pending notice at the next pause, including for a result already read.

Extension point: a desktop or speech sink implements the same delivery rule through
`offerNotice` with its own direct output. Spoken notices, a production lock monitor and
per-result notice choices need new decisions.

## Reconciling unknown outcomes

**Goal.** When a trusted local lookup was sent but its outcome was lost, the owner can check
what happened to that recorded operation without running the lookup again. This is not a way
to retry a job, clear history or enter an outcome by hand.

**Entry points.** [`IndependentJobRunner.reconcile(job, signal?)`](../../packages/agents/src/independent.ts)
and the [reconciliation contract](../../packages/agents/src/reconciliation.ts):
`IndependentEvidenceSource`, the strict `freezeEvidence` validator, the shared
`isReconcilable` rule and `INDEPENDENT_RECONCILE_LIMITS.observeMs` (10 seconds). The host
supplies the optional source as `evidence` at `IndependentJobRunner.open`; the CLI receives it
as the optional [`TrustedJobHost.evidence`](../../apps/cli/src/ports.ts) and exposes
`jobs reconcile <job-id>` in [`OwnerJobs`](../../apps/cli/src/owner-jobs.ts) only when it is
present. `main.ts` supplies no host, so production has no reconciliation. User guide:
[checking an unknown job](../typescript-cli.md#checking-an-unknown-job-hosts-with-a-status-record-only);
library contract and runnable example:
[package guide](../../packages/agents/README.md#reconciling-an-unknown-outcome).

**Eligibility.** Only a retained terminal record whose dispatched effect was never observed:
`unknown`, or `cancelled`/`expired` with `unresolved`. Never an active claim, a job whose call
or transition is still open in this process, a known outcome, a record of another adapter or
version, expired metadata or a sealed store. The CLI applies the same `isReconcilable` rule
before asking, and the runner applies it again in the writer.

**State machine.** Explicit trusted request (owner typed `jobs reconcile`, fresh typed
`check`, final access/terminal/signal check) → in the writer after the retention sweep, select
and reserve at most one observation per operation, at most four in flight and within the
shared eight-callback ceiling → observe outside the writer with the caller's withdrawal
signal, `stop` and the 10-second deadline → only a definite answer continues → recheck access,
the disclosure revision and the signal → in the writer, sweep, require the same identity in
the same unresolved state, recheck immediately before the save, and commit one conditional
settlement. The settlement reuses the existing terminal representations: `succeeded` with no
text or result identity, or `failed` with the validated code, `unresolved: false`. IDs,
deadlines, retention and dedupe are unchanged; no checkpoint schema change. No inbox signal,
notice, result, approval, dispatch, voice activity or second writer.

**Invariants.** The runner builds the status request from its own immutable record (profile
digest, job, operation, fingerprint, adapter and version); the owner names only the job. The
answer must be exactly `{ operationId, adapter, version, status }` (plus `code` for failure)
naming that operation, adapter and version. Malformed, uncorrelated, late, thrown, missing or
`unknown` answers leave the job unknown; absence is never failure. Lock, revocation, private
mode, mute, `stop`, `quit`, ownership loss or a disclosure change during the check withdraw it
with nothing saved. A check that outlives its deadline keeps the operation reserved until the
source settles, so a second check reports `busy` instead of overlapping. A failed save poisons
the writer as before, and reopening shows the job still unknown. After confirmation an
identical retained request deduplicates to the new state; genuinely new work requires its own
approval. If cancellation occurs while registering the deadline, the runner skips the status
call. If unresolved metadata expires at the final save check, the runner discards the answer
and seals the store. Reconciliation cannot unseal it.

**Trade-offs.** A confirmed success shows `finished`, `no result kept`: the result text was
never received, and the schema has no field to distinguish it from deleted content, so the
list says `no result kept` for every finished job without a kept result. Any disclosure change
during the check (for example an unrelated job's cancellation) stops it rather than risk
settling under stale consent; the owner can type the command again. The confirmed message
uses the direct private output; if that write is withheld, the state is already saved and
`jobs status` shows it.

Extension point: a desktop host with a real status record implements `IndependentEvidenceSource`
for its fixed adapter and passes it with `TrustedJobHost`. A status record for another adapter,
user-entered outcomes, automatic or scheduled checks, retries, or unsealing an expired
identity each need a new decision.

## Offline worker double

**Goal.** Show how a worker that answers later, like an external worker, can complete one
approved job through the existing call-bound completion, after voice has closed, without a
second job engine. This is a trusted in-process double, not a worker process or integration.

**Entry points.** [`offlineWorkerAdapter`](../../packages/agents/src/worker-completion.ts),
`OfflineWorker`, `OfflineWorkItem`, `OfflineWorkerReply` and `OFFLINE_WORKER_REPLY_FIELDS`
from `@jarvis/agents`; the runnable
[example](../../packages/agents/examples/offline-worker.mjs). Contract and expected output:
[package guide](../../packages/agents/README.md#offline-worker-double). No CLI command or
production host uses it.

**Flow.** The runner claims the job durably, then `callbackAdapter` calls `begin` once and
this adapter calls `accept(item, reply)`. `item` is frozen: the adapter identity and version
captured when the adapter was built, the operation ID, the approved inputs, the result limit
and the call's signal. `reply` belongs to that call only. The first exact
`{ operationId, adapter, version, report }` naming this adapter, version and operation while
the call is open returns `true`. The report then goes through the existing `freezeReport`.
Settlement, retention, deduplication, notices and recovery are the runner's.

**Invariants.**

- A wrong adapter, version or operation, a reply crossed from another call, a missing or extra
  envelope field (such as a claimed permission or a tool) and any non-plain object return
  `false`. The call stays open, so these never consume it.
- A matching envelope with a malformed, progress-like, oversize (bytes, multibyte included)
  or control-character report settles once as `failed`, `invalid_result`, with no text.
- Duplicate, late and post-abort replies return `false`. A throwing or rejecting `accept`
  makes the job `unknown`. A rejection after a reply does not replace it.
- Resolving `accept`'s promise is not completion. The runner never waits for an
  uncooperative worker after cancellation, expiry, lock or `stop`.
- The adapter keeps no registry, store, timer or listener beyond the bridge's one abort
  listener per call. The reply uses the signal and completion function, not the work item.
- Text is untrusted data behind `readResult`. A lost reply leaves the job unresolved and blocks
  new jobs until `reconcile(job)` reads the worker's own status record through the existing
  `evidence` source. The work is never sent again and no text is returned. The example keeps
  its status record in memory.

**Trade-off.** A progress-like report from a matching worker settles as `failed`,
`invalid_result`, not as completion and not as a second report type. Keeping one report
validation was chosen over a progress protocol nobody consumes.

Extension point: a real external worker would supply its own transport, process or network
permission, authenticated exchange, durable status record and output bounds behind the same
`reply` rule and `evidence` source. Each needs a new decision. Check
[`independent-callback.ts`](../../packages/agents/src/independent-callback.ts) and the
reconciliation contract together when changing the reply rule.
## Executor-backed local tool

**Status.** Checked December 16, 2026, with synthetic evidence only. A trusted host can bind
one registered module tool of SDK capability kind `local` and give it to
`IndependentJobRunner` instead of a local adapter. The job is approved separately, outlives
voice, makes one call through the same executor that serves session tool calls, and keeps one
bounded result as inert data. The terminal owner proposes it when an injected trusted host
supplies the tool and its fixed inputs ([terminal owner jobs](#terminal-owner-jobs)); the
[offline tool example](../typescript-cli.md#offline-tool-example) shows a delayed synthetic
Urmia lookup that way. It consumes this interface unchanged. There is no production host,
module process or real forecast.

**Entry points.** [`ToolExecutor.bindIndependentTool`](../../packages/security/src/executor.ts)
and the binding contract in [`independent-tool.ts`](../../packages/security/src/independent-tool.ts):
`resolveLocalTool` is the one binding rule. The host can inspect the frozen definition or
close the binding, but cannot execute it directly. `IndependentJobRunner.open({ tool })`
attaches the original binding after acquiring the profile writer. The runner matches the
approved fingerprint, adapter, job and operation to the durable claim before dispatch.
[`agents/src/independent-tool.ts`](../../packages/agents/src/independent-tool.ts) maps the
outcome to a report. `IndependentIntent.tool` is the
immutable approval view. Guides:
[security](../../packages/security/README.md#independent-local-tool-binding) and
[agents, with a runnable offline example](../../packages/agents/README.md#executor-backed-local-tool).

**State machine.** Host binds (manifest parsed and engine-checked again, declaration on a
`stdio` server with a `local` capability, registration snapshot identical with limits no
higher than requested) → `start`: freeze the intent, reserve identity, executor validates
the canonical inputs and freezes a one-use proposal for this profile digest, job and
operation → approval outside storage sees `intent.tool` → durable version-1 claim → final
runner policy and clock check → consume the matching proposal before sampling the clock →
check binding, lock epoch, registration identity, job signal and remaining time → reserve
a shared slot, arm the timer and recheck authority and deadline → dispatch → settle once
against the claim through the existing writer. Remaining time is
bridged as milliseconds measured by the runner just before the call, then added to the
executor's monotonic clock. The tightest of call timeout, job deadline and proposal deadline
wins.

**Invariants.** A request supplies only the allowlisted string inputs. Tool, implementation,
limits and target come from the host's binding. Validation that would change the supplied
fields refuses instead of asking about different data. No session number, work ticket,
session grant or delegated grant is used or created, so `endSession` and voice sleep leave the
work running. A refusal before the call (`busy`, `closed`, `revoked`, `tool_changed`,
`expired`) ends the job `failed` and resolved, because nothing ran. After the call starts,
cancellation, timeout, lock, emergency stop or a malformed report leave it unresolved. The
runner's records are the only recovery authority, and the executor keeps no independent
unknowns. Restart never dispatches again. The module's `maxConcurrentCalls` is shared with
session calls, nothing is queued, and a slot is held until the implementation really settles.
Lock voids every earlier proposal. Emergency stop, `removeModule`, any re-`register` of the
tool and `close` retire the binding. Checkpoints keep their format: inputs and arguments are
never stored, and only the retained result text is kept.

**Decisions.** A seam inside the executor rather than a second executor, a per-job dispatcher
or a reused session grant, because the
[permission model](../security/permission-model.md) forbids transferring session grants. Only
capability kind `local` counts: a `read-private` tool can also target local. Arguments are
validated as canonical JSON text, the same form MCP registrations already accept. A
successful result becomes canonical JSON text, so the existing inbox, notice and read paths
apply unchanged.

Extension point: the terminal passes the host-built `tool` source through the trusted job
host and displays `intent.tool`; the CLI start refusals stay as they are. A real module tool
needs its stdio implementation behind the same `Dispatcher` contract.
`read-private`, `network` or `remote-effect` work, more than one tool per runner, automatic
retries or a persistent binding each need a new decision.

## Preferring a tool over reasoning

**Status.** Checked December 16, 2026, with synthetic evidence only. Library and offline
example. A trusted host that knows one registered read-only tool answers a request gets a
session tool job, even when a reasoning route is also configured. Reasoning is prepared only
after the host explicitly declares that no tool suffices. No command, conversation host or
provider event makes this choice yet, and Jarvis does not choose a tool from speech or model
text.

**Entry points.** [`prepareSessionJob`](../../packages/agents/src/job-routing.ts) returns a
`JobSpec` for the existing session `JobRunner`, built by the existing
[`toolJob`](../../packages/agents/src/tool-job.ts) or
[`modelJob`](../../packages/agents/src/model-job.ts), or a refusal. Guide and runnable example:
[agents](../../packages/agents/README.md#preferring-a-tool-over-reasoning).

**State machine.** Trusted choice → prepare one spec or refuse → `JobRunner.start` attaches it
to the current session and admits it once by key → the existing checks run at dispatch → one
outcome, cancellation or expiry. Choice `tool` is a tool call: the reasoning option is never
read. Choice `tool: "none"`: the reasoning option is read once and passed to `modelJob`.
Both options must come from the choice itself. A missing, inherited or nullish `tool` gives
`no_choice`. Unreadable choices and incomplete tool calls give `invalid_choice`. There is
no transition from a tool job to a model job.

**Invariants.** The tool call is copied at preparation: the tool reference and origins are
frozen and the raw argument text is kept as given, so later changes to the caller's objects
cannot retarget it. The executor alone validates registration, schema, grant, delegation,
module concurrency and unknown outcomes. A removed, denied, busy, stale, failed, unknown or
timed-out tool call stays that job's outcome and never unlocks reasoning. Reasoning needs a
reasoning-role destination, consent for exactly it, a valid bounded task and a real
`ModelBudget`. The host passes the same budget instance to every job in the scope the person
chose, for example one session. The call is charged synchronously at handoff and never
refunded, so two jobs prepared against the last call cannot both reach the worker. Refusals
before handoff cost nothing. Active jobs, outstanding callbacks, deadlines, work tickets and
registrations keep the runner's and executor's existing bounds (`JOB_LIMITS`, module
`maxConcurrentCalls`, `SESSION_BOUNDS.workMs`, 1,024 registered tools). The budget counts
handoffs and reply bytes only; it is not a price, token count or provider charge.
Progress and outcome deliveries run inside the same execution marker as job callbacks, so
neither a sink nor work it schedules can start a job on any session runner; callers outside
a delivery are unaffected.

**Decisions.** One function over the two existing job builders instead of a dispatcher,
matcher or registry: the varying input today is one trusted caller's exact candidate, and the
offline example is the first caller. Preparation copies only the chosen inputs. The optional
origins list is limited to one to eight entries, matching the [SDK manifest](../../packages/sdk/src/manifest.ts).
It adds no I/O, timer or registry. The runner and executor still enforce limits and grants.

**Scoped agent delegation (19 December 2026).** `ModelTask.scope` may carry an explicit
normalized absolute `workspace` (no trailing separator, controls or `..`) and 1–16 unique
`allowedOperations` ids. Validation is strict with no ambient or inherited scope; the frozen
scope reaches only the configured worker in `ModelRequest.scope`. `scopeAllows(scope,
operation, targetPath?)` provides the lexical operation allowlist and workspace containment
boundary for the adapter; the real worker must enforce it at its own filesystem/process
boundary. A disposable local peer verified exact destination/provider/model preservation,
scope/context/instruction bounds, one charged handoff, progress stage, cancellation aborting
the worker signal, thrown-peer failure, exhausted budget and 12 refusal/malformed-scope cases.
No real paid agent or external route was used. Production CLI selection of a configured
supported agent remains unexposed.

Extension point: a conversation host maps an allowed provider tool call, or its own decision,
to `SessionJobChoice` and passes the session's shared budget. Choosing a tool automatically,
falling back after a failed tool, paid independent work or currency limits each need a new
decision. Selecting a configured agent route/objective/workspace/operations through a
trusted CLI or desktop owner is the next consumer of `ModelTask.scope`; do not add a second
job runner or bypass consent/budget.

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

**Settlement precedence.** The runner accepts a validated report only after its final policy,
clock, ownership and live-job checks. A lock, stop, cancellation or expiry before acceptance
discards the late report and leaves a dispatched operation `unresolved`. After acceptance,
cancellation returns `false` and expiry cannot replace the outcome. A lock cuts off access
and inbox notifications immediately, but the runner finishes the queued or in-progress save.
Reopening never offers a notice automatically. Retention and deletion still apply.
Details: [package guide](../../packages/agents/README.md#independent-local-jobs).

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
reentrant changes during the final sample or storage wait. The terminal owner observes
conversation and question changes. The embedding host must report changes to its own facts.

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
blocks all new jobs. This deliberately sacrifices availability: reconciliation cannot check an
identity that no longer exists, and there is no reset or retry method. Deletion never authorizes a retry.

Restart preserves known terminal results within retention, changes unfinished claims to
`unknown` and never dispatches or restores approval. A new request ID cannot bypass unresolved
protection. Failed or uncertain saves poison the writer, even after a successful rename.
Corrupt/unsafe/oversized storage is an error, never an empty history. A running job's monotonic
deadline cannot extend on wall-clock rollback; reopening below persisted time is refused.

Bounds: four active reservations, eight unsettled callbacks including abandoned approvals/work,
32 retained records/reservations, one operation per job, a 60-second default timeout (the approved
Timer separately budgets the countdown plus bounded overhead), 16 input
fields, 4 KiB input JSON, 4 KiB UTF-8 result text, 256 KiB checkpoint, up to 24 hours plus one minute of content retention,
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
| Optional memory | Proposed → reviewed and saved → edited, expired or forgotten. | Reviewed notes are separate from opt-in conversation archiving. Private sessions bypass retrieval, drafts and writes. |

For durable work, require explicit retention choices before accepting the job. The current local library stores the minimum format above; it stores no inputs or reusable grant reference. Future external adapters must freeze their additional approved identities without retaining credentials or conversation content. If retention is declined, refuse independent execution; a host may separately offer session-bound work through the existing runner.

Claim work atomically, call the tool outside the transaction, then settle once against the expected version. After a restart, recover known terminal states and reconcile in-flight operations without repeating an uncertain effect. Recheck the [permission model](../security/permission-model.md) at dispatch and delivery. Revocation stops further action. Emergency stop cancels independent work too. A checkpoint is not a reusable grant.

## Weather example and delivery policy

1. “Hey Jarvis, check the weather.” Resolve missing place or date. Prefer one authorized, read-only tool over a reasoning agent when the tool suffices ([session job preference](#preferring-a-tool-over-reasoning)). A module declares capabilities through the [SDK manifest](../../packages/sdk/src/manifest.ts). The existing executor validates the call. Core contains no weather or provider-specific branches.
2. For a slow lookup, confirm whether it may continue independently. A spoken request does not replace trusted approval. Acknowledge the job, then release hosted voice unless conversation continues. Include separate costs for any paid job. The job reports status locally, not by streaming progress to a voice model.
3. If the originating conversation is still active, wait for a natural pause. Never interrupt the user or overwrite an answer. For a different session, require a fresh delivery decision before sharing any content. A tool result is untrusted data, not an instruction.
4. While asleep, default to the inbox. With explicit notification consent, an unlocked and unmuted device may play a local cue or say “Your report is ready” using offline speech. Do not read private details aloud by default. If offline speech is unavailable, keep the inbox entry. Do not open the microphone or a hosted connection to announce a result. Suppress self-triggering wakes. The user can say “Hey Jarvis” to ask for details.
5. “What happened to my weather report?” Search permitted jobs by profile, topic and time. Ask which one if several match. Return the recorded state and freshness, not a new lookup. If the result has expired, say so and ask before rerunning.

## Yesterday is a separate question

“What did we do yesterday?” uses the user's local calendar day, not the last 24 hours. List authorized job titles and opted-in, reviewed summaries with their sources. Distinguish completed from pending work. If nothing was saved, say “I have no saved history for yesterday.” Never infer that nothing happened. Follow the [memory design](../architecture/memory.md) for Markdown ownership, derived search, deletion and retrieval limits. Sending excerpts to a hosted model requires permission for that destination.

## Verification

### Production owner synthetic journey

PASS for the exercised software paths on Linux x64 and Node 22.22.3, December 17, 2026.
Build the CLI, install the independently reviewed Timer artifact through the real module
commands in a disposable profile, enable it and approve its exact capability. Remove the
source artifact, then drive the compiled owner in real 40- and 100-column PTYs. For private
reproduction, substitute only remote signaling/peer transport, lock-helper observation frames
and PCM media pipes at the existing trusted ports. Keep the actual module store, source
verification, ModuleLauncher, sandbox, MCP protocol, executor, runner and checkpoint writer.
Never aim this synthetic reproduction at a live bus, account or audio device.

Observed one typed Timer without credential reads, provider connection, capture or alert.
A split 30-second completed speech turn with a matching delegation opened no premature
question. Separate discovery, exact countdown and alert choices led to one sandbox dispatch,
one exact elapsed receipt and one saved result after voice closed. One generic notice and
one accepted cue attempt followed, with no second connection or replay. Explicit read worked;
after restart and module removal, source-free history read and delete launched no module.

Delaying the paste-mode write callback by 120 ms after a successful write used to suppress
the next private prompt. With the bounded wait, two consecutive Timers completed under
one owner with a history check between them. Lock during the wait and a callback delayed
by 1.4 seconds each produced no code and no dispatch. The terminal returned to normal input.

The PTYs rejected bare words, wrong and replayed codes, pretyped and queued answers,
fragmented marked multiline paste and a failed optional alert answer. Read-only usage
re-prompted after draining input. Stop, mute, quit, signal, EOF, lock and the actual absolute
timeout withdrew pending choices and restored bracketed paste. Refused and partial direct
output could not grant permission. A delayed approval for 45 seconds refused when the
remaining absolute budget was too short.

Disabled, unapproved and changed installations, stale lock observations and unavailable
sandbox refused. A different artifact installed and approved through the real module CLI
failed the reviewed pin before sandbox launch. A file changed after discovery also failed
the final source re-verification before dispatch. A supported Spanish request used English approval and confirmed only after
saved success. Negation and speech-only yes did not dispatch. Lock, cancellation and quit
after correlated start cancelled once without a cue or false success. Malformed and lost
elapsed receipts never confirmed or retried; a duplicated receipt produced one saved result
and one cue attempt. An unsafe speaking pause withheld delivery until the explicitly allowed
offline pause. Lock after saved success withheld read/delete; a fresh unlock allowed explicit
source-free topic/day/status/read/delete. Each journey drained sandbox and observer processes
and removed its disposable roots. The original injected weather example retained bare-word
approval, one dispatch and clean shutdown.

Serial package `check` and `typecheck` commands passed for CLI, agents, conversation, security
and modules, followed by CLI build and the existing offline routing and worker examples.
No repository test cases were added. Boundary and concurrency regression coverage remains
for the reviewed test phase. Physical desktop compatibility, provider speech and billing,
audibility, power-loss durability and release installation remain NOT VERIFIED. The following
earlier library evidence retains its original scope.

### Earlier library evidence

**PASS, source-free history journeys, December 17, 2026:** compiled public entries and
disposable synthetic profiles exercised the following sequence. Save one successful result
through a genuine injected producer, stop it, open `openInbox` with just owner, path and
policy, inspect metadata and explicitly read the same untrusted result. One dispatch and
one approval remained one; no notice or new work occurred. Delete the content, reopen a real
runner and repeat the original request. It deduplicated to `succeeded` without content or
another approval. The runtime facade had exactly five methods and no runner prototype.
A real `ToolExecutor` binding also executed one synthetic local tool, detached on stop and
reattached to a normal runner. Closing that binding refused normal opening while history
remained readable without it. No module process or external destination ran.

Wrong owner/path and a second writer in both orders refused. Missing, false, malformed and
throwing policy, authorization loss while opening, clock rollback and invalid wall time
refused. Invalidation, lock and ownership release during reads or queued deletion withheld
private output and left content intact. A policy denial at the final save check made no
deletion. An existing runner still cancelled a live job on deletion and discarded its late
answer. Repeated stop left no retention timers.

Synthetic stored interrupted job and notice claims recovered to `unknown` and `uncertain`
without dispatch or notice replay. Content expiry kept success, metadata expiry removed the
entries and sealed unresolved protection. Lookup at 1 and 32 records took 4 policy samples
and made no checkpoint replacement in either case. A 33rd record, corrupt JSON, unsafe mode
and symlink destination refused. Fresh authorized opening after failures succeeded. All
disposable profiles were removed; no tracked timer or unhandled rejection remained.

Reproduce through the public package entries with an authentic disposable profile owner,
one synthetic successful producer and the sequence above. Run agents and CLI `check` and
`typecheck` serially, then the documented [offline worker example](../../packages/agents/README.md#offline-worker-double)
to check the original lifecycle. These scoped checks passed. No repository test cases were
added. Independent review, integration, the final test phase and physical acceptance remain
separate gates. No live account, provider, device or real profile was used.

**PASS, synthetic offline worker journeys (December 16, 2026):** compiled public entries,
disposable profiles under short temporary directories, blocked fetch calls and in-process
worker doubles only.

- [Example](../../packages/agents/examples/offline-worker.mjs) as documented: the declined
  approval made 0 work items. The approved `{"topic":"atlas"}` arrived unchanged as
  `synthetic.worker@v1`, and the conversation stopped at 300 ms while the reply was held.
  Replies returned `false` (wrong version), `true` and `false` (duplicate). One untrusted
  explicit read showed the first, action-like text, and nothing acted on it. A restart kept
  the job `succeeded` and deduplicated the repeat. The lost reply expired unresolved. After a
  restart, a new request was refused with `reconcile_required` and the repeat was
  deduplicated. `reconcile` returned `succeeded` with no result and 0 inbox signals. Totals:
  3 approvals (1 declined), 2 work items, 1 status check, 3 runner opens, conversation
  opened 1 and closed 1, 1 inbox signal. Cleanup: 0 timers, 0 listeners, profile removed.
- Library cases: a resolved `accept` left the job `claimed`, and the item was frozen with
  exactly five fields. With two operations on two runners, wrong worker, version and
  operation and replies crossed in both directions all returned `false`, and both calls
  stayed open. Then the first valid reply won (text `A first`, and `failed` `not_found` with
  no result), and duplicates were refused.
- Ten malformed envelopes (missing field, `permission`, `tool`, getter, throwing proxy, class
  instance, null prototype, null, string, numeric operation) did not consume the call. Seven
  malformed reports (extra `permission`, `progress`, `started`, control characters, a
  non-string, 258-byte multibyte text, a bad code) settled `failed` `invalid_result` with no
  text. Exactly 256 multibyte bytes succeeded.
- A thrown or rejected `accept` gave `unknown`, unresolved. A rejection after a reply kept the
  reply. Cancel, timeout (about 0.3 s), `stop("locked")` and `stop("shutdown")` with an
  uncooperative worker aborted its signal within 4 ms (except timeout). Late replies were
  refused, no text was kept, and new work was blocked with `reconcile_required`.
- Lost reply then reopen: wrong operation, wrong version, an unknown status word and a success
  carrying text gave `unavailable`, and `unknown` gave `unknown`. The job stayed unresolved.
  Matching evidence saved `succeeded` once, and a second check was `ineligible`. There was no
  text, no notice, 1 work item, 1 approval and 6 status checks.
- Every case: 0 abort listeners left, 0 unhandled rejections. The earlier callback and
  reconciliation drivers passed again on this change.
**PASS, synthetic terminal tool journeys (December 16, 2026):** the compiled CLI in real
pseudo-terminals with an injected trusted host whose source is the
[offline tool example](../typescript-cli.md#offline-tool-example)'s `synthetic.weather`
binding and fixed Urmia inputs, a fake microphone, speaker and voice provider, the network
disabled in-process and a new temporary profile per run. No module process, account or
provider was used.

- Two otherwise identical `jarvis run --idle-seconds 10` runs, one with `jobs submit` and
  `approve` and one without: both closed 10.0 seconds after connecting, with 1 accepted start,
  1 connection, 1 close, 1 microphone and 1 speaker open, 10.0 connected seconds and no
  network use. The tool run showed `Inputs, exactly as the tool receives them:
  {"city":"Urmia","date":"2026-12-16","units":"celsius"}` and never claimed no inputs. The
  source received one call with exactly that text. Its answer arrived twice, 5 and 6 seconds
  after idle close. Nothing about it was printed until `jobs status` showed `finished` and
  `jobs read` plus `show` printed the result once. Restarting the same profile showed the
  finished job with no call, connection or notice.
- The documented example itself, through the real microphone and connection questions: one
  call at approval, answers at about 20 and 21 seconds, idle close at 10 seconds, one result
  read explicitly, no abort, and the temporary profile removed.
- With no host, `help` lists no jobs, `jobs submit` is unavailable and the saved conversation
  consent still connects. The original empty adapter still says `no inputs` and receives
  `{}`.
- Zero calls for each refusal: both sources, a missing, extra or non-string input, a throwing
  getter (invalid source, before storage), a copied binding (refused at attachment); inputs the module validator
  rejects and a bidirectional-override city (`start` refuses as invalid); a 1,100-character
  city (refused before the question as not showable exactly); a newline shown escaped as
  canonical JSON and then declined; `no`, a blank answer, mute and a lock during the question;
  an unanswered question after 60 seconds; and a module removed after the runner opened
  (refused as not permitted).
- With the optional notice opted in during a conversation, one generic line appeared at the
  next pause and the result text only on `jobs read`.
- During the 20-second delay, `jobs cancel`, a lock reported to both host and executor, and
  `quit` each aborted the call. No result text appeared, the job stayed `outcome unknown`, and
  a restart made no call and refused new jobs until reconciliation. Typing `stop` ended only
  the conversation; that job finished once.
- The accepted library cases still pass against this build: seven runner approval modes and
  the delayed Urmia restart journey.

**PASS, synthetic executor-backed tool journeys (December 16, 2026):** compiled security,
agents, core and configuration packages from the worktree, an offline `SessionEngine`,
disposable owners and profiles under `/tmp`, a synthetic manifest and a synthetic in-process
implementation. No module process, network, account or provider was used.

- Urmia, `2026-12-16`, `celsius`: before approval, the intent carried the frozen tool view
  and the arguments `{"city":"Urmia","date":"2026-12-16","units":"celsius"}`. The same
  executor ran a session tool job. Voice ended before the delayed answer: the session call
  aborted and was listed unresolved (no arguments in its summary), while the independent
  call continued. One dispatch, identical arguments at approval and at the source, one
  result, one explicit read after restart. Duplicates before, after and across restart
  deduplicated: 1 approval, voice 1 start, 1 close, 1 session progress, 0 outcomes. The
  checkpoint schema was unchanged and stored no inputs.
- Zero source calls for each refusal. Binding refusals: missing or removed tool, registered
  version differs, extra field or manifest version 2, incompatible engine, wrong module or
  tool, higher registered limits, changed capability text, `read-private` with a local
  target, `network`, `remote-effect`, `http` server, no implementation, locked, second live
  binding. `start` refused extra, missing, malformed, non-string or 4097-byte inputs and a
  validator that lowercased the city. Also refused or withdrawn: denied approval,
  cancellation and expiry during approval, policy withdrawal at the check after the claim,
  registration replacement, `close` and executor lock during approval (failed `closed` or
  `revoked`), and a changed request with the same request ID (conflict). Caller mutation
  after `start` changed nothing. A proposal cannot be reused or moved to another job,
  profile or handle. The session grant requirement is unchanged with and without a grant. A
  separate profile read nothing.
- With `maxConcurrentCalls: 1`, a session call holding the slot made the independent job fail
  `busy` without a call; after release, a fresh job ran. The reverse refused the session call
  `busy`. Cancelling in flight aborted the source signal; the late completion added no result
  and the job stayed unresolved. A source that ignored abort became `unknown` after the
  1-second timeout (about 1.01 s) and held the slot until it settled; reopening showed it
  unknown, refused new requests with `reconcile_required` and made no second call. Abort with
  rejection, throwing and rejecting sources and a malformed report left the job unresolved.
  Oversized, non-JSON and bidirectional-override results failed without text. Executor lock,
  `stop("locked")` and emergency stop aborted the source; a retired binding could not reopen.
  Session grant revocation and `endSession` did not touch the independent call, and session
  reconciliation still worked. No timers remained after cleanup.
- During timer setup, cancellation, immediate timeout and a deadline that elapsed before
  setup returned each produced zero calls. A timer setup error left the slot available for
  the next call. A second attempt from the clock callback ran the operation only once.

**PASS, synthetic reconciliation journeys (December 16, 2026):** the compiled `runCli` in
disposable PTYs, with offline voice and provider doubles and a trusted host whose adapter is
the compiled `callbackAdapter` and whose synthetic status record answers on command:

- A job was approved and sent during a conversation, then the process was killed before any
  answer, leaving a durable `claimed` record. After restart it was listed `outcome unknown`,
  and `jobs submit` was refused with the reconcile guidance and no approval question.
  `jobs reconcile` with a `check` answer and a confirming record saved `finished`, `no result
  kept`; the stored record had no text, result identity, notice or failure. Restart and
  reopen: 0 dispatches, 0 connections, 1 status check, 0 `interact`. A second reconcile was
  refused as already known. After reopening, `jobs submit` asked for a fresh approval.
- Cancelled after dispatch, then confirmed failed: `failed (not_found)`, one dispatch, one check.
- Without a status record, `jobs help` omits reconcile, the command explains it, and a
  blocked submit says this Jarvis cannot check it. Without a host, the command is refused
  before storage. Usage, malformed IDs and missing jobs are refused without a check.
- One process: `unknown`, an uncorrelated operation, a success carrying text and a throwing
  record each left the job unknown. A declined answer, and a lock or `mute` while the
  question was open, made no check. A lock or `mute` during the check stopped it; the late
  answer saved nothing. A record that did not answer ended after 10.0 seconds; checking
  again while it was still open reported `busy`. Another `jobs` command during a check was
  refused. The final confirmation saved once: 8 checks, each aborted afterwards, 1 dispatch.
- `quit` during a check aborted it and exited in about 0.1 s; reopening still showed unknown.

The compiled library with a disposable profile per case covered expired after dispatch,
an active claim (no check), 13 malformed or uncorrelated answers, a deadline with a late
answer, a withdrawn signal (listener removed), two simultaneous checks (one `succeeded`, one
`busy`, one observation), revocation, disclosure invalidation, `stop` and reentrant calls from
the record, another adapter version, metadata expiry before and during a check (`sealed`, no
resurrection), a failed save (writer poisoned, checkpoint bytes unchanged, still unknown after
reopen), 31 kept results plus one unknown at the 32-record limit (32 records, the other 31
byte-identical, 25,546 bytes) and a second writer refused while a check was open. The
package example prints one run and a `succeeded` record with no result. The earlier
callback, notice, owner confirmation, boundary and wake replays passed again on this checkout.

**PASS, synthetic notice journeys (December 16, 2026):** the compiled `runCli` in
disposable PTYs with offline voice/provider doubles and a trusted host whose adapter is the
compiled `callbackAdapter`:

- The same scripted conversation with and without a delayed callback: 1 connection and 1
  close each, 1 capture, 0 `interact`, 0 network, idle close 10.0 s after the answer drained
  in both. With the job: 1 dispatch, completions with changed text and a wrong operation
  accepted once, 1 generic notice at the first pause, and `jobs read` showed only the first
  text. Connected time differed only by the typed approval before the scripted turn.
- One conversation, completion before and after the waiting indication, during user speech,
  during playback, after a cancelled wait and during a `jobs read` question: no notice until
  the answered turn drained or the question closed, then exactly one. Two pending results gave
  two lines at one pause and no more. A terminal that did not drain showed nothing until the
  next opportunity. Without opt-in nothing appeared; opting in later showed it once. Mute
  then unmute kept it private until the offline choice turned on. Lock then unlock: no
  automatic notice for the restored result. No result text was printed without `jobs read`.
- Ending the conversation before completion kept the result private without the offline
  choice; a restart with the choice showed nothing and dispatched nothing. With the offline
  choice one notice appeared at rest and never again after restart. A replacement
  conversation received nothing; only rest with the offline choice did. Completion during the
  idle check-in waited until the idle close. Quit with an open call aborted it once and exited
  in about 0.1 s. A host without notice choices never sampled them.
- The compiled library with `callbackAdapter`: duplicate and changed completions, a wrong
  operation, a malformed report (`failed`, `invalid_result`), a missing callback (`expired`,
  unresolved), cancellation, a throwing lookup (`unknown`) and shutdown. Each produced at most
  one outcome, no extra dispatch, and left no abort listener.
- `pause()` with an injected clock distinguished every state above. The earlier
  notice-boundary observation reproduced byte for byte, so the waiting display, check-in
  timing and status values are unchanged.
- Separate compiled owner checks withheld the notice when the host replaced, removed or
  could not read its choices. Unchanged permission produced one notice. A rejected startup
  promise left one dispatch with an unknown outcome and no notice. Rejection after a
  completion or abort did not replace the first outcome or leave a listener attached.

**PASS, synthetic settlement and delivery precedence (December 17, 2026):** compiled package
entries, disposable profiles under short temporary directories, blocked fetch calls, and a
disposable driver-only hold on checkpoint file sync; the runner itself was not changed for
testing. Earlier, a lock or stop about 1 ms after a successful report recorded the dispatched
job as `cancelled`, not unresolved, and dropped its result, and an outcome sink could start a
job on another session runner or from a continuation it scheduled. Before the repair the
same drivers showed this, with locks at 0 and 1 ms losing the result and 9 nested outcome
starts admitted. After it:

- A lock 0, 1, 2, 3, 5 and 8 ms after a successful report left every job `succeeded` with
  its result after reopen.
- Lock or shutdown while the accepted save was held: `stop` waited for that save. After
  reopen the job was `succeeded` with the original text, 1 dispatch, 0 inbox signals and no
  redispatch. The same held while the transition was queued behind another job's held
  deletion, which still removed that job's content.
- During a held save, `cancel` returned `false`, a passed deadline and a second or third
  completion (returning `false`) changed nothing, and the original text survived. A later
  `delete` returned `true` and removed the content. Content retention that ended during the
  hold withheld the text.
- A lock before approval made 0 dispatches. A lock inside report validation or a policy
  revocation before the final check left the job `cancelled`, unresolved, with no text or
  signal. A lock during a call that ignored abort finished in about 1 ms, the late success
  was discarded and a new request got `reconcile_required`. A synthetic sync failure poisoned
  the writer and reopened as `unknown`, unresolved. A second writer was refused with
  `ownership`, and releasing ownership during a call reopened as `unknown`, unresolved.
- Two attached session runners: 20 starts from the first progress and outcome deliveries, on
  the same and the other runner, synchronously, on a microtask, in a promise continuation,
  after an await and on a timer, were all refused `reentrant` with 0 nested work. Callers
  outside delivery started on both runners. A truthy non-`true` answer was `rejected` with
  one take, literal `true` was `accepted`, a throwing sink counted 1 fault, session end
  forgot the result, progress stayed bounded at 16 in order, and a start from a job callback
  stayed `reentrant`. Both package examples printed their documented results.

Crash durability between save steps, a production lock monitor and live hosts are NOT VERIFIED.

**PASS, synthetic terminal owner journeys:** the compiled `runCli` in a disposable
PTY with offline voice/provider doubles and an injected trusted host covered the following:

- Approved one job during a conversation, then voice slept. Two completions resolved one result.
  Two explicit reads and a reopen showed it with one dispatch, one connection and close, no
  `interact` and no automatic text.
- Today, yesterday, ISO-day, topic, mixed-case, ambiguous and malformed lookups.
- Denial, approval text pasted before the barrier, `usage`, overlong input and `jobs` during a
  job question, and stop withdrawal.
- Deletion, cancellation after dispatch (unknown, late result rejected, new jobs blocked) and a
  restart with expired content and no dispatch. Another profile saw nothing.
- Loss of host availability during a delete question left the result intact. When mute or
  stop ran after the answer but before deletion began, a fresh read still showed the result.
  A new delete confirmation removed it. Mute also withdrew pending approvals, reads and
  cancellations without stopping work that had already started.
- Lock then unlock, mute or a busy terminal at the output point withheld data. Locked,
  unobservable and invalid hosts refused without storage. A lock during opening released the
  lease for a later reopen.
- Redirect stdout or pause PTY output before `jobs submit`, then type `approve`. Neither
  run showed a proposal, dispatched an operation or created a checkpoint. Advancing time
  past retention during output preparation withheld the stale job list. Emergency stop
  prevented reopening even when the host was already locked and no runner had opened.
- Triggering a wake while a job question was open withdrew it. Denying microphone access
  left the single start available, with no job or connection. Only `process` and `always`
  rearmed. Idle closure stayed at 10 seconds with work running.
- Without a host, `help` omitted jobs and refusals were explicit. Voice still worked and no
  checkpoint was created.

The original consent replay exited 0 with both questions preserved for `jobs`, `usage`, an
exact job ID, mixed case and spacing, an unknown subcommand and uppercase `JOBS`, with zero
adapter operations and no saved permission. At the accepted base, `jobs` exited 1.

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

**NOT VERIFIED:** a real lock monitor or any production job host or status record, partial writes on a full terminal
(including a withheld reconcile confirmation),
an `uncertain` notice produced through the terminal sink (covered only by the library journeys),
forced OS termination at other boundaries,
physical devices, live providers, cross-platform or alternate-runtime-root coordination,
power-loss durability, production notifications, private speech, memory recall and performance targets
across 30 attempts. M5 has focused offline evidence; it is not a complete M5/M7/M11 release gate.
For the executor-backed tool, a real module process or stdio implementation, a host that
observes a real lock, the terminal proposal on narrow or non-UTF-8 terminals and OS
termination between the durable claim and the executor call are also NOT VERIFIED.
For the offline worker double, a real external worker, worker process, transport, callback
credential, network permission, durable worker status record and OS termination while a reply
is held are NOT VERIFIED.

**PASS, synthetic session tool preference (December 16, 2026):** compiled public entries, a
real `SessionEngine` with offline voice ports, `JobRunner`, `ToolExecutor` and
`ConsentPolicy`, one synthetic local tool, a synthetic reasoning worker, blocked fetch calls.

- [Example](../../packages/agents/examples/offline-routing.mjs) as documented: with a tool and
  a reasoning route both offered, the tool ran once with `{"topic":"tides"}`. Changing the
  caller's tool object after preparation did not retarget it, and the repeated key was
  deduplicated. The reasoning option was read 0 times, with 0 worker calls and 1 call left.
  After an explicit `"none"`, one reasoning job sent only the one excerpt it was given,
  leaving 0 calls; the next request was refused `budget_exhausted`. Cleanup: 0 active jobs, 0
  callbacks, 0 timers, 0 unresolved operations; conversation opened 1 and closed 1.
- Tool path, every case with 0 reasoning reads, 0 consent checks, 0 charges and 0 handoffs:
  a removed registration and a revoked grant failed `grant_invalid` with 0 tool calls.
  Malformed arguments failed `invalid_arguments` and an unknown tool `unknown_tool`, also
  with 0 tool calls. A throwing implementation left `unknown` with 1 unresolved operation, and
  the next call of that tool failed `reconcile_required` without a second call. There were 3
  delegations for the 3 jobs that reached delegation and 0 new session grants. An absent choice,
  an object without `tool` and `tool: null` refused `no_choice`. `"None"`, a call without
  `parentGrant` and string origins refused `invalid_choice`. None of these read reasoning.
  An inherited `"none"` did not select a model. Unreadable choices, routes and arguments
  returned refusals without throwing. Eight origins fit the snapshot; nine were refused.
- Reasoning path with a shared one-call budget: a missing option or route and a budget that is
  not a `ModelBudget` refused `model_unavailable`. A voice role, missing consent and an empty
  instruction refused with their `modelJob` codes. Consent withdrawn after preparation failed
  `consent_required` at run, and a job cancelled before its callback stayed `cancelled`, both
  with 0 handoffs and 1 call left. Two jobs prepared against the last call and started
  together gave exactly one handoff, `succeeded`, and one `budget_exhausted`, leaving 0. An
  oversized reply became `omitted` (`too_large`) and was charged. A throwing worker failed
  `threw` with no refund or retry. A reply after the 40 ms deadline was `expired`, counted as 1
  late report, not refunded and not retried.
- Existing controls through this path: with `maxConcurrentCalls: 1`, a second call during a
  held one failed `busy` with no queue or model work, and the held call succeeded once. Four
  held reasoning jobs filled `JOB_LIMITS.maxActive`, and a fifth was refused `capacity` before
  any charge. Ending the session with them outstanding delivered nothing, forgot the jobs and
  left 0 callbacks. A tool call held past a 50 ms job deadline ended `expired` or `unknown` (the
  runner and executor timers share that deadline; both were observed in three runs). It had 1
  call, 1 unresolved operation and 0 timers. A cancelled held call delivered `cancelled` once
  and released its timer. A disposable executor refused an invalid limit, accepted 1,024 of
  1,100 registrations and accepted the tool again after `removeModule`. The routing never
  registers or grants. The [offline worker example](../../packages/agents/examples/offline-worker.mjs)
  still produced its documented output.

For session tool preference, a real provider tool call, a production conversation host
making the choice, a real reasoning provider, actual provider charges or token billing,
physical speech and a production module process are NOT VERIFIED.
No repository test cases were added. Boundary/concurrency evidence goes to the later reviewed
test phase; integration and the final full-suite gate remain coordinator-owned.

## Unsupported operations

The terminal owner consumes `start`, `lookup`, `readResult`, `cancel`, `delete` and `stop`
with the existing owner lease, plus `onInboxReady` and `offerNotice` for opt-in generic
notices and `reconcile` when the host has a status record. It never infers an OS unlock
decision or an opt-in. The following remain
unsupported: physical lock-observer qualification, spoken or detailed result
announcements, automatic microphone or provider
activation, arbitrary tool inputs or selection, simultaneous production sources, external
worker or model adapters, persistent grants, tool work beyond the reviewed Timer or one
injected host-bound `local` capability,
reconciliation without a host status record, reset or retry of unknown work, unsealing an
expired identity, memory archive and history search. Normal
conversation needs no checkpoint and keeps its lifecycle.

## Local module service update (19 December 2026)

Current production Timer wiring uses the module-authoritative Timer 0.3.0 service through `ReviewedModuleBroker`, not the old one-call blocking elapsed job. `TimerOwner` now parses structured `start/status/cancel/list` intents (with optional titles/targets and bounded clarifications), reads status/list/events from the module, acknowledges events after one local cue attempt and reconciles after reconnect. Jarvis-owned pending timers are cancelled on lock/quit/withdrawal/shutdown through the broker's cleanup path; standalone Timer state is never touched. New module-service actions are not written into legacy `jobs` history; prior history remains readable. Provider assistant output is gated on local action turns, and status sharing stays limited to opted-in current state/remaining time (no titles/IDs). Reports in this historical record about the old discovery/approval/claim sequence describe the retained legacy single-tool path; see [local module service](local-module-service.md) for the shipped Timer 0.3.0 client and synthetic evidence.
