# Reviewed installed Timer client

This internal CLI library owns the structured Timer intent data and the Jarvis client for
Timer 0.3.0's `jarvis.local-actions/1` module service. Importing it does not read a store,
launch a module or start a countdown.

## Reviewed pin and broker

`source.ts` pins Timer 0.3.0 (artifact SHA-256
`f1eafd8d4eb320eb57e723ea99bd12b39fedf4cf026c34f154882e87ad7432b1`, aggregate action-set
fingerprint `f204b047398e51b67d34a82fa1ea4281e9852c514d3e592bfca49c368e00188c`), local
capability `timer`, server `timer` and actions `timer.describe/start/list/status/cancel/
events/ack`. `modules/broker.ts` verifies the active pin and capability approval, launches
only through the real Linux `ModuleLauncher` with a private profile work directory mounted
at `/work`, validates discovery against the aggregate fingerprint and reconnects to durable
module state after a process ends. Standalone Timer uses its own state directory and is never
read or cancelled by Jarvis.

## Structured intent data

`proposal.ts` remains the shared duration/framing grammar (`classifyTimerRequest`,
`parseTimerProposal`, `parseTimerSeconds`). `intent.ts` wraps it for the owner with bounded
whole-utterance intents:

- `start` with canonical seconds and optional printable title (`a tea timer for two minutes`,
  `a timer called Tea for two minutes`);
- `status` and `cancel` with optional target title, and `list`;
- `clarify-duration`, `clarify-unit`, `refused`, `none`.

Retrospective narrative, reported/quoted speech, negation, multiple actions, unsupported
extra clauses and ordinary mentions stay non-actions. `resolveTimerTargetAnswer` handles a
fresh answer to “Which timer?”; the owner enforces TTL and speech freshness and rejects stale
answers. Inputs are bounded printable ASCII; no raw speech is sent to a module—only validated
seconds/title or target selection reaches the host client.

## Owner lifecycle

`TimerOwner.localIntent` routes start/status/cancel/list; `localProposal` remains the
canonical-seconds entry used by clarification answers and localized numeric forms. The module
owns timer IDs, state, remaining time, events and alarms. The client reconciles events after
reconnect, reads status/list from the module (no host duration estimates), tracks Jarvis-owned
ids only for cue/outcome association, and shows private terminal lines plus local Timer cues.
A true status question without a target resolves a single active timer or asks which when
several are active; cancel uses the same unique-target rule. The module event stream drives
start/finish/error feedback and acknowledgement; duplicate/reordered events are deduplicated.
Completed event delivery uses one local cue at a safe pause (completion is permitted while
resting); a refused cue prints an explicit audio-unavailable line and never claims delivery.
Mute defers completion until a safe unmuted pause or expiry. `revoke` (lock/revocation) and
`close` (quit/shutdown) stop the broker and cancel Jarvis-owned pending timers before closing
the sandbox; standalone timers are untouched.

Review-mode starts (`timer <duration>`, typed `timer list/status/cancel`, or voice review)
require a fresh terminal confirmation; hands-free mode requires the existing explicit
verification policy (default off only for Timer) and current lock checks. `timer <duration>
silent` selects `alarm: off`; otherwise review and hands-free starts request `alarm: on`.

## Verification notes

Real sandbox and synthetic PTY journeys cover direct module protocol/standalone behavior,
contract discovery/duplicates/conflicts/reconnect/reconciliation, framed starts and status requests,
named concurrent timers, targeted status/cancel, ambiguity TTL, guards for retrospective/
quoted/negated/overlap speech, lock/quit cancellation with standalone independence, mute,
cue refusal, explicit verification and revoked capability. Physical audio, live providers
and real 24-hour expiry remain unverified.

Additional checks cover review-mode cancellation with exact target confirmation, frozen candidate IDs for
clarification with stale same-title replacement rejection; authority/lock/origin/abort/pin
revalidation immediately before effects (including cached broker sessions); paginated list/
event validation and event-list paging/ack retry; current-run-only cleanup; refresh errors
publishing unknown; private titles never falling back through public lines; and early
provider transcript/PCM suppression before local receipts. Standalone Timer plays generated
fixed chime/bell via bounded pw-cat playback with truthful failure and safe lock/stop races.
