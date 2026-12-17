import { AUDIO_FORMAT } from "@jarvis/core";

import type { VoiceFaultCode } from "./errors.js";
import { PLAYOUT } from "./playout.js";
import { PwCatPlayer, type PwCatSpec } from "./pw-cat.js";

/** Frames written ahead of real time: the playout's 100 ms startup reserve. */
const AHEAD_FRAMES = PLAYOUT.initialReserveFrames;
/** After the last frame, pw-cat must finish and exit within this time. */
const FINISH_GRACE_MS = 2_000;

/**
 * - `played`: every frame was written and pw-cat exited cleanly after playing them.
 * - `cancelled`: the signal aborted first; playback stopped at once.
 * - `failed`: pw-cat could not start, exited early, stopped accepting audio or did not finish
 *   in time (`device_stalled`).
 */
export type ReplayOutcome =
  | { readonly kind: "played" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "failed"; readonly code: VoiceFaultCode };

export interface Replay {
  readonly outcome: Promise<ReplayOutcome>;
  /** Settles once the pw-cat child is gone. */
  readonly exited: Promise<void>;
}

/**
 * Play `frames` once through a fresh pw-cat player, paced at the frame rate with the playout
 * reserve written ahead. A backed-up pipe delays the next frame instead of skipping it; the
 * player's own watchdog fails it after 500 ms. The whole replay is bounded by its length plus
 * 2 s. The frames are read, never copied or changed; the caller owns and clears them.
 */
export function startReplay(spec: PwCatSpec, frames: readonly Int16Array[], signal: AbortSignal): Replay {
  if (signal.aborted) {
    return { outcome: Promise.resolve({ kind: "cancelled" }), exited: Promise.resolve() };
  }
  let settle: (outcome: ReplayOutcome) => void = () => undefined;
  const outcome = new Promise<ReplayOutcome>((resolve) => {
    settle = resolve;
  });
  let settled = false;
  let written = 0;
  let finishing = false;

  const finish = (result: ReplayOutcome): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearInterval(pacer);
    clearTimeout(deadline);
    signal.removeEventListener("abort", onAbort);
    player.release();
    settle(result);
  };
  const onAbort = (): void => {
    finish({ kind: "cancelled" });
  };

  const player = new PwCatPlayer(spec, (code) => {
    finish({ kind: "failed", code });
  });
  void player.exited.then(() => {
    // A clean exit after the input ended; any other exit already failed through the fault.
    finish(finishing ? { kind: "played" } : { kind: "failed", code: "device_exited" });
  });
  signal.addEventListener("abort", onAbort, { once: true });

  const startedAt = performance.now();
  const pump = (): void => {
    const due = Math.min(frames.length, AHEAD_FRAMES + Math.floor((performance.now() - startedAt) / AUDIO_FORMAT.frameMs) + 1);
    while (written < due) {
      const frame = frames[written];
      if (frame !== undefined && !player.write(frame)) {
        return;
      }
      written++;
    }
    if (written === frames.length && !finishing) {
      finishing = true;
      clearInterval(pacer);
      player.finish();
    }
  };
  const pacer = setInterval(pump, AUDIO_FORMAT.frameMs);
  const deadline = setTimeout(() => {
    finish({ kind: "failed", code: "device_stalled" });
  }, frames.length * AUDIO_FORMAT.frameMs + FINISH_GRACE_MS);
  pump();
  return { outcome, exited: player.exited };
}
