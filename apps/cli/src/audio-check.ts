import { AUDIO_FORMAT, type AudioCapture, type AudioFrame, type LocalVoice } from "@jarvis/core";
import {
  AUDIO_CHECK,
  assessCheck,
  type CheckMeasurements,
  checkMeters,
  createLinuxVoice,
  type LevelMeter,
  type LinuxVoice,
  type PhaseLevels,
  type ReplayOutcome,
  speechMarginDb,
  VoiceError,
  type VoiceFaultCode,
} from "@jarvis/voice";

import { AUDIO_CHECK_FINDING_TEXT, AUDIO_CHECK_FAULT_TEXT, VOICE_ERROR_TEXT } from "./copy.js";
import { type TerminalInput } from "./input.js";
import { PermissionStorageError, PermissionStore, permissionAnswer } from "./permissions.js";
import type { CliPorts } from "./ports.js";
import { locateProfile, whileOwned } from "./profile-access.js";

/** An unanswered question is withdrawn after this, and the microphone stays closed. */
const ANSWER_MS = 60_000;
/**
 * How far a phase may run past its length before it ends short: the first phase also covers
 * pw-cat's 3 s first-frame allowance. A device slower than real time therefore shows as missing audio.
 */
const FIRST_PHASE_SLACK_MS = 4_000;
const PHASE_SLACK_MS = 1_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const NOT_MEASURED = "not measured";
const EXIT_FORCED = 130;

const seconds = (frames: number): number => (frames * AUDIO_FORMAT.frameMs) / 1_000;

/** Why a phase ended before its length. */
type Stop = "cancelled" | "device_failed";

export interface AudioCheckOptions {
  /** Keep the speech phase in memory and play it once after the microphone closes. */
  readonly playback: boolean;
}

interface Phase {
  readonly meter: LevelMeter;
  /** Device frames the phase lasts. */
  readonly length: number;
  /** How far it may run past its length before it ends short. */
  readonly slackMs: number;
  /** Keep the frames for playback instead of zeroing them after measuring. */
  readonly keep: boolean;
}

/**
 * `jarvis audio check [--playback]`: measure the microphone on this computer only.
 *
 * Order: refuse without a terminal, take the profile lock (no `jarvis run` can hold the
 * microphone meanwhile, and none can start), create the voice adapter, ask, then quiet phase,
 * speech phase, close the microphone, report, and with `--playback` play the speech phase
 * once from memory. Every exit clears the kept frames, closes audio and releases the lock.
 * No profile is read, no key or provider is touched, and no audio or transcript is written to
 * disk. Only an explicit `always` permission choice is saved in the separate permissions file.
 */
export async function audioCheck(ports: CliPorts, options: AudioCheckOptions): Promise<number> {
  const input = ports.stdin();
  if (!input.interactive) {
    ports.stderr.line("jarvis audio check needs a terminal: it asks you there before it opens the microphone.");
    return 1;
  }
  // Read and discard from now on, so text typed ahead (before the question is shown) can
  // never answer it. The question takes over the input when it is asked.
  input.listen(() => undefined);
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    ports.stderr.line(location.message);
    return 1;
  }
  const result = await whileOwned(location, async () => {
    const permissions = await PermissionStore.open(location.permissions);
    if (!permissions.readable) {
      ports.stderr.line("Saved permissions are unsafe or invalid. Jarvis will ask, but cannot save an always choice.");
    }
    return new AudioCheck(ports, input, options.playback, permissions).run();
  });
  if (typeof result === "number") {
    return result;
  }
  ports.stderr.line(result.message);
  return 1;
}

class AudioCheck {
  readonly #ports: CliPorts;
  readonly #input: TerminalInput;
  readonly #playback: boolean;
  readonly #permissions: PermissionStore;
  readonly #stop = new AbortController();
  /** Speech-phase frames kept for `--playback` only. Zeroed on every exit. */
  readonly #kept: Int16Array[] = [];
  #capture: AudioCapture | undefined;
  /** The latest capture fault, reported by the adapter before the read fails. */
  #fault: VoiceFaultCode | undefined;
  /** A phase overran its time and closed the capture. */
  #timedOut = false;

  constructor(ports: CliPorts, input: TerminalInput, playback: boolean, permissions: PermissionStore) {
    this.#ports = ports;
    this.#input = input;
    this.#playback = playback;
    this.#permissions = permissions;
  }

  async run(): Promise<number> {
    const removeSignals = this.#watchSignals();
    let voice: LinuxVoice | undefined;
    let stopListening: (() => void) | undefined;
    try {
      const source = this.#ports.voice({ mode: "manual" });
      let voiceOptions: { inputTarget?: string; outputTarget?: string } = {};
      if (source.kind === "linux") {
        voiceOptions = source.options;
        try {
          voice = createLinuxVoice({
            ...source.options,
            onFault: (fault) => {
              this.#fault = fault.code;
            },
          });
        } catch (error) {
          this.#say(error instanceof VoiceError ? VOICE_ERROR_TEXT[error.code] : "The audio check could not start.");
          return 1;
        }
      } else {
        // Offline journeys may supply the same LinuxVoice interface without opening a device.
        voice = asAudioCheckVoice(source.voice) ?? undefined;
        if (voice === undefined) {
          this.#say("The audio check needs the Linux voice adapter.");
          return 1;
        }
      }
      const microphone = voiceOptions.inputTarget === undefined ? "the system default microphone" : "the microphone Jarvis is set to use";
      const speaker = voiceOptions.outputTarget === undefined ? "the system default speaker" : "the speaker Jarvis is set to use";
      if (!(await this.#consent(microphone, speaker))) {
        return 1;
      }
      // From here until the end, closing the input (Ctrl-D) cancels like a signal.
      stopListening = this.#input.listen((event) => {
        if (event.kind === "end") {
          this.#stop.abort();
        }
      });
      const measured = await this.#measure(voice);
      if (measured === "cancelled") {
        this.#say("Audio check cancelled. The microphone is closed and nothing was kept.");
        return 1;
      }
      this.#report(measured.measurements);
      if (measured.stop === "device_failed") {
        return 1;
      }
      if (!this.#playback) {
        return 0;
      }
      return await this.#replay(voice, speaker);
    } finally {
      this.#clearKept();
      this.#capture?.release();
      await voice?.close();
      stopListening?.();
      removeSignals();
    }
  }

  async #consent(microphone: string, speaker: string): Promise<boolean> {
    this.#say(`The audio check opens ${microphone} for about ${String(seconds(AUDIO_CHECK.quietFrames + AUDIO_CHECK.speechFrames))} seconds.`);
    this.#say("It measures levels on this computer only. Nothing is sent, saved or recorded, and no account or key is used.");
    if (this.#playback) {
      this.#say(
        `With --playback, the ${String(seconds(AUDIO_CHECK.speechFrames))}-second speech part stays in memory and plays once on ${speaker} ` +
          "after the microphone closes, then it is erased.",
      );
    }
    const answered = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(ANSWER_MS)]);
    try {
      const result = await this.#permissions.authorize("microphoneCheck", answered, async (signal) => {
        if (!(await this.#input.fresh()) || signal.aborted) {
          return false;
        }
        this.#ports.stdout.write("Microphone permission: once, process, always, or deny [deny] (yes means once): ");
        const event = await this.#input.next(signal);
        if (event.kind === "line") {
          const answer = permissionAnswer(event.text, "once");
          if (answer === false) {
            this.#say("Not approved. The microphone was not opened.");
          }
          return answer;
        }
        // The question's line has no newline yet.
        this.#ports.stdout.line();
        const reason = this.#stop.signal.aborted
          ? "Audio check cancelled."
          : answered.aborted
            ? `No answer within ${String(ANSWER_MS / 1_000)} seconds.`
            : "Input closed.";
        this.#say(`${reason} The microphone was not opened.`);
        return false;
      });
      if (result.allowed && result.saved) {
        this.#say("Saved: this local audio check may open the microphone without asking. Revoke with: jarvis permissions revoke microphone-check");
      }
      return result.allowed && !this.#stop.signal.aborted;
    } catch (error) {
      if (!(error instanceof PermissionStorageError)) {
        throw error;
      }
      this.#say("The permission could not be saved. The microphone was not opened.");
      return false;
    }
  }

  async #measure(voice: LinuxVoice): Promise<{ measurements: CheckMeasurements; stop: Stop | undefined } | "cancelled"> {
    const { quiet, speech } = checkMeters();
    const before = voice.metrics();
    let stop: Stop | undefined;
    try {
      if (this.#stop.signal.aborted) {
        return "cancelled";
      }
      this.#say(`Part 1 of 2: stay quiet for ${String(seconds(AUDIO_CHECK.quietFrames))} seconds. Starting now.`);
      const capture = voice.openCapture(() => undefined);
      this.#capture = capture;
      const frames = capture.frames[Symbol.asyncIterator]();
      const onStop = (): void => {
        capture.release();
      };
      this.#stop.signal.addEventListener("abort", onStop, { once: true });
      try {
        stop = await this.#phase(voice, frames, {
          meter: quiet,
          length: AUDIO_CHECK.quietFrames,
          slackMs: FIRST_PHASE_SLACK_MS,
          keep: false,
        });
        if (stop === undefined) {
          this.#say(
            `Part 2 of 2: speak normally for ${String(seconds(AUDIO_CHECK.speechFrames))} seconds, ` +
              "for example count from one to ten. Start now.",
          );
          stop = await this.#phase(voice, frames, {
            meter: speech,
            length: AUDIO_CHECK.speechFrames,
            slackMs: PHASE_SLACK_MS,
            keep: this.#playback,
          });
        }
      } finally {
        this.#stop.signal.removeEventListener("abort", onStop);
        capture.release();
        this.#capture = undefined;
      }
    } catch (error) {
      if (!(error instanceof VoiceError)) {
        throw error;
      }
      this.#say(VOICE_ERROR_TEXT[error.code]);
      stop = "device_failed";
    }
    if (this.#stop.signal.aborted) {
      return "cancelled";
    }
    if (this.#timedOut) {
      this.#say("The microphone delivered too little audio in time.");
    }
    this.#say("Microphone closed.");
    const after = voice.metrics();
    return {
      measurements: {
        quiet: quiet.levels(),
        speech: speech.levels(),
        droppedFrames: after.captureDrops - before.captureDrops,
      },
      stop,
    };
  }

  /**
   * Read until `length` device frames were received or dropped, the capture ends or fails, or
   * the phase runs `slackMs` past its length. Each frame is measured, then kept only
   * when `keep` is set, otherwise zeroed at once.
   */
  async #phase(
    voice: LinuxVoice,
    frames: AsyncIterator<AudioFrame>,
    { meter, length, slackMs, keep }: Phase,
  ): Promise<Stop | undefined> {
    const capture = this.#capture;
    const timeout = setTimeout(
      () => {
        this.#timedOut = true;
        capture?.release();
      },
      length * AUDIO_FORMAT.frameMs + slackMs,
    );
    const dropsBefore = voice.metrics().captureDrops;
    let received = 0;
    try {
      // Dropped frames count toward the phase: it follows the device clock, not the reader.
      while (received + voice.metrics().captureDrops - dropsBefore < length) {
        let next;
        try {
          next = await frames.next();
        } catch (error) {
          if (error instanceof VoiceError && error.code === "device_fault") {
            this.#say(this.#fault === undefined ? VOICE_ERROR_TEXT.device_fault : AUDIO_CHECK_FAULT_TEXT[this.#fault]);
            return "device_failed";
          }
          throw error;
        }
        if (next.done === true) {
          return this.#stop.signal.aborted ? "cancelled" : "device_failed";
        }
        meter.add(next.value.samples);
        if (keep) {
          this.#kept.push(next.value.samples);
        } else {
          next.value.samples.fill(0);
        }
        received++;
      }
      return undefined;
    } finally {
      clearTimeout(timeout);
    }
  }

  #report(measurements: CheckMeasurements): void {
    const { quiet, speech } = measurements;
    const lines = [
      "",
      "Results (measured on this computer; levels in dBFS, 0 is the loudest possible):",
      `  Background (part 1):  ${
        quiet.frames === 0
          ? NOT_MEASURED
          : `${dbfs(quiet.rmsDbfs)} average, ${dbfs(quiet.loudRmsDbfs)} in the loudest quarter, ${dbfs(quiet.peakDbfs)} peak`
      }`,
      `  Speech (part 2):      ${
        speech.frames === 0 ? NOT_MEASURED : `${dbfs(speech.loudRmsDbfs)} in the loudest quarter, ${dbfs(speech.peakDbfs)} peak`
      }`,
      `  Speech above background: ${quiet.frames > 0 && speech.frames > 0 ? `${speechMarginDb(measurements).toFixed(1)} dB` : NOT_MEASURED}`,
      `  Clipped samples: ${String(quiet.clippedSamples + speech.clippedSamples)}`,
      `  Audio received: ${String(quiet.frames + speech.frames)} of ${String(AUDIO_CHECK.quietFrames + AUDIO_CHECK.speechFrames)} frames of 20 ms, ` +
        `${String(measurements.droppedFrames)} dropped`,
      "  Frames Jarvis's speech detector counted as speech:",
      `    Quiet part (part 1):  ${detected(quiet)}`,
      `    Speech part (part 2): ${detected(speech)}`,
      "",
    ];
    const findings = assessCheck(measurements);
    lines.push(...(findings.length === 0 ? [AUDIO_CHECK_FINDING_TEXT.none] : findings.map((finding) => `- ${AUDIO_CHECK_FINDING_TEXT[finding]}`)));
    lines.push(
      "These numbers show level, background, clipping and what Jarvis's own speech detector counted. " +
        "They do not measure recognition accuracy, echo, delay or how a provider hears you.",
    );
    for (const line of lines) {
      this.#ports.stdout.line(line);
    }
  }

  async #replay(voice: LinuxVoice, speaker: string): Promise<number> {
    if (this.#kept.length === 0) {
      this.#say("Nothing was captured to play back.");
      return 1;
    }
    this.#say(`Playing the speech part once on ${speaker}…`);
    let outcome: ReplayOutcome;
    try {
      outcome = await voice.replay(this.#kept, this.#stop.signal);
    } catch (error) {
      this.#say(error instanceof VoiceError ? VOICE_ERROR_TEXT[error.code] : "Playback could not start.");
      return 1;
    } finally {
      this.#clearKept();
    }
    switch (outcome.kind) {
      case "played":
        this.#say("Playback finished. The captured audio was erased from memory.");
        return 0;
      case "cancelled":
        this.#say("Playback cancelled. The captured audio was erased from memory.");
        return 1;
      case "failed":
        this.#say(`${AUDIO_CHECK_FAULT_TEXT[outcome.code]} The captured audio was erased from memory.`);
        return 1;
    }
  }

  #clearKept(): void {
    for (const frame of this.#kept) {
      frame.fill(0);
    }
    this.#kept.length = 0;
  }

  #say(text: string): void {
    this.#ports.stdout.line(text);
  }

  /** A signal cancels the check through its normal cleanup; a second one exits at once. */
  #watchSignals(): () => void {
    let signalled = false;
    const onSignal = (): void => {
      if (signalled) {
        process.exit(EXIT_FORCED);
      }
      signalled = true;
      this.#stop.abort();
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
}

function asAudioCheckVoice(voice: LocalVoice): LinuxVoice | null {
  const candidate = voice as Partial<LinuxVoice>;
  return typeof candidate.metrics === "function" && typeof candidate.replay === "function" && typeof candidate.close === "function"
    ? (candidate as LinuxVoice)
    : null;
}

function detected(phase: PhaseLevels): string {
  return phase.frames === 0 ? NOT_MEASURED : `${String(phase.speechFrames)} of ${String(phase.frames)}`;
}

function dbfs(value: number): string {
  return `${value.toFixed(1)} dBFS`;
}
