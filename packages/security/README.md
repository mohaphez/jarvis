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
