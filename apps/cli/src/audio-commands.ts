import { AUDIO_FORMAT, type AudioFrame } from "@jarvis/core";
import {
  emptyInputPreferences,
  withInputProfile,
} from "@jarvis/configuration";
import { loadInputPreferences, saveInputPreferences } from "@jarvis/configuration/files";
import {
  AUDIO_CHECK,
  assessCheck,
  checkMeters,
  type CheckMeasurements,
  createLinuxVoice,
  type InputVolumeErrorCode,
  type InputVolumeOptions,
  type InputVolumeSnapshot,
  type LinuxVoice,
  readInputVolume,
  restoreInputVolume,
  setInputVolume,
  VoiceError,
} from "@jarvis/voice";

import { AUDIO_CHECK_FINDING_TEXT, INPUT_PREFERENCES_ERROR_TEXT, VOICE_ERROR_TEXT } from "./copy.js";
import { type TerminalInput, isYes } from "./input.js";
import { PermissionStorageError, PermissionStore, permissionAnswer } from "./permissions.js";
import type { CliPorts } from "./ports.js";
import { locateProfile, type ProfileLocation, whileOwned } from "./profile-access.js";

const ANSWER_MS = 60_000;
const CALIBRATION_ATTEMPTS = 4;
const CALIBRATION_STEP = 0.05;
const FIRST_PHASE_SLACK_MS = 4_000;
const PHASE_SLACK_MS = 1_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const VOLUME_ERROR_TEXT: Readonly<Record<InputVolumeErrorCode, string>> = {
  cancelled: "Input-volume inspection was cancelled.",
  unavailable: "PipeWire's wpctl could not be started. Install the WirePlumber tools.",
  timeout: "PipeWire did not answer in time. No further volume change was attempted.",
  malformed_output: "PipeWire returned input information Jarvis could not validate.",
  ambiguous_input: "Jarvis could not identify exactly one capture source. No volume was changed.",
  not_microphone: "The selected source is not a safe microphone input (a monitor or output is never adjusted).",
  unsafe_volume: "The input volume is outside Jarvis's safe range above 0% and up to 100%. No volume was changed.",
  device_changed: "The input device changed. Jarvis will not apply a level saved for another input.",
  manual_change: "The input volume changed outside Jarvis. Jarvis will leave your manual setting alone.",
  write_failed: "PipeWire refused or did not complete the volume operation.",
  readback_mismatch: "PipeWire did not confirm the requested volume. No further adjustment was attempted.",
};

/** List saved levels and the independent automation switch. This performs no device I/O. */
export async function audioProfiles(ports: CliPorts): Promise<number> {
  return withLocation(ports, async (location) => {
    const loaded = await loadInputPreferences(location.inputPreferences);
    if (!loaded.ok) {
      ports.stderr.line(INPUT_PREFERENCES_ERROR_TEXT[loaded.error.code]);
      return 1;
    }
    ports.stdout.line(`Automatic per-input volume while Jarvis captures: ${loaded.preferences.automaticVolume ? "on" : "off"}`);
    if (loaded.preferences.profiles.length === 0) {
      ports.stdout.line("Saved input levels: none");
      return 0;
    }
    ports.stdout.line("Saved input levels (opaque stable identities, not raw hardware names or transient IDs):");
    for (const profile of loaded.preferences.profiles) {
      ports.stdout.line(`  input ${profile.identity.slice(0, 12)}: ${percent(profile.volume)}%`);
    }
    return 0;
  });
}

/** Forget every saved level and disable automation. No device is queried or changed. */
export async function audioReset(ports: CliPorts): Promise<number> {
  return withLocation(ports, async (location) => {
    const saved = await saveInputPreferences(location.inputPreferences, emptyInputPreferences());
    if (!saved.ok) {
      ports.stderr.line(INPUT_PREFERENCES_ERROR_TEXT[saved.error.code]);
      return 1;
    }
    ports.stdout.line("Saved input levels removed and automatic volume disabled. Current system volume was not changed.");
    return 0;
  });
}

/** Read the actual selected source gain and save it only after two explicit choices. */
export async function audioSaveCurrent(ports: CliPorts): Promise<number> {
  const prepared = interactive(ports, "jarvis audio save-current needs a terminal for its save and automation choices.");
  if (!prepared.ok) {
    return 1;
  }
  const stopListening = prepared.input.listen(() => undefined);
  try {
    return await withLocation(ports, async (location) => {
      const options = volumeOptions(ports);
      if (options === null) {
        ports.stderr.line("Saving an input level needs the Linux voice adapter.");
        return 1;
      }
      const read = await readInputVolume(options);
      if (!read.ok) {
        ports.stderr.line(VOLUME_ERROR_TEXT[read.error]);
        return 1;
      }
      ports.stdout.line(
        `Current input: input ${read.value.identity.slice(0, 12)}, ${percent(read.value.volume)}%. ` +
          "No microphone audio was opened and no provider was contacted.",
      );
      if (!(await yes(ports, prepared.input, "Save this level for this input? yes/no [no]: ", AbortSignal.timeout(ANSWER_MS)))) {
        ports.stdout.line("Nothing was saved. System volume was not changed.");
        return 1;
      }
      const preferences = await loadInputPreferences(location.inputPreferences);
      if (!preferences.ok) {
        ports.stderr.line(INPUT_PREFERENCES_ERROR_TEXT[preferences.error.code]);
        return 1;
      }
      const automatic = await automaticChoice(
        ports,
        prepared.input,
        preferences.preferences.automaticVolume,
        AbortSignal.timeout(ANSWER_MS),
      );
      if (automatic === null) {
        ports.stdout.line("Nothing was saved. System volume was not changed.");
        return 1;
      }
      const next = withInputProfile(preferences.preferences, {
        identity: read.value.identity,
        volume: read.value.volume,
      });
      if (next === null) {
        ports.stderr.line("The input-profile list is full. Run jarvis audio reset before saving different inputs.");
        return 1;
      }
      const saved = await saveInputPreferences(location.inputPreferences, { ...next, automaticVolume: automatic });
      if (!saved.ok) {
        ports.stderr.line(INPUT_PREFERENCES_ERROR_TEXT[saved.error.code]);
        return 1;
      }
      ports.stdout.line(
        `Saved ${percent(read.value.volume)}% for this input. Automatic volume is ${automatic ? "on" : "off"}. ` +
          "Inspect with jarvis audio profiles; reset with jarvis audio reset.",
      );
      return 0;
    });
  } finally {
    stopListening();
    prepared.input.close();
  }
}

/** Guided local measurement and bounded system-gain adjustment, with conditional restoration. */
export async function audioCalibrate(ports: CliPorts): Promise<number> {
  const prepared = interactive(ports, "jarvis audio calibrate needs a terminal: it asks before capture and system volume changes.");
  if (!prepared.ok) {
    return 1;
  }
  const stop = new AbortController();
  const removeSignals = watchSignals(stop);
  let stopListening = listenForEof(prepared.input, stop);
  let voice: LinuxVoice | undefined;
  let original: InputVolumeSnapshot | undefined;
  let applied = 0;
  let pending: number | undefined;
  let keep = false;
  try {
    return await withLocation(ports, async (location) => {
      const options = volumeOptions(ports);
      if (options === null) {
        ports.stderr.line("Calibration needs the Linux voice adapter.");
        return 1;
      }
      const source = ports.voice({ mode: "manual" });
      if (source.kind !== "linux") {
        ports.stderr.line("Calibration needs the Linux voice adapter.");
        return 1;
      }
      const read = await readInputVolume(options, stop.signal);
      if (!read.ok) {
        ports.stderr.line(VOLUME_ERROR_TEXT[read.error]);
        return 1;
      }
      original = read.value;
      applied = read.value.volume;
      try {
        voice = createLinuxVoice({
          wake: source.options.wake,
          inputTarget: read.value.nodeName,
          ...(source.options.outputTarget === undefined ? {} : { outputTarget: source.options.outputTarget }),
          ...(source.options.pwCat === undefined ? {} : { pwCat: source.options.pwCat }),
          ...(source.options.environment === undefined ? {} : { environment: source.options.environment }),
          onFault: (fault) => {
            ports.stderr.line(`The audio device stopped during calibration (${fault.code}).`);
          },
        });
      } catch (error) {
        ports.stderr.line(error instanceof VoiceError ? VOICE_ERROR_TEXT[error.code] : "Calibration could not start.");
        return 1;
      }
      const permissions = await PermissionStore.open(location.permissions);
      const allowed = await microphonePermission(ports, prepared.input, permissions, stop.signal);
      if (!allowed) {
        return 1;
      }
      ports.stdout.line("Calibration changes this input's system-wide volume in small steps. Other applications using it may hear the change.");
      ports.stdout.line("It never changes mute, speaker volume, default routing or any provider setting. You can decline the final level and restore the original.");
      if (
        !(await yes(
          ports,
          prepared.input,
          "Allow system-wide input-volume adjustments during this calibration? yes/no [no]: ",
          AbortSignal.any([stop.signal, AbortSignal.timeout(ANSWER_MS)]),
        ))
      ) {
        ports.stdout.line("Calibration stopped before capture or volume adjustment.");
        return 1;
      }

      // Consent prompts take over TerminalInput's single receiver. Restore persistent EOF
      // cancellation before capture; listen() immediately reports an input that already ended.
      stopListening();
      stopListening = listenForEof(prepared.input, stop);
      let working = read.value;
      let previousAdjustment: { readonly measurements: CheckMeasurements; readonly direction: "up" | "down" } | undefined;
      for (let attempt = 1; attempt <= CALIBRATION_ATTEMPTS; attempt++) {
        ports.stdout.line(`Measurement ${String(attempt)} of ${String(CALIBRATION_ATTEMPTS)} at ${percent(working.volume)}% input volume.`);
        if (!(await sameMeasuredInput(working, options, stop.signal))) {
          ports.stderr.line(VOLUME_ERROR_TEXT.manual_change);
          return 1;
        }
        const measured = await measure(voice, ports, stop);
        if (measured === "cancelled") {
          ports.stdout.line("Calibration cancelled. The microphone is closed.");
          return 1;
        }
        if (measured === "failed") {
          return 1;
        }
        if (!(await sameMeasuredInput(working, options, stop.signal))) {
          ports.stderr.line("The input source or gain changed during measurement. Jarvis will not certify or overwrite your manual setting.");
          return 1;
        }
        reportMeasurements(ports, measured);
        const findings = assessCheck(measured);
        if (findings.length === 0) {
          ports.stdout.line("Verified: speech is clear of clipping, above Jarvis's threshold and sufficiently above the measured background.");
          keep = await saveCalibrated(ports, prepared.input, location, working, options, stop.signal);
          if (!keep) {
            ports.stdout.line("The calibrated level was not saved. Jarvis will conditionally restore the original level.");
          }
          return keep ? 0 : 1;
        }
        if (previousAdjustment !== undefined && !usefulImprovement(previousAdjustment.measurements, measured, previousAdjustment.direction)) {
          ports.stdout.line("The latest adjustment did not improve the measured signal. Calibration stopped instead of making another unjustified change.");
          return 1;
        }
        for (const finding of findings) {
          ports.stdout.line(`- ${AUDIO_CHECK_FINDING_TEXT[finding]}`);
        }
        const direction = adjustmentDirection(measured);
        if (direction === "stop" || attempt === CALIBRATION_ATTEMPTS) {
          ports.stdout.line("No safe further adjustment is justified. Fix the reported audio condition or use jarvis audio save-current after setting the level yourself.");
          return 1;
        }
        const candidate = direction === "down" ? working.volume - CALIBRATION_STEP : working.volume + CALIBRATION_STEP;
        const next = Math.round(candidate * 1_000) / 1_000;
        if (next <= 0 || next > 1 || Math.abs(next - working.volume) < CALIBRATION_STEP / 2) {
          ports.stdout.line("The safe adjustment range is exhausted. No further change was made.");
          return 1;
        }
        previousAdjustment = { measurements: measured, direction };
        // The child may write and then be cancelled before exit/readback. Keep that attempted
        // value separate from the last confirmed one so either state can be restored safely.
        pending = next;
        const changed = await setInputVolume(working, next, options, stop.signal);
        if (!changed.ok) {
          ports.stderr.line(VOLUME_ERROR_TEXT[changed.error]);
          return 1;
        }
        working = { ...working, volume: next };
        applied = next;
        pending = undefined;
        ports.stdout.line(`Adjusted to ${percent(next)}% and verified the readback. Remeasuring fresh local audio.`);
      }
      return 1;
    }, async () => {
      await voice?.close();
      if (!keep && original !== undefined) {
        const restored = await restoreCalibration(original, applied, pending, volumeOptions(ports) ?? {});
        if (!restored.ok) {
          ports.stderr.line(`Original volume was not restored: ${VOLUME_ERROR_TEXT[restored.error]}`);
        } else if ((pending ?? applied) !== original.volume) {
          ports.stdout.line("Original input volume restored and verified. Your mute setting was not changed.");
        }
      }
    });
  } finally {
    stopListening();
    removeSignals();
    prepared.input.close();
  }
}

async function restoreCalibration(
  original: InputVolumeSnapshot,
  confirmed: number,
  pending: number | undefined,
  options: InputVolumeOptions,
): ReturnType<typeof restoreInputVolume> {
  if (pending !== undefined && pending !== confirmed) {
    const attempted = await restoreInputVolume(original, pending, options);
    if (attempted.ok || attempted.error !== "manual_change") {
      return attempted;
    }
    // A later pending write may never have happened. Fall back to the previous value Jarvis
    // confirmed, not to an unrelated manual gain; the second compare-and-set remains mandatory.
  }
  return restoreInputVolume(original, confirmed, options);
}

async function saveCalibrated(
  ports: CliPorts,
  input: TerminalInput,
  location: ProfileLocation,
  snapshot: InputVolumeSnapshot,
  options: InputVolumeOptions,
  signal: AbortSignal,
): Promise<boolean> {
  if (!(await yes(ports, input, `Save the verified ${percent(snapshot.volume)}% level for this input? yes/no [no]: `, AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MS)])))) {
    return false;
  }
  const loaded = await loadInputPreferences(location.inputPreferences);
  if (!loaded.ok) {
    ports.stderr.line(INPUT_PREFERENCES_ERROR_TEXT[loaded.error.code]);
    return false;
  }
  const automatic = await automaticChoice(
    ports,
    input,
    loaded.preferences.automaticVolume,
    AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MS)]),
  );
  if (automatic === null || signal.aborted) {
    return false;
  }
  if (!(await sameMeasuredInput(snapshot, options, signal))) {
    ports.stderr.line("The input source or gain changed before saving. Nothing was saved and your manual setting was preserved.");
    return false;
  }
  const next = withInputProfile(loaded.preferences, {
    identity: snapshot.identity,
    volume: snapshot.volume,
  });
  if (next === null) {
    ports.stderr.line("The input-profile list is full. Run jarvis audio reset before saving different inputs.");
    return false;
  }
  const saved = await saveInputPreferences(location.inputPreferences, { ...next, automaticVolume: automatic });
  if (!saved.ok) {
    ports.stderr.line(INPUT_PREFERENCES_ERROR_TEXT[saved.error.code]);
    return false;
  }
  if (wasAborted(signal)) {
    const recovered = await saveInputPreferences(location.inputPreferences, loaded.preferences, { recovery: loaded.preferences });
    if (!recovered.ok) {
      ports.stderr.line(`Cancellation recovery failed: ${INPUT_PREFERENCES_ERROR_TEXT[recovered.error.code]}`);
    }
    return false;
  }
  ports.stdout.line(`Saved. Automatic volume is ${automatic ? "on" : "off"}. The microphone remains closed.`);
  return true;
}

async function sameMeasuredInput(snapshot: InputVolumeSnapshot, options: InputVolumeOptions, signal: AbortSignal): Promise<boolean> {
  const current = await readInputVolume({ ...options, inputTarget: snapshot.nodeName }, signal);
  return (
    current.ok &&
    current.value.id === snapshot.id &&
    current.value.identity === snapshot.identity &&
    current.value.nodeName === snapshot.nodeName &&
    current.value.deviceName === snapshot.deviceName &&
    Math.abs(current.value.volume - snapshot.volume) <= 0.005
  );
}

function usefulImprovement(before: CheckMeasurements, after: CheckMeasurements, direction: "up" | "down"): boolean {
  const clippedBefore = before.quiet.clippedSamples + before.speech.clippedSamples;
  const clippedAfter = after.quiet.clippedSamples + after.speech.clippedSamples;
  if (direction === "down") {
    return clippedAfter < clippedBefore || after.speech.peakDbfs < before.speech.peakDbfs - 0.1;
  }
  return after.speech.loudRmsDbfs > before.speech.loudRmsDbfs + 0.1 && clippedAfter <= clippedBefore;
}

function adjustmentDirection(measurements: CheckMeasurements): "up" | "down" | "stop" {
  const findings = assessCheck(measurements);
  if (
    findings.some((finding) =>
      ["insufficient_audio", "dropped_audio", "no_signal", "quiet_phase_speech", "loud_background", "low_margin", "no_speech_detected"].includes(finding),
    )
  ) {
    return "stop";
  }
  if (findings.includes("clipping")) {
    return "down";
  }
  if (
    findings.length === 1 &&
    findings[0] === "quiet_speech" &&
    measurements.speech.audibleFrames > 0 &&
    measurements.speech.speechFrames > 0
  ) {
    return "up";
  }
  return "stop";
}

async function measure(
  voice: LinuxVoice,
  ports: CliPorts,
  stop: AbortController,
): Promise<CheckMeasurements | "cancelled" | "failed"> {
  const { quiet, speech } = checkMeters();
  ports.stdout.line(`Part 1: stay quiet for ${String((AUDIO_CHECK.quietFrames * AUDIO_FORMAT.frameMs) / 1_000)} seconds.`);
  const before = voice.metrics();
  const capture = voice.openCapture(() => undefined);
  const release = (): void => {
    capture.release();
  };
  stop.signal.addEventListener("abort", release, { once: true });
  try {
    const frames = capture.frames[Symbol.asyncIterator]();
    const first = await phase(voice, frames, quiet, AUDIO_CHECK.quietFrames, FIRST_PHASE_SLACK_MS, stop.signal, release);
    if (first !== "done") {
      if (!stop.signal.aborted) {
        ports.stderr.line("The microphone delivered too little audio in time. No volume was changed.");
      }
      return stop.signal.aborted ? "cancelled" : "failed";
    }
    ports.stdout.line(`Part 2: speak normally for ${String((AUDIO_CHECK.speechFrames * AUDIO_FORMAT.frameMs) / 1_000)} seconds, for example count from one to ten.`);
    const second = await phase(voice, frames, speech, AUDIO_CHECK.speechFrames, PHASE_SLACK_MS, stop.signal, release);
    if (second !== "done") {
      if (!stop.signal.aborted) {
        ports.stderr.line("The microphone delivered too little audio in time. No further volume change was attempted.");
      }
      return stop.signal.aborted ? "cancelled" : "failed";
    }

    return {
      quiet: quiet.levels(),
      speech: speech.levels(),
      droppedFrames: voice.metrics().captureDrops - before.captureDrops,
    };
  } catch (error) {
    if (error instanceof VoiceError) {
      ports.stderr.line(VOICE_ERROR_TEXT[error.code]);
      return "failed";
    }
    throw error;
  } finally {
    stop.signal.removeEventListener("abort", release);
    capture.release();
  }
}

async function phase(
  voice: LinuxVoice,
  frames: AsyncIterator<AudioFrame>,
  meter: ReturnType<typeof checkMeters>["quiet"],
  length: number,
  slackMs: number,
  signal: AbortSignal,
  onTimeout: () => void,
): Promise<"done" | "stopped"> {
  const timer = setTimeout(onTimeout, length * AUDIO_FORMAT.frameMs + slackMs);
  const dropsBefore = voice.metrics().captureDrops;
  let received = 0;
  try {
    while (received + voice.metrics().captureDrops - dropsBefore < length) {
      const next = await frames.next();
      if (next.done) {
        return "stopped";
      }
      meter.add(next.value.samples);
      next.value.samples.fill(0);
      received++;
      if (signal.aborted) {
        return "stopped";
      }
    }
    return "done";
  } finally {
    clearTimeout(timer);
  }
}

function reportMeasurements(ports: CliPorts, measurements: CheckMeasurements): void {
  ports.stdout.line(
    `Measured background ${measurements.quiet.rmsDbfs.toFixed(1)} dBFS, speech ${measurements.speech.loudRmsDbfs.toFixed(1)} dBFS, ` +
      `peak ${measurements.speech.peakDbfs.toFixed(1)} dBFS; ` +
      `${String(measurements.speech.clippedSamples + measurements.quiet.clippedSamples)} clipped samples, ` +
      `${String(measurements.droppedFrames)} dropped frames. dBFS is not a volume percentage.`,
  );
}

async function microphonePermission(ports: CliPorts, input: TerminalInput, permissions: PermissionStore, stop: AbortSignal): Promise<boolean> {
  ports.stdout.line("Calibration opens the selected microphone for fresh local quiet/speech measurements. Audio is measured in memory, never uploaded or retained.");
  try {
    const result = await permissions.authorize("microphoneCheck", AbortSignal.any([stop, AbortSignal.timeout(ANSWER_MS)]), async (signal) => {
      if (!(await input.fresh()) || signal.aborted) {
        return false;
      }
      ports.stdout.write("Microphone permission: once, process, always, or deny [deny] (yes means once): ");
      const event = await input.next(signal);
      return event.kind === "line" ? permissionAnswer(event.text, "once") : false;
    });
    if (result.allowed && result.saved) {
      ports.stdout.line("Saved audio-check microphone permission. This does not enable automatic volume.");
    }
    return result.allowed && !stop.aborted;
  } catch (error) {
    if (error instanceof PermissionStorageError) {
      ports.stderr.line("The permission could not be saved. The microphone was not opened.");
      return false;
    }
    throw error;
  }
}

function volumeOptions(ports: CliPorts): InputVolumeOptions | null {
  const source = ports.voice({ mode: "manual" });
  if (source.kind !== "linux") {
    return null;
  }
  return {
    ...(source.options.inputTarget === undefined ? {} : { inputTarget: source.options.inputTarget }),
    ...(source.options.environment === undefined ? {} : { environment: source.options.environment }),
    ...(source.options.inputVolume?.wpCtl === undefined ? {} : { wpCtl: source.options.inputVolume.wpCtl }),
  };
}

async function automaticChoice(ports: CliPorts, input: TerminalInput, current: boolean, signal: AbortSignal): Promise<boolean | null> {
  if (!(await input.fresh()) || signal.aborted) {
    return null;
  }
  ports.stdout.write(
    `Automatically apply saved levels only while Jarvis uses this microphone? yes/no [Enter keeps ${current ? "on" : "off"}]: `,
  );
  const event = await input.next(signal);
  if (event.kind !== "line") {
    ports.stdout.line();
    return null;
  }
  return event.text.trim() === "" ? current : isYes(event.text);
}

async function yes(ports: CliPorts, input: TerminalInput, question: string, signal: AbortSignal): Promise<boolean> {
  if (!(await input.fresh()) || signal.aborted) {
    return false;
  }
  ports.stdout.write(question);
  const event = await input.next(signal);
  if (event.kind !== "line") {
    ports.stdout.line();
    return false;
  }
  return isYes(event.text);
}

function interactive(ports: CliPorts, message: string): { readonly ok: true; readonly input: TerminalInput } | { readonly ok: false } {
  const input = ports.stdin();
  if (!input.interactive) {
    ports.stderr.line(message);
    return { ok: false };
  }
  return { ok: true, input };
}

async function withLocation(
  ports: CliPorts,
  action: (location: ProfileLocation) => Promise<number>,
  finish?: () => Promise<void>,
): Promise<number> {
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    ports.stderr.line(location.message);
    return 1;
  }
  const result = await whileOwned(location, async () => {
    try {
      return await action(location);
    } finally {
      await finish?.();
    }
  });
  if (typeof result === "number") {
    return result;
  }
  ports.stderr.line(result.message);
  return 1;
}

function listenForEof(input: TerminalInput, stop: AbortController): () => void {
  return input.listen((event) => {
    if (event.kind === "end") {
      stop.abort();
    }
  });
}

function watchSignals(stop: AbortController): () => void {
  const onSignal = (): void => {
    stop.abort();
  };
  for (const signal of SIGNALS) {
    process.on(signal, onSignal);
  }
  return () => {
    for (const signal of SIGNALS) {
      process.removeListener(signal, onSignal);
    }
  };
}

function wasAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function percent(volume: number): string {
  return String(Math.round(volume * 100));
}
