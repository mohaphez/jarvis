# Microphone checks and saved input levels

**M3 · implemented on Linux · checked 2026-12-16 with synthetic inputs.** A user can measure input without a provider, save a level for one input and separately opt into applying saved levels while Jarvis captures. The saved level carries across the wake-to-conversation handoff on the same input. This is not a continuous gain controller.

## Entry points and ownership

- [CLI audio commands](../typescript-cli.md) and [command handling](../../apps/cli/src/audio-commands.ts) own confirmation. [The check](../../apps/cli/src/audio-check.ts) measures three quiet seconds and five speaking seconds. Optional playback uses the speech portion in memory after capture closes.
- [Level assessment](../../packages/voice/src/audio-check.ts) measures the input, not recognition accuracy. dBFS describes signal amplitude, not a system volume percentage. Do not prescribe one user's setting as a default.
- [Input preferences](../../packages/configuration/src/input-preferences.ts) store opaque input identities. [Input volume](../../packages/voice/src/input-volume.ts) resolves the source and controls gain. [Linux voice](../../packages/voice/src/linux-voice.ts) owns the capture lifetime.

## Invariants and decisions

`audio save-current` reads the current gain without opening the microphone. Saving a value, applying it automatically and allowing capture are separate decisions. Never change speaker routing or mute. During calibration, stop on unreliable input rather than raising gain on silence. Capture must stay bound to the measured source. On cancellation or release, restore the original gain only on that source and only if the user has not overridden Jarvis's change. `audio reset` forgets levels, not the current hardware setting.

### Handoff between captures

One `InputVolumeAutomation` owns every capture lease in a run, including wake standby and conversation capture. Source resolution, applying the saved level and restoring the original run in order on one queue. A new capture never reads the level while an earlier release is still restoring it.

- The first capture resolves the source, binds the recorder to it and applies the matching saved level. When the last capture is released, the original level is restored only if Jarvis's level is still in place.
- Jarvis owes a restore only after it actually started a `set-volume` write, and it records whether that write was read back. A cancelled apply that never wrote owes nothing and reports nothing.
- After a confirmed adjustment, Jarvis treats a return to the original level as a manual change unless its own restore succeeded or was interrupted after issuing the write. A failed command does not justify applying the saved level again. If the original adjustment was never confirmed, the original level may simply mean nothing changed.
- A capture that starts while a restore is pending cancels the restore and re-reads the same input. If Jarvis's level is still there, the capture keeps it, and the original is still owed. If Jarvis itself restored the original, the saved level is applied again. Any other level, including a user's return to the original, is a genuine manual change: Jarvis reports it once, writes nothing and owes nothing.
- A manual change found while applying, restoring or handing off keeps that input under the user's control for the rest of the run, through sleep and later standby arms. The saved preference itself does not change.
- One rule applies to both applying and restoring, before the write and in the readback after a successful `set-volume`:
  - The same input at a level other than the one Jarvis expected is the user's change. Jarvis retires its claim on that input and holds it for the user for the rest of the run, so no later capture or shutdown writes over it.
  - A different device at that id retires the claim without a hold, and the hold never moves to a replacement device.
  - A failed write, or a cancelled, timed-out or unavailable readback, proves neither. The claim stays owed and is rechecked before any retry.
  - The public `setInputVolume` and `restoreInputVolume` results are unchanged: any failed verification after a successful write is still `readback_mismatch`.
- Unsettled restores are kept per input identity, at most one per configured input profile. When the source is replaced, the new capture tries the earlier input once and then handles the new input independently, with or without its own profile. An earlier input whose restore failed inconclusively stays owed and is retried at the next capture, release and shutdown.
- Every retry rechecks the input's identity at its id and its current level. A different device at that id, or a level the user changed, settles the record without a write. Only an inconclusive failure, such as a failed write, a lost readback, a timeout or unavailable `wpctl`, keeps it. Each attempt's failure is reported. Shutdown makes one final bounded attempt and then forgets every record.

Tradeoffs:
- A capture that interrupts a restore waits for the cancelled `wpctl` child to exit before its own read. This adds at most the 200 ms termination grace instead of racing that write.
- Retrying earlier inputs at capture start, release and shutdown adds `wpctl` calls only while a restore is owed, bounded by the number of configured input profiles. Shutdown still waits only for the existing per-command timeouts.
- A vanished input with an inconclusive failure warns again at each boundary until shutdown. Jarvis cannot tell a removed device from a transient `wpctl` error.
- There is no polling, no added timer and no per-frame work.

## Verification and next change

**PASS, synthetic, wake-to-conversation handoff.** A private compiled `runCli` journey used the real Linux adapter and input-volume automation. The fakes were `pw-cat`, `wpctl` with a 120 ms write delay, cue speech and the wake worker. Saved grants and an injected provider were used. The input started at 55% with a 30% saved level. Across two wake, conversation and `sleep` cycles, both standby and the active conversation measured 30% after writes settled. There were no manual-change warnings, two provider opens, never two capture recorders at once and a final level of 55%. The only writes were 30% and then 55%. The base revision measured 55% during both conversations, with four false manual-change warnings. Other passing journeys:
- A manual change to 42% during standby: one genuine warning, 42% during the conversation and afterwards, and no restore.
- The user returned the slider to the original 55% during standby, with standby and conversation leases released and acquired in the same turn and two wake and `sleep` cycles: one genuine warning. The only Jarvis write was the initial 30%, and 55% held during both conversations, the standby between them and shutdown.
- A replaced default input: the conversation bound to the new input at its own 70%, and the old input was restored to 55%.
- A replaced input while the old input's restore failed once: the unconfigured new input stayed at 70%. After the error cleared, the old input was restored to 55% at the next release. With a configured replacement, the new input went from 40% back to 70%.
- A manual move between a successful write and its readback was honored in both directions. After applying 30%, a move to 55% left exactly one Jarvis write and 55% during the next capture and at the end. After restoring 55%, a move to 42% left only the writes 30% and 55%, and 42% during the next capture and at the end. Before this rule, both cases wrote 30% over the user's level on the next capture.
- Readback that found another device at the id reported a device change, created no hold and never wrote to that device. A readback cancelled by release, and one that could not read the input, created no hold: the claim was restored or retried, and the next capture applied the saved level again.
- Private provenance probes passed six cases:
  - An interrupted restore whose write landed was treated as Jarvis's own, so the saved level was applied again with no warning.
  - A cancelled apply that never wrote produced no write and no status.
  - After a failed restore, both a manual change to 42% and a manual return to the original 55% held across captures. Neither triggered another write.
  - A failed apply was not mistaken for a manual change.
  - After a failed restore, a different device took the old id, and it was never written.
  - After a failed restore, the user changed the old input, and their level was kept.
- Automation off: zero `wpctl` calls.
- A failing restore write: 30% kept, the warning shown, no crash, and a retry at shutdown.
- Shutdown while the first write was pending: 55% and no write.
- Shutdown during a conversation: 55%.
- Two idle closes back to standby: 30% during each conversation and 55% at the end.

To replay, run the real CLI `run --standby` with fake `pw-cat` and `wpctl` executables over a temporary state file. Delay `set-volume`, trigger detection, then read the level at the connected prompt once `wpctl` has been quiet, not only after shutdown.

**PASS, synthetic.** Use disposable settings and simulated `pw-cat` and `wpctl`. Save a level, reopen capture, then release it. The original gain returns. Repeat after changing the gain manually, replacing the source, or cancelling mid-write. Manual changes and replacement inputs were preserved. A user separately reported clear local replay and profile persistence. **NOT VERIFIED:** general Bluetooth routing, hardware gain restoration across devices, and armed wake transitions on real PipeWire hardware. When changing source detection or the capture queue, replay ordinary capture without volume control, the conditional restore cases and the delayed-restore handoff above. Change handoff ownership only in [input volume](../../packages/voice/src/input-volume.ts). A design that applies gain outside that single queue would reopen the race.
