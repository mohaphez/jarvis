import type { DesktopLockObserver, DesktopLockSample } from "@jarvis/security";

import { menuLine } from "../menu-view.js";
import type { CliPorts } from "../ports.js";

export const UNLOCK_WAIT_MS = 15_000;

export interface UnlockWait {
  readonly ok: boolean;
  readonly message?: string;
}

export function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** Whether one synchronous observer sample is a current verified unlock. */
export function desktopUnlocked(observer: DesktopLockObserver): boolean {
  const sample = observer.sample();
  return sample.available && sample.reason === "unlocked";
}

/** Cancellable bounded wait on one observer: supported transient states wait, terminal errors refuse. */
export function waitForDesktopUnlock(ports: CliPorts, observer: DesktopLockObserver, waitMs = UNLOCK_WAIT_MS): Promise<UnlockWait> {
  return new Promise((resolve) => {
    let finished = false;
    let instructionShown = false;
    let unsubscribe: (() => void) | undefined;
    const cancellation = new AbortController();
    const onSignal = (): void => { cancellation.abort(); };
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(name, onSignal);
    const cleanup = (): void => {
      clearTimeout(timer);
      cancellation.signal.removeEventListener("abort", onCancel);
      for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(name, onSignal);
      try { unsubscribe?.(); } catch { /* observer already closed */ }
    };
    const isFinished = (): boolean => finished;
    const finish = (result: UnlockWait): void => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(result);
    };
    const onCancel = (): void => {
      finish({ ok: false, message: "Action start was cancelled. Nothing was opened or sent." });
    };
    const sayOnce = (message: string): void => {
      if (instructionShown) return;
      instructionShown = true;
      menuLine(ports, message);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, message: "Desktop did not report a verified unlock in time. Nothing was opened or sent." });
    }, waitMs);
    timer.unref();
    cancellation.signal.addEventListener("abort", onCancel, { once: true });
    const observe = (sample: DesktopLockSample): void => {
      if (finished) return;
      if (sample.available && sample.reason === "unlocked") { finish({ ok: true }); return; }
      switch (sample.reason) {
        case "starting":
        case "changed":
          return; // transport or corroboration in progress: wait without a second instruction
        case "verification_required":
          sayOnce("Desktop verification is pending. Lock the desktop for 3 seconds and sign back in.");
          return;
        case "locked":
          sayOnce("Desktop is locked. Unlock it to continue; nothing was opened or sent.");
          return;
        case "observer_unavailable":
          finish({ ok: false, message: "Desktop checks are unavailable in this session. Nothing was opened or sent." });
          return;
        case "session_unavailable":
          finish({ ok: false, message: "No verified desktop session is available for this terminal. Nothing was opened or sent." });
          return;
        case "stale":
        case "invalid_observation":
        case "subscriber_failed":
          finish({ ok: false, message: "Desktop checks stopped reporting a current state. Nothing was opened or sent." });
          return;
        case "closed":
          finish({ ok: false, message: "Desktop observation closed before verification. Nothing was opened or sent." });
          return;
        case "unlocked":
          finish({ ok: false, message: "Desktop did not report a verified unlock. Nothing was opened or sent." });
          return;
      }
    };
    try {
      unsubscribe = observer.subscribe(observe);
      if (isFinished()) cleanup();
    } catch {
      finish({ ok: false, message: "Desktop checks could not be observed in this session. Nothing was opened or sent." });
    }
  });
}
