# Live voice transport for the TypeScript engine, 13 December 2026

**This decision comes from desk research, not a release pass.** It decides the voice transport for the first engine, which runs with zero modules. It uses public documentation, public OpenCode source and offline synthetic replay. It made no inference request, used no credential, opened no audio device and had no account access. The only live evidence is the earlier Python trial, recorded in `docs/providers/voice-feasibility.md` of the modular prototype at `2adb57c`. That repository is not public. This document does not repeat the trial as new proof.

## Timer announcements

The current [CLI option](../typescript-cli.md#timer-voice-announcements) adds a narrowly
scoped exception to ordinary user-initiated conversation. During an active call,
[LiveSession](../../packages/providers/src/live-session.ts) sends fixed
`session.commentary.append` text with `delegation_id: null` for a verified event.
For an approved finish in standby, [signaling](../../packages/providers/src/signaling.ts)
adds a single developer message in `session.input` asking the model to speak first.
No prior audio is replayed. The host chooses the route, checks grants and supplies no
module prose, IDs or names in these messages. A new call incurs normal provider costs.
See [session input](https://developers.openai.com/api/docs/guides/live-conversations/)
and [commentary](https://developers.openai.com/api/docs/guides/live-delegation/).
A synthetic peer exercised both paths. Actual model timing and wording remain unverified.
The original transport decision below describes the initial investigation.

## Decision

1. **Use WebRTC to the OpenCode-hosted GPT-Live route with client delegation, and run plain dialog with no tools.** This is the only combination with live evidence. In the Python trial, `gpt-live-1.1` returned HTTP 201 with client delegation and produced audio and transcripts.
2. **In Node, use `@roamhq/wrtc` 0.10.0 inside a dedicated child process.** It bundles libwebrtc, so Opus, jitter buffering and loss concealment come with it. Use `pw-cat` subprocesses for PipeWire capture and playback with raw signed 16-bit mono PCM. A security review of its libwebrtc age must pass before V2 merges. If it fails, the fallback is `werift` plus a separate Opus codec.
3. **Do not add Responses delegation by default.** It runs a paid backend model on the provider side. It also sends conversation context to that model. It needs separate consent and a separate cost ceiling, and it has no live evidence for Jarvis.
4. **Do not use provider standby (`wake_policy: speech`) for wake.** Standby keeps the microphone track streaming to the provider before a wake. That breaks the rule against sending audio before the local wake. Wake locally, then create a session.
5. **Stay on WebRTC for now.** WebSocket is a documented alternative for direct OpenAI access. It is not available on the OpenCode route: the upgrade returned 404 earlier, and OpenCode lists only `webrtc` for `openai-live`.

The engine needs no new abstraction for this. F2 freezes the limits and event rules below as constraints on the provider adapter.

## Sources

| Source | Revision or retrieval | Use |
| --- | --- | --- |
| [OpenCode](https://github.com/anomalyco/opencode/tree/7766dad7c7ed7a3732a285a111c72575de6d1ede), MIT | `7766dad7c7ed7a3732a285a111c72575de6d1ede` | Client signaling, event decoding, delegation handling, timeouts |
| [Getting started with GPT-Live](https://developers.openai.com/api/docs/guides/live) | Retrieved 13 December 2026 | Modes, connection choices |
| [GPT-Live WebRTC](https://developers.openai.com/api/docs/guides/voice-webrtc?api=live) | Same | Offer and answer, data channel, close |
| [Managing GPT-Live sessions](https://developers.openai.com/api/docs/guides/live-conversations) | Same | Transcripts, mute, standby, errors, close reasons |
| [Delegation and tools](https://developers.openai.com/api/docs/guides/live-delegation) | Same | Client and Responses delegation |
| [Create session reference](https://developers.openai.com/api/reference/resources/live/methods/create/) | Same | Request and response schema, event allow-lists |
| [Server-side controls](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live) | Same | Playback control, interruption |
| [Cost optimization](https://developers.openai.com/api/docs/guides/voice-latency-cost?api=live) | Same | Duration billing, initialization charge |
| [`@roamhq/wrtc` v0.10.0](https://github.com/WonderInventions/node-webrtc/tree/v0.10.0) | Tag commit `75f1f55642d803ee558abd7f99b1915598ad21a0`, npm 10 March 2026 | Node WebRTC with native audio source and sink |
| [`werift`](https://github.com/shinyoshiaki/werift-webrtc) | npm 0.29.4, 12 December 2026 | Pure TypeScript fallback |
| [`node-datachannel`](https://github.com/murat-dogan/node-datachannel) | npm 0.33.7, 29 November 2026 | Rejected alternative |

OpenAI's documentation describes `api.openai.com`. OpenCode's hosted route forwards GPT-Live through its own OpenAI account ([core/src/voice.ts:270-271](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/core/src/voice.ts#L270-L271)). Hosted behavior that differs from the OpenAI documentation is unverified.

## Signaling

The labels below mean:

- **Measured:** observed in the earlier Python trial.
- **Documented:** stated in OpenAI's documentation.
- **Source:** read from OpenCode's client.
- **Proposed:** a Jarvis decision.

| Step | Wire behavior | Evidence |
| --- | --- | --- |
| Offer | The local peer adds one `sendrecv` audio transceiver and a data channel labelled `oai-events`, both created before the offer. It waits for ICE gathering to finish, with no ICE servers. | Documented. Measured in Python with an in-band channel. Source: OpenCode instead uses a pre-negotiated channel `id: 4` and sends `dcid: 4` ([transport.ts:35-37](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/app/src/voice/transport.ts#L35-L37), [:282](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/app/src/voice/transport.ts#L282)). |
| Request | `POST {base}/live/sessions` with a JSON body `{ session: { model, instructions, delegation }, transport: { type: "webrtc", sdp } }` and a bearer credential. The OpenCode base is `https://opencode.ai/inference/openai/v1`. | Documented. Source: [realtime.ts:61-72](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/ai/src/experimental/realtime.ts#L61-L72). Measured: 201 for client delegation. |
| Answer | HTTP 201 with `{ session: { id }, transport: { type: "webrtc", sdp } }`. Treat `session.id` as opaque. | Documented. The Python driver accepted an answer only if its media was audio and then application, with at least one public UDP candidate. It removed every other candidate (TCP, private, link-local, names) and kept going. Jarvis now removes candidates outside its own policy the same way; see "Startup failure on the hosted route". |
| Start | Wait for `session.started` on the data channel. Do not send `session.start` over WebRTC. | Documented. Measured. |
| Audio | Opus on the RTP track, negotiated by SDP. No audio events on the data channel. Leave `audio.format` unset. | Documented. Measured inbound audio frames. |
| Close | Send `session.close`. Keep media and the channel open until `session.closed` with `reason` and `usage.seconds`, then release. | Documented. Measured `session.closed` once. |

Startup failures and HTTP errors mean the session never started. OpenCode's hosted route returned 401 without a credential and 400 without SDP. Its 403 and quota responses were not observed.

## Normal conversation with zero modules

Proposed session: `gpt-live-1.1`, `delegation: { type: "client" }`, short conversation instructions and no tools. Set `client.data_channel.allowed_server_events` to the events listed below, so the provider sends nothing else. Whether OpenCode honors that list is unverified.

| Server event | Fields Jarvis reads | Use |
| --- | --- | --- |
| `session.started` | `session.id` | Becomes active once. A second one fails closed. |
| `session.input_transcript.delta` / `session.output_transcript.delta` | `delta`, `start_ms`, `end_ms` | Captions and session memory. Each speaker's fragments are kept exactly in arrival order, as the docs require. Captions interleave the two speakers by `start_ms` without reordering either one. No turn-complete event exists. Never an authorization. |
| `session.delegation.created` | `delegation.id`, `delegation.target` | Unexpected in zero-module mode. Reply that no action is available. |
| `session.input_audio.muted` / `unmuted` | `client_event_id` | Acknowledges mute. Local capture also stops, because provider mute does not stop speech generation. |
| `session.usage.updated` | `usage.seconds` | Running duration. Numeric diagnostics only. |
| `error` | `error.type`, `error.code`, `error.client_event_id` | Rejects one command or ends the session (see below). |
| `session.closed` | `reason`, `usage.seconds` | The only confirmation of finalization. |

### Optional trusted local proposals

The TypeScript adapter now offers an opt-in [`VoiceProviderOptions.clientAction`](../../packages/providers/README.md#trusted-local-action-proposals) callback for a trusted local host. The default CLI does not supply it. Without it, the zero-module behavior above is unchanged. With it, only fixed generic guidance asks for client delegation of a possible local action. No module text, tools, Responses mode, destination or model is added.

A unique client delegation may hand the host a bounded snapshot of recent user input, with session and delegation identity and a per-call abort signal. This is a local proposal only. The wire provides no turn-complete event, so the snapshot cannot prove a complete utterance and must never become permission or raw module input. The host must show and confirm an exact validated effect, authorize it separately and honor revocation. Missing, stale, overflowed and ambiguous snapshots are refused rather than clipped.

The callback acknowledges only `confirmed`, `denied`, `unavailable` or `indeterminate`. `confirmed` means the trusted host acknowledged successful execution of the owner-approved action. Only fixed nonprivate commentary is sent once while that same session is active. Timeout, malformed results, throws and rejected promises stay indeterminate; late replies are ignored and effects are never retried. Media does not await the host. The [feature record](../milestones/voice-actions.md) defines bounds, timing limitations, cancellation and synthetic verification. Provider-side delegation and audible delivery remain unverified; this is not structured tool support.

Synthetic trace F1a follows. Audio flows only on the media track.

```text
POST /live/sessions {session:{model, instructions, delegation:{type:"client"}}, transport:{type:"webrtc", sdp:<offer>}}
← 201 {session:{id:"live_…"}, transport:{type:"webrtc", sdp:<answer>}}
← session.started
→ (audio) "Who are you?"     ← input_transcript.delta ×n   ← (audio) + output_transcript.delta ×n
→ (audio) "What causes tides?" … → "What about on the Moon?" (continuity is held by the provider within the session)
→ session.close              ← session.closed {reason:"close_requested", usage:{seconds}}
```

The provider keeps conversation context within one session, up to a 128,000-token window, and summarizes older history. Jarvis keeps confirmed facts locally and seeds a new session with `input` text history only when local memory policy allows it. The Python trial showed only one English-to-Persian switch, through transcripts. Pronunciation and follow-up quality are unverified.

## Structured requests: client delegation versus Responses delegation

| Aspect | Client delegation (proposed default) | Responses delegation |
| --- | --- | --- |
| Who reasons | Jarvis, with any local or separately consented backend | A provider-side Responses model, `delegation.responses.model` required |
| Signal | `session.delegation.created` with `target: "client"`. It carries **no task text**. | `session.delegation.created` with `target: "responses"`, then `response.event` envelopes carrying nested Responses events |
| Structured call | None from the provider. An optional trusted local host may review a bounded transcript snapshot as a proposal; exact local confirmation and a separate grant are required. | Nested `response.output_item.done` with a `function_call` item (`call_id`, `name`, `arguments`) |
| Result channel | `session.commentary.append` with the delegation ID, up to 500 tokens, paraphrased aloud. `session.thinking.append` adds silent context. | `response.item.create` with a `function_call_output` for each call, then `response.create`. A missing output gives `function_call_outputs_required`. |
| Correlation | `delegation.id` | `delegation_id` on the envelope, `response.id` and `call_id`. OpenCode also has to handle envelopes with no ID ([machine.ts:195-225](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/app/src/voice/machine.ts#L195-L225)). |
| Cancellation | Jarvis owns the work and can cancel it at any time. | No per-response cancel command found. `session.close` cancels queued responses. A response waiting for a function output cannot continue after close starts. |
| Cost and consent | Voice duration only, unless Jarvis calls another backend under separate consent | Voice duration plus backend tokens and tool charges. Sends conversation context to the backend model, which needs **external reasoning consent**. |
| Mode change | Fixed at session creation. Changing it gives `immutable_field_update`. | Same |
| Evidence | Measured: 201 and a started session. A delegation was not exercised. | Source only. OpenCode's desktop app uses it with `gpt-6.1-sol` and session-management tools ([transport.ts:256-276](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/app/src/voice/transport.ts#L256-L276)). No Jarvis evidence. |

For the harmless request in F1b ("What time is it?"), only offline traces exist:

- **Client, zero modules:** a delegation arrives with no text, and Jarvis sends `session.commentary.append {delegation_id, "No action is available in this session…"}`. Nothing runs. This keeps plain dialog working.
- **Responses, probe-only `synthetic_clock` function:** `function_call(call_1)` → `response.completed(resp_1)` → `response.item.create(function_call_output call_1)` + `response.create` → second response completes. All of it is correlated by `delegation_id`, `response.id` and `call_id`.
- **Responses, zero modules:** any function name returns `{"error":"unavailable"}` without running anything.

Whether GPT-Live speaks the result, and when, is **unknown**. OpenAI's docs say a completed backend response does not mean the user heard it. Confirm delivery from output transcripts and local playback. Until a live check proves the audible outcome, mark structured actions **unsupported** for the first engine and keep plain dialog. The schema also lists a third `decisions` delegation type, which this research did not evaluate.

## Capability matrix

| Capability | Status | Basis |
| --- | --- | --- |
| WebRTC session on the OpenCode route, `gpt-live-1.1`, client delegation | Live-verified once (Python) | Earlier trial |
| Inbound audio and transcripts, English-to-Persian switch | Live-verified once | Earlier trial |
| Same through Node and `@roamhq/wrtc` | **Unverified** | Needs a live run |
| WebSocket on the OpenCode route | Not available | 404 earlier. OpenCode lists `webrtc` only. |
| Responses delegation on the OpenCode route | Unverified, paid | Source only |
| Client delegation event and spoken commentary | Unverified | Documented only |
| Event allow-list on the OpenCode route | Unverified | Documented for OpenAI |
| Mute acknowledgments, `session.usage.updated` | Unverified | Documented |
| Server-side barge-in, meaning the model stops when the user talks | Unverified | Documented as full duplex. Locally, the Python run cleared playback in 3 frames. |
| Cancelling assistant speech by command | Not available | No such client event documented. Flush local playback instead. |
| Maximum session duration | Unknown | Only the close reason `expired` is documented. Jarvis caps sessions at 900 s. Idle defaults to 20 s in the CLI and 60 s in the library. |
| Entitlement, price and billing for a given key | Unverified | Catalog presence does not prove entitlement. OpenAI bills 15 s at WebRTC initialization, credited once the session runs. OpenCode billing is unmeasured. |

## Node and Linux media path

| Option | License | Audio | Risk |
| --- | --- | --- | --- |
| **`@roamhq/wrtc` 0.10.0** (chosen) | BSD-2-Clause; bundles libwebrtc (BSD-3 and third-party notices, not yet inventoried) | Nonstandard `RTCAudioSource.onData` and `RTCAudioSink.ondata` take 10 ms of 16-bit PCM at any sample rate. libwebrtc does Opus, jitter buffering and concealment. | Native N-API addon. Prebuilt for linux-x64 (26 MB unpacked) and linux-arm64. No install scripts. **libwebrtc M106 is from 2022.** Upstream labels the audio APIs "for testing". Releases are slow. |
| `werift` 0.29.4 | MIT | Opus RTP payloading only, no codec | Needs a separate Opus encoder and decoder, a jitter buffer and concealment, which is more timing-critical code. DTLS and SRTP are pure TypeScript. Version 0.29.4 is one day old, so pin an older release. |
| `node-datachannel` 0.33.7 | MPL-2.0 | RTP tracks, no codec | Has the same codec gap as `werift`, with file-level copyleft on top. |

How the chosen option fits the engine:

- Run `@roamhq/wrtc` in its own Node child process. A native crash or hang then ends only the voice session, and revocation can kill it within its deadline.
- Split each 20 ms engine frame into two 10 ms `RTCAudioData` frames at 48 kHz.
- Capture and playback use `pw-cat` subprocesses reading and writing raw `s16` mono through bounded pipes. This needs no native audio module.
- Before V2 merges, the security review checks the libwebrtc M106 and usrsctp advisories that apply to an audio-only peer that talks only to the provider. If that review fails, switch to `werift` plus a WebAssembly or subprocess Opus codec.

Pure TypeScript would mean no native addon. Taking the native addon is a deliberate trade: correctness and audio timing come before code cleanliness.

## Rules for F2 and V2

These rules come from the Python driver, from the review of the first draft and from the primary sources. The repair replay exercises each one with synthetic inputs. See the next section for what that proves.

- **Decoding:** reject anything that is not a string, is over 16 KiB, is not JSON, is not an object, or has a `type` outside `^[a-z][a-z0-9_.]{0,95}$`. Validate each known event's fields before use:
  - Transcript deltas are at most 4,096 characters, with integer `start_ms` ≤ `end_ms`.
  - IDs are at most 128 characters.
  - Function `arguments` must be a string of at most 4,096 characters.
  - If a nested Responses event carries both `response_id` and `response.id`, they must agree.

  Unknown but well-formed event types are ignored. Malformed events fail closed, because an unreadable event may hide a state change.
- **Before start:** until `session.started`, the only event that advances the session is `session.started` itself. Any `error` or `session.closed` ends the attempt, as in OpenCode, where nothing has worked yet. Any other event, including a delegation or a call, fails closed and runs nothing. A second `session.started` also fails closed.
- **Errors:** `session_expired`, `invalid_api_key`, `insufficient_quota`, `billing_hard_limit_reached`, `authentication_error` and `permission_error` end the session, even if the event's correlation fields are unreadable or contradictory. This list follows OpenCode ([transport-machine.ts:91-94](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/app/src/voice/transport-machine.ts#L91-L94)); OpenAI publishes no closed list.
- **Error correlation:** a non-fatal error rejects one command. Three fields may name that command:
  - `error.client_event_id`, documented by OpenAI.
  - `error.event_id`, read by OpenCode ([machine.ts:197](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/app/src/voice/machine.ts#L197)).
  - A top-level `client_event_id`, also read by OpenCode.

  Validate every field that is present. Proceed only if they agree. If two present values differ, the event is malformed and the session fails closed; it is never bound to a guessed command. The outer `event_id` is the server's own event ID and never names a command. If no ID is present, the error is general and binds to nothing. If the ID matches no pending command, it is counted and binds to nothing. In both cases pending work keeps its own deadline. Which field the hosted route actually sends is unverified.
- **Identity and correlation:** each Live session keeps fixed-capacity ledgers that never evict an entry: 64 delegation IDs, 256 response IDs and 256 `call_id`s. An ID stays recorded for the rest of the session, and a replayed ID never runs again.

  When a ledger is full, the session stops (revokes and closes) before it accepts a new ID. It never evicts and carries on. A 900 s session that exhausts a ledger is abnormal provider behavior. A new session starts with fresh ledgers, and the generation rule rejects anything from the old one.

  For each nested Responses event:
  - Read `response.id` or `response_id` and bind it to exactly one delegation. A response bound to one delegation and named under another is a conflict.
  - A delegation that is mid-response and receives a different, unrecorded response ID is a conflict.
  - An event with no `delegation_id` binds only to the delegation its response ID is already bound to. Failing that, it binds only if exactly one delegation is waiting for a response. OpenCode instead assigns it to the oldest open delegation; Jarvis does not.
  - An event with no response ID cannot be correlated.

  Every conflict or ambiguity fails closed. A replay of a finished response or delegation is ignored. One response may carry at most 16 calls; more fails closed.
- **Execution:** calls run only after their response completes. A response that is cancelled, failed or incomplete runs nothing. Arguments must parse and match the capability's schema; otherwise the call returns `invalid_arguments` without running. Unknown names return `unavailable`. Results go back with `response.item.create` for every call, followed by one `response.create`, and that request is tracked until the next response or its deadline.
- **Pressure:** bound the transcript backlog by 128 KiB of text and 128 entries. Above the entry limit, a fragment may join the end of the same speaker's last fragment if the result stays within 4,096 characters. Never drop or reorder a speaker's text; exceeding either bound ends the session. Playback may be discarded under pressure; authorization text never is.
- **Authority:** transcript text never authorizes anything. A negated request split across fragments ("Don't" + " check the clock") executes nothing. Only an enabled, authorized capability may answer a structured call.
- **Revocation and cleanup:** stop runs these steps in order:
  1. Increment the session generation.
  2. Release capture.
  3. Flush queued playback.
  4. Abort open jobs and pending continuations.
  5. Clear session transcript text.
  6. Send `session.close`.

  After that, the peer and data channel stay open only to receive `session.closed`, for at most 1 s. Capture is off and nothing more is played. Then the peer closes, forced after 2 s. A remote `session.closed` while active runs the same cleanup before release. Events, tool results and timers from an older generation are dropped. A delegation past its 60 s deadline is discarded, and a late call for it does not run.
- **Idle:** the [current policy](../milestones/wake-and-idle.md) counts local speech, audible playback and drain. Complete user phrases provide a fallback without local speech timing. Silent packets, delayed transcripts after local speech, status polls and pending or completed work do not extend the session. The CLI defaults to 20 s and respects shorter profile limits. Its optional terminal cue never asks the provider to generate a reply. The earlier synthetic transport replay below used the previous work-aware policy.
- **Deadlines:** 15 s to start, 1 s for the `session.close` acknowledgment, 2 s for the peer to close and 60 s per delegation. The hard maximum is 900 s from session creation. It is never re-armed, and it fires regardless of activity, playback or open work. No automatic reconnect. If `session.closed` is missing, finalization is recorded as unconfirmed. OpenCode uses 35 s to join, 5 s of grace after a disconnect and 1 s to close ([transport-machine.ts:3-10](https://github.com/anomalyco/opencode/blob/7766dad7c7ed7a3732a285a111c72575de6d1ede/packages/app/src/voice/transport-machine.ts#L3-L10)).
- **Answer candidates:** remove each well-formed candidate that is not UDP, not component 1 or 2, of an unknown type, a name or outside the route's scope. Reject the answer for a malformed candidate line, for no remaining candidate, or for more than 16.
- **Privacy:** send no audio before the local wake. Buffer the opening speech locally, within a bound, while the session connects, and deliver it after `session.started`. Keep transcripts in session memory only, and clear them on stop. Keep credentials in the parent process; the WebRTC child receives only the SDP answer. Diagnostics are numeric and off by default.

## Startup diagnostics

With diagnostics on (`jarvis diagnostics on`), every connection attempt reports numbers once: when its connection is released, or as soon as startup gives up, before any connection exists. Each report has an attempt number that grows with every attempt, and a client keeps only the newest one, so a late report from an older attempt never replaces it. Reports never hold response text, descriptions, addresses, session IDs, transcripts, error messages or keys.

| Field | Meaning |
| --- | --- |
| `attempt` | Attempt number since Jarvis started. |
| `stage` | The furthest startup step reached (table below). `0`: none. |
| `outcome` | How the attempt ended (table below). |
| `httpStatus` | The create-session response status. `0`: no response arrived. |
| `answerCandidates` / `answerCandidatesUsed` | ICE candidates in the answer, and how many of them the local peer received. |
| `closeAttempts` | `1` when the engine called close, otherwise `0`. Repeated calls share the same close and do not increase it. |
| `closeRequestsSent` | `session.close` messages handed to the local peer. This is not proof that the provider received them. |
| `closeConfirmations` | `1` when a valid provider `session.closed` was observed, otherwise `0`. A provider-initiated close also counts. |
| `closeAckWaitMs` | Milliseconds actually spent waiting for close acknowledgment, bounded to the one-second window. An immediate or synchronous acknowledgment reports `0`. |
| `closeTermination` | The observed close result, or the first observed condition that prevented confirmation (table below). |
| `peerFailures` | Local peer failure or exit notifications, including during close. |

The other fields are the session counters (frames, playback, interruptions, transcripts, delegations and errors). `mediaRevokeKills` and `mediaSentAfterRevoke` distinguish revocation outcomes. The numbers below are stable: a number keeps its meaning, and new codes take unused numbers. The single source is `packages/providers/src/attempt.ts`.

| Stage | Name | Reached when |
| --- | --- | --- |
| 1 | `credential` | The key for the exact destination was read. |
| 2 | `offer` | The local WebRTC peer created its offer. |
| 3 | `response` | The create-session request got an HTTP response. |
| 4 | `answer` | The answer passed every check and went to the local peer. |
| 5 | `channel` | The data channel opened. |
| 6 | `started` | The provider sent `session.started` for the created session. |

| Outcome | Name | Meaning | Provider failure shown |
| --- | --- | --- | --- |
| 1 | `started` | The session started. Later problems appear in the session counters. | — |
| 2 | `ended_before_start` | Stop, mute or the 15 s start limit ended it before `session.started`. | — |
| 10 | `credential_unavailable` | No usable key for this route, or no consent for it. | none (connection could not be opened) |
| 11 | `peer_failed` | The local WebRTC peer failed or exited: offer, answer, ICE or DTLS. | `transport` |
| 20 | `request_failed` | No HTTP response: network, TLS or a redirect. | `transport` |
| 21 | `http_rejected` | Status other than 200 or 201; see `httpStatus`. | 401/403 `authentication`, 402/429 `quota`, 5xx `transport`, other `unavailable` |
| 22 | `body_unreadable` | No body, a failed read, or not UTF-8. | `protocol` |
| 23 | `body_too_large` | The body is over 36 KiB. | `protocol` |
| 24 | `json_invalid` | The body is not JSON. | `protocol` |
| 25 | `metadata_invalid` | `session.id` is missing or not a visible-ASCII identifier of at most 128 characters. | `protocol` |
| 26 | `transport_invalid` | `transport.type` is not `webrtc`, or `transport.sdp` is not text. | `protocol` |
| 30 | `sdp_size` | The description is over 32 KiB. | `protocol` |
| 31 | `sdp_structure` | Not plain SDP: no `v=0` first, over 512 lines, or a line with other characters. | `protocol` |
| 32 | `sdp_media` | Not exactly one audio section followed by one data-channel section. | `protocol` |
| 33 | `sdp_fingerprint` | No SHA-256 DTLS fingerprint, or a malformed one. | `protocol` |
| 34 | `sdp_codec` | No Opus 48 kHz stereo payload in the audio section. | `protocol` |
| 35 | `sdp_candidate_malformed` | A candidate line breaks the candidate grammar. | `protocol` |
| 36 | `sdp_no_usable_candidate` | No public UDP candidate is left. | `protocol` |
| 37 | `sdp_too_many_candidates` | More than 16 usable candidates. | `protocol` |
| 40 | `start_event_invalid` | Before start: a malformed event, or any event other than `session.started`. | `protocol` |
| 41 | `start_identity_mismatch` | `session.started` named a different session from the answer. | `protocol` |
| 42 | `start_provider_error` | The provider sent `error` before start. | the fatal code's failure, else `unavailable` |
| 43 | `start_provider_closed` | The provider sent `session.closed` before start. | — (provider closed) |

| Close termination | Name | Meaning |
| --- | --- | --- |
| 0 | `not_requested` | No close result was observed, usually because startup was abandoned before close. Check `closeAttempts` and `outcome`. |
| 1 | `provider_confirmed` | A valid `session.closed` was observed. `closeRequestsSent` distinguishes locally requested from provider-initiated closure. |
| 2 | `media_revoke_killed` | Media revocation did not complete within its local bound, so the peer was killed before a close request. |
| 3 | `not_active` | The session had not started; `outcome` gives the startup result. |
| 4 | `channel_unavailable` | The data channel was not open. |
| 5 | `local_abort` | The caller aborted before or during the acknowledgment wait. Local cleanup still runs. |
| 6 | `acknowledge_timeout` | The one-second acknowledgment deadline elapsed without a valid `session.closed`. |
| 7 | `peer_failed` | The local peer failed or exited. This can accompany `mediaRevokeKills`. |
| 8 | `provider_fatal` | A fatal provider error was observed. It is not a close acknowledgment. |
| 9 | `provider_event_invalid` | A malformed provider event was observed while closing. It is not a close acknowledgment. |
| 10 | `local_release` | Local peer release completed without a more specific observed result. |

`closeConfirmations=1` is the only provider confirmation. Every other close state describes local observations, not provider-side release, delivery or billing. Local peer exit and cleanup are not provider acknowledgment. A failed or delayed media revoke takes priority over the close handshake because privacy bounds cannot be extended.

To obtain these numbers, enable `jarvis diagnostics on`, start Jarvis again, complete or stop a conversation, then run `jarvis diagnostics` before quitting. The provider section contains only the latest attempt's numeric fields. No transcript, session identifier, endpoint, key or provider payload is shown or retained for this report. An earlier failed attempt cannot replace a later successful attempt; the monotonically increasing `attempt` field identifies the newer report.

## Startup failure on the hosted route, 14 December 2026

**Symptom.** Both hosted models ended every attempt before the conversation: "the provider reported a failure (the provider's messages could not be read)", no provider counters, 140 frames captured and 130 dropped, nothing played. The provider counters were empty because they were reported only when the engine closed a connection it had received. A failure while creating the session rejected before any connection existed, so it reported nothing.

**Offline reproduction.** A local WebRTC peer stood in for the provider, with synthetic signaling. The stand-in peer's own answer was accepted, the session started and audio flowed both ways. The same answer with one extra valid candidate — a TCP `tcptype active` candidate or an mDNS `.local` host candidate — ended exactly like the report: `provider_failed`/`protocol`, no provider counters and nothing played. The answer check rejected the whole answer for any candidate outside policy. The Python driver, the only route with live evidence, removed such candidates and connected with the rest. Ten synthetic variants then gave the same accept or reject result in both checks.

**Change.** A well-formed candidate that Jarvis never uses is removed before the peer sees the answer. That covers a transport other than UDP, a component other than 1 or 2, an unknown type, a name instead of an IP literal, or an address outside the route's scope. The peer still never receives a private, loopback, link-local, multicast, reserved or named address. A malformed candidate line still rejects the whole answer, as do the other checks. At least one public UDP candidate must remain, and at most 16. The SHA-256 fingerprint's hash name is now matched without regard to case, as RFC 8122 requires; the value check is unchanged.

**Not known.** Whether the hosted answer contains such a candidate is **unverified**: no live answer was inspected. Other possible causes that offline evidence cannot settle are a missing or different `session.id`, a body over 36 KiB, and SDP lines with characters outside visible ASCII. Each one has its own outcome above, so one user-run attempt with diagnostics on names the step that fails.

## Offline replay

Each round ran a disposable TypeScript replay with `node --experimental-strip-types` on Node 22.22.3. The replays live outside Git and use synthetic provider events plus synthetic local activity signals on a virtual clock.

- **Round 1:** 33 cases, all matching after two fixes. An independent review then found three gaps the cases did not cover:
  - The duplicate-ID set evicted old entries, so a replayed call ran twice.
  - Idle closed the session on a transcript gap while playback continued.
  - Contradictory error IDs were silently resolved to one command.
- **Repair round:** 59 cases, all matching: the round-1 journeys, the review's counterexamples and new cases for each rule above. Decoding cost about 0.5 µs per event.
  - Eight deliberate breakages were each caught by at least one case: an evicting ledger, idle ignoring playback and work, idle ignoring playback alone, the first error ID winning, a re-armable maximum, an oldest-delegation guess, skipped text cleanup and events accepted before start.
  - The review's own fixture, whose calls and completion name different response IDs, now fails closed as a response conflict. It does not run twice.

What the replay demonstrates is limited to the following:

- The proposed rules are consistent with each other.
- No call runs twice, before start or after stop, or on ambiguous or conflicting identity.
- Each speaker's text keeps its order.
- Idle waits for synthetic playback, capture, interaction and work.
- The maximum is unconditional.
- Cleanup steps run in the stated order on a modeled session.

It does not show:

- Real provider event shapes.
- That a real capture device or player stops.
- That a real peer closes within its deadline.
- That audio stops being audible.
- That V1's activity signals are accurate.

It is not a certification of an engine that does not exist yet.

## Remaining live checks

Each needs separate authorization and a cost ceiling. Use synthetic clips only.

1. Node with `@roamhq/wrtc` against the OpenCode route: 201, `session.started`, Opus in both directions, a transcript, then `session.close` → `session.closed`. Record usage and the bill against the ceiling.
2. Real error payloads for a rejected command and a fatal error: which correlation field is used, and whether fields ever disagree. Also whether nested events always carry a response ID and `delegation_id`.
3. Whether OpenCode honors `allowed_server_events`, and whether mute and usage events arrive.
4. Client delegation: does `session.delegation.created` arrive for a harmless request with no tools, and does the commentary reply become audible?
5. Responses delegation only after reasoning consent and a backend budget: a harmless function call, its output, the audible answer, and the token bill.
6. Interruption: time from speech onset to provider silence, and that no stale audio plays after a local flush.
7. Session duration limit and its `expired` close.
8. Security review of `@roamhq/wrtc` libwebrtc M106 and an inventory of its license notices.
9. In V1: real capture-activity and playback-state signals, release of capture and playback on stop, and peer-close timing.
10. One user-run attempt on the hosted route with diagnostics on after the 14 December repair: the `stage`, `outcome`, `httpStatus` and answer candidate counts it reports. See [the CLI guide](../typescript-cli.md#retry-after-a-startup-failure).
