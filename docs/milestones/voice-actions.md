# Local voice action proposals

## Status and scope

M3/M5 library capability, checked 17 December 2026 with synthetic data on Node 22.22.3 and Linux. An opt-in `ConversationHost` now matches an explicit live client delegation to one fresh, completed local-speech turn before invoking trusted owner code. The production CLI has no such callback yet. A separate pure CLI Timer proposal adapter accepts bounded, exact local language forms. It is not connected to production voice. Consent UI, independent grants, module execution and lock monitoring remain outside these adapters. Live delegation and audible commentary are NOT VERIFIED. Structured calls and Responses delegation remain unsupported.

## Entry points and ownership

[`VoiceProviderOptions.clientAction`](../../packages/providers/src/provider.ts) accepts the exported [`ClientActionHandler`](../../packages/providers/src/client-action.ts). The frozen request holds a provider `sessionId`, distinct `delegationId`, untrusted `input` and a per-call abort signal. [`LiveSession`](../../packages/providers/src/live-session.ts) owns the existing non-evicting 64-ID ledger and checks active-session delivery. The optional `ClientActionSession` owns the bounded input candidate and one pending host call. [`instructions.ts`](../../packages/providers/src/instructions.ts) owns fixed guidance and outcome commentary. The [package guide](../../packages/providers/README.md) defines the host contract.

`CLIENT_ACTION_LIMITS` permits at most 4,096 UTF-16 code units and 16 nonempty fragments, aged less than 15,000 ms from the first fragment. The pending proposal uses an engine work ticket with an absolute maximum of 60,000 ms. No callback preserves the previous zero-module instructions and decline exactly.

### Completed local-turn matching

[`ConversationHostOptions.clientAction`](../../packages/conversation/src/host.ts) accepts the
exported `ConversationActionHandler` only for the live provider path. Each connection binds
the provider handler to its own numeric local engine session. The frozen owner request adds
that `session` to the provider's separate string `sessionId`, `delegationId`, exact `input`
and revocable `signal`. Injected resolvers do not use this option. Without the option, plain
conversation guidance and action refusal remain unchanged.

[`ActionTurn`](../../packages/conversation/src/action-turn.ts) consumes the existing
[`PhraseControls`](../../packages/conversation/src/controls.ts) completion and local-speech
provenance. There is no second phrase assembler or action grammar. A local turn completes
after speech ends and 400 ms of quiet. Actions inherit the 96 UTF-16 code-unit and
32-fragment phrase limits, plus the provider's 16-fragment limit. Overflow discards the whole
phrase. Both the local turn and provider snapshot must be younger than 15,000 ms.

The exact raw phrase must equal the snapshot. Either may arrive first, but the other must
arrive within 2,000 ms, `ACTION_TURN_MATCH_MS`. At most one candidate and one pending
delegation exist. A delegation waits only for the already open turn, never for a later one.
It consumes that turn once. The existing provider ledger remains authoritative for IDs.
Missing speech, pre-speech text, interleaved assistant output, audible overlap, control or
check-in replies, mismatches, old input and prior use refuse. New text or speech, timeout,
stop-talking or session invalidation promptly forget unmatched input and withdraw pending UI.
A continuation or negation during the gap cannot rescue an earlier snapshot.

The callback owns exact local owner approval, lock checks, the independent grant and the
executor. This matcher starts no job. Its signal revokes the proposal, including on normal
settlement; an independently authorized job must use its own grant and lifetime. Withdrawal
before invocation reports unavailable. After invocation it reports indeterminate because a
dispatch may have happened. Throws, rejections and malformed results also stay indeterminate.
Late resolution cannot replace a terminal result or affect another session. Capture and
playback never await owner UI. See the [complete caller contract](../../packages/conversation/README.md#completed-local-turn-proposals).

### Spoken Timer proposal data

[`parseSpokenTimerProposal(input: unknown)`](../../apps/cli/src/spoken-action.ts) returns
the existing frozen `TimerProposal` shape, `{ seconds: string }`, or `null`. It consumes a
whole untrusted proposed phrase, at most 256 UTF-16 code units, with no control or format
characters. It performs no I/O, dispatch, consent or transcript retention. The English
[`parseTimerProposal`](../../apps/cli/src/timer/proposal.ts) remains authoritative for the
canonical shape and duration of 1–45 seconds, including existing English number words.
Translated forms accept ASCII numeric durations only.

| Language | Exact forms |
| --- | --- |
| English | Existing `set/start a timer for <duration> second(s)` and `set/start a <duration>-second timer` |
| Spanish | `pon un temporizador de <number> segundo(s)`, `inicia un temporizador de <number> segundo(s)` |
| French | `règle un minuteur de <number> seconde(s)`, `démarre un minuteur de <number> seconde(s)` |
| German | `stelle einen timer auf <number> sekunde(n)`, `starte einen timer für <number> sekunde(n)` |

Case and repeated ASCII spaces normalize; one trailing `.`, `!` or `?` is optional.
Accents matter. No translation, unit guessing, number extraction from arbitrary text or fallback
exists. Unsupported languages, mixed requests, quoted text, negation, signs, fractions,
non-ASCII digits and other units refuse. A parser refusal means the host must offer trusted
typed input or explain the supported form, never guess or dispatch.

The next trusted CLI host must consume the conversation host's matched-turn callback,
validate and freeze the exact operation, show the English canonical action in trusted terminal
UI, obtain explicit owner approval and an independent grant, recheck lock and revocation,
and use the existing executor once. Parsing a complete-looking fragment cannot prove intent.
Speech, including a spoken yes, supplies no permission. No production caller uses this function yet.

## Invariants and decisions

Transcript text never authorizes or dispatches anything. A new client delegation claims its identity before consulting the host. Consume the candidate once. Refuse missing, overflowed, stale, out-of-order or ambiguous text without clipping. Assistant output never joins user input. An assistant boundary resets the candidate; consumed timestamps cannot be reused. Untimed assistant output makes subsequent proposals unavailable because late user input cannot be assigned safely. These conservative refusals favor exact local review over guessing a turn boundary that the protocol does not provide.

The trusted host must follow the [permission model](../security/permission-model.md). It chooses and validates the operation, freezes exact arguments, obtains trusted local owner confirmation and an independent grant, dispatches through the existing executor, and withdraws pending approvals on lock or signal abort. Raw transcript text must never reach a module. Returning `confirmed` means successful completion acknowledged by that host, not consent or dispatch alone. A denied or unavailable result means no execution for that delegation. Any unknown outcome, timeout, malformed result, throw or rejection stays indeterminate without automatic retry.

Only fixed commentary reaches the provider. A losing identity cannot replace a pending call. Late completion cannot speak into a closed or later session. Abort, failure and either close path release the pending timer and ticket, clear input and revoke the call signal. Settlement also aborts that signal. Input is session memory only under the [retention rules](../security/privacy-and-retention.md); numeric diagnostics hold no transcript or host text. Capture and playback never wait for the host promise. Trusted host code must return promptly because JavaScript timers cannot interrupt synchronous code.

## Verification

PASS, synthetic completed-turn matching, 17 December 2026: a disposable Node driver loaded
the compiled `ConversationHost`, real live resolver, signaling validation and `LiveSession`.
Only the peer process and fetch transport were replaced with controlled in-memory substitutes.
Split exact input in English, Spanish, French, German and Persian matched once for delegations
before and after the quiet gap. No callback ran before completion. The provider and numeric
local session IDs stayed separate. Outbound and inbound 960-sample frames progressed while
the owner promise was held. Omission of the callback kept the exact plain instructions and
the original decline. Speech without a delegation did nothing.

The same journey refused missing speech, pre-speech text, assistant echoes, stale and
over-limit input, suffix salvage, continuations, negation, superseding turns, check-in replies,
sleep, stop-talking, replay and competing IDs. A fresh eligible turn recovered after a timed
assistant boundary. Pending callbacks were revoked on new activity, session replacement,
stop, mute, shutdown, provider failure, remote close and the work deadline. Throwing,
rejecting, malformed and late results never produced a false success or retry. Reentry and
immediate rejection ran with strict unhandled-rejection handling. Controlled-clock checks also
refused raw-text mismatches and normalized subsets, enforced expiry even with delayed timers,
and verified that a cancelled old candidate timer could not revoke a replacement. Final
cleanup left no matcher timers or abort listeners. Numeric diagnostics contained no input.

To reproduce without live access, build the conversation, providers and CLI packages, then
construct `ConversationHost` with a synthetic `LocalVoice`, monotonic clock, injected live
fetch and controlled peer. Start one session, emit local speech, split `set a timer for 30
seconds`, end speech and submit a unique client delegation. At 399 ms expect no owner call;
at 400 ms expect exactly one frozen request. Repeat with delegation after completion, then
resume speech before completion and expect no call for the old snapshot. Hold an owner
promise, move media in both directions, end the session and resolve late. Expect synchronous
signal revocation, no late commentary in a replacement session and zero remaining timers.
Run `pnpm --filter @jarvis/conversation check`, `pnpm --filter @jarvis/providers check` and
`pnpm --filter @jarvis/cli check`, then each package's `typecheck`, serially. All passed for
this change. No repository test cases were added.

Semantic completion, provider timing and transcription,
trusted terminal confirmation, real independent jobs, lock state and physical audio remain
NOT VERIFIED. The trusted owner composition is still required; software matching does not
establish an M1, M5, M6 or M11 release pass.

PASS, synthetic only, spoken proposal data, 17 December 2026: a disposable Node driver loaded
the compiled CLI adapter and observed 24 accepted frozen proposals, including 1, 30 and 45
seconds in all documented numeric forms and existing English number words. It observed 88
refusals for 0, 46, fractions, signs, leading zeros, non-ASCII digits, negation, wrong units,
quotations, control and format characters, oversized input, mixed languages, multiple actions
and unsupported phrases. The driver imported no module or execution host. Parsing dispatched
nothing. It also replayed the compiled provider snapshot collector with fresh, aged, oversized,
burst, assistant-only, mixed-time and consumed input. Unusable candidates and suffixes never
called the handler; a fresh snapshot still remained untrusted data.

To replay, run the three affected packages' serial `check` and `typecheck` commands, load
`apps/cli/dist/spoken-action.js` in a disposable Node driver and pass `pon un temporizador de
30 segundos`, `règle un minuteur de 30 secondes`, `starte einen timer für 30 sekunden` and
`start a timer for thirty seconds`. Expect a frozen `{ seconds: "30" }` in each case. Prefix
negation, append a second action or replace 30 with 46 and expect `null`, with no side effect.
Then replay the complete-turn and delegation scenarios below through the opt-in conversation host.
Actual speech recognition, language switching, permission UI, module dispatch, lock handling
and audible delivery through that future composition are NOT VERIFIED by parsing.

PASS for synthetic library behavior, not a release gate. Build and lint the providers and CLI with `pnpm --filter @jarvis/providers check` and `pnpm --filter @jarvis/cli check`, then run each package's `typecheck`. A disposable Node driver can load `LiveSession` from `packages/providers/dist/live-session.js` and exercise this journey without credentials, sockets or devices:

1. Attach a controlled peer with `sendText`, `sendAudio`, `revokeMedia`, `close` and numeric counters. Use a monotonic virtual clock and engine-style work tickets. Send `session.started` naming the attached session.
2. Send user deltas `Do not ` and `start a timer.` with the same `start_ms`. Expect no host call. Send a unique client delegation. Expect one frozen request containing the exact concatenation and the matching session and delegation identities. Repeat with split Persian input in a new session.
3. Hold the host promise. Send outbound and inbound 960-sample audio frames. Expect both media paths to progress. Replay the delegation and submit a competing ID. Expect no second host call and no replacement of the first. Resolve the first with `{status: "confirmed"}`. Expect one fixed commentary correlated to that first ID, and a revoked call signal.
4. Repeat with no host, ordinary talk, missing input, 15,000-ms-old input, 4,097 characters, 17 fragments, assistant interleaving, mixed timing and old-turn timestamps. Expect the original decline without a host, or unavailable without invoking one. Later suffixes must not salvage rejected input.
5. Return denied, unavailable, indeterminate, unknown, accessor, inherited and extra-field statuses; throw and reject. Expect only the corresponding fixed terminal commentary or indeterminate, never supplied text. Unknown targets and unsolicited `response.event` must fail closed.
6. Hold a call to its 60,000-ms limit. Expect abort, one indeterminate commentary and no retry; ignore a late success. Repeat with session abort, failure, local close, remote close and a new session. Expect no stale result. Abort inside the handler and reject immediately under `node --unhandled-rejections=strict`; expect no unhandled rejection. Re-enter close from the call's abort listener; expect the same close promise and one media revocation/release.

Observed results matched these expectations. No repository test cases were added. The driver also checked ledger exhaustion without eviction, new-session separation, work-ticket refusal and byte-identical default instructions. Independent review, integrated E2E and the final full gate remain pending.

The next physical check needs separate authorization. After a trusted CLI host is integrated, speak a synthetic request on an approved route, inspect and approve the exact local action, verify a single external Timer dispatch and inspect the correlated fixed commentary, output transcript and local playback. Check refusal, lock, timeout and disconnect too. Real provider timing, event delivery, audibility, physical latency and billing are NOT VERIFIED by the synthetic journey.

## Extension point

The next consumer is the production CLI's trusted local approval and module host. Integrate it
through `ConversationHostOptions.clientAction` and leave provider guidance generic. Keep the
CLI's pure Timer parser and SDK/executor policies authoritative. Check conversation, providers
and CLI together when composing the caller. The current quiet gap is a bounded local completion
rule, not proof of semantic intent or a final provider transcript. If the provider later supplies
documented turn identity and completion fields, revise association explicitly rather than
relaxing exact matching. Such fields are not supported by this change.
