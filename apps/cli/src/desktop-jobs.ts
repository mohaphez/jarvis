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

  failureGuidance(): string | undefined {
    switch (this.#sample.reason) {
      case "observer_unavailable":
        return "Desktop verification failed. Check /usr/bin/gjs and systemd-logind, then restart Jarvis in a local desktop terminal.";
      case "session_unavailable":
        return "Desktop verification failed. Restart Jarvis in a terminal on the active local graphical desktop.";
      case "stale":
      case "invalid_observation":
      case "subscriber_failed":
        return "Desktop verification stopped receiving reliable lock updates. Restart Jarvis and verify the desktop again.";
      case "starting":
      case "verification_required":
      case "locked":
      case "changed":
      case "unlocked":
      case "closed":
        return undefined;
    }
  }

  guidance(): string {
    const reason = this.#observer.sample().reason;
    if (reason === "unlocked" && this.available()) return "Desktop verified. Type jobs help for private history.";
    if (reason === "starting" || reason === "verification_required" || reason === "locked" || reason === "changed") {
      return "Conversation only. With Jarvis open, use Lock Screen on your computer (usually Super+L). Wait 3 seconds, sign back in and look for “Desktop verified”. Voice cannot unlock modules.";
    }
    return this.failureGuidance() ?? "Local actions and job history require a verified desktop and a private terminal.";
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
