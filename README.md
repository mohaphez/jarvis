# Jarvis

Jarvis is a general-purpose, modular voice assistant for Linux. The preview supports English and Persian conversation and local skills. Set a timer, ask a follow-up in either language, or try the optional English Coach.

## Try a timer offline

Install from the repository root with `uv` and Python 3.11. Once the dependencies are installed, this example uses a temporary private profile and needs no key or audio device.

```sh
uv sync --locked --python 3.11
source .venv/bin/activate

(
  demo_dir=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$demo_dir"' EXIT
  cd "$demo_dir" || exit 1
  export XDG_CONFIG_HOME="$demo_dir/config" XDG_RUNTIME_DIR="$demo_dir/run"

  jarvis skill create focus-timer
  jarvis skill install focus-timer.json
  jarvis skill list
  jarvis skill enable focus-timer
  jarvis skill run focus-timer
  jarvis skill disable focus-timer
)
```

The timer prints `Timer finished (10 s).` in the terminal. For a timer to keep, create the recipe in a private directory outside the checkout and install it in your usual profile. [Customize a skill](docs/development/skills.md).

## Start a voice session

Use a regular Linux desktop session with PortAudio, a microphone, headphones and an unlocked Secret Service keyring. Active voice sessions use OpenCode GPT-Live 1.1 over WebRTC and require a scoped OpenCode key and model access. Review the [Linux setup and cost guidance](docs/linux.md#manual-activation-first) before opting in.

```sh
jarvis setup --opencode
jarvis doctor
jarvis start
```

Keep `start` running. In another terminal in the same checkout, activate the environment with `source .venv/bin/activate`. Run `jarvis status`, then `jarvis wake`. Wait until active before speaking. Try "What can I cook with lentils?" followed by "لطفاً به فارسی توضیح بده".

**Upgrading?** The default session limit is now 15 minutes instead of two. Longer calls can cost more. To keep the old limit or troubleshoot cut-off words, see [voice settings and diagnostics](docs/linux.md#voice-settings). With Jarvis stopped, `jarvis audio test` checks the microphone locally and `jarvis wake-test` checks a configured detector without opening a cloud session.

| Command | Effect |
| --- | --- |
| `jarvis sleep` | End the conversation. Return to local detection if enabled. |
| `jarvis mute` | End the session and close the microphone, including the wake detector. |
| `jarvis unmute` | Restore the idle state without opening a cloud conversation. |
| `jarvis stop` | Shut down the local process. |

Only opt into cloud audio if you accept the provider's data policy and usage charges. The wake phrase cannot verify identity, and an accidental wake may start a billable conversation. Use manual activation in shared spaces and enter your key only at the hidden setup prompt. [Linux setup and troubleshooting](docs/linux.md) · [Voice feasibility report](docs/providers/voice-feasibility.md)

The preview uses reviewed native tools and data-only recipes. Desktop integration, persistent memory, browser access and MCP are outside the preview. [Product and limits](docs/PRODUCT.md)

## Start here

- [Skill recipes](docs/development/skills.md), [adding a native tool](docs/development/adding-a-tool.md) and [glossary](GLOSSARY.md)
- [Architecture](docs/architecture/overview.md) and [design decisions](docs/decisions/README.md)
- [Roadmap and implementation handoffs](docs/ROADMAP.md)
- [Definition of done](docs/DEFINITION_OF_DONE.md)
- [Contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md)

Licensed under [Apache 2.0](LICENSE). No model weights or third-party voices are bundled.
