# Local connector routes

Checked 19 December 2026 against isolated loopback HTTP peers and a disposable file root.
Connectors are disabled by default and never contact real mail, calendar, browser or file
services. No live account support is claimed.

## Contract

- `jarvis connectors` opens a private-terminal menu and waits boundedly for a verified unlocked
  desktop observer. It holds profile ownership for the visit. Every sensitive action revalidates
  current desktop lock, fresh enabled configuration/consent and its exact preview at the moment of
  use; a lock or endpoint/consent change aborts without effect.
- HTTP connectors require an explicit `http://127.0.0.1:<port>/...` base URL and separate
  enablement; files require an absolute normalized scoped root and separate enablement.
  Configuration and the content-free journal stay owner-only. HTTP replies use bounded streaming
  reads and strict positive typed receipts (`ok: true`, non-empty bounded identity, required
  fields); malformed, oversized, missing-field or missing-`events` replies never become success.
- **Mail:** preparing a draft shows the exact destination, recipient, subject and body, confirms,
  saves the idempotency identity to the journal before the peer call, and records the returned
  draft id/version plus a content digest. Sending requires a separate exact preview and
  confirmation, rechecks that the prepared draft, endpoint, content and version are still the
  approved ones, and revalidates lock/consent. A changed endpoint or draft invalidates the local
  draft. A valid send receipt must include its sent id; a missing/malformed receipt or lost
  acknowledgement remains recorded as `unknown` and is never retried automatically.
- **Calendar:** start/end wall times plus IANA zone are converted to UTC. The peer's conflict reply
  must be a typed `events` array; a missing or malformed list fails closed without creation.
  Conflicts refuse creation. Creation uses an exact preview, fresh confirmation, pre-effect
  journal identity and typed event id; malformed or uncertain outcomes stay `unknown`.
- **Browser:** reads only a URL on the configured peer origin, shows an exact URL preview and
  confirmation, bounds response size/lines, validates the typed reply and displays page text
  privately as untrusted text.
- **Files:** paths are relative, normalized component lists; all parent components are opened and
  verified as real directories beneath the root (no symlink), including after confirmation. Reads
  and atomic writes refuse symlinks, nonregular targets, path/parent/target changes after
  confirmation, oversized content and unrelated overwrite (a target must still be absent or the
  same unchanged inode/metadata). Writes use an owner-only exclusive temporary file in the pinned
  parent and atomic rename.
- **Journal and reconcile:** the journal is strictly loaded; unreadable or invalid content is
  preserved and blocks new effects. The journal is a bounded list that never drops `unknown`
  entries; when full of unresolved entries, new effects are refused. Identity is persisted before
  every peer effect and a response is never called saved/succeeded without a valid receipt and a
  successful journal update. Reconciliation asks only the original approved destination recorded
  on that entry (never a changed current endpoint), with exact preview/confirmation and lock
  revalidation; malformed status replies or missing identity leave the entry `unknown`. Nothing is
  resent. Journal records carry no body, subject, recipient or file content.

## Verification

Use disposable loopback HTTP peers and a disposable private file root. Prepare
`profile.json.connectors.json` with loopback endpoints and a private root, then run
`jarvis connectors` in a private terminal with a synthetic unlocked/observer lock source or real
observer. Exercise a normal draft/send with a deliberately dropped acknowledgement, reconcile
after changing the configured endpoint and verify only the original recorded destination receives
the status request; a malformed draft/send/calendar/browser/status reply must leave unknown state
without resend; calendar missing-`events` and conflict replies must refuse creation; a lock change
at confirmation must refuse a file write; and relative paths with a symlinked parent, symlinked
target, directory target or `..` must be refused.

The fresh synthetic checkpoint verified 4 draft attempts, 2 send attempts (one lost ack plus one
malformed receipt, one simulated send each, zero resent), reconcile against the recorded original
endpoint with zero status requests to the changed endpoint, malformed calendar/browser replies,
conflict refusal then one create, scoped write/read, locked-confirmation refusal and symlink/
directory/traversal refusals.
- **NOT VERIFIED:** real Gmail/calendar/browser accounts, OAuth scopes, TLS remote origins,
  production rate limits, server-side idempotency guarantees and real file-system edge cases
  beyond the disposable root.
