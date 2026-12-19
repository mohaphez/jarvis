# Adding a tool or module

Start with one user action. For example, `learning.list_lessons` accepts a configured source and level, returns a bounded page of lesson identifiers and titles, and cannot change progress. Do not expose a generic browser command or arbitrary command execution for this request.

## 1. Choose the lifetime

- **Session skill** — guidance used inside one conversation (for example English Coach). It is selected explicitly for one conversation, never persisted as a default, and needs its own per-start approval. Keep the source bytes pinned and verified before use.
- **Local module service** — stateful or multi-action work that can outlive voice while Jarvis remains open (for example Timer 0.3.0 or Text Stats 0.2.0). The module owns authoritative state and emits bounded events; use the versioned `jarvis.local-actions/1` contract and `LocalActionsSession` from `@jarvis/mcp` with `ReviewedModuleBroker` in the CLI. Timer is the first implementation and Text Stats the second consumer; standalone module use (if offered) needs separate state and transport.
- **Independent local job** — one-shot work through `IndependentJobRunner` with a durable claim, exact deadline, one dispatch, no blind retry, retained result and one-time notice. Use `IndependentMcpTool` for a sandboxed installed stdio module or `OfflineMcpTool` for a host-written in-memory read-only peer. Legacy job adapters and history stay available; new local-actions modules do not write into legacy job history.

The engine has one permission model and one reviewed broker/client path per module contract. Do not add a separate runner, command path, scheduler or permission prompt per tool.

## 2. Define the manifest and boundary

Create a module with the [module template](../../../README.md) or `jarvis modules scaffold`. Declare:

- a stable module id, semantic version, engine range and exact artifact digest;
- fixed English skill/tool names and request schema; no free-form commands;
- the **smallest** capability kind (`local` for computation on supplied input, `read-private`, `network` with exact origins, or `remote-effect` with exact origins);
- a stdio server with fixed declared tools for its local capability. HTTP servers, public listeners and shell commands are not supported for installed module execution;
- limits (`callTimeoutSeconds`, `maxResultBytes`, `maxConcurrentCalls`) no larger than needed;
- for a local module service, every declared tool input schema must require the exact contract marker `"contract": "jarvis.local-actions/1"` (enum with that single value). The server's initialize result advertises experimental `jarvis.local-actions/1`, actions return bounded structured receipts with module/version/action/accepted/state, and any notification is `notifications/jarvis.local-actions/1.event` with a bounded event envelope. The manifest's complete action set is reviewed through one aggregate fingerprint. Initialization/protocol details are in `modules/timer/README.md` and `modules/text-stats/README.md`.

Installation, enablement, pin/digest review, capability approval, per-action desktop verification, run authority (hands-free or explicit review) and provider-sharing consent are separate decisions. A module cannot lower any of them. The host capability inventory derives availability from those separate fields; unavailable entries keep an explicit reason such as `not_installed`, `disabled`, `pin_mismatch`, `capability_not_approved`, `desktop_verification_required`, `desktop_locked`, `provider_unavailable` or `no_production_route`.

## 3. Keep adapter-specific rules in the adapter

- Use the [executor](../architecture/tool-execution.md) for typed argument validation, exact frozen invocation, grant and claim, cancellation and bounded output. Use `@jarvis/agents` `validateCapabilityInput` for the fixed string-field contract, `boundedCapabilityOutput` for structural output limits, `capabilityStatusFromEntry` to project runner metadata into `CapabilityStatus`, and `IndependentToolEvent` v1 progress/settlement for live jobs.
- Canonicalize and validate inputs in your adapter, including units and bounds. Never pass raw transcript or model text to a module. Timer's reviewed pin lives in `apps/cli/src/timer/source.ts`; Text Stats' reviewed pin lives in `apps/cli/src/adapters/registry.ts`. Both use `ReviewedModuleBroker` (`apps/cli/src/modules/broker.ts`) and `openLocalActionsSession` (`packages/mcp/src/local-actions.ts`) with strict action schema validation, receipt/event parsing and a private work directory; Timer's structured intent data lives in `apps/cli/src/timer/{proposal,intent,status}.ts`. Add another local module by declaring its exact pin/actions/fingerprint, validating its receipts/events and adding host-specific structured parsing; do not add a new broker, scheduler or model prompt branch per tool.
- Return bounded JSON/text results labelled untrusted. Never parse tool text into a trusted notice, instruction or next action.
- Distinguish refusal reasons (`invalid_input`, `denied`, `locked`, `disabled`, `not_approved`, `changed`, `cancelled`, `expired`, `timeout`, `busy`, `unsupported`, `preparation_failed`, `storage`, `output_too_large`, `output_invalid`, `unknown`, `reconcile_required`) and lifecycle states (`unavailable`, `awaiting_approval`, `running`, `succeeded`, `failed`, `refused`, `cancelled`, `expired`, `unknown`).
- A timeout after dispatch, lost receipt, unexpected exit or duplicate callback stays `unknown`; never redispatch. Reconcile with the module's explicit status/list/events actions (idempotency keys and event correlation) and report uncertainty if it cannot confirm. A source removal, stale approval, lock or revocation closes the broker/sandbox; for stateful modules the host cancels only its own pending work and never touches standalone state. A duplicate/reordered event is ignored by event ID; terminal events are acknowledged only after one local cue attempt or honest failure.

## 4. Add host routing without a prompt branch per tool

The CLI builds one inventory (`apps/cli/src/capabilities.ts`) from the private module store, reviewed pins, verification policy and provider route. Use `buildCapabilityInventory` for setup/help/guidance and routing decisions. `LocalCapabilities.tools` accepts a bounded list of curated entries `{ id, label, lifetime: "independent-job" | "session-skill", available, reason? }`. The provider builds one generic instruction paragraph from that list; no timer/coach-style prose branch is needed for another reviewed tool. Model text remains guidance only: permission, exact proposal, dispatch and settlement stay in trusted local code. Never send raw module summaries, payloads, private job ids or result text to the provider.

Route genuine progress and completion to a local terminal line/cue at a safe pause. Keep current scoped state (for example remaining Timer seconds) separate from historical conversation recall, and share only under exact-route opt-in. Expose numeric diagnostics only (`host.capabilities` with stage/failure/refusal counters); never include transcripts, arguments, ids or results.

## 5. Validate before release

Show a successful call, malformed input, denied access, scope change, revocation in flight, timeout, cancellation, duplicate callback, lost acknowledgement and restart. Confirm denied requests never reach the destination and logs/evidence contain no content or secrets. Exercise a second concrete consumer through the same runner and capability helpers (the repository's [offline page example](../../packages/mcp/examples/offline-page.mjs) is one), prove refusal/cancellation and fixed status, and record the exact pin, digest and reapproval for any changed module version. Document how to disable the tool and remove stored access.

For a changed installed module artifact, build a distinct candidate version and digest, demonstrate upgrade/denial/rollback with explicit reapproval, and preserve existing pins and catalog files. Never silently replace reviewed bytes. Also verify the real sandbox work-directory boundary, that standalone state is separate from host-owned state, and that a premature provider assistant success/status is not presented in place of the trusted module result or local cue (for example through the provider `suppressAssistant` gate and `LocalCapabilities`).

See the [local module service feature record](../milestones/local-module-service.md) for the current concrete implementation, verification matrix and limitations.
