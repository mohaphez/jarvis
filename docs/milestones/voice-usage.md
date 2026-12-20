# Voice usage and run limits

M3, implemented with synthetic verification on 2026-12-15. An owner may limit accepted
voice starts and shorten each session's absolute deadline. Both choices last for one run.
Usage shows local observations only. Provider billing, physical capture and live service
behavior remain NOT VERIFIED.

A [Timer completion start](voice-actions.md#timer-voice-announcements) uses the same
host allowance as a manual or wake start. With `--max-starts 1` a synthetic first
call exhausted the allowance and the alarm stayed local. Active-session commentary
does not consume another start. No monetary ceiling is implied.

## Entry points and ownership

The [CLI](../../apps/cli/src/cli.ts) accepts `run --max-starts 1..10000` and
`--max-session-seconds 60..900`. Defaults remain uncapped starts and the profile's maximum.
The [owner](../../apps/cli/src/owner.ts) caps idle to the shorter profile before checking the
effective limits and refuses invalid limits before voice creation. Startup shows the three
limits on one line. The full breakdown is available on request with `usage`.
The [core usage module](../../packages/core/src/usage.ts) owns the option ranges and effective
limits, reusing [`SESSION_LIMITS`](../../packages/configuration/src/profile.ts). Runtime choices
never lengthen the profile deadline, weaken quiet expiry or change a saved profile.

The [engine](../../packages/core/src/engine.ts) owns the state machine. An available start
passes preconditions and releases wake, then synchronously claims one slot before exposing
`connecting` or asking hosted consent. A claim is permanently consumed for this engine
lifetime. Hosted denial, failure, timeout, cancellation and mute never refund it. A local
microphone denial before engine start uses none. Busy, unavailable or reentrantly interrupted
preconditions use none. Every explicit and wake start uses this rule. No automatic retry runs.
Claimed ownership also blocks nested starts while either injected deadline is being
registered. Each returned timer is adopted only while that same session is current;
cancellation during registration retires orphan handles and skips stale connection events.

At exhaustion, further starts and wake arming refuse. The last allowed session still has
its full effective deadline. Invalidation clears armed state before end callbacks. Unmute
preserves the exhausted allowance; saved permissions remain unchanged. See the
[permission model](../security/permission-model.md).

## Usage and retention

`SessionEngine.usage()` and [ConversationHost.usage()](../../packages/conversation/src/host.ts)
return accepted starts used, limit/remaining or `null` for uncapped, effective maximum and
idle seconds, cumulative connected milliseconds including live time, and latest completed
closure evidence. The existing session clock starts on provider `started`. Invalidation adds
that duration once before callbacks, so delayed closure, repeated stop and stale events
cannot add setup, teardown or duplicate time.
Before sampling the injected clock, the engine binds one shared end completion to the
specific session and makes its media, events and work non-current. Reentrant stop, mute or
disarm shares that completion. The session is tallied, released, closed and reported once.
A later generation can still start from the normal resting-state callback.
The engine owns one immutable latest closure. Status reads that same object without
sampling the live clock, and the host forwards the existing ended event and cue decisions.

Terminal `usage` and `jarvis usage` share the strict [local contract](../../apps/cli/src/contract.ts)
and [renderer](../../apps/cli/src/render.ts). The read works with diagnostics off and never
starts a provider or extends a deadline. The result has no audio, transcript, credential or
provider-supplied text. Runtime counters are volatile and reset on restart under the
[retention policy](../security/privacy-and-retention.md). No monetary total is confirmed;
attempts are not charged calls, connected time is not billed time, and neither implies zero
cost. Reasoning and job budgets remain separate.

Terminal `usage` also works while local or hosted consent is open. It prints immediately,
keeps the existing question and timeout, drains queued input through the existing fresh-input
barrier, then redraws the same prompt. Wait for that prompt before answering. Pasted or queued
approval after `usage` cannot answer it. Fresh blank or unknown answers still deny; mute,
stop, shutdown and timeout can cancel during the read without restoring an obsolete prompt.
If the drain fails, throws or reaches its bound, the read does not answer the question.
Jarvis shows safe guidance and blocks replies while keeping the original deadline. Type
`usage` to explicitly retry the boundary, then wait for the prompt before answering.
Retry input and queued approval never grant access. There is no automatic retry loop;
permanent input failure waits for the original expiry or urgent/EOF cancellation.

## Verification

Replay with compiled `runCli`, `ConversationHost` and `SessionEngine`, synthetic voice and
provider ports, a monotonic virtual clock and disposable profiles. Use a real owner-only
control socket for external commands. Reject malformed/duplicate options before side effects;
compare a local denial with a hosted denial; run two wake sessions through idle and sleep;
read usage during a session and after delayed closure; then try Enter, socket start, standby
and unmute after exhaustion. Expected results are exact accepted-start counts, one final
duration per session, zero new prompts/connections after exhaustion and restart-only reset.
Exercise continuous speech at the absolute deadline, stale events, overlapping starts and
mute/shutdown during consent. Scoped builds, lint, typechecks and the test guard accompany
the replay. No repository test cases, account, model, real device or provider is used.

Observed synthetic results: 24 malformed, duplicate, missing or misplaced CLI options
rejected with no input, voice, provider or credential calls. Two virtual-clock wake sessions
used two starts and accumulated exactly 24 seconds connected, excluding two seconds of
setup. The first closed on idle and rearmed; the second stopped and stayed disarmed.
Delayed/duplicate ends and late events added no time. A 60-second maximum with five seconds
of startup ended after 55 connected seconds despite ongoing speech. Real local-socket and
terminal commands agreed on counts, refused exhausted starts without additional prompts or
connections, and preserved the profile and saved grants. Local denial left zero starts used;
hosted denial consumed one. Once wake/conversation choices interrupted by stop or shutdown
did not reconnect or rearm. Restart reset the counters. Scoped build, lint, typechecks and
test-guard checks passed; no new repository test cases were added.

Consent-boundary replays also observed immediate terminal usage at both prompts, with
socket and terminal counts unchanged. Queued approvals were discarded; fresh replies,
blank/unknown denial, original-deadline expiry and urgent cancellation retained their
behavior. Timer-registration probes covered nested start, stop, mute and disarm at each
registration, with one claim and no orphan deadlines or stale `connecting` events.
Held, confirmed, unconfirmed and stale closure views shared the exact frozen object;
status added no clock reads. These are synthetic observations, not live release evidence.
Additional failure-path replays preserved local and hosted consent after raw-mode refusal,
false/throwing drains and sustained input. Explicit failed retries added no authority;
successful retries required a separate fresh answer. Expiry, mute and EOF cancelled blocked
questions and later consent was available after cleanup. Clock reentry during held confirmed
and unconfirmed closes settled 1,234 ms once, with one close, release and ended event.
Nested stop shared the original promise, nested mute/disarm preserved state, and a new
generation started from its resting callback with the latest closure intact.

Independent review and integrated release gates remain separate requirements. Live billing,
provider-side termination without acknowledgment and physical voice behavior remain NOT
VERIFIED. The next live check requires explicit device/account and spend authorization.

## Extension point

Change admission only in the core engine and ranges/effective limits in core usage. Check
manual, wake and socket clients together. Any future persistent allowance or confirmed cost
view needs a new retention and provider-usage contract; the current counters grant no such
authority. Independent jobs continue to use separate budgets.
