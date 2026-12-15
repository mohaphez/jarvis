# Local wake and hosted session lifetime

**M1 and M3 · partial · checked at `46a7aeb`.** The terminal client has optional local wake and a bounded hosted session. The simpler setup, shorter idle policy and usage controls below are proposals. No monetary guarantee is available.

## Current behavior and ownership

1. [CLI owner](../../apps/cli/src/owner.ts) starts in manual mode unless standby is requested. [Standby setup](../typescript-cli.md#standby) requires a configured voice profile, an interactive terminal and an absolute directory of [approved model files](../../packages/voice/README.md#wake-model-files). No weights are bundled. Do not silently download or redistribute weights. The listed wake model has a non-commercial restriction.
2. [Wake detection](../../packages/voice/src/wake.ts) verifies the files and runs locally. Standby capture feeds only the detector. A wake stops that recorder. The conversation uses fresh capture, never the wake buffer. A user who speaks the whole request in one breath may lose words before connection. For now, wait for the connected prompt.
3. [Conversation host](../../packages/conversation/src/host.ts) and the CLI enforce separate wake, conversation microphone and exact destination choices. A wake is not consent. A spent once-only wake choice does not rearm. Mute closes even local wake capture. A repeated wake must not create concurrent conversations.
4. [Engine](../../packages/core/src/engine.ts) owns the idle deadline, absolute deadline, revocation and return to rest. [Profile settings](../../packages/configuration/src/profile.ts) default to 60 seconds idle and 900 seconds total. Open work or undrained playback can defer idle closure, but not the absolute limit. The current [transport decision](../providers/typescript-live.md) describes the activity signals.
5. On sleep, invalidate the session, release capture, flush playback, cancel session work and clear text. Close the transport within the [fixed bounds](../../packages/core/src/bounds.ts). Distinguish local release from confirmed remote closure. Return to local standby only if still armed and authorized. Otherwise remain disarmed or muted. Do not reconnect on a timer.

## Proposed first change

Keep one engine policy for manual, wake and control starts. Do not teach each provider or module its own idle rules. Keep the existing manual route. Add a local readiness check for missing or invalid models, separate grants, and whether standby can resume. It must not open the microphone, connect, or modify settings. Offer an explicit, independently consented offline wake trial before enabling paid activation.

| Event | Decision | Hosted voice |
| --- | --- | --- |
| Waiting for “Hey Jarvis” | Run local detection only. Show that the microphone is armed. | Closed |
| Authorized wake or manual start | Claim one activation. Check grants, destination and remaining allowance before connecting. Give a clear ready cue. | Open once |
| Real conversation | Let speech and audible replies finish. Start the inactivity window after the last meaningful turn. | Open, absolute limit unchanged |
| 20 seconds quiet | Default: disconnect quietly. Optional check-in mode: give one local cue, “Do you want to keep talking?” at 15 seconds. | Close at 20 seconds unless the user responds |
| Check-in response | “Yes” or a new request continues the conversation. “No”, “sleep” or silence closes it. Never treat a response as permission for a tool or a new charge. | Never reopen from a late answer |
| Only an authorized independent job remains | After acknowledging the handoff, close if the user has not continued. Do not wait for the job. | Closed |
| Mute, revocation, expired allowance or hard limit | Cancel the check-in and close immediately. A result cannot override these controls. | Closed |

The 20-second choice is a proposed preset, not a change to an existing profile. Respect shorter configured limits. A cue must not extend the deadline, feed wake detection or count as user speech. Treat actual new speech near the boundary as activity, not transport noise, transcripts arriving late, job progress, or silent media. Bound any pending reply wait separately. Scope timers and delayed events to the originating session. Never send a hosted prompt just to ask whether to stay connected. If a local cue cannot be played, preserve the disconnect deadline.

Track local connection attempts, connected time and close confirmation separately from provider-reported usage. A time cap is not a monetary cap. If enforcing a requested monetary ceiling requires unavailable pricing or usage bounds, refuse that paid operation rather than claiming protection. A background model has its own budget and destination approval.

## Verification and next change

**PASS, limited evidence:** manual calls and sleep were reported by a user. Synthetic permission journeys exercised denial and grant lifetimes. **NOT VERIFIED:** actual wake accuracy, wake-to-first-word loss, idle billing or provider-side termination on a missing acknowledgment. The proposed behavior has not run.

Use a counting fake provider and disposable profile. Prove zero starts and uploads before wake, one start for duplicate detections, zero pre-wake frames, no rearm after a spent grant, and repeated wake after authorized sleep. Exercise yes, no, silence, speech near expiry, continuing playback, a slow job, late events, failed close and mute while connecting. Confirm no new call for background completion. Separately measure false wakes in silence, speech and speaker playback with user-approved hardware. Require separate approval before any billed trial.
