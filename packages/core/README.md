# @jarvis/core

`SessionEngine` owns session admission, connection consent, absolute and quiet deadlines,
local media invalidation and bounded provider closure. Manual and wake starts share the
same synchronous admission claim. `appendSpeechFragment(previous, fragment)` is the shared
join rule for transcript deltas: it joins split numeric digits, keeps likely mid-word letter
deltas together using a bounded short-word lexicon, inserts one space only at a likely word
boundary and preserves already spaced text. `ActivitySignal` includes `playback-interrupted`
(translated to `assistant-interrupted` session activity) so a host can distinguish audible
playback cut off by local speech from an ordinary drained reply.

Optional `maxStarts` accepts an integer from 1 to 10000 for one engine lifetime. The default
is uncapped. A start consumes its slot after configuration/provider preconditions and wake
release, before `connecting` listeners or hosted consent run. Hosted denial, connection
failure, cancellation and timeout never refund it. Busy, muted, unavailable and interrupted
preconditions consume no slot. Clients authorize local microphone use before `start()`.

Optional `maxSessionSeconds` accepts an integer from 60 to 900 and only shortens the
profile's maximum. The effective idle limit must remain below it. Invalid limits throw
before construction completes. The deadline includes startup and never renews with activity.
See [`SESSION_LIMITS`](../configuration/src/profile.ts) for the authoritative duration ranges.

`startsExhausted` is the shared permission preflight. `start()` remains authoritative and
returns `usage_exhausted` for further resting starts. The last allowed session keeps its
ordinary deadlines. At invalidation an exhausted run disables wake without changing mute
or stored permissions; arm and unmute cannot bypass the allowance.
Claimed live ownership blocks starts reentered by either clock registration. Returned
deadline handles are checked individually and cancelled if their session ended while registering.
Ending binds one completion to that session before sampling the injected clock. The claim
makes session media, events and work non-current immediately. Reentrant end commands share
the promise and cannot duplicate connected time, release, closure or the ended event.
Resting callbacks may still start the next generation while the prior completion settles.

`usage(): VoiceUsage` returns immutable run-local counts, allowance/remaining or `null` for
uncapped, effective limits in seconds, cumulative connected milliseconds including a live
session, and the latest completed closure observation. Connected time starts with provider
`started`, freezes at invalidation, and excludes setup/teardown. Final durations count once.
Reading usage makes no provider request and writes nothing. Starts and elapsed time are not
charged calls, billing totals or reasoning/job budgets. See the [feature record](../../docs/milestones/voice-usage.md).
`lastEnd` reads the same immutable closure used by usage without sampling connected time,
so clients such as host status can share it on their normal state path.
