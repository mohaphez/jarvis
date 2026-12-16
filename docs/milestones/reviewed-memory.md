# Reviewed memory

**M4, P1.3 · library implemented, synthetic evidence only · checked December 16, 2026 on the
`76eb766` base.** A trusted local caller can save a short summary after the owner approves its
exact text and source. The owner can then find it by topic or by the local day of its source,
inspect where it came from, correct it and forget it. Private sessions neither read nor write
memory. [`@jarvis/memory`](../../packages/memory/README.md) is a library with a runnable offline
example. No `jarvis` command, conversation host, provider context or spoken recall uses it, and
opt-in is not yet stored in the profile. Export, sharing with a provider and memory of tutoring
lessons are not implemented.

## Entry points and ownership

- [`MemoryVault`](../../packages/memory/src/vault.ts) owns the state machine: `open`, `save`,
  `correct`, `forget`, `recall`, `inspect`, `confirm`, `close` and `snapshot`.
- The [record format](../../packages/memory/src/summary.ts) owns every bound (`MEMORY_LIMITS`),
  the Markdown layout, provenance validation and the 2,500-byte `serializeContribution`.
- [Topic search](../../packages/memory/src/search.ts) holds the text normalization and the
  temporary FTS5 index.
- The [vault file adapter](../../packages/memory/src/files.ts) is the only caller of the memory
  file operations in [configuration files](../../packages/configuration/src/files.ts):
  `memoryDirectoryPath`, `listMemoryRecords`, `scanMemoryRecords`, `readMemoryRecord`,
  `writeMemoryRecord` and `removeMemoryRecord`. They take a profile and a record ID, never a
  path, and reuse the trusted directory walk, owner-only checks and atomic replacement.
- [`claimMemoryWriter`](../../packages/security/src/ownership.ts) gives the vault its own slot,
  beside the independent job writer's. Releasing the profile waits for both slots to drain.
- The [calendar rule](../../packages/configuration/src/calendar.ts) (`isTimeZone`,
  `isCalendarDayRequest`, `calendarDay`, `resolveCalendarDay`) is shared by memory recall and the
  [job inbox lookup](../../packages/agents/src/inbox.ts).

Operation states: a proposal is validated and frozen, reviewed outside the serialized section,
then published once inside it. The outcome is `saved`, `corrected`, `forgotten` or a refusal.
Recall returns `list` with no filters, otherwise `none`, `match` or `ambiguous`. With
`ambiguous`, the owner chooses a record by ID through `inspect`. Recall never chooses for them.

## Invariants and decisions

Policy comes from [memory architecture](../architecture/memory.md),
[privacy and retention](../security/privacy-and-retention.md) and the
[permission model](../security/permission-model.md).

- **Off unless opted in.** `open` refuses unless the trusted caller passes `optedIn: true`.
  Nothing creates a directory before the first approved save. Unrelated features never load
  the package.
- **Explicit review of exact text.** The vault copies the caller's fields once, then shows a
  frozen view to the reviewer: action, ID, text, replaced text and provenance. Only literal
  `true` approves. Denial, a thrown error or any other value declines. The review expires after
  at most five minutes, measured on the monotonic clock.
- **Privacy at every step.** Scope, ownership and expiry are checked before planning, after
  planning, after the review, when the serialized section starts, after its reads and just
  before the write. If the session ends while the host supplies a timestamp or reports
  privacy, the vault stops before opening a review or starting a write. The
  reviewer's abort signal fires on expiry, scope abort, ownership loss or `close`.
- **Compare and set on the file.** Each change remembers the SHA-256 of the file it was based
  on: absent for a save, the current text for a correction or forget. The change publishes
  only if the file still matches. A forget, an external edit or another correction in the
  meantime makes it a `conflict`. A deleted record can never come back.
- **No blind retry.** A failed write or unlink may already have happened. The vault then
  refuses further changes until it is reopened. Reads continue from the current files.
- **Coexists with jobs.** The memory slot never takes the independent writer's slot. Memory
  touches no job checkpoint. Ownership loss closes the vault. Profile release waits until the
  vault has drained.
- **Markdown is the only copy.** There is no index file, cache or metadata store. Every recall
  reads the bounded vault once and builds an in-memory FTS5 table for topics. Edited,
  deleted, unreadable or invalid files therefore cannot answer from an older copy.
  Unreadable and invalid files are counted as `unreadable`, never silently dropped.
- **Text is data.** Topics become letter and number terms, never FTS syntax. The contribution
  is one JSON document marked `untrusted`, with source IDs and provenance. `confirm` rechecks
  every source digest before use.

Trades: each recall re-reads the vault instead of keeping an index, which keeps one source of
truth with no invalidation. At the 256-record bound this measured about 65 ms for a topic or
day lookup. That suits an owner request but not the audio path. A scan verifies the directory
chain once, not once per file. Shared day formatters are cached for up to 16 zones.

## Verification

Offline synthetic journeys on Linux with Node 22.22.3 used disposable profiles, no network,
no provider, no voice and no repository tests. The private evidence lives with the task
records. **PASS** means observed in those journeys.

| Scenario | Observed |
| --- | --- |
| Opt in, review, save mixed Persian and English, restart, recall by source day across local midnight and the New York DST change (`yesterday` at 00:30 EDT finds 8 March, not 7 March), by Tehran day, by topic in English, Persian, Arabic spelling, mixed and Persian digits. Inspect exact provenance, correct, forget. | PASS. Two topic matches are `ambiguous`. After forgetting, recall equals a never-used profile and no file remains. The contribution was 2,500 bytes or less. |
| Denied, absent, malformed, thrown and expired reviews. Malformed provenance, future source, bidirectional override. Revoked during review, private from the start or during review, a stale callback after session end, a different profile, owner loss during review, disabled memory. | PASS. No file, no draft and no read. Owner release finished promptly with the reviewer signal aborted. |
| A forget racing a delayed correction, and an external edit during a correction. Search after an external edit and after a lost source. | PASS. `conflict`, the external edit kept, current prose only, `confirm` false after loss. |
| The independent job runner open beside the vault, then restarted. | PASS. Byte-identical checkpoint. One adapter call. The job is listed after reopening. |
| Bounds at 256 records, results, pending operations, query length and terms, day and zone validation, FTS syntax as data. Corrupt, insecure, unreadable and symlinked files, temporary and editor files, more than 512 entries, an invalid ID or path, a read-only directory during publication, a group-readable vault. | PASS. `full` before review, `busy`, `invalid`, `unreadable` with code, `storage` without blind retry, explicit retry after reopening. |
| End the session while sampling the review or publication time. | PASS. Both returned `withdrawn` and left no searchable record. No prompt opened after the session ended. A live session still saved once. |
| The reviewer ends the session and rejects the review in the same call. | PASS. The vault returned `withdrawn` and handled the rejection even under Node's strict rejection policy. Rejection alone returned `declined`, and cancellation alone returned `withdrawn`. None wrote a record. |
| Teardown during an in-flight write, then prior ownership rules and inbox day filters. | PASS. The write finished, then the vault closed, then the profile was released; a second owner was `contended` until then. Independent writer claims are unchanged. 2,304 inbox day lookups match the previous implementation. |

NOT VERIFIED: a crash between rename and directory sync, a full disk, concurrent edits by an
external editor between the digest check and the rename (no editor lock exists), non-Linux
platforms, SQLite builds without FTS5 (recall reports `unavailable`), and any real profile,
provider or terminal composition. Node 22 prints an experimental warning when the package loads
`node:sqlite`.

## Extension point

Terminal composition comes next. The owner process already holds the profile lease. It would
store opt-in with the profile, open one vault, map `MemoryScope` onto the conversation's
session-end and private-mode events, and implement `MemoryReviewer` with the owner's terminal
question slot. Check the job owner commands in [background work](background-work.md) so memory
and jobs keep separate commands and slots. Sharing excerpts with a provider needs a separate
destination consent and a `confirm` immediately before sending. Replacing per-lookup indexing
with a persistent index, adding encryption or importing files would each need a new design
decision.
