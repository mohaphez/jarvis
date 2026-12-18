# TypeScript feature records

Start here to change Jarvis. [CLI commands](../typescript-cli.md) describe the user interface. [Architecture](../architecture/overview.md) describes the target, not necessarily running code. [Release gates](../DEFINITION_OF_DONE.md) require their own evidence.

## Current behavior

| Feature | Status | Where to start |
| --- | --- | --- |
| Linux user installation | Local Linux x64 candidate with bundled Node, local update, rollback and profile-preserving uninstall. License clearance and clean-target release checks remain. | [Linux installation](linux-installation.md) |
| Terminal home and settings | English Home and Settings let you review private wake options and limits for one run. The read-only `doctor` checks configuration without accessing devices or credentials. Verified in disposable terminals, not on physical hardware. | [Terminal menu](terminal-menu.md) |
| Microphone checks and saved input levels | Implemented on Linux. Local playback and saving a level reported on one setup. | [Input levels](input-levels.md) |
| External module management | The installed Linux owner offers staged Timer and English Coach packages with exact-pin review. Manual management remains available. No runtime grant at install. | [Module management](module-management.md) |
| Echo control and speech detection | Implemented. Synthetic checks only for room and delay coverage. | [Echo control](echo-control.md) |
| Interruptions, playback recovery and diagnostics | Implemented. Recovery verified at a synthetic output pipe, not a physical speaker. | [Playback](playback.md) |
| Local wake setup | Check files, try the detector and measure sensitivity offline. Real detector accuracy not verified. | [Wake readiness](wake-readiness.md) |
| Hands-free sounds | Linux local cues include a per-operation, explicitly chosen Timer pattern at a fresh safe pause, including after voice closes. One accepted software attempt is not physical playback proof. | [Voice cues](voice-cues.md), [Owner Timer](background-work.md#production-owner-timer) |
| Standby, permissions and hosted disconnect | `jarvis run --standby` uses the standard wake directory. Repeat wake with `process` or `always`. The default quiet timeout is 20 seconds. Optional check-in and close reporting. Synthetic sessions verified exact sleep, stop-talking and check-in refusal phrases in 11 languages. Live speech quality and billing remain unverified. | [Wake and idle](wake-and-idle.md) |
| Local voice action proposals | After desktop verification, `jarvis run --hands-free` accepts complete Timer and English Coach requests with or without a repeated “Hey Jarvis”. Other modes keep terminal confirmation. Verified with synthetic speech, not physical voice. | [Voice actions](voice-actions.md) |
| Voice usage and run limits | Optional accepted-start allowance, shorter session maximum and read-only local usage. Synthetic verification only; no confirmed monetary totals. | [Voice usage](voice-usage.md) |
| Linux desktop lock observation | The production Linux owner subscribes to the process-owned observer and denies local actions/history until a corroborated fresh lock/unlock cycle. Private protocol and PTY evidence only; physical desktop compatibility remains unverified. | [Desktop lock](desktop-lock.md), [Owner Timer](background-work.md#production-owner-timer) |
| Jobs, notifications and history | The production owner runs one separately approved reviewed Timer, keeps source-free private history after restart or module removal, and can attempt one explicitly chosen generic notice/cue at a safe pause. No automatic replay or result speech. Injected fixed-source hosts remain supported. Synthetic evidence only. | [Background work and memory](background-work.md) |
| English Coach session | Say “Start English Coach” for one verified lesson. Hands-free mode skips the code for spoken switches only. Live tutoring remains unverified. | [English Coach](english-coach.md) |
| Reviewed memory | `jarvis memory` opens a private terminal visit. Opt in each time to review summaries, search by topic or source day, inspect, correct or forget them. Synthetic evidence only. | [Reviewed memory](reviewed-memory.md) |
| Offline MCP tool for approved jobs | Library and examples only. One declared `local` tool is discovered from a trusted in-memory peer, enabled by its exact reviewed fingerprint and called once per separately approved independent job. A second example returns approved fields of one entry from supplied synthetic page data for one fixed page and layout. Jarvis cannot read real websites and has no browsing. No module process, command or production host. Synthetic evidence only. | [Offline adapters](offline-adapters.md) |
| Independent local MCP process | The pinned Timer 0.2.0 accepts 1 second through 24 hours. The sandboxed tool reports elapsed time. The owner verifies the receipt; physical alerts remain unverified. | [Independent process](independent-process.md) |

## Priorities

P0.1, P0.2, P1.1, the P1.2 inbox library, its terminal owner commands and [opt-in generic notices at a safe pause](background-work.md#generic-notices-at-a-safe-pause) are implemented with synthetic evidence. The commands and notices stay unavailable without a trusted host. Physical wake, desktop lock compatibility and live billing remain unverified. The P1.3 [reviewed memory library and terminal visit](reviewed-memory.md) have synthetic evidence. Voice conversations do not use the vault. The owner terminal runs the reviewed Timer in the P2 sandbox. P3 remains a proposal. Priority labels are not commands or grants. Counts are implementation roles, not the number of runtime jobs Jarvis may start.

| Priority | Deliverable and approach | Workers / independent reviewers | Acceptance signal |
| --- | --- | --- | --- |
| P0.1 | Verify local wake and quiet disconnect on approved hardware. | 2 / 2 | Check false wakes and first words. One authorized wake starts one session. Silence returns to local standby or disarmed. |
| P0.2 | [Run-local voice limits and usage](voice-usage.md), implemented with synthetic verification. | 1 / 1 | Accepted starts consume one slot. Exhaustion refuses before new prompts or provider work. Connected time is separate from charges. |
| P1.1 | [Independent local checkpoint library](background-work.md#implemented-local-checkpoint-interface), implemented with synthetic evidence. | 1 / 1 | A slow approved local job can finish with voice closed. Restart exposes unknown claims without dispatch. The desktop owner can run the reviewed Timer. Embedders can supply a fixed source. |
| P1.2 | [Inbox and read-only lookup library](background-work.md#private-inbox-and-lookup-interface), [terminal owner jobs](background-work.md#terminal-owner-jobs) and [generic notices at a safe pause](background-work.md#generic-notices-at-a-safe-pause) implemented with synthetic evidence. Desktop observation is required for private access. Notices are never spoken. | 2 / 2 | Retain privately, claim one generic notice only with fresh context, and retrieve explicitly. A duplicate completion makes no second notice or hosted call. Unsupported hosts refuse jobs explicitly. |
| P1.3 | [Reviewed memory](reviewed-memory.md) is available in the terminal with visit-only consent and a verified unlocked desktop. No stored opt-in or provider sharing. | 1 / 1 | A saved item can be found, inspected and forgotten. Private sessions leave no searchable record. |
| P2 | Connect a permission-checked module through the SDK and executor, then demonstrate a read-only weather lookup with a fake source. The [executor-backed local tool library](background-work.md#executor-backed-local-tool) and its terminal demonstration, a delayed synthetic Urmia lookup in the [offline tool example](../typescript-cli.md#offline-tool-example), are implemented with synthetic evidence. A session job can [prefer such a tool over reasoning](background-work.md#preferring-a-tool-over-reasoning) when a trusted host decides it suffices. A [sandboxed module process](independent-process.md) ran a local countdown. The [owner terminal](background-work.md#production-owner-timer) runs Timer only. A real forecast source remains out of scope. | 2 / 2 after interface approval | An installed module cannot grant access. A weather request can complete without using a live voice session as a waiting room. |
| P3 | Expand to community modules, tutoring, desktop controls and other providers using the [release sequence](../ROADMAP.md). | Scope each separately | Publish only demonstrated capabilities and supported platforms. |

Use at most two simultaneous implementation workers, with disjoint files. Freeze shared contracts first. One coordinator owns integration. Each feature gets an independent review. At the end, one CLI journey tester and one independent verification reviewer check the integrated result. Additional test writing needs separate approval.

## Record checklist

Use stable Markdown headings, searchable feature names, relative links and actual identifiers. Write for someone opening a fresh checkout without chat history.

1. **Status and scope.** State the milestone, last checked revision or date, user outcome and what is not supported. Separate proposals from working behavior.
2. **Entry points and ownership.** Link the command, public interface, source of truth and relevant consumers. Include units, defaults and state transitions where they change behavior.
3. **Invariants and decisions.** Explain why the approach was chosen, what must never happen, permissions, retained data, cancellation and recovery. Link authoritative policies rather than copying them.
4. **Verification.** Give a reproducible synthetic journey, expected and observed results, limitations, and the next check. Use the [evidence statuses](../DEFINITION_OF_DONE.md). Never publish user conversations, credentials, device IDs, private paths or raw logs.
5. **Extension point.** Identify the smallest place to change next, the consumers to check and any decision that would overturn the current design. Update user-facing docs and links in the same change.
