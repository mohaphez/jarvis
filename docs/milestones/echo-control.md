# Echo control and speech detection

**M3 · implemented · checked at `46a7aeb`.** Reduce false interruptions from speaker audio while keeping the microphone available for real interruptions. This is not full room echo cancellation.

## Entry points and ownership

[Session audio](../../packages/voice/src/session.ts) renders one output frame per capture tick. [Echo cancellation](../../packages/voice/src/echo.ts) uses the rendered signal as a reference. [Speech detection](../../packages/voice/src/speech.ts) evaluates the remaining signal. See the [voice adapter](../../packages/voice/README.md#behavior) for limits and [playback](playback.md) for the downstream hold.

## Invariants and decisions

Keep the capture stream live during playback. Do not suppress the user's speech by treating every loud frame as echo. Track one correlated path up to 500 ms late and estimate residual energy. Restrict learning to supported matches so independent speech does not raise its own threshold. Clear state on capture release. The detector also runs during microphone checks. A sound above a level threshold is not necessarily confirmed speech.

## Verification and next change

**PASS, synthetic cases.** Feed delayed, scaled playback into capture, first alone and then mixed with an independent voice. Inspect actual rendered frames, interruption count and continued capture. A reflected-room replay delivered all 250 output frames without an interruption. The mixed replay retained the genuine interruption. **NOT VERIFIED:** real room and device coverage. Some simulated combinations still trigger false onsets or miss quiet speech over reflections. Before tuning the detector, repeat sustained speech without echo, quiet speech during playback startup and the mixed replay. Reducing the false-onset count alone is insufficient.
