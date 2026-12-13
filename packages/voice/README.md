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

`voice.metrics()` returns numeric counters: drops, underruns, interruptions, first audible
output and reply delay. The adapter never logs them or any audio.

## Behavior

- **Standby:** a dedicated pw-cat recorder feeds an inference worker in 80 ms chunks.
  - The first score at or above the threshold wakes once and stops that recorder.
  - A score outside 0..1 is a fault, never a wake.
  - Standby audio is never passed to a session: each session starts a new recorder.
  - With `mode: "manual"`, standby opens no microphone at all.
- **Session:** each 20 ms capture frame is one device tick. It renders one playback frame and
  writes it to the output, removes the echo of that rendered audio from the capture, detects
  speech, then queues the capture for its single reader. The queue holds 100 ms; the oldest
  frames are dropped first.
- **Playback:**
  - Playback starts after a 100 ms reserve. An underrun raises the reserve by 20 ms, up to
    200 ms.
  - The queue never holds more than 240 ms. A frame that does not fit is refused.
  - `flush` discards the queue synchronously.
  - Playback counts as drained once every queued audible sample has played and 200 ms of
    silence followed. This holds even when the provider keeps sending silent frames, so the
    session's idle timeout still applies.
- **Local interruption:** local speech that overlaps audible playback interrupts it once per
  speech segment. That happens when speech starts with audible audio queued, or when audible
  audio arrives while the user is already speaking. The queue is discarded. Incoming audio is
  then discarded until local speech has ended and no audible frame has arrived for 500 ms.
  Silent frames do not extend that wait. A provider `flush` empties the queue but does not end
  the interruption. A new reply that starts sooner than 500 ms after the user stops speaking is
  discarded too, because raw audio frames do not show where a new reply begins.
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

## Limits

- **Linux and PipeWire only.** The adapter needs `pw-cat` and a little-endian system.
- **Verified with synthetic streams only.** Acoustic echo removal is single-path, and speech
  detection is energy based. Neither has been verified with real speakers, microphones or
  rooms, and loud steady background noise can count as speech for a few seconds.
- **No provider cancellation.** A local interruption cannot cancel the provider's reply through
  the current core ports. The provider's own turn detection must cancel it.
- **Shared clock.** Playback is clocked by capture. If the microphone and speaker run on
  separate hardware clocks, they drift slowly. pw-cat's own buffering adds latency.
