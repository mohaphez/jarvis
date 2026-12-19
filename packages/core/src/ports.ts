import type { ProviderDestination } from "@jarvis/configuration";

import type { Speaker } from "./transcript.js";

/**
 * Typed boundaries the session engine drives. Each one is implemented by a later package:
 * LocalVoice by the voice package (V1), VoiceProvider by the providers package (V2) and
 * ConnectionPolicy by the security package (S1). Journeys use synthetic in-memory adapters.
 *
 * Every method the engine calls during revocation (`release`, `flush`) must be synchronous,
 * idempotent and quick. The engine catches and counts exceptions so a faulty adapter cannot
 * stop revocation.
 */

/** A resource the engine releases synchronously. Idempotent. */
export interface Releasable {
  release(): void;
}

/** One 20 ms frame, see `AUDIO_FORMAT`. */
export interface AudioFrame {
  readonly samples: Int16Array;
}

/**
 * Local activity the voice adapter reports for the current session. Only real signals count:
 * - `speech`: voice activity detected on local capture. Silent frames are never reported. The
 *   first `speech` after the session opened or after `speech-ended` starts a speech segment.
 * - `speech-ended`: the confirmed local speech segment ended (the adapter's own quiet rule).
 *   Once per segment. An adapter that cannot tell where speech ends never reports it; its
 *   sessions then have no typed speech boundary.
 * - `playback-audible`: a non-silent frame was queued for playback.
 * - `playback-interrupted`: local speech started while audible assistant playback was queued
 *   or active, before that playback is discarded. Adapters without local interruption never
 *   send it.
 * - `playback-drained`: queued playback finished or was flushed. It counts as activity only
 *   when it ends audible playback reported earlier; a drain of silent-only or empty queues,
 *   or a repeated drain, changes nothing.
 * Reporting is a cheap in-memory update; adapters may call it once per frame.
 */
export type ActivitySignal = "speech" | "speech-ended" | "playback-audible" | "playback-interrupted" | "playback-drained";

/**
 * Who stops assistant audio when the user talks over it.
 * - `local-speech`: the playback adapter itself discards queued and continuing reply audio on
 *   confirmed local speech at the capture/playback boundary. It is the only interruption
 *   authority: provider adapters must not flush playback on transcript evidence, because a
 *   delayed transcript can arrive after a newer answer was queued.
 * - `provider`: the playback adapter has no local speech evidence; the provider adapter may
 *   flush on its own evidence, such as transcript timing.
 */
export type InterruptionAuthority = "local-speech" | "provider";

/** Bound to one session. Calls after that session ended are ignored. */
export type ActivitySink = (signal: ActivitySignal) => void;

/** Session microphone capture. `release` stops capture and ends `frames`. */
export interface AudioCapture extends Releasable {
  readonly frames: AsyncIterable<AudioFrame>;
}

/** Session playback. `flush` discards queued audio immediately; `release` closes the output. */
export interface AudioPlayback extends Releasable {
  /** Absent means `provider`. See {@link InterruptionAuthority}. */
  readonly interruption?: InterruptionAuthority;
  /** Queue a frame. Returns `false` when the bounded queue dropped it. */
  enqueue(frame: AudioFrame): boolean;
  flush(): void;
  /**
   * Stop the reply that is playing: discard queued audio and keep discarding that reply's
   * continuing audio, as for a local interruption. Synchronous and idempotent. Adapters without
   * a hold omit it; the engine then only flushes.
   */
  silence?(): void;
}

/**
 * Local audio devices and wake detection (V1). Nothing here sends audio off the device; the
 * engine opens session capture only after the connection is authorized.
 */
export interface LocalVoice {
  /** Start local wake detection. `onWake` may be called until the handle is released. */
  armWake(onWake: () => void): Releasable;
  openCapture(activity: ActivitySink): AudioCapture;
  openPlayback(activity: ActivitySink): AudioPlayback;
}

/** Why the provider ended or could not keep a session. Wire details stay in the adapter. */
export type ProviderFailure =
  | "authentication"
  | "quota"
  | "expired"
  | "transport"
  | "protocol"
  | "identity_ledger_full"
  | "unavailable";

/**
 * Typed events a provider adapter delivers after decoding and validating the wire protocol.
 * - `started`: the provider confirmed the session. Exactly once.
 * - `transcript`: a fragment of one speaker's text, in that speaker's arrival order. Never an
 *   authorization.
 * - `closed`: the provider ended the session.
 * - `failed`: a fatal error; the session ends.
 */
export type ProviderEvent =
  | { readonly type: "started" }
  | { readonly type: "transcript"; readonly speaker: Speaker; readonly text: string }
  | { readonly type: "closed" }
  | { readonly type: "failed"; readonly failure: ProviderFailure };

/** Bound to one session. Calls after that session ended are dropped and counted. */
export type ProviderEventSink = (event: ProviderEvent) => void;

/**
 * Pending work a session waits for, such as an open provider delegation or a job. Its
 * deadline is absolute from creation and never extended. `signal` aborts at the deadline or
 * when the session ends. `finish` returns `false` when the result is stale and must be
 * discarded.
 */
export interface WorkTicket {
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  finish(): boolean;
}

/**
 * Session capture handed to the provider. Bound to the session: once the session is
 * invalidated, iteration ends, including a read already waiting. The engine owns release.
 */
export interface SessionCapture {
  readonly frames: AsyncIterable<AudioFrame>;
}

/**
 * Session playback handed to the provider. Bound to the session: once the session is
 * invalidated, `enqueue` returns `false` and queues nothing. The engine owns release.
 */
export interface SessionPlayback {
  /** Copied from the device playback when the session opened; `provider` when it declared none. */
  readonly interruption: InterruptionAuthority;
  enqueue(frame: AudioFrame): boolean;
  /** Discard queued audio, for example on interruption. */
  flush(): void;
}

export interface VoiceConnectRequest {
  readonly destination: ProviderDestination;
  readonly capture: SessionCapture;
  readonly playback: SessionPlayback;
  readonly events: ProviderEventSink;
  /** Aborted when the session is revoked. The adapter abandons any connection in progress. */
  readonly signal: AbortSignal;
  /** Open a pending-work ticket for this session, or `undefined` when none can be opened. */
  readonly beginWork: () => WorkTicket | undefined;
}

export interface CloseOutcome {
  /** Whether the provider confirmed finalization (`session.closed`). */
  readonly confirmed: boolean;
}

export interface VoiceConnection {
  /**
   * Ask the provider to close, wait for its acknowledgment, then close the transport. Must
   * settle promptly once `signal` aborts; the engine stops waiting at the close deadline.
   */
  close(signal: AbortSignal): Promise<CloseOutcome>;
}

/**
 * A voice provider route (V2). The adapter must not send audio before the provider reports
 * the session started, must never reconnect on its own and owns wire-level identity ledgers,
 * correlation and decoding limits. A full ledger or a correlation conflict ends the session
 * with `failed`.
 */
export interface VoiceProvider {
  connect(request: VoiceConnectRequest): Promise<VoiceConnection>;
}

/** Resolves the adapter for a configured destination, or `undefined` when none is installed. */
export type VoiceProviderResolver = (destination: ProviderDestination) => VoiceProvider | undefined;

export type ConnectionDecision =
  | { readonly allowed: true; readonly destination: ProviderDestination }
  | { readonly allowed: false };

/**
 * Consent and policy for opening a connection (S1). An allow decision names the exact
 * destination it covers; the engine connects only when it equals the requested one. A thrown
 * error, a malformed decision or an answer after the start deadline denies.
 */
export interface ConnectionPolicy {
  authorizeConnection(destination: ProviderDestination, signal: AbortSignal): Promise<ConnectionDecision>;
}
