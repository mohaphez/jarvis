# Permission model

All entry points use the same local authorization decision. A tool declaration describes what it needs. It cannot grant itself access.

| Request | Maximum permission |
| --- | --- |
| Offline lesson with supplied words | Local operation under the current session rules |
| Open an approved learning origin | Remember a narrow low-risk choice, revocable in settings |
| Read a selected account's learning progress | Explicit local approval once or for this session |
| Share selected private fields with a cloud model | Separate destination and field approval unless already covered by explicit consent |
| Send, delete, purchase or change remote state | One trusted local confirmation of the exact effect, with OS reauthentication where required |
| Reveal credentials, arbitrary shell or unsupported operation | Deny |

`jarvis run --hands-free` is explicit local authorization for this process only. Anyone
within microphone range can trigger enabled voice actions. Desktop verification defaults
off for spoken Timer and on for spoken Coach. The private module manager binds owner
overrides to a package digest and optionally an action. Action settings take precedence.
Invalid preferences require verification. When verification is off, a failed observer
cannot establish new locks. An observed lock withdraws authority until verified unlock. A fresh completed speech turn selects a bounded duration for the pinned, enabled,
capability-approved local Timer (including discovery, one countdown, private result and
local alerts), or one new session with the pinned, enabled English Coach on the selected
voice destination. Recheck the installation and current authority for each request. Keep
microphone, hosted consent, usage limits and lock withdrawal separate. Quit to revoke.
This never covers typed requests, delegated calls, arbitrary modules, history, memory or
remote changes. A wake or spoken yes creates no authority. Other runs keep terminal review.

The [Timer voice option](../typescript-cli.md#timer-voice-announcements) adds one run of
event sharing with the selected voice route. Only a fresh confirmed hands-free finish
can initiate a call from standby. It requires reusable grants for wake, conversation
capture and that exact destination, current Timer approval, and remaining starts.
This can open the microphone and incur charges without another wake word.
Sleep ends a call. Quit ends the opt-in. The module cannot grant access or choose a route.

The [conversation archive](../typescript-cli.md#conversation-memory) requires a separate
profile choice for local retention and explicit destination consent for spoken recall.
It uses the private terminal and profile lease independently of desktop verification.
Recall never authorizes tools or access to job history or reviewed notes.
Hands-free Timer status can be spoken locally. Only a separate opt-in for the same voice
destination allows [live status sharing](privacy-and-retention.md). This lookup cannot start
a Timer, extend a session or authorize a new connection.

1. Resolve a known tool and version. Validate types, limits, resource identity and destination. Reject unknown fields and malformed values before coercion.
2. Freeze the normalized request. Bind its fingerprint to the local user, account, job, session, tool version, arguments, content, destination, expiry and one-time nonce. Display meaningful details using trusted UI, not model-written approval text.
3. Default to deny on timeout, lock, ambiguity, missing UI or policy error. A spoken yes may express intent but cannot replace trusted confirmation. Never broaden a grant on retry.
4. Immediately before execution, recheck policy, grant and resource identity. Atomically claim the operation and consume single-use approval. Commit the claim before external I/O. Concurrent duplicates observe the same operation, not a second dispatch.
5. Record a redacted outcome. A lost acknowledgment is not failure proof. Reconcile using the operation identity or ask the user to inspect the result. Never replay a non-idempotent effect blindly.

Lock, revocation, session end and emergency stop invalidate pending approvals and interrupt affected jobs. Explain effects already committed. A background job cannot delegate more scope or time than it holds.
An explicitly approved independent task may outlive a session only with its own local grant, deadline and budget. Never transfer a session grant. Sleep stops session work. Lock suspends private activity and invalidates outstanding confirmations. Emergency stop revokes all temporary grants and stops all jobs, including independent ones.
