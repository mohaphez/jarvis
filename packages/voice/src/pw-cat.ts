import { spawn, type ChildProcess } from "node:child_process";

import { AUDIO_FORMAT } from "@jarvis/core";

import type { VoiceFaultCode } from "./errors.js";
import { FRAME_BYTES, FrameAssembler } from "./pcm.js";

/** The first capture frame must arrive within 3 s of spawning (device and graph setup). */
const FIRST_FRAME_MS = 3_000;
/** After that, capture may pause at most 500 ms. */
const FRAME_GAP_MS = 500;
/** Playback may stay backed up at most 500 ms. */
const WRITE_STALL_MS = 500;
/** Rendered audio allowed in the output pipe before frames are skipped: 240 ms. */
const MAX_WRITE_BACKLOG = 12 * FRAME_BYTES;
const WATCHDOG_MS = 100;
/** After SIGTERM, a child that has not exited gets SIGKILL. */
const KILL_GRACE_MS = 1_000;

/** Variables pw-cat needs to reach the user's PipeWire server. Nothing else is passed on. */
const PASSED_ENVIRONMENT = ["XDG_RUNTIME_DIR", "PIPEWIRE_RUNTIME_DIR", "PIPEWIRE_REMOTE"] as const;

export type SourceEnvironment = Readonly<Record<string, string | undefined>>;

export function childEnvironment(source: SourceEnvironment): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of PASSED_ENVIRONMENT) {
    const value = source[name];
    if (value !== undefined && value !== "") {
      environment[name] = value;
    }
  }
  return environment;
}

export interface PwCatSpec {
  /** Absolute path, validated by the caller. */
  readonly executable: string;
  /** Validated node serial or name; `undefined` follows the desktop default. */
  readonly target: string | undefined;
  readonly environment: Record<string, string>;
}

export function pwCatArguments(mode: "record" | "playback", target: string | undefined): string[] {
  return [
    mode === "record" ? "--record" : "--playback",
    "--raw",
    "--format=s16",
    `--rate=${String(AUDIO_FORMAT.sampleRate)}`,
    `--channels=${String(AUDIO_FORMAT.channels)}`,
    `--latency=${String(AUDIO_FORMAT.frameMs)}ms`,
    "--media-role=Communication",
    ...(target === undefined ? [] : [`--target=${target}`]),
    "-",
  ];
}

interface ChildHandle {
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
}

/**
 * One pw-cat child. Its stderr is discarded so device names never reach logs. `release` is
 * synchronous and idempotent: it detaches every handler, closes the pipes and sends SIGTERM,
 * then SIGKILL after one second if the child is still running. `exited` settles once the
 * child is gone (or never started).
 */
abstract class PwCatChild {
  readonly exited: Promise<void>;
  protected readonly child: ChildProcess;
  #released = false;
  #faulted = false;
  /** Input was ended on purpose, so a clean exit is the expected finish, not a fault. */
  #ending = false;
  readonly #onFault: (code: VoiceFaultCode) => void;
  #watchdog: NodeJS.Timeout | undefined;

  protected constructor(spec: PwCatSpec, mode: "record" | "playback", onFault: (code: VoiceFaultCode) => void) {
    this.#onFault = onFault;
    const handle = start(spec, mode);
    this.child = handle.child;
    this.exited = handle.exited;
    this.child.once("error", () => {
      this.fault("spawn_failed");
    });
    this.child.once("exit", (code) => {
      if (this.#ending && code === 0) {
        this.release();
      } else {
        this.fault("device_exited");
      }
    });
    this.#watchdog = setInterval(() => {
      this.check(performance.now());
    }, WATCHDOG_MS);
    this.#watchdog.unref();
  }

  get released(): boolean {
    return this.#released;
  }

  /** Called on every watchdog tick with the monotonic time. */
  protected abstract check(now: number): void;

  /** Stop the child and report the fault once, unless already released. */
  protected fault(code: VoiceFaultCode): void {
    if (this.#released || this.#faulted) {
      return;
    }
    this.#faulted = true;
    this.release();
    this.#onFault(code);
  }

  /**
   * Close the child's input so it finishes what it already received and exits by itself. A
   * zero exit after this releases the child without a fault; any other exit still faults.
   */
  protected endInput(): void {
    if (this.#released || this.#ending) {
      return;
    }
    this.#ending = true;
    this.child.stdin?.end();
  }

  release(): void {
    if (this.#released) {
      return;
    }
    this.#released = true;
    clearInterval(this.#watchdog);
    this.#watchdog = undefined;
    this.child.stdout?.removeAllListeners("data");
    this.child.stdout?.destroy();
    this.child.stdin?.destroy();
    if (this.child.exitCode === null && this.child.signalCode === null && this.child.pid !== undefined) {
      this.child.kill("SIGTERM");
      const kill = setTimeout(() => {
        this.child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      void this.exited.then(() => {
        clearTimeout(kill);
      });
    }
  }
}

function start(spec: PwCatSpec, mode: "record" | "playback"): ChildHandle {
  const child = spawn(spec.executable, pwCatArguments(mode, spec.target), {
    env: spec.environment,
    stdio: mode === "record" ? ["ignore", "pipe", "ignore"] : ["pipe", "ignore", "ignore"],
    shell: false,
    windowsHide: true,
  });
  const exited = new Promise<void>((resolve) => {
    child.once("close", () => {
      resolve();
    });
    child.once("error", () => {
      // A child that never spawned emits no `close`.
      if (child.pid === undefined) {
        resolve();
      }
    });
  });
  // Pipe errors (EPIPE after the child died) surface as the child's exit instead.
  child.stdin?.on("error", () => undefined);
  child.stdout?.on("error", () => undefined);
  return { child, exited };
}

export type RecorderSpec = PwCatSpec | Promise<PwCatSpec>;

export interface CaptureRecorder {
  readonly exited: Promise<void>;
  release(): void;
}

/** Start immediately, or bind and validate one actual target before spawning the recorder. */
export function createRecorder(
  spec: RecorderSpec,
  onFrame: (frame: Int16Array) => void,
  onFault: (code: VoiceFaultCode) => void,
): CaptureRecorder {
  return spec instanceof Promise ? new DeferredRecorder(spec, onFrame, onFault) : new PwCatRecorder(spec, onFrame, onFault);
}

class DeferredRecorder implements CaptureRecorder {
  readonly exited: Promise<void>;
  #recorder: PwCatRecorder | undefined;
  #released = false;

  constructor(spec: Promise<PwCatSpec>, onFrame: (frame: Int16Array) => void, onFault: (code: VoiceFaultCode) => void) {
    this.exited = spec.then(
      async (resolved) => {
        if (this.#released) {
          return;
        }
        this.#recorder = new PwCatRecorder(resolved, onFrame, onFault);
        await this.#recorder.exited;
      },
      () => {
        onFault("spawn_failed");
      },
    );
  }

  release(): void {
    this.#released = true;
    this.#recorder?.release();
  }
}

/** pw-cat recording: delivers whole 20 ms frames in device order. */
export class PwCatRecorder extends PwCatChild {
  readonly #startedAt = performance.now();
  #lastFrameAt: number | undefined;

  constructor(spec: PwCatSpec, onFrame: (frame: Int16Array) => void, onFault: (code: VoiceFaultCode) => void) {
    super(spec, "record", onFault);
    const assembler = new FrameAssembler((frame) => {
      if (!this.released) {
        onFrame(frame);
      }
    });
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.#lastFrameAt = performance.now();
      assembler.push(chunk);
    });
  }

  protected check(now: number): void {
    const stalled =
      this.#lastFrameAt === undefined ? now - this.#startedAt > FIRST_FRAME_MS : now - this.#lastFrameAt > FRAME_GAP_MS;
    if (stalled) {
      this.fault("device_stalled");
    }
  }
}

/** pw-cat playback: accepts one rendered frame per capture tick. */
export class PwCatPlayer extends PwCatChild {
  #backedUpSince: number | undefined;

  constructor(spec: PwCatSpec, onFault: (code: VoiceFaultCode) => void) {
    super(spec, "playback", onFault);
  }

  /** Write one frame; `false` when the pipe is backed up and the frame was skipped. */
  write(samples: Int16Array): boolean {
    const stdin = this.child.stdin;
    if (this.released || stdin === null || stdin.destroyed) {
      return false;
    }
    if (stdin.writableLength >= MAX_WRITE_BACKLOG) {
      this.#backedUpSince ??= performance.now();
      return false;
    }
    this.#backedUpSince = undefined;
    stdin.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
    return true;
  }

  /** No more frames: pw-cat plays what it holds, then exits (see `endInput`). */
  finish(): void {
    this.endInput();
  }

  protected check(now: number): void {
    if (this.#backedUpSince !== undefined && now - this.#backedUpSince > WRITE_STALL_MS) {
      this.fault("device_stalled");
    }
  }
}
