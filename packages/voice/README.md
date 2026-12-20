# @jarvis/voice

Local voice for Jarvis on Linux: microphone and speaker through PipeWire's `pw-cat`, offline
"Hey Jarvis" wake detection, speech activity that ignores Jarvis's own playback, local
interruption and bounded playback. It implements the `LocalVoice` port of `@jarvis/core`.

## Use

```ts
import { SessionEngine } from "@jarvis/core";
import { createLinuxVoice } from "@jarvis/voice";

const voice = createLinuxVoice({
  wake: { mode: "manual" }, // or { mode: "hey-jarvis", modelDirectory: "/abs/path", threshold: 0.5 }
  onFault: (fault) => {
    // Capture or playback faults: end the session. Wake faults: wake stays off until re-armed.
    void engine.stop();
  },
});
const engine = new SessionEngine({ profile, voice, providers, policy });
// ...
await voice.close(); // stops every pw-cat child and wake worker, waits at most 3 s
```

`createLinuxVoice` validates every option before it returns and throws a `VoiceError` with a
code. Other options:

- `inputTarget` and `outputTarget`: a PipeWire node serial or name. Without them, the desktop
  defaults are used.
- `pwCat`: an absolute path. The default is `/usr/bin/pw-cat`.
- `environment`: where `XDG_RUNTIME_DIR`, `PIPEWIRE_RUNTIME_DIR` and `PIPEWIRE_REMOTE` are read
  from. pw-cat receives no other variables.
- `inputVolume`: optional explicitly opted-in opaque per-input levels, `wpCtl` and a status
  callback. Without it the adapter performs no `wpctl` work. With it, source resolution pins the
  recorder to one actual node and one lifecycle owner shares that snapshot, applying only a
  matching safe source level with identity/current-gain revalidation and readback. The last
  capture release conditionally restores; manual changes, recycled IDs, monitors and ambiguous
  sources are never overwritten, and mute/routing stay untouched. Resolution/tool failure falls
  back to ordinary unadjusted capture. `close` waits for bounded process reaping and restoration.
- `onWakeReady`: optional scoring notification, independent of local sounds. It runs once per
  current arm after the first finite score in 0..1, including after a rearm. Worker startup and
  warmup replies do not call it, and released, stale or faulty listeners cannot call it later.
  Callback failures are contained and do not change detection or cleanup. If any readiness or
  score observer releases its listener, dispatch stops immediately: no later observer or wake runs.

### Hands-free local cues

Conversation standby using this adapter with `wake.mode: "hey-jarvis"` has short local cues for
first valid scoring, actual detection, provider-active connection, the optional existing check-in,
failed startup and ordinary session end. Detection feedback precedes the local conversation-consent
decision. Only the provider's `started` transition enables the connected cue; consent, capture and
connecting never do. Consent denial, mute and disarm stay silent. Manual mode, injected adapters,
`wake check`, `wake test`, `wake calibrate` and `audio check` do not start these cues.

Every cue has a distinct generated signed-16-bit PCM fallback, so an ordinary install needs no
speech software. When `/usr/bin/espeak-ng` is installed, Jarvis uses only that fixed offline binary
for `connected` ("I'm here") and `check-in` ("Do you want to keep talking?"). It writes WAV to
stdout; Jarvis accepts only mono 16-bit PCM and resamples it to 48 kHz. The invocation has no shell,
inherited environment, arbitrary text, microphone input or device selection. Output is limited to
256 KiB and two seconds, production to 1.5 seconds, with bounded cancellation and child reaping.
Missing, malformed, silent, oversized, failed or stalled output selects the fallback while current;
cancellation accepts no late or partial bytes. Nothing is downloaded, recorded, persisted or
logged, and speech failure never becomes a provider or device fault.

Outside a session one bounded replay owns the speaker. Wake activation is deferred during an
outside cue and for 200 ms afterward so its reflected sound cannot wake Jarvis. Capture and
connection never wait for advisory sound. On a fast wake, detection audio can finish before the
session player opens; capture starts immediately and player ownership transfers only after the old
child exits. Session-local cue completion, not elapsed wall time, orders the next cue. During
capture the current session's only player renders cue frames and exactly the frames written are
the echo reference. Fresh user speech or audible provider audio takes priority; silent transport
keeps its cadence without displacing a cue or filling the provider queue. Local cues never enter
the provider queue or microphone input and produce no assistant activity, idle renewal, reply
waiting, interruption/drop counts or first-audible timing. A local cue also leaves the pending
speech-end timestamp for the real reply. Lifecycle changes invalidate pending synthesis before
awaiting cleanup; cue output failures are contained.

### Timer voice handoff

The [optional hosted follow-up](../../docs/typescript-cli.md#timer-voice-announcements)
waits for the local alarm and reflection guard via `outsideCueDone()`. This wait belongs
to the Timer path only. Normal wake, mute and shutdown keep priority. The voice adapter
plays the alarm and cannot authorize a connection.

### Trusted local Timer alert

The production Linux adapter also implements the optional
`timerAlert(authority: AbortSignal, cue?: TimerCue): boolean` method. During the original
session, `timer-started` requests fixed local speech or two rising tones after verified
start progress. Active sessions can also request one of the fixed
[Timer status, refusal or clarification phrases](../../docs/milestones/voice-cues.md#revocable-timer-pattern);
the local unit-question speech phrase is “Which time unit?” and the terminal text remains
“Seconds, minutes, or hours?”. Fixed speech playback verifies either the original 151-clip
manifest or the compatible 153-clip manifest by SHA-256 before use; missing or invalid clips
fall back to eSpeak NG or generated tone patterns.
Hands-free completion uses `timer-complete` with an alarm and optional local speech.
Expiration can interrupt a Timer cue. The default is one fixed nonverbal Timer
expiration pattern, 600 ms of generated 48 kHz mono signed-16-bit PCM. It accepts no text,
duration, resource path or audio. It uses no speech synthesizer, provider or microphone.
This separate entry point works in manual mode without enabling ordinary transition cues.

The trusted in-process caller must first claim the notification once and validate its opt-in,
exact elapsed Timer receipt and privacy eligibility. Use [ConversationHost.timerAlert](../conversation/README.md#trusted-local-timer-alert)
to enforce the current conversation pause. Pass a live signal and abort it synchronously on
lock or authority revocation. Audio owns neither permissions nor the one-time claim.

`false` refuses an aborted signal, a closed adapter, an existing cue or replay, or a previous
session or replay player that has not exited. A resting conversation can still have a player
shutting down. `true` accepts current work only. Output may fail or the session may cease to be safe;
neither acceptance nor synthetic PCM writes prove audible delivery. There is no retry or queue
of future alerts. Authority abort, lifecycle cancellation, a new session, ordinary feedback,
user speech and provider audio can discard it permanently. It uses the existing session player
or bounded outside replay and wake-reflection guard. The authority handler belongs to that cue
generation and detaches on finish, cancellation or replacement, so a late abort cannot stop a
new cue. The CLI supplies the authority for the installed Timer.

`voice.metrics()` returns cumulative numeric counters: drops, underruns, interruptions, gate
recoveries, output and reply timing. Its counters keep their lifetime meaning (including audio-check
capture-drop deltas); timing and gauge fields describe the latest session. `voice.conversationMetrics()`
separately returns a copy for the `active` conversation or the frozen `latest-completed` one, and `null`
before the first. Rejected frames are counted as audible or silent, during or after the local speech
segment. `playbackAudibleFrames` counts non-silent frames accepted by the output pipe, not samples
proven to reach a physical speaker. Frame counts are not lost-speech durations. The adapter never logs
these numbers or any audio.

### Local audio check

`AUDIO_CHECK`, `checkMeters`, `assessCheck` and `speechMarginDb` measure a quiet phase and a
speech phase of session capture: level, peak, clipped samples, audible frames and the frames the
speech detector confirms, plus findings judged by the speech detector's own minimum level and
6 dB margin. The two phase meters share one detector, so each frame is counted in the phase
that measured it. A loud quiet phase (`loud_background`) is reported apart from speech the
detector confirmed in it (`quiet_phase_speech`). They keep one number per frame, never samples. `voice.replay(frames, signal)` plays frames once through a fresh pw-cat
player, only when no session audio or wake listener is open and after earlier children have
exited, so the microphone is closed first. It is paced in real time, bounded by its length plus
2 s and cancelled by the signal or `close`. The caller owns and clears the frames.

## Behavior

- **Standby:** a dedicated pw-cat recorder feeds an inference worker in 80 ms chunks.
  - Cold audio is not queued while model sessions start. Only the existing fixed chunk is kept;
    these startup chunks are not counted as inference drops. Once ready, at most four chunks are
    outstanding and later chunks are dropped and counted.
  - Signal levels are scanned and score samples allocated only when an `onScore` consumer exists;
    ordinary unobserved standby does not perform RMS work.
  - Sixteen embeddings from real audio are required before the first score. `onWakeReady` reports
    that scoring milestone, not merely worker startup.
  - The first score at or above the threshold wakes once and stops that recorder.
  - A score outside 0..1 is a fault, never a wake.
  - Standby audio is never passed to a session: each session starts a new recorder.
  - With `mode: "manual"`, standby opens no microphone at all.
- **Session:** each 20 ms capture frame is one device tick. It renders one playback frame and
  writes it to the output, removes the echo of that rendered audio from the capture, detects
  speech, then queues the capture for its single reader.
  Local cue frames use this same render path but stay outside provider playback accounting.
- **Echo:** the rendered audio is the reference.
  - One echo path with a delay up to 500 ms and a gain up to +12 dB is found by correlation,
    subtracted from its first highly correlated proposal, then confirmed and tracked.
  - The echo energy the subtraction leaves (reflections, room tail, drift, a path not yet
    found) is estimated from the rendered frame energies at every delay up to 500 ms. Echo not
    learned yet is bounded once for one unknown delay, at the loudest rendered frame (the level
    the previous gate used), and each frame quieter than that lowers the bound for the delays it
    rules out. The learned estimate only rises on frames that correlate with the playback on a
    confirmed path or at a repeated delay, so speech over playback is not learned as echo. During
    acquisition, a repeated delay also contributes the coherent share of the current residual,
    covering first-arrival reflections without changing the confirmed-path double-talk rule.
  - Local speech must be 6 dB above that estimate, above the adaptive noise floor and above
    about -40 dBFS.
  - The learned levels are numbers, not audio, and are cleared with the session's capture. The queue holds 100 ms; the oldest
  frames are dropped first.
- **Playback:**
  - Playback starts after a 100 ms reserve. An underrun raises the reserve by 20 ms, up to
    200 ms.
  - The queue never holds more than 240 ms. A frame that does not fit is refused.
  - `flush` discards the queue synchronously.
  - Playback counts as drained once every queued audible sample has played and 200 ms of
    silence followed. This holds even when the provider keeps sending silent frames, so the
    session's idle timeout still applies.
- **Local interruption:** the adapter is the session's only interruption authority on this path
  (`interruption: "local-speech"`), so provider adapters do not flush playback on transcripts.
  - The user counts as voicing for 60 ms after each confirmed speech frame. Voicing while audible
    audio is queued, or audible audio arriving while the user is voicing, interrupts it: the
    queue is discarded and incoming audio is held. The order of a provider flush and the speech
    onset does not matter.
  - The 200 ms quiet hangover that ends a speech segment is not voicing, so a reply that starts
    right after the user stops talking plays.
  - The hold never ends during local speech. First output that begins during a speech segment
    after old audio drained may continue at `speech-ended`. After an actual old reply was interrupted,
    a new burst gets that recovery only after 500 ms of consecutive silent provider frames; an
    audible frame restarts this count, and elapsed time in a stalled feed does not advance it.
    Recovered audible frames do not keep refreshing the stale-stream timestamp. Other holds end on
    the first frame that follows 200 ms without audible input when the interrupted reply had already
    gone quiet by the end of speech, or 500 ms when that reply was still arriving after speech ended.
    Silent frames never extend either wait. A provider `flush` empties the queue but does not end the hold.
  - `silence()` (the engine's `silenceReply`, used for a spoken "stop talking") holds the
    reply that is playing the same way, but never enables continuous-burst recovery.
  - Each confirmed speech segment's end is reported as `speech-ended`.
  - Residual: raw audio frames carry no reply identity. An interrupted reply that pauses for
    200 ms or more across the end of local speech and then resumes plays as if it were new. After
    500 ms of actual provider silence during speech, an old reply resuming as a different burst is
    indistinguishable from a fresh reply and uses the same recovery. Brief pauses, including one
    silent frame in the detector hangover, stay held. No provider reply boundary is inferred from transcripts.
- **Faults:** `onFault` is called once per resource for each of these:
  - pw-cat exits;
  - no capture frame arrives within 3 s of start, or within 500 ms after the previous one;
  - playback stays backed up for 500 ms;
  - wake inference fails.

  Release stops a child with SIGTERM, then SIGKILL one second later.

## Wake model files

Jarvis does not download or bundle wake models. Install these openWakeWord v0.5.1 files into
one directory you own. They are verified by SHA-256 against `APPROVED_WAKE_MODELS`:

- `melspectrogram.onnx` and `embedding_model.onnx`: Apache-2.0.
- `hey_jarvis_v0.1.onnx`: CC BY-NC-SA 4.0, which means non-commercial use only. Check that the
  license fits your use before installing it.

Inference runs in a worker thread on ONNX Runtime Web's WebAssembly backend (MIT), with one
thread, offline.

### Check files and try detection locally

```sh
models="$HOME/.local/share/jarvis/wake-models"
jarvis wake check --wake-models "$models"
jarvis wake test --wake-models "$models"
```

`wake check` is read-only and does not open a microphone or contact a provider. It verifies the
three approved regular files without following final symlinks, rejects special files without
waiting, enforces the 2 MiB per-file limit and checks each SHA-256 digest. It also reads the
validated profile and saved permissions to explain whether the voice route is supported and
which separate wake, conversation and exact hosted-destination choices would still prompt.
Missing, unsafe or malformed configuration is not permission. Pending recovery or decisions that
change during inspection suppress all saved choices without modifying either file; the normal
owner still performs recovery under its lock. Saved choices do not prove that a process or grant
is active. A successful file check does not measure device support, wake
accuracy, false wakes or audio quality.

`wake test` is separate from preflight and ordinary standby. Under the profile ownership lock,
it asks for fresh typed `yes` consent, then arms one local detector for at most 15 seconds.
Detection, timeout, denial, closed input, cancellation, signals or a fault release the detector
and local audio without rearming; late or duplicate callbacks cannot start another trial. It
does not save a grant, apply input volume, read credentials, start a provider or begin a
conversation. No pre-wake audio, transcript, recording or upload is produced. A detected wake
proves that adapter path only, not physical recognition accuracy. Ordinary `jarvis run` remains
the manual-start path when models are absent.

`wake test` and `run --standby` accept an explicit `--wake-threshold <decimal>` from 0.10 through
0.99; equality wakes and omission keeps 0.5. The value is process-local and is never saved. A lower
threshold can open paid sessions accidentally. Reports and guidance preserve the exact accepted
decimal, including values with more than two decimal places.

`wake calibrate --wake-models <absolute-directory>` freshly consents to one bounded quiet control
and three separately prompted, freshly armed attempts. It waits for valid scoring before measuring,
and tells the user to speak only after that readiness notification,
uses measurement mode so even a threshold-crossing sample cannot activate, and keeps only bounded
numeric summaries: score count and peak, threshold, warmups, drops and peak chunk level. A threshold
is recommended only with at least four scores per interval, no drops, peak separation of at least
0.15 from quiet, no more than 0.15 spread across attempts, and conservative quiet/peak margins.
Otherwise the current threshold stays unchanged. The command leaves gain alone, saves nothing and
prints an offline `wake test` command to try before standby. Non-Linux adapters remain compatible;
adapters without score observations time out without a recommendation.

A `once` standby choice is spent when wake capture releases and never automatically reopens.
Process or saved choices can rearm only while their documented lifetime and policy still allow
it. See the [wake-readiness feature record](../../docs/milestones/wake-readiness.md) for current
synthetic evidence and limitations.

## Limits

- **Linux and PipeWire only.** The adapter needs `pw-cat` and a little-endian system.
- **Verified with synthetic streams only.** Acoustic echo removal is single-path with an energy
  estimate of what remains, and speech detection is energy based. Neither has been verified
  with real speakers, microphones, Bluetooth links or rooms. Loud steady background noise can
  count as speech for a few seconds. In a strongly reverberant room, speech over loud playback
  must be well above the remaining echo to interrupt. This is not a full acoustic echo
  canceller such as PipeWire's echo-cancel module.
- **No provider cancellation.** A local interruption cannot cancel the provider's reply through
  the current core ports. The provider's own turn detection must cancel it. The hold thresholds
  (60 ms voicing, 200 and 500 ms quiet) were chosen with synthetic streams; real provider gaps
  are not verified.
- **Shared clock.** Playback is clocked by capture. If the microphone and speaker run on
  separate hardware clocks, they drift slowly. pw-cat's own buffering adds latency.
