# Local voice action proposals

## Timer voice announcements

Checked 20 December 2026 on Linux x64. The [owner](../../apps/cli/src/owner.ts) receives
a closed cue from [TimerOwner](../../apps/cli/src/timer/owner.ts) after verified
hands-free dispatch or settlement. The [run option](../typescript-cli.md#timer-voice-announcements)
allows a fresh receipt to reach the active model. The action gate drops premature
speech until that point. A silent model permits a local fallback after 3.5 seconds.
Controls, fresh speech, session replacement or revocation retire pending feedback.

For a fresh finish in standby the host plays the alarm first. After playback it
rechecks the standby generation, current Timer installation, authority, capture and
connection grants and usage limits before one normal start. Only that start gets
the [developer greeting](../providers/typescript-live.md#timer-announcements).
No retry runs after failure. Manual timers, late or muted notices and Coach sessions
are ineligible. A direct completion question reads the module. Questions about
how the assistant learned the result stay conversational.

Reproduce with a sandboxed tea timer for 60 seconds, say “sleep”, wait for the alarm,
then ask “Did my timer finish?” without a wake word. The packaged synthetic run
recorded one start, two acknowledged module events, two total connections, one
status query and no premature model audio. The default run stayed local. An active
call used the existing connection. Cancellation, single-use consent, a one-start cap,
a refused reconnect and silent speech were exercised separately. No live provider,
microphone, billing or physical audio verification.

## Status and scope

M3/M5, checked 19 December 2026 on Linux with Node 22.22.3. The CLI handles fresh local
speech directly, without provider delegation. [Hands-free mode](../typescript-cli.md#hands-free-voice-actions)
preauthorizes eligible reviewed voice actions for one run. Verification follows the
[per-action settings](module-management.md#hands-free-verification). With the default Timer
setting and a missing login session, a synthetic command ran the actual one-minute Timer
and delivered an alarm to an offline sink after simulated sleep. With verification required, a
synthetic request before desktop verification was refused. After verification, a three-second
sandbox Timer ran without codes, rang into an offline sink after sleep, and the next wake
allowed one Coach switch. Regular standby still asked for discovery. Physical speech, audible
output and live model behavior remain NOT VERIFIED.

On 19 December 2026 the installed Timer was exercised end to end through the production
conversation host and owner with synthetic local speech, a controlled provider peer and an
offline sink. A split duration-first request with filler (`“I’m good. I need to have a one
minute”` + `“timer”`), a brief assistant backchannel, a second locally detected speech interval
and a 750 ms pause dispatched once, started the real 60-second sandbox countdown, announced
about 39 seconds left after an idle disconnect, slept again, finished while resting with one
completion cue, reported elapsed status at the next wake and restarted to the idle status.
The same trace passed from the source path and the built Linux bundle with the verified
153-clip local speech pack copied into a disposable home (`d7f164c4…abe`), and a separate
isolated-home quick run preserved generated tone fallback. Genuine local-speech overlap with
audible assistant playback produced one clear non-executing retry; a fresh request then started
one timer. Live model timing, physical audio and STT remain NOT VERIFIED.

On 18 December, an offline replay parsed “Could you set up one minute timer” and
“Okay, set a timer for one minute” as 60 seconds each. The owner refused the first
phrase before simulated verification. A fresh request after verification ran the pinned
Timer once in the sandbox. The silent sink received one start cue and one alarm about
60 seconds apart, with the simulated conversation closed before the alarm.

## Entry points and ownership

### Local proposals without provider delegation

`ConversationHostOptions.localProposal` lets a trusted live host consume an exact completed
local-speech turn for owner review without requesting provider delegation. The callback
receives only the local numeric `session`, untrusted `input` and revocable `signal`; it
returns synchronously `true` only for an exact recognized request consumed by the local
owner. It invents no provider identity. Returning
false allows a separately supplied legacy `clientAction` path. Returning true consumes that
turn and blocks duplicate delegation. Clients without the option keep delegated matching.

The existing phrase assembler remains authoritative: local speech must precede all user
fragments, speech must end, and 400 ms of quiet completes an ordinary turn. A trusted
`incompleteSpeech` observation keeps a demonstrably unfinished Timer phrase open for at most
1,200 ms after the latest user fragment so a short pause or a brief assistant backchannel
does not split the request; complete, refused and unrelated speech still uses 400 ms. The
shared `appendSpeechFragment` join rule keeps split numeric digits together (“12” + “3”) and
joins likely mid-word deltas (“sle” + “ep”, “ti” + “mer”) using a bounded short-word lexicon,
while already spaced deltas remain unchanged. A repeated user transcript is ignored only in
the same confirmed speech generation (800 ms window when speech boundaries exist, 100 ms
text-only), and the provider ignores exact recent wire transcript identities within 1 s and
clears prior user status fragments on an assistant transcript. Empty, partial, stale,
overflowed, pre-speech, check-in and control input cannot propose. Assistant text never
becomes a command or joins user input. An early assistant reply after local speech ends may
coexist with the final user fragments; audible assistant output at barge-in (including an
`assistant-interrupted` playback signal) marks the turn as overlap even when the new speech
event opens the turn, so a fresh speech segment cannot clear it. A plausible Timer request
rejected only for overlap gets the clear non-executing retry “Timer not started because
speech overlapped another reply. Please say the request again.”; ordinary speech is not
nagged. `sleep` and `stop talking` remain urgent controls during an open continuation window
and clear it. New input, controls, session end and the bounded 60-second proposal deadline
withdraw local UI. An independent countdown must retain its own grant and lifetime after
approval.

The CLI samples `localCapabilities` separately for each installed action at every connection.
The provider can also receive separately authorized [recall excerpts](reviewed-memory.md#conversation-archive).
When both actions are unavailable, the instructions ask the model to say so briefly.
The model must never diagnose the desktop or send the speaker through a lock loop.
When it has no earlier context it must acknowledge that gap and exclude the recall
question itself. An offline replay with a failed observer checked the generated instructions.
The availability flags send no lock events or job data. Each request still requires a fresh check.

Optional `localCapabilities` flags select fixed live-provider guidance for available Timer
proposals from 1 second to 24 hours, including minutes and hours, and explicit English Coach
requests under the selected run policy. Ordinary language help does not select Coach. No module
description enters instructions and absent modules are not offered. The flags describe
availability and mode, not execution or delegated tools. The voice model cannot see a prompt or the
desktop. Its instructions prohibit claiming a handoff, inventing a review screen or advising
scrolling. On 18 December 2026 the packaged instructions were inspected offline. Whether a
live model follows them remains unverified.

The style guidance now explicitly asks for silence during word searches and self-correction.
The supported GPT-Live protocol has no final-transcript, turn-complete or patience control.
No speculative wire field, reply muting or emergency-control delay was added. Reduced
backchannels, actual provider timing and physical speech remain NOT VERIFIED.

On 19 December 2026 [Timer request parsing](../../apps/cli/src/timer/proposal.ts)
added direct requests such as “I want to ask you to set a four second timer” and
the spoken contraction “wanna”. A final greeting such as “Hello” can follow the request.
An indirect question about a timer stays in conversation. Quoted, negated and compound
requests cannot start a countdown. A genuine overlap requires a fresh retry.

To reproduce the startup check, install all three reviewed modules in a disposable profile.
Approve Timer only and simulate a wake while the desktop check is pending. Ask for a short
timer, then have the observer report no session. The terminal should report one start and
one completion. Repeat with a lock after the start. The countdown should be cancelled.
Both transitions passed in the packaged Linux build. The installed runtime also received a
polite one-minute request in two speech intervals with a brief assistant backchannel. It
started once, reported 39 seconds remaining after reconnecting and played the completion
cue once while resting. A later wake reported completion and restarting cleared live status.
The audio sink and provider were simulated. Physical delivery and live timing remain unverified.

### Hands-free Timer status

M3/M5, checked 19 December 2026. [Spoken actions](../../apps/cli/src/spoken-action.ts)
recognize complete English status questions separately from starts. A greeting and a
trailing “for me” or “please” can accompany an explicit start. A malformed setup request
can produce a refusal but cannot dispatch. Status only samples the [current Timer](background-work.md#independent-tool-events).
The [voice adapter](../../packages/providers/src/provider.ts) can include that snapshot at
connection and obtain a fresh reading through read-only client delegation when separately
enabled for the same voice route. Delegation status is returned only for a recent user
transcript suffix that the local owner recognizes as a Timer status question
(`memory.timerStatusFor`); unrelated delegations receive the ordinary no-action commentary
and the recent user suffix is consumed. An assistant transcript boundary clears prior user
fragments so a stale earlier request cannot attach to a later delegation. The model receives
no job identifiers or module content. Earlier assistant replies provide no execution evidence.

In a disposable profile, simulate a greeting followed by a one-minute countdown request,
sleep, wake and ask “How much time is left?”. The parser returned 60 seconds. Local speech
reported 58 seconds and a simulated delegated lookup returned 57 one second later.
A duplicate delegation produced no second reply. A later lookup confirmed completion.
A different model received no context. Physical recognition and live delegation remain
unverified. Extend question forms independently of the dispatch grammar.

### Provider delegation

[`VoiceProviderOptions.clientAction`](../../packages/providers/src/provider.ts) accepts the exported [`ClientActionHandler`](../../packages/providers/src/client-action.ts). The frozen request holds a provider `sessionId`, distinct `delegationId`, untrusted `input` and a per-call abort signal. [`LiveSession`](../../packages/providers/src/live-session.ts) owns the existing non-evicting 64-ID ledger and checks active-session delivery. The optional `ClientActionSession` owns the bounded input candidate and one pending host call. [`instructions.ts`](../../packages/providers/src/instructions.ts) owns fixed guidance and outcome commentary. The [package guide](../../packages/providers/README.md) defines the host contract.

`CLIENT_ACTION_LIMITS` permits at most 4,096 UTF-16 code units and 16 nonempty fragments, aged less than 15,000 ms from the first fragment. The pending delegated proposal uses an engine work ticket with an absolute maximum of 60,000 ms. Without proposal callbacks, sessions keep plain conversation instructions and the fixed no-action decline. Patient-turn style guidance is shared by every mode.

### Completed local-turn matching

[`ConversationHostOptions.clientAction`](../../packages/conversation/src/host.ts) accepts the
exported `ConversationActionHandler` only for the live provider path. Each connection binds
the provider handler to its own numeric local engine session. The frozen owner request adds
that `session` to the provider's separate string `sessionId`, `delegationId`, exact `input`
and revocable `signal`. Injected resolvers do not use this option. Without the option, plain
conversation guidance and action refusal remain unchanged.

[`ActionTurn`](../../packages/conversation/src/action-turn.ts) consumes the existing
[`PhraseControls`](../../packages/conversation/src/controls.ts) completion and local-speech
provenance. There is no second phrase assembler or action grammar. A local turn completes
after speech ends and 400 ms of quiet. Actions inherit the 96 UTF-16 code-unit and
32-fragment phrase limits, plus the provider's 16-fragment limit. Overflow discards the whole
phrase. Both the local turn and provider snapshot must be younger than 15,000 ms.

The exact raw phrase must equal the snapshot. Either may arrive first, but the other must
arrive within 2,000 ms, `ACTION_TURN_MATCH_MS`. At most one candidate and one pending
delegation exist. A delegation waits only for the already open turn, never for a later one.
It consumes that turn once. The existing provider ledger remains authoritative for IDs.
Missing speech, pre-speech text, interleaved assistant output, audible overlap, control or
check-in replies, mismatches, old input and prior use refuse. New text or speech, timeout,
stop-talking or session invalidation promptly forget unmatched input and withdraw pending UI.
A continuation or negation during the gap cannot rescue an earlier snapshot.

The callback owns exact local owner approval, lock checks, the independent grant and the
executor. This matcher starts no job. Its signal revokes the proposal, including on normal
settlement; an independently authorized job must use its own grant and lifetime. Withdrawal
before invocation reports unavailable. After invocation it reports indeterminate because a
dispatch may have happened. Throws, rejections and malformed results also stay indeterminate.
Late resolution cannot replace a terminal result or affect another session. Capture and
playback never await owner UI. See the [complete caller contract](../../packages/conversation/README.md#completed-local-turn-proposals).

### Spoken Timer proposal data

[`parseSpokenTimerProposal(input: unknown)`](../../apps/cli/src/spoken-action.ts) returns
the existing frozen `TimerProposal` shape, `{ seconds: string }`, or `null`. It consumes a
whole untrusted proposed phrase, at most 256 UTF-16 code units, with no control or format
characters. It performs no I/O, dispatch, consent or transcript retention. The English
[`classifyTimerRequest` and `parseTimerProposal`](../../apps/cli/src/timer/proposal.ts)
remain authoritative for the canonical shape and duration of 1–86,400 seconds, including
English number words. English accepts optional wake/filler framing, request fillers (“I need
to have”, “give me”, “could you”), either word order, article-free forms and mixed units such
as “one minute and thirty seconds” within the same bounds. Genuine request intent is
required: ordinary timer mentions and questions such as “How do I use the timer?”, “I have a
timer” or quoted text return `none` instead of a refusal or clarification. Curly apostrophes
and quotes normalize to ASCII; “a minute” is preserved; repeated or extra duration units
refuse. A missing duration or missing unit returns a clarification request; a bare number
without a clarification never starts a job. `Timer 30` remains the documented short seconds
form. Negated (including “No wait” before or after), quoted, reported, zero, overflowed and
extra-clause phrases refuse. Translated forms accept ASCII numeric durations only.

| Language | Exact forms |
| --- | --- |
| English | `Set a timer for one minute`, `Hey Jarvis, could you set timer for one minute`, `Okay, timer for 55 second`, `Start a two-hour timer`, `Timer 30`. Seconds, minutes and hours are whole units. |
| Spanish | `pon un temporizador de <number> segundo(s)`, `inicia un temporizador de <number> segundo(s)` |
| French | `règle un minuteur de <number> seconde(s)`, `démarre un minuteur de <number> seconde(s)` |
| German | `stelle einen timer auf <number> sekunde(n)`, `starte einen timer für <number> sekunde(n)` |

Case and repeated ASCII spaces normalize; one trailing `.`, `!` or `?` is optional.
Accents matter. No translation, unit guessing, number extraction from arbitrary text or fallback
exists. Unsupported languages, mixed requests, quoted text, negation, signs, fractions,
non-ASCII digits and other units refuse. A parser refusal means the host must offer trusted
typed input or explain the supported form, never guess or dispatch.

The trusted CLI host consumes the conversation host's completed-turn callback to
validate and freeze the exact operation, check the run authorization or request local
approval, obtain an independent grant, recheck lock and revocation,
and use the existing executor once. Parsing a complete-looking fragment cannot prove intent.
Speech, including a spoken yes, supplies no permission. The [production owner](../../apps/cli/src/timer/owner.ts)
uses this function only after completed-turn matching. It neither listens to transcript deltas
nor sends transcript text to the installed module. Only the canonical duration reaches the tool.

A missing duration or unit asks one short local clarification (terminal text “How long
should the timer be?” or “Seconds, minutes, or hours?”; the fixed speech clip for the unit
question is “Which time unit?”). The open question holds one validated pending shape for 15
seconds, bound to the session and to fresh local speech started after the question. It
accepts a fresh duration answer, or a unit answer for the asked amount, once; a new whole
request, unrelated turn, negation, control, stop, sleep, mute, lock, revocation, state change
or expiry clears it. A bare number alone never starts. `sleep` and `stop talking` work as
urgent controls during the continuation window and cancel it. The clarification question is
fixed English and uses the same safe-pause local cue path as status and refusal.

### Production owner approval

The [owner terminal](../typescript-cli.md#installed-timer-and-standalone-timer-service) supplies the
local callback only through its trusted in-process composition. It checks the current session
and cancellation signal, refuses consumed or overlapping proposals, and
shares one operation path with typed Timer. The default path asks about discovery, execution
and alerts. Hands-free authorization covers those choices for the spoken request only.
Execution approval and the alert policy are bound to one new request
and operation UUID. No transcript or spoken yes grants discovery or countdown permission.

Each positive question requires the exact word plus a fresh prompt-local numeric code, shown
separately. Marked paste, controls, stale queued answers, wrong codes and fixed bare words
cannot accept. Bracketed paste is restored when the question ends. Identical unmarked input
cannot establish physical typing; the local terminal remains the trusted boundary. Failed or
expired optional alert questions cannot preserve countdown permission. Explicit silent mode
is distinct from a missing answer.

Before granting the runner approval, the host re-verifies the same source and rechecks the
same operation, current owner authority, proposal signal and remaining absolute budget. A
withdrawal while waiting denies dispatch. After independent permission, voice withdrawal
resolves the provider response as indeterminate promptly, but does not transfer its signal
to the job. A confirmed provider response requires the same successful saved job after its
exact elapsed receipt, never reservation, consent or start progress. Late outcomes cannot
change a withdrawn response or replay work. Generic notices and cues carry no module text.

## Invariants and decisions

Transcript text never authorizes or dispatches anything. A new client delegation claims its identity before consulting the host. Consume the candidate once. Refuse missing, overflowed, stale, out-of-order or ambiguous text without clipping. Assistant output never joins user input. An assistant boundary resets the candidate; consumed timestamps cannot be reused. Untimed assistant output makes subsequent proposals unavailable because late user input cannot be assigned safely. These conservative refusals favor exact local review over guessing a turn boundary that the protocol does not provide.

The trusted host must follow the [permission model](../security/permission-model.md). It chooses and validates the operation, freezes exact arguments, obtains trusted local owner confirmation and an independent grant, dispatches through the existing executor, and withdraws pending approvals on lock or signal abort. Raw transcript text must never reach a module. Returning `confirmed` means successful completion acknowledged by that host, not consent or dispatch alone. A denied or unavailable result means no execution for that delegation. Any unknown outcome, timeout, malformed result, throw or rejection stays indeterminate without automatic retry.

Action delegations return only fixed commentary. A losing identity cannot replace a pending call. Late completion cannot speak into a closed or later session. Abort, failure and either close path release the pending timer and ticket, clear input and revoke the call signal. Settlement also aborts that signal. Input is session memory only under the [retention rules](../security/privacy-and-retention.md); numeric diagnostics hold no transcript or host text. Capture and playback never wait for the host promise. Trusted host code must return promptly because JavaScript timers cannot interrupt synchronous code.

## Verification

On 18 December 2026 the previous installed parser rejected “Hey Jarvis, could you set
timer for one minute” but accepted the same request without “Hey”. Replaying that
three-fragment turn in a disposable terminal with a synthetic provider and desktop
refused before verification and started one real sandbox countdown after verification.
“One minute” alone started nothing. The local sink received 18 start frames, then 30
alarm frames after sleep and a saved result. No room audio or live route was used.

PASS, synthetic direct local proposals, 17 December 2026. A disposable Node driver loaded
the compiled conversation host, live resolver, signaling validation and live session with
an in-memory peer and fetch. Split local speech for “Set a timer for one minute” produced
one frozen local request after the quiet gap without provider delegation. An early assistant
reply did not erase the settling phrase. Assistant-only, pre-speech, partial, audio-only,
stale, overflowed, overlapping, control, canceled and check-in input produced no proposal.
New speech, session end, synchronous withdrawal and the proposal deadline revoked pending
review. Returning false allowed legacy delegation; returning true prevented duplicate review.
Installed and absent capability flags produced the expected fixed signaling instructions,
and only an explicit reviewed Coach selection added selected-session guidance. No module
was dispatched. Shutdown left no synthetic timers. Both affected packages passed serial
`check` and `typecheck`; no repository test cases or suites were added or run.

Reproduce with a synthetic live host and local voice, controlled peer, fetch and monotonic
clock: begin local speech, emit the split Timer phrase, end speech, let an assistant fragment
arrive, then advance 400 ms after the final user fragment. Expect one exact local request
with only `session`, `input` and `signal`; a later delegation cannot call the legacy owner.
Start another speech segment and expect the signal to abort. Repeat without speech and
with the rejection cases above. This establishes callback routing, not semantic completion,
terminal approval, countdown execution, provider patience or physical audio.

PASS, synthetic production-owner composition, December 17, 2026. A compiled CLI owner in a
real PTY used the installed approved Timer, actual Linux sandbox and independent runner,
with controlled remote transport, lock observation and media pipes. A split completed
30-second request with a distinct matched delegation asked no premature question. Exact
discovery and operation choices with fresh codes, followed by explicit alert permission,
dispatched once. Ending voice after correlated start left the independent job running.
The exact elapsed receipt produced one saved result and one eligible generic notice/cue
attempt. No module text or late success commentary reached the closed provider session.

A supported Spanish one-second request used the same English questions and produced fixed
completion commentary only after durable success. Negation and speech-only yes dispatched
nothing. New speech, stop, mute, quit, lock and signal withdrew pending consent. Bare words,
wrong or stale codes, queued answers and fragmented marked multiline paste could not accept.
The [background-work record](background-work.md#production-owner-synthetic-journey) describes
reproduction, package checks, failure paths and limits. Real speech recognition, provider
timing, physical desktop compatibility, audibility and billing remain NOT VERIFIED. Earlier
adapter evidence below does not establish those physical properties.

PASS, synthetic completed-turn matching, 17 December 2026: a disposable Node driver loaded
the compiled `ConversationHost`, real live resolver, signaling validation and `LiveSession`.
Only the peer process and fetch transport were replaced with controlled in-memory substitutes.
Split exact input in English, Spanish, French, German and Persian matched once for delegations
before and after the quiet gap. No callback ran before completion. The provider and numeric
local session IDs stayed separate. Outbound and inbound 960-sample frames progressed while
the owner promise was held. Omission of the callback kept the exact plain instructions and
the original decline. Speech without a delegation did nothing.

The same journey refused missing speech, pre-speech text, assistant echoes, stale and
over-limit input, suffix salvage, continuations, negation, superseding turns, check-in replies,
sleep, stop-talking, replay and competing IDs. A fresh eligible turn recovered after a timed
assistant boundary. Pending callbacks were revoked on new activity, session replacement,
stop, mute, shutdown, provider failure, remote close and the work deadline. Throwing,
rejecting, malformed and late results never produced a false success or retry. Reentry and
immediate rejection ran with strict unhandled-rejection handling. Controlled-clock checks also
refused raw-text mismatches and normalized subsets, enforced expiry even with delayed timers,
and verified that a cancelled old candidate timer could not revoke a replacement. Final
cleanup left no matcher timers or abort listeners. Numeric diagnostics contained no input.

To reproduce without live access, build the conversation, providers and CLI packages, then
construct `ConversationHost` with a synthetic `LocalVoice`, monotonic clock, injected live
fetch and controlled peer. Start one session, emit local speech, split `set a timer for 30
seconds`, end speech and submit a unique client delegation. At 399 ms expect no owner call;
at 400 ms expect exactly one frozen request. Repeat with delegation after completion, then
resume speech before completion and expect no call for the old snapshot. Hold an owner
promise, move media in both directions, end the session and resolve late. Expect synchronous
signal revocation, no late commentary in a replacement session and zero remaining timers.
Run `pnpm --filter @jarvis/conversation check`, `pnpm --filter @jarvis/providers check` and
`pnpm --filter @jarvis/cli check`, then each package's `typecheck`, serially. All passed for
this change. No repository test cases were added.

Semantic completion, provider timing and transcription,
trusted terminal confirmation, real independent jobs, lock state and physical audio remain
NOT VERIFIED. The trusted owner composition is still required; software matching does not
establish an M1, M5, M6 or M11 release pass.

PASS, synthetic only, spoken proposal data, 17 December 2026: a disposable Node driver loaded
the compiled CLI adapter and observed 24 accepted frozen proposals, including 1, 30 and 45
seconds in all documented numeric forms and existing English number words. It observed 88
refusals for 0, 46, fractions, signs, leading zeros, non-ASCII digits, negation, wrong units,
quotations, control and format characters, oversized input, mixed languages, multiple actions
and unsupported phrases. The driver imported no module or execution host. Parsing dispatched
nothing. It also replayed the compiled provider snapshot collector with fresh, aged, oversized,
burst, assistant-only, mixed-time and consumed input. Unusable candidates and suffixes never
called the handler; a fresh snapshot still remained untrusted data.

To replay, run the three affected packages' serial `check` and `typecheck` commands, load
`apps/cli/dist/spoken-action.js` in a disposable Node driver and pass `pon un temporizador de
30 segundos`, `règle un minuteur de 30 secondes`, `starte einen timer für 30 sekunden` and
`start a timer for thirty seconds`. Expect a frozen `{ seconds: "30" }` in each case. Prefix
negation, append a second action or replace 30 with 46 and expect `null`, with no side effect.
Then replay the complete-turn and delegation scenarios below through the opt-in conversation host.
Actual speech recognition, language switching, permission UI, module dispatch, lock handling
and audible delivery through that future composition are NOT VERIFIED by parsing.

PASS for synthetic library behavior, not a release gate. Build and lint the providers and CLI with `pnpm --filter @jarvis/providers check` and `pnpm --filter @jarvis/cli check`, then run each package's `typecheck`. A disposable Node driver can load `LiveSession` from `packages/providers/dist/live-session.js` and exercise this journey without credentials, sockets or devices:

1. Attach a controlled peer with `sendText`, `sendAudio`, `revokeMedia`, `close` and numeric counters. Use a monotonic virtual clock and engine-style work tickets. Send `session.started` naming the attached session.
2. Send user deltas `Do not ` and `start a timer.` with the same `start_ms`. Expect no host call. Send a unique client delegation. Expect one frozen request containing the exact concatenation and the matching session and delegation identities. Repeat with split Persian input in a new session.
3. Hold the host promise. Send outbound and inbound 960-sample audio frames. Expect both media paths to progress. Replay the delegation and submit a competing ID. Expect no second host call and no replacement of the first. Resolve the first with `{status: "confirmed"}`. Expect one fixed commentary correlated to that first ID, and a revoked call signal.
4. Repeat with no host, ordinary talk, missing input, 15,000-ms-old input, 4,097 characters, 17 fragments, assistant interleaving, mixed timing and old-turn timestamps. Expect the original decline without a host, or unavailable without invoking one. Later suffixes must not salvage rejected input.
5. Return denied, unavailable, indeterminate, unknown, accessor, inherited and extra-field statuses; throw and reject. Expect only the corresponding fixed terminal commentary or indeterminate, never supplied text. Unknown targets and unsolicited `response.event` must fail closed.
6. Hold a call to its 60,000-ms limit. Expect abort, one indeterminate commentary and no retry; ignore a late success. Repeat with session abort, failure, local close, remote close and a new session. Expect no stale result. Abort inside the handler and reject immediately under `node --unhandled-rejections=strict`; expect no unhandled rejection. Re-enter close from the call's abort listener; expect the same close promise and one media revocation/release.

Observed results matched these expectations. No repository test cases were added. The driver also checked ledger exhaustion without eviction, new-session separation, work-ticket refusal and byte-identical default instructions. Independent review, integrated E2E and the final full gate remain pending.

The next physical check needs separate authorization. After a trusted CLI host is integrated, speak a synthetic request on an approved route, inspect and approve the exact local action, verify a single external Timer dispatch and inspect the correlated fixed commentary, output transcript and local playback. Check refusal, lock, timeout and disconnect too. Real provider timing, event delivery, audibility, physical latency and billing are NOT VERIFIED by the synthetic journey.

## Extension point

The production CLI's trusted local approval and module host now consumes
`ConversationHostOptions.clientAction`; provider guidance stays generic. Keep the
CLI's pure Timer parser and SDK/executor policies authoritative. Check conversation, providers
and CLI together when composing the caller. The current quiet gap is a bounded local completion
rule, not proof of semantic intent or a final provider transcript. If the provider later supplies
documented turn identity and completion fields, revise association explicitly rather than
relaxing exact matching. Such fields are not supported by this change.

**PASS, synthetic end-to-end, 19 December 2026.** Through the production host, owner,
conversation memory status sharing and real sandbox Timer with fixed local speech clips:
split duration-first speech with a 750 ms pause, brief assistant backchannel and a second
locally detected speech interval dispatched one 60-second countdown; 250 ms splits worked, a
genuine overlap produced one clear retry without execution and a fresh retry started once
with no duplicate; assistant speech never became a command, negation, random/quoted timer
mentions/questions, repeated transcript, missing duration/unit, clarification answering,
urgent sleep during continuation, 15 s TTL expiry and a clean later request behaved as above.
A real minute produced one start cue, one decreasing status cue after idle disconnect, one
completion cue while resting, elapsed status and idle status after restart, with singular
“1 second” feedback. Source and packaged traces with clips matched; a separate isolated-home
packaged quick run exercised generated tone fallback. Status sharing returned a fresh reading
only for the status delegation and the unrelated delegation got no Timer data. Commands checked: `pnpm --filter @jarvis/{core,conversation,providers,voice,agents,memory,cli} run check`.
Reproduce the synthetic journeys in a disposable profile with a fake local provider/audio
fixture: parse natural requests, split speech across a backchannel with 250/750 ms transcript
pauses, overlap assistant audio with fresh speech, clarify missing duration/unit, and run a
real one-minute sandbox Timer for start/status/completion/elapsed cues; package the same flow
for the Linux bundle. No repository tests changed. Live model patience/timing, physical audio
and hardware remain NOT VERIFIED.

## Structured intents and truthful playback update (19 December 2026)

The production local proposal path now uses `apps/cli/src/timer/intent.ts` for whole-utterance structured intents over the module contract: framed starts with optional printable titles, status/cancel with optional targets, list, duration/unit clarification, and target clarification (“Which timer?”) with TTL and speech-freshness rejection of stale answers. Direct requests, polite introductions and titled variants are covered by parser and synthetic PTY journeys. Retrospective narrative, quoted/reported speech, negation, overlap, multiple actions, revoked/unapproved capabilities and unavailable verified desktop do not launch; recognised but unavailable tool turns are consumed locally so a model guess is not shown. `LocalCapabilities.suppressAssistant` gates provider assistant audio/text during local action turns (verified with injected premature success speech/audio). Named concurrent timers, targeted status/cancel, ambiguity/stale follow-up, lock/quit cancellation, mute deferral and cue failure are recorded in [local module service](local-module-service.md); physical speech/audio and live model timing remain NOT VERIFIED.

### Intent validation and early replies (19 December 2026)

Structured intent validation now rejects alternative/compound durations, conditions, multi-action tails and unknown title fallback, supports explicit `for <title> for <duration>` and general polite/acknowledgement framing, and keeps ambiguous status target clarification/frozen-ID cancellation. The provider early action gate suppresses assistant transcript and PCM for fresh action candidates (including split, status and failed requests) before local receipts while ordinary chat plays normally; verified with distinguishable synthetic PCM. All new fixed cue clips are present in pack3 (`ec450b03…a4bb`); no clip is missing.

“Run” works as a direct Timer command alongside “set” and “start”. In a packaged terminal,
two separate requests each started one countdown after upgrade. With the upgrade skipped,
both requests produced local guidance and zero starts. A transcript without matching local
speech could trigger feedback only. A fresh request after that rejection succeeded with
the approved module. Injected model confirmations stayed silent and ordinary chat played.
