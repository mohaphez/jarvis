# Linux voice preview

Follow the [source installation steps](../README.md#try-a-timer-offline) from an interactive terminal. Do not use `sudo`. The first run downloads Python dependencies, not wake-word weights. A working desktop D-Bus session and a Secret Service implementation such as GNOME Keyring are required for cloud credentials. Use the same user and XDG profile in both terminals.

## Manual activation first

Start without a wake model directory. In this mode you decide when to open each conversation with `jarvis wake`. Use headphones for the first call. Jarvis compares microphone input with the sound sent to the speakers to reduce echo. Reflections, distortion and Bluetooth delays can still cause Jarvis to interrupt itself.

When you interrupt, Jarvis discards queued playback. The incoming audio has no reply identifier, so Jarvis uses silence or a gap in delivery to decide when to resume. A pause in the previous reply or a network delay can fool this check. Use `jarvis mute` to end the conversation and turn off listening.

During an active conversation, Jarvis streams microphone audio through OpenCode to GPT-Live. We have not verified how long the services retain that audio. Muting stops new input but cannot recall audio already sent.

Run `jarvis setup --opencode` and read the consent prompt. Type `yes` to grant cloud access, then enter your key at the hidden prompt. `jarvis setup` without flags disables cloud audio and wake detection for this profile. Stop the process before changing settings. Setup replaces previous options, so include the wake directory again when rotating a key.

`jarvis start` stays in the foreground. In a second terminal, `jarvis status` reports `disarmed` for manual activation or `standby` for wake detection. After `jarvis wake`, wait for `active`. Try “stop talking” or “حرف نزن” to interrupt and “go to sleep” or “برو بخواب” to end a session. Spoken commands depend on the provider's transcription. Use `jarvis mute` or `jarvis stop` for a local control that does not depend on recognition. After a device or connection failure, check `jarvis status` and `jarvis doctor` before trying again.

The provider needs an OpenCode API key with model request permission and access to GPT-Live 1.1. Check credit, automatic recharge and usage policies before connecting. Do not assume a subscription covers the call. A local timer does not cap provider charges. Jarvis does not need an administrator key. Use a dedicated key you can revoke.

## Credentials and local files

Setup uses a hidden terminal prompt. The key goes into your default Secret Service collection under “Jarvis OpenCode API key”. The profile is identified by its configuration path. Run `jarvis setup --opencode` again to rotate the key for that profile. Stop a running process before rotating or revoking access, since it may already hold a key in memory.

Settings live under `${XDG_CONFIG_HOME:-$HOME/.config}/jarvis/`. Keep the directory mode `0700` and `settings.json` mode `0600`. The JSON contains consent and the optional model path, not the credential. Deleting settings does not delete a keyring entry. To remove access, stop Jarvis, revoke the key in OpenCode and remove the matching entry in your keyring manager.

## Optional “Hey Jarvis” detector

Review the [upstream terms](https://github.com/dscripka/openWakeWord#license) first. The stock weights have noncommercial and share-alike restrictions separate from the application's Apache license. They are not bundled. If those terms fit your use, place these three ONNX files from the [v0.5.1 release](https://github.com/dscripka/openWakeWord/releases/tag/v0.5.1) together in a private directory outside the checkout:

```sh
models="${XDG_DATA_HOME:-$HOME/.local/share}/jarvis/wake"
install -d -m 700 "$models"
for name in hey_jarvis_v0.1 embedding_model melspectrogram; do
  curl --fail --location --proto '=https' --proto-redir '=https' \
    "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/$name.onnx" \
    --output "$models/$name.onnx" || break
done
jarvis setup --opencode --wake-model-dir "$models"
jarvis doctor
jarvis start
```

Detection uses the microphone locally in standby. Say the wake phrase, wait for the active state, then ask your question. Words spoken during connection setup may be lost. For private conversations nearby, use `jarvis mute`, not `jarvis sleep`.

## Voice settings

Jarvis ends an active session after **15 minutes** or **60 seconds of inactivity**, whichever comes first. The time-limit message does not indicate a lost connection. Longer sessions can increase charges. To keep the previous limits, set `max_duration_seconds = 120` and `inactivity_timeout_seconds = 30`.

Stop Jarvis before editing `${XDG_CONFIG_HOME:-$HOME/.config}/jarvis/voice.toml`. This optional file is separate from consent and credentials. Use mode `0600` and keep its directory private (`0700`). Restart to apply changes. Omitted settings use these defaults:

```toml
[conversation]
max_duration_seconds = 900
inactivity_timeout_seconds = 60

[audio]
buffer_ms = 100
adaptive_buffer = true
echo_cancellation = true
noise_suppression = true
interruption_sensitivity = "medium"

[wake_word]
wake_threshold = 0.5
```

- The maximum accepts 1–86,400 seconds. Zero removes only the duration limit. The idle timeout is mandatory (1–3,600 seconds). Background sound can keep a session active.
- Under `[audio]`, set `input_device` or `output_device` to an integer ID from `jarvis audio devices` to override a desktop default. Check IDs again after reconnecting hardware.
- `buffer_ms` accepts multiples of 20 from 20 to 200. A larger reserve can smooth irregular delivery but delays playback. Adaptive buffering can raise the target after a short gap. It cannot recover missing audio.
- If Jarvis stops speaking while you are quiet, try `"low"` interruption sensitivity. If it ignores you talking over it, try `"high"`. The wake threshold is separate: use a decimal from 0.1 to 0.99. Lowering it risks accidental paid calls.

## Diagnose cutouts and missed wakes

Stop the foreground process first. These checks stay local, do not save audio and do not change settings:

```sh
jarvis audio devices
jarvis audio calibrate
jarvis audio test
jarvis wake-test --seconds 10
```

Stay quiet during calibration, speak normally during the microphone test, then say “Hey Jarvis” during the wake test. The last command requires configured wake models. Compare the peak score with the threshold before changing it. Try a quiet room and a closer microphone first.

For a normal, potentially billable conversation, use `jarvis start --diagnostics`. It samples counters and timings on stderr every five seconds without printing audio or transcripts. Compare two lines around a cutout.

- `buffered_ms` is the audio currently queued for playback. `target_ms` is the reserve Jarvis aims to build. Adaptive buffering can raise the target to 200 ms. The queue holds at most 240 ms, including room for rendering and recovery.
- `underruns` counts short playback gaps when audio returns. `receive_gap_ms` is the peak gap between decoded frames and reflects more than network transit. Rising underruns and a large gap suggest uneven delivery. Try `buffer_ms = 140`.
- `capture_drops`, `playback_drops` and `send_drops` count discarded frames. `device_overflows` and `device_underflows` count device errors. Check device selection and system load before changing the buffer.
- Rising `interruptions` while you remain quiet suggests a false interruption. `echo_frames` counts microphone frames where Jarvis subtracted echo. Compare headphones with speakers at lower volume. For wake issues, `wake_score` shows the latest local detector score.

The timing fields use `-1` when no measurement or active interval is available.

| Field | What it measures |
| --- | --- |
| `reply_latency_ms` | Last detected local speech end to the first voiced reply frame accepted for playback. This measures the handoff before local buffering and output device delay, so it cannot tell you when the reply became audible. |
| `reply_wait_ms` | Time since detected local speech ended while Jarvis is still waiting for a voiced frame. |
| `playback_hold_ms` | Time since an interruption while Jarvis is still holding back incoming playback. |

After about two seconds without a voiced reply, Jarvis can print "Jarvis is still waiting for a voice reply." The notice reports a voice wait. Check `jarvis skill status` for local job progress. [Voice job controls](development/skills.md#run-a-skill-by-voice)

## Spoken skills and transcript limits

The provider sends pieces of input text without a final utterance marker. For a skill trigger, job cancel phrase or Coach input, Jarvis looks for submitted microphone speech from the last three seconds when the first piece arrives. It waits for roughly 400 ms of quiet in both the text stream and local speech before matching a complete phrase. Late, missing or merged pieces can split a sentence or omit a word such as "don't". Timing cannot verify who spoke or whether a phrase was meant as a command. Say a trigger on its own and pause afterward.

Jarvis sheds queued playback before dropping any transcript text locally. If the transcript backlog exceeds the bounded queue, Jarvis closes the connection, discards pending input and revokes the session and its jobs. Wake again to start a fresh session. Use `jarvis mute` or `jarvis stop` if you need to end a session without relying on a spoken control.

## Troubleshooting

- **No default audio device:** check the desktop sound settings and PortAudio installation. Select a working default input and output supporting 48 kHz mono. Run `jarvis doctor` again.
- **Keyring unavailable:** unlock your desktop keyring and run setup in the same login session. There is no plaintext fallback.
- **Control socket unavailable:** run controls from the same desktop session as `jarvis start`. A different `XDG_RUNTIME_DIR` can hide the socket even though the same configuration profile is in use. If necessary, press Ctrl+C in the original terminal. Do not delete the lock file.
- **Shutdown timeout:** `jarvis stop` acknowledges the stop request before cleanup finishes. Wait for the foreground process to exit before restarting. Jarvis allows up to three seconds for audio device cleanup and five seconds for wake detector cleanup. If either times out, the foreground process exits with an error instead of starting another conversation.
- **Permission error:** keep profile directories private and use real absolute paths, not shared writable directories or symbolic links. Do not run the assistant as root.
- **Connection fails:** check network access, WebRTC traffic, key scope and account credit. A catalog entry alone does not establish entitlement. Never post a key, SDP, raw audio or transcript in a bug report.
- **Jarvis stops mid-sentence:** speaker reflections combined with steady background noise can still trigger a false interruption. Try headphones first. If that helps, reduce speaker volume or move the microphone farther from the speakers. Lowering the wake threshold will not help during a call.
- **False activation:** use manual wake in shared spaces. A synthetic detector result does not predict accuracy in your room.
