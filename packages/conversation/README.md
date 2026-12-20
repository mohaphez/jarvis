# @jarvis/conversation

Plain voice conversation for Jarvis with zero modules. The package composes the session engine
(`@jarvis/core`), local voice (`@jarvis/voice`), voice provider routes (`@jarvis/providers`) and
consent with consent-bound credentials (`@jarvis/security`). A trusted owner can opt into exact
completed-turn proposals through `clientAction`. Plain starts use no reasoning model,
catalog, tool, job or tutor. A separate explicit start can select one reviewed installed
Coach. The provider adapter owns the shared conversation instructions.
They cover a brief introduction on first use or on request, the speaker's
language and explicit switches where the model supports them, patience through pauses and self-corrections, no spoken filler or backchannels, follow-ups
and plain refusals for browsing, accounts and actions.

The client owns the terminal, control sockets, persistent configuration and key setup. In this
version that client is the CLI (U1).

## Create

```ts
import { ConversationHost } from "@jarvis/conversation";
import { SecretServiceCredentials } from "@jarvis/security";

const host = new ConversationHost({
  profile, // a validated @jarvis/configuration Profile with a voice destination
  voice: { kind: "linux", options: { wake: { mode: "manual" } } }, // LinuxVoiceOptions without onFault
  providers: { kind: "live", credentials: new SecretServiceCredentials() },
  consentPrompt, // optional trusted local ConsentPrompt; without it only host.consent.grant(...) allows
  savedConnections, // optional exact voice destinations explicitly loaded from saved permissions
  checkIn: true, // optional one-shot local idle check-in; false by default
  maxStarts: 2, // optional accepted starts for this host lifetime; omitted is uncapped
  maxSessionSeconds: 120, // optional shorter absolute attempt duration, including setup
});
```

- `voice`:
  - `{ kind: "linux", options }`: the host supplies `onFault` and closes the adapter at
    shutdown.
  - `{ kind: "injected", voice, close?, metrics? }`: any `LocalVoice`, for offline journeys.
- `providers`:
  - `{ kind: "live", credentials, fetch? }`: the published routes. The host calls
    `credentials.reader(host.consent)`, so a key is released only while consent covers the
    exact destination. `fetch` replaces signaling transport for offline journeys.
  - `{ kind: "injected", resolver }`: any `VoiceProviderResolver`.
- `consentPrompt`: a trusted local question returning `once`, `process`, `always` or `false`.
  `once` expires on session invalidation, including startup failure; `process` dies with the
  host. `always` is accepted only for an exact voice destination. The caller must save it
  successfully before returning that answer.
- `savedConnections`: exact voice destinations loaded from the separate permissions file.
  Local microphone, wake, settings migration and another role never populate this list.
- `authorizeWakeConversation`: trusted local conversation-capture decision for a wake-triggered
  start. Manual and control clients authorize before `start`; this callback closes the engine's
  wake path. Releasing standby invalidates an unanswered decision, so a late yes cannot start it.
- `checkIn`: emit one `check-in` event five seconds before idle expiry. It is off by default,
  uses no provider generation and never moves the deadline. The client owns its visible cue. A
  Linux hey-jarvis source also plays the host's brief local cue; manual and injected sources do not.
- `clientAction`: an optional trusted `ConversationActionHandler`, used only with live providers.
  See [completed local-turn proposals](#completed-local-turn-proposals). Omit it to preserve
  plain conversation instructions and zero action behavior. Injected resolvers do not use it.
- `clock`: an optional `MonotonicClock`. All timers use it.
- `localProposal`: an optional synchronous callback for completed local-speech turns on live
  sessions. Return `true` only when an exact supported request was consumed for local review;
  return `false` for ordinary or unsupported input. It also receives the turn's monotonic
  `startedAt` and `speechStartedAt` provenance. See [local-only proposals](#local-only-proposals).
- `incompleteSpeech`: optional trusted observation `(text) => boolean`. When true for an
  assembled local phrase, completion waits up to `PHRASE_CONTINUATION_MS` (1,200 ms) after
  the latest fragment instead of 400 ms so a short pause can finish the same turn. The callback
  supplies no text, authority or completion decision; ordinary turns keep 400 ms.
- `ambiguousSpeech`: optional trusted observation `({ session, input }) => void` called when a
  plausible local turn is rejected because audible assistant playback overlapped local speech.
  The owner may give a clear non-executing retry; the callback receives no dispatch authority.
- `localCapabilities`: `{ timer: boolean, coach: boolean, handsFree?: boolean }` or a synchronous
  function returning these flags at each connection for `localProposal`.
  Both default to false. These flags describe available local review paths, never permission
  to run a module. They are ignored without a live local callback.
- `maxStarts` and `maxSessionSeconds`: the [engine's run-local limits](../core/README.md).
  Invalid options or an effective idle/maximum conflict reject before creating voice or
  credential adapters. The profile is unchanged. `startsExhausted` lets clients refuse
  before asking for local permission; the engine owns the synchronous claim for every start.

The constructor throws a `TypeError` for an invalid profile and lets `VoiceError` from
`createLinuxVoice` propagate.

## One installed Coach session

`host.startCoach(selection)` consumes one `CoachSession` returned by the CLI's
[`openReviewedCoach`](../../apps/cli/src/coach/source.ts) adapter. The caller must own the
profile lease, disclose the exact voice destination and installed Coach, and obtain fresh
trusted owner approval for that practice session. Enabling the module, saved connection
consent and spoken agreement cannot supply that approval. Abort the caller's authority on
lock, withdrawal, loss of grant or shutdown, and close an unused selection.

The installed source requires an absolute expiry in Unix milliseconds, at most 120 seconds
away. That window includes preparation and the conversation. The returned capability can
serve one explicit start only. It is consumed even if the host is busy, muted, exhausted,
shut down, denied connection consent or interrupted before connecting. It cannot queue
practice for a later ordinary, wake, concurrent or replacement start. Injected provider
resolvers and mismatched destinations refuse it with `coach_unavailable`. The separate
`CoachStartResult` also includes existing start refusal reasons; `start()` is unchanged.

The live resolver captures the selection for that start before connection consent waits.
The host attaches revocation to the resulting session and detaches it synchronously at
invalidation. Disabling or changing the installed entry, tampering detected by verification,
expiry and owner withdrawal end the selected session. A late callback cannot end its
successor. Ordinary starts never read the module store and keep their original instructions.

This is an embedding interface, not a terminal menu command. The owner terminal does not
offer Coach selection yet. [The feature record](../../docs/milestones/english-coach.md)
describes the pinned artifact, installation checks, caller contract and remaining evidence.

## Completed local-turn proposals

### Local-only proposals

The owner may supply `localProposal({ session, input, signal })` without `clientAction`.
It runs synchronously once per fresh, completed bounded local-speech turn, without waiting
for a provider delegation. `session` is the local numeric identity; there are no fabricated
provider session or delegation IDs. `input` is the exact untrusted phrase. Parse it using
the owner's existing authoritative grammar and return `true` only after consuming an exact
request for trusted local handling. Return `false` for ordinary conversation, unsupported
phrases and ordinary language tutoring. This callback must not execute a module or approve
anything. Schedule nonblocking owner processing and return immediately.

The host reuses the same quiet gap, 96-code-unit and 32-fragment bounds, local-speech
provenance and 15-second freshness limit as delegated matching. An ordinary turn uses 400 ms;
the optional `incompleteSpeech` observation keeps a demonstrably unfinished phrase open for
up to 1,200 ms after the latest fragment. Fragments use the shared `appendSpeechFragment`
join rule (keeps split digits together, joins likely mid-word deltas using a bounded short-word
lexicon and preserves already spaced text). An exact repeated user transcript is ignored only
in the same confirmed speech generation (800 ms when speech boundaries exist, 100 ms
text-only) and counted; a fresh speech segment is never swallowed by stale text. Partial,
pre-speech, audio-only, overflowed, stale, control and check-in turns cannot call it.
Assistant text never enters phrase assembly. An assistant reply after local speech ended may
arrive while the last user fragments settle; it does not erase that local turn. Audible
assistant playback at barge-in is checked before and after opening a turn, and the engine's
`assistant-interrupted` playback signal marks overlap independently of the speech-started
reset, so new speech cannot clear a genuine overlap; such a turn is ambiguous and ineligible.
Urgent controls (`sleep`, `stop talking`) still complete and cancel an open continuation
window. A quiet gap cannot prove semantic completion, and the protocol supplies no final
transcript or turn identity.

Returning `true` consumes the turn and refuses any waiting or subsequent delegated proposal
for it. Returning `false` immediately revokes the temporary signal and allows the existing
delegated path if `clientAction` is also supplied. A thrown error or invalid return fails
closed. Prefer supplying only `localProposal` for a local owner so one path reviews each
request. New user input or speech, stop-talking, check-in, session end and the 60-second
proposal deadline abort outstanding local review. Abort must withdraw unanswered owner UI;
an independently approved countdown keeps its own grant and lifetime.

The `localCapabilities` flags select fixed provider instructions. The optional [memory callbacks](../providers/README.md#fixed-local-capability-guidance) handle approved read-only context. Timer requests from 1 second
to 24 hours, including minutes and hours, and explicit English Coach selection use
terminal review unless the host advertises hands-free mode. Ordinary tutoring stays ordinary conversation until a separate reviewed
Coach start. Absent modules are not offered. Local-only guidance never advertises delegated
tools, and neither a reply nor a spoken yes confirms permission or execution.

Patient-turn guidance now explicitly asks the model to stay silent during word searches and
self-correction, including English practice. This GPT-Live contract has no supported
turn-completion or patience setting. No wire option, output suppression or control delay is
added. Actual reduction in fillers or backchannels remains unverified without a live trial.

### Provider-delegated proposals

`ConversationHostOptions.clientAction` is an in-process trusted owner callback. The host
forwards it to the live resolver through the existing provider `ClientActionHandler` contract,
bound to the specific local connection. A provider delegation alone does not call the owner.
The host first requires a fresh, completed local-speech turn from the same active session.
Transcript text alone never opens an action prompt.

[`PhraseControls`](src/controls.ts) is the sole phrase assembler. A phrase completes after
local speech ends and 400 ms of quiet. Actions inherit its 96 UTF-16 code-unit and 32-fragment
bounds; overflow clears the entire phrase. The provider also applies its own stricter
16-fragment snapshot bound. The raw phrase must equal the provider snapshot exactly. No
normalization, clipped suffix, translation, Timer parsing or model call supplies a match.
The turn must be younger than 15,000 ms from its first activity.

The host holds at most one candidate and one outstanding delegation. Either the completed
turn or the delegation may arrive first, but the other must arrive within 2,000 ms
(`ACTION_TURN_MATCH_MS`). A delegation can wait only for the already open turn, never for a
future one. Once claimed, that turn cannot serve another delegation. The provider remains
the sole owner of delegation IDs and replay protection.

New user text or speech withdraws a waiting or invoked proposal immediately. A continuation
during the quiet gap cannot salvage its earlier snapshot. Assistant text, audible playback,
an active check-in reply, controls, invalidation and expiry also refuse or withdraw. Text
that arrived before local speech, empty or over-limit phrases, mismatches and stale turns
cannot call the owner. An assistant reply overlapping a turn makes that turn ineligible.
After a rejected turn, a fresh turn may become eligible; the provider's conservative snapshot
rules still apply, including its refusal of late input following untimed assistant output.

The frozen `ConversationActionRequest` contains the exact single `input`, `delegationId`,
provider string `sessionId`, separate numeric local engine `session`, and revocable `signal`.
Never convert the provider ID to a local session number. The callback must return promptly,
normally with a promise for trusted UI. Capture and playback never wait for that promise.
The existing provider work ticket bounds the whole proposal to at most 60,000 ms from
delegation, shortened by session deadlines. Settlement, timeout, new activity and session
end revoke the callback signal and release the matcher timer and abort listener. Late
results cannot reach another session. Input stays in bounded session memory and never enters
diagnostics or persistent storage.

The owner must validate the supported operation, freeze its exact fields, display canonical
English confirmation in trusted local UI, obtain explicit owner approval and an independent
grant, recheck lock and revocation immediately before dispatch, and use the existing executor
once. Neither a transcript nor spoken agreement grants permission. Never pass raw input to
a module. Abort must withdraw unanswered UI immediately. After a separately authorized
independent job starts, give that job its own lifetime; ending voice withdraws this proposal,
not the job's independent grant.

Return only the provider's fixed result shape, `{ status }`. `confirmed` acknowledges
successful completion of the exact approved action, not approval or dispatch. `denied` and
`unavailable` promise no execution. A throw, rejection, malformed result, lost acknowledgement
or withdrawal after invocation is `indeterminate`, with no retry. If execution may have
happened, reconcile the independent operation outside this conversation before reporting it.
Only the provider's fixed commentary reaches speech, never custom callback text.

This verifies local turn matching, not semantic intent or provider transcription accuracy.
The protocol has no documented final-transcript or delegation turn ID. Incomplete, differently
timed or ambiguous snapshots therefore refuse rather than guessing. The 400 ms quiet gap
cannot prove that a person will not continue after a longer pause. Real provider timing,
speech quality, owner approval, grants, module execution and audible results still need
separate verification. The production CLI does not supply this callback yet.

## Commands

| Call | Effect |
| --- | --- |
| `start(): HostStartResult` | Open a session now. Refused with `muted`, `busy`, `not_configured`, `provider_unavailable`, `interrupted`, `usage_exhausted` or, after shutdown, `shut_down`. Consent is checked before any device opens. |
| `standby(): boolean` | Arm local wake. With manual wake, standby opens no microphone. A wake opens one session. |
| `leaveStandby(): Promise<void>` | Disarm wake and end any session. |
| `stop(): Promise<void>` | End the session, which is also what the spoken "sleep" does. Standby stays as it was. Repeated calls share one end. |
| `mute(): Promise<void>` / `unmute(): void` | Mute closes capture, wake included, and ends any session. Unmute never starts one. |
| `stopTalking(): boolean` | Stop the reply that is playing, which is also what the spoken "stop talking" does. The session continues. |
| `interact(): void` | Count a client interaction as activity. |
| `timerAlert(authority: AbortSignal, cue?: TimerCue, localFallback?: boolean): boolean` | Request a fixed start, status or expiration sound at a safe pause. Linux only. The optional third argument opts a trusted caller into the same bounded local fallback pause kinds used after its safe-pause grace; two arguments keep safe-pause-only behavior. Acceptance is not delivery proof. |
| `usage(): VoiceUsage` | Read accepted starts, allowance/remaining or uncapped, effective limits, cumulative connected time including live time and latest closure. Works with diagnostics off; no provider work or persistence. |
| `shutdown(): Promise<void>` | Leave standby and end the session synchronously (revocation is not deferred), wait for provider close within its deadlines (at most 3 s), close voice exactly once (waiting at most 4 s; a hung or failed close is counted), then close the event feed and drop listeners and hooks. The shared completion is published before any callback runs, so a nested call from a listener, session-end hook or voice close returns the same promise. |

## Trusted local Timer alert

`host.timerAlert(authority: AbortSignal, cue?: TimerCue): boolean` is available only to a trusted in-process
host. No remote command, CLI command, module, job scheduler or execution grant exposes it.
It accepts a live revocation signal and requests only the [fixed Linux Timer pattern](../voice/README.md#trusted-local-timer-alert).
Only the predefined cue keys are accepted, including bounded remaining-time keys. No arbitrary text, paths or supplied audio.

`timer-started` requires a verified start in the original active session. Status requires an active session. For an automatic
`timer-expired` or `timer-complete` cue, the owner must opt in, verify the exact elapsed Timer receipt, check current
privacy and lock state and claim its notification once outside this layer. Abort the signal
synchronously when that authority is revoked, including lock. The method reuses `pause()` and
accepts only `resting` or `ready`. It refuses unsupported injected sources, muted, shutdown,
startup, revoking, unanswered, speaking and playback states, and existing cue/replay conflicts.
Manual mode can accept after the conversation ends while the host remains open. Ordinary
transition tones remain limited to Linux hey-jarvis mode.

`true` means only that the current request was accepted. An unavailable output, cancellation
or replacement can prevent all sound. The method never claims successful delivery, retries,
starts capture or a provider, opens a session or schedules another alert. The existing voice
generation owns the bounded playback. Mute, disarm, shutdown, session invalidation and a new
session cancel before lifecycle awaits. Fresh speech, provider output and ordinary local cues
take priority. Finished or cancelled work never resumes; an old signal cannot cancel its
replacement. The installed Timer owner supplies permission, eligibility and
at-most-once claims for automatic alerts.

## State, events and hooks

- `status(): ConversationStatus` is always safe to show. It has no text or identifiers:
  `state`, `session`, `standby`, `muted`, `userSpeaking`, `assistantAudible`,
  `waitingForReply`, `openWork`, `lastEnd` and `shutDown`.
  - `lastEnd` has `session`, `reason`, `failure`, `finalization` and `connectedMs`.
  - `finalization` is `confirmed`, `unconfirmed` (the provider did not acknowledge the close in
    time) or `not_connected`. `connectedMs` measures provider-started time until local invalidation,
    excluding connection setup and close teardown; it is not a billing measurement.
- `diagnostics(): ConversationDiagnostics | null` returns numeric counters only, and only when
  the profile enables diagnostics. `host.capabilities` contains up to 64 owner-supplied
  letter-only numeric counters (`A-Za-z`, 1–48 characters) from `capabilityDiagnostics`;
  malformed keys, non-finite, negative or non-number values are omitted. No transcript,
  argument, identifier or payload can pass this boundary.
  - engine: generation, open work, transcript size, stale events, late connections and faults;
  - `turnRejects`: separate counts for `closed`, `overlap`, `blocked`, `noSpeech`, `control`,
    `invalid` and `stale` completed local turns (numeric only; no phrase text);
  - Linux voice metrics;
  - the newest finished live connection attempt, including one that failed before a connection
    existed: its startup stage, outcome code, HTTP status, answer candidate counts and session
    counters (codes in `docs/providers/typescript-live.md`, "Startup diagnostics"). A late
    report from an older attempt never replaces a newer one;
  - host: control counts, wait notices, dropped events, hook, listener and voice faults.
- `events(): AsyncIterable<ConversationEvent>` is a bounded feed for a nonblocking terminal.
  - It has one reader and holds 64 events (`FEED_CAPACITY`).
  - Producing never waits. A reader that falls behind loses the oldest events, and the drops
    are counted.
  - When a session ends, its queued transcript text is removed.
- `subscribe(listener)` adds a synchronous listener, up to 16. Exceptions are contained and
  counted.
- `onSessionEnd(hook)` runs `hook(session)` synchronously when a session is invalidated, before
  the provider close completes. For example: `host.onSessionEnd((s) => executor.endSession(s))`.
  Up to 8 hooks.

`ConversationEvent` types:

- `state`: the engine state and its reason.
- `transcript`: private text. Keep it volatile unless the owner has opted into the [conversation archive](../../docs/typescript-cli.md#conversation-memory).
- `activity`: `user-speech-started`, `user-speech-ended`, `assistant-audible` or
  `assistant-drained`. Emitted once per transition.
- `check-in`: the local idle check-in is due. It contains no conversation text and occurs at most
  once in a session when enabled.
- `waiting`: `{ waiting: true }`, then `{ waiting: false, outcome }`, where `outcome` is
  `answered`, `cancelled`, `muted` or `ended`.
- `control`: `sleep` or `stop-talking`.
- `fault`: the voice fault source.
- `ended`: the same fields as `lastEnd`.

## Behavior

- **Idle and optional check-in:** the core engine owns one monotonic inactivity deadline per
  session. Confirmed local speech, audible playback or drain, and bounded whole phrases in the
  text-only fallback count as activity. A fresh check-in continuation also counts when its bounded
  turn completes. Assistant or partial transcripts, silent media, work completion and status polls
  do not. Once local speech boundaries are available, text without a fresh local-speech turn neither
  renews idle nor answers a cue. Open work and stalled speech/playback indications cannot hold the
  session past the idle deadline; genuine continuous signals can. The absolute deadline never renews.
  - With `checkIn` enabled, one local event is emitted five seconds before the current idle
    deadline. Only the first genuinely fresh user turn after that event may answer it; a phrase
    completing after the cue is not necessarily fresh. Every fresh turn outcome retires eligibility,
    including over-limit, unrecognized and non-ending-control turns. A complete "yes" or another
    request continues. A complete supported [refusal](#supported-control-phrases), "sleep", or silence at the
    original deadline ends the session. Pre-cue or stale text, later unrelated "no", assistant text,
    negations and partial phrases never use this disconnect path. Text buffered before a later
    speech signal keeps its older origin: the new speech retires the cue but cannot make that prefix
    an answer or idle activity. Consequently, a genuine transcript delivered just before its own
    speech signal is conservatively ineligible after speech boundaries exist; in-turn and
    adjacent-to-speech-end fragments remain eligible. Whole-phrase controls still use the same
    bounded text, so negation and overflow protection do not truncate a prefix or trigger early.
    Normal sleep and stop-talking keep their existing meanings.
  - The cue grants no permission and cannot reconnect. Late answers and timers are rejected with
    their ended session. Session work is still cancelled on every end.
- **Hands-free local audio:** for the existing Linux source in hey-jarvis mode, first valid scoring
  and actual detection have distinct local sounds. Detection is signaled before the trusted local
  conversation decision. A short fixed "I'm here" or generated PCM fallback plays only after the
  provider's active transition, never for connecting or consent. The existing check-in event can
  speak its fixed question locally. Failed startup and ordinary end have separate nonverbal sounds;
  denial, mute and disarm have none. No cue requests a greeting, provider turn or reconnection.
  These sounds use the Linux adapter's current output, not provider playback or a second session
  player. They supply no transcript, activity, reply, interruption or idle credit. Cancellation,
  replacement, mute, shutdown and faults invalidate pending cue work before cleanup.
- **Waiting notice:** shown 5 s (`REPLY_NOTICE_MS`) after local speech ends without a reply, or after the last eligible user fragment in text-only fallback.
  - A turn opens when local speech starts and ends at the typed end of local speech. Thinking
    pauses and resumed speech cancel or postpone the notice; no timer runs during open speech.
  - Assistant audio or text marks the open turn answered, even when it arrives before the end
    of the turn is known (a quick reply inside the speech detector's quiet hangover, or text that
    lags its audio). An answered turn never starts the notice.
  - While a confirmed local speech segment is open, that segment is the turn. User text,
    including a delayed fragment after an early answer, never changes it; the end of local
    speech decides.
  - Only when the adapter reports no local speech, the user's text marks the turn. Each fragment
    restarts the quiet delay and cancels a visible notice. Text that arrives while assistant
    audio is audible belongs to the turn being answered and never opens an unanswered one.
  - Assistant output ends the notice as `answered`. The user speaking or adding text again, or
    "stop talking", ends it as `cancelled`. A session end ends it as `muted` or `ended`.
  - One timer at most. Cancelled, replaced and session-ended callbacks cannot publish a notice.
- **Spoken controls:** user transcript text only, never assistant text.
  - A phrase completes 400 ms after its last fragment, once local speech has ended. Speech that
    resumes first extends the same phrase.
  - The whole normalized phrase must equal one [supported phrase](#supported-control-phrases).
  - A leading or trailing "Jarvis" or "please" (including "جارویس" and "لطفا") is ignored, as are
    punctuation, case and Arabic yeh/kaf variants. NFC normalization preserves script-significant
    marks. Persian zero-width non-joiners separate words; other format and control characters refuse.
  - Negated, longer or partial phrases never match. A phrase over 96 UTF-16 code units or
    32 fragments is never a control, so a burst cannot leave a control-shaped suffix.
  - Controls only reduce activity. A transcript alone never proposes or authorizes another action.
- **Faults:**
  - A capture or playback fault ends the session as `device_failed`.
  - A wake fault leaves standby, so status never shows a wake that cannot fire.
- **Session end:** when the engine invalidates a session, the host first stops treating it as
  current. Then it removes queued transcript text, closes that session's controls and waiting
  notice for good, and runs the session hooks, all synchronously.
- **Session ownership:** controls, waiting notices and their timers belong to one session.
  Session state is updated before an event is published, and every step after an external
  callback (a listener, a hook) checks that its session is still current.
  - Session-scoped events (transcript, activity, control, a shown waiting notice) stop reaching
    the remaining listeners as soon as one listener ends the session.
  - Lifecycle events (state, ended, the end of a waiting notice, faults) still reach every
    listener.
  - A listener that ends a session therefore cannot let that session's text, timers or controls
    reach anyone afterwards, or reach a replacement session.

## Limits

### Supported control phrases

These are local whole-phrase mappings, independent of the model's language abilities. They
produce only English `sleep`, `stop-talking` or check-in refusal outcomes. Refusals disconnect
only for the first fresh eligible answer to an active check-in. They grant no permission.

| Language | Sleep | Stop talking | Check-in refusal |
| --- | --- | --- | --- |
| English | `sleep`, `go to sleep` | `stop talking` | `no`, `nope`, `nah`, `no thanks` |
| Persian | `بخواب`, `برو بخواب`, `برو به خواب`, `برو به حالت خواب` | `حرف نزن`, `دیگه حرف نزن`, `صحبت نکن`, `دیگه صحبت نکن`, `ساکت شو` | `نه`, `نه ممنون`, `نه خیر`, `نه متشکرم` |
| Spanish | `duerme` | `deja de hablar` | `no`, `no gracias` |
| French | `va dormir` | `arrête de parler` | `non`, `non merci` |
| German | `geh schlafen` | `hör auf zu sprechen` | `nein`, `nein danke` |
| Italian | `vai a dormire` | `smetti di parlare` | `no`, `no grazie` |
| Portuguese | `vá dormir` | `pare de falar` | `não`, `não obrigado` |
| Arabic | `اذهب للنوم` | `توقف عن الكلام` | `لا`, `لا شكرا` |
| Hindi | `सो जाओ` | `बोलना बंद करो` | `नहीं`, `नहीं धन्यवाद` |
| Japanese | `寝て` | `話すのをやめて` | `いいえ` |
| Mandarin Chinese | `进入睡眠` | `停止说话` | `不用了` |

No fuzzy matching, substring search, translation call or language setting expands this table.
Accents and vowel marks matter; unlisted synonyms, spellings and scripts refuse. Provider
transcription and live language quality require separate verification. The CLI's pure
[Timer proposal adapter](../../docs/milestones/voice-actions.md#spoken-timer-proposal-data)
returns proposed data only and is not connected to production voice yet.

### Runtime limitations

An exhausted host cannot rearm wake, including after unmute. The last allowed conversation
still runs until its normal end. Usage resets on a new host; no monetary total is available,
and elapsed time never implies zero cost. Reasoning and job budgets remain separate.

- **Live provider sessions are not verified.** Every journey so far used synthetic voice,
  synthetic providers or an injected signaling transport.
- **The waiting delay and control phrase gap are first estimates.**
- **An adapter that reports speech but never its end gets no waiting notices after its first
  speech.** Its speech segment never closes, and text does not override an open segment. The
  failure is a missing notice, never a false one.
- **Without local speech evidence, a late fragment can still read as a new question.**
  If a user text fragment arrives after a text-only or already finished answer, it opens a new
  unanswered turn, and the notice can show until the next output.
- **A negation split from its command by a long pause can still match.** For example, "don't",
  then more than 400 ms of quiet after local speech ends, then "stop talking". The two parts
  are separate utterances.
