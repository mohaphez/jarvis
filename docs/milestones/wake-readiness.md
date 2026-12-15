# Wake readiness and one-shot local detector trial

**M1 and M3 · implemented · checked 2026-12-15 with synthetic inputs.** The CLI can inspect approved wake assets and saved prerequisites offline, then offer a separately consented one-shot detector trial. No physical microphone, live provider, real profile or model download has been exercised. Ordinary standby and manual activation retain their existing behavior.

## Entry points and ownership

- `jarvis wake check --wake-models <absolute-directory>` is implemented by [wake commands](../../apps/cli/src/wake-commands.ts). [Wake model validation](../../packages/voice/src/wake.ts) is the single source for approved filenames, SHA-256 digests, regular-file type, the 2 MiB per-file bound and error codes. Nonblocking, no-follow opens reject final symlinks and special files without waiting for a FIFO producer.
- The same command reads the validated profile and uses non-mutating `inspectPermissions` in [configuration files](../../packages/configuration/src/files.ts), then resolves the selected voice destination with the existing provider catalog and reports which wake, conversation and exact hosted choices would prompt. Inspection reuses trusted bounded reads and the permission schema, checks pending recovery before and after reading, and rejects decisions that change during inspection. It never calls the recovering owner loader, constructs a provider, opens a credential store, takes a grant or writes settings.
- `jarvis wake test --wake-models <absolute-directory>` takes the existing profile ownership lock, obtains fresh typed consent and calls the existing `LocalVoice.armWake` once. Its listening window is 15 seconds. The Linux voice adapter owns recorder and worker cleanup; the command releases its listener on every outcome and closes the adapter.
- [CLI parsing](../../apps/cli/src/cli.ts) accepts the model option only for `run`, `wake check` and `wake test`. It rejects repeated options on these commands rather than silently using the last value. It parses `run --idle-seconds <10..60>` using `SESSION_LIMITS` and forwards optional values only when supplied. See [wake and idle](wake-and-idle.md) for the runtime policy.

## Invariants and decisions

The check reports three different things: approved files are ready, prerequisites are unavailable, or runtime accuracy has not been checked. Missing, malformed or unsafe settings are not permission. A valid, malformed or unsafe pending recovery marker also means no saved choice is reported; preflight preserves both files. Normal owners retain the existing locked `loadPermissions` recovery path. Saved choices describe future prompts, not active process state or temporary grants. Output names a rejected model file but never echoes the supplied directory or settings contents.

The trial is not standby and cannot start a conversation. It has no provider or credential port use, no persistent grant, no automatic volume, no recording, transcript or upload. Fresh consent is required even when a saved wake choice exists; typed-ahead input is drained. Detection, timeout, denial, EOF, cancellation, signals and faults finish one attempt, release resources and suppress duplicate or late wake callbacks. There is no rearm. A one-use standby choice still ends when capture releases; process and saved choices follow the existing [wake and idle policy](wake-and-idle.md).

No models are bundled or downloaded. The [approved Hey Jarvis model](../../packages/voice/README.md#wake-model-files) is licensed for non-commercial use only. Manual `jarvis run` remains available without wake assets. Privacy and permission boundaries follow the authoritative [permission model](../security/permission-model.md) and [retention rules](../security/privacy-and-retention.md).

## Verification

**PASS, synthetic only:** offline checks covered missing, wrong-digest, oversized, symlink and FIFO inputs; synthetic approved-file success; unsafe/absent settings and saved/changed destinations; parser help, 10/20/60 and invalid values; fresh consent, denial, timeout, EOF, signals, faults, busy ownership, duplicate/late detection and immediate clean retry. Separate real-PTY journeys confirmed typed-ahead consent is ignored, one detection releases and closes once, fresh refusal stays unarmed, and Ctrl-C/Ctrl-D cancel. Credential and provider ports threw on touch and were never called. Scoped voice and CLI compile/lint checks passed.

**Read-only inspection:** run `wake check` against disposable settings with a pending save. Expect no saved choice and byte-for-byte unchanged permissions and marker files. Checks passed for valid, malformed and unsafe pending markers, absent and normal saved files, malformed and unsafe decisions, marker appearance after the first marker read, and decisions changing between reads. Subsequent normal owner recovery restored the valid pending snapshot; malformed and unsafe markers still failed closed without mutation. Configuration, voice and CLI checks passed.

**NOT VERIFIED:** physical device operation, recognition accuracy, false wakes in silence/noise/playback, wake-to-first-word behavior and hosted activation. File approval is not an acoustic measurement.

To repeat the trial offline, inject a fake local wake adapter and credential and provider ports that fail on use. Run `wake test` on a terminal with a disposable profile. Type `yes` after the prompt and emit detection twice. Expect one release, one adapter close and no hosted calls. Repeat without detection to check the timeout.

## Extension point

Change approved model identity or file rules only in `packages/voice/src/wake.ts`, then check both preflight and standby. Change detector lifecycle only at the existing `LocalVoice.armWake` boundary and verify ordinary standby plus this one-shot command. A future hardware accuracy study belongs in the M1 release evidence and requires separate user-approved hardware access; this record must not be used as that evidence.
