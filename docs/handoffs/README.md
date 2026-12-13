# Shared implementation handoff

Read the [product journey](../PRODUCT.md), [decision record](../decisions/README.md), [module ownership](../architecture/module-boundaries.md), [roadmap](../ROADMAP.md) and corresponding [acceptance gate](../DEFINITION_OF_DONE.md). Each milestone inherits this contract. Its gate number identifies every checkbox in that section, in order. Freeze upstream interfaces before parallel work. One writer owns each path. Coordinate shared package, configuration and CI changes separately.

Use the [engineering rules](../../AGENTS.md). Keep a single authorization policy for every origin. Bound audio queues, searches, tool calls and external I/O. Validate untrusted input before casting. Never send secrets or private fixtures to providers. Use a disposable Linux profile, separate vault and browser directory, no shared databases and no paid calls without specific approval. Review platform and license constraints before adding dependencies.

Run the [verification strategy](../development/testing-strategy.md) against owned modules and the scenarios below each handoff. Report changed files, behavior, tradeoffs, commands, evidence per gate, deferred items, open questions and cleanup. An independent reviewer checks the diff and evidence. A plan or mock cannot prove a real integration. Stop affected work when a required product decision is missing.
