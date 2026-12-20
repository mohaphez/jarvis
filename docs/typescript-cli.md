# Jarvis on the Linux terminal

`jarvis` is the command-line client of the TypeScript engine (`apps/cli`). It sets up a voice model, runs plain voice conversation in the languages that model supports and manages pinned local external modules. The terminal interface is English in every locale. It also controls a running Jarvis from another terminal.

**Status: early development.** Users have reported live English conversation on `opencode / hosted / gpt-live-1.1` and local microphone playback. Automated checks used synthetic audio, a fake provider and a stub keyring. Live wake accuracy, billing and reliable recovery on physical speakers remain unverified. See the [feature records](milestones/README.md) and [live transport decision](providers/typescript-live.md).

## What it does and does not do

- Jarvis talks. It answers questions, keeps track of the current conversation for follow-ups and helps with language questions.
- The optional [English Coach](#english-coach) adds reviewed practice instructions to one voice conversation. Your conversation memory settings also apply to practice sessions.
- The [installed Timer](#installed-timer-and-standalone-timer-service) and [Text Stats](#text-stats-and-other-reviewed-local-tools) can run with local permission and retain bounded private results after voice closes; Timer and Text Stats are the reviewed production local tools. Jarvis cannot browse or access accounts. The [module manager](#external-modules) installs and configures local artifacts and launches nothing itself.
- Local microphone use, wake standby and each exact hosted destination have separate permission questions. Choose `once`, `process` (until Jarvis stops), `always` for that one scope, or `deny`. Legacy `yes` remains temporary. Only `always` is saved, and saved choices can be inspected and revoked.
- Conversation text is shown in the terminal only when standard output is a terminal. Local transcript storage is opt-in. Jarvis keeps no audio recording.

## Hands-free voice actions

With [wake files](#standby) installed, run `jarvis run --hands-free`. This enables standby
and authorizes the following spoken requests for this run. Anyone the microphone picks up
can make them. Voice Timer works by default even if Linux cannot verify this terminal.
A detected lock stops work. If the detector fails, Jarvis cannot see new locks.
At “Standby ready”, say “Hey Jarvis”,
wait for the connection sound and then give the request. Repeating “Hey Jarvis” at the
start of a connected English command is fine.

If you see **Upgrade Timer to 0.3.0?**, review the package and tap `2` once to accept.
Wait for **Timer upgraded to 0.3.0**. Enter skips the upgrade and leaves Timer unavailable.
To review it again, type `quit` and restart with `jarvis run --hands-free`. You can still talk
with Jarvis while Timer is off.

- Say “Set a timer for one minute” or “Run a one-minute timer”.
  A short pause before “timer” is fine. Jarvis also accepts a greeting after the request.
  Asking about a timer, quoting someone or saying “don't set a timer” starts nothing.
  If speech overlaps a reply, wait for the retry prompt and repeat your request.
- If Jarvis asks for a duration or unit, answer with the missing detail.
  Say “sleep” or “stop talking” to cancel the question.
- By default a spoken Timer works even when Jarvis cannot verify your desktop.
  A detected lock stops it. You can require verification in Modules.
  English Coach requires verification by default. Text Stats needs its own approval.
- By default Jarvis plays two rising notes or a local confirmation after the module
  reports a start. Look for “Timer started for 60 seconds” in the terminal.
  A model reply alone cannot confirm a start.
- Ask “How much time is left?” or “What’s our timer status?” during this conversation
  or a later wake. The local answer uses whole seconds up to a minute and rounds longer
  estimates to minutes or hours. An estimate reaching zero cannot confirm completion.
- Listen for the local alarm when the module reports completion.
  Leave Jarvis running and unlocked. The alert can play at a quiet pause, even after sleep
  or during a later wake. By default it stays offline. Without [local speech](milestones/voice-cues.md#revocable-timer-pattern)
  Jarvis falls back to tones and reports details in the terminal.
- “Start English Coach” switches to one new conversation with the reviewed lesson instructions
  on your selected route. Normal voice permissions, charges and the 120-second limit apply.

After sleep or inactivity, wait for the ready sound and say “Hey Jarvis” again. Quit to
end hands-free access. Use `jarvis run --standby` instead to require a code for each request.
Typed commands still need review in either mode. This is local wake listening, not remote access.

For model answers, quit Jarvis and open `jarvis conversations`. With spoken recall enabled,
choose **Share live hands-free Timer status**. This separate choice lets that voice model
receive the current state and estimated seconds left at connection and on read-only
lookups for a recognized Timer status question. Unrelated lookups receive no Timer state.
Turn sharing off in the same menu. Local status questions work independently. This status
covers only the current run's hands-free Timer. Typed jobs and previous runs stay outside it.

### Timer voice announcements

```sh
jarvis run --hands-free --timer-reconnect
```

This separate opt-in lasts until you quit. **Anyone nearby who starts a voice timer
can cause a new billable conversation and reopen the microphone without another wake word.**
Use `process` for wake listening, conversation capture and the selected hosted connection
to allow repeat use until exit. A saved `always` grant also works. A single-use grant
cannot authorize another start. Limit accepted starts with `--max-starts 2` for a first
call and at most one more start, including manual or wake starts.

- While talking, Jarvis can ask the voice model to announce a confirmed start,
  cancellation or finish on the current connection. “Cancel the tea timer” stops that timer.
- Say “sleep” to end the conversation and leave Jarvis in standby. When a fresh
  hands-free timer finishes, Jarvis plays a local alarm first. If permissions and
  limits still allow it, Jarvis opens one new call and asks the model to speak first.
  You can answer once connected. A failed connection gets no automatic retry.
- A quiet model can trigger local speech or tones after 3.5 seconds. New speech or
  an interruption cancels that fallback. Muted notices stay local after unmuting.
  A detected lock stops Jarvis-owned timers. Typed and standalone timers cannot call back.
- Only a fixed event description goes through this option. It includes no title,
  timer ID or module text. Connected microphone audio can contain spoken names.
  Saving, spoken recall and live status sharing remain separate choices. Ask “Did
  my timer finish?” for a local status check. Ask “How did you know?” to discuss
  the module event. The hosted voice may phrase the explanation differently.

To return to local alarms, quit and restart with just `jarvis run --hands-free`.

### Change desktop verification

Quit Jarvis and run `jarvis modules`. Choose Installed modules → select Timer or English Coach →
Hands-free desktop verification. Choose the module default or one action, then On, Off or
Reset and confirm. An action overrides the module. The shipped defaults are off for Timer
and on for Coach. Choices follow the exact package digest. Protected actions need a working
desktop observer. Only when prompted, lock the screen for three seconds and sign back in.
Repeating a screen lock cannot repair a failed observer.

## Conversation memory

Quit Jarvis and open `jarvis conversations` or Home → Conversations. Saving starts off.
Choose **Save future conversations locally** for local history alone, or **Set up spoken
recall** to save text and let the selected voice model use excerpts. The next run shows
which option is active. Each conversation with transcript text becomes a dated, titled
session with categories and time-stamped turns. Search titles and text by topic, category,
`yesterday`, `last week`, `one week ago`, `7 days ago` or a date like `2026-12-10`.
Topic search uses local synonym groups (for example timer/countdown, lesson/coach/learning,
project/software/development) with consistent semantics on every page (single-term matches its
alias group; multi-term matches any alias group ranked by relevance), entirely on this
computer with one fixed prepared SQLite statement per search. Select a session to read it,
see related sessions in its thread, or delete it.

With spoken recall enabled, try “What was my last request?” on the next wake. For an older
session say “Continue our conversation about Mercury one week ago”. A recognized match
links the current conversation to that thread. The model receives a short recent exchange
at connection. A live search also needs the model to request the lookup. If it misses,
wake again for the selected context or use the terminal search. Recall never repeats an action.

The unencrypted archive includes both sides of future conversations, including Coach, and
local events for spoken Timers. It keeps text until deleted. No audio is stored. Sharing
covers only matching sessions on the approved provider, environment and model. Anyone
nearby may hear recalled text. Turn off spoken recall to keep saving locally, or stop saving
to disable both. Existing records remain until deleted. Backups and provider copies can
outlive local deletion. A crash before session end can lose that session.

## Private reviewed memory

Run `jarvis memory`, choose Memory in Home, or open Settings > Access and permissions > Memory.
`jarvis memory help` explains access without opening a vault. Text, IDs, queries and options
are refused as arguments. The interface stays English in every locale; note text can contain
Unicode.

Access starts off every visit. Choose Back to leave it off, or explicitly enable local access
for this visit only. This grants no microphone, provider or module permission. Another owner
of the same profile must close first. A private terminal and a supported local graphical
session with Linux `gjs` are required. Lock then unlock the desktop once while the verification
screen stays open, then choose Check again. Unsupported or stale observation has no override.
After verification, a lock or observation failure ends the entire visit; unlocking does not
resume it. Open a new visit and opt in again.

Type a short summary privately, then review the exact action, ID, provenance, expiry and
text. Summaries are at most 2,000 UTF-8 bytes. Entry is hidden and refuses controls or multiline
paste. Ctrl-C/D ends access. Quoted JSON data preserves spaces and represents tabs, line breaks
and directional controls with escapes. Terminal wrapping adds no stored line breaks. After
the display, type the named action `SAVE`, `CORRECT` or `FORGET` at the fresh hidden prompt to
approve; Enter goes back without changing anything. Questions expire after five minutes;
an expired or interrupted review cannot approve a later change.

Recent records and topic/source-day searches show a bounded list of IDs and source times,
without every summary's text. Type a full exact ID deliberately to inspect it. Ambiguous
matches are never selected automatically. More results means narrow the topic or source day;
you can also inspect an older known ID directly. Source-day queries accept `today`, `yesterday`
or `YYYY-MM-DD` in your system time zone; displayed source timestamps are UTC. Invalid or
unreadable records are reported, never answered from cached text. A runtime without SQLite
FTS5 cannot search topics but can still list, inspect and find by day. If an external edit
conflicts with a review, inspect again before requesting a fresh change. An uncertain storage
result is not retried automatically; close the visit and inspect the current Markdown first.

Records are local plaintext Markdown in `<profile>.memory/` beside your private profile. The
directory is owner-only and Jarvis does not encrypt it. Your OS account, backups, synced folders
and external editors can retain readable copies. Terminal scrollback and screen capture can
retain displayed notes. Forget removes the local record, not those copies. Closing access
keeps stored records. Typed provenance identifies this local memory visit and its timestamp,
not a recorded voice session or lesson. Nothing automatically saves, retrieves, exports,
shares with a provider or remembers conversations or tutoring. See [Reviewed
memory](milestones/reviewed-memory.md) for verified scope and remaining M4 release gates.

## Requirements

- Linux on a little-endian computer, in a normal login session (`XDG_RUNTIME_DIR` set, owner-only).
- For a source checkout, Node.js 22.13 or newer and pnpm 12.28.0. The [Linux bundle builder](linux-installation.md) requires Node 22.22.3. An installed bundle includes Node.
- PipeWire's `pw-cat` at `/usr/bin/pw-cat` for the microphone and speaker. Jarvis uses the desktop's default devices. Saving or applying input levels also needs WirePlumber's `wpctl` at `/usr/bin/wpctl`; ordinary conversation without automatic volume does not.
- A Secret Service keyring (GNOME Keyring, KWallet or compatible) and libsecret's `secret-tool` at `/usr/bin/secret-tool`, in a session with `DBUS_SESSION_BUS_ADDRESS`. Without them Jarvis cannot store or read a key. There is no plaintext fallback.
- An API key for the provider you select: OpenCode for the `opencode / hosted` routes, or OpenAI for the `openai / direct` routes. Conversations may be billed by that provider. Jarvis shows no confirmed cost. Optional start and duration limits are local controls, not a monetary budget.
- Optional, for "Hey Jarvis" standby: the three approved openWakeWord model files in one directory you own. See [Wake model files](../packages/voice/README.md#wake-model-files) for names, digests and licenses. Jarvis does not download them.
- Typed actions, private job history and voice actions with verification on require Linux `gjs` at `/usr/bin/gjs`, a supported local graphical session and one observed lock/unlock cycle in the owner process. Timer execution also needs the Linux module sandbox. Ordinary conversation needs none of these local-action permissions.

## Build

From a clean checkout:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @jarvis/cli run build
node apps/cli/dist/main.js help
```

The build compiles the CLI and every workspace package it depends on. Lifecycle scripts stay disabled; Jarvis needs none. To type `jarvis` instead of the full path, add an alias such as `alias jarvis="node $PWD/apps/cli/dist/main.js"`.

## First use

```sh
jarvis
```

In a terminal, the bare command opens [Home and settings](milestones/terminal-menu.md). First
setup offers a supported voice model without asking for a key or opening a device. Once a
model is saved, the primary action opens the owner terminal through `jarvis run`. A saved
selection does not establish a working key, provider entitlement or device. Home also offers
settings, modules, local diagnostics and help. In a pipe, the bare command prints help and
does not read input or inspect configuration.

Use Up/Down and Enter, or the displayed number shortcuts from `1` to `9`.
`?` explains the focused action, Esc or `b` goes back, and `q`, Ctrl-C or
Ctrl-D exits. Actions show their command and effects before continuing. Back is selected
first at every action review; Enter alone never confirms it. Terminal paste is rejected
during navigation when the terminal supplies bracketed-paste markers. Older terminals cannot
distinguish a pasted single key from a typed one; action reviews and fresh input boundaries
still apply. No menu navigation grants microphone or hosted permission.

```sh
jarvis settings
jarvis doctor
```

Settings lets you choose models, manage hidden key entry, change numeric diagnostics, run
audio checks, inspect or revoke access and read current usage from a running owner. Each
action calls the same implementation as its direct command. Model selection saves only the
model. Audio actions retain their own consent prompts, and calibration can change the input
volume for other applications. Key removal, forgetting input levels and revoking permissions
require an explicit action review. Changes refuse while the profile is owned by a run or an
audio check. After a successful action the menu refreshes the saved profile; you can adjust
another setting without leaving.

In **Wake word**, enter the absolute path to your local model folder and, optionally, a
threshold. The menu hides the path as you type. Check reads the files without recording.
Test and Calibration ask for permission separately. To use standby, request it and review
the run before starting. Saved permissions may apply, and false wakes can incur charges.

In **Usage and limits**, set or clear the number of accepted starts, session and idle
timeouts, and check-in for one run. Saved profile limits still apply. You can review and
start the run from either section in Settings or choose Start from Home. Closing the menu
discards these choices. Accepted starts and connected time do not measure charges.

`doctor` only reads and validates the local profile. It reports whether the profile is
missing or observed, the saved model's availability in this version, numeric diagnostics and
session limits in seconds. Keyring, key validity, network, provider access and charges,
devices, wake accuracy and running-owner state are explicitly unchecked. It does not create
the runtime directory, acquire ownership, recover permission files or contact a service.
Unsafe or malformed profiles are refused without substituting defaults. A missing profile
uses the standard first-use state and gives a setup remedy. Exit 0 means the read completed,
not that voice is ready.

Home, settings, help, setup, consent and diagnostics are English, independent of `LANG`,
`LC_MESSAGES` and `LC_ALL`. There is no language selector or interface language option.
Menus use text and a `>` focus marker, with no color requirement. Copy wraps at the terminal
width, including 40-column terminals. Unicode conversation text remains supported and is
made safe for terminal output by the existing transcript renderer.

Spoken language is separate. Your selected model may support conversation in other
languages; verify its actual behavior before relying on it. Model language support does
not expand Jarvis's exact local spoken controls or authorize an action. Supported whole
control phrases are matched locally; unsupported or partial phrases are not a translated
control intent. Microphone and hosted-access decisions still require the English trusted
terminal prompt. No paid translation service is added.

The original guided setup remains available:

```sh
jarvis setup
```

Setup introduces Jarvis and lists the voice models with how well each is established. You choose one by number. Then it asks whether to store an API key now. The key is typed hidden, goes straight to the system keyring and is never checked with the provider: your first conversation shows whether it works. Setup makes no network request.

Answering anything but `y` or `yes` skips the key, and setup still succeeds. If you asked to store a key and the keyring refused it or you cancelled the entry, setup keeps the selected model, says that no key was stored and exits with status 1. Run `jarvis key set` to try again.

Without a terminal, select a model with `jarvis select` and add the key later from a terminal with `jarvis key set`. Keys are never accepted as arguments, files or environment variables.

## External modules

To build the matching Timer, English Coach and Text Stats packages from source and stage them for guided setup, follow the [modules installation guide](https://github.com/mohaphez/jarvis-modules#install-in-jarvis).

Open Modules from Home, from Settings, or with `jarvis modules`. Browse one explicit local
catalog path, search its id/name/summary, inspect an exact release and choose installation.
The manager shows both the measured catalog SHA-256 and the artifact SHA-256 in full. You
can compare them with values obtained independently from a trusted source before pressing
`2` at the final review. You do not need to type a catalog artifact's digest. Catalogs contain
local relative artifact paths only. Nothing downloads, crawls directories or runs npm.
Large result lists use pages with at most seven entries and two navigation choices. Search
shows at most 100 matches; narrow the query to find other entries. Empty catalogs and stores
give a next step rather than an empty picker.

Installation is disabled with no approvals. Enabling makes verified skills eligible for a
future host; it approves no capability. Approve names exactly one declared capability for
the installed id, version and full artifact digest. Requested network origins are shown at
review. Every capability's execution support is unavailable in this command. An enabled
skill, approved capability or store status of `active` is not permission to run a tool or
contact a provider. No module executable or script is loaded by the manager. Voice module
wiring, runtime grants and desktop lock enforcement belong to the running owner, not the manager.

Direct commands use the same validation, review and store transitions as the menu:

```sh
jarvis modules help
jarvis modules catalog /absolute/catalog.json
jarvis modules catalog /absolute/catalog.json --sha256 CATALOG_SHA256 --query timer
jarvis modules browse /absolute/catalog.json --sha256 CATALOG_SHA256
jarvis modules install-catalog /absolute/catalog.json timer 0.3.0 --sha256 CATALOG_SHA256
jarvis modules inspect /absolute/timer-0.3.0.jmod
jarvis modules inspect /absolute/timer-0.3.0.jmod --sha256 ARTIFACT_SHA256
jarvis modules install /absolute/timer-0.3.0.jmod --sha256 ARTIFACT_SHA256
jarvis modules list
jarvis modules status timer
jarvis modules enable timer 0.3.0 --sha256 ARTIFACT_SHA256
jarvis modules approve timer 0.3.0 timer --sha256 ARTIFACT_SHA256
jarvis modules revoke timer 0.3.0 timer --sha256 ARTIFACT_SHA256
jarvis modules disable timer 0.3.0 --sha256 ARTIFACT_SHA256
jarvis modules update /absolute/timer-0.3.1.jmod --sha256 NEW_ARTIFACT_SHA256
jarvis modules rollback /absolute/timer-0.3.0.jmod --sha256 ARTIFACT_SHA256
jarvis modules remove timer 0.3.0 --sha256 ARTIFACT_SHA256
```

Replace the uppercase digest placeholders with the actual 64 lowercase hex characters.
The optional catalog pin checks its bytes before parsing. Without it, a fresh explicit
installation review still binds the measured catalog and artifact digests. A checksum
establishes content identity, not publisher authenticity. Trusting a source remains your
decision. A changed artifact, catalog, installed version or approval selection refuses the
change. Update and rollback use exact supplied files, clear all approvals and end disabled.
They never discover releases or replace the same version. Keep old trusted artifacts if you
need rollback.

All owner store access holds the same profile ownership lock as `jarvis run`; stop the owner
before management. The store is `modules` beside the validated local profile file, normally
`$XDG_CONFIG_HOME/jarvis/modules` or `$HOME/.config/jarvis/modules`. No install destination
option exists. Unavailable runtime storage, unsafe permissions or an invalid profile refuse
access. `list` and `status` may initialize or recover this private store, so they are not the
read-only `doctor` command. Neither an unrelated command nor `doctor` opens a module store
or catalog. Application uninstall preserves this store with the rest of the profile.

Changes require live terminal input and output. The review shows the exact identity and
effect; only a fresh `2` confirms it within 30 seconds. Enter, blank input, any other key,
timeout, end of input and cancellation decline. Bracketed paste and multi-key answers refuse;
prequeued input is drained before the question. A terminal without bracketed-paste reporting
cannot distinguish a pasted single key from a typed one. There is no `--yes`, blanket
approval, shell dispatch or scriptable owner mutation. Paths and error payloads are not
printed in diagnostics; external display text is bounded and terminal-safe.

For `digest_mismatch`, compare the expected value independently and obtain the exact artifact;
do not replace the expected pin with whatever a changed file reports. For `stale_approval`,
reopen status and review the current identity. For `already_installed`, inspect the installed
version and choose update or rollback. For `incompatible_engine`, obtain a compatible release.
For `busy`, stop every store user and prevent restart before investigating a stale lock.
Never delete a live lock or replace corrupt state with an empty file. Restore a verified
private backup when state is corrupt. Use a new directory or filename after a no-overwrite
refusal. All module command syntax errors exit 2, refusals exit 1 and completed operations
exit 0.

### Author a module

Authoring needs no profile, personal settings or terminal. The SDK and
[`@jarvis/modules`](../packages/modules/README.md) own the manifest, content limits,
compatibility, artifact format and store policy. These commands delegate to them:

```sh
jarvis modules scaffold /absolute/practice example.practice --name Practice --summary 'Practice supplied words.'
jarvis modules validate /absolute/practice
jarvis modules pack /absolute/practice /absolute/practice-0.1.0.jmod
jarvis modules inspect /absolute/practice-0.1.0.jmod
```

Scaffold creates a minimal skill-only module in a missing or empty directory. Pack creates
a new deterministic `.jmod`; neither overwrites content. Distribute the artifact and its
digest separately from the engine. A local catalog can refer to it with a relative path,
exact version, SHA-256 and engine range. The Linux bundle includes the manager through the
existing workspace dependency graph; artifacts and catalogs remain separate supplied files.
See [Linux installation](linux-installation.md) for building and installing the real CLI with
its runtime.

Implementation entry points are `apps/cli/src/modules/commands.ts` for namespace parsing,
`actions.ts` for shared confirmation and transitions, and `store.ts` for
`moduleStorePath(location)`. That helper derives the one path solely from the current
validated `ProfileLocation`; callers hold profile ownership for its entire use. It is the
same location a future runtime host must use. Menu navigation and wrapping reuse
`menu-view.ts`; shared Home/Settings copy lives in `MENU_COPY` in `menu-copy.ts`. Module help
and status copy live in `modules/view.ts`. Extending authoring or store formats belongs in
the modules package, never a second CLI policy.

## Check the microphone

```sh
jarvis audio check
jarvis audio check --playback
```

The audio check measures the microphone on this computer. It needs no setup, voice model, key or network: it reads no profile, never touches the keyring and contacts no provider. It needs a terminal, PipeWire's `pw-cat` and a normal login session. Like `jarvis run`, it takes this profile's lock, so it refuses while Jarvis is running, and Jarvis, `setup`, `select`, `key`, `permissions` and `diagnostics` are refused until it ends.

1. Jarvis says which microphone it opens (the system default) and for how long. Choose `once`, `process`, `always` or `deny`; `yes` means `once`. `always` applies only to this local audio check for this user on this computer, not to conversations, wake or a provider. Anything else, no answer within 60 seconds, Ctrl-D or Ctrl-C leaves the microphone closed. Text typed before the question appears never answers it. A failed save also leaves it closed.
2. **Part 1, 3 seconds:** stay quiet. Jarvis measures the background.
3. **Part 2, 5 seconds:** speak normally, for example count from one to ten.
4. The microphone closes, then Jarvis shows the results and what to change.
5. With `--playback` only, the speech part plays once on the system default speaker after the microphone has closed. Then it is erased from memory.

Ctrl-C, Ctrl-D, `SIGTERM` or `SIGHUP` cancel at any point. The microphone and speaker close and nothing is kept. A second signal exits at once.

What it shows, all measured on this computer:

| Line | Meaning |
| --- | --- |
| Background | Average level, level of the loudest quarter and peak during the quiet part, in dBFS (0 is the loudest possible, -96 is digital silence). |
| Speech | Level of the loudest quarter of the speech part, and its peak. |
| Speech above background | The difference between the two, in dB. |
| Clipped samples | Samples at the maximum level, which distort speech. |
| Audio received | Frames of 20 ms that arrived out of the 400 expected, and frames dropped because the computer fell behind. |
| Frames counted as speech | For each part separately, the frames Jarvis's own speech detector counted as speech, out of the frames measured in that part. Each frame counts in the part it was measured in. |

The advice compares these numbers with the rules Jarvis's speech detection already uses: speech must reach about -40 dBFS and be at least 6 dB above the background. A loud background and the detector counting sound as speech are reported separately:

- When the detector counted frames of the quiet part as speech, that sound could also interrupt Jarvis in a conversation. Voices, music, typing or a sudden noise cause it. Loud steady noise also counts for the first few seconds, while the detector adapts to it; every such frame is shown.
- When the quiet part was as loud as the quietest speech Jarvis listens for but the detector counted none of it as speech, the background is only loud. Speak a little louder or closer so speech stays well above it.

It also reports silence, clipping, missing or dropped audio and a microphone or speaker that fails or stops.

What it does not prove: recognition accuracy, how a provider hears you, echo from your speaker, delay, or how Jarvis behaves during a conversation. The check uses the same microphone path as a conversation but plays nothing while it listens, so speaker echo cannot show up in it. `--playback` lets you hear what Jarvis captured. It is not a recording: nothing is written to disk.

The check exits with `0` when it completed (even with advice), and `1` when it was refused, declined, cancelled, or a device failed.

## Calibrate and save an input level

```sh
jarvis audio save-current
jarvis audio calibrate
jarvis audio profiles
jarvis audio reset
```

- `save-current` reads the selected capture source's actual system volume without opening microphone audio or contacting a provider. After a fresh terminal confirmation it saves that level under an opaque SHA-256 identity derived from stable PipeWire node and parent-device metadata. Raw names, including embedded serials, are neither displayed nor persisted. A second, independent choice enables or disables automatic application. It never changes the current level, mute, speaker or routing.
- `calibrate` asks separately for local microphone capture and system-wide input adjustment. Other applications using that input may hear its level change. Fresh quiet and speech measurements use the audio-check meters; no audio is uploaded, recorded or retained. Clipping can lower the level in 5 percentage-point steps, and detected but quiet speech can raise it, with at most four measurements and readback after each step. Silence, noise, missing/dropped frames, ambiguous speech, an unsafe value or stalled progress stops adjustment. It never increases on silence or exceeds 100%, and dBFS measurements are not volume percentages.
- A level is offered for saving only after a verified healthy measurement. Declining, cancellation, failure or a storage error conditionally restores the original level. Restoration occurs only on the same input and only while its current level still equals Jarvis's last applied value, so a manual change is preserved.
- `profiles` lists shortened opaque identities, saved levels and the independent automation switch without querying a device. `reset` forgets every level and disables automation without changing current system volume. `permissions revoke all` also disables automation but keeps the saved levels for a later explicit opt-in.

With automation on, `jarvis run` resolves and validates one source, pins `pw-cat` to that node for the capture lifetime, and applies only its matching saved level while Jarvis holds capture, including wake standby. Matching uses an opaque identity derived from the stable node and parent-device names, never a transient ID, description alone or a fresh default-alias lookup. Monitor/output sources are rejected. Before each write Jarvis revalidates that same identity and current gain, then verifies readback. The last capture release conditionally restores the original on stop, mute, fault, shutdown or cancellation. A missing tool, ambiguous identity, device swap, unsafe level or failed verification skips automation and leaves ordinary voice available. No `wpctl` or device work occurs on the normal unconfigured path.

These changes are system-wide and can race another mixer or application. Jarvis deliberately leaves a manual change alone rather than fighting it. Forced process exit, `SIGKILL`, power loss or an operating-system failure can prevent restoration; a second signal that forces CLI exit has the same limit.

## Talk

```sh
jarvis run
```

Home's Start Jarvis action uses `run` to open the owner application. Bare `jarvis start`
retains its existing meaning of asking an already running owner to start a conversation.
It never launches a new owner after a failed remote request. With an explicit run option,
such as `jarvis start --max-starts 2`, `start` is a `run` alias with the same strict parsing,
validation and consent. Use `run` when you want to open the application without options.

Press Enter to talk. First Jarvis asks for local conversation microphone permission. If approved, it shows the exact destination (role, provider, endpoint environment and model) and asks separately for connection permission. For either question choose `once`, `process`, `always` or `deny`; local `yes` means once, while hosted `yes` preserves the old process lifetime. `always` for the microphone never approves an upload, and `always` for a connection never approves local capture, wake, another role or a changed provider, environment or model. Anything else, no answer, cancellation or a failed save sends nothing. A once choice ends with that conversation, including a failed start. Input queued with a command, including a partial line, is not an answer; each question requires fresh terminal input. `mute`, `stop`, `quit`, `exit` and `shutdown` remain commands during a question or pending save and cancel the requested action. Then:

- Speak normally, including pauses to think. If no reply arrives within 5 seconds after Jarvis detects the end of your speech, it shows a waiting notice. Speaking again or receiving a reply clears it. When Jarvis relies on text instead of speech detection, new user transcript fragments can clear the notice and restart the timer.
- Say "stop talking" to stop the reply that is playing. The conversation continues.
- Say "sleep" to end the conversation. These are exact local controls, separate from model conversation.
- By default the CLI disconnects after 20 seconds of quiet. `jarvis run --idle-seconds 10` changes the idle limit for this run only. Choose a whole number from 10 to 60. A shorter profile limit always wins. The maximum session length is 15 minutes or the shorter limit in your profile.

Specify each `run` or `wake` option only once. Speaking and audible playback keep the conversation open. Silent media, status checks and pending work do not. When local speech timing is unavailable, complete user phrases count instead. Closing cancels session work. Only the [explicit Timer option](#timer-voice-announcements) allows a completion to start a new conversation.

`jarvis run --check-in` asks “Do you want to keep talking?” once per session, five seconds before idle expiry (after 15 seconds of quiet by default). The terminal shows the question. Linux hands-free mode plays a local prompt or tones instead of the terminal bell. The first fresh answer can continue the conversation with “yes” or a new request, or end it with a complete supported “no” phrase. Only the local control matcher defines accepted phrases; multilingual model support alone does not extend them. The question makes no model request, grants no permission and adds no time. Say nothing and Jarvis disconnects at the deadline.

At the end, Jarvis shows connected time, excluding setup and teardown, and whether closure was confirmed, unconfirmed or never connected. Unconfirmed means Jarvis stopped locally without confirmation from the provider. Elapsed time does not establish what the provider charged.

Type a command in the Jarvis terminal: `start` (or Enter alone), `stop`, `stop-talking`, `mute`, `unmute`, `standby`, `status`, `usage`, `diagnostics`, `help` or `quit`. Ctrl-D, Ctrl-C, `SIGTERM` and `SIGHUP` also stop Jarvis. A second signal during shutdown exits at once.

### Limit voice starts and inspect usage

```sh
jarvis run --max-starts 2 --max-session-seconds 120
jarvis usage
```

`--max-starts` accepts a whole number from 1 to 10000, for this run only. Omit it for the
existing uncapped behavior. A slot is consumed when the engine accepts a start, before
hosted consent. Hosted denial, connection failure, cancellation and timeout still use it.
Declining local microphone permission before the engine starts uses none. Busy or otherwise
refused preconditions use none. There is no automatic retry or refund.

`--max-session-seconds` accepts 60 to 900 and can only shorten the profile's maximum. Its
deadline starts at accepted start and includes setup. Speech and check-in never extend it.
The effective quiet limit must be below it; a conflict rejects before voice opens. Both
options reject duplicate, missing, signed, fractional, unsafe or out-of-range values. Neither
option changes the stored profile or grants.

Startup shows the effective limits. Type `usage` in the running terminal or use `jarvis usage`
from another terminal to read the same validated local result. It shows accepted starts used,
limit and remaining or explicitly uncapped, effective limits, cumulative connected time
including the live conversation, and latest completed closure evidence. Setup and teardown
do not count as connected time. Reading usage works with diagnostics off, opens no provider,
does not renew idle and saves no counters. Restarting Jarvis resets them.

You can type `usage` during either permission question. It prints the counters without
answering or extending that question. Wait for the prompt to reappear before typing a fresh
answer; queued or pasted approval text is discarded. Blank or unknown fresh answers still
deny, and the original timeout and urgent stop/mute/shutdown controls still apply.
If input cannot be refreshed, the question stays pending and replies remain blocked. Type
`usage` to retry, then answer only after the prompt reappears. A failed retry never approves
or denies the question, and there is no automatic retry loop. The original deadline and
urgent controls or EOF still cancel it.

A `jobs` command typed during either question, in any case or spacing and with any arguments,
is refused the same way: its arguments are not read, nothing is opened or started, pasted
answers after it are discarded, and the question keeps its original deadline.

The final allowed session keeps its normal deadlines. After it ends, standby is off and
further starts or standby requests refuse before permission prompts or provider work.
Unmute cannot restore the spent allowance. Saved choices remain unchanged. These counts
are not charged calls, and no confirmed monetary totals or zero-cost claim are available.
Reasoning and job budgets are separate. See [voice usage](milestones/voice-usage.md).

### English Coach

With staged starter files, `jarvis run` offers each missing package in the private terminal:
Timer 0.3.0, English Coach 0.1.0 and optional Text Stats 0.2.0 when its artifact is staged.
Check each exact version, digest and declared local-capability disclosure. Press `2` for one
explicit setup choice to install and enable that package; Timer additionally approves only its
declared `timer` local capability, while Text Stats is never approved automatically and needs
a separate deliberate `jarvis modules status text-stats` review/approval of its `text-stats`
local capability before use. Enter skips. An older Timer+Coach-only sidecar directory works
quietly without the optional Text Stats artifact. This never reinstates a disabled module or
renews a revoked capability. To install manually,
quit the running owner before changing modules. Obtain `english-coach-0.1.0.jmod`
separately. Check the source and compare its digest with the [reviewed artifact](milestones/english-coach.md).
Replace the example path and `ARTIFACT_SHA256` with the actual path and trusted digest:

```sh
jarvis modules inspect /absolute/english-coach-0.1.0.jmod --sha256 ARTIFACT_SHA256
jarvis modules install /absolute/english-coach-0.1.0.jmod --sha256 ARTIFACT_SHA256
jarvis modules enable english-coach 0.1.0 --sha256 ARTIFACT_SHA256
jarvis modules status english-coach
```

Coach is a skill, not an executable tool. It needs no capability grant.

1. Select a voice model, then run `jarvis run` in a private terminal. Lock and unlock
   the desktop once while Jarvis stays open.
2. Type `coach` while idle or say “Start English Coach” in an ordinary conversation.
   Approval of a spoken switch ends the current conversation and requests a new one.
   Review the version, digest and voice destination. To proceed,
   type the requested word and fresh code. Press Enter at the prompt to decline.
3. Ordinary microphone and hosted connection permissions still apply, including saved
   choices. Your provider receives the reviewed teaching instructions and normal voice
   session data and may charge you. Try asking for feedback on a short introduction.
4. Type `stop` to end practice. Muting or locking also cancels it. Data already sent
   cannot be recalled. The limit is 120 seconds including approval and setup, or less
   if your ordinary limits end the conversation sooner.

The [hands-free option](#hands-free-voice-actions) preauthorizes spoken switches only.
Enter at idle, `start` and wake always start ordinary conversation. Nothing automatically
retries a failed request. Live teaching quality and language support remain unverified.

### Text Stats and other reviewed local tools

Text Stats 0.2.0 is the second consumer of the shared `jarvis.local-actions/1` contract
(artifact SHA-256 `6fbdbf8967657670714b044ccc0ea82a54ba82d2639d56396e5c84ebac5967e7`). Guided
setup from a staged `text-stats-0.2.0.jmod` reviews its exact digest and local `text-stats`
capability, then one choice installs and enables it without approving the capability
automatically; skipping installs nothing and a prior revocation is never renewed. Review
`jarvis modules status text-stats` and approve its local capability deliberately through the
[module commands](#external-modules) before use. You can also install the pinned artifact
manually and approve its local capability deliberately. In hands-free mode say “Count the
words in hello world” (split speech intervals are joined safely) or type `wordcount hello
world` while Jarvis is running. It returns a clear bounded private result such as “Text
Stats: 2 words, 11 characters.” through the module's immediate receipt; requests are not
written into legacy `jobs` history, never start a hosted call and are never shared with the
model. Raw module summaries are never sent as model instructions; capability inventory drives
local guidance and generic provider guidance. A Text Stats-only installation never advertises
Timer, and a Timer-only installation never advertises Text Stats; starts and real
wake-authorized connections refresh that exact view, fail closed on refresh failure and
honor the current desktop lock when publishing tool availability. A missing, disabled,
changed or unapproved installation is consumed locally as unavailable rather than launched,
and the trusted-action gate prevents a model's premature result from being presented in its
place. The staged artifact, three-module catalog, local peer/desktop fixtures and a private
terminal are still required for verification; no real account or service is used.

### Local agent, desktop, connectors, reminders and tray

These routes are opt-in, local-only and disabled by default; all need a private terminal, and most also need a verified unlocked desktop observer or a disposable synthetic equivalent:
- `jarvis agent` configures one loopback reasoning endpoint, workspace/operation scope and budget, with a separate enable consent; each in-run task needs fresh confirmation and results remain private local history.
- `jarvis desktop` waits boundedly on one desktop lock observer for a verified unlock (supported transient states wait with at most one meaningful instruction; terminal observer errors refuse at once), then confirms one exact X11 window. Focus/click/type use an explicit exact-target confirmation and controlled focus handoff from your terminal, rechecking identity and focus before input and aborting on drift or lock withdrawal. Apps come only from fixed curated identities with fixed arguments (no arbitrary executable/argument launcher); launch binds only a newly created window and never a preexisting same-title window.
- `jarvis connectors` requires verified unlocked desktop observation, holds profile ownership, and previews/confirms everything. Loopback mail separate draft/send, calendar conflict/create, browser peer read and scoped files revalidate lock, consent and preview at use; bounded streaming typed receipts reject malformed replies; mail drafts are tied to endpoint/recipient/content/version and invalidated on change; idempotency identity is journaled before effects and reconciliation contacts only the original recorded destination without resending; scoped files refuse symlinks, nonregular targets, path changes after confirmation and unrelated overwrite. Real accounts/services are still required for any live integration (not provided).
- `jarvis reminders` stores timezone-aware SQLite reminders with explicit consent (off by default), quiet hours, bounded indexed claims that skip quiet zones and compare-and-set current row facts. The running owner displays due reminders privately only while the desktop is verified unlocked and no question/mute/stop is active, defers and returns claims to pending on lock/withdrawal, retrieves already-due reminders at a later start, keeps failed-display rows honestly claimed (not delivered), and never sends labels to providers.
- `jarvis tray` provides private IPC `status`/`pause`/`resume`/`emergency-stop`/`quit`; emergency-stop sends the owner's `shutdown` and stops owner work, not separate `jarvis desktop` sessions or unrelated apps. `autostart on|off|status` manages only an owned marked `$XDG_CONFIG_HOME/autostart/jarvis-tray.desktop` atomically, refuses/preserves foreign or symlinked entries, is idempotent, and invokes the stable installed `<prefix>/bin/jarvis` launcher so upgrades keep working.
Settings exposes them under More apps, diagnostics and help. All synthetic evidence uses disposable loopback peers, Xvfb/GJS fixtures, synthetic lock observers and XDG roots; no real account, owner desktop, physical tray or local peer service is bundled.

### Installed Timer and standalone Timer service

Timer 0.3.0 owns its countdown state, stable IDs, optional titles, alarms and event log in a
private module store. It can be used independently of Jarvis with its own SQLite state and
owner-only detached service. With the optional standalone command installed, try

```sh
jarvis-timer start 5m --title Tea --sound chime
jarvis-timer start 90s --title Eggs --sound bell
jarvis-timer list
jarvis-timer completed
jarvis-timer stop
```

Use `jarvis-timer status ID` or `jarvis-timer cancel ID` with an ID from the list.
From a trusted checkout of the modules project, use `./modules/timer/timer.py` in place
of `jarvis-timer`. The engine installer alone does not install the standalone command.

Durations are 1 second through 24 hours (plain seconds or `s/m/h` combinations); `--json`
returns bounded machine receipts. `--sound chime|bell|off` chooses one generated fixed bounded
Linux `pw-cat` tone pattern per timer or silence (`--alarm off` is silent too); the standalone
service records one honest `timer.alarm_failed` event and failed delivery file if playback is
unavailable, never plays a claimed/delivered completion twice, and keeps its lock file while
never unlinking a live owner's socket/pid. `start` returns an immediate accepted receipt and exits
while the detached service keeps running without Jarvis, voice or a terminal; another
invocation sees the same state. A duplicate title is a separate timer; missing/invalid
durations and late cancellations are refused; idempotent retries return the original
receipt. With `alarm on`, completion writes exactly one `alarm-<eventId>.json` file into the
alarm sink (`<state-dir>/alarms` by default) using exclusive creation; `alarm off` writes
none. Stopping or killing the service means alarms do not fire while stopped; the next start
recovers persisted wall-clock deadlines, marks overdue timers elapsed and attempts pending
alarm delivery once. No system service or autostart is installed. State is owner-only and
bounded (32 pending, 256 stored, 512 events/idempotency entries).

For Jarvis, install and approve the reviewed Timer 0.3.0 artifact using starter setup or the
[module commands](#external-modules). Jarvis uses a separate private work directory beside
the profile (`profile.json.module-state-timer`) mounted into the Linux sandbox at `/work`;
it never reads or cancels standalone state. The reviewed exact artifact digest and aggregate
action-set fingerprint are checked before launch. Typed `timer 55`, `timer 2 minutes`,
`timer 1 hour` (append `silent` for alarm off), `timer list`, `timer status [title]` and
`timer cancel [title]` work in a verified private terminal. Starting and cancelling require
fresh confirmation. Hands-free mode uses the existing explicit verification setting
(default off only for Timer) and current lock checks. The module is authoritative: typed and
spoken status/list/remaining time are read from it after sleep or reconnect, not estimated by
the host, and events are reconciled across disconnects.

Hands-free requests use a bounded English grammar. Try “Set a tea timer for two minutes”,
“Cancel the eggs timer” or “How much time is left on the tea timer?” Retrospective narrative,
quoted speech, negation, multiple actions and genuinely overlapping
assistant audio do not launch; overlap gets a clear non-executing retry. Incomplete duration
or unit asks one bounded clarification; two or more active timers make a no-target status/
cancel ask “Which timer?” and only a fresh, unique target answer acts (stale answers expire
and do nothing). The terminal reports the start and completion. Local alerts are the default.
[Timer voice announcements](#timer-voice-announcements) can use the hosted voice instead.
Mute defers completion delivery until a safe unmuted pause (or expiry); a refused cue reports
that local audio was unavailable instead of claiming delivery. The separate status lookup supplies only
current status/remaining time (or a bounded multiple-timer count) on the already opted-in
exact status-sharing route, never titles, IDs or module text. During a recognized local
action turn the host drops incoming provider audio and suppresses assistant
transcript text, so a model's premature success/status guess cannot be presented as an
outcome.

Jarvis-owned timers survive voice idle/disconnect/reconnect while Jarvis stays open. Quit,
a detected lock, withdrawal/revocation, shutdown or terminal closure stop the broker and
cancel this run's Jarvis-owned pending timers before closing the module sandbox; standalone
timers are untouched. Existing `jobs` history remains readable for older jobs; new
module-service operations and results are not written into that legacy job store.
Updating Timer or Text Stats requires the manager's exact new pin; update clears approvals
and disables the module until explicit reapproval, and rollback preserves the old artifact
with cleared approvals. Guided starter setup additionally offers a previously approved active
Timer 0.2.0 one exact reviewed upgrade to 0.3.0 (old/new digests, effects, copied verification
overrides, preserved settings/job history, retained rollback artifact); skip leaves bytes
unchanged, disabled/revoked grants are never renewed, and Text Stats remains optional and
separately approved. Physical audio/STT, real desktop lock hardware, live providers and a
real 24-hour wall-clock expiry remain unverified.

### Background jobs (trusted hosts only)

The production Timer and history path is described above. Embedding applications may still
supply `CliPorts.jobs` for the existing fixed-source interface below, as used by the offline
example. These hosts retain their original confirmation words and notice policy.

`jobs` commands let the profile owner approve one fixed local lookup, let it finish after the
conversation ends, and read its result later in the same terminal. They need facts the
embedding application must supply: a trusted host must report that this computer is unlocked,
unrevoked and not private, report every change before it applies, and provide the single
fixed lookup. The lookup is either a read-only adapter with no inputs, or one registered module
tool of capability kind `local` together with the exact inputs it always receives, both fixed
by the host. Without one or the production desktop observer, `help` does not list jobs
and every `jobs` command answers that jobs are not available, before reading storage or
starting work. Redirecting standard output also disables jobs, even with a trusted host.
No flag, environment variable, setting, provider, module or control-socket
request can enable them, and none can choose the tool or its inputs. Offline journeys inject
the host through `CliPorts.jobs`; see the [offline tool example](#offline-tool-example).

| Command | Effect |
| --- | --- |
| `jobs` | List this profile's jobs: metadata only, newest first, at most 8 rows. |
| `jobs status <job-id>` | One job's state, adapter and version, dates and result availability. Works when the list is truncated. |
| `jobs topic <label>` | Jobs whose short label contains the code. Jarvis lists up to 8 matches with IDs and never picks one for you. |
| `jobs day today\|yesterday\|YYYY-MM-DD` | Jobs created on that calendar day in the local time zone. |
| `jobs read <result-id>` | After a fresh `show`, display one kept result. |
| `jobs cancel <job-id>` | After a fresh `cancel`, cancel a job that awaits approval or is running. |
| `jobs delete <job-id>` | After a fresh `delete`, remove the kept result; minimal metadata stays until it expires. |
| `jobs reconcile <job-id>` | Only when the host has a status record. After a fresh `check`, ask it what happened to an unknown job. Never reruns it. |
| `jobs submit` | Propose the host's fixed lookup. It runs once only after a fresh `approve`. |
| `jobs help` | Show these commands. |

The first word must be `jobs`; case and spacing are ignored. Other subcommands, missing or
extra arguments and malformed IDs are refused locally. Nothing typed is
passed to the lookup. An adapter proposal has no inputs. A tool proposal has only the host's
fixed inputs. A host that supplies both kinds, neither, unreadable values, inputs that do not
name each declared field exactly once as text, or a tool binding that cannot be attached keeps
jobs off: Jarvis says the job source is invalid and never falls back to another lookup.

The proposal shows its purpose, adapter and version, one dispatch, the deadline (60 seconds
for approval and work), retention (result text up to 24 hours, metadata up to 7 days, in this
profile only), and what sleep, cancel and quit do. Each question needs fresh typed input. Text
pasted before the prompt is discarded, and anything except the exact word declines. A blank
line, a timeout, `stop`, `mute`, `quit` or any microphone or connection question withdraws
it without approval. Jarvis checks again before acting. If the host becomes unavailable or
you mute before the action starts, the old answer no longer counts, even after you unmute.
Type the command again to get a new question. If the terminal cannot display the full proposal and question immediately,
Jarvis declines rather than accepting a blind answer. Approval covers that one job only and is never saved.

A tool proposal also shows the fixed source and version, the module, its version, server and
tool, the capability (always declared `local`), that the destination is this computer, and
the module's own capability description labelled as untrusted text that Jarvis did not check.
It shows the inputs exactly as the tool receives them, as canonical JSON, and the effective
limits: the module's call timeout (the earlier of it and the job deadline wins), the result
size and how many calls the module may run at once, shared with conversation. Each value is
shown unchanged or not at all: text longer than 1,024 characters (128 for names, 512 for the
description) or that would need terminal escaping makes Jarvis refuse the job before asking,
with nothing run. The module validates the inputs before the question; if validation would
change them, or the module or binding was removed or replaced, `jobs submit` refuses first.

Saying “sleep”, typing `stop` and idle closure end only the conversation. The job keeps
running and opens no connection or microphone, and it does not refresh idle time. `jobs
cancel` cancels it. Quitting Jarvis, a lock, lost permission and private mode cancel it too.
An emergency stop turns jobs off for the rest of the run. Work that was already sent and then
cancelled or interrupted stays `outcome unknown`. Jarvis never retries it, and it blocks new
jobs. If the host has a status record, `jobs reconcile` can check it; otherwise it stays blocked.

Job information is written only to an interactive terminal, in one direct nonblocking attempt
when no question is open, the microphone is not muted and no other output is pending. It is
never queued, held behind a question, retried, spoken, logged or written to a redirected
output. Jarvis checks everything again just before the write. Any change during the read
withholds the output, even a lock followed at once by an unlock: type the command again.
Result text is untrusted. It is shown between markers, one line at a time, made terminal-safe
and limited to 64 lines. Jarvis never speaks results; read them with `jobs read`.
See [background work](milestones/background-work.md#terminal-owner-jobs).

#### Result notices (opt-in trusted hosts only)

A trusted host may also report two current choices: whether you opt in to a notice in this
terminal, and, separately, whether it may appear when no conversation is open. Without
the first opt-in, results stay private until `jobs read`. With that opt-in, a job
that finished in this run can produce one fixed line, `A job result is ready. Type jobs to see
it.`, with no label, ID or result text:

- During the conversation in which you typed `jobs submit`, only after your latest turn was
  answered and its audio finished. Never while you speak, while a reply is pending or playing
  (including the five seconds before “Still waiting for a reply…”), after “stop talking”
  until a new answered turn, during the idle check-in, during a spoken control, or while any
  question is open.
- With no conversation open (standby or ready, not muted), only with the separate offline
  choice. A later conversation never receives an earlier conversation's notice.
- Never after a restart, after a lock or revocation for a result from before it, while
  muted, connecting or shutting down, or with redirected output. Such results stay readable
  with `jobs read`. When earlier lines have not reached the terminal yet, the notice waits for
  a later pause. It is written once, directly; it is never queued, repeated or spoken, and it
  opens no microphone or connection and does not change idle time.

Production uses only the separately approved per-Timer notice and cue described above.

#### Checking an unknown job (hosts with a status record only)

A job that was sent but whose outcome never arrived (Jarvis quit or crashed, the job was
cancelled or timed out after it was sent, or the lookup could not say) is listed as `outcome
unknown`, `cancelled after it was sent, outcome unknown` or `timed out after it was sent,
outcome unknown`. It is never run again, and `jobs submit` stays blocked while it is unknown.

A trusted host may also provide a read-only status record for its lookup. Only then does
`jobs help` list `jobs reconcile <job-id>`. The command shows which status record it asks
and that it never reruns the lookup, sends nothing you typed and creates no result text or
notice. Type `check` to ask; anything else, and the same withdrawals as the other job
questions, leave the job unknown. Jarvis asks once about that job's own recorded operation;
you cannot type an outcome.

| Answer | Effect |
| --- | --- |
| Confirms it finished | Recorded as `finished` with `no result kept`. The result text was never received, so there is nothing to read. |
| Confirms it failed | Recorded as `failed` with the record's short reason code, shown by `jobs status`. |
| Does not know, no usable answer within 10 seconds, or an answer that does not match the job | Stays unknown. Nothing is saved. |
| A lock, `mute`, `stop`, `quit` or lost permission while asking | The check stops and the job stays unknown. |
| Another check of the same job still open | `already being checked`. Nothing changes. |

Only a confirmed answer unblocks `jobs submit`, and a new job still needs its own `approve`.
A job that is no longer unknown, or still running, is refused before any question. If the
unknown job's record expired first, jobs stay blocked for that profile and nothing here can
check or reset it. The confirmed state is shown once, directly, like other job information.
Without a status record, `jobs reconcile` explains that this Jarvis cannot check unknown jobs.
See [reconciling unknown outcomes](milestones/background-work.md#reconciling-unknown-outcomes).

#### Offline tool example

[`apps/cli/examples/offline-weather.mjs`](../apps/cli/examples/offline-weather.mjs) shows what
a trusted embedder does, offline and with invented data. It is not a weather feature, a
provider or a module process, and `jarvis` never loads it. It registers the synthetic module
`synthetic.weather` 1.0.0 (server `weather`, tool `forecast`, capability `lookup`, kind
`local`) on a new tool executor, binds it with a synthetic in-process implementation, pairs it
with the fixed inputs `city` Urmia, `date` 2026-12-16 and `units` celsius, and calls the
compiled `runCli` for `jarvis run --idle-seconds 10`. The implementation reads a two-number
table (high 4, low −3) and answers 20 seconds after it is called. It then answers the same
call a second time, one second later; a call settles once, so the second answer changes
nothing. The module's call timeout is 45 seconds, long enough for a full 10-second idle close
before the answer and still inside the 60-second job deadline. The example's host always
reports the computer as unlocked because it cannot observe the desktop; a real embedder must
report every lock, revocation and private mode.

Everything runs in a new temporary profile with a fake microphone that hears nothing, a
silent speaker and a fake voice provider that only acknowledges the connection. The saved
voice route is a placeholder for that fake provider: no key is stored, the network is
disabled in the process, and nothing leaves the computer even though the permission question
names a hosted destination. The temporary profile is removed on exit. Keep `TMPDIR` short
(for example `/tmp`): the runtime socket path must fit the local socket limit.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @jarvis/cli run build
node apps/cli/examples/offline-weather.mjs
```

1. Press Enter, answer `once` to the microphone question and `once` to the connection
   question. `Connected. Talk now.` appears.
2. Type `jobs submit`. Check the proposal: inputs
   `{"city":"Urmia","date":"2026-12-16","units":"celsius"}`, call timeout 45 s, result up
   to 512 bytes, at most 1 call at once. Type `approve`.
3. Say or type nothing. About 10 seconds after connecting, `Conversation ended: nobody spoke
   for a while.` The job keeps running with no connection or microphone.
4. About 20 seconds after approval the synthetic answer arrives. Nothing is shown. Type
   `jobs`: the job is `finished` with a result ID.
5. Type `jobs read <result-id>`, then `show`. The untrusted result is
   `{"city":"Urmia","date":"2026-12-16","highC":4,"lowC":-3,"source":"synthetic","units":"celsius"}`.
6. Type `quit`. The example prints a summary: one tool call with those inputs, two answer
   attempts for it, no abort, one fake voice connection opened and closed.

Limits: one fixed tool and input set per run, a placeholder lock state, synthetic timing and
no real module process, provider, forecast or cost. Typing `jobs cancel <job-id>` or `quit`
before the answer aborts the call; the job then stays `outcome unknown` and blocks new jobs
in that temporary profile, which the example removes anyway.

### Standby

Run `jarvis run --standby` to use the files in `$HOME/.local/share/jarvis/wake-models`.
Use `--wake-models <absolute-directory>` to override that location. Bare `jarvis run`
starts manually, without wake listening or the local connection and end sounds.

Put the three [approved model files](../packages/voice/README.md#wake-model-files) in one directory. Jarvis does not download them. The “Hey Jarvis” model is for non-commercial use only. If you installed the files elsewhere, change `models` once to point to that directory. Run these commands in the same shell:

```sh
models="$HOME/.local/share/jarvis/wake-models"
jarvis wake check --wake-models "$models"
jarvis wake test --wake-models "$models"
```

`wake check` checks the files, voice selection and saved permissions without opening a microphone, reading keys or changing settings. It cannot verify accuracy. If a permission save is pending, the check leaves it alone and reports no saved choice.

Stop any running Jarvis before `wake test`. Type `yes` at the new prompt. Wait until the detector is ready, then say “Hey Jarvis”. The trial lasts up to 15 seconds including warmup. It reports the peak score and threshold when available, releases the microphone and exits.

If you have to repeat yourself, measure sensitivity offline first:

```sh
jarvis wake calibrate --wake-models "$models"
```

Stay quiet for the first measurement. For each of three attempts, press Enter when prompted, wait for “Scoring ready” and say “Hey Jarvis” once. Both local trials ask for fresh consent. Neither opens a provider connection, saves audio or changes the microphone level. Standby can apply a saved input level, so compare at the level you intend to use.

The threshold defaults to `0.5`. If calibration recommends a value, add `--wake-threshold` followed by that value to `wake test`. Try both the wake phrase and ordinary background noise. Lower values can start paid conversations by mistake. Only after a successful trial, pass the same option to `run` if you want to use it. The CLI accepts `0.10` through `0.99` and does not save the choice. Without that option, start standby at the default:

```sh
jarvis run --standby --wake-models "$models" --check-in
```

For repeated wakes without pressing Enter, choose **`process`** at the wake microphone prompt. This lasts until Jarvis exits. Choose `always` to remember wake permission across launches. To forget it, quit Jarvis and run `jarvis permissions revoke wake`. Neither choice approves conversation capture or a hosted connection. Those have separate prompts. If either still asks, answer it in the terminal before you speak.

`yes` means `once` at the wake prompt. It expires as soon as the listener releases the microphone, including on activation, mute, disarm or a wake fault. To enable it again, type `standby` in the running Jarvis terminal and choose a new lifetime. Enter starts a manual conversation instead. Launch with `--standby` or `--wake-models` to make the detector available.

#### What to listen for

1. Wait for the short **ready** tone to finish, then say “Hey Jarvis”. Standby listens locally and sends nothing to the provider. Warming up is not ready.
2. Two rising notes mean Jarvis heard the wake phrase. **Wait for “I'm here”, three rising notes or “Connected”** before asking your question. Jarvis discards wake audio and opens fresh conversation capture. Words spoken during connection can be lost. The provider may charge for a connected session.
3. Say “sleep” or wait for the quiet timeout. A falling tone marks the local end, not confirmation from the provider. If wake permission still applies and standby remains enabled, wait for the next ready tone and say “Hey Jarvis” again. No provider connection opens just because standby resumes.

Linux hands-free mode can say “I'm here” and the optional check-in question using `/usr/bin/espeak-ng` locally. If unavailable, it uses [distinct tones](milestones/voice-cues.md). No extra hosted greeting is requested. Your speech or a reply can interrupt the sounds. If you decline conversation access after a wake and the detector stops responding, restart standby by restarting Jarvis rather than relying on the listening status alone.

## Control from another terminal

The same commands work from a second terminal of the same user while `jarvis run` is running:

```sh
jarvis status
jarvis usage
jarvis start          # the approval question still appears in the Jarvis terminal
jarvis stop-talking
jarvis mute
jarvis unmute
jarvis stop
jarvis standby
jarvis diagnostics
jarvis shutdown
```

They use an owner-only socket in `$XDG_RUNTIME_DIR/jarvis`. Each request names one fixed command; anything else is rejected. Status shows the model, state, microphone, standby and how the last conversation ended, never conversation text.

The microphone line comes from Jarvis's state, not from measuring the device:

| State | `Microphone:` |
| --- | --- |
| Ready | not in use; it opens when a conversation starts |
| Standby | listening on this computer for “Hey Jarvis” only; nothing is sent |
| Muted | muted; nothing opens it until you unmute |
| Connecting | opens for the conversation that is starting; nothing is sent until the provider confirms it |
| In a conversation | in use by the conversation; your speech goes to the voice model |
| Ending the conversation | closing |

`unmute` only allows the microphone again. It does not open it or start a conversation.

## Settings

| Command | Effect |
| --- | --- |
| `jarvis agent [help]` | Private terminal menu for one disabled-by-default loopback reasoning endpoint, explicit enable consent, workspace/operation scope and budget. While running use `agent status`, `agent result`, `agent cancel`, `agent <objective>` or `agent follow <objective>`. Every task needs fresh positive-word/code confirmation; results are untrusted private local history. |
| `jarvis desktop [help]` | Private X11-only session waits boundedly for a verified unlocked observer, confirms one exact window, enables only curated fixed app identities (new-window binding only), performs explicit target confirmation and controlled focus handoff for inspect/focus/click/type bounded ASCII, rechecks identity/focus and aborts drift/lock withdrawal; emergency stop stops only session-owned processes. No screenshot, clipboard or Wayland support. |
| `jarvis connectors [help]` | Private terminal, verified-unlocked, profile-owned routes for disabled-by-default loopback mail draft/send, calendar conflict/create, browser read and scoped files. Lock/consent/preview revalidated at use; strict bounded typed streaming receipts; draft bound to endpoint/content/version and invalidated on change; idempotency journaled before effects; reconciliation only original destination and never resent; files confined through all parents with symlink/change/overwrite refusals. |
| `jarvis reminders [help]` | Add/list/cancel/reschedule explicit SQLite reminders with IANA timezone conversion, explicit notification consent (off by default), quiet hours, service-side enabled check and bounded mixed-zone compare-and-set claims. The running owner shows one private terminal line when due only under verified unlocked desktop/disclosable conditions, defers pending on lock/withdrawal, retrieves due notices at later starts and reports failed-display claims honestly; no hosted connection, audio or provider labels. |
| `jarvis tray [help]` | Run X11 status-icon tray with private IPC `status`, `pause`, `resume`, `emergency-stop`, `quit`; commands map to existing owner `mute`/`unmute`/`shutdown` (emergency stop does not signal separate desktop visits or unrelated apps). `autostart on|off|status` manages only an owned marked `$XDG_CONFIG_HOME/autostart/jarvis-tray.desktop` atomically/idempotently, preserves foreign/symlinked files and uses the stable installed prefix launcher across upgrades; requires the installed bundle. |
| `jarvis settings` | Open the English interactive preferences menu. |
| `jarvis doctor` | Read-only local configuration observations and next steps, with explicit unchecked capabilities. |
| `jarvis models` | List voice models; the selected one is marked. |
| `jarvis select <number or provider/environment/model>` | Select a voice model. |
| `jarvis key set` / `jarvis key remove` | Store or remove the key for the selected provider and endpoint. |
| `jarvis diagnostics on` / `off` | Numeric counters for the next run, off by default. They stay in memory and appear only when asked for. `voice` is cumulative; `host.voiceConversation.scope` labels the separate conversation snapshot as `0` none, `1` active or `2` latest completed. Its audible/silent rejected-frame counts during/after speech, gate recoveries and output-pipe audible frames are observations, not lost-speech durations or proof of physical speaker output. `host.capabilities` shows bounded owner lifecycle counters (`requests`, `clarifications`, `dispatches`, `starts`, `settled`, `cancelled`, `failures`, `refusals`, `deliveryAttempts`, `deliveryAccepted`, `deliveryRefused`, `lastStage`, `lastRefusal`, `timerClarificationsAsked`, `timerClarificationAnswers`, Text Stats/agent routing and settlement counters, proposal routing counters including `localProposalAmbiguous` and `localProposalAdapter`) with no text, arguments, identifiers, paths or payloads; stage/refusal codes are documented in [Background work](milestones/background-work.md#host-capability-inventory-and-shared-adapter-contract). `host.turnRejects` separately counts local completed turns rejected as `closed`, `overlap`, `blocked`, `noSpeech`, `control`, `invalid` or `stale`. The provider section describes the latest connection attempt, including one that failed before it connected: how far startup got (`stage`), how it ended (`outcome`), the HTTP status and the answer's candidate counts, each code with its meaning. The codes are listed in [Startup diagnostics](providers/typescript-live.md#startup-diagnostics). |
| `jarvis permissions list` | Show which of the three local microphone scopes and which exact hosted voice destinations are saved as `always`. Everything else asks. |
| `jarvis permissions revoke microphone-check` / `conversation` / `wake` | Revoke one local saved choice so that scope asks again. |
| `jarvis permissions revoke connections` | Revoke every saved hosted voice destination without changing local microphone choices. |
| `jarvis permissions revoke all` | Revoke all saved local and hosted choices. |

Settings writes are refused while Jarvis is running for the same profile: stop it first. The profile is `$XDG_CONFIG_HOME/jarvis/profile.json` (or `~/.config/jarvis/profile.json`), owner-only. It holds the selection, session limits and the diagnostics switch, never a key, approval or conversation text.

The settings menu itself can inspect the profile during a run. Its write actions still use
the existing ownership rule. Local doctor observations do not claim that a process is running.

### Adding a menu action

Keep shared English menu copy in
[`menu-copy.ts`](../apps/cli/src/menu-copy.ts). Use action IDs for behavior, never display
labels. Add an action's command arguments and guidance key in
[`menu.ts`](../apps/cli/src/menu.ts); the same description supplies contextual help and the
action review. Delegate to `runCli` so direct and menu routes retain one validation and
permission path. Add no placeholder action for an unavailable feature. Refresh persisted
state only after a command completes, and keep file reads outside key navigation.

Input remains owned by `TerminalInput`, including arrows, paste rejection, quiet input
barriers and hidden entry. Use its menu reader between actions and release raw mode before
calling a command. Output goes through nonblocking `TerminalOutput`; never use a synchronous
terminal writer for prompts. Check a real disposable terminal at wide and narrow widths, in
English and non-English locales with identical English controls. Check Back, cancellation,
EOF, interruption and typed-ahead input. Update the
[terminal menu record](milestones/terminal-menu.md) with the observed result and remaining
limits.

Saved permissions live separately in `permissions.json` beside the profile, also owner-only and bounded. They contain only the three local booleans and exact voice provider/environment/model destinations: no prompt text, transcript, audio, credential or device serial. Per-input levels live independently in `input-profiles.json`: a bounded owner-only list of opaque identities and safe linear levels plus the separate automation boolean. Saving a level does not grant microphone use or hosted access. Missing preferences mean no profiles and automation off; invalid or unsafe preferences disable automation and are not replaced automatically. Missing permissions mean ask. Malformed, oversized, unsafe or unwritable storage fails closed: Jarvis can ask for temporary use but does not claim an always choice was saved. Both permissions and input preferences use private pending markers to preserve the prior complete decisions through interrupted or uncertain writes; the next load restores them before any grant or automation choice can be used. Revoking existing permissions does not depend on readable volume preferences. Ordinary profile writes are unchanged. Settings commands use the same exclusive profile lock as `run`. Stop Jarvis before editing or revoking settings. The read-only `wake check` does not take this lock or recover pending saves. Capture stops immediately on shutdown, while profile ownership is retained for a bounded permission-finalization period.

## Exit status

`0` success, `1` refused or failed (including missing wake prerequisites, refusal or detector timeout), `2` usage error, `3` Jarvis is not running (control commands), `4` the terminal cannot be written without blocking (`setup`, `key set`, `run`, `wake test`, `audio check`, `audio save-current` and `audio calibrate` refuse to start), `70` Jarvis stopped after an internal error, `130` forced exit on a second signal.

## When something goes wrong

Messages name the problem without quoting keys, file contents or provider text.

- **"The system keyring is not available"**: start a desktop session with a Secret Service keyring and install `secret-tool`.
- **"Conversation ended: the connection could not be opened"**: check that a key is stored (`jarvis key set`) and that the network is reachable.
- **"Conversation ended: the provider reported a failure"**: turn diagnostics on and try once more (see below). `jarvis diagnostics` then shows where startup stopped.
- **"The provider did not confirm the close in time"**: the provider did not acknowledge the end of the session within its deadline. Jarvis closed the connection on this computer anyway.
- **"Jarvis is already running or checking audio with this profile"**: another `jarvis run` or `jarvis audio check` owns it. Use `jarvis shutdown` or the terminal it runs in (Ctrl-C ends an audio check).
- **Paused terminal**: if the Jarvis terminal is paused with Ctrl-S, Jarvis keeps working, holds at most 64 KiB of output and still stops within its shutdown limits. Output written while paused may be lost.
- **Exit status 4, "Jarvis cannot write to this terminal without risking a hang"**: Jarvis writes to a terminal through its own nonblocking connection to it (`/proc/self/fd`). When that cannot be opened, `setup`, `key set`, `run` and `audio check` stop before reading input, touching the profile or keyring, or opening audio or a connection, because their questions might never be seen. The notice appears on whichever output is still safe; when neither is, only the exit status reports it. Control commands such as `jarvis status` and `jarvis shutdown` still work, but their text is not shown on such a terminal.

## Retry after a startup failure

Each try connects to the provider once and may be billed. Jarvis never retries by itself.

1. Rebuild from the updated checkout:

   ```sh
   pnpm install --frozen-lockfile --ignore-scripts
   pnpm --filter @jarvis/cli run build
   ```

2. Run `jarvis diagnostics on`, then `jarvis run`.
3. Press Enter, answer each permission prompt separately, and wait for “Connected” before saying one short sentence.
4. Say “sleep” or type `stop`, then type `diagnostics` (or run `jarvis diagnostics` in another terminal).
5. Note the provider section's `stage`, `outcome`, `httpStatus`, `answerCandidates` and `answerCandidatesUsed`. They are numbers only and safe to share. Then type `quit`.

## Limits

- Users have reported live conversation and local playback. Synthetic checks do not establish physical wake accuracy, microphone calibration, provider behavior or billing.
- The approval question shows provider, endpoint environment and model, not the endpoint URL.
- Device selection is the desktop default; there is no option to choose a microphone or speaker.
- The terminal is English in every locale. Conversation languages depend on the selected model and verified provider behavior; exact local spoken controls have their own bounded coverage.
- Linux only. Other platforms need their own voice and keyring adapters.
