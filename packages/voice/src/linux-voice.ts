import { accessSync, constants, statSync } from "node:fs";
import { endianness, platform } from "node:os";
import { isAbsolute, normalize } from "node:path";

import type { ActivitySink, AudioCapture, AudioPlayback, LocalVoice, Releasable } from "@jarvis/core";

import { renderCue, type LocalCue, type TimerCue, type VoiceCue } from "./cues.js";
import { timerPhrases } from "./timer-phrases.js";
import { VoiceError, type VoiceFault, type VoiceFaultHandler } from "./errors.js";
import {
  InputVolumeAutomation,
  type InputVolumeAutomationOptions,
  type InputVolumeProfile,
} from "./input-volume.js";
import { emptyMetrics, type VoiceMetrics } from "./metrics.js";
import { childEnvironment, type PwCatSpec, type SourceEnvironment } from "./pw-cat.js";
import { type ReplayOutcome, startReplay } from "./replay.js";
import { SessionAudio } from "./session.js";
import { WakeListener, readWakeModels, type WakeArmOptions } from "./wake.js";
import type { WakeModelBytes } from "./wake-protocol.js";

/** The preview's default and accepted range for the wake threshold. */
export const WAKE_THRESHOLD = { default: 0.5, minimum: 0.1, maximum: 0.99 } as const;
/** Longest accepted PipeWire target, in UTF-8 bytes. */
const MAX_TARGET_BYTES = 256;
/** How long `close` waits for children to exit after SIGTERM and SIGKILL. */
const CLOSE_DEADLINE_MS = 3_000;
const DEFAULT_PW_CAT = "/usr/bin/pw-cat";
/** Quiet time after an outside cue before its reflections may activate a fresh wake. */
const WAKE_REFLECTION_MS = 200;

/**
 * - `manual`: no wake detection and no standby microphone. Sessions start only by an explicit
 *   command. Needs no model files.
 * - `hey-jarvis`: local openWakeWord detection with the approved model files in
 *   `modelDirectory` (absolute). `threshold` defaults to 0.5; a score equal to it wakes.
 */
export type WakeOption =
  | { readonly mode: "manual" }
  | { readonly mode: "hey-jarvis"; readonly modelDirectory: string; readonly threshold?: number };

export interface LinuxVoiceOptions {
  readonly wake: WakeOption;
  /** Receives device and wake faults after a resource opened. Called at most once per resource. */
  readonly onFault: VoiceFaultHandler;
  /** Once per current arm after its first valid score; never for worker startup or after release. */
  readonly onWakeReady?: () => void;
  /** PipeWire node serial or name for the microphone; the desktop default when omitted. */
  readonly inputTarget?: string;
  /** PipeWire node serial or name for the speaker; the desktop default when omitted. */
  readonly outputTarget?: string;
  /** Absolute path of pw-cat. Defaults to `/usr/bin/pw-cat`. */
  readonly pwCat?: string;
  /**
   * Environment pw-cat needs to find the PipeWire server: only `XDG_RUNTIME_DIR`,
   * `PIPEWIRE_RUNTIME_DIR` and `PIPEWIRE_REMOTE` are read. Defaults to `process.env`.
   */
  readonly environment?: SourceEnvironment;
  /** Explicitly opted-in per-input levels. Omission performs no wpctl or device work. */
  readonly inputVolume?: Omit<InputVolumeAutomationOptions, "onStatus" | "environment" | "inputTarget"> & {
    readonly onStatus?: InputVolumeAutomationOptions["onStatus"];
  };
}

/** Numeric metrics for the active conversation, or a frozen copy of the latest completed one. */
export interface ConversationVoiceMetrics {
  readonly scope: "active" | "latest-completed";
  readonly metrics: VoiceMetrics;
}

/** `LocalVoice` for the session engine, plus measurements and shutdown for the host. */
export interface LinuxVoice extends LocalVoice {
  /** Optional observations extend the core port without changing manual or other-platform adapters. */
  armWake(onWake: () => void, options?: WakeArmOptions): Releasable;
  /** A copy of the cumulative measurements. Timing and gauge fields describe the latest session. */
  metrics(): VoiceMetrics;
  /** A copy of the active or latest completed conversation's measurements, or `null` before the first. */
  conversationMetrics(): ConversationVoiceMetrics | null;
  /**
   * Play `frames` (20 ms each) once on the output, for the local audio check. Starts only when
   * no session audio or wake listener is open and after every earlier child has exited (at most 3 s),
   * so the microphone is closed before the speaker opens. Bounded by the frames' length plus
   * 2 s; `close` cancels it. Faults are reported through the outcome only, not `onFault`. The
   * frames are read, never kept; the caller clears them.
   *
   * @throws VoiceError `closed`, `capture_busy` (session audio is open) or `playback_busy`
   *   (another replay is running).
   */
  replay(frames: readonly Int16Array[], signal: AbortSignal): Promise<ReplayOutcome>;
  /** Play one current local cue. It never opens a provider connection or feeds provider input. */
  cue(cue: VoiceCue): void;
  /**
   * Accept one fixed Timer pattern while authority is live and no cue or replay
   * owns output. Optional for existing adapters. `true` is acceptance, never delivery proof.
   * The trusted caller owns permission, expiry and the one-time claim, and aborts on revocation.
   */
  timerAlert?(authority: AbortSignal, cue?: TimerCue): boolean;
  outsideCueDone?(): Promise<void>;
  /** Invalidate pending synthesis and local cue playback before a lifecycle transition. */
  cancelCue(): void;
  /**
   * Release every open resource and wait, at most 3 s, until every child process and worker
   * has exited. Further opens throw `closed`.
   */
  close(): Promise<void>;
}

/**
 * Create the Linux voice adapter. Validates every option and, with wake enabled, reads and
 * verifies the model files now, so configuration errors surface before arming.
 *
 * @throws VoiceError `invalid_option`, `unsupported_platform`, `pw_cat_unavailable`,
 *   `wake_model_unavailable` or `wake_model_rejected`.
 */
export function createLinuxVoice(options: LinuxVoiceOptions): LinuxVoice {
  if (platform() !== "linux" || endianness() !== "LE") {
    throw new VoiceError("unsupported_platform");
  }
  const pwCat = options.pwCat ?? DEFAULT_PW_CAT;
  if (typeof pwCat !== "string" || !isAbsolute(pwCat) || normalize(pwCat) !== pwCat) {
    throw new VoiceError("invalid_option", "pwCat");
  }
  try {
    accessSync(pwCat, constants.X_OK);
    if (!statSync(pwCat).isFile()) {
      throw new VoiceError("pw_cat_unavailable");
    }
  } catch {
    throw new VoiceError("pw_cat_unavailable");
  }
  if (typeof options.onFault !== "function") {
    throw new VoiceError("invalid_option", "onFault");
  }
  if (options.onWakeReady !== undefined && typeof options.onWakeReady !== "function") {
    throw new VoiceError("invalid_option", "onWakeReady");
  }
  const environment = childEnvironment(options.environment ?? process.env);
  const spec = (target: string | undefined, name: string): PwCatSpec => ({
    executable: pwCat,
    target: validTarget(target, name),
    environment,
  });
  const capture = spec(options.inputTarget, "inputTarget");
  const playback = spec(options.outputTarget, "outputTarget");
  const wake = validWake(options.wake);
  const inputVolume = validInputVolume(options.inputVolume);
  const automation =
    inputVolume === undefined || inputVolume.profiles.length === 0
      ? undefined
      : new InputVolumeAutomation({
          ...inputVolume,
          ...(capture.target === undefined ? {} : { inputTarget: capture.target }),
          environment,
          onStatus: inputVolume.onStatus ?? (() => undefined),
        });
  return new LinuxVoiceAdapter(capture, playback, wake, options.onFault, automation, options.onWakeReady);
}

function isTimerCue(cue: unknown): cue is TimerCue {
  return cue === "timer-expired" || (typeof cue === "string" && timerPhrases.has(cue));
}

function validTarget(target: unknown, name: string): string | undefined {
  if (target === undefined) {
    return undefined;
  }
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    target.startsWith("-") ||
    Buffer.byteLength(target, "utf8") > MAX_TARGET_BYTES ||
    // Control characters, including newlines and bidirectional overrides.
    /[\p{Cc}‪-‮⁦-⁩]/u.test(target)
  ) {
    throw new VoiceError("invalid_option", name);
  }
  return target;
}

function validInputVolume(input: LinuxVoiceOptions["inputVolume"]): LinuxVoiceOptions["inputVolume"] {
  if (input === undefined) {
    return undefined;
  }
  if (typeof input !== "object" || !Array.isArray(input.profiles) || input.profiles.length > 16) {
    throw new VoiceError("invalid_option", "inputVolume");
  }
  const profiles = input.profiles as readonly InputVolumeProfile[];
  for (const profile of profiles) {
    if (
      typeof profile.identity !== "string" ||
      !/^[a-f0-9]{64}$/.test(profile.identity) ||
      !Number.isFinite(profile.volume) ||
      profile.volume <= 0 ||
      profile.volume > 1
    ) {
      throw new VoiceError("invalid_option", "inputVolume.profiles");
    }
  }
  if (input.onStatus !== undefined && typeof input.onStatus !== "function") {
    throw new VoiceError("invalid_option", "inputVolume.onStatus");
  }
  const wpCtl = input.wpCtl ?? "/usr/bin/wpctl";
  if (typeof wpCtl !== "string" || !isAbsolute(wpCtl) || normalize(wpCtl) !== wpCtl) {
    throw new VoiceError("invalid_option", "inputVolume.wpCtl");
  }
  return input;
}

interface WakeConfiguration {
  readonly models: WakeModelBytes;
  readonly threshold: number;
}

function validWake(wake: unknown): WakeConfiguration | undefined {
  if (typeof wake !== "object" || wake === null) {
    throw new VoiceError("invalid_option", "wake");
  }
  const option = wake as Record<string, unknown>;
  if (option["mode"] === "manual") {
    return undefined;
  }
  if (option["mode"] !== "hey-jarvis") {
    throw new VoiceError("invalid_option", "wake.mode");
  }
  const directory = option["modelDirectory"];
  if (typeof directory !== "string" || !isAbsolute(directory) || normalize(directory) !== directory) {
    throw new VoiceError("invalid_option", "wake.modelDirectory");
  }
  const threshold = option["threshold"] ?? WAKE_THRESHOLD.default;
  if (
    typeof threshold !== "number" ||
    !Number.isFinite(threshold) ||
    threshold < WAKE_THRESHOLD.minimum ||
    threshold > WAKE_THRESHOLD.maximum
  ) {
    throw new VoiceError("invalid_option", "wake.threshold");
  }
  return { models: readWakeModels(directory), threshold };
}

const INERT: Releasable = Object.freeze({ release: () => undefined });

class LinuxVoiceAdapter implements LinuxVoice {
  readonly #capture: PwCatSpec;
  readonly #playback: PwCatSpec;
  readonly #wake: WakeConfiguration | undefined;
  readonly #onFault: VoiceFaultHandler;
  readonly #inputVolume: InputVolumeAutomation | undefined;
  readonly #onWakeReady: (() => void) | undefined;
  readonly #metrics = emptyMetrics();
  #conversation: { readonly metrics: VoiceMetrics; active: boolean } | undefined;
  readonly #listeners = new Set<WakeListener>();
  readonly #exits = new Set<Promise<void>>();
  readonly #replayExits = new Set<Promise<void>>();
  readonly #retiringPlayers = new Set<Promise<void>>();
  #session: SessionAudio | undefined;
  #replaying = false;
  #cueGeneration = 0;
  #cueOwner: object | undefined;
  #cueAbort: AbortController | undefined;
  #cueKind: LocalCue | undefined;
  #cueCleanup: (() => void) | undefined;
  #outsideCue = false;
  #outsidePlayerExit: Promise<void> | undefined;
  #outsideCueDone: Promise<void> | undefined;
  /** Aborted by `close`, which ends a running replay. */
  readonly #closing = new AbortController();
  #closed = false;

  constructor(
    capture: PwCatSpec,
    playback: PwCatSpec,
    wake: WakeConfiguration | undefined,
    onFault: VoiceFaultHandler,
    inputVolume: InputVolumeAutomation | undefined,
    onWakeReady: (() => void) | undefined,
  ) {
    this.#capture = capture;
    this.#playback = playback;
    this.#wake = wake;
    this.#onFault = onFault;
    this.#inputVolume = inputVolume;
    this.#onWakeReady = onWakeReady;
  }

  armWake(onWake: () => void, arm: WakeArmOptions = {}): Releasable {
    this.#assertOpen();
    const mode: unknown = arm.mode;
    if (
      (mode !== undefined && mode !== "detect" && mode !== "measure") ||
      (arm.cues !== undefined && typeof arm.cues !== "boolean") ||
      [arm.onReady, arm.onWarming, arm.onDrop, arm.onScore].some((callback) => callback !== undefined && typeof callback !== "function")
    ) {
      throw new VoiceError("invalid_option", "wake.arm");
    }
    const wake = this.#wake;
    if (wake === undefined) {
      // Manual start: standby keeps the microphone closed.
      return INERT;
    }
    const volume = this.#inputVolume?.bind(this.#capture);
    const listener = new WakeListener({
      recorder: volume?.spec ?? this.#capture,
      models: wake.models,
      threshold: wake.threshold,
      metrics: this.#metrics,
      arm,
      onReady: (detected) => {
        if (arm.cues === true && !detected) {
          this.#cueWakeReady(listener);
        }
        try {
          this.#onWakeReady?.();
        } catch {
          // Readiness is advisory; host cue failures cannot interrupt detector cleanup.
        }
      },
      allowWake: () => !this.#outsideCue,
      onWake: () => {
        if (arm.cues === true) {
          // This acknowledgment may finish on the incoming session's deferred output owner.
          this.#startCue("wake-detected", this);
        }
        try {
          onWake();
        } catch {
          // The engine owns wake handling; its failure must not reach the inference thread.
        }
      },
      fault: (code) => {
        this.#report({ source: "wake", code });
      },
      onReleased: (released) => {
        this.#cancelCue(released);
        this.#listeners.delete(released);
      },
    });
    this.#listeners.add(listener);
    this.#track(listener.exited());
    return {
      release: () => {
        listener.release();
        volume?.release();
      },
    };
  }

  openCapture(activity: ActivitySink): AudioCapture {
    this.#assertOpen();
    if (this.#session?.captureOpen === true || this.#replaying) {
      throw new VoiceError("capture_busy");
    }
    if (this.#cueKind !== "wake-detected") {
      this.#cancelCue();
    }
    const outputWait = this.#outsidePlayerExit;
    const volume = this.#inputVolume?.bind(this.#capture);
    const metrics = emptyMetrics();
    this.#metrics.bufferedMs = 0;
    this.#metrics.targetMs = 0;
    this.#metrics.firstAudibleMs = -1;
    this.#metrics.lastResponseDelayMs = -1;
    const session = new SessionAudio(
      {
        capture: volume?.spec ?? this.#capture,
        playback: this.#playback,
        metrics,
        lifetimeMetrics: this.#metrics,
        ...(outputWait === undefined ? {} : { outputWait }),
        onProviderAudio: () => {
          this.#cancelCue();
        },
        fault: (source, code) => {
          this.#report({ source, code }, metrics);
        },
        onClosed: (closed) => {
          const [, playbackExit] = closed.exited();
          if (playbackExit !== undefined && this.#exits.has(playbackExit)) {
            this.#retiringPlayers.add(playbackExit);
          }
          if (this.#session === closed) {
            // Freeze the scoped view before releasing its owner. A late device callback can never
            // mutate the latest-completed snapshot or a replacement conversation.
            this.#conversation = { metrics: { ...metrics }, active: false };
            this.#session = undefined;
          }
        },
      },
      activity,
    );
    this.#conversation = { metrics, active: true };
    this.#session = session;
    for (const exit of session.exited()) {
      this.#track(exit);
    }
    return {
      frames: session.capture.frames,
      release: () => {
        session.capture.release();
        volume?.release();
      },
    };
  }

  openPlayback(activity: ActivitySink): AudioPlayback {
    this.#assertOpen();
    const session = this.#session;
    if (session === undefined) {
      throw new VoiceError("playback_without_capture");
    }
    const playback = session.openPlayback(activity);
    for (const exit of session.exited()) {
      this.#track(exit);
    }
    return playback;
  }

  metrics(): VoiceMetrics {
    return { ...this.#metrics };
  }

  conversationMetrics(): ConversationVoiceMetrics | null {
    const conversation = this.#conversation;
    return conversation === undefined
      ? null
      : { scope: conversation.active ? "active" : "latest-completed", metrics: { ...conversation.metrics } };
  }

  async replay(frames: readonly Int16Array[], signal: AbortSignal): Promise<ReplayOutcome> {
    this.#assertOpen();
    if (this.#session !== undefined || this.#listeners.size > 0) {
      throw new VoiceError("capture_busy");
    }
    if (this.#replaying || this.#outsideCue) {
      throw new VoiceError("playback_busy");
    }
    this.#replaying = true;
    const stop = AbortSignal.any([signal, this.#closing.signal]);
    try {
      if (!(await this.#settled([...this.#exits], stop))) {
        return stop.aborted ? { kind: "cancelled" } : { kind: "failed", code: "device_stalled" };
      }
      const replay = startReplay(this.#playback, frames, stop);
      this.#track(replay.exited);
      this.#trackReplay(replay.exited);
      return await replay.outcome;
    } finally {
      this.#replaying = false;
    }
  }

  cue(cue: VoiceCue): void {
    if (!this.#closed) {
      this.#startCue(cue, this.#session ?? this);
    }
  }

  outsideCueDone(): Promise<void> {
    return this.#outsideCueDone ?? Promise.resolve();
  }

  timerAlert(authority: AbortSignal, cue: TimerCue = "timer-expired"): boolean {
    if (
      !isTimerCue(cue) ||
      (cue !== "timer-complete" && cue !== "timer-expired" && this.#session === undefined) ||
      !(authority instanceof AbortSignal) ||
      authority.aborted ||
      this.#closed ||
      this.#replaying ||
      (this.#cueKind !== undefined && !(isTimerCue(this.#cueKind) && (cue === "timer-expired" || cue === "timer-complete"))) ||
      this.#replayExits.size > 0 ||
      this.#retiringPlayers.size > 0
    ) {
      return false;
    }
    this.#startCue(cue, this.#session ?? this, authority);
    return true;
  }

  cancelCue(): void {
    this.#cancelCue();
  }

  #cueWakeReady(listener: WakeListener): void {
    if (this.#cueKind !== "ended" && this.#cueKind !== "start-failed" && this.#cueKind !== "timer-complete") {
      this.#startCue("wake-ready", listener);
      return;
    }
    const generation = this.#cueGeneration;
    void this.#outsideCueDone?.then(() => {
      if (this.#cueGeneration === generation && this.#listeners.has(listener)) {
        this.#startCue("wake-ready", listener);
      }
    });
  }

  #startCue(cue: LocalCue, owner: object, authority?: AbortSignal): void {
    const currentSession = this.#session;
    if (currentSession !== undefined && this.#cueKind === "wake-detected" && cue !== "wake-detected") {
      const generation = this.#cueGeneration;
      void this.#outsideCueDone?.then(() => {
        if (this.#cueGeneration === generation && this.#session === currentSession && this.#cueKind === undefined) {
          this.#startCue(cue, owner);
        }
      });
      return;
    }
    this.#cancelCue();
    if (this.#closed || this.#replaying) {
      return;
    }
    const generation = this.#cueGeneration;
    const abort = new AbortController();
    const session = currentSession;
    const sessionCue = session?.beginCue();
    this.#cueOwner = owner;
    this.#cueAbort = abort;
    this.#cueKind = cue;
    this.#outsideCue = session === undefined;
    if (authority !== undefined) {
      const revoke = (): void => {
        if (this.#cueGeneration === generation) {
          this.#cancelCue();
        }
      };
      authority.addEventListener("abort", revoke, { once: true });
      this.#cueCleanup = () => {
        authority.removeEventListener("abort", revoke);
      };
    }
    const running = this.#runCue(cue, session, sessionCue, generation, abort.signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.#cueGeneration === generation) {
          this.#clearCue();
        }
      });
    if (session === undefined) {
      this.#outsideCueDone = running;
    }
    void running;
  }

  async #runCue(
    cue: LocalCue,
    session: SessionAudio | undefined,
    sessionCue: number | undefined,
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
    const frames = await renderCue(cue, signal);
    if (this.#cueGeneration !== generation || signal.aborted || frames.length === 0) {
      return;
    }
    const target = session ?? this.#session;
    if (target !== undefined) {
      // A fast saved wake may open capture while detection feedback is still being rendered.
      const drained = target.playCue(frames, sessionCue ?? target.beginCue());
      if (cue === "wake-detected" || isTimerCue(cue)) {
        await drained;
      }
      return;
    }
    if (this.#replaying) {
      return;
    }
    if (!(await this.#settled([...this.#replayExits], signal)) || this.#cueGeneration !== generation) {
      return;
    }
    const deferred = this.#session;
    if (deferred !== undefined) {
      const drained = deferred.playCue(frames, deferred.beginCue());
      if (cue === "wake-detected" || isTimerCue(cue)) {
        await drained;
      }
      return;
    }
    const replay = startReplay(this.#playback, frames, signal);
    this.#outsidePlayerExit = replay.exited;
    this.#track(replay.exited);
    this.#trackReplay(replay.exited);
    await replay.outcome;
    if (this.#cueGeneration !== generation) {
      return;
    }
    await this.#cuePause(signal);
  }

  async #cuePause(signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, WAKE_REFLECTION_MS);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
  }

  #cancelCue(owner?: object): void {
    if (owner !== undefined && this.#cueOwner !== owner) {
      return;
    }
    this.#cueGeneration++;
    this.#cueAbort?.abort();
    this.#clearCue();
    this.#session?.cancelCue();
  }

  #clearCue(): void {
    this.#cueCleanup?.();
    this.#cueCleanup = undefined;
    this.#cueAbort = undefined;
    this.#cueOwner = undefined;
    this.#cueKind = undefined;
    this.#outsideCueDone = undefined;
    this.#outsideCue = false;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#closing.abort();
    this.#cancelCue();
    for (const listener of [...this.#listeners]) {
      listener.release();
    }
    this.#session?.release();
    await Promise.all([this.#settled([...this.#exits]), this.#inputVolume?.close()]);
  }

  /** `true` once every `exit` settled; `false` at the 3 s close deadline or when `signal` aborts. */
  async #settled(exits: readonly Promise<void>[], signal?: AbortSignal): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, CLOSE_DEADLINE_MS);
      onAbort = () => {
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted === true) {
        resolve(false);
      }
    });
    try {
      return await Promise.race([Promise.all(exits).then(() => true), stopped]);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) {
        signal?.removeEventListener("abort", onAbort);
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new VoiceError("closed");
    }
  }

  #track(exit: Promise<void>): void {
    if (this.#exits.has(exit)) {
      return;
    }
    this.#exits.add(exit);
    void exit.then(() => {
      this.#exits.delete(exit);
      this.#retiringPlayers.delete(exit);
    });
  }

  #trackReplay(exit: Promise<void>): void {
    this.#replayExits.add(exit);
    void exit.then(() => {
      this.#replayExits.delete(exit);
    });
  }

  #report(fault: VoiceFault, origin?: VoiceMetrics): void {
    this.#metrics.faults++;
    // Session faults belong to the resource that created them, even if a replacement is active.
    // Completed snapshots are copies, so a late fault cannot mutate one.
    if (origin !== undefined) {
      origin.faults++;
    }
    // Faults arrive from child and worker events; the host may stop the engine from here.
    try {
      this.#onFault(fault);
    } catch {
      // A failing host callback cannot be reported further.
    }
  }
}
