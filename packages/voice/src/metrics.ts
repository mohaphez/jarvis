/**
 * Numeric voice measurements for diagnostics. Counters only; no audio, names or paths. The
 * adapter updates them in memory and never logs them; a client shows them on request.
 */
export interface VoiceMetrics {
  /** Session capture frames received from the device. */
  captureFrames: number;
  /** Session capture frames discarded because the consumer fell behind (oldest first). */
  captureDrops: number;
  /** Capture frames that carried confirmed speech. */
  speechFrames: number;
  /** Capture frames with a playback echo estimate removed. */
  echoFrames: number;
  /** Playback frames rendered with queued audio. */
  playbackFrames: number;
  /** Playback frames refused because the bounded queue was full. */
  playbackDrops: number;
  /** Rendered frames not written because the output pipe was backed up. */
  playbackWriteDrops: number;
  /** Times audio returned after the queue ran empty inside a playback burst. */
  underruns: number;
  /** Local interruptions: the user voicing while audible playback is queued or arriving. */
  interruptions: number;
  /** Playback frames discarded by the interruption or "stop talking" hold until it reopened (see session.ts). */
  interruptedDrops: number;
  /** Held audible frames rejected while a local speech segment was open. */
  interruptedAudibleDuringSpeech: number;
  /** Held silent frames rejected while a local speech segment was open. */
  interruptedSilentDuringSpeech: number;
  /** Held audible frames rejected after the local speech segment ended. */
  interruptedAudibleAfterSpeech: number;
  /** Held silent frames rejected after the local speech segment ended. */
  interruptedSilentAfterSpeech: number;
  /** Closed interruption or stop gates that admitted a new frame. */
  gateRecoveries: number;
  /** Non-silent rendered frames accepted by the output pipe. */
  playbackAudibleFrames: number;
  /** Queued playback at the last render, in milliseconds. */
  bufferedMs: number;
  /** Current playback reserve target, in milliseconds. */
  targetMs: number;
  /** Milliseconds from session capture open to the first audible frame, or -1. */
  firstAudibleMs: number;
  /** Milliseconds from the end of local speech to the next audible frame, or -1. */
  lastResponseDelayMs: number;
  /** 80 ms chunks scored by the wake model. */
  wakeChunks: number;
  /** Wake chunks discarded because inference fell behind. */
  wakeDrops: number;
  /** Device and wake faults reported to the host. */
  faults: number;
}

export function emptyMetrics(): VoiceMetrics {
  return {
    captureFrames: 0,
    captureDrops: 0,
    speechFrames: 0,
    echoFrames: 0,
    playbackFrames: 0,
    playbackDrops: 0,
    playbackWriteDrops: 0,
    underruns: 0,
    interruptions: 0,
    interruptedDrops: 0,
    interruptedAudibleDuringSpeech: 0,
    interruptedSilentDuringSpeech: 0,
    interruptedAudibleAfterSpeech: 0,
    interruptedSilentAfterSpeech: 0,
    gateRecoveries: 0,
    playbackAudibleFrames: 0,
    bufferedMs: 0,
    targetMs: 0,
    firstAudibleMs: -1,
    lastResponseDelayMs: -1,
    wakeChunks: 0,
    wakeDrops: 0,
    faults: 0,
  };
}

/** Update the per-conversation and lifetime views together; neither can drift from the other. */
export function incrementVoiceMetric(
  conversation: VoiceMetrics,
  lifetime: VoiceMetrics,
  key: keyof VoiceMetrics,
): void {
  conversation[key]++;
  lifetime[key]++;
}

/** Add a non-unit delta to both metric scopes. */
export function addVoiceMetric(conversation: VoiceMetrics, lifetime: VoiceMetrics, key: keyof VoiceMetrics, amount: number): void {
  conversation[key] += amount;
  lifetime[key] += amount;
}

/** Set a timing or gauge in both metric scopes. */
export function setVoiceMetric(
  conversation: VoiceMetrics,
  lifetime: VoiceMetrics,
  key: keyof VoiceMetrics,
  value: number,
): void {
  conversation[key] = value;
  lifetime[key] = value;
}
