# Jarvis

Jarvis is an experimental Linux voice assistant for English and Persian. Start a conversation from the terminal or opt into local “Hey Jarvis” detection. Active voice sessions use OpenCode GPT-Live 1.1 over WebRTC.

**Scope:** This preview focuses on voice. It does not yet include a tray, saved conversation history, browser access, MCP, or a dedicated tutor. The architecture documents describe the intended product, not a list of working features.

## Run from source

Use a regular Linux desktop session with `uv`, Python 3.11, PortAudio, a working microphone and headphones, and an unlocked Secret Service keyring. Start in the repository root:

```sh
uv sync --locked --python 3.11
source .venv/bin/activate
jarvis --help
jarvis setup --opencode
jarvis doctor
jarvis start
```

Keep `start` running. In another terminal in the same checkout, activate the environment with `source .venv/bin/activate`. Run `jarvis status`, then `jarvis wake`. Wait until active before speaking. Try “What's a synonym for quick?” followed by “لطفاً به فارسی توضیح بده”.

**Upgrading?** The default session limit is now 15 minutes instead of two. Longer calls can cost more. To keep the old limit or troubleshoot cut-off words, see [voice settings and diagnostics](docs/linux.md#voice-settings). With Jarvis stopped, `jarvis audio test` checks the microphone locally and `jarvis wake-test` checks a configured detector without opening a cloud session.

| Command | Effect |
| --- | --- |
| `jarvis sleep` | End the conversation. Return to local detection if enabled. |
| `jarvis mute` | End the session and close the microphone, including the wake detector. |
| `jarvis unmute` | Restore the idle state without opening a cloud conversation. |
| `jarvis stop` | Shut down the local process. |

**Privacy and cost:** Only opt into cloud audio if you accept the provider's data policy and usage charges. A wake phrase is not proof of identity. An accidental activation may start a billable conversation. Use manual activation in shared spaces. Enter a scoped OpenCode key only at the hidden setup prompt, never in shell arguments, a dotenv file or an issue. See [Linux setup and troubleshooting](docs/linux.md) and the [voice feasibility report](docs/providers/voice-feasibility.md).

## Start here

- [Product and limits](docs/PRODUCT.md) and [glossary](GLOSSARY.md)
- [Architecture](docs/architecture/overview.md) and [design decisions](docs/decisions/README.md)
- [Roadmap and implementation handoffs](docs/ROADMAP.md)
- [Definition of done](docs/DEFINITION_OF_DONE.md)
- [Contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md)

Licensed under [Apache 2.0](LICENSE). No model weights or third-party voices are bundled.
