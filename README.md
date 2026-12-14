# Jarvis

Jarvis is a voice assistant for the Linux desktop that you talk to in English or Persian. Ask it something, follow up, interrupt it or tell it to stop, without reaching for the keyboard. Actions such as timers or lesson tools are meant to come later as modules you choose to install.

**Early development.** A TypeScript engine and a terminal client for plain voice conversation exist. Every check so far used synthetic audio, a synthetic provider and a stub keyring. No live provider session, real microphone or real keyring has been tested with this client. There is no installer or release yet.

## A first conversation

> **You:** Who are you?
>
> **Jarvis:** I'm Jarvis. I can answer questions and talk things through with you.
>
> **You:** What causes tides? … What about on the Moon?

Jarvis keeps track of the current conversation for follow-ups. It cannot browse, sign in to accounts, remember earlier conversations or take actions, and it says so when asked.

Wake detection and the microphone stay on your computer until a conversation starts. Jarvis asks before each run whether it may connect to the provider you selected, and only a typed `yes` allows it. Keys live in the system keyring. See the [security model](docs/security/threat-model.md).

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
- [Product and limits](docs/PRODUCT.md) and [glossary](GLOSSARY.md)
- [Architecture](docs/architecture/overview.md) and [design decisions](docs/decisions/README.md)
- [Live voice transport](docs/providers/typescript-live.md)
- [Roadmap and implementation handoffs](docs/ROADMAP.md)
- [Definition of done](docs/DEFINITION_OF_DONE.md)
- [Contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md)

Licensed under [Apache 2.0](LICENSE). No model weights or third-party voices are bundled.
