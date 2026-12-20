# Terminal home and settings

## Status and scope

Implemented for the Linux TypeScript CLI, checked on 17 December 2026. A bare `jarvis` in a
terminal opens Home; scripts receive help. `jarvis settings` keeps preferences in one visit,
and `jarvis doctor` gives local observations with explicit unchecked capabilities. The
interface, setup, help, consent and diagnostics remain English in every locale. There is no
language selector, interface language flag or locale detection. See the
[CLI guide](../typescript-cli.md#first-use).

Setup distinguishes the selected voice model from optional local modules. The installed
owner offers staged packages before opening voice and reports when desktop verification
allows access. Setup explains the separate [hands-free launch](../typescript-cli.md#hands-free-voice-actions).
Neither setup nor the Settings standby choice enables hands-free actions.

This is the terminal portion of [M6](../DEFINITION_OF_DONE.md#m6-desktop), not completion of
that gate. Home and Settings both open the [Conversations menu](reviewed-memory.md#conversation-archive)
(sharing, local archive and deletion), while Settings also opens Modules (including
per-action verification), Memory (reviewed vault), voice limits, diagnostics, keys, audio and
wake options. Settings also groups local agent, X11 desktop actions, connectors, reminders,
tray/startup, diagnostics and help under More apps, diagnostics and help. `jarvis tray` provides
an X11 status icon with private IPC pause/resume/emergency-stop over the existing owner control
socket, and `jarvis tray autostart on|off|status` manages only a reversible XDG desktop entry.
Wayland tray and physical desktop panel behavior remain NOT VERIFIED.
On 18 December 2026 a disposable terminal exercised its direct command for opt-in,
search, thread display, deletion and sharing withdrawal. Settings can request wake options and limits
for one reviewed run during the current menu visit. Conversation can use languages the selected model actually
supports. That does not expand the exact local spoken-control matcher or grant permission.

## Entry points and ownership

[`runCli`](../../apps/cli/src/cli.ts) validates arguments and routes both direct and menu
actions. [`menu.ts`](../../apps/cli/src/menu.ts) owns navigation;
[`menu-run.ts`](../../apps/cli/src/menu-run.ts) holds one in-memory run draft shared by Home
Start and Settings. `setup.ts` retains model,
diagnostics and key writes, and existing audio, permissions and owner commands retain their
policies. Bare `jarvis start` controls a running owner; `start` with an explicit run option
uses the run parser. A failed remote start never launches a new owner.

The saved model and diagnostics switch come from the validated profile. A missing profile
means first setup; an invalid or unsafe profile is refused without fallback. Home, settings
and doctor return nonzero for invalid profiles. Writes retain the existing exclusive profile
lock. After successful actions, settings refresh from storage. There is no profile-format
change or language-dependent state.

In Settings, Usage and limits accepts an optional accepted-start allowance, session maximum
and idle duration in seconds, and a check-in choice. Empty numeric entry clears that
override. Clear all run limits also turns check-in off. The display distinguishes the saved
profile ceilings from requested values. The existing owner computes effective limits;
stricter saved limits win and conflicts are refused before adapters open. Accepted starts
and connected seconds do not measure money. Read running usage still queries an existing
owner without launching another one.

Wake word accepts a hidden absolute local model folder, including spaces, and an optional
threshold. Empty folder entry keeps the current choice; empty threshold entry restores the
detector default. Navigation does not inspect the folder. Check reads the model files with
capture closed. Test and Calibration keep their separate command-level consent and never
arm standby or connect a provider. Request standby requires its own explicit review, then a
separate review before Start. Saved permissions may apply, and false wakes can incur provider
costs. Changing the folder or threshold returns the request to manual mode. Clear wake
choices removes the folder, threshold and standby request without changing stored data.

Both Wake word and Usage and limits offer Review and start this run, including under
standalone `jarvis settings`. Review shows validated numeric requests, whether a private
folder is selected, manual or standby mode, and a redacted command preview. Back cancels the
command while keeping the draft available for editing. A rejected command keeps the choices
for correction. Once an owner runs, its normal shutdown closes the menu. Choices are never
saved and do not carry into a later menu process. A default Home Start still dispatches
`run` without options; bare `start` remains remote control only.

[`doctor.ts`](../../apps/cli/src/doctor.ts) reads the profile through configuration's trusted
file loader. It never creates a runtime, takes a lock, reads the keyring, recovers pending
permission writes or opens devices or networking. It distinguishes missing configuration,
validated stored values, unavailable models and unchecked capabilities. Its seconds are
saved limits, not measurements. Runtime usage stays a request to an existing owner.

## Invariants and decisions

Navigation uses one [`TerminalInput`](../../apps/cli/src/input.ts), bounded known keys and
typed action IDs. Arrows, number keys and contextual help perform no profile reads. Enter
selects the focused row; every action review initially focuses Back. Esc and `b` return,
while quit, EOF and interruption restore terminal modes and release the input listener.
Bracketed paste is discarded during navigation. A terminal without paste markers cannot
distinguish a pasted single key from a typed one. Fresh-input barriers separate navigation,
setup questions and hidden key entry, so queued newlines and pasted answer sequences cannot
approve the next question. Keys remain hidden and are passed only to the existing system
keyring writer. No diagnostic reads a key to infer readiness.

Shared English copy lives in [`menu-copy.ts`](../../apps/cli/src/menu-copy.ts), with typed
keys used by the menu, doctor and command argument messages. Actions reuse the same guidance
for contextual help and their review. Text wraps without color or cursor-position
dependencies; the focus marker and number labels remain usable at 40 and 100 columns.
Unicode user content and control-character safety remain in the existing transcript path.
Menu copy never interprets user text as an action.

Run edits use the same terminal input with an opt-in strict hidden mode bounded to 512 UTF-8
bytes and 60 seconds. Invalid controls, escapes, overlong input and multiline paste refuse
the entire edit rather than stripping bytes into a different path. Backspace still edits;
Ctrl-C/D cancel. Existing hidden API key behavior is unchanged. Threshold edits and direct
commands share [`parseWakeThreshold`](../../apps/cli/src/usage.ts); limit edits reuse
`parseUsageInteger` and the existing configuration and core bounds. Private paths are kept
out of labels, diagnostics and command previews. Typed arguments go directly to `runCli`,
without a shell, path expansion, persistence or a second permission policy.

The [permission model](../security/permission-model.md) and
[retention rules](../security/privacy-and-retention.md) remain authoritative. Merely opening
Home, settings or doctor grants nothing, opens no capture and makes no provider request.
Starting an owner explains costs and cancellation first. Existing saved always permissions
can still apply when an explicitly requested command executes. Spoken input never replaces
the trusted terminal approval for microphone or hosted access. Exact local control coverage
is separate from model language support; no universal spoken-action claim is made.

## Verification

Use a private disposable Linux HOME, XDG configuration and runtime, without credentials or
devices. Build and run the actual compiled command:

```sh
pnpm --filter @jarvis/cli run check
pnpm --filter @jarvis/cli run typecheck
node apps/cli/dist/main.js
node apps/cli/dist/main.js settings
node apps/cli/dist/main.js doctor
```

At 100 and 40 columns, inspect first setup, navigate with arrows and numbers, open contextual
help, cancel the default action review, explicitly save a current model and enable numeric
diagnostics. Return, quit and reopen; `models` and `doctor` must agree with the saved choices.
Repeat in non-English locales and expect identical English controls, with no language
selector or locale-specific examples. Removed language options must fail as unknown options
without mutation. Check Back, Esc, invalid input, bracketed paste, Ctrl-C, EOF and SIGTERM.
Cancel direct setup and hidden synthetic key entry; type a model answer and queued `yes`
together and confirm the next key question still waits for fresh input. Run doctor and
settings against invalid private profiles; expect nonzero exits, no fallback and no file
content disclosure. Refuse an unavailable terminal and writes to an owned profile. Compare
run flags through both `run` and its explicit-option `start` alias.

Scoped compilation/lint and typechecking passed. Private terminal journeys observed identical
English Home, Settings, help, diagnostics and doctor at both widths across English and
non-English locales. Removed language options returned usage errors without changing the
profile. Invalid-profile settings and doctor returned nonzero; model/diagnostics choices
persisted across reopening. Hidden entry cancellation, queued-input rejection, terminal-mode
restoration and busy/unsafe-output refusal were checked. The menu Start action and explicit
run-option alias entered the actual owner with the offline voice fixture; denying capture
left capture and provider-connection counts at zero. Test guards passed with no repository
test additions. This is synthetic verification only. Detailed captures and cleanup receipts are private. Physical
devices, a real keyring, provider acceptance, multilingual speech quality, billing and a tray
remain **NOT VERIFIED**. The complete integration checks and final release decision belong
to the [release gates](../DEFINITION_OF_DONE.md#m11-release).

For run settings, use a supported synthetic model selection without a key. At 40 and 100
columns, set two accepted starts, 120 session seconds, 10 idle seconds and check-in on.
Cancel the review, reopen it, continue, and type `usage` in the compiled owner. Expect two
remaining starts and the requested effective seconds. Deny a microphone request, then quit
and reopen Settings; the choices must have expired. Repeat with stricter saved ceilings and
with conflicting durations, correct the refusal and start again. Compare profile bytes
before and after every visit apart from an explicitly saved model selection.

With a synthetic missing folder containing spaces, select a threshold and exercise file
check, separately denied test and calibration, cancelled standby selection, and a reviewed
standby run whose command-level microphone permission is denied. Verify the exact injected
wake options, no raw folder in terminal output, and zero capture, wake arms, credential
reads and provider connections. Refuse malformed limits, thresholds, relative paths,
controls and multiline paste, retaining prior choices. Check clear/manual, hidden editing,
key cancellation, listener removal and terminal-mode restoration. These journeys use private
fixtures and controlled ports, and do not claim real detector, microphone or provider operation.

Scoped CLI check, typecheck and build passed. Compiled PTY journeys observed the requested
limits at both terminal widths under English and non-English locales. Stricter saved bounds,
conflict correction, reset, same-profile reopening, standalone Settings, default Home,
Modules, Help and remote-start refusal behaved as described. Missing-model checks and
separately denied wake actions preserved private folder arguments and showed no raw path.
Malformed edits and pasted consent attempts did not launch a command. Strict hidden entry
and existing key entry restored terminal modes and removed their listeners. All synthetic
journeys kept capture, wake arms, credential reads and provider connections at zero; profile
bytes stayed unchanged except for deliberate model selection. No repository tests were added.

## Extension point

Add working actions and their guidance keys in `menu.ts` and `menu-copy.ts`. Delegate behavior
through the existing command parser; do not copy validation, permission or storage rules into
navigation. Check the real wide/narrow terminal journey in English and non-English locales,
plus every changed direct-command caller. Extend run choices in `menu-run.ts` using the
existing command validation and keep the preview redacted. Do not copy effective limit or
permission calculations into the menu. If wake choices ever persist, revisit their lifetime,
private storage and fresh standby review explicitly. A future module or distribution control
needs its own working command before it gets a menu entry. A spoken-control expansion belongs
at the shared control boundary.
