import type { ProfileFileError } from "@jarvis/configuration/files";
import type { EndReason, EngineState, Finalization, ProviderFailure, StartRejection } from "@jarvis/core";
import type { ConversationEvidence } from "@jarvis/providers";
import type { CredentialErrorCode, LocalPathError, OwnershipError } from "@jarvis/security";
import type { VoiceErrorCode, VoiceFaultSource } from "@jarvis/voice";

/**
 * Every fixed sentence the CLI shows for an engine, provider or security code. Each table is
 * keyed by the full union it explains, so a new code fails the build until it has copy, and
 * the tables' keys are the runtime value lists the control contract validates against.
 */

export const INTRODUCTION =
  "I'm Jarvis. I can answer questions and talk things through with you, in English or Persian. " +
  "I can't browse, sign in to accounts, set timers or take other actions in this version.";

export const STATE_TEXT: Readonly<Record<EngineState, string>> = {
  disarmed: "ready",
  standby: "standby: listening on this computer for “Hey Jarvis”",
  muted: "microphone muted",
  connecting: "connecting",
  active: "in a conversation",
  revoking: "ending the conversation",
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

export const FINALIZATION_TEXT: Readonly<Record<Finalization, string | null>> = {
  confirmed: null,
  not_connected: null,
  unconfirmed: "The provider did not confirm the close in time. Jarvis closed the connection on this computer.",
};

/** Why a command was refused: the engine's start refusals plus the CLI's own. */
export type Refusal = StartRejection | "shut_down" | "no_wake" | "no_conversation";

export const REFUSAL_TEXT: Readonly<Record<Refusal, string>> = {
  muted: "The microphone is muted. Unmute it first.",
  busy: "A conversation is already open or ending.",
  not_configured: "No voice model is selected. Run: jarvis setup",
  provider_unavailable: "The selected voice model is not available in this version. Run: jarvis models",
  interrupted: "Another command changed the state first.",
  shut_down: "Jarvis is shutting down.",
  no_wake: "Standby needs the wake word models. Restart with: jarvis run --wake-models <directory>",
  no_conversation: "No conversation is open.",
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
  contended: "Jarvis is already running with this profile. Stop it first: jarvis shutdown",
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
