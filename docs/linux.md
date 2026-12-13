# Linux voice preview

Follow the [source installation steps](../README.md) from an interactive terminal. Do not use `sudo`. The first run downloads Python dependencies, not wake-word weights. A working desktop D-Bus session and a Secret Service implementation such as GNOME Keyring are required for cloud credentials. Use the same user and XDG profile in both terminals.

## Manual activation first

Start without a wake model directory. In this mode you decide when to open each conversation with `jarvis wake`. Use headphones for the first call. The microphone can pick up the assistant's own voice from speakers. Local interruption detection is not acoustic echo cancellation.

When you interrupt, Jarvis discards queued playback. The incoming audio has no reply identifier, so Jarvis uses silence or a gap in delivery to decide when to resume. A pause in the previous reply or a network delay can fool this check. Use `jarvis mute` to end the conversation and turn off listening.

During an active conversation, Jarvis streams microphone audio through OpenCode to GPT-Live. We have not verified how long the services retain that audio. Muting stops new input but cannot recall audio already sent.

Run `jarvis setup --opencode` and read the consent prompt. Type `yes` to grant cloud access, then enter your key at the hidden prompt. `jarvis setup` without flags disables cloud audio and wake detection for this profile. Stop the process before changing settings. Setup replaces previous options, so include the wake directory again when rotating a key.

`jarvis start` stays in the foreground. In a second terminal, `jarvis status` reports `disarmed` for manual activation or `standby` for wake detection. After `jarvis wake`, wait for `active`. Try “stop talking” or “حرف نزن” to interrupt and “go to sleep” or “برو بخواب” to end a session. Spoken commands depend on the provider's transcription. Use `jarvis mute` or `jarvis stop` for a local control that does not depend on recognition. Sessions end after 30 seconds of inactivity or two minutes of conversation. After a device or connection failure, check `jarvis status` and `jarvis doctor` before trying again.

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

## Troubleshooting

- **No default audio device:** check the desktop sound settings and PortAudio installation. Select a working default input and output supporting 48 kHz mono. Run `jarvis doctor` again.
- **Keyring unavailable:** unlock your desktop keyring and run setup in the same login session. There is no plaintext fallback.
- **Control socket unavailable:** run controls from the same desktop session as `jarvis start`. A different `XDG_RUNTIME_DIR` can hide the socket even though the same configuration profile is in use. If necessary, press Ctrl+C in the original terminal. Do not delete the lock file.
- **Shutdown timeout:** `jarvis stop` acknowledges the stop request before cleanup finishes. Wait for the foreground process to exit before restarting. Jarvis allows up to three seconds for audio device cleanup and five seconds for wake detector cleanup. If either times out, the foreground process exits with an error instead of starting another conversation.
- **Permission error:** keep profile directories private and use real absolute paths, not shared writable directories or symbolic links. Do not run the assistant as root.
- **Connection fails:** check network access, WebRTC traffic, key scope and account credit. A catalog entry alone does not establish entitlement. Never post a key, SDP, raw audio or transcript in a bug report.
- **False activation or echo:** use headphones, lower speaker volume or disable wake detection. A synthetic detector result does not predict accuracy in your room.
