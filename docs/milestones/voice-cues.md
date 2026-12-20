# Hands-free local voice cues

**M1 and M3 · implemented · checked 2026-12-18 with synthetic inputs.** Linux hey-jarvis standby gives local audible state feedback without a hosted greeting or extra model request. A trusted in-process host can request a fixed revocable Timer alert, including in manual mode after a conversation ends. The [owner terminal](background-work.md#production-owner-timer) can request this cue once per completed Timer when the owner chose alerts. Physical speaker audibility, room echo, wake accuracy and provider behavior remain unverified. Ordinary transition cues remain absent in manual and injected sources.

## Entry points and ownership

- [Linux voice](../../packages/voice/src/linux-voice.ts) owns one cue generation, optional synthesis, bounded outside-session replay and cancellation. The existing `onWakeReady` callback remains independent and source-compatible. Only conversation standby opts an arm into cues; local detector trials, calibration and audio checks do not.
- [Cue patterns](../../packages/voice/src/cues.ts) define the fixed cue kinds and generated PCM fallback. [Fixed speech](../../packages/voice/src/cue-speech.ts) optionally uses the fixed offline `/usr/bin/espeak-ng` binary and constant English phrases, never a selected program, requirement or download.
- [Session audio](../../packages/voice/src/session.ts) renders local frames on the current session's only player and uses exactly written PCM as its echo reference. Audible provider media, fresh speech, flush and release take priority. Silent transport does not displace cues, and local frames do not consume the pending real-reply timestamp.
- [Conversation host](../../packages/conversation/src/host.ts) maps actual engine transitions to cues: first valid scoring, detection before local consent, provider-active connection, the existing check-in, failed startup and ordinary end. The client still owns visible check-in text and any terminal bell policy.
- [Trusted Timer entry point](../../packages/conversation/README.md#trusted-local-timer-alert), `ConversationHost.timerAlert(authority: AbortSignal): boolean`, rechecks the canonical safe pause and asks the production Linux source for a fixed Timer cue. The optional Linux method preserves existing adapters. No remote command exposes it.

## Invariants and decisions

Worker startup and hosted consent are not readiness. A threshold-crossing first score suppresses the obsolete scoring-ready sound. Only provider `started` can produce "I'm here". Consent denial, mute and disarm produce no connected or end acknowledgment; close audio never asserts remote acknowledgment or billing state.

Each conversation can play its end sound once. Mute, disarm and shutdown cancel that right immediately, even while the provider is closing or an end listener is running. Unmuting or rearming cannot restore the old sound. A new conversation gets its own end sound.

If the next listener scores while a normal end or failed-start tone is playing, `#cueWakeReady` waits for that replay and its reflection guard to finish. Only the sound waits. Scoring and `onWakeReady` continue immediately. A released listener or a changed cue generation discards the queued sound, so mute, shutdown and a new conversation still take priority.

The fixed `/usr/bin/espeak-ng` invocation receives only one constant English phrase, with no shell, inherited environment, arbitrary text, recording or device selector. Its stdout WAV is validated as mono 16-bit PCM and resampled to 48 kHz, bounded to 256 KiB, two seconds and 1.5 seconds of production with forced cleanup. Missing, invalid, entirely silent, oversized, failed or stalled output falls back while current. Cancellation is idempotent and rejects partial bytes even after a late zero exit. Every cue has a generated fallback. Cues retain no audio, text or identifiers and write no logs. See the [permission model](../security/permission-model.md) and [retention rules](../security/privacy-and-retention.md).

Outside a session, one replay owns output and wake activation is held until 200 ms after it ends. Advisory replay is separate from audio-check exclusivity and never prevents capture or connection. Fast detection can finish before a deferred session player takes ownership, with no overlapping children. During capture, local cues bypass provider activity, input, reply waiting, idle, interruption/drop and first-audible accounting. Silent media is consumed without displacing cues; audible media and genuine speech invalidate delayed work. Cue completion follows actual capture-clocked output, not a wall-clock estimate. Pending synthesis and playback are invalidated before lifecycle awaits and cannot cross into a replacement session.

The [speech decoder](../../packages/voice/src/cue-speech.ts) accepts the canonical 44-byte PCM header emitted by [eSpeak NG](https://github.com/espeak-ng/espeak-ng/blob/master/src/espeak-ng.c). Its stdout stream uses placeholder sizes because it cannot seek back to update the header. Accept only the matching RIFF and data size pair or exact file lengths. After a successful exit, measure duration from the bounded bytes actually received, never from a placeholder.

The Linux source selects wake sounds independently of the optional conversation authorization callback. The CLI still supplies that callback. Cancelling detection clears its pending completion and cue identity together. An immediate reply can interrupt the detection sound without suppressing a later check-in.

### Revocable Timer pattern

In [hands-free mode](voice-actions.md) the host also accepts `timer-started` for the
original active conversation only after correlated start progress. Two rising notes
introduce “Your timer’s set.”. After a saved result, `timer-complete` uses the alarm followed by
“Your timer’s up.”. A later status question can play `timer-elapsed` without the alarm.
Remaining time, idle, pending, refusal, clarification questions and unconfirmed status use
the [closed vocabulary](../../packages/voice/src/timer-phrases.ts); the local clarification
speech phrase for the unit question is the shorter “Which time unit?” that fits the pinned
Flite clip bound, with “How long should the timer be?” unchanged. Both the original 151-clip
manifest (`2283d3751cedd2ffb482a66ecc843de0987a644e7f24993802e88589525f0b8c`) and the
compatible 153-clip manifest (`d7f164c494e5b94608c80eca5952121e0454c68418076588c0ee373b80831abe`)
and the compatible 156-clip manifest (`ec450b03fbec358d660dc3daa417ea912d1db12215602394469d14031582a4bb`)
adding `timer-status`, `timer-cancelled` and `timer-ask-target` are accepted after digest
verification; a missing clip falls back to eSpeak NG or generated tones. With pack3 those
three newer cues use pinned clips and need no espeak-ng; no fixed clip is missing after pack3. Status, start, refusal
and clarification cues normally wait for a safe pause so a hosted reply can finish first;
in a still-open conversation the owner allows one bounded local fallback after 600 ms when
no hosted reply has started. If that attempt is refused the terminal reports the fixed
status or question and an actionable audio-unavailable line instead of claiming delivery.
Status and start cues require an active session. Completion can also play during standby
with the one-time safe-pause claim. The default stays local.

The current 157-clip pack also says “Yes, your timer finished” and “I’ve stopped
your timer”. Its manifest SHA-256 is
`dde21cbc7aed22bb7e89e8d49344f96c2dfb02bf1f4aa1183b6336ef6c52beab`.
Place this pack in a directory named by that digest under the normal speech folder
to preserve a running older version. The decoder tries it first and accepts the
earlier flat packs. In the [opted-in flow](voice-actions.md#timer-voice-announcements)
a standby completion plays the alarm before connecting. On 20 December a packaged
software sink received 22 alarm frames followed by a distinct 22-frame synthetic
greeting and a later local status clip. Physical output remains unverified.

For offline speech, build the voice package and run
`node packaging/linux/timer-speech.mjs OUTPUT_DIRECTORY` with Flite 2.2 and the slt voice.
The [generator](../../packaging/linux/timer-speech.mjs) creates a manifest and fixed WAVs.
Check the manifest SHA-256 against the decoder pin before placing the directory at
`~/.local/share/jarvis/timer-speech`. This optional pack is separate from the Linux bundle.
The runtime verifies both the manifest and selected clip, then falls back to local eSpeak NG
and finally tones if needed. No user text or module output enters a synthesizer.

On 18 December 2026 all 151 pinned clips decoded. Simulate a start, second wake and
status lookup with the real sandbox. The sink received 82 start frames and 93 frames
for 58 seconds left. With no conversation, the Linux adapter wrote the full 91-frame
completion cue to a silent pipe. Physical audibility and echo remain unverified.

For automatic completion, the caller first claims once, validates opt-in, the exact elapsed Timer receipt and current
privacy, then calls with a live `AbortSignal`. The host reuses `pause()` to admit only `ready`
or `resting`. The Linux adapter refuses cue/replay conflicts and requests made while a
released session player is still exiting. An accepted alert owns one generation until
finish or cancellation. There is no saved, queued or retried alert. `true` means acceptance
only; unavailable output or any later interruption may prevent delivery.

The default nonverbal expiration pattern is 600 ms, 30 frames and 57,600 bytes at 48 kHz mono signed-16-bit PCM. It uses
only fixed tones and silence, with no text, duration, path, supplied audio or synthesis. It
reuses the existing output owner and echo/reflection rules. A new session, local transition
cue, genuine user speech, provider output, mute, disarm or shutdown permanently invalidates
the work before lifecycle awaits. The owner must abort synchronously on lock or permission
revocation. The abort handler detaches on finish or replacement and is generation-bound, so
an old authority cannot cancel a later cue. No new permission, claim, scheduler, provider
request or capture is created here. See the [permission model](../security/permission-model.md)
for the caller's obligations.

## Verification

The compiled CLI ran two simulated wake conversations without intervening keypresses. With saved grants and continuous silent provider packets, the output contained readiness, detection, connection, check-in and end tones in order. The first conversation ended after 20 seconds of quiet. The next ended on “sleep”. Each closed once and returned to local scoring. No duplicate terminal bell, overlapping playback or post-release capture frames were observed. The [saved gain transition](input-levels.md) has a separate limitation.

**PASS, synthetic only:** the compiled Linux adapter and conversation host ran 24 extended journeys with a fake recorder, worker, monotonic clock, provider and PCM sink. They verified first-score readiness; same-frame and warm detection; immediate saved-permission wake; held/denied local and hosted consent; active, failure, denial, check-in and idle-end transitions; two sleep/idle rearm cycles; transition mute; manual start over an outside cue; no cues in detector trials or manual mode; and exact fallback PCM. Fixed offline WAV success plus malformed, failed, silent, oversized, stalled and partial-late-output cases selected fallback or cancellation as appropriate, with child reaping. Continuous silent transport preserved connected and check-in cues and real response timing. Reflected cues produced no wake, speech, transcript, check-in answer or idle credit; immediate reply, early speech and real output during delayed synthesis or outside detection won. Cue and no-cue metrics stayed unchanged, and outside-player overlap was absent.

The saved-wake replay produced one connection, complete detection, connection and check-in sounds, and no overlapping players. The missing-executable path produced tones. Separate synthetic WAV fixtures exercise both fixed phrases with exact file lengths and streaming lengths, along with truncated, inconsistent, stereo and silent input.

With a simulated provider close held open, mute and disarm produced no further audio. A listener muting during end notification also produced no audio. Immediate rearm played only fresh readiness, and subsequent conversations still played their connection and end sounds.

A fast first score used to cut off the disconnect tone. In 20 consecutive synthetic rearm cycles, the sink received the complete disconnect tone followed by the complete ready tone, with no overlapping players. A separate early-score replay also covered failed starts. Releasing or replacing the listener, cancelling playback or shutting down prevented stale readiness audio.

Scoped voice and conversation build/lint/typechecks passed. The replay uses only synthetic executables and bytes; it did not invoke PipeWire, a physical device, model weights, a real synthesizer, an account or a provider.

The Timer journey used compiled Linux voice and ConversationHost with an injected provider
and private synthetic capture/output pipes. In manual mode, one conversation ended with no
ordinary tones. A fresh request from `resting` produced exactly 57,600 bytes once and opened
no additional capture or provider. Pre-render abort produced no child. Mid-playback abort,
mute, disarm and shutdown cut playback short, detached the authority handler and did not
replay after unmute. An old abort did not interrupt a newer complete pattern. Starting a new
session discarded pending Timer work and left that session silent.

Startup, initial silence, unanswered turns, speaking and assistant playback refused the
request; `ready` accepted on the existing session player. Genuine synthetic speech and
provider output cancelled it. Cue and replay conflicts refused it. A failing output emitted
zero PCM despite request acceptance. A helper ignoring termination was forcibly reaped and
shutdown settled in about one second. Synthetic wake scores remained blocked during the
outside Timer and reflection guard, then opened one session. These checks used a stub
inference worker and fixture model digests, not model inference or physical wake detection.

With the manual session player held open for 300 ms after release, an immediate Timer
request returned `false` without opening a second player. The refusal did not replay.
After the player exited, a fresh request on the same host produced the complete 57,600-byte
pattern once, without another capture or provider connection.

Monitoring also found an existing ordinary end-transition limitation: its replay can open briefly before the
released session player's process exits. The same condition reproduced on the preceding code
without any Timer call. Process lifetime overlap does not establish audible overlap; this
ordinary transition remains a separate follow-up.

**19 December 2026 synthetic Timer trace with fixed local speech:** a compatible 153-clip
pack (manifest SHA-256 `d7f164c494e5b94608c80eca5952121e0454c68418076588c0ee373b80831abe`)
was copied into each disposable `HOME/.local/share/jarvis/timer-speech` and verified by digest
before playback. Through the production host and CLI owner, one real 60-second sandbox
countdown produced six accepted sink bursts in this order: a two-frame assistant backchannel,
79 audible frames for start (the 18-frame rising tone prefix plus the 64-frame clip), 84
audible frames for running status after idle disconnect (the one-second-later `timer-second-38`
clip), 83 audible frames for completion while resting (the 30-frame alarm plus the 61-frame
clip), 66 frames for elapsed status at the next wake, and 71 frames for idle status after
restart. Start and finish bursts were about 59.5–60.1 seconds apart in the synthetic sink
measurement; the packaged Linux build matched the source path. The same fixed-clip journey
proved refusal (85 frames), duration question (98), unit question (58), singular start (79),
completion (83), elapsed (66) and repeated fresh status (74/66) in the boundary driver, and
overlap retry/fresh start with 250 ms and 750 ms splits in the overlap driver;
`Which time unit?` is the fixed speech phrase while the terminal still shows “Seconds,
minutes, or hours?”. A separate packaged run with no speech pack kept the prior generated
tone-fallback evidence: six bursts with frame counts 2/15/7/22/7 and 55 audible frames.

**NOT VERIFIED:** actual loudness and phrase quality, physical room reflections, ordinary-install speech availability beyond the configured contract, real wake recognition, provider acknowledgment, billing and live connection behavior. Synthetic sink writes do not establish that a person heard a cue.

## Extension point

The installed Timer host supplies authorization, verified receipts, unique notification
claims, safe-pause routing and synchronous revocation. Audio cannot establish them.

Change cue meanings only at the host transition mapping and [cue pattern table](../../packages/voice/src/cues.ts), then verify both outside wake gating and session metric isolation. A new spoken cue requires a fixed identifier and fallback in that same module, plus permission/privacy review. The next useful evidence is an owner-run physical listening check after integrated offline CLI verification; it requires separate hardware authorization.

## Module event cues (19 December 2026)

Timer 0.3.0 cues now follow authoritative module events rather than host-elapsed job notices. The closed Timer vocabulary adds `timer-ask-target` (“Which timer?”), `timer-cancelled` (“I’ve stopped your timer.”) and `timer-status` (“Here is the timer status.”); when the pinned speech pack lacks a clip, the existing bounded eSpeak/tone fallback is used. Start, status, cancel, clarification and completion each have one local cue attempt at a safe pause with explicit failure output; completion is permitted while resting and deferred across mute until a safe unmuted pause or expiry. No title, ID or module text enters synthesis. Synthetic 60-second PTY evidence and cue-refusal/mute behavior are in [local module service](local-module-service.md); physical audibility remains unverified.

On a recognized action turn, suppressed model frames never enter the shared audio player. This preserves a local cue already playing. A synthetic overlapping reply produced no model frames at the sink and the start cue remained audible in the PCM trace.

The 157-clip pack adds `timer-upgrade` (“Timer needs an update.”). The three previous
manifest digests remain supported. A missing clip uses the existing local synthesis and
failure-tone fallback. A packaged replay after skipping the upgrade delivered two local
cues for two requests without playing either injected model confirmation. Physical speaker
output remains unverified.
