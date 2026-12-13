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
  /** Local interruptions: local speech overlapping audible playback, at most one per speech segment. */
  interruptions: number;
  /** Playback frames discarded after a local interruption until speech ended and audible input paused 500 ms. */
  interruptedDrops: number;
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
    bufferedMs: 0,
    targetMs: 0,
    firstAudibleMs: -1,
    lastResponseDelayMs: -1,
    wakeChunks: 0,
    wakeDrops: 0,
    faults: 0,
  };
}
