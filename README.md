# Jarvis

Jarvis is a voice assistant for the Linux desktop. Conversation follows your language and explicit language switches where the selected model supports them. Local spoken controls use a [bounded list of exact phrases](packages/conversation/README.md#supported-control-phrases); model language support does not expand that list. The engine and terminal use English. You can install the [Timer module](docs/typescript-cli.md#installed-timer-and-standalone-timer-service) and use named timers by voice or in the terminal.

**Early development.** The TypeScript terminal client supports plain voice conversation. Users have reported live calls and local microphone playback. Controlled checks use synthetic devices and providers. These observations do not establish wake accuracy, billing or reliability on other hardware. A [local Linux x64 installer candidate](docs/milestones/linux-installation.md) exists; no release is published.

## A first conversation

> **You:** Who are you?
>
> **Jarvis:** I'm Jarvis. I can answer questions and talk things through with you.
>
> **You:** What causes tides? … What about on the Moon?

For follow-ups across wakes, open [Conversations](docs/typescript-cli.md#conversation-memory) with `jarvis conversations`. You can save future conversations as separate titled sessions, search by date or topic and enable spoken recall for your selected voice model. Jarvis cannot browse or sign in to accounts.

To keep a note yourself, stop the running assistant and open [Memory](docs/typescript-cli.md#private-reviewed-memory) from Home or run `jarvis memory`. Access starts off each visit. Jarvis saves only text you review, as local plaintext Markdown. It does not send these notes to a model or use them in conversation.

Press Enter to talk, or [try and tune “Hey Jarvis” offline](docs/typescript-cli.md#standby) before enabling standby. Choose `process` for repeated wakes during this run. Standby audio stays on your computer. Wait for “I'm here”, the rising connection tones or the terminal's “Connected” before speaking your request. The CLI disconnects after 20 seconds of quiet by default. `--check-in` adds a local prompt five seconds before that deadline. Connected time is not a bill or a spending limit.

Wake listening, conversation capture and connecting to a specific hosted voice model have separate permissions. You can choose how long each approval lasts and revoke saved choices. Keys live in the system keyring. See the [security model](docs/security/threat-model.md).

## Try it

See the [Linux installation guide](docs/linux-installation.md) for the bundled build. To run from source on Linux with Node.js 22.13+, pnpm, PipeWire and a Secret Service keyring:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @jarvis/cli run build
node apps/cli/dist/main.js setup
node apps/cli/dist/main.js run
```

For hands-free conversation and voice actions with the [local wake files](docs/typescript-cli.md#standby) installed, run `jarvis run --hands-free`. The installed voice Timer works by default even if Linux cannot verify the desktop. Coach still requires verification by default. Change either setting in `jarvis modules` under Installed modules → choose a module → Hands-free desktop verification. At “Standby ready”, say “Hey Jarvis”. Wait for the connected sound before speaking. After sleep or idle disconnect, say “Hey Jarvis” again when ready.

Anyone near the microphone can use these enabled modules until you quit. Use `jarvis run --standby` for wake listening with terminal review instead, or `jarvis run` for manual conversation. In the private Linux beta, `jarvis run` offers staged Timer, English Coach and optional Text Stats packages with exact digest/capability review: press `2` for one explicit setup choice or Enter to skip; skipped/revoked grants are never renewed and Timer+Coach-only sidecar directories still work. If the packages aren't staged, use [module management](docs/typescript-cli.md#external-modules). Desktop actions, connectors, reminders and tray/autostart need a private terminal and local fixtures/desktop observation as described in the [CLI guide](docs/typescript-cli.md#settings); no real account or peer service is bundled.

- Say “Set a timer for one minute” or a natural variation such as “I need to have a one minute timer”. For simultaneous timers, say “Set a tea timer for two minutes” and “How much time is left on the tea timer?” If a duration or unit is missing, answer Jarvis’s short local question. Listen for the local start cue, then ask “How much time is left?” The alarm can play after voice ends or during a later wake. Keep Jarvis open and unlocked. See [Timer speech and status sharing](docs/typescript-cli.md#hands-free-voice-actions).
- Say “Start English Coach” to send the reviewed lesson instructions to your voice provider for [one practice conversation](docs/typescript-cli.md#english-coach). Charges may apply. Asking for language help alone doesn't select the module.

Live speech recognition, tutoring quality and physical alerts remain unverified.

Typed Timer needs no provider key. Hosted conversation requires one and may incur charges. The [CLI guide](docs/typescript-cli.md) lists every requirement, command and limit.

## Currently supported and not yet supported

Implemented with synthetic/local evidence: plain voice conversation and local controls;
wake checks/calibration and standby permissions; hands-free Timer, Text Stats and English Coach
with local cues; local module installation, enablement, capability approval, verification and
rollback; reviewed installed adapters and offline/read-only MCP examples; opt-in conversation
archive with dated/titled search and route-scoped recall; separate reviewed memory vault; owner
jobs, history and generic notices; configured loopback local-agent delegation; permissioned
X11 desktop actions for one approved window; local-only loopback mail/calendar/browser and scoped
file connectors; timezone-aware reminders with quiet hours and consent; X11 tray with private IPC
and reversible XDG autostart; English Home/Settings/help and numeric diagnostics. Some of these
still lack physical hardware, real accounts or live-model verification; see the
[feature records](docs/milestones/README.md).

Not verified live: real paid or cloud agents, real desktop panels/wayland, real Gmail/calendar/
browser accounts, physical microphones/speakers, real wake detection and provider timing/billing.
All connector/desktop/agent/reminder/tray checks used disposable local peers and XDG roots. Never
treat a loopback example as live service evidence.

## Start here

- [CLI guide](docs/typescript-cli.md)
- [Feature records and next priorities](docs/milestones/README.md)
- [Product and limits](docs/PRODUCT.md) and [glossary](GLOSSARY.md)
- [Architecture](docs/architecture/overview.md) and [design decisions](docs/decisions/README.md)
- [Live voice transport](docs/providers/typescript-live.md)
- [Roadmap and implementation handoffs](docs/ROADMAP.md)
- [Definition of done](docs/DEFINITION_OF_DONE.md)
- [Contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md)

Licensed under [Apache 2.0](LICENSE). No model weights or third-party voices are bundled.
