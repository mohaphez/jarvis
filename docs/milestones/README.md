# TypeScript feature records

Start here to change Jarvis. [CLI commands](../typescript-cli.md) describe the user interface. [Architecture](../architecture/overview.md) describes the target, not necessarily running code. [Release gates](../DEFINITION_OF_DONE.md) require their own evidence.

## Current behavior

| Feature | Status | Where to start |
| --- | --- | --- |
| Linux user installation | Local Linux x64 candidate with bundled Node, local update, rollback and profile-preserving uninstall. License clearance and clean-target release checks remain. | [Linux installation](linux-installation.md) |
| Microphone checks and saved input levels | Implemented on Linux. Local playback and saving a level reported on one setup. | [Input levels](input-levels.md) |
| External module management | Library only. Pinned local catalogs, private verified installation, explicit enablement and capability approval, update/rollback and synchronous active-handle invalidation. Synthetic evidence only; no production command, process launch or runtime grant. | [Module management](module-management.md) |
| Echo control and speech detection | Implemented. Synthetic checks only for room and delay coverage. | [Echo control](echo-control.md) |
| Interruptions, playback recovery and diagnostics | Implemented. Recovery verified at a synthetic output pipe, not a physical speaker. | [Playback](playback.md) |
| Local wake setup | Check files, try the detector and measure sensitivity offline. Real detector accuracy not verified. | [Wake readiness](wake-readiness.md) |
| Hands-free sounds | Linux plays local cues for readiness, detection, connection, check-in and disconnect. Synthetic audio verified, not physical speakers. | [Voice cues](voice-cues.md) |
| Standby, permissions and hosted disconnect | Repeat wake with `process` or `always`. The default quiet timeout is 20 seconds. Optional check-in and close reporting implemented. Billing not verified. | [Wake and idle](wake-and-idle.md) |
| Local voice action proposals | Optional trusted-host callback with bounded recent input, exact local approval as a host precondition and fixed outcome commentary. Synthetic evidence only; production CLI host and live delivery remain absent. | [Voice actions](voice-actions.md) |
| Voice usage and run limits | Optional accepted-start allowance, shorter session maximum and read-only local usage. Synthetic verification only; no confirmed monetary totals. | [Voice usage](voice-usage.md) |
| Jobs, notifications and history | Separate approved local jobs keep a private inbox with metadata lookup, explicit retrieval and one-time generic notice claims. A trusted lookup can answer later through one call-bound completion. A trusted host can bind one registered `local` module tool through the shared executor for such a job, with fixed inputs it chooses, and the terminal proposes it in full ([offline example](../typescript-cli.md#offline-tool-example)). Owner-only terminal `jobs` commands and the opt-in line “A job result is ready.” at a safe pause work only with an injected trusted lock-state host; the production command has none. For session jobs, a trusted host's explicit choice [prefers one suitable tool over reasoning](background-work.md#preferring-a-tool-over-reasoning) with a shared call allowance; no command makes that choice yet. Synthetic evidence only; no spoken notices or memory recall. | [Background work and memory](background-work.md) |
| Reviewed memory | Library only: opt-in summaries saved after exact review, recall by topic or local source day, inspection, correction and forgetting; private sessions bypass it. No command uses it yet. Synthetic evidence only. | [Reviewed memory](reviewed-memory.md) |
| Offline MCP tool for approved jobs | Library and examples only. One declared `local` tool is discovered from a trusted in-memory peer, enabled by its exact reviewed fingerprint and called once per separately approved independent job. A second example returns approved fields of one entry from supplied synthetic page data for one fixed page and layout. Jarvis cannot read real websites and has no browsing. No module process, command or production host. Synthetic evidence only. | [Offline adapters](offline-adapters.md) |

## Priorities

P0.1, P0.2, P1.1, the P1.2 inbox library, its terminal owner commands and [opt-in generic notices at a safe pause](background-work.md#generic-notices-at-a-safe-pause) are implemented with synthetic evidence. The commands and notices stay unavailable without a trusted host. Physical wake, a production lock monitor and live billing remain unverified. The P1.3 [reviewed memory library](reviewed-memory.md) is implemented with synthetic evidence; no command uses it yet. P2 has the libraries and offline examples listed in its row, not a production host or module process. P3 remains a proposal. None of these are commands or grants. Counts are implementation roles, not the number of runtime jobs Jarvis may start.

| Priority | Deliverable and approach | Workers / independent reviewers | Acceptance signal |
| --- | --- | --- | --- |
| P0.1 | Verify local wake and quiet disconnect on approved hardware. | 2 / 2 | Check false wakes and first words. One authorized wake starts one session. Silence returns to local standby or disarmed. |
| P0.2 | [Run-local voice limits and usage](voice-usage.md), implemented with synthetic verification. | 1 / 1 | Accepted starts consume one slot. Exhaustion refuses before new prompts or provider work. Connected time is separate from charges. |
| P1.1 | [Independent local checkpoint library](background-work.md#implemented-local-checkpoint-interface), implemented with synthetic evidence. | 1 / 1 | A slow approved local job can finish with voice closed. Restart exposes unknown claims without dispatch. The owner CLI requires an injected trusted host. External adapters remain absent. |
| P1.2 | [Inbox and read-only lookup library](background-work.md#private-inbox-and-lookup-interface), [terminal owner jobs](background-work.md#terminal-owner-jobs) and [generic notices at a safe pause](background-work.md#generic-notices-at-a-safe-pause) implemented with synthetic evidence. A production lock monitor and spoken notices remain absent. | 2 / 2 | Retain privately, claim one generic notice only with fresh context, and retrieve explicitly. A duplicate completion makes no second notice or hosted call. Unsupported hosts refuse jobs explicitly. |
| P1.3 | [Reviewed memory library](reviewed-memory.md) implemented with synthetic evidence. Terminal composition, stored opt-in and provider sharing remain absent. | 1 / 1 | A saved item can be found, inspected and forgotten. Private sessions leave no searchable record. |
| P2 | Connect a permission-checked module through the SDK and executor, then demonstrate a read-only weather lookup with a fake source. The [executor-backed local tool library](background-work.md#executor-backed-local-tool) and its terminal demonstration, a delayed synthetic Urmia lookup in the [offline tool example](../typescript-cli.md#offline-tool-example), are implemented with synthetic evidence. A session job can [prefer such a tool over reasoning](background-work.md#preferring-a-tool-over-reasoning) when a trusted host decides it suffices. A real module process, a production host and a real forecast source remain. | 2 / 2 after interface approval | An installed module cannot grant access. A weather request can complete without using a live voice session as a waiting room. |
| P3 | Expand to community modules, tutoring, desktop controls and other providers using the [release sequence](../ROADMAP.md). | Scope each separately | Publish only demonstrated capabilities and supported platforms. |

Use at most two simultaneous implementation workers, with disjoint files. Freeze shared contracts first. One coordinator owns integration. Each feature gets an independent review. At the end, one CLI journey tester and one independent verification reviewer check the integrated result. Additional test writing needs separate approval.

## Record checklist

Use stable Markdown headings, searchable feature names, relative links and actual identifiers. Write for someone opening a fresh checkout without chat history.

1. **Status and scope.** State the milestone, last checked revision or date, user outcome and what is not supported. Separate proposals from working behavior.
2. **Entry points and ownership.** Link the command, public interface, source of truth and relevant consumers. Include units, defaults and state transitions where they change behavior.
3. **Invariants and decisions.** Explain why the approach was chosen, what must never happen, permissions, retained data, cancellation and recovery. Link authoritative policies rather than copying them.
4. **Verification.** Give a reproducible synthetic journey, expected and observed results, limitations, and the next check. Use the [evidence statuses](../DEFINITION_OF_DONE.md). Never publish user conversations, credentials, device IDs, private paths or raw logs.
5. **Extension point.** Identify the smallest place to change next, the consumers to check and any decision that would overturn the current design. Update user-facing docs and links in the same change.
