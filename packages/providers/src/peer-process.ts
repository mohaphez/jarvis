import { type ChildProcessByStdio, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { AUDIO_FORMAT } from "@jarvis/core";

import { AUDIO_STAMP_BYTES, encodeFrame, FROM_PEER, FrameReader, monotonicMs, type PeerStart, TO_PEER } from "./peer-link.js";
import { WIRE_LIMITS } from "./wire.js";

/** Bytes of one engine frame: mono signed 16-bit PCM. */
const PCM_FRAME_BYTES = AUDIO_FORMAT.samplesPerFrame * 2;
/** Outbound pipe backlog above which capture frames are dropped instead of queued. */
const MAX_PIPE_BACKLOG = 32 * PCM_FRAME_BYTES;

/** What the peer child reports. Called only while the process is current. */
export interface PeerHandlers {
  offer(sdp: string): void;
  open(): void;
  message(text: string): void;
  audio(samples: Int16Array): void;
  /** The peer failed or exited unexpectedly. Called at most once, never after `close`. */
  failed(): void;
}

/**
 * - `confirmed`: the child stopped all outbound media, and its last packet was handed to the
 *   sender before the revocation was issued: provably nothing was sent after stop.
 * - `sent_after_revoke`: the child confirmed, but reports a send at or after the revocation
 *   (a send already decided when the revoke arrived). Counted and reported, never hidden.
 * - `killed`: no confirmation in time; the child was terminated so it can send nothing more.
 */
export type RevokeOutcome = "confirmed" | "sent_after_revoke" | "killed";

/** Counted, never logged. */
export interface PeerCounters {
  outboundFramesSent: number;
  outboundFramesDropped: number;
  inboundFrames: number;
}

/**
 * The WebRTC peer in its own Node process (peer-child.ts). The child gets an empty
 * environment, no inherited Node options, read-only file access to its own code and
 * dependencies, and no right to write files, start processes, load native addons or use
 * workers. Its stderr is discarded and its stdout is bounded frame by frame. It never sees a
 * credential: the parent performs signaling and hands over only the answer description.
 */
export class PeerProcess {
  readonly counters: PeerCounters = { outboundFramesSent: 0, outboundFramesDropped: 0, inboundFrames: 0 };
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  readonly #handlers: PeerHandlers;
  readonly #exited: Promise<void>;
  #done = false;
  /** Set by `revokeMedia`: no capture frame is written after it. */
  #mediaRevoked = false;
  #onRevoked: ((lastSendAt: number) => void) | undefined;
  #revoking: Promise<RevokeOutcome> | undefined;

  constructor(handlers: PeerHandlers) {
    this.#handlers = handlers;
    const entry = fileURLToPath(new URL("./peer-child.js", import.meta.url));
    this.#child = spawn(process.execPath, [...childFlags(entry), entry], {
      stdio: ["pipe", "pipe", "ignore"],
      env: {},
      shell: false,
      windowsHide: true,
    });
    this.#exited = new Promise((resolve) => {
      this.#child.once("exit", () => {
        resolve();
      });
      this.#child.once("error", () => {
        resolve();
      });
    });
    void this.#exited.then(() => {
      this.#fail();
    });
    const reader = new FrameReader(FROM_PEER, (kind, payload) => {
      this.#onFrame(kind, payload);
    });
    this.#child.stdout.on("data", (chunk: Buffer) => {
      if (!this.#done && !reader.push(chunk)) {
        this.#fail();
      }
    });
    this.#child.stdin.on("error", () => {
      this.#fail();
    });
    const start: PeerStart = {
      maxMessageBytes: WIRE_LIMITS.messageBytes,
      samplesPerFrame: AUDIO_FORMAT.samplesPerFrame,
    };
    this.#write(TO_PEER.start, Buffer.from(JSON.stringify(start), "utf8"));
  }

  answer(sdp: string): void {
    this.#write(TO_PEER.answer, Buffer.from(sdp, "utf8"));
  }

  /** Queue one capture frame. Returns `false` when it was dropped (bounded pipe or closed). */
  sendAudio(samples: Int16Array): boolean {
    if (
      this.#done ||
      this.#mediaRevoked ||
      samples.byteLength !== PCM_FRAME_BYTES ||
      this.#child.stdin.writableLength > MAX_PIPE_BACKLOG
    ) {
      this.counters.outboundFramesDropped++;
      return false;
    }
    // The stamp lets the child drop audio that waited too long in a stalled pipe.
    const frame = Buffer.allocUnsafe(AUDIO_STAMP_BYTES + PCM_FRAME_BYTES);
    frame.writeDoubleBE(monotonicMs(), 0);
    frame.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), AUDIO_STAMP_BYTES);
    this.#write(TO_PEER.audio, frame);
    this.counters.outboundFramesSent++;
    return true;
  }

  /**
   * Stop outbound media before anything else: no capture frame is written after this call,
   * and the child drops every frame it has queued or still has to read. Resolves `true` once
   * the child confirms within `timeoutMs`. A child that does not confirm in time (stalled or
   * frozen) is killed so it can never send queued audio later; that resolves `false`.
   */
  revokeMedia(timeoutMs: number): Promise<RevokeOutcome> {
    this.#revoking ??= this.#revoke(timeoutMs);
    return this.#revoking;
  }

  #revoke(timeoutMs: number): Promise<RevokeOutcome> {
    this.#mediaRevoked = true;
    if (this.#done) {
      // Already killed or exiting: it can send nothing, but it confirmed nothing either.
      this.kill();
      return Promise.resolve("killed");
    }
    // Written synchronously, before this returns: the child checks for it before every send.
    const revokedAt = monotonicMs();
    this.#write(TO_PEER.revoke, new Uint8Array(0));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#onRevoked = undefined;
        this.kill();
        resolve("killed");
      }, timeoutMs);
      this.#onRevoked = (lastSendAt) => {
        clearTimeout(timer);
        this.#onRevoked = undefined;
        resolve(lastSendAt < revokedAt ? "confirmed" : "sent_after_revoke");
      };
    });
  }

  sendText(text: string): void {
    this.#write(TO_PEER.send, Buffer.from(text, "utf8"));
  }

  /**
   * Ask the child to close its peer, then kill it at `graceMs` or when `signal` aborts.
   * Resolves once the process exited. Idempotent; no handler runs afterwards.
   */
  close(graceMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.#done) {
      this.#write(TO_PEER.close, new Uint8Array(0));
      this.#done = true;
      this.#child.stdin.end();
    }
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      const timer = setTimeout(() => {
        this.kill();
      }, graceMs);
      const onAbort = (): void => {
        this.kill();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted === true) {
        this.kill();
      }
      void this.#exited.then(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      });
    }
    return this.#exited;
  }

  /** Terminate immediately. Idempotent. */
  kill(): void {
    this.#done = true;
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill("SIGKILL");
    }
  }

  #onFrame(kind: number, payload: Buffer): void {
    if (this.#done) {
      return;
    }
    switch (kind) {
      case FROM_PEER.offer:
        this.#handlers.offer(payload.toString("utf8"));
        return;
      case FROM_PEER.open:
        this.#handlers.open();
        return;
      case FROM_PEER.message:
        this.#handlers.message(payload.toString("utf8"));
        return;
      case FROM_PEER.audio: {
        if (payload.byteLength !== PCM_FRAME_BYTES) {
          this.#fail();
          return;
        }
        // Copy into an aligned array the playback queue may keep.
        const samples = new Int16Array(AUDIO_FORMAT.samplesPerFrame);
        new Uint8Array(samples.buffer).set(payload);
        this.counters.inboundFrames++;
        this.#handlers.audio(samples);
        return;
      }
      case FROM_PEER.revoked:
        if (payload.byteLength !== 8) {
          this.#fail();
          return;
        }
        this.#onRevoked?.(payload.readDoubleBE(0));
        return;
      case FROM_PEER.failed:
        this.#fail();
        return;
      default:
        this.#fail();
    }
  }

  #write(kind: number, payload: Uint8Array): void {
    if (this.#done || !this.#child.stdin.writable) {
      return;
    }
    this.#child.stdin.write(encodeFrame(kind, payload));
  }

  #fail(): void {
    if (this.#done) {
      return;
    }
    this.kill();
    this.#handlers.failed();
  }
}

/**
 * Node's permission model for the child: read-only access to this package (its code, its
 * `package.json` module scope and its dependency links) and to the dependency tree that holds
 * the WebRTC and Opus packages. Everything else (writes, processes, workers, native addons,
 * WASI) is denied.
 */
function childFlags(entry: string): string[] {
  // entry is <package>/dist/peer-child.js
  const readable = new Set([dirname(dirname(realpathSync(entry)))]);
  for (const specifier of ["werift", "opusscript"]) {
    const resolved = realpathSync(fileURLToPath(import.meta.resolve(specifier)));
    readable.add(dependencyRoot(resolved));
  }
  return ["--permission", ...[...readable].map((path) => `--allow-fs-read=${path}${sep}`)];
}

/** The outermost `node_modules` directory above `path`, which holds every installed package. */
function dependencyRoot(path: string): string {
  const marker = `${sep}node_modules${sep}`;
  const index = path.indexOf(marker);
  if (index < 0) {
    throw new Error("WebRTC dependencies are not installed in a node_modules directory");
  }
  return path.slice(0, index + marker.length - 1);
}
