# Data lifecycle

In the Linux preview, active audio goes to the consented voice provider, which also supplies the input transcript. Provider retention is unverified. If you enable English Coach and opt into session context, Jarvis keeps one bounded prior utterance in memory for the active session and clears it on session end. The Coach check runs locally. Recipes and their enablement settings persist in the private profile. Session context and job results stay out of that profile. [English Coach and local skills](../development/skills.md#try-english-coach)

The table also describes planned retention rules for memory and audit features.

| Data | Default | User control |
| --- | --- | --- |
| Standby frames | Volatile bounded local detector buffer, no pre-wake upload | Mute releases capture and discards buffered frames. |
| Active audio and turn text | Session memory only; send approved input only to the selected provider | Sleep closes streams and clears buffers. No local recording. |
| Preferences and summaries | Off until enabled, private user directory outside Git | Inspect, correct, export or forget by record or collection. |
| Search index and caches | Derived locally, same access restrictions as notes | Invalidate deleted entries before the next retrieval and rebuild safely. |
| Credentials | OS credential store only | Revoke with issuer and clear local reference. No plaintext fallback. |
| Audit | Local event type, opaque operation ID, outcome and time only | Set a finite retention period before enabling persistence. No personal payloads. |

Private mode bypasses persistent memory reads and writes, including pending summary jobs. It does not make cloud conversation offline. Show the provider and relevant data policy before consent. Changing providers requires a fresh decision; do not copy previous history automatically.

Restrict local directories and files to their owner. Explain that readable Markdown is not encrypted by the application. Warn about synced folders, backups and external editors. Local deletion cannot promise erasure from independent backups or third-party systems. Diagnostics and telemetry stay off by default. Use synthetic evidence for public reports.
