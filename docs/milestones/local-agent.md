# Local agent delegation

Checked 19 December 2026 with synthetic local peers. This feature is an explicit, disabled-by-default
loopback route for one bounded delegated task. It is not a cloud agent connector and makes no live
provider, account or paid-model claim.

## Contract

- `jarvis agent` opens a private-terminal menu. Nothing is configured or enabled by default. The
  loopback endpoint must be `http://127.0.0.1:<port>/...`; a model id, absolute normalized
  workspace, 1–16 unique lowercase operation ids, max calls (1–8), max output bytes (1–4096) and
  timeout (1–60 s) are shown and saved disabled. Enabling is a separate explicit consent screen.
- The destination is `local-agent / loopback / <model>` with role `reasoning`, never the voice
  role. `modelJob` remains the single validator for destination, consent, budget charge, bounded
  instruction/context and scope. The local worker sends one POST to the configured loopback URL
  with bounded response reading, redirects refused and cancellation aborted through the fetch
  signal.
- While Jarvis runs, `agent <objective>` and `agent follow <objective>` create one independent job
  through `IndependentJobRunner` with the same durable claim, exact intent and one-dispatch rule as
  installed tools. Each objective is shown in a fresh positive-word/code confirmation with agent,
  endpoint, workspace, operations, remaining budget and limits. `agent follow` includes the last
  untrusted result as bounded context. `agent status` exposes the current stage; `agent result`
  shows the last bounded result privately as untrusted text; `agent cancel` requests cancellation
  and aborts an in-flight HTTP call. A cancelled dispatched job stays unknown and blocks blind
  replay for the same adapter until explicitly reconciled; nothing retries automatically.
- Results are not spoken or sent to another model. They are retained only in the profile's local
  independent-job history (`jobs read`) and bounded in memory.

## Verification

Configure `jarvis agent` in a private terminal against a disposable local loopback HTTP peer,
enable that exact endpoint, then run Jarvis in another private terminal. Exercise two approved
`agent <objective>` tasks including an `agent follow <objective>` with bounded previous result,
one task refused by the call budget with zero extra HTTP requests, `agent status`/`agent result`,
and `agent cancel` during an in-flight request with the peer observing an aborted connection.
Diagnostics are numeric (`agentRequests`, `agentDispatches`, `agentSettled`, `agentFailures`,
`agentRefusals`, `agentCancellations`).
- **NOT VERIFIED:** real paid agents, non-loopback endpoints, account credentials, external
  side-effect policy and physical voice control of agent selection. The existing `scopeAllows`
  lexical helper must still be enforced by any real external worker.
