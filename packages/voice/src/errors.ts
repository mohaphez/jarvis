/**
 * Synchronous failures. They carry a code only; nothing derived from paths, device names or
 * audio is included in the message.
 * - `invalid_option`: an option failed validation (`detail` names the option).
 * - `unsupported_platform`: not Linux or not little-endian.
 * - `pw_cat_unavailable`: the pw-cat executable is missing or not executable.
 * - `wake_model_unavailable`: a wake model file is missing, not a regular file or unreadable.
 * - `wake_model_rejected`: a wake model file is too large or its SHA-256 digest is not approved.
 * - `capture_busy`: session capture is already open.
 * - `playback_without_capture`: playback needs the open session capture as its clock.
 * - `playback_busy`: session playback is already open.
 * - `device_fault`: a read failed because the device faulted (`detail` is the fault code).
 * - `closed`: the voice adapter was closed.
 */
export type VoiceErrorCode =
  | "invalid_option"
  | "unsupported_platform"
  | "pw_cat_unavailable"
  | "wake_model_unavailable"
  | "wake_model_rejected"
  | "capture_busy"
  | "playback_without_capture"
  | "playback_busy"
  | "device_fault"
  | "closed";

export class VoiceError extends Error {
  readonly code: VoiceErrorCode;
  readonly detail: string | undefined;

  constructor(code: VoiceErrorCode, detail?: string) {
    super(detail === undefined ? `voice: ${code}` : `voice: ${code} (${detail})`);
    this.name = "VoiceError";
    this.code = code;
    this.detail = detail;
  }
}

/** Where an asynchronous device fault happened. */
export type VoiceFaultSource = "wake" | "capture" | "playback";

/**
 * Asynchronous faults after a resource opened. The adapter has already stopped the affected
 * resource; the host decides what the session does (normally `engine.stop()` for capture and
 * playback, and leaving wake disarmed for wake).
 * - `spawn_failed`: pw-cat could not start.
 * - `device_exited`: pw-cat exited on its own (device lost, permission revoked, server gone).
 * - `device_stalled`: no capture frame in time, or playback stopped accepting audio.
 * - `wake_failed`: the wake model could not load or inference failed.
 * - `invalid_score`: the wake model returned a value outside 0..1.
 */
export type VoiceFaultCode = "spawn_failed" | "device_exited" | "device_stalled" | "wake_failed" | "invalid_score";

export interface VoiceFault {
  readonly source: VoiceFaultSource;
  readonly code: VoiceFaultCode;
}

export type VoiceFaultHandler = (fault: VoiceFault) => void;
