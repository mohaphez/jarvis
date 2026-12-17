# Project instructions

Read [the roadmap](docs/ROADMAP.md) and the relevant handoff before changing behavior. Treat planned capabilities as requirements, not working features. Keep the README honest.

## Feature records

Before changing a feature, find its [milestone record](docs/milestones/README.md). Every implementation step, fix or behavior change must create or update that feature's record in the same change. Link it from the index. Reuse one record per feature rather than adding a diary entry per commit.

Follow the [record checklist](docs/milestones/README.md#record-checklist). Reviewers must check the record against the actual code and verification evidence before accepting the change. A missing or stale record means the feature is unfinished. Plans and documentation alone never pass a release gate.

## Engineering rules

- For Python changes follow [Python standards](docs/development/python-standards.md). For new drivers or tools use the corresponding guide under `docs/development/`.
- For any external operation read [permission rules](docs/security/permission-model.md). For capture, storage or model context read [retention rules](docs/security/privacy-and-retention.md). Never use a real account or spend credits without explicit consent.
- Use synthetic examples only. Keep credentials, vaults, recordings, browser state and private working records outside Git.
- Follow [verification rules](docs/development/testing-strategy.md). Report commands, actual outcomes, limitations and the applicable [release gates](docs/DEFINITION_OF_DONE.md). Never mark missing evidence as a pass.
- Keep unrelated changes intact. Do not publish, merge or change repository settings without maintainer approval.
