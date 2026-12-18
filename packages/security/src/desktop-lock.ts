import { spawn, type ChildProcess } from "node:child_process";

import { DESKTOP_LOCK_HELPER } from "./desktop-lock/helper.js";
import { lockChange, parseFrame, readSnapshot, type Event, type Frame } from "./desktop-lock/protocol.js";
import { killGroup } from "./process.js";

export type DesktopLockReason = "starting" | "verification_required" | "unlocked" | "locked" | "changed" |
  "session_unavailable" | "observer_unavailable" | "invalid_observation" | "stale" | "subscriber_failed" | "closed";

export interface DesktopLockSample {
  readonly available: boolean;
  readonly reason: DesktopLockReason;
}

export interface DesktopLockObserver {
  /** Constant work, no I/O. Only literal true permits the host to consider private activity. */
  sample(): DesktopLockSample;
  /** Synchronous notifications; withdrawal is already reflected in sample() inside the callback. */
  subscribe(listener: (sample: DesktopLockSample) => void): () => void;
  /** Withdraws synchronously, then awaits helper and pipe closure. Safe to repeat. */
  close(): Promise<void>;
}

const MAX_LINE_BYTES = 32_768;
const FRESH_MS = 5_000;
const START_MS = 5_000;
const MAX_SUBSCRIBERS = 32;
const PROPERTIES = "org.freedesktop.DBus.Properties";
const SESSION = "org.freedesktop.login1.Session";
const MANAGER = "org.freedesktop.login1.Manager";

/**
 * One Linux observer per owner process. Starts denied and requires a corroborated lock/unlock
 * cycle on this connection. No arguments, environment overrides, session guesses or fallback.
 */
export function observeDesktopLock(): DesktopLockObserver {
  return createDesktopLock(() => spawn("/usr/bin/gjs", ["-c", DESKTOP_LOCK_HELPER], {
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    shell: false,
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  }));
}

/** Internal process seam for private IPC verification. Not exported by the package. */
export function createDesktopLock(launch: () => ChildProcess): DesktopLockObserver {
  return new LinuxDesktopLock(launch);
}

class LinuxDesktopLock implements DesktopLockObserver {
  #current: DesktopLockSample = Object.freeze({ available: false, reason: "starting" });
  readonly #listeners = new Set<(sample: DesktopLockSample) => void>();
  readonly #uid = process.getuid?.();
  #child: ChildProcess | undefined;
  #exit: Promise<void> = Promise.resolve();
  #closing: Promise<void> | undefined;
  #terminal = false;
  #closed = false;
  #notifying = false;
  #notifyAgain = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #buffer = Buffer.alloc(0);
  #ready = false;
  #generation = 0;
  #identity: string | undefined;
  #path: string | undefined;
  #seatPath: string | undefined;
  #reportedLock = false;
  #confirmedLock = false;
  #reportedUnlock = false;
  #verified = false;
  #freshMonotonic = 0;
  #freshWall = 0;
  #windowStart = performance.now();
  readonly #startedMonotonic = performance.now();
  #windowBytes = 0;
  #windowFrames = 0;

  constructor(launch: () => ChildProcess) {
    if (process.platform !== "linux" || this.#uid === undefined || process.geteuid?.() !== this.#uid) {
      this.#fail("observer_unavailable");
      return;
    }
    try {
      const child = launch();
      this.#child = child;
      this.#exit = new Promise((resolve) => {
        child.once("close", () => {
          this.#fail("observer_unavailable");
          resolve();
        });
      });
      child.once("error", () => { this.#fail("observer_unavailable"); });
      child.once("exit", () => { this.#fail("observer_unavailable"); });
      child.stdin?.on("error", () => { this.#fail("observer_unavailable"); });
      child.stdout?.on("error", () => { this.#fail("observer_unavailable"); });
      child.stdout?.once("end", () => { this.#fail("observer_unavailable"); });
      child.stdout?.on("data", (chunk: Buffer) => { this.#receive(chunk); });
      this.#timer = setTimeout(() => { this.#fail("observer_unavailable"); }, START_MS);
      if (child.stdin === null || child.stdout === null) {
        this.#fail("observer_unavailable");
      } else {
        child.stdin.end(`${JSON.stringify({ pid: process.pid })}\n`);
      }
    } catch {
      this.#fail("observer_unavailable");
    }
  }

  sample(): DesktopLockSample {
    if (!this.#terminal && this.#freshWall > 0 && this.#expired()) {
      this.#fail("stale");
    }
    return this.#current;
  }

  subscribe(listener: (sample: DesktopLockSample) => void): () => void {
    if (this.#closed) {
      return () => undefined;
    }
    if (this.#listeners.size >= MAX_SUBSCRIBERS) {
      this.#fail("subscriber_failed");
      throw new Error("desktop_lock_subscribers_full");
    }
    this.#listeners.add(listener);
    try {
      listener(this.sample());
    } catch {
      this.#listeners.delete(listener);
      this.#fail("subscriber_failed");
    }
    return () => { this.#listeners.delete(listener); };
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) {
      return this.#closing;
    }
    this.#closed = true;
    this.#closing = this.#exit;
    this.#stop();
    this.#publish("closed");
    return this.#closing;
  }

  #expired(): boolean {
    const wall = Date.now() - this.#freshWall;
    return performance.now() - this.#freshMonotonic >= FRESH_MS || wall < 0 || wall >= FRESH_MS;
  }

  #receive(chunk: Buffer): void {
    if (this.#terminal) {
      return;
    }
    const now = performance.now();
    if ((this.#freshWall === 0 && now - this.#startedMonotonic >= START_MS) ||
      (this.#freshWall > 0 && this.#expired())) {
      this.#fail("stale");
      return;
    }
    if (now - this.#windowStart >= 1000) {
      this.#windowStart = now;
      this.#windowBytes = 0;
      this.#windowFrames = 0;
    }
    this.#windowBytes += chunk.length;
    if (this.#windowBytes > 262_144 || this.#buffer.length + chunk.length > MAX_LINE_BYTES * 2) {
      this.#fail("invalid_observation");
      return;
    }
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    let newline: number;
    while ((newline = this.#buffer.indexOf(10)) !== -1) {
      if (newline > MAX_LINE_BYTES || ++this.#windowFrames > 128) {
        this.#fail("invalid_observation");
        return;
      }
      const bytes = this.#buffer.subarray(0, newline);
      this.#buffer = this.#buffer.subarray(newline + 1);
      let frame: Frame | null;
      try {
        frame = parseFrame(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        frame = null;
      }
      if (frame === null) {
        this.#fail("invalid_observation");
        return;
      }
      this.#observe(frame);
      if (this.#isStopped()) {
        return;
      }
    }
    if (this.#buffer.length > MAX_LINE_BYTES) {
      this.#fail("invalid_observation");
    }
  }

  #observe(frame: Frame): void {
    const age = Date.now() - frame.observedAt;
    if (age < 0 || age >= FRESH_MS) {
      this.#fail("stale");
      return;
    }
    if (frame.kind === "failed") {
      this.#fail(frame.reason ?? "observer_unavailable");
    } else if (frame.kind === "ready") {
      if (this.#ready) {
        this.#fail("invalid_observation");
      }
      this.#ready = true;
    } else if (!this.#ready) {
      this.#fail("invalid_observation");
    } else if (frame.kind === "event") {
      this.#event(frame);
    } else {
      if (frame.generation !== this.#generation || this.#uid === undefined) {
        this.#fail("invalid_observation");
        return;
      }
      const facts = readSnapshot(frame, this.#uid);
      if (facts === null || (this.#identity !== undefined && this.#identity !== facts.identity)) {
        this.#fail("session_unavailable");
        return;
      }
      this.#identity = facts.identity;
      this.#path = frame.path;
      this.#seatPath = facts.seatPath;
      this.#freshMonotonic = performance.now() - age;
      this.#freshWall = frame.observedAt;
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => { this.#fail("stale"); }, FRESH_MS - age);
      if (facts.locked) {
        this.#confirmedLock = this.#reportedLock;
        this.#reportedUnlock = false;
        this.#verified = false;
        this.#publish("locked");
      } else {
        this.#verified ||= this.#confirmedLock && this.#reportedUnlock;
        this.#publish(this.#verified ? "unlocked" : "verification_required");
      }
    }
  }

  #event(event: Event): void {
    if (event.generation !== this.#generation + 1) {
      this.#fail("invalid_observation");
      return;
    }
    this.#generation = event.generation;
    const hint = event.path === this.#path && event.interface === PROPERTIES && event.member === "PropertiesChanged" &&
      "target" in event && event.target === SESSION ? lockChange(event) : null;
    if (hint !== null) {
      if (hint) {
        this.#reportedLock = true;
        this.#confirmedLock = false;
        this.#reportedUnlock = false;
        this.#verified = false;
      } else {
        this.#reportedUnlock = this.#confirmedLock;
      }
      this.#publish(hint ? "locked" : "changed");
      return;
    }
    this.#reportedLock = false;
    this.#confirmedLock = false;
    this.#reportedUnlock = false;
    this.#verified = false;
    this.#publish("changed");
    const isRequest = event.path === this.#path && event.interface === SESSION &&
      (event.member === "Lock" || event.member === "Unlock") && event.signature === "()" &&
      "value" in event && Array.isArray(event.value) && event.value.length === 0;
    const isPreparation = event.path === "/org/freedesktop/login1" && event.interface === MANAGER &&
      (event.member === "PrepareForSleep" || event.member === "PrepareForShutdown") &&
      event.signature === "(b)" && "value" in event && Array.isArray(event.value) &&
      event.value.length === 1 && typeof event.value[0] === "boolean";
    const isProperties = event.interface === PROPERTIES && event.member === "PropertiesChanged" &&
      event.signature === "(sa{sv}as)" && "target" in event &&
      ((event.path === this.#path && event.target === SESSION) ||
        (event.path === this.#seatPath && event.target === "org.freedesktop.login1.Seat") ||
        (event.path === "/org/freedesktop/login1" && event.target === MANAGER));
    if (!isRequest && !isPreparation && !isProperties) {
      this.#fail("invalid_observation");
    }
  }

  #publish(reason: DesktopLockReason): void {
    if (this.#current.reason === reason) {
      return;
    }
    this.#current = Object.freeze({ available: reason === "unlocked", reason });
    this.#notifyAgain = true;
    if (this.#notifying) {
      return;
    }
    this.#notifying = true;
    try {
      while (this.#notifyAgain) {
        this.#notifyAgain = false;
        const current = this.#current;
        for (const listener of [...this.#listeners]) {
          if (current !== this.#current) {
            break;
          }
          if (current.available && this.#expired()) {
            this.#fail("stale");
            break;
          }
          if (!this.#listeners.has(listener)) {
            continue;
          }
          try {
            listener(current);
          } catch {
            this.#listeners.delete(listener);
            this.#fail("subscriber_failed");
          }
        }
      }
    } finally {
      this.#notifying = false;
      if (this.#closed) {
        this.#listeners.clear();
      }
    }
  }

  #fail(reason: DesktopLockReason): void {
    if (this.#terminal) {
      return;
    }
    this.#stop();
    this.#publish(reason);
  }

  #stop(): void {
    this.#terminal = true;
    clearTimeout(this.#timer);
    this.#buffer = Buffer.alloc(0);
    killGroup(this.#child?.pid);
  }

  #isStopped(): boolean {
    return this.#terminal;
  }
}
