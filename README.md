# Jarvis

Jarvis is a voice assistant for the Linux desktop that you talk to in English or Persian. Ask it something, follow up, interrupt it or tell it to stop, without reaching for the keyboard. Actions such as timers or lesson tools are meant to come later as modules you choose to install.

**Early development.** The TypeScript terminal client supports plain voice conversation. Users have reported live calls and local microphone playback. Controlled checks use synthetic devices and providers. These observations do not establish wake accuracy, billing or reliability on other hardware. There is no installer or release yet.

## A first conversation

> **You:** Who are you?
>
> **Jarvis:** I'm Jarvis. I can answer questions and talk things through with you.
>
> **You:** What causes tides? … What about on the Moon?

Jarvis keeps track of the current conversation for follow-ups. It cannot browse, sign in to accounts, remember earlier conversations or take actions, and it says so when asked.

Press Enter to talk, or [try and tune “Hey Jarvis” offline](docs/typescript-cli.md#standby) before enabling standby. Choose `process` for repeated wakes during this run. Standby audio stays on your computer. Wait for “I'm here”, the rising connection tones or the terminal's “Connected” before speaking your request. The CLI disconnects after 20 seconds of quiet by default. `--check-in` adds a local prompt five seconds before that deadline. Connected time is not a bill or a spending limit.

Wake listening, conversation capture and connecting to a specific hosted voice model have separate permissions. You can choose how long each approval lasts and revoke saved choices. Keys live in the system keyring. See the [security model](docs/security/threat-model.md).

## Try it

On Linux with Node.js 22.13+, pnpm, PipeWire and a Secret Service keyring:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @jarvis/cli run build
node apps/cli/dist/main.js setup
node apps/cli/dist/main.js run
```

You need a key for the provider you select, which may bill for usage. The [CLI guide](docs/typescript-cli.md) lists every requirement, command and limit.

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
