# Interruptions, playback recovery and diagnostics

**M3 · implemented · checked at `46a7aeb`.** Let a new reply continue once the user finishes speaking. Do not restart an interrupted answer merely because the transcript advanced.

## Entry points and ownership

[Live session](../../packages/providers/src/live-session.ts) sends audio to `SessionPlayback.enqueue` in [session audio](../../packages/voice/src/session.ts). The stream does not identify a reply per frame. The adapter owns interruption on this route. [Voice metrics](../../packages/voice/src/metrics.ts) feed [Linux voice](../../packages/voice/src/linux-voice.ts) and [host diagnostics](../../packages/conversation/src/host.ts). [Reply waiting](../../packages/conversation/src/reply-wait.ts) controls notices, not audio release.

## Invariants and decisions

Local speech interrupts queued audio. Hold output during the speech segment. First output arriving during active voicing with no old stream can continue when speech ends. For an interrupted old stream, recognizing a different burst during speech requires 25 consecutive silent 20 ms frames. An audible frame resets the count. A stalled feed is not silence. Explicit “stop talking” blocks this shortcut. See the [ordinary reopen rules](../../packages/voice/README.md#behavior) for other cases.

`diagnostics` is opt-in. `voice` includes cumulative counters. `host.voiceConversation.scope` is 0 for none, 1 for active, 2 for latest completed. Read it before another conversation. Compare audible and silent rejects during and after speech, `gateRecoveries` and `playbackAudibleFrames`. A successful pipe write does not prove a speaker played audio. Rejected frames include silence. Late device faults must not change a replacement conversation's counts.

## Verification and next change

**PASS, synthetic sink.** Interrupt an old tone, send 25 silent frames, then start a distinct tone while the user is still speaking. In the replay, no fresh tone reached the sink during speech and 31 fresh frames arrived afterward. A single silent frame, 24 frames, or a 600 ms feed stall did not trigger that recovery. A retired playback fault left the replacement's count at zero. **NOT VERIFIED:** the cause of any particular live dropout. Long pauses in an old answer can resemble a new one. Prefer trustworthy media identity if a future adapter supplies it. Do not infer identity from text or an unconditional timer.
