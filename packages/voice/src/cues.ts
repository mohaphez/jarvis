import { AUDIO_FORMAT } from "@jarvis/core";

import { type CueSpeech, synthesizeCue } from "./cue-speech.js";
import { FRAME_SAMPLES, isSilent, toSample } from "./pcm.js";

export type VoiceCue = "wake-ready" | "wake-detected" | "connected" | "check-in" | "start-failed" | "ended";
export type TimerCue = "timer-started" | "timer-expired";
export type LocalCue = VoiceCue | TimerCue;

interface Tone {
  readonly frequency: number;
  readonly milliseconds: number;
}

/** Short, distinguishable nonverbal patterns; all audio is generated locally once per cue kind. */
const PATTERNS: Readonly<Record<LocalCue, readonly Tone[]>> = {
  "wake-ready": [{ frequency: 880, milliseconds: 100 }],
  "wake-detected": [
    { frequency: 660, milliseconds: 70 },
    { frequency: 0, milliseconds: 20 },
    { frequency: 990, milliseconds: 90 },
  ],
  connected: [
    { frequency: 520, milliseconds: 60 },
    { frequency: 780, milliseconds: 60 },
    { frequency: 1_040, milliseconds: 90 },
  ],
  "check-in": [
    { frequency: 440, milliseconds: 90 },
    { frequency: 0, milliseconds: 30 },
    { frequency: 550, milliseconds: 110 },
  ],
  "start-failed": [
    { frequency: 330, milliseconds: 130 },
    { frequency: 0, milliseconds: 30 },
    { frequency: 220, milliseconds: 160 },
  ],
  ended: [
    { frequency: 440, milliseconds: 90 },
    { frequency: 330, milliseconds: 120 },
  ],
  "timer-started": [
    { frequency: 740, milliseconds: 110 },
    { frequency: 0, milliseconds: 50 },
    { frequency: 1_480, milliseconds: 170 },
  ],
  "timer-expired": [
    { frequency: 1_200, milliseconds: 120 },
    { frequency: 0, milliseconds: 80 },
    { frequency: 1_200, milliseconds: 120 },
    { frequency: 0, milliseconds: 80 },
    { frequency: 1_600, milliseconds: 200 },
  ],
};

const fallback = new Map<LocalCue, readonly Int16Array[]>();

/** Render fixed speech when available, otherwise a distinct generated PCM pattern. */
export async function renderCue(
  cue: LocalCue,
  signal: AbortSignal,
  speech: CueSpeech = synthesizeCue,
): Promise<readonly Int16Array[]> {
  if (cue === "connected" || cue === "check-in" || cue === "timer-started") {
    try {
      const rendered = await speech(cue, signal);
      if (
        rendered !== undefined &&
        rendered.length > 0 &&
        rendered.length <= 100 &&
        rendered.every((frame) => frame instanceof Int16Array && frame.length === FRAME_SAMPLES) &&
        rendered.some((frame) => !isSilent(frame))
      ) {
        return rendered;
      }
    } catch {
      // Fixed speech is advisory; generated PCM remains available on every ordinary install.
    }
  }
  return signal.aborted ? [] : fallbackCue(cue);
}

function fallbackCue(cue: LocalCue): readonly Int16Array[] {
  const cached = fallback.get(cue);
  if (cached !== undefined) {
    return cached;
  }
  const frames: Int16Array[] = [];
  let phase = 0;
  for (const tone of PATTERNS[cue]) {
    const count = (tone.milliseconds / AUDIO_FORMAT.frameMs) * FRAME_SAMPLES;
    for (let offset = 0; offset < count; offset += FRAME_SAMPLES) {
      const frame = new Int16Array(FRAME_SAMPLES);
      for (let index = 0; index < Math.min(FRAME_SAMPLES, count - offset); index++) {
        const envelope = Math.min(1, index / 48, (count - offset - index) / 96);
        frame[index] = tone.frequency === 0 ? 0 : toSample(Math.sin(phase) * 5_000 * envelope);
        phase += (Math.PI * 2 * tone.frequency) / AUDIO_FORMAT.sampleRate;
      }
      frames.push(frame);
    }
  }
  fallback.set(cue, frames);
  return frames;
}
