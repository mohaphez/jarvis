export {
  VoiceError,
  type VoiceErrorCode,
  type VoiceFault,
  type VoiceFaultCode,
  type VoiceFaultHandler,
  type VoiceFaultSource,
} from "./errors.js";
export {
  WAKE_THRESHOLD,
  createLinuxVoice,
  type LinuxVoice,
  type LinuxVoiceOptions,
  type WakeOption,
} from "./linux-voice.js";
export {
  readInputVolume,
  restoreInputVolume,
  setInputVolume,
  type InputIdentity,
  type InputVolumeErrorCode,
  type InputVolumeOptions,
  type InputVolumeProfile,
  type InputVolumeResult,
  type InputVolumeSnapshot,
  type InputVolumeStatus,
} from "./input-volume.js";
export type { VoiceMetrics } from "./metrics.js";
export {
  AUDIO_CHECK,
  type LevelMeter,
  assessCheck,
  checkMeters,
  speechMarginDb,
  type CheckFinding,
  type CheckMeasurements,
  type PhaseLevels,
} from "./audio-check.js";
export type { ReplayOutcome } from "./replay.js";
export type { TimerCue, VoiceCue } from "./cues.js";
export { remainingCue } from "./timer-phrases.js";
export { APPROVED_WAKE_MODELS, armWakeObserved, readWakeModels, type WakeArmOptions, type WakeScoreSample } from "./wake.js";
export {
  recommendWakeThreshold,
  WakeScoreAccumulator,
  type WakeScoreSummary,
} from "./wake-calibration.js";
