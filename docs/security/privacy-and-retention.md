# Data lifecycle

| Data | Default | User control |
| --- | --- | --- |
| Standby frames | Volatile bounded local detector buffer, no pre-wake upload | Mute releases capture and discards buffered frames. |
| Active audio and turn text | Session memory only; send approved input only to the selected provider | Sleep closes streams and clears buffers. No local recording. |
| Conversation archive | Off by default. When enabled, save local unencrypted session text, titles, categories, timestamps, route, thread links and spoken Timer events until deletion. | `jarvis conversations` manages saving, per-session deletion and separate spoken recall consent for one voice destination. |
| Preferences and summaries | Off until enabled, private user directory outside Git | Inspect, correct, export or forget by record or collection. |
| Search index and caches | Derived locally, same access restrictions as notes | Invalidate deleted entries before the next retrieval and rebuild safely. |
| Credentials | OS credential store only | Revoke with issuer and clear local reference. No plaintext fallback. |
| Audit | Local event type, opaque operation ID, outcome and time only | Set a finite retention period before enabling persistence. No personal payloads. |

Spoken recall shares a bounded previous exchange at connection and a matching excerpt for
a requested lookup. Both can include earlier lesson text and local Timer outcomes. The
owner-only SQLite archive and full-text index are separate from reviewed notes. Turning
saving off also turns sharing off. It leaves local history available for inspection or deletion.

Separate live Timer consent in `jarvis conversations` allows a current-run state and,
while running, estimated seconds remaining at connection and during read-only lookups.
This requires the matching spoken recall destination. Turning off saving or recall clears
the choice. No job IDs, tool results or history records are included in this status.

The independent `--hands-free --timer-reconnect` opt-in sends fixed start, cancellation
and completion messages to the selected voice model even when saving is off. These
messages contain no timer title, ID or module output. Completion can start a billed
session with fresh microphone capture. The wake buffer stays local. Normal conversation
and archive settings apply to the new call, including any names spoken aloud.
The option expires at exit and writes no saved permission.

Private mode bypasses persistent memory reads and writes, including pending summary jobs. It does not make cloud conversation offline. Show the provider and relevant data policy before consent. Changing providers requires a fresh decision; do not copy previous history automatically.

Restrict local directories and files to their owner. Explain that readable Markdown is not encrypted by the application. Warn about synced folders, backups and external editors. Local deletion cannot promise erasure from independent backups or third-party systems. Diagnostics and telemetry stay off by default. Use synthetic evidence for public reports.
