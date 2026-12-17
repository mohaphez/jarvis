/**
 * Fixed session bounds from the accepted live-transport contract
 * (docs/providers/typescript-live.md, "Rules for F2 and V2"). The profile may shorten the
 * session and idle limits (see `SESSION_LIMITS` in @jarvis/configuration); these values are
 * not configurable.
 */
export const SESSION_BOUNDS = {
  /** From start until the provider reports the session started, consent included. */
  startMs: 15_000,
  /** For the provider to acknowledge `session.close`. */
  closeAcknowledgeMs: 1_000,
  /** For the peer to close after the acknowledgment window. */
  peerCloseMs: 2_000,
  /** Absolute lifetime of one piece of pending work. Never extended. */
  workMs: 60_000,
  /** Pending work items open at once in one session. */
  maxOpenWork: 16,
  /** Retained transcript text per session, in UTF-8 bytes. */
  transcriptBytes: 128 * 1024,
  /** Retained transcript fragments per session before merging. */
  transcriptEntries: 128,
  /**
   * Largest retained fragment, in UTF-8 bytes. The provider adapter accepts deltas of at most
   * 4,096 UTF-16 code units; each encodes to at most three bytes, so any valid delta fits.
   */
  transcriptEntryBytes: 4_096 * 3,
} as const;

/** Engine audio frames: 20 ms of signed 16-bit mono PCM at 48 kHz. */
export const AUDIO_FORMAT = {
  sampleRate: 48_000,
  channels: 1,
  frameMs: 20,
  samplesPerFrame: 960,
} as const;
