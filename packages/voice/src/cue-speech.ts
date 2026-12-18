import { spawn } from "node:child_process";

import { AUDIO_FORMAT } from "@jarvis/core";

import { FRAME_SAMPLES, SILENCE_PEAK } from "./pcm.js";

const ESPEAK_NG = "/usr/bin/espeak-ng";
const WAV_HEADER_BYTES = 44;
const ESPEAK_STREAM_DATA_BYTES = 0x7ffff000;
/** Fixed local speech is never longer than two seconds or slower than 1.5 seconds to produce. */
const MAX_SPEECH_SECONDS = 2;
const MAX_WAV_BYTES = 256 * 1024;
const SPEECH_TIMEOUT_MS = 1_500;
const KILL_GRACE_MS = 100;
const PHRASES = {
  connected: "I'm here",
  "timer-started": "Timer started",
  "check-in": "Do you want to keep talking?",
} as const;

export type SpokenCue = keyof typeof PHRASES;
export type CueSpeech = (cue: SpokenCue, signal: AbortSignal) => Promise<readonly Int16Array[] | undefined>;

/**
 * The one supported offline speech path. eSpeak NG writes a WAV to stdout; only the fixed
 * phrases above cross the process boundary. No environment, shell, arbitrary text, recording or
 * device selection is accepted. A missing binary or any bad result selects generated PCM.
 */
export const synthesizeCue: CueSpeech = (cue, signal) => {
  if (signal.aborted) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const child = spawn(ESPEAK_NG, ["--stdout", "-v", "en-us", "-s", "160", PHRASES[cue]], {
      env: {},
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let stopping = false;
    let kill: NodeJS.Timeout | undefined;

    const settle = (frames: readonly Int16Array[] | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (kill !== undefined) {
        clearTimeout(kill);
      }
      signal.removeEventListener("abort", stop);
      child.stdout.removeAllListeners("data");
      resolve(frames);
    };
    const stop = (): void => {
      if (settled || stopping) {
        return;
      }
      stopping = true;
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        child.kill("SIGTERM");
        kill = setTimeout(() => {
          child.kill("SIGKILL");
          settle(undefined);
        }, KILL_GRACE_MS);
      } else {
        settle(undefined);
      }
    };
    const timeout = setTimeout(stop, SPEECH_TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", () => {
      settle(undefined);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || stopping) {
        return;
      }
      bytes += chunk.length;
      if (bytes > MAX_WAV_BYTES) {
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stdout.on("error", stop);
    child.once("close", (code) => {
      if (settled) {
        return;
      }
      if (stopping || signal.aborted || code !== 0) {
        settle(undefined);
        return;
      }
      settle(decodeWav(Buffer.concat(chunks, bytes)));
    });
  });
};

/** Validate PCM WAV and resample its fixed mono stream to the session's 48 kHz frame format. */
function decodeWav(wav: Buffer): readonly Int16Array[] | undefined {
  if (
    wav.length <= WAV_HEADER_BYTES ||
    wav.length % 2 !== 0 ||
    wav.toString("latin1", 0, 4) !== "RIFF" ||
    wav.toString("latin1", 8, 16) !== "WAVEfmt " ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt16LE(32) !== 2 ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString("latin1", 36, 40) !== "data"
  ) {
    return undefined;
  }
  const data = wav.subarray(WAV_HEADER_BYTES);
  const declaredBytes = wav.readUInt32LE(40);
  if (
    wav.readUInt32LE(4) !== declaredBytes + WAV_HEADER_BYTES - 8 ||
    (declaredBytes !== data.length && declaredBytes !== ESPEAK_STREAM_DATA_BYTES)
  ) {
    return undefined;
  }
  const sampleRate = wav.readUInt32LE(24);
  if (sampleRate < 8_000 || sampleRate > 48_000 || wav.readUInt32LE(28) !== sampleRate * 2) {
    return undefined;
  }
  const inputSamples = data.length / 2;
  const outputSamples = Math.floor((inputSamples * AUDIO_FORMAT.sampleRate) / sampleRate);
  if (outputSamples === 0 || outputSamples > MAX_SPEECH_SECONDS * AUDIO_FORMAT.sampleRate) {
    return undefined;
  }
  const samples = new Int16Array(outputSamples);
  let audible = false;
  for (let index = 0; index < outputSamples; index++) {
    const source = Math.floor((index * sampleRate) / AUDIO_FORMAT.sampleRate);
    const sample = data.readInt16LE(source * 2);
    samples[index] = sample;
    if (sample > SILENCE_PEAK || sample < -SILENCE_PEAK) {
      audible = true;
    }
  }
  if (!audible) {
    return undefined;
  }
  const frames: Int16Array[] = [];
  for (let offset = 0; offset < samples.length; offset += FRAME_SAMPLES) {
    const frame = new Int16Array(FRAME_SAMPLES);
    frame.set(samples.subarray(offset, offset + FRAME_SAMPLES));
    frames.push(frame);
  }
  return frames;
}
