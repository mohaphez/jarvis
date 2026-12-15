import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import type { LocalVoice, Releasable } from "@jarvis/core";

import { VoiceError, type VoiceFaultCode } from "./errors.js";
import type { VoiceMetrics } from "./metrics.js";
import { type CaptureRecorder, createRecorder, type RecorderSpec } from "./pw-cat.js";
import { WAKE_CHUNK_FRAMES, WAKE_CHUNK_SAMPLES } from "./wake-features.js";
import { isWakeReply, type WakeModelBytes } from "./wake-protocol.js";
import { FRAME_SAMPLES } from "./pcm.js";

/**
 * The approved openWakeWord v0.5.1 files and their SHA-256 digests (the same set the preview
 * verified). The user installs them; Jarvis never downloads or bundles them. The "Hey
 * Jarvis" model is published under CC BY-NC-SA 4.0 and the feature models under Apache-2.0.
 */
export const APPROVED_WAKE_MODELS = {
  mel: {
    file: "melspectrogram.onnx",
    sha256: "ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f",
  },
  embedding: {
    file: "embedding_model.onnx",
    sha256: "70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f",
  },
  wake: {
    file: "hey_jarvis_v0.1.onnx",
    sha256: "94a13cfe60075b132f6a472e7e462e8123ee70861bc3fb58434a73712ee0d2cb",
  },
} as const;

export type WakeModelSet = Readonly<Record<keyof WakeModelBytes, { readonly file: string; readonly sha256: string }>>;

const MODEL_SIZE_LIMIT = 2 * 1024 * 1024;
/** Chunks sent to the worker and not yet answered. More are dropped and counted. */
const MAX_OUTSTANDING_CHUNKS = 4;
/** Heap for the worker's JavaScript; model weights live in WebAssembly memory. */
const WORKER_HEAP_MB = 64;

/**
 * Read and verify the three model files from an absolute directory. Each file is opened
 * without following a final symlink, must be a regular file of at most 2 MiB and must match
 * its digest. Nonblocking opens reject FIFOs and other special files without waiting for a
 * producer. Errors name the file only.
 */
export function readWakeModels(directory: string, models: WakeModelSet = APPROVED_WAKE_MODELS): WakeModelBytes {
  return {
    mel: readModel(directory, models.mel.file, models.mel.sha256),
    embedding: readModel(directory, models.embedding.file, models.embedding.sha256),
    wake: readModel(directory, models.wake.file, models.wake.sha256),
  };
}

function readModel(directory: string, file: string, sha256: string): Uint8Array {
  let descriptor: number;
  try {
    descriptor = openSync(
      join(directory, file),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY,
    );
  } catch {
    throw new VoiceError("wake_model_unavailable", file);
  }
  try {
    let size: number;
    try {
      const stat = fstatSync(descriptor);
      if (!stat.isFile()) {
        throw new VoiceError("wake_model_unavailable", file);
      }
      size = stat.size;
    } catch (error) {
      throw error instanceof VoiceError ? error : new VoiceError("wake_model_unavailable", file);
    }
    if (size > MODEL_SIZE_LIMIT) {
      throw new VoiceError("wake_model_rejected", file);
    }
    const content = new Uint8Array(MODEL_SIZE_LIMIT + 1);
    let length = 0;
    try {
      for (;;) {
        const read = readSync(descriptor, content, length, content.length - length, null);
        if (read === 0) {
          break;
        }
        length += read;
        if (length > MODEL_SIZE_LIMIT) {
          throw new VoiceError("wake_model_rejected", file);
        }
      }
    } catch (error) {
      throw error instanceof VoiceError ? error : new VoiceError("wake_model_unavailable", file);
    }
    const bytes = content.slice(0, length);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new VoiceError("wake_model_rejected", file);
    }
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

export interface WakeListenerOptions {
  readonly recorder: RecorderSpec;
  readonly models: WakeModelBytes;
  readonly threshold: number;
  readonly metrics: VoiceMetrics;
  readonly onWake: () => void;
  /** `detected` suppresses an obsolete readiness cue on the threshold-crossing frame. */
  readonly onReady: (detected: boolean) => void;
  /** Local cue playback can defer activation until its reflections have left the detector. */
  readonly allowWake: () => boolean;
  readonly fault: (code: VoiceFaultCode) => void;
  readonly onReleased: (listener: WakeListener) => void;
  readonly arm: WakeArmOptions;
}

/** One valid detector score and the level of its 80 ms input chunk. No audio is retained. */
export interface WakeScoreSample {
  readonly value: number;
  readonly signalDbfs: number;
}

/**
 * Optional wake observations. `onReady` fires once per arm, only after the first valid score.
 * Measurement mode keeps scoring without activating, even at or above the threshold.
 */
export interface WakeArmOptions {
  readonly mode?: "detect" | "measure";
  /** Internal Linux standby opt-in; local trials and calibration leave this unset. */
  readonly cues?: boolean;
  readonly onReady?: () => void;
  readonly onWarming?: () => void;
  readonly onDrop?: () => void;
  readonly onScore?: (sample: WakeScoreSample) => void;
}

/** Drive optional observations where supported; other LocalVoice adapters simply ignore them. */
export function armWakeObserved(voice: LocalVoice, onWake: () => void, options: WakeArmOptions): Releasable {
  const observable = voice as LocalVoice & {
    armWake: (onWake: () => void, options?: WakeArmOptions) => Releasable;
  };
  return observable.armWake(onWake, options);
}

/**
 * One standby lifetime: its own pw-cat recorder and its own inference worker, both created
 * here and stopped by `release`. Standby audio exists only in this object's chunk buffer and
 * the worker; it is never handed to a session. The first score at or above the threshold
 * calls `onWake` once; after that, and after release or a fault, nothing more is scored and
 * no late reply can activate. A score outside 0..1 or a worker failure is a fault.
 */
export class WakeListener implements Releasable {
  readonly #options: WakeListenerOptions;
  readonly #worker: Worker;
  readonly #recorder: CaptureRecorder;
  readonly #exited: Promise<number>;
  readonly #chunk = new Int16Array(WAKE_CHUNK_SAMPLES);
  #chunkFrames = 0;
  #outstanding = 0;
  readonly #signalLevels: number[] = [];
  #workerReady = false;
  #scoreReady = false;
  #finished = false;
  #released = false;

  constructor(options: WakeListenerOptions) {
    this.#options = options;
    this.#worker = new Worker(new URL("./wake-worker.js", import.meta.url), {
      workerData: options.models,
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
      env: {},
    });
    this.#exited = new Promise((resolve) => {
      this.#worker.once("exit", resolve);
    });
    this.#worker.on("message", (message: unknown) => {
      this.#onReply(message);
    });
    this.#worker.once("error", () => {
      this.#fail("wake_failed");
    });
    this.#worker.once("exit", () => {
      this.#fail("wake_failed");
    });
    this.#recorder = createRecorder(
      options.recorder,
      (frame) => {
        this.#onFrame(frame);
      },
      (code) => {
        this.#fail(code);
      },
    );
  }

  /** Settles when the recorder and the worker are gone. */
  async exited(): Promise<void> {
    await Promise.all([this.#recorder.exited, this.#exited]);
  }

  release(): void {
    if (this.#released) {
      return;
    }
    this.#released = true;
    this.#finished = true;
    this.#recorder.release();
    this.#chunk.fill(0);
    this.#chunkFrames = 0;
    this.#signalLevels.length = 0;
    void this.#worker.terminate();
    this.#options.onReleased(this);
  }

  #onFrame(frame: Int16Array): void {
    if (this.#finished) {
      return;
    }
    this.#chunk.set(frame, this.#chunkFrames * FRAME_SAMPLES);
    frame.fill(0);
    if (++this.#chunkFrames < WAKE_CHUNK_FRAMES) {
      return;
    }
    this.#chunkFrames = 0;
    if (!this.#workerReady) {
      // Model startup is not an inference backlog. Keep only the current fixed chunk and start
      // ordered inference once the worker can accept it, rather than queuing arbitrary cold audio.
      return;
    }
    if (this.#outstanding >= MAX_OUTSTANDING_CHUNKS) {
      this.#options.metrics.wakeDrops++;
      this.#notify(this.#options.arm.onDrop);
      return;
    }
    this.#outstanding++;
    if (this.#options.arm.onScore !== undefined) {
      this.#signalLevels.push(signalDbfs(this.#chunk));
    }
    const chunk = this.#chunk.slice();
    this.#worker.postMessage(chunk, [chunk.buffer]);
  }

  #onReply(message: unknown): void {
    if (this.#finished) {
      return;
    }
    if (!isWakeReply(message)) {
      this.#fail("wake_failed");
      return;
    }
    if (message.type === "ready" && !this.#workerReady) {
      this.#workerReady = true;
      return;
    }
    if (message.type === "failed" || message.type === "ready" || this.#outstanding === 0) {
      this.#fail("wake_failed");
      return;
    }
    this.#outstanding--;
    const signal = this.#signalLevels.shift();
    switch (message.type) {
      case "warming":
        this.#notify(this.#options.arm.onWarming);
        return;
      case "score": {
        const onScore = this.#options.arm.onScore;
        const score = message.value;
        const detected = this.#options.arm.mode !== "measure" && score >= this.#options.threshold;
        if (!Number.isFinite(score) || score < 0 || score > 1 || (onScore !== undefined && signal === undefined)) {
          this.#fail("invalid_score");
          return;
        }
        this.#options.metrics.wakeChunks++;
        if (!this.#scoreReady) {
          this.#scoreReady = true;
          if (this.#notify(() => {
            this.#options.onReady(detected);
          })) {
            return;
          }
          if (this.#notify(this.#options.arm.onReady)) {
            return;
          }
        }
        if (onScore !== undefined && signal !== undefined) {
          if (this.#notify(() => {
            onScore({ value: score, signalDbfs: signal });
          })) {
            return;
          }
        }
        if (detected && this.#options.allowWake()) {
          this.#finished = true;
          this.#recorder.release();
          this.#options.onWake();
        }
        return;
      }
    }
  }

  /** Stop scoring and report once; the host decides whether to disarm. */
  #fail(code: VoiceFaultCode): void {
    if (this.#finished) {
      return;
    }
    this.#finished = true;
    this.#recorder.release();
    void this.#worker.terminate();
    this.#options.fault(code);
  }

  /** Returns the post-callback state so a reentrant release is a hard dispatch boundary. */
  #notify(callback: (() => void) | undefined): boolean {
    try {
      callback?.();
    } catch {
      // Observation callbacks are host code and cannot interrupt inference or cleanup.
    }
    return this.#finished;
  }
}

/** RMS level for one bounded chunk, clamped to the same digital-silence floor as audio checks. */
function signalDbfs(chunk: Int16Array): number {
  let squares = 0;
  for (const sample of chunk) {
    squares += (sample / 32_768) ** 2;
  }
  const rms = Math.sqrt(squares / chunk.length);
  return rms === 0 ? -96 : Math.max(-96, 20 * Math.log10(rms));
}
