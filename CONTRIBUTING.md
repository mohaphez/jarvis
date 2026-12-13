# Contributing to Jarvis

Clone `mohaphez/jarvis`, open [the roadmap](docs/ROADMAP.md) and pick a journey you know well. No Python installation, credentials or paid accounts are needed for documentation.

For code changes, install the locked dependencies and run the offline checks from the repository root:

```sh
uv sync --locked --python 3.11
uv run python -m unittest discover
uv run ruff check src tests
uv run ruff format --check src tests
uv run mypy src
```

The regression suite uses synthetic inputs. It does not need an API key, wake model downloads or a microphone. Verify the affected journey in a disposable profile. A real voice call can incur charges. Never use another person's credentials or record bystanders to demonstrate a change.

Discuss behavior changes in an issue before coding. Describe the user request, observable outcome, permissions, failure cases and what stays unchanged. For security concerns use [private reporting guidance](SECURITY.md). Follow the [code of conduct](CODE_OF_CONDUCT.md).

Branch from the current default branch. Keep each pull request focused. Link its issue, describe tradeoffs, list commands and results, and state what remains unverified. Run `git diff --check` and follow changed links. Use synthetic data for examples. Never include a personal configuration, recording or account screenshot.

Implementation contributors should read [Python standards](docs/development/python-standards.md), [testing strategy](docs/development/testing-strategy.md), [adding a provider](docs/development/adding-a-provider.md) or [adding a tool](docs/development/adding-a-tool.md) as applicable. Contributions must be compatible with the [project license](LICENSE).
