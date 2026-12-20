# Jarvis

Jarvis is a **hands-free voice assistant engine for Linux**. Say “Hey Jarvis” to start a conversation, ask a follow-up, or put a local tool to work. A timer can keep counting while the conversation sleeps. When it finishes, Jarvis can ring locally or come back by voice and ask what you need next.

[Install](#install-on-linux) · [Go hands-free](#go-hands-free) · [Add modules](https://github.com/mohaphez/jarvis-modules) · [Update](#update-or-roll-back) · [CLI guide](docs/typescript-cli.md)

**Linux x64 beta.** Build from source today. There is no published installer. Wake detection runs locally. Conversation uses a supported hosted voice model and may cost money.

## What you can do

| Try it | How it works |
| --- | --- |
| “Explain why the tides change.” Then “What about on the Moon?” | Talk in a language your model supports. Say “stop talking” to interrupt a reply or “sleep” to disconnect. |
| “Set a tea timer for five minutes.” Later, “How much time is left on the tea timer?” | The [Timer module](docs/typescript-cli.md#installed-timer-and-standalone-timer-service) supports named, simultaneous countdowns. The module supplies the result, even across wakes. |
| “What did we discuss last week?” | Opt into [conversation memory](docs/typescript-cli.md#conversation-memory) to search titled sessions by topic or date. Spoken recall needs separate permission to share excerpts. |
| “Start English Coach.” | The [Coach skill](docs/typescript-cli.md#english-coach) guides one practice session. Ordinary language questions work without the skill. |
| “Count the words in alpha beta.” | [Text Stats](docs/typescript-cli.md#text-stats-and-other-reviewed-local-tools) counts a short passage in the local sandbox. |

The terminal also manages reminders, private notes, settings and diagnostics. Experimental features include an X11 tray, actions in an approved X11 window, and connections to separately configured local agents and services. Jarvis does not include Gmail sign-in, a cloud agent or Wayland desktop control. See the [feature records](docs/milestones/README.md) for what has been verified.

## Install on Linux

Use a Linux x64 desktop with glibc. To build, use the Node.js **22.22.3** distribution with its original license and **pnpm 12.28.0**. The resulting installation includes Node. For voice, install PipeWire’s `pw-cat`, libsecret’s `secret-tool` and a Secret Service keyring. See [host requirements](docs/typescript-cli.md#requirements) for optional tools.

```sh
git clone https://github.com/mohaphez/jarvis.git
cd jarvis
pnpm install --frozen-lockfile --ignore-scripts --package-import-method=copy
bundle=$(mktemp -d)
node packaging/linux/build.mjs "$bundle"
(cd "$bundle" && sha256sum -c *.tar.gz.sha256 && tar -xzf *.tar.gz && sh jarvis/install.sh)
export PATH="$HOME/.local/bin:$PATH"
jarvis-install status
jarvis setup
```

Choose a voice route and enter the matching provider key at the private prompt. If you skipped the key, use `jarvis key set`. Run `jarvis run`, press Enter and wait for **Connected** before speaking. You can try this without wake models or modules.

The installer uses `~/.local` and leaves your shell files alone. For a different prefix, an existing bundle or removal, see the [installation guide](docs/linux-installation.md).

## Go hands-free

1. Install the three [openWakeWord files](packages/voice/README.md#wake-model-files) in `~/.local/share/jarvis/wake-models`. The “Hey Jarvis” model is licensed for non-commercial use only.
2. For tools, [pack and review the optional modules](https://github.com/mohaphez/jarvis-modules#install-in-jarvis). Basic conversation needs none.
3. Check the files, then start Jarvis.

```sh
jarvis wake check --wake-models "$HOME/.local/share/jarvis/wake-models"
jarvis run --hands-free
```

Choose `process` for repeated use during this run at the separate wake, microphone and connection prompts. Wait for **Standby ready**, say **“Hey Jarvis”**, then wait for the connected sound. By default, 20 seconds of quiet ends the call. Type `quit` to stop Jarvis.

Anyone near the microphone can request enabled actions. Use `jarvis run --standby` to review requests in the terminal. Voice Timer works by default when desktop verification is unavailable. A detected lock stops it. If lock detection fails, Jarvis cannot observe new locks.

### Let Jarvis call back when a timer finishes

The default alarm stays local. For a spoken follow-up, start a new run with this option.

```sh
jarvis run --hands-free --timer-reconnect
```

> **You** — Set a timer for one minute.
>
> **Jarvis** — Your timer’s running.
>
> **You** — Sleep.
>
> *One minute later, the alarm sounds.*
>
> **Jarvis** — Your timer’s up. What else can I help with?

This example illustrates the intended exchange. The model chooses the words. The option shares confirmed start, cancellation and finish events with the selected voice model. **A finish can reopen your microphone and start a billable call without another wake word.** It applies only to this run. Keep Jarvis open. See [permissions, fallback and limits](docs/typescript-cli.md#timer-voice-announcements).

## Update or roll back

Quit Jarvis. From your clean checkout on `main`, build into a fresh directory and select the new installation.

```sh
git pull --ff-only
pnpm install --frozen-lockfile --ignore-scripts --package-import-method=copy
bundle=$(mktemp -d)
node packaging/linux/build.mjs "$bundle"
(cd "$bundle" && sha256sum -c *.tar.gz.sha256 && tar -xzf *.tar.gz) &&
  jarvis-install update "$bundle/jarvis"
jarvis-install status
```

To switch back, run `jarvis-install rollback`. This switches the engine. Profiles, keyring entries and separately installed modules stay in place. Review [module upgrades](https://github.com/mohaphez/jarvis-modules#updates-and-rollback) separately.

## Build with Jarvis

The TypeScript engine connects local wake detection, a live voice session and reviewed tools. Modules own their work and report results through a [versioned local contract](docs/milestones/local-module-service.md). The host checks permissions and decides when it can speak. Start with [adding a tool](docs/development/adding-a-tool.md) or the [architecture](docs/architecture/overview.md).

- [CLI reference](docs/typescript-cli.md) and [release notes](docs/release-notes.md)
- [Privacy and retention](docs/security/privacy-and-retention.md) and [security reporting](SECURITY.md)
- [Contributing](CONTRIBUTING.md), [roadmap](docs/ROADMAP.md) and [release criteria](docs/DEFINITION_OF_DONE.md)

Licensed under [Apache 2.0](LICENSE). Model weights and third-party voices are separate.
