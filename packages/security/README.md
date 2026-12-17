# @jarvis/security

Local authority for provider consent, operating-system credentials, profile ownership and
same-user control. Consent is deny-by-default and binds the exact provider, endpoint
environment, model and role. No microphone or wake permission creates hosted consent.

## Connection consent

`ConsentPrompt.askConnection` returns `once`, `process`, `always` or `false`:

- `once` covers one session and is cleared by `ConsentPolicy.endSession`, including a failed
  start. `ConversationHost` calls this when the engine invalidates the session.
- `process` remains until runtime revocation or process exit. The existing public
  `ConsentPolicy.grant(destination)` keeps this lifetime.
- `always` is accepted only for the voice role. The trusted caller must save the exact
  destination in the separate owner-only permissions file before returning this answer, then
  load it through the policy's `saved` constructor option on a later run. The policy itself
  performs no file I/O.

Lock and abort deny pending and new requests. Revocation removes every runtime lifetime for
the exact destination and aborts its open prompt; emergency revocation clears all runtime
consent. Removing the persistent choice is a separate locked settings operation. Credential
readers still recheck `covers` before and after key lookup, so a later answer, changed route or
revoked grant cannot release a key.

## Independent writer ownership

`claimIndependentWriter(ownership, profilePath)` accepts only a live ownership object returned
by `acquireProfileOwnership` for that exact normalized profile path. It returns one revocable
lease, or `null` for a copied/forged/released owner, another profile or an existing writer.
Its signal aborts before owner release begins. `release()` drains the application lock only
after the writer releases its lease, so a pending checkpoint rename cannot overwrite a new
owner's state. With no writer, normal startup and release keep the existing behavior.

The [independent runner](../agents/README.md#independent-local-jobs) drains its serialized
writes and releases its lease in `stop`. Stop it before releasing the application owner.
Neither a lease nor a checkpoint grants job permission. The host still needs exact local
approval and must stop independent work on lock, revocation, emergency stop or shutdown.
Voice sleep does not release the application owner or this separately approved work.

All processes must use the same private runtime root and normalized profile spelling for the
Linux ownership lock. Alternate runtime roots do not share that kernel lock; this library
does not claim cross-root or cross-platform coordination. Independent checkpoint opening and
replacement reject directory aliases, including links before missing nested paths; ordinary
owner and profile handling preserve their existing path rules. Synthetic contention, forged-owner,
writer-drain and separate-profile checks are recorded in the
[background work milestone](../../docs/milestones/background-work.md).

## Independent local tool binding

`ToolExecutor.bindIndependentTool({ manifest, engineVersion?, tool, dispatch })` is the only
way a tool call can run as separately approved work after a session. The trusted host
supplies the decoded manifest it already holds, a `{ module, server, tool }` reference and
its one local implementation. The executor binds the tool only when all of these hold:

- `parseModuleManifest` accepts the manifest.
- `checkEngineCompatibility` accepts it for `engineVersion`, by default this SDK's engine.
- It declares the tool on a `stdio` server under a capability of kind `local`.
- The current registration matches it exactly: module version, capability, local target, and
  limits no higher than the manifest requests.

`read-private`, `network` and `remote-effect` tools are refused (`not_local`) even with a
local target. Local transport alone is never enough. A tool can have one live binding
(`busy`), and the executor holds at most 16.

With one argument, `bindIndependentTool` uses an existing registration. A host enabling a
new tool can pass its `ToolRegistration` as the second argument. The executor checks the
same declaration and limits, then adds the registration and binding together. An existing
key or full binding table returns `busy`. An invalid registration, a different tool key or
a full registry returns `registration_refused`. A refusal leaves both tables unchanged.

The public binding exposes only its frozen `definition` and `close()`. It has no grant or
execution methods. Pass that exact binding to `IndependentJobRunner.open({ tool, ... })`.
Only one live runner can attach, and copying the definition does not copy the binding.
The runner freezes the validated arguments before approval. It uses the matching proposal
once, after approval and a durable claim. Dispatch shares this executor's argument
validation, the module's `maxConcurrentCalls` slots with session operations, the call timeout
and the result bound. When the module is full, the call is refused `busy` and nothing is
queued. A proposal used once, for another job, from another handle or after a lock is refused.

`endSession` and grant revocation do not affect independent work. Lock and emergency stop
abort its in-flight calls and void earlier proposals. `removeModule`, any later `register` of
the tool (even an identical one), emergency stop and `binding.close()` retire the binding;
the host binds again to continue. The executor keeps no unknown independent outcomes: the
runner's durable records own them, so there is one recovery authority. Usage and the full
state machine are in the
[agents guide](../agents/README.md#executor-backed-local-tool).
