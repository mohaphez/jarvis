# Jarvis

Jarvis is a proposed Linux desktop assistant for spoken English and Persian. The first goal is simple: say “Hey Jarvis”, practice a few words, interrupt to ask a question and return to standby without reaching for the keyboard.

**Design stage.** This repository contains the specification and implementation plan. There is no installer, working assistant or verified provider integration yet. You don't need an API key to contribute to the design.

## The first conversation

> **You:** Let's continue yesterday's lesson.
>
> **Jarvis:** You marked four words for review. Want to try them in a conversation?
>
> **You:** Yes. Explain mistakes in Persian.

That answer requires permission to remember lessons and a matching record. Without one, Jarvis should ask where to start. A learning website is optional.

The wake detector runs locally by design. Active conversations can use a cloud provider you select. A voice request can propose an action, but it cannot approve a sensitive one. See the [security model](docs/security/threat-model.md).

## Start here

- [Product and limits](docs/PRODUCT.md) and [glossary](GLOSSARY.md)
- [Architecture](docs/architecture/overview.md) and [design decisions](docs/decisions/README.md)
- [Roadmap and implementation handoffs](docs/ROADMAP.md)
- [Definition of done](docs/DEFINITION_OF_DONE.md)
- [Contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md)

Licensed under [Apache 2.0](LICENSE). No model weights or third-party voices are bundled.
