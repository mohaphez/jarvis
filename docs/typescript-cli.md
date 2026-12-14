# Jarvis on the Linux terminal

`jarvis` is the command-line client of the TypeScript engine (`apps/cli`). It sets up a voice model and runs plain voice conversation in English and Persian, with no modules. It also controls a running Jarvis from another terminal.

**Status: early development.** Every check of this client so far used synthetic voice, a synthetic provider and a stub keyring. No live provider session, real microphone, real speaker or real keyring has been tested with it. One earlier live trial on the `opencode / hosted / gpt-live-1.1` route produced a session with audio and transcripts; that is the only live evidence for any route. See [the live transport decision](providers/typescript-live.md).

## What it does and does not do

- Jarvis talks. It answers questions, keeps track of the current conversation for follow-ups and helps with language questions.
- It cannot browse, sign in to or read any account, remember earlier conversations, set timers or run any action or tool. Modules, jobs and MCP servers are not part of this client yet.
- Each run asks before it connects. Only a typed `yes` in the Jarvis terminal allows the connection; it lasts until Jarvis stops.
- Conversation text is shown in the terminal only when standard output is a terminal. It is never written to a file, pipe or log, and Jarvis keeps no recording.

## Requirements

- Linux on a little-endian computer, in a normal login session (`XDG_RUNTIME_DIR` set, owner-only).
- Node.js 22.13 or newer and pnpm 12.28.
- PipeWire's `pw-cat` at `/usr/bin/pw-cat` for the microphone and speaker. Jarvis uses the desktop's default devices.
- A Secret Service keyring (GNOME Keyring, KWallet or compatible) and libsecret's `secret-tool` at `/usr/bin/secret-tool`, in a session with `DBUS_SESSION_BUS_ADDRESS`. Without them Jarvis cannot store or read a key. There is no plaintext fallback.
- An API key for the provider you select: OpenCode for the `opencode / hosted` routes, or OpenAI for the `openai / direct` routes. Conversations may be billed by that provider. Jarvis shows no cost and sets no budget.
- Optional, for "Hey Jarvis" standby: the three approved openWakeWord model files in one directory you own. See [Wake model files](../packages/voice/README.md#wake-model-files) for names, digests and licenses. Jarvis does not download them.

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
jarvis setup
```

Setup introduces Jarvis and lists the voice models with how well each is established. You choose one by number. Then it asks whether to store an API key now. The key is typed hidden, goes straight to the system keyring and is never checked with the provider: your first conversation shows whether it works. Setup makes no network request.

Answering anything but `y` skips the key, and setup still succeeds. If you asked to store a key and the keyring refused it or you cancelled the entry, setup keeps the selected model, says that no key was stored and exits with status 1. Run `jarvis key set` to try again.

Without a terminal, select a model with `jarvis select` and add the key later from a terminal with `jarvis key set`. Keys are never accepted as arguments, files or environment variables.

## Check the microphone

```sh
jarvis audio check
jarvis audio check --playback
```

The audio check measures the microphone on this computer. It needs no setup, voice model, key or network: it reads no profile, never touches the keyring and contacts no provider. It needs a terminal, PipeWire's `pw-cat` and a normal login session. Like `jarvis run`, it takes this profile's lock, so it refuses while Jarvis is running, and Jarvis, `setup`, `select`, `key` and `diagnostics` are refused until it ends.

1. Jarvis says which microphone it opens (the system default) and for how long, and asks `Open the microphone? Type yes to allow`. Anything else, no answer within 60 seconds, Ctrl-D or Ctrl-C leaves the microphone closed. Text typed before the question appears never answers it.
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

## Talk

```sh
jarvis run
```

Press Enter to talk. Jarvis shows the exact destination (role, provider, endpoint environment and model) and asks `Connect? Type yes to allow`. Anything other than `yes` or `y`, or no answer within 15 seconds, sends nothing. Then:

- Speak normally. A notice appears when a reply takes longer than 2 seconds and disappears when the reply starts.
- Say "stop talking" («حرف نزن», «ساکت شو») to stop the reply that is playing. The conversation continues.
- Say "sleep" («بخواب», «برو بخواب») to end the conversation.
- A conversation also ends after 60 seconds without activity and after 15 minutes in total. Both limits can be shortened in the profile, never extended. Jarvis never reconnects by itself.

Type a command in the Jarvis terminal: `start` (or Enter alone), `stop`, `stop-talking`, `mute`, `unmute`, `standby`, `status`, `diagnostics`, `help` or `quit`. Ctrl-D, Ctrl-C, `SIGTERM` and `SIGHUP` also stop Jarvis. A second signal during shutdown exits at once.

### Standby

```sh
jarvis run --standby --wake-models /absolute/path/to/models
```

Standby listens on this computer for "Hey Jarvis" and sends nothing before the wake. With `--wake-models` given, `standby` can also be turned on later. Without the model files there is no standby; Jarvis refuses instead of falling back.

## Control from another terminal

The same commands work from a second terminal of the same user while `jarvis run` is running:

```sh
jarvis status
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
| `jarvis models` | List voice models; the selected one is marked. |
| `jarvis select <number or provider/environment/model>` | Select a voice model. |
| `jarvis key set` / `jarvis key remove` | Store or remove the key for the selected provider and endpoint. |
| `jarvis diagnostics on` / `off` | Numeric counters for the next run, off by default. They stay in memory and appear only when asked for. The provider section describes the latest connection attempt, including one that failed before it connected: how far startup got (`stage`), how it ended (`outcome`), the HTTP status and the answer's candidate counts, each code with its meaning. The codes are listed in [Startup diagnostics](providers/typescript-live.md#startup-diagnostics). |

Settings commands are refused while Jarvis is running for the same profile: stop it first. The profile is `$XDG_CONFIG_HOME/jarvis/profile.json` (or `~/.config/jarvis/profile.json`), owner-only. It holds the selection, session limits and the diagnostics switch, never a key, approval or conversation text.

## Exit status

`0` success, `1` refused or failed, `2` usage error, `3` Jarvis is not running (control commands), `4` the terminal cannot be written without blocking (`setup`, `key set`, `run` and `audio check` refuse to start), `70` Jarvis stopped after an internal error, `130` forced exit on a second signal.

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
3. Press Enter, type `yes`, and say one short sentence if it connects.
4. Say “sleep” or type `stop`, then type `diagnostics` (or run `jarvis diagnostics` in another terminal).
5. Note the provider section's `stage`, `outcome`, `httpStatus`, `answerCandidates` and `answerCandidatesUsed`. They are numbers only and safe to share. Then type `quit`.

## Limits

- No live provider, microphone, speaker or keyring has been exercised with this client. The audio check was verified with synthetic audio only; its numbers on real hardware are not yet confirmed.
- The approval question shows provider, endpoint environment and model, not the endpoint URL.
- Device selection is the desktop default; there is no option to choose a microphone or speaker.
- The terminal text is English. Conversation itself follows the language you speak, English or Persian.
- Linux only. Other platforms need their own voice and keyring adapters.
