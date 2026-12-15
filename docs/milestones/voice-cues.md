# Hands-free local voice cues

**M1 and M3 · implemented · checked 2026-12-15 with synthetic inputs.** Linux hey-jarvis standby gives local audible state feedback without a hosted greeting or extra model request. Physical speaker audibility, room echo, wake accuracy and provider behavior remain unverified. Manual and injected sources retain their previous behavior.

## Entry points and ownership

- [Linux voice](../../packages/voice/src/linux-voice.ts) owns one cue generation, optional synthesis, bounded outside-session replay and cancellation. The existing `onWakeReady` callback remains independent and source-compatible. Only conversation standby opts an arm into cues; local detector trials, calibration and audio checks do not.
- [Cue patterns](../../packages/voice/src/cues.ts) define the fixed cue kinds and generated PCM fallback. [Fixed speech](../../packages/voice/src/cue-speech.ts) optionally uses the fixed offline `/usr/bin/espeak-ng` binary and constant English phrases, never a selected program, requirement or download.
- [Session audio](../../packages/voice/src/session.ts) renders local frames on the current session's only player and uses exactly written PCM as its echo reference. Audible provider media, fresh speech, flush and release take priority. Silent transport does not displace cues, and local frames do not consume the pending real-reply timestamp.
- [Conversation host](../../packages/conversation/src/host.ts) maps actual engine transitions to cues: first valid scoring, detection before local consent, provider-active connection, the existing check-in, failed startup and ordinary end. The client still owns visible check-in text and any terminal bell policy.

## Invariants and decisions

Worker startup and hosted consent are not readiness. A threshold-crossing first score suppresses the obsolete scoring-ready sound. Only provider `started` can produce "I'm here". Consent denial, mute and disarm produce no connected or end acknowledgment; close audio never asserts remote acknowledgment or billing state.

Each conversation can play its end sound once. Mute, disarm and shutdown cancel that right immediately, even while the provider is closing or an end listener is running. Unmuting or rearming cannot restore the old sound. A new conversation gets its own end sound.

If the next listener scores while a normal end or failed-start tone is playing, `#cueWakeReady` waits for that replay and its reflection guard to finish. Only the sound waits. Scoring and `onWakeReady` continue immediately. A released listener or a changed cue generation discards the queued sound, so mute, shutdown and a new conversation still take priority.

The fixed `/usr/bin/espeak-ng` invocation receives only one constant English phrase, with no shell, inherited environment, arbitrary text, recording or device selector. Its stdout WAV is validated as mono 16-bit PCM and resampled to 48 kHz, bounded to 256 KiB, two seconds and 1.5 seconds of production with forced cleanup. Missing, invalid, entirely silent, oversized, failed or stalled output falls back while current. Cancellation is idempotent and rejects partial bytes even after a late zero exit. Every cue has a generated fallback. Cues retain no audio, text or identifiers and write no logs. See the [permission model](../security/permission-model.md) and [retention rules](../security/privacy-and-retention.md).

Outside a session, one replay owns output and wake activation is held until 200 ms after it ends. Advisory replay is separate from audio-check exclusivity and never prevents capture or connection. Fast detection can finish before a deferred session player takes ownership, with no overlapping children. During capture, local cues bypass provider activity, input, reply waiting, idle, interruption/drop and first-audible accounting. Silent media is consumed without displacing cues; audible media and genuine speech invalidate delayed work. Cue completion follows actual capture-clocked output, not a wall-clock estimate. Pending synthesis and playback are invalidated before lifecycle awaits and cannot cross into a replacement session.

The [speech decoder](../../packages/voice/src/cue-speech.ts) accepts the canonical 44-byte PCM header emitted by [eSpeak NG](https://github.com/espeak-ng/espeak-ng/blob/master/src/espeak-ng.c). Its stdout stream uses placeholder sizes because it cannot seek back to update the header. Accept only the matching RIFF and data size pair or exact file lengths. After a successful exit, measure duration from the bounded bytes actually received, never from a placeholder.

The Linux source selects wake sounds independently of the optional conversation authorization callback. The CLI still supplies that callback. Cancelling detection clears its pending completion and cue identity together. An immediate reply can interrupt the detection sound without suppressing a later check-in.

## Verification

The compiled CLI ran two simulated wake conversations without intervening keypresses. With saved grants and continuous silent provider packets, the output contained readiness, detection, connection, check-in and end tones in order. The first conversation ended after 20 seconds of quiet. The next ended on “sleep”. Each closed once and returned to local scoring. No duplicate terminal bell, overlapping playback or post-release capture frames were observed. The [saved gain transition](input-levels.md) has a separate limitation.

**PASS, synthetic only:** the compiled Linux adapter and conversation host ran 24 extended journeys with a fake recorder, worker, monotonic clock, provider and PCM sink. They verified first-score readiness; same-frame and warm detection; immediate saved-permission wake; held/denied local and hosted consent; active, failure, denial, check-in and idle-end transitions; two sleep/idle rearm cycles; transition mute; manual start over an outside cue; no cues in detector trials or manual mode; and exact fallback PCM. Fixed offline WAV success plus malformed, failed, silent, oversized, stalled and partial-late-output cases selected fallback or cancellation as appropriate, with child reaping. Continuous silent transport preserved connected and check-in cues and real response timing. Reflected cues produced no wake, speech, transcript, check-in answer or idle credit; immediate reply, early speech and real output during delayed synthesis or outside detection won. Cue and no-cue metrics stayed unchanged, and outside-player overlap was absent.

The saved-wake replay produced one connection, complete detection, connection and check-in sounds, and no overlapping players. The missing-executable path produced tones. Separate synthetic WAV fixtures exercise both fixed phrases with exact file lengths and streaming lengths, along with truncated, inconsistent, stereo and silent input.

With a simulated provider close held open, mute and disarm produced no further audio. A listener muting during end notification also produced no audio. Immediate rearm played only fresh readiness, and subsequent conversations still played their connection and end sounds.

A fast first score used to cut off the disconnect tone. In 20 consecutive synthetic rearm cycles, the sink received the complete disconnect tone followed by the complete ready tone, with no overlapping players. A separate early-score replay also covered failed starts. Releasing or replacing the listener, cancelling playback or shutting down prevented stale readiness audio.

Scoped voice and conversation build/lint/typechecks passed. The replay uses only synthetic executables and bytes; it did not invoke PipeWire, a physical device, model weights, a real synthesizer, an account or a provider.

**NOT VERIFIED:** actual loudness and phrase quality, physical room reflections, ordinary-install speech availability beyond the configured contract, real wake recognition, provider acknowledgment, billing and live connection behavior. Synthetic sink writes do not establish that a person heard a cue.

## Extension point

Change cue meanings only at the host transition mapping and [cue pattern table](../../packages/voice/src/cues.ts), then verify both outside wake gating and session metric isolation. A new spoken cue requires a fixed identifier and fallback in that same module, plus permission/privacy review. The next useful evidence is an owner-run physical listening check after integrated offline CLI verification; it requires separate hardware authorization.
