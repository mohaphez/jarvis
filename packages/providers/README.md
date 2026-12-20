# Voice providers

## Fixed local capability guidance

Trusted hosts may pass `VoiceProviderOptions.localCapabilities` as
`{ timer: boolean, coach: boolean, handsFree?: boolean }`. Each supplied flag must be boolean. This selects
fixed local-only instructions without module descriptions or delegated-tool advertising.
An available Timer accepts proposals from 1 second to 24 hours, including minutes and hours.
The host can advertise hands-free handling instead of terminal review for Timer and explicit
English Coach requests. Ordinary tutoring remains conversation. Absent modules are not offered.
`localCapabilities.tools` may add up to 32 bounded curated entries `{ id, label, lifetime:
"independent-job" | "session-skill", available, reason? }`. The instruction builder validates
them strictly and emits one generic paragraph from that data, so another reviewed tool needs
no new hard-coded prompt branch; malformed entries fail closed. Labels are trusted host UI
strings, never raw module text or summaries.
These flags install no tools, create no proposal callback and grant no permission.
These flags describe availability at connection. The model waits for a verified Timer
outcome before confirming anything. The optional trusted host `timerVoice` callback accepts
only started, cancelled and finished events. An opted-in completion start can carry a
single developer greeting request. See [Timer announcements](../../docs/providers/typescript-live.md#timer-announcements). The
conversation host owns the completed-turn `localProposal` callback. Existing hosts that omit
the flags retain their plain or delegated instruction selection.

The fixed style guidance asks the model to stay silent through English word searches,
hesitations and corrections rather than offer backchannels. The supported GPT-Live contract
has no turn-completion or patience control; no speculative session field is sent. Live
patience and filler reduction remain unverified. Local stop controls keep their existing
timing and replies are not suppressed.

The optional `localCapabilities.memory` supplies an exact voice destination, a bounded
previous exchange and a one-use lookup callback. Only [opted-in recall](../../docs/typescript-cli.md#conversation-memory)
can include historical local Timer events. A client lookup waits 900 ms for a completed
spoken query. With separate consent the host can supply `memory.timerStatus()` for a
connection snapshot and `memory.timerStatusFor(userText)` for a fresh reading. Delegation
tries bounded suffixes of the recent user transcript fragments against `timerStatusFor`;
only a suffix the local owner recognizes as a Timer status question returns a status, and
the recent user fragments are consumed by that delegation. Fragments use the shared
`appendSpeechFragment` join rule; an assistant transcript boundary clears prior user
fragments so a stale request cannot leak into a later lookup, and exact recent wire
transcript identities (speaker, start time and text) are ignored within one second without
suppressing fresh turns. Unrelated delegation therefore receives no Timer state. Only the
fixed state and estimated seconds remaining are formatted. No IDs, result bytes or tool
access are supplied. Without an applicable lookup the ordinary refusal applies. A lookup cannot confirm a new dispatch. The
[local owner](../../docs/milestones/voice-actions.md#hands-free-timer-status) announces starts
and completion independently.

## Voice connections

`createVoiceProviderResolver` connects the engine to the existing closed voice routes over WebRTC. Plain conversation uses no tools. Without local capabilities, `VoiceProviderOptions.clientAction` or an explicit Coach selection, instructions and the fixed no-action reply are unchanged. The CLI handles [Timer proposals](../../docs/typescript-cli.md#installed-timer-and-standalone-timer-service) separately from [one-session English Coach selection](../../docs/typescript-cli.md#english-coach).

Both session modes share language guidance in `instructions.ts`: follow the speaker and explicit
language switches where the selected model supports them, explain unsupported languages and
give lessons only when asked. This adds no model call or permission. Actual model language
quality remains unverified. Local [control phrases](../conversation/README.md#supported-control-phrases)
and the CLI's [Timer proposal adapter](../../docs/milestones/voice-actions.md#spoken-timer-proposal-data)
have their own exact coverage; fluent conversation does not make arbitrary spoken actions available.

## One installed Coach session

The trusted host may pass one claimed `CoachConnection` as `VoiceProviderOptions.coach`.
Use [`ConversationHost.startCoach`](../conversation/README.md#one-installed-coach-session)
with the CLI's installed source rather than constructing a resolver-wide default. A
`CoachSession` can be claimed once. Each claimed connection can enter the provider once,
including a failed attempt. There is no retry or fallback after refusal.

The provider accepts only the 3,571 UTF-8 bytes pinned by `REVIEWED_COACH` in
[`coach.ts`](src/coach.ts). A caller cannot supply a different digest or arbitrary prompt.
It checks guidance before credentials, re-verifies it after the peer offer, and checks current
authority synchronously immediately before signaling. Preparation, credentials, the offer and
signaling share the existing absolute startup deadline. Cancellation releases the peer even
when an injected transport ignores its signal.

The request preserves the original plain or client-action instructions, including language
guidance. It adds a fixed notice that practice was deliberately selected and delimits the
verified skill as untrusted teaching data. This grants no tools, execution, memory, account
access or consent. No module name, summary, catalog prose, settings or history is copied into
the request. Ending the selected session retires its authority. Already sent data cannot be
recalled. See the [Coach feature record](../../docs/milestones/english-coach.md) for scope,
synthetic evidence and live-verification limits.

## Trusted local action proposals

An embedding host may explicitly supply a `ClientActionHandler` as `clientAction`. This enables fixed generic client-delegation guidance. It adds no model, tool schema, destination, module description or Responses delegation. Structured provider calls remain unsupported.

The handler receives a frozen `ClientActionRequest` containing `sessionId`, `delegationId`, `input` and a call-specific `AbortSignal`. Only a new `session.delegation.created` with target `client` can invoke it. Transcript events alone invoke nothing. Each delegation identity is consumed once, with a non-evicting 64-entry session ledger. One proposal may be pending at a time; competing identities receive an unavailable reply without replacing it.

`input` is untrusted recent user text for a local proposal. It is not complete-turn proof, a command, permission or module input. The host must select a known operation, validate and freeze exact arguments, show them in trusted local UI, require owner confirmation and acquire a separate grant through the [existing permission model](../../docs/security/permission-model.md). A spoken yes never grants access. Never forward the transcript directly to a module. The host also owns lock withdrawal and any independent job it starts.

Return exactly one own data field, `status`, synchronously or in a promise:

| Status | Host acknowledgment |
| --- | --- |
| `confirmed` | The exact owner-approved action completed successfully. Approval or dispatch alone is insufficient. |
| `denied` | The action was denied and was not run. |
| `unavailable` | No action was started for this delegation. |
| `indeterminate` | Completion is unknown, including a lost acknowledgment. Inspect or reconcile locally; never retry the effect automatically. |

Only fixed, nonprivate commentary reaches the provider. Extra fields, inherited or accessor statuses, proxies, unknown statuses, throws and rejections produce `indeterminate`; no host text or error is echoed. Commentary is emitted at most once while the same session remains active. Sending it proves neither provider acceptance nor audible delivery.

Return promptly. The host runs in the parent process, so a deadline cannot preempt synchronous host code. Never wait synchronously for a prompt or block media. The call expires within 60 seconds, bounded by the engine work ticket. Its signal aborts at expiry, session abort, transport failure, remote close, local close or settlement. Withdraw outstanding consent on abort. Replies after revocation are ignored. Pending calls are never retried, and voice idle limits continue to apply.

## Input limits and timing

`CLIENT_ACTION_LIMITS` is the exported source of the limits: 4,096 UTF-16 code units, 16 nonempty user fragments and less than 15 seconds from the first fragment to delegation. Fragments concatenate exactly in arrival order, including negations and Persian text. Overflow or age failure discards the whole candidate and blocks further suffixes; nothing is clipped. No full history is buffered here, and diagnostics hold no text.

An assistant transcript clears the candidate. A delegation consumes it even when the host is busy or unavailable. New input after consumption needs an assistant boundary first. Timed input must not precede the previous user fragment or reuse a consumed start, and must start after the latest assistant start. Mixing timed and untimed fragments is refused. After any untimed assistant text, later proposals in that session are refused because delayed user text cannot be assigned safely. Missing, stale, whitespace-only and ambiguous candidates never reach the host. Session end clears input and pending resources.

The wire has no turn ID or completion event. Audio timestamps describe starts, not complete turns, and cannot prove that all fragments arrived. A delegation may arrive too early or too late, and untimed later turns may be unavailable. The host must let the owner inspect the exact proposed effect and decline uncertainty. No permission follows from this snapshot.

See the [feature record](../../docs/milestones/voice-actions.md) for the synthetic verification journey and remaining checks, and [transport contract](../../docs/providers/typescript-live.md) for wire and media behavior.
