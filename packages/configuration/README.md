# @jarvis/configuration

Validated profiles, permission choices and input preferences. Public pure contracts come from
the package root; Node private-file operations come from `@jarvis/configuration/files`.

The CLI uses `readPreferenceFile` and `writePreferenceFile` for owner-only verification
and conversation settings beside the profile (16 KiB each). The shared `voiceDestination`
schema validates exact voice consent. `conversationDatabasePath` prepares a private
directory and owner-only SQLite file under the profile lease.

## Independent job checkpoint files

`independentCheckpointPath(profilePath)` derives the fixed sibling
`<profile filename>.independent-jobs.json`. `readIndependentCheckpoint(profilePath)` reads at
most `INDEPENDENT_CHECKPOINT_MAX_BYTES` (256 KiB), validates owner-only regular files, trusted
directories and UTF-8, and distinguishes missing (`text: null`) from failure.
`writeIndependentCheckpoint(profilePath, text)` applies the same byte and existing-file trust
checks, writes a private temporary file, fsyncs, renames and syncs the directory.

These narrow helpers accept a normalized profile path, never a request-selected checkpoint
destination. They do not grant authority or validate the agents schema. The
[independent runner](../agents/README.md#independent-local-jobs) owns schema validation and
serializes access under an authentic profile writer lease from
[@jarvis/security](../security/README.md). Never call these helpers from an audio event or
without the profile owner's writer. Any write failure can follow a completed rename; stop
using the stale snapshot and reopen under ownership instead of retrying it.

Independent checkpoint I/O refuses directory symlinks in every existing ancestor before a
missing leaf or nested directory. This keeps the spelling used by the owner lock equal to
the physical checkpoint destination. The ordinary profile, permission and input-preference
helpers retain their existing trusted-link behavior.

Missing files do not create storage on ordinary startup. Inputs, grants, credentials and
session content never enter this checkpoint through the runner. See the
[retention policy](../../docs/security/privacy-and-retention.md) and
[background work record](../../docs/milestones/background-work.md) for opt-in requirements,
synthetic evidence and unsupported delivery/reconciliation.
