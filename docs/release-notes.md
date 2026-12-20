# Linux beta release notes

**20 December 2026 · Source candidate for Linux x64.** [Install or update](linux-installation.md) from a trusted checkout. No binary or tag has been published for this candidate.

## What changed

- Ask for named timers, check time remaining across wakes or cancel one timer by name. Timer 0.3.0 owns the countdown and reports its outcome to Jarvis. It can also [run independently](https://github.com/mohaphez/jarvis-modules#run-timer-on-its-own).
- Use [Timer voice announcements](typescript-cli.md#timer-voice-announcements) to have the selected voice model confirm starts, cancellations and finishes. A fresh finish in standby can start a billable call and reopen the microphone. This requires `--hands-free --timer-reconnect` on each run. Ordinary hands-free runs keep local alarms.
- Enable [Conversations](typescript-cli.md#conversation-memory) to search titled sessions by topic or date. Choose separately whether the selected voice model can use excerpts and live Timer status.
- Install English Coach for a practice session or Text Stats for local counts. Use the terminal for permission settings, reminders, local service connections and experimental X11 controls.

## Before updating

Let Jarvis timers finish before quitting. Update the engine and check `jarvis-install status`. If Timer 0.3.0 is already enabled and approved, keep it. For 0.2.0, review the staged upgrade and press **2** to accept. Skipping keeps the old package unavailable to this adapter. Text Stats 0.2.0 requires separate approval. See [module setup](https://github.com/mohaphez/jarvis-modules#install-in-jarvis).

A desktop verification warning can prevent protected actions. Voice Timer works by default when verification is unavailable. A detected lock stops Jarvis-owned timers. If there is no callback, check the startup option, reusable grants, standby state and remaining starts with `usage`. A failed reconnect is not retried. Terminal output confirms a module result independently of speaker playback.

For an engine regression, quit and use [rollback](linux-installation.md#roll-back). Revert incompatible module versions separately using retained packages. Profiles and keyring entries survive installer operations.

## Verification and release limits

The Linux bundle ran a real one-minute sandbox countdown with simulated speech, a controlled voice peer and software audio output. The assistant announced the start, disconnected on “sleep”, sounded the alarm, connected once and offered help. A later question read the completed state. Installation, update, rollback, removal and reproducing all three reviewed module packages passed on the build host.

Physical wake accuracy, microphone and speaker behavior, live provider timing, costs and exact responses remain unverified. Desktop and connector checks use virtual displays or local peers. Terminal menus are in English. Before public distribution, resolve [five dependency notice reviews](linux-installation.md#build-a-candidate), verify a clean target installation and complete the [release criteria](DEFINITION_OF_DONE.md).
