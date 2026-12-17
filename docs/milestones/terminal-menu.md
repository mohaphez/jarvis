# Terminal home and settings

## Status and scope

Implemented for the Linux TypeScript CLI, checked on 17 December 2026. A bare `jarvis` in a
terminal opens Home; scripts receive help. `jarvis settings` keeps preferences in one visit,
and `jarvis doctor` gives local observations with explicit unchecked capabilities. The
interface, setup, help, consent and diagnostics remain English in every locale. There is no
language selector, interface language flag or locale detection. See the
[CLI guide](../typescript-cli.md#first-use).

This is the terminal portion of [M6](../DEFINITION_OF_DONE.md#m6-desktop), not completion of
that gate. There is no tray, device readiness guarantee, monetary estimate, new module,
memory control or installer in this change. Wake model paths and per-run limits use the
existing direct commands. Conversation can use languages the selected model actually
supports. That does not expand the exact local spoken-control matcher or grant permission.

## Entry points and ownership

[`runCli`](../../apps/cli/src/cli.ts) validates arguments and routes both direct and menu
actions. [`menu.ts`](../../apps/cli/src/menu.ts) owns navigation only; `setup.ts` retains model,
diagnostics and key writes, and existing audio, permissions and owner commands retain their
policies. Bare `jarvis start` controls a running owner; `start` with an explicit run option
uses the run parser. A failed remote start never launches a new owner.

The saved model and diagnostics switch come from the validated profile. A missing profile
means first setup; an invalid or unsafe profile is refused without fallback. Home, settings
and doctor return nonzero for invalid profiles. Writes retain the existing exclusive profile
lock. After successful actions, settings refresh from storage. There is no profile-format
change or language-dependent state.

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

## Extension point

Add working actions and their guidance keys in `menu.ts` and `menu-copy.ts`. Delegate behavior
through the existing command parser; do not copy validation, permission or storage rules into
navigation. Check the real wide/narrow terminal journey in English and non-English locales,
plus every changed direct-command caller. A future module or distribution control needs its
own working command before it gets a menu entry. Adding a wake-path picker requires a
separate input decision; a spoken-control expansion belongs at the shared control boundary.
