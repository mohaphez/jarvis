# Local wake and hosted session lifetime

**M1 and M3 · implemented · checked 2026-12-16 with synthetic inputs.** The terminal client has optional local wake, activity-aware hosted disconnect, an optional local check-in and connected-time reporting. Use [wake readiness](wake-readiness.md) to check setup offline. Spending limits remain a proposal. No monetary guarantee is available.

The exact multilingual control mappings below were checked separately on 17 December 2026
with compiled code and synthetic sessions. Model conversation follows the speaker and explicit
language switches where the selected model supports them. The engine and terminal stay English.
Live multilingual conversation quality and language switching are NOT VERIFIED by these checks.

## Current behavior and ownership

`jarvis run --hands-free` adds [spoken module authorization](voice-actions.md) to standby.
An offline run on 18 December 2026 rearmed after sleep and accepted a second synthetic wake.
Both this mode and `jarvis run --standby` resolve `$HOME/.local/share/jarvis/wake-models` when no directory
is supplied. An explicit `--wake-models` wins. Bare `run` stays manual. On 18 December
2026 a disposable terminal with injected audio selected the expected `hey-jarvis` path,
requested wake permission, and exited after denial without capture or a provider call.
The ready and connected prompts describe [local cues](voice-cues.md), not proof of playback.

1. [CLI owner](../../apps/cli/src/owner.ts) starts in manual mode unless standby is requested. [Standby setup](../typescript-cli.md#standby) requires a configured voice profile, an interactive terminal and an absolute directory of [approved model files](../../packages/voice/README.md#wake-model-files). No weights are bundled. Do not silently download or redistribute weights. The listed wake model has a non-commercial restriction.
2. [Wake detection](../../packages/voice/src/wake.ts) verifies the files and runs locally. Standby capture feeds only the detector. A wake stops that recorder. The conversation uses fresh capture, never the wake buffer. A user who speaks the whole request in one breath may lose words before connection. For now, wait for the connected prompt.
3. [Conversation host](../../packages/conversation/src/host.ts) and the CLI enforce separate wake, conversation microphone and exact destination choices. A wake is not consent. Before a new wake choice, the terminal explains that `yes`/`once` ends when that listener is released, `process` can rearm until the run exits, and `always` remembers only wake across launches; deny is the default and saved wake has a specific revoke command. Approval and saving are reported only after authorization succeeds. A spent once-only wake choice does not rearm. After a normal session end it explains that standby is off, `standby` requests a fresh wake choice, and Enter starts manually. That guidance is keyed to the ended session ID and suppressed for mute, shutdown, pending approval, unavailable wake configuration and failed sessions. Mute closes even local wake capture. A repeated wake must not create concurrent conversations.
4. The CLI run policy requests 20 seconds idle by default, accepts a runtime override within the existing 10–60 second `SESSION_LIMITS`, and caps it to a shorter profile without rewriting that profile. Library users retain the [profile defaults](../../packages/configuration/src/profile.ts): 60 seconds idle and 900 seconds total. Optional [voice usage limits](voice-usage.md) can shorten the absolute deadline and cap accepted starts per run. The absolute deadline never renews. Manual, wake and control starts use the same host and engine policy. An exhausted run disarms after its final session and cannot rearm through unmute; saved wake choices are unchanged.
5. The [engine idle policy](../../packages/core/src/idle.ts) owns monotonic connected-time, idle and check-in timers. Genuine local speech, audible playback or drain, and bounded whole phrases in the text-only fallback move the inactivity timestamp; a fresh check-in continuation also counts at bounded completion. Assistant or partial transcripts, silent media, status polls, open work and work completion do not. Once local speech boundaries are available, delayed text without a fresh local-speech turn cannot renew idle. Continuous genuine speech/playback can finish; stale indications and queued work cannot defer expiry. Activity updates timestamps without creating per-frame timers.
6. Check-in is off by default. When enabled, the engine emits one local event five seconds before the current idle deadline. The [terminal](../../apps/cli/src/screen.ts) displays “Do you want to keep talking?” and adds a bell for interactive manual and injected sources. Linux with `wake.mode === "hey-jarvis"` uses the host's [local speech or tones](voice-cues.md) instead of a duplicate bell. No hosted generation is requested. Slow or unavailable output cannot delay disconnect.
7. Only the first genuinely fresh user turn after the cue may answer it; completion time alone does not establish freshness. Every fresh outcome retires eligibility, including over-limit, unrecognized and non-ending-control turns. A complete yes or new request continues. A complete supported [refusal](../../packages/conversation/README.md#supported-control-phrases), sleep, or silence at the original deadline ends the session. Pre-cue or stale text and later unrelated no cannot answer. Text buffered before a later speech signal keeps its older origin: that speech retires the cue without promoting the prefix into an answer or idle activity. A genuine transcript delivered just before its own speech signal is therefore conservatively ineligible after speech boundaries exist; in-turn and adjacent-to-speech-end fragments remain eligible. Assistant text, negated phrases and partial input cannot answer the cue. Whole-phrase controls preserve negation and overflow protection without prefix truncation or early triggering; normal sleep and stop-talking retain their existing behavior. The response grants no permission and cannot reconnect; late answers and timers stay bound to their ended session.
8. On sleep or expiry, the engine invalidates the session, releases capture, flushes playback, cancels session work and clears text. Close the transport within the [fixed bounds](../../packages/core/src/bounds.ts). Return to local standby only if still armed and authorized. Otherwise remain disarmed or muted. No timer reconnects.
9. Every ended event reports connected elapsed milliseconds from provider start to local invalidation, excluding setup and close teardown. The terminal shows that duration and `confirmed`, `unconfirmed` or `not_connected` finalization. With diagnostics enabled, the latest attempt also records whether close was called, whether a close request reached the local peer, whether a valid `session.closed` arrived, bounded acknowledgment wait time, peer failures and a numeric close termination reason. These observations distinguish provider confirmation from local revocation, timeout, abort and peer release. This is neither billed time nor proof of provider-side release when closure is unconfirmed. Duration, status and event records contain no conversation content and are not persisted.

## Decisions and limits

Keep one engine policy for manual, wake and control starts. Providers and modules do not own separate idle watchdogs. The 20-second preset belongs to the CLI, not the stored profile or library default. The cue never feeds wake detection, counts as user speech or extends the deadline. Session-bound work still dies with the session; an approved Timer continues in the module. Only the [explicit Timer option](voice-actions.md#timer-voice-announcements) allows a finish to start a new session. The packaged replay verified fresh capture after the local alarm and no extra wake command.

Wake-lifetime copy comes from typed permission and session state, never transcript matching. Initial standby and an explicit `standby` command report warming until the current arm's first valid score; only that readiness callback says the detector is ready. Guidance never grants, saves, reconnects or rearms by itself.

### Refused wake conversation

A detection spends its detector: the listener stops its recorder before asking. Standby must never outlive that detector. The [host wake gate](../../packages/conversation/src/host.ts) handles every outcome other than an allowed conversation that is still current. These outcomes are a denial, a rejected or failed approval and an exhausted run. While the detector is still current, the gate leaves standby, which releases that detector and its microphone lease exactly once. If the [engine](../../packages/core/src/engine.ts) cannot accept an allowed wake start, for example because no provider route is available, it disarms in the same way. A refusal opens no conversation and consumes no start.

Rearming belongs to the [CLI owner](../../apps/cli/src/owner.ts), because it holds the wake grants. After an explicit denial for the current standby, it releases the detector itself. A one-use wake grant ends there, and the terminal shows the standby-off guidance. A process or saved grant is then checked without prompting. Only if it is still valid, and Jarvis is still at rest, unmuted, not shutting down and not answering another question, does the existing `standby` path arm a fresh detector. Readiness is still reported only after that detector's first valid score. A timeout, mute, stop, shutdown or a second open prompt never rearms. If the detector is still current, the gate disarms it truthfully, and the user can type `standby`. An answer that arrives after mute, unmute or a newer arm cannot release or rearm the newer detector. Neither layer ever turns a refusal into another permission prompt.

A stopped local connection is not proof of billing cessation. Track connection attempts, connected time and close confirmation separately from provider-reported usage. A time cap is not a monetary cap. Physical wake accuracy, terminal audibility on every terminal, provider-side termination on a missing acknowledgment and actual charges remain unverified.

Media revocation and the one-second acknowledgment limit are unchanged. A valid `session.closed` during the close request skips the wait. If it arrives before `session.started`, the startup outcome remains `43` (provider closed before start). Both `closeConfirmations` and `closeTermination` report `1` even if startup ends before the engine calls close. See [close diagnostic codes](../providers/typescript-live.md#startup-diagnostics).

## Verification and next change

### Multilingual whole-phrase controls

[`controls.ts`](../../packages/conversation/src/controls.ts) has one typed table for sleep,
stop-talking and check-in refusal. English identifiers and host lifecycle remain unchanged.
The [package guide](../../packages/conversation/README.md#supported-control-phrases) lists every
supported form across 11 languages. NFC, case, punctuation, established edge words and Arabic
yeh/kaf variants normalize locally. Script-significant marks remain. No model call, fuzzy match,
locale setting, permission or transcript storage is added. Private memory normalization is unchanged.

PASS, synthetic only, 17 December 2026: a disposable Node driver loaded the compiled controls
and real `ConversationHost` with a private monotonic clock, injected voice and provider sinks.
It checked every documented phrase and ran one sleep, stop-talking and fresh refusal per
language through the host. Sleep and refusal closed capture once; stop-talking silenced the
reply once and left the session open. It also checked the 399/400 ms gap, resumed speech,
split negation, extra text, accents and Hindi marks, assistant-only input, pre-cue and stale-prefix
input, partial and late answers, retired refusal eligibility, fragment and size overflow followed
by a control-shaped suffix, healthy recovery and clear. Diagnostics contained no phrase text,
and shutdown left no active timers. Provider snapshot age, provenance and overflow checks also
refused without calling the proposal handler. These checks do not prove physical speech recognition.

To replay, build and lint the conversation, providers and CLI packages serially, then run their
`typecheck` commands. Use a disposable driver with the real compiled host and injected sinks.
Start a synthetic session, advance 15 seconds to the cue, send local speech-start, the exact
phrase and speech-end, then advance 400 ms. Expect only a fresh supported refusal to close.
Repeat with assistant text and a pre-cue prefix and expect no refusal close. After each run,
shut down and check one capture release, no restart and zero timers.

Extend the local phrase table and its guide together. The separate CLI
[spoken Timer proposal adapter](voice-actions.md#spoken-timer-proposal-data) is not connected
to this host or production voice. Its next owner must supply complete-turn proof, delegation,
permission and trusted terminal approval before any action. No spoken refusal or agreement
can grant that authority.

The host must handle both an immediate throw from the approval callback and a rejected promise. For either failure, check that the spent detector is released once, standby is off and the start count is unchanged.

**PASS, synthetic only:** virtual-clock `run(ports, options)` journeys with counting fake providers, fake capture/playback, disposable profiles and terminal doubles verified the 20-second default, shorter-profile cap, invalid override refusal, five-second cue and opt-out default; fresh English/Persian yes/no and new requests, fragmented answers near speech-end, pre-cue and stale text including 100/399/400 ms stale-prefix/speech ordering, over-limit/unrecognized/non-ending-control turns, subsequent unrelated no, ordinary negation and whole-phrase controls, assistant and partial fragments; continuous speech, audible playback, stalled playback, open work and status polls; mute, sleep, duplicate wake, absolute cap and late answers. They also observed connected time excluding setup and all three finalization displays.

**PASS, synthetic only:** the real `LiveSession` with a fake peer and monotonic clock completed 17 close scenarios: prompt, synchronous and 999 ms acknowledgment; provider-initiated close; one-second timeout; abort during acknowledgment, delayed revocation and synchronous send; killed and after-revoke-send outcomes; peer loss; fatal errors before and during close; malformed close events; stalled local exit released by abort; close before start; duplicate close; diagnostics off; and numeric host-to-CLI validation and rendering. The replay observed one shared close path, one local peer release, no close request after revocation kill or abort, and no report when diagnostics were disabled. An unchanged replay failed before the new fields and before the synchronous-acknowledgment guard, then passed afterward.

**PASS, synthetic only:** compiled `runCli` journeys with fake providers, capture and playback covered fresh `yes`/`once`, `process` and `always` choices; deny, blank, unknown, timeout and failed-save refusals; saved-wake startup; wake-only revocation preserving other grants; two idle/sleep cycles for process and always; one-use release, explicit standby reauthorization and Enter fallback; mute, delayed or denied wake-conversation approval, changed hosted destination, connection failure, shutdown during consent and busy-profile refusal. Once stayed disarmed without guidance after mute or failure, while process and always rearmed without another hosted connection until a new wake. Separate terminal doubles checked the accessible check-in text and bell behavior for both cue modes. A real PTY replay also rejected typed-ahead consent, completed one once session, requested and denied a new wake choice, then started manually; it observed one wake arm/release and two provider opens/closes with two capture/playback releases. No audio device, provider service, account, credential, real profile or model file was used.

**PASS, synthetic only, refused wake conversation (2026-12-16).** These journeys used the compiled `runCli` with the real Linux adapter and a recorder process per arm. The fakes were `pw-cat`, `wpctl`, cue speech and the wake worker, with an injected provider:
- `once` followed by a denied conversation: status became `ready`, standby off and microphone not in use, with zero live recorders, no new arm and no provider. The one-use guidance appeared, and an ordinary manual start then opened one conversation.
- `process` and `always`: the denial armed exactly one fresh recorder, readiness returned after scoring, and status showed standby. A second synthetic detection asked again, its approval opened one conversation, and standby resumed after `sleep`.
- Mute during the prompt left status muted with no recorder; unmute rearmed the process grant.
- `stop` and `quit` during the prompt disarmed without rearming.
- A wake while a manual prompt was open released the spent recorder without a second prompt. The manual approval then started from a disarmed state.

The base revision reported `standby: listening` with zero live recorders and could not detect again. Host-level probes with an injected voice covered further cases:
- A rejected approval: one release, disarmed, no start consumed.
- An exhausted run: no prompt after its final session.
- A late allow after mute and unmute: no conversation.
- A stale deny: the newer detector kept.
- The current deny: the newer detector released once.
- An allowed wake with no provider: disarmed, no start consumed.
- Shutdown during the prompt: one release, no conversation.
- An allowed wake: one conversation, then standby returned.

To replay the journey, use an injected provider and local voice with the real CLI `run` function and a monotonic fake clock. Start without wake and assert zero connections; start once and emit provider `started`; advance to one millisecond before and then past each deadline; drive whole user transcript phrases and local activity signals; assert one close, capture/playback release and no later restart. Use separate synthetic runs for check-in off/on, a shorter profile, an invalid override, mute, sleep and an unconfirmed close.

**NOT VERIFIED:** actual wake accuracy, wake-to-first-word loss, physical terminal/speaker behavior, idle billing and provider-side termination without acknowledgment. The two reported live closes have no event trace, so their causes remain unknown. No hardware, live provider, account or real profile was used.

Change inactivity timing in `SessionIdle` and answer eligibility in the conversation host. Change refusal release in the host wake gate and grant-based rearm in the CLI owner together. Releasing in both, or rearming from the host, would double-release or bypass grants. Change wake-lifetime explanations in the CLI owner and read-only preflight together, and check-in cue selection at the CLI owner/terminal seam; verify manual, control and wake starts together. The next physical check is the [one-shot offline trial](wake-readiness.md) on approved hardware, followed by measuring false wakes in silence, speech and speaker playback. Any billed trial requires separate approval.
