# Project instructions

Read [the roadmap](docs/ROADMAP.md) and the relevant handoff before changing behavior. Treat planned capabilities as requirements, not working features. Keep the README honest.

- For Python changes follow [Python standards](docs/development/python-standards.md). For new drivers or tools use the corresponding guide under `docs/development/`.
- For any external operation read [permission rules](docs/security/permission-model.md). For capture, storage or model context read [retention rules](docs/security/privacy-and-retention.md). Never use a real account or spend credits without explicit consent.
- Use synthetic examples only. Keep credentials, vaults, recordings, browser state and private working records outside Git.
- Follow [verification rules](docs/development/testing-strategy.md). Report commands, actual outcomes, limitations and the applicable [release gates](docs/DEFINITION_OF_DONE.md). Never mark missing evidence as a pass.
- Keep unrelated changes intact. Do not publish, merge or change repository settings without maintainer approval.
