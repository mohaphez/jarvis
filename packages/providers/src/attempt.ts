/**
 * Stable numeric codes for one connection attempt's diagnostics. The numbers are the published
 * contract (docs/providers/typescript-live.md, "Startup diagnostics"): existing codes never
 * change meaning, new ones take unused numbers. Diagnostics carry the number only; clients
 * explain it from their own copy.
 */

/** The furthest startup step an attempt reached. `0`: none. */
export const ATTEMPT_STAGES = Object.freeze({
  /** The credential for the exact destination was read. */
  credential: 1,
  /** The local WebRTC peer produced an offer. */
  offer: 2,
  /** The create-session request got an HTTP response. */
  response: 3,
  /** The answer passed every check and went to the local peer. */
  answer: 4,
  /** The data channel opened. */
  channel: 5,
  /** The provider confirmed the session (`session.started`). */
  started: 6,
});

export type AttemptStage = keyof typeof ATTEMPT_STAGES;

/** How an attempt ended. The first outcome recorded wins; later ones are ignored. */
export const ATTEMPT_OUTCOMES = Object.freeze({
  /** The provider confirmed the session. Later failures appear in the other counters. */
  started: 1,
  /** It ended before the provider confirmed the session for another reason: stop, mute, the start deadline. */
  ended_before_start: 2,
  credential_unavailable: 10,
  /** The local WebRTC peer failed or exited (offer, answer, ICE or DTLS). */
  peer_failed: 11,
  /** No HTTP response: network, TLS or redirect failure. */
  request_failed: 20,
  /** The HTTP status was not 200 or 201; see `httpStatus`. */
  http_rejected: 21,
  /** The response had no body, the read failed or it was not UTF-8. */
  body_unreadable: 22,
  body_too_large: 23,
  json_invalid: 24,
  /** `session.id` was missing or not an acceptable identifier. */
  metadata_invalid: 25,
  /** `transport.type` was not `webrtc` or `transport.sdp` was not text. */
  transport_invalid: 26,
  sdp_size: 30,
  /** Not a plain SDP text: version line, line count or line syntax. */
  sdp_structure: 31,
  /** Not exactly one audio section followed by one data-channel section. */
  sdp_media: 32,
  /** Missing or malformed SHA-256 DTLS fingerprint. */
  sdp_fingerprint: 33,
  /** No Opus 48 kHz stereo payload in the audio section. */
  sdp_codec: 34,
  /** An ICE candidate line that does not follow the candidate grammar. */
  sdp_candidate_malformed: 35,
  /** No candidate left after removing the ones Jarvis never uses. */
  sdp_no_usable_candidate: 36,
  sdp_too_many_candidates: 37,
  /** A malformed data-channel event, or an event other than `session.started`, before start. */
  start_event_invalid: 40,
  /** `session.started` named a different session than the answer. */
  start_identity_mismatch: 41,
  /** The provider sent `error` before start. */
  start_provider_error: 42,
  /** The provider sent `session.closed` before start. */
  start_provider_closed: 43,
});

export type AttemptOutcome = keyof typeof ATTEMPT_OUTCOMES;

/** The last observed close result, or the first observed reason confirmation was impossible. */
export const CLOSE_TERMINATIONS = Object.freeze({
  /** `close` was not called before an abandoned startup attempt was reported. */
  not_requested: 0,
  /** A valid `session.closed` was observed, whether locally requested or provider-initiated. */
  provider_confirmed: 1,
  /** Media revocation did not complete in time, so the local peer was killed before a close request. */
  media_revoke_killed: 2,
  /** The session had not reached `session.started`; see `outcome` for the startup result. */
  not_active: 3,
  /** The local data channel had never opened. */
  channel_unavailable: 4,
  /** The caller aborted before or while waiting for acknowledgment. */
  local_abort: 5,
  /** The one-second provider acknowledgment deadline elapsed. */
  acknowledge_timeout: 6,
  /** The local peer failed or exited before or during close. */
  peer_failed: 7,
  /** A fatal provider error arrived before or during close; it is not a close acknowledgment. */
  provider_fatal: 8,
  /** A malformed provider event arrived while closing; it is not a close acknowledgment. */
  provider_event_invalid: 9,
  /** Local peer release finished without a more specific observed close result. */
  local_release: 10,
});

export type CloseTermination = keyof typeof CLOSE_TERMINATIONS;

/** Answer checks that reject the whole description, as attempt outcomes. */
export type AnswerRejection = Extract<AttemptOutcome, `sdp_${string}`>;

/** The stage a diagnostic number names, or `undefined` for `0` and unknown numbers. */
export function attemptStageName(code: number): AttemptStage | undefined {
  return nameOf(ATTEMPT_STAGES, code);
}

/** The outcome a diagnostic number names, or `undefined` for unknown numbers. */
export function attemptOutcomeName(code: number): AttemptOutcome | undefined {
  return nameOf(ATTEMPT_OUTCOMES, code);
}

function nameOf<K extends string>(table: Readonly<Record<K, number>>, code: number): K | undefined {
  for (const [name, value] of Object.entries(table) as [K, number][]) {
    if (value === code) {
      return name;
    }
  }
  return undefined;
}
