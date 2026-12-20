# Local module services and the local-actions contract

## Status and scope

Checked 19 December 2026 on Linux x64 with Node 22.22.3 and Python
3.14.10 through the isolated offline runner. This change makes modules own their operations
and outcomes while Jarvis acts as a client:

- **Timer 0.3.0** is an independent local Timer with its own SQLite state, stable IDs,
  optional titles, concurrent timers, per-timer alarm choice, an owner-only detached
  standalone service and a stdio MCP server speaking `jarvis.local-actions/1`.
- **Text Stats 0.2.0** is the second real consumer of the same request, receipt and event
  contract. Its private owner-only work directory may hold bounded idempotency receipts; the
  misleading older "no file access" disclosure was corrected.
- The engine now has one shared local-actions client (`@jarvis/mcp`) with schema-pinned
  discovery, bounded typed calls, receipt validation and deduplicated event forwarding, plus
  one reviewed sandbox broker in the CLI that gives each profile/module an isolated private
  work directory.
- The production owner routes recognised Timer and Text Stats requests through one
  structured intent path, shows module-authoritative status, forwards module events to local
  feedback/cues, cancels only Jarvis-owned pending timers on quit/lock/withdrawal, and
  suppresses ungrounded provider assistant audio/text on local action turns.

Physical speakers, microphone,
real desktop/lock hardware, live providers/accounts and a real 24-hour wall-clock expiry are
not verified here. New module-service operations are not written into the legacy
`jobs` history; existing job history, settings and sidecars remain readable. Permanent
nonvisual test coverage is deferred to the approved test phase (no repository tests added).

## Entry points and ownership

- **Module sources**: `jarvis-modules/modules/timer/{timer.py,jarvis.module.json,README.md}`
  and `modules/text-stats/{text_stats.py,jarvis.module.json,README.md}`. The module is the
  authoritative owner of state, stable IDs, receipts and events.
- **Reviewed pins** (new exact pins; old 0.2.0/0.1.0 artifacts and catalogs remain):
  - Timer 0.3.0: artifact SHA-256 `f1eafd8d4eb320eb57e723ea99bd12b39fedf4cf026c34f154882e87ad7432b1`,
    aggregate action-set fingerprint `f204b047398e51b67d34a82fa1ea4281e9852c514d3e592bfca49c368e00188c`,
    actions `timer.describe/start/list/status/cancel/events/ack`, local capability `timer`,
    server `timer`. Pins live in `apps/cli/src/timer/source.ts`.
  - Text Stats 0.2.0: artifact SHA-256 `6fbdbf8967657670714b044ccc0ea82a54ba82d2639d56396e5c84ebac5967e7`,
    aggregate fingerprint `97ffad7f4129a705fd547651d0be1413d745c647b7572e84ad8efab886604556`,
    actions `text_stats.describe/analyze/status`, local capability `text-stats`, server
    `text-stats`. Pins live in `apps/cli/src/adapters/registry.ts`.
- **Contract/client**: `packages/mcp/src/local-actions.ts` (`openLocalActionsSession`,
  receipt/event parsers), with bounded event forwarding in `connection.ts`. Every tool schema
  must require `"contract": "jarvis.local-actions/1"`; the initialize response advertises
  experimental contract capability and notifications use
  `notifications/jarvis.local-actions/1.event`.
- **CLI broker**: `apps/cli/src/modules/broker.ts` verifies exact installed pin/version/digest,
  active snapshot, enablement and capability approval, requires the real Linux
  `ModuleLauncher`, mounts one private owner-only work directory at `/work`, checks authority
  before/after calls, reconnects to durable module state after a process end and closes on
  withdrawal.
- **Standalone Timer**: `timer.py` with `--state-dir DIR` runs its own owner-only Unix-socket
  service with `start/list/status/cancel/completed/events/stop` commands, `--title`,
  `--alarm on|off`, `--idempotency-key` and `--json`. Its default state is
  `$XDG_STATE_HOME/jarvis-timer` (or `$HOME/.local/state/jarvis-timer`). Jarvis-created
  timers use `profile.json.module-state-timer` beside the profile and never touch standalone
  state.
- **Owner integration**: `apps/cli/src/timer/intent.ts` (structured whole-speech intents and
  bounded title/target extraction), `apps/cli/src/timer/owner.ts` (module client, status/list/
  cancel, events, local cues, target clarification), `apps/cli/src/adapters/owner.ts` (Text
  Stats), `apps/cli/src/capabilities.ts` (multi-action inventory integrity) and
  `apps/cli/src/owner.ts` (routing, trusted-action playback gate, capability reasons).
- **Docs/user commands**: `docs/typescript-cli.md`, `apps/cli/src/timer/README.md`,
  `docs/development/adding-a-tool.md`, and the modules repository README/module READMEs.

## Invariants and decisions

### Standalone Timer and alarm responsibility

The standalone service persists timers, idempotency receipts, bounded events (512) and alarm
claims in one owner-only SQLite store. Pending limit is 32; stored timers are bounded to 256.
`start` returns an immediate accepted receipt and exits while the detached service (single
`flock` owner, 0700 state dir, 0600 socket) keeps running without a terminal or Jarvis.
Monotonic time governs running deadlines; wall-clock deadlines persist for recovery. At most
one alarm delivery file per completion is written with `O_EXCL` (`alarm-<eventId>.json`) to
the alarm sink for `alarm: on`; `alarm: off` writes none. Stop/crash recovery marks overdue
timers elapsed on the next start and attempts pending delivery once. There is no system
service, autostart or network listener. The standalone service plays a fixed chime or bell
through Linux `pw-cat` and records failures without replaying a claimed sound. Alarm rows
and default receipts retire with their parent timers. Explicit exports remain with the caller. A stopped service does not fire alarms while stopped.

In MCP/Jarvis mode the module does not write the sink itself; the host owns one local cue,
deduplicates by event ID and acknowledges accepted/refused delivery. Events remain durable
for reconciliation. Duplicate requests with the same idempotency key and arguments return the
original receipt; conflicting reuse is refused. Invalid/unknown contract versions, malformed
frames, unauthorized capabilities and undeclared actions fail closed.

### Contract, idempotency and reconciliation

Actions are separated from observations/notifications. Requests are strict bounded JSON
objects carrying `contract`, `idempotencyKey` where effectful, and validated action fields;
receipts carry module/version/action, `accepted`, `state`, optional safe `code`, correlation
`requestId` and action results. Accepted starts/cancellations/analyses emit bounded events;
terminal Timer completion events are persisted. The host never blindly replays an unknown
outcome: it reconciles with `timer.status`/`timer.list`/`timer.events` or
`text_stats.status`, using the idempotency key/event history where available, and reports
uncertainty if reconciliation cannot confirm. Sandbox discovery checks all manifest actions
and their normalised schemas against the aggregate fingerprint and rejects network/non-local
capabilities before launch.

### Jarvis ownership and lifecycle

Jarvis timers are owned by the running Jarvis process and its private work directory. They
survive voice sleep/idle disconnect/reconnection because the sandbox process and durable
state remain owned by the trusted host broker. Lock, withdrawal, quit, terminal closure and
shutdown stop the module broker and cancel Jarvis-owned pending timers before closing the
sandbox; standalone work is never inspected or cancelled. No silent regrant occurs on an
artifact update: the store clears approvals and disables the module until explicit reapproval;
the old artifact remains usable for rollback by the module manager, while the engine's exact
pin rejects old versions.

### Voice/structured path and truthful playback

`parseTimerIntent` handles start, status, cancel, list and clarification from fresh completed
speech with conversational framing, optional bounded titles (for example “a tea timer for two
minutes”), duration units, explicit target extraction and target/duration/unit clarification
on freshness/TTL bounds. Retrospective narrative, quotes, reported speech, negation,
overlapping speech, multiple actions and ambiguous multi-timer targets without a unique match
do not launch. Title/target matching is exact or token-unique; ambiguous cancel/status asks
“Which timer?”; a stale follow-up is rejected.

The provider adapter receives a `suppressAssistant` gate from the trusted host. While a local
action turn is active, incoming model audio frames are dropped before enqueue and assistant transcripts
are not presented as an outcome, so a model's premature success/status guess cannot replace
the trusted local receipt, cue or error. Status is read from the module after sleep/reconnect;
the provider status sharing path sends only current state/remaining time (including a bounded
multiple-timer count) to the already opted-in exact route and never titles, IDs, transcripts
or module text. Default start/finish/error feedback is one local cue at a safe pause (with bounded
600 ms fallback for in-conversation replies); a refused cue produces an explicit terminal
line and no retry-as-success. Mute defers completion delivery until a safe unmuted pause or
expiry; alarm failure is reported honestly. Verification policy remains separate and defaults
off only for the reviewed hands-free Timer action.

With [Timer voice announcements](voice-actions.md#timer-voice-announcements) enabled,
the owner may share the verified event type with the current call or open one call
after a standby alarm. This changes presentation only. The module cannot open the
microphone, contact a voice provider or supply a prompt. A 60-second packaged run on
20 December verified one start and one completion across two simulated calls.

### Upgrade, rollback and data

[Guided setup](module-management.md) offers the reviewed 0.2.0 to 0.3.0 upgrade with
one explicit confirmation for the new local grant. Skipping keeps the old installation
and prevents dispatch. Recognized requests give update guidance until approval.

Manual install, update and rollback remain explicit module-manager operations with exact pins. Updating
Timer/Text Stats clears all capability approvals and disables the module; enabling alone is
not approval. Rollback restores old bytes disabled with cleared approvals and preserves the
old catalog/artifacts. Timer title/state exists only in the module's private SQLite/secondary
state and module events; provider sharing never carries titles/IDs. Runtime evidence and
disposable paths stay outside Git; no live account, device, paid call or owner installation
was used.

## Verification

A synthetic audio replay reproduced a premature confirmation and an incorrect status guess.
With the gate active, neither reply reached the software sink and ordinary chat still played.
A one-minute countdown with overlapping model audio produced four distinct cues for start,
remaining time, completion during standby and elapsed status after wake. Local replies end
the provider wait notice. A background alarm does not dismiss an unrelated pending reply.
A software player also verified distinct standalone sounds, silence, failure and recovery.
The sandbox served 32 active timers with Unicode titles through bounded pages alongside
completed history. Cancel confirmation binds the selected ID, even across a title collision.

Offline checks on 19 December 2026

| Journey | Expected and observed | Status |
| --- | --- | --- |
| Standalone Timer in disposable roots | Immediate accepted start and client exit; two named concurrent timers with distinct IDs; second-process list/status; decreasing remaining time; duplicate title; invalid/over-limit durations; wrong-version/malformed local clients; idempotent retry/conflict; late cancel refused; alarm-on sink exactly one file, alarm-off none; stop/restart and `kill -9` recovery; event ordering; owner-only socket/state; single index list query. | PASS, synthetic |
| Direct MCP contract for Timer and Text Stats | Contract advertisement, seven/three actions with required marker; immediate receipts; concurrent timers; idempotency conflicts; cancel/status/events/ack; Text Stats analyze/status/conflict; malformed frame rejection; no duplicate notifications; persistence across reconnect. | PASS, synthetic |
| Real Linux sandbox shared client | Discovery/action-set validation; duplicate/conflict/unknown-version/undeclared-action refusals; disconnect/reopen sees durable Timer state and reconciles terminal events; Text Stats second consumer; undeclared capability refused before launch. | PASS, sandbox |
| Real SDK pack and new catalog | Timer/Text Stats validated, deterministically packed and read back with exact digests; three-module catalog with retained Coach artifact loads and verifies. | PASS, local |
| Module update/upgrade/rollback | Old Timer 0.2.0/Text Stats 0.1.0 refused by new pin; update clears approvals/disables; denial and enable-only still refuse; explicit approval allows 0.3.0/0.2.0; Coach remains available; rollback restores old bytes disabled with cleared approvals and new pin refuses it. | PASS, synthetic |
| Hands-free PTY source journeys | One framed request started once and the follow-up read its status; premature assistant success transcript/audio suppressed; 3s timer status from module; 60s countdown started, idle disconnect, wake status ~47s, finished while voice asleep with one deferred-safe cue, later wake reported elapsed; no other provider connection at completion. | PASS, synthetic PTY |
| Guards and named timers | Retrospective/quoted/negated/overlap requests did not launch; incomplete duration clarified then started; two named timers, targeted status and cancel; stale “which timer?” answer expired and did not cancel; fresh answer cancelled only the named timer; standalone timer remained independent and alarmed once. | PASS, synthetic PTY |
| Policy and lifecycle | Explicit verification required refused before launch; revoked capability refused with truthful reason; unapproved Text Stats not launched and model guess suppressed; true lock/quit cancelled Jarvis pending timers in module state while standalone continued; mute deferred completion; cue refusal reports audio unavailable. | PASS, synthetic PTY |
| Physical audio/STT, live providers/accounts, real desktop lock/lock helper, 24h wall-clock expiry, live profile upgrade, full suite | These checks require separate evidence. | NOT VERIFIED |

Reproducible public shape of the checks without private validation paths:

1. Pack both module directories with the SDK/module CLI, inspect exact digests, and compare
   them with the pins above; install into a disposable profile store with approval.
2. Use a disposable state directory to exercise standalone Timer commands and alarm sink;
   stop and remove only those disposable files/processes.
3. Build engine packages, run `pnpm --filter @jarvis/<affected> run check` for serial affected
   packages, build the CLI through the isolated Linux wrapper, and exercise disposable PTYs
   with synthetic provider/voice/desktop fixtures as described in the feature records.
4. Repeat with the previous catalog/artifact for upgrade and rollback, checking that approval
   is cleared and never silently regranted.

Deferred to the approved test phase: nonvisual unit/integration cases for contract parsing,
intent grammar, broker lifecycle state machine, dependency-free SQLite migrations/retention
bounds and provider playback gate. No new tests were added.

## Extension point

A future local module speaks `jarvis.local-actions/1` by declaring a local capability, a
stdio server and fixed action schemas requiring `"contract": "jarvis.local-actions/1"`;
`packages/mcp/src/local-actions.ts` validates discovery, action-set fingerprints and
notifications, and `ReviewedModuleBroker` handles sandboxed launch, durable work directory,
authority checks and reconnect. Add a reviewed pin in the host registry/capability inventory
and a host-specific structured intent/adapter mapping; the module owns state and emits
events, while the host owns consent, lifecycle, cues and any reconciliation policy.
Standalone services (if offered) must use separate state/sockets and never depend on Jarvis.
A new transport, network capability, second scheduler or model prompt branch per tool would
overturn this design.
