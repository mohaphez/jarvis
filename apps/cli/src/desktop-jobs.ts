import type { DesktopLockObserver, DesktopLockReason, DesktopLockSample } from "@jarvis/security";

import type { JobHostChange } from "./ports.js";
import type { VoiceAction } from "./modules/verification.js";

function verifiedUnlock(sample: DesktopLockSample): boolean {
  return sample.reason === "unlocked" && (sample.available as unknown) === true;
}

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
  #locked = false;
  readonly #verification: Readonly<Record<VoiceAction, boolean>>;

  constructor(observer: DesktopLockObserver, terminal: () => boolean, verification: Readonly<Record<VoiceAction, boolean>> = { timer: true, coach: true, "text-stats": true }) {
    this.#observer = observer;
    this.#verification = verification;
    this.#terminal = terminal;
    this.#unsubscribe = observer.subscribe((sample) => {
      const wasVerified = verifiedUnlock(this.#sample);
      this.#sample = sample;
      if (sample.reason === "locked") this.#locked = true;
      if (verifiedUnlock(sample)) this.#locked = false;
      // Finishing an initial check without a session takes no authority away.
      // A detected lock or loss of a verified desktop still withdraws work.
      const changed = verifiedUnlock(sample) || (!wasVerified && this.#unverifiedVoiceAllowed(sample));
      for (const listener of this.#listeners) listener(changed ? "changed" : "locked");
    });
    this.#subscribed = true;
  }

  available(): boolean {
    const sample = this.#observer.sample();
    return this.#subscribed && !this.#closed && this.#terminal() && sample === this.#sample && verifiedUnlock(sample);
  }

  requiresVerification(action: VoiceAction): boolean { return (this.#verification[action] as unknown) !== false; }

  /** Current observer reason, for capability inventories and guidance. No paths or payloads. */
  lockReason(): DesktopLockReason { return this.#sample.reason; }

  allowsVoice(action: VoiceAction): boolean {
    if (this.requiresVerification(action)) return this.available();
    const sample = this.#observer.sample();
    return this.#subscribed && !this.#closed && sample === this.#sample &&
      ((verifiedUnlock(sample) && this.#terminal()) || this.#unverifiedVoiceAllowed(sample));
  }

  #unverifiedVoiceAllowed(sample: DesktopLockSample): boolean {
    return !this.#locked && this.#terminal() &&
      (sample.reason === "starting" || sample.reason === "changed" ||
       sample.reason === "verification_required" || sample.reason === "observer_unavailable" ||
       sample.reason === "stale" || sample.reason === "invalid_observation" ||
       sample.reason === "session_unavailable");
  }

  actionGuidance(): string | undefined {
    switch (this.#sample.reason) {
      case "verification_required":
        return "Desktop verification is pending for protected actions and history. Type help for details.";
      case "observer_unavailable":
        return "Desktop checks unavailable. Protected actions and history are off. Screen locks cannot be monitored.";
      case "session_unavailable":
        return "No verified desktop session for this terminal. Protected actions and history are off. Screen locks cannot be monitored.";
      case "stale":
      case "invalid_observation":
      case "subscriber_failed":
        return "Desktop checks stopped. Protected actions and history are off. Screen locks cannot be monitored.";
      case "locked":
        return "Desktop locked. Private actions are paused.";
      case "starting":
      case "changed":
      case "unlocked":
      case "closed":
        return undefined;
    }
  }

  guidance(): string {
    const reason = this.#observer.sample().reason;
    if (reason === "unlocked" && this.available()) return "Desktop verified. Type jobs help for private history.";
    if (reason === "starting" || reason === "changed") return "Checking the desktop for private actions…";
    if (reason === "locked") return "Desktop locked. Private actions are paused.";
    if (reason === "verification_required") return "For protected actions and history, lock the desktop for 3 seconds and sign back in.";
    return this.actionGuidance() ?? "Private actions require a verified desktop and a private terminal.";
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
