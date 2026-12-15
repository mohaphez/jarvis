# Microphone checks and saved input levels

**M3 · implemented on Linux · checked at `46a7aeb`.** A user can measure input without a provider, save a level for one input and separately opt into applying saved levels while Jarvis captures. This is not a continuous gain controller.

## Entry points and ownership

- [CLI audio commands](../typescript-cli.md) and [command handling](../../apps/cli/src/audio-commands.ts) own confirmation. [The check](../../apps/cli/src/audio-check.ts) measures three quiet seconds and five speaking seconds. Optional playback uses the speech portion in memory after capture closes.
- [Level assessment](../../packages/voice/src/audio-check.ts) measures the input, not recognition accuracy. dBFS describes signal amplitude, not a system volume percentage. Do not prescribe one user's setting as a default.
- [Input preferences](../../packages/configuration/src/input-preferences.ts) store opaque input identities. [Input volume](../../packages/voice/src/input-volume.ts) resolves the source and controls gain. [Linux voice](../../packages/voice/src/linux-voice.ts) owns the capture lifetime.

## Invariants and decisions

`audio save-current` reads the current gain without opening the microphone. Saving a value, applying it automatically and allowing capture are separate decisions. Never change speaker routing or mute. During calibration, stop on unreliable input rather than raising gain on silence. Capture must stay bound to the measured source. On cancellation or release, restore the original gain only on that source and only if the user has not overridden Jarvis's change. `audio reset` forgets levels, not the current hardware setting.

## Verification and next change

**Known limitation at the wake-to-conversation transition.** In a synthetic run with an original level of 55% and a saved level of 30%, standby applied 30%. When the conversation opened, restoring the standby level overlapped the new level check. Jarvis reported a manual change even though none occurred, and conversation capture used 55%. Shutdown left the original 55% intact. Recheck this transition with a delayed restore and a genuine manual change before claiming continuous gain across a wake.

**PASS, synthetic.** Use disposable settings and simulated `pw-cat` and `wpctl`. Save a level, reopen capture, then release it. The original gain returns. Repeat after changing the gain manually, replacing the source, or cancelling mid-write. Manual changes and replacement inputs were preserved. A user separately reported clear local replay and profile persistence. **NOT VERIFIED:** general Bluetooth routing, hardware gain restoration across devices and armed wake transitions. When changing source detection, replay both ordinary capture without volume control and the conditional restore cases.
