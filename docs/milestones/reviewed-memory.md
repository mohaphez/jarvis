# Reviewed memory

**M4, P1.3 · library and private terminal visit implemented, synthetic evidence only · checked
December 17, 2026.** A trusted local caller can save a short summary after the owner approves its
exact text and source. The owner can then find it by topic or by the local day of its source,
inspect where it came from, correct it and forget it. Private sessions neither read nor write
memory. [`@jarvis/memory`](../../packages/memory/README.md) is a library with a runnable offline
example. `jarvis memory`, Home > Memory and Settings > Access and permissions > Memory open an
English terminal visit. Access starts off every time. Opt-in is for that visit only and is
not stored in the profile. Conversation hosts, provider context and spoken recall do not use
the vault. Export remains unavailable.

## Conversation archive

M4, checked 18 December 2026 on Linux with Node 22.22.3. The separate
[Conversations menu and voice listener](../../apps/cli/src/memory/conversations.ts)
use [ConversationArchive](../../packages/memory/src/conversations.ts) under exclusive
profile ownership. Both saving and spoken recall start off. See the [CLI guide](../typescript-cli.md#conversation-memory)
for English recall phrases, scope and deletion, and [retention rules](../security/privacy-and-retention.md)
for disclosure. No old transcripts are imported. Titles come from user text and categories
from local keyword rules. Search uses word prefixes, not semantic similarity.

The SQLite transaction saves each dated session, its turns and FTS5 entry. A local event
can append to the originating turn after voice closes. A matching spoken search associates
the new session with the earlier thread. Voice lookup uses only the approved route.
The provider receives at most 2,500 bytes of previous context at connection. A client
delegation can consume a fresh local search result once, within five seconds, up to 1,500 bytes
including its label. No tool authority flows from saved text. A missed delegation can leave
an older lookup visible only in the terminal until the next wake.

On 19 December 2026 topic retrieval gained a small fixed local synonym map (for example
countdown/timer, lesson/learning/coach, reminder/schedule/planning, project/software/development,
preference/setting). Each search runs one grouped FTS5 `MATCH` with one fixed semantic for
every offset and page size: a single term requires its alias group (AND), while a multi-term
query matches any alias group (OR) ranked by relevance. There is no page-dependent switch
between AND and OR, so pagination cannot duplicate or introduce unrelated fallback entries.
No embedding, model or network call is involved. Search by date plus topic, thread
continuation, route isolation, local outcome provenance, deletion and pagination were verified
in a disposable profile: 12 matching rows plus 3 unrelated rows returned pages
`[5,5,2]` with 12 unique records and 0 unrelated records, and prepared-statement counts were
`1` at both 5 and 50 rows for single-term and multi-term queries. The reviewed vault remains
separate and still owns explicit correction/forget.

The optional `shareTimerStatus` preference adds [hands-free Timer status](voice-actions.md#hands-free-timer-status)
for the same approved destination. Turning off saving or spoken recall clears this choice.
It does not scan archived requests to estimate a running countdown.

Offline verification used a disposable profile. Save a synthetic software conversation
seven days ago, record a Timer session, close and reopen, then ask for the last request
and continue the project from one week ago. The restart supplied the Timer request and
its local result. A simulated provider received one matching reply despite duplicate
delegation. The continuation shared the project thread and retained its own title.
A different model received no context. Terminal search, reading turns, browsing the thread,
deleting a conversation and disabling sharing succeeded. Deletion removed turns and
search hits. Node emitted its experimental SQLite warning. Live model selection of
delegation, recognition accuracy and physical voice are NOT VERIFIED. Extend recall
phrases in the CLI and ranking in the archive independently.

## Entry points and ownership

- The [terminal menu](../../apps/cli/src/memory/menu.ts) owns navigation and typed local
  summaries. [MemoryVisit](../../apps/cli/src/memory/visit.ts) holds exclusive profile ownership
  through the shared profile helper, verifies desktop access through the existing DesktopJobs
  policy, and drains the vault and observer before releasing ownership. The [terminal
  reviewer](../../apps/cli/src/memory/review.ts) displays the vault's exact frozen review.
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
  a vault or SQLite. First-party definitions are statically imported; only a nonempty topic
  lookup resolves the fixed Node built-in `node:sqlite`. Missing SQLite or FTS5 reports
  `unavailable`; recent records, day lookup and inspection still work.
- **One private terminal visit.** Choosing Memory grants nothing. Back is offered first,
  then an explicit enable choice. The visit validates the profile and owns its existing
  exclusive lock once. It subscribes to desktop observation before sampling; only the same
  current, literal unlocked sample permits opening the vault. Unknown, unsupported and
  unverified samples cannot disclose records. Lock, observation failure, unsafe output,
  cancellation, EOF and interruption end access; unlocking cannot resume it.
- **Typed provenance and bounded disclosure.** A typed summary uses kind `session`, a new
  opaque local memory-visit source and the actual visit timestamp. It is not labelled as a
  voice recording or lesson. Recent and topic/day results show at most five IDs and UTC source
  timestamps, with explicit ambiguity, more-results and unreadable counts. Exact ID selection
  re-reads the current record; older known IDs can be inspected directly.
- **Private entry and review.** All summaries, topics, days, IDs and review answers use the
  existing strict hidden terminal input. Public output drains before a fresh input boundary
  and direct private display. No private text enters the output queue. Frozen action, ID,
  source, expiry and exact previous/proposed text appear as delimited JSON quoted data, with
  whitespace and directional controls escaped. A separate fresh hidden `SAVE`, `CORRECT` or
  `FORGET` approves once; Enter declines. Partial or refused output ends access. Questions
  are bounded to five minutes and vault review expiry still governs settlement.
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

### Terminal visit verification

December 17, 2026 software checks used real Linux PTYs, Node 22.22.3, the built CLI and
disposable owner-only profiles. `CliPorts.desktopLock` supplied synthetic trusted observations;
no real bus, provider, keyring, microphone or speaker was opened. To reproduce, construct
`CliPorts` with PTY-backed `TerminalInput` and `TerminalOutput`, a synthetic observer that
notifies subscribers before returning the same current sample, and ports that refuse live
operations. Call `runCli(["memory"], ports)`, enable explicitly, publish a verified unlocked
sample, then choose Check again. The production command has no synthetic-observer flag.

| Scenario | Observed |
| --- | --- |
| Home, Settings > Access and standalone visit; English and non-English locales; 40 and 100 columns. Decline, save mixed Unicode, reopen with fresh opt-in, topic/day search, exact selection, correction, decline and confirm forgetting. | PASS in disposable PTYs. Explicit reviews alone changed Markdown; the next recall reflected the change. Existing menu keys stayed stable. |
| Extra arguments, pipe, unsafe output, invalid profile, occupied profile, absent observer, uncorroborated/nonliteral desktop state, stale observation and failed observer subscription. | PASS. No unauthorized vault or SQLite initialization; observer cleanup and exclusive ownership reuse were checked. |
| Lock or observer failure during hidden entry and review; Ctrl-C/D, prompt timeout, marked paste, controls, multiline paste and buffered approval; partial or blocked output. | PASS. No unapproved write or later private disclosure. Unlock did not revive access. Private text never entered the public output queue. |
| External edit during review, fresh inspection and correction, then corrupt or remove the record; six results and older-ID lookup. | PASS. Conflict preserved the edit. Unreadable/removed text did not reappear; recent results stayed bounded and reported more results. |
| Nonempty topic lookup with `--no-experimental-sqlite`; ordinary Node with FTS5. | PASS. Disabled SQLite returned `unavailable` without changing Markdown, while listing/inspection still worked. Ordinary search retained Node's experimental warning. |
| Read-only vault during settlement and a subsequent explicit save attempt. | PASS. Storage uncertainty was reported without retry; the poisoned vault admitted no second review or write. |
| Help, doctor, declined visits, unconfigured run/start, cancelled setup and the module menu. Built CLI declined access in a non-English locale. | PASS. No memory observation, vault or SQLite initialization. No provider or device call. |

Scoped Memory/CLI check and typecheck, the CLI build and the existing Memory README example
passed serially. The example returned a current topic/day match and no match after forgetting.
No repository test cases were added. Independent review, the integrated test phase and full
release gate remain required. These software checks do not establish physical desktop support,
cross-session tutoring, export, provider sharing or all M4 acceptance criteria.

NOT VERIFIED: a crash between rename and directory sync, a full disk, concurrent edits by an
external editor between the digest check and the rename (no editor lock exists), non-Linux
platforms, SQLite builds without FTS5 (recall reports `unavailable`), and any real profile,
provider or physical terminal/desktop compatibility. Node 22 prints an experimental warning
when a nonempty topic search first loads `node:sqlite`.

## Extension point

The terminal visit composes the existing `MemoryScope` and `MemoryReviewer`; the vault remains
the only writer of reviewed Markdown. The conversation archive has separate consent and storage. Check the job owner commands in
[background work](background-work.md) so memory
and jobs keep separate commands and slots. Sharing excerpts with a provider needs a separate
destination consent and a `confirm` immediately before sending. Replacing per-lookup indexing
with a persistent index, adding encryption or importing files would each need a new design
decision.
