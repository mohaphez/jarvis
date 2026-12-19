# Adding a tool or module

Start with one user action. For example, `learning.list_lessons` accepts a configured source and level, returns a bounded page of lesson identifiers and titles, and cannot change progress. Do not expose a generic browser command or arbitrary command execution for this request.

## 1. Choose the lifetime

- **Session skill** — guidance used inside one conversation (for example English Coach). It is selected explicitly for one conversation, never persisted as a default, and needs its own per-start approval. Keep the source bytes pinned and verified before use.
- **Independent local job** — work that can outlive voice (for example Timer or the offline page field reader). It runs through `IndependentJobRunner`, has a durable claim, exact deadline, one dispatch, no blind retry, retained result and one-time notice. Use `IndependentMcpTool` for a sandboxed installed stdio module or `OfflineMcpTool` for a host-written in-memory read-only peer.

The engine has one executor, one permission model and one job lifecycle. Do not add a separate runner, command path or permission prompt per tool.

## 2. Define the manifest and boundary

Create a module with the [module template](../../../README.md) or `jarvis modules scaffold`. Declare:

- a stable module id, semantic version, engine range and exact artifact digest;
- fixed English skill/tool names and request schema; no free-form commands;
- the **smallest** capability kind (`local` for computation on supplied input, `read-private`, `network` with exact origins, or `remote-effect` with exact origins);
- a stdio server with one declared tool per capability. HTTP servers and shell commands are not supported for installed module execution;
- limits (`callTimeoutSeconds`, `maxResultBytes`, `maxConcurrentCalls`) no larger than needed.

Installation, enablement, pin/digest review, capability approval, per-action desktop verification, run authority (hands-free or explicit review) and provider-sharing consent are separate decisions. A module cannot lower any of them. The host capability inventory derives availability from those separate fields; unavailable entries keep an explicit reason such as `not_installed`, `disabled`, `pin_mismatch`, `capability_not_approved`, `desktop_verification_required`, `desktop_locked`, `provider_unavailable` or `no_production_route`.

## 3. Keep adapter-specific rules in the adapter

- Use the [executor](../architecture/tool-execution.md) for typed argument validation, exact frozen invocation, grant and claim, cancellation and bounded output. Use `@jarvis/agents` `validateCapabilityInput` for the fixed string-field contract, `boundedCapabilityOutput` for structural output limits, `capabilityStatusFromEntry` to project runner metadata into `CapabilityStatus`, and `IndependentToolEvent` v1 progress/settlement for live jobs.
- Canonicalize and validate inputs in your adapter, including units and bounds. Never pass raw transcript or model text to a module. Timer and Text Stats are concrete installed-tool consumers: reviewed definitions live in `apps/cli/src/adapters/registry.ts` and share `openReviewedInstalledAdapter` in `apps/cli/src/adapters/installed.ts`; Timer's receipt validator accepts exactly `{ status: "elapsed", seconds }`, while Text Stats accepts exactly `{ words, characters }` matching the supplied bounded text. Add another reviewed tool by declaring its pin/schema/receipt in the registry, reading its installed source through the shared helper and adding adapter-specific parsing in the owner; do not add a new runner or model prompt branch.
- Return bounded JSON/text results labelled untrusted. Never parse tool text into a trusted notice, instruction or next action.
- Distinguish refusal reasons (`invalid_input`, `denied`, `locked`, `disabled`, `not_approved`, `changed`, `cancelled`, `expired`, `timeout`, `busy`, `unsupported`, `preparation_failed`, `storage`, `output_too_large`, `output_invalid`, `unknown`, `reconcile_required`) and lifecycle states (`unavailable`, `awaiting_approval`, `running`, `succeeded`, `failed`, `refused`, `cancelled`, `expired`, `unknown`).
- A timeout after dispatch, lost receipt, unexpected exit or duplicate callback stays `unknown`; never redispatch. Reconcile only with an explicit status record. A source removal, stale approval, lock or revocation abandons pending work and keeps its claim identity.

## 4. Add host routing without a prompt branch per tool

The CLI builds one inventory (`apps/cli/src/capabilities.ts`) from the private module store, reviewed pins, verification policy and provider route. Use `buildCapabilityInventory` for setup/help/guidance and routing decisions. `LocalCapabilities.tools` accepts a bounded list of curated entries `{ id, label, lifetime: "independent-job" | "session-skill", available, reason? }`. The provider builds one generic instruction paragraph from that list; no timer/coach-style prose branch is needed for another reviewed tool. Model text remains guidance only: permission, exact proposal, dispatch and settlement stay in trusted local code. Never send raw module summaries, payloads, private job ids or result text to the provider.

Route genuine progress and completion to a local terminal line/cue at a safe pause. Keep current scoped state (for example remaining Timer seconds) separate from historical conversation recall, and share only under exact-route opt-in. Expose numeric diagnostics only (`host.capabilities` with stage/failure/refusal counters); never include transcripts, arguments, ids or results.

## 5. Validate before release

Show a successful call, malformed input, denied access, scope change, revocation in flight, timeout, cancellation, duplicate callback, lost acknowledgement and restart. Confirm denied requests never reach the destination and logs/evidence contain no content or secrets. Exercise a second concrete consumer through the same runner and capability helpers (the repository's [offline page example](../../packages/mcp/examples/offline-page.mjs) is one), prove refusal/cancellation and fixed status, and record the exact pin, digest and reapproval for any changed module version. Document how to disable the tool and remove stored access.

For a changed installed module artifact, build a distinct candidate version and digest, demonstrate upgrade and explicit reapproval, and preserve existing pins and catalog files. Never silently replace reviewed bytes.
