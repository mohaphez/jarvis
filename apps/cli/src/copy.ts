import type { InputPreferencesFileError, PermissionsFileError, ProfileFileError } from "@jarvis/configuration/files";
import type { EndReason, EngineState, Finalization, ProviderFailure, StartRejection } from "@jarvis/core";
import type { AttemptOutcome, AttemptStage, ConversationEvidence } from "@jarvis/providers";
import type { CredentialErrorCode, LocalPathError, OwnershipError } from "@jarvis/security";
import type { CheckFinding, VoiceErrorCode, VoiceFaultCode, VoiceFaultSource } from "@jarvis/voice";

/**
 * Every fixed sentence the CLI shows for an engine, provider or security code. Each table is
 * keyed by the full union it explains, so a new code fails the build until it has copy, and
 * the tables' keys are the runtime value lists the control contract validates against.
 */

export const INTRODUCTION =
  "I'm Jarvis. I can answer questions and talk things through with you, in the languages your selected model supports. " +
  "Optional modules add a local Timer and English Coach. You can enable hands-free requests for one run. I can't browse or sign in to accounts.";

export const STATE_TEXT: Readonly<Record<EngineState, string>> = {
  disarmed: "ready",
  standby: "standby: listening on this computer for “Hey Jarvis”",
  muted: "microphone muted",
  connecting: "connecting",
  active: "in a conversation",
  revoking: "ending the conversation",
};

/**
 * What the microphone is doing in each state. Derived from the engine's state, not from
 * capture telemetry: capture is held only while a conversation connects or runs, and wake
 * detection only in standby.
 */
export const MICROPHONE_TEXT: Readonly<Record<EngineState, string>> = {
  disarmed: "not in use; it opens when a conversation starts",
  standby: "listening on this computer for “Hey Jarvis” only; nothing is sent",
  muted: "muted; nothing opens it until you unmute",
  connecting: "opens for the conversation that is starting; nothing is sent until the provider confirms it",
  active: "in use by the conversation; your speech goes to the voice model",
  revoking: "closing",
};

export const END_TEXT: Readonly<Record<EndReason, string>> = {
  stop: "it was stopped",
  mute: "the microphone was muted",
  disarm: "standby was turned off",
  consent_denied: "the connection was not approved",
  device_failed: "the microphone or speaker stopped working",
  connect_failed: "the connection could not be opened",
  start_timeout: "it did not start within 15 seconds (an unanswered approval counts)",
  protocol_violation: "the provider sent something Jarvis does not accept",
  provider_closed: "the provider closed the session",
  provider_failed: "the provider reported a failure",
  transcript_limit: "the conversation reached its length limit",
  idle: "nobody spoke for a while",
  max_duration: "the conversation reached its time limit",
};

export const FAILURE_TEXT: Readonly<Record<ProviderFailure, string>> = {
  authentication: "the provider refused the key",
  quota: "the provider account has no quota left",
  expired: "the provider session expired",
  transport: "the network connection failed",
  protocol: "the provider's messages could not be read",
  identity_ledger_full: "the session tracked too many provider items",
  unavailable: "the provider is unavailable",
};

export const FINALIZATION_TEXT: Readonly<Record<Finalization, string>> = {
  confirmed: "Connection close: confirmed by the provider.",
  not_connected: "Connection close: not connected.",
  unconfirmed: "Connection close: unconfirmed. Jarvis closed the connection on this computer.",
};

/** Why a command was refused: the engine's start refusals plus the CLI's own. */
export type Refusal = StartRejection | "shut_down" | "no_wake" | "no_conversation" | "permission_denied";

export const REFUSAL_TEXT: Readonly<Record<Refusal, string>> = {
  usage_exhausted: "This run has used every allowed voice start. Standby is off; no further conversation can start in this run. Type usage for details.",
  muted: "The microphone is muted. Unmute it first.",
  busy: "A conversation is already open or ending.",
  not_configured: "No voice model is selected. Run: jarvis setup",
  provider_unavailable: "The selected voice model is not available in this version. Run: jarvis models",
  interrupted: "Another command changed the state first.",
  shut_down: "Jarvis is shutting down.",
  no_wake: "Standby needs the wake word models. Restart with: jarvis run --wake-models <directory>",
  no_conversation: "No conversation is open.",
  permission_denied: "Microphone permission was not granted. Nothing was captured or sent.",
};

/** The furthest startup step of the latest connection attempt (provider diagnostics `stage`). */
export const ATTEMPT_STAGE_TEXT: Readonly<Record<AttemptStage, string>> = {
  credential: "key read",
  offer: "local connection offer created",
  response: "the provider answered the request",
  answer: "the provider's connection description was accepted",
  channel: "the event channel opened",
  started: "the provider started the session",
};

/** How the latest connection attempt ended (provider diagnostics `outcome`). */
export const ATTEMPT_OUTCOME_TEXT: Readonly<Record<AttemptOutcome, string>> = {
  started: "the provider started the session",
  ended_before_start: "it ended before the provider started the session (stop, mute or the 15-second start limit)",
  credential_unavailable: "no usable key was available for this route",
  peer_failed: "the local WebRTC connection failed",
  request_failed: "the request got no answer (network, TLS or redirect)",
  http_rejected: "the provider refused the request; httpStatus has its status code",
  body_unreadable: "the provider's answer could not be read",
  body_too_large: "the provider's answer was larger than Jarvis accepts",
  json_invalid: "the provider's answer was not JSON",
  metadata_invalid: "the provider's answer had no acceptable session identifier",
  transport_invalid: "the provider's answer had no WebRTC description",
  sdp_size: "the WebRTC description was larger than Jarvis accepts",
  sdp_structure: "the WebRTC description was not plain SDP text",
  sdp_media: "the WebRTC description did not have exactly one audio and one data section",
  sdp_fingerprint: "the WebRTC description had no valid SHA-256 security fingerprint",
  sdp_codec: "the WebRTC description did not offer Opus audio",
  sdp_candidate_malformed: "the WebRTC description had a malformed network candidate",
  sdp_no_usable_candidate: "the WebRTC description had no public UDP network candidate",
  sdp_too_many_candidates: "the WebRTC description had more network candidates than Jarvis accepts",
  start_event_invalid: "the provider sent an unreadable or unexpected event before the session started",
  start_identity_mismatch: "the provider started a different session than it created",
  start_provider_error: "the provider reported an error before the session started",
  start_provider_closed: "the provider closed the session before it started",
};

export const EVIDENCE_TEXT: Readonly<Record<ConversationEvidence, string>> = {
  "live-verified-once": "tried once in a live Jarvis session",
  documented: "documented by the provider only, not yet tried with Jarvis",
};

export const FAULT_TEXT: Readonly<Record<VoiceFaultSource, string>> = {
  wake: "Wake word detection stopped. Standby is off.",
  capture: "The microphone stopped working.",
  playback: "The speaker stopped working.",
};

export const VOICE_ERROR_TEXT: Readonly<Record<VoiceErrorCode, string>> = {
  invalid_option: "An audio option is invalid.",
  unsupported_platform: "Voice needs Linux on a little-endian computer.",
  pw_cat_unavailable: "PipeWire's pw-cat was not found at /usr/bin/pw-cat. Install the PipeWire tools.",
  wake_model_unavailable: "A wake word model file is missing or unreadable in the given directory.",
  wake_model_rejected: "A wake word model file is not one of the approved models.",
  capture_busy: "The microphone is already in use by Jarvis.",
  playback_without_capture: "Playback could not start without the microphone.",
  playback_busy: "The speaker is already in use by Jarvis.",
  device_fault: "An audio device failed.",
  closed: "Audio is already closed.",
};

/** Device faults during `jarvis audio check`, which has both directions to explain. */
export const AUDIO_CHECK_FAULT_TEXT: Readonly<Record<VoiceFaultCode, string>> = {
  spawn_failed: "pw-cat could not start.",
  device_exited: "The audio device closed unexpectedly (device unplugged, access revoked or PipeWire stopped).",
  device_stalled: "The audio device stopped delivering or accepting audio in time.",
  wake_failed: "Wake word detection failed.",
  invalid_score: "Wake word detection returned an invalid score.",
};

/** Advice for each audio check finding, judged by Jarvis's own speech detection rules. */
export const AUDIO_CHECK_FINDING_TEXT: Readonly<Record<CheckFinding | "none", string>> = {
  none: "Levels look usable: speech is above Jarvis's speech threshold and clearly above the background, without clipping.",
  insufficient_audio:
    "The microphone delivered less audio than expected. Check that it is connected and not used exclusively by another program, then try again.",
  dropped_audio: "Some audio was dropped because this computer was busy. Close heavy programs and try again.",
  no_signal:
    "No sound reached Jarvis. Check that the microphone is not muted, that its input volume is up and that it is the system default input.",
  clipping: "Some samples hit the maximum level (clipping), which distorts speech. Lower the microphone input volume.",
  quiet_speech:
    "Speech was below the level Jarvis counts as speech. Move closer to the microphone or raise its input volume.",
  quiet_phase_speech:
    "During the quiet part, Jarvis's speech detector counted some sound as speech. In a conversation, sound like that can interrupt Jarvis. " +
    "Nearby voices, music, typing or a sudden noise can cause it; steady noise also counts for the first few seconds while the detector adapts to it.",
  loud_background:
    "The background was as loud as the quietest speech Jarvis listens for, but the detector did not count it as speech. " +
    "Speak a little louder or closer so your speech stays well above it.",
  low_margin:
    "Speech was less than 6 dB above the background, so Jarvis may not tell them apart. Move closer or reduce background noise.",
  no_speech_detected:
    "Jarvis's speech detector confirmed no speech. Speak continuously for a few seconds, a little louder or closer.",
};

export const CREDENTIAL_TEXT: Readonly<Record<CredentialErrorCode, string>> = {
  unavailable:
    "The system keyring is not available. Jarvis needs a Secret Service keyring (GNOME Keyring, KWallet) " +
    "and libsecret's secret-tool at /usr/bin/secret-tool in a desktop session.",
  not_found: "No key is stored for this provider, or the keyring stayed locked.",
  no_consent: "The connection was not approved.",
  invalid_destination: "The selected voice model is not valid.",
  invalid_secret: "That key is empty, too long or contains spaces or control characters.",
  store_failed: "The keyring did not store the key.",
  timeout: "The keyring did not answer in time.",
  aborted: "The keyring request was cancelled.",
};

export const PROFILE_ERROR_TEXT: Readonly<Record<ProfileFileError["code"], string>> = {
  relative_path: "The profile path is not absolute. Set HOME or XDG_CONFIG_HOME to an absolute directory.",
  symlink: "The profile path goes through a symbolic link Jarvis does not trust.",
  untrusted_ancestor: "A directory above the profile can be changed by another user.",
  not_regular_file: "The profile is not a regular file.",
  not_directory: "The profile directory is not a directory.",
  wrong_owner: "The profile belongs to another user.",
  insecure_permissions: "Other users can read or change the profile. Make it owner-only (chmod 600).",
  too_large: "The profile file is too large.",
  invalid_utf8: "The profile is not valid UTF-8.",
  invalid_profile: "The profile is not valid. Fix or remove it, then run jarvis setup.",
  io_error: "The profile could not be read or written.",
};

export const PERMISSIONS_ERROR_TEXT: Readonly<Record<PermissionsFileError["code"], string>> = {
  relative_path: "The permissions path is not absolute. Set HOME or XDG_CONFIG_HOME to an absolute directory.",
  symlink: "The permissions path goes through a symbolic link Jarvis does not trust.",
  untrusted_ancestor: "A directory above the permissions file can be changed by another user.",
  not_regular_file: "The permissions file is not a regular file.",
  not_directory: "The permissions directory is not a directory.",
  wrong_owner: "The permissions file belongs to another user.",
  insecure_permissions: "Other users can read or change the permissions file. Make it owner-only (chmod 600).",
  too_large: "The permissions file is too large.",
  invalid_utf8: "The permissions file is not valid UTF-8.",
  invalid_permissions: "Saved permissions are invalid. Fix or remove the permissions file; Jarvis will not replace it automatically.",
  io_error: "Saved permissions could not be read or written.",
};

export const INPUT_PREFERENCES_ERROR_TEXT: Readonly<Record<InputPreferencesFileError["code"], string>> = {
  relative_path: "The input-preferences path is not absolute. Set HOME or XDG_CONFIG_HOME to an absolute directory.",
  symlink: "The input-preferences path goes through a symbolic link Jarvis does not trust.",
  untrusted_ancestor: "A directory above the input preferences can be changed by another user.",
  not_regular_file: "The input preferences are not a regular file.",
  not_directory: "The input-preferences directory is not a directory.",
  wrong_owner: "The input preferences belong to another user.",
  insecure_permissions: "Other users can read or change the input preferences. Make them owner-only (chmod 600).",
  too_large: "The input-preferences file is too large.",
  invalid_utf8: "The input preferences are not valid UTF-8.",
  invalid_input_preferences: "Saved input preferences are invalid. Jarvis will not replace them automatically.",
  io_error: "Input preferences could not be read or written.",
};

export const PATH_ERROR_TEXT: Readonly<Record<LocalPathError["code"] | OwnershipError["code"], string>> = {
  unavailable: "XDG_RUNTIME_DIR is not set or missing. Run Jarvis inside a normal login session.",
  relative_path: "A runtime path is not absolute.",
  symlink: "The runtime directory goes through a symbolic link.",
  untrusted_ancestor: "A directory above the runtime directory can be changed by another user.",
  not_directory: "The runtime path is not a directory.",
  not_regular_file: "An unexpected file is in the runtime directory.",
  wrong_owner: "The runtime directory belongs to another user.",
  insecure_permissions: "The runtime directory is readable by other users.",
  path_too_long: "The runtime directory path is too long for a local socket.",
  io_error: "The runtime directory could not be used.",
  contended: "Jarvis is already running or checking audio with this profile. Stop it first: jarvis shutdown, or end the audio check.",
  not_running: "Jarvis is not running. Start it with: jarvis run",
};

/** Control transport failures, both from sending and from the owner's answer. */
export const CONTROL_ERROR_TEXT: Readonly<
  Record<"not_running" | "timeout" | "aborted" | "too_large" | "invalid_response" | "rejected" | "failed", string>
> = {
  not_running: "Jarvis is not running. Start it with: jarvis run",
  timeout: "Jarvis did not answer in time.",
  aborted: "The request was cancelled.",
  too_large: "The request or answer was too large.",
  invalid_response: "Jarvis sent an answer this command does not understand.",
  rejected: "Jarvis rejected the request.",
  failed: "Jarvis could not complete the request.",
};
