import type { DesktopLockObserver, DesktopLockSample } from "@jarvis/security";

import type { JobHostChange } from "./ports.js";

/** Process-owned policy shared by execution, history, questions and local output. */
export class DesktopJobs {
  readonly #observer: DesktopLockObserver;
  readonly #terminal: () => boolean;
  readonly #listeners = new Set<(change: JobHostChange) => void>();
  readonly #unsubscribe: () => void;
  #subscribed = false;
  #closed = false;
  #closing: Promise<void> | undefined;
  #sample: DesktopLockSample = { available: false, reason: "starting" };

  constructor(observer: DesktopLockObserver, terminal: () => boolean) {
    this.#observer = observer;
    this.#terminal = terminal;
    this.#unsubscribe = observer.subscribe((sample) => {
      this.#sample = sample;
      for (const listener of this.#listeners) listener((sample.available as unknown) === true && sample.reason === "unlocked" ? "changed" : "locked");
    });
    this.#subscribed = true;
  }

  available(): boolean {
    const sample = this.#observer.sample();
    return this.#subscribed && !this.#closed && this.#terminal() && sample === this.#sample &&
      (sample.available as unknown) === true && sample.reason === "unlocked";
  }

  guidance(): string {
    const reason = this.#observer.sample().reason;
    if (reason === "unlocked" && this.available()) return "Local actions and private job history are available. Type timer 30 or jobs help.";
    if (reason === "starting" || reason === "verification_required" || reason === "locked" || reason === "changed") {
      return "Local actions and job history are locked. Lock then unlock this graphical desktop once while Jarvis stays open to verify observation. Plain conversation remains available.";
    }
    return "Local actions and job history are unavailable. A verified local graphical session and the Linux gjs lock helper are required. Check your desktop setup, then restart Jarvis; there is no override. Plain conversation remains available.";
  }

  subscribe(listener: (change: JobHostChange) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    for (const listener of this.#listeners) listener("revoked");
    this.#unsubscribe();
    this.#listeners.clear();
    this.#closing = this.#observer.close();
    return this.#closing;
  }
}
