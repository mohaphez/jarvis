import type { LocalVoice, Releasable } from "@jarvis/core";
import { connectionSaved, destinationOf } from "@jarvis/configuration";
import { inspectPermissions, loadProfile, permissionsPath, profilePath } from "@jarvis/configuration/files";
import { voiceCapabilitiesFor } from "@jarvis/providers";
import {
  armWakeObserved,
  createLinuxVoice,
  readWakeModels,
  VoiceError,
  WAKE_THRESHOLD,
  WakeScoreAccumulator,
  type VoiceFaultCode,
} from "@jarvis/voice";

import { PERMISSIONS_ERROR_TEXT, PROFILE_ERROR_TEXT, VOICE_ERROR_TEXT } from "./copy.js";
import { isYes, type TerminalInput } from "./input.js";
import type { CliPorts } from "./ports.js";
import { locateProfile, whileOwned } from "./profile-access.js";

const ANSWER_MS = 60_000;
const LISTEN_MS = 15_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const EXIT_FORCED = 130;

/**
 * Inspect approved model bytes and saved configuration only. This never takes the ownership
 * lock, opens audio, resolves a credential or constructs a provider. Saved choices describe
 * future prompts, not the state of a running process or an active grant.
 */
export async function wakeCheck(ports: CliPorts, directory: string): Promise<number> {
  ports.stdout.line("Wake readiness: offline file and saved-settings check only. The microphone stays closed.");
  let modelsReady = false;
  try {
    readWakeModels(directory);
    modelsReady = true;
    ports.stdout.line("Model files: ready; all three files have the approved type, size and SHA-256 digest.");
  } catch (error) {
    ports.stdout.line(modelFailure(error));
  }

  const profileFile = profilePath(ports.environment);
  const permissionsFile = permissionsPath(ports.environment);
  if (profileFile === null || permissionsFile === null) {
    ports.stdout.line("Prerequisites: unavailable; set HOME or XDG_CONFIG_HOME to an absolute directory.");
    printGuidance(ports);
    return 1;
  }
  const [profile, permissions] = await Promise.all([loadProfile(profileFile), inspectPermissions(permissionsFile)]);
  let routeReady = false;
  let destination = null;
  if (!profile.ok) {
    ports.stdout.line(`Voice route: unavailable; ${PROFILE_ERROR_TEXT[profile.error.code]}`);
  } else {
    destination = destinationOf(profile.profile, "voice");
    if (destination === null) {
      ports.stdout.line("Voice route: unavailable; no voice model is selected. Run: jarvis setup");
    } else if (voiceCapabilitiesFor(destination) === undefined) {
      ports.stdout.line("Voice route: unavailable; the selected route is unsupported. Run: jarvis models");
    } else {
      routeReady = true;
      ports.stdout.line("Voice route: configured and supported.");
    }
  }

  let permissionsReady = false;
  if (!permissions.ok) {
    const reason =
      permissions.error.code === "recovery_pending"
        ? "a permission save or recovery is pending; no saved choice is reported"
        : PERMISSIONS_ERROR_TEXT[permissions.error.code];
    ports.stdout.line(`Saved choices: unavailable; ${reason}. No permission is inferred.`);
  } else {
    permissionsReady = true;
    if (routeReady && destination !== null) {
      const saved = permissions.permissions;
      ports.stdout.line(
        `Future prompts: wake ${saved.wake ? "saved" : "will ask"}; conversation ${saved.conversation ? "saved" : "will ask"}; ` +
          `this exact hosted destination ${connectionSaved(saved, destination) ? "saved" : "will ask"}.`,
      );
    } else {
      ports.stdout.line("Future prompts: cannot be determined until a supported voice route is configured.");
    }
    ports.stdout.line("Saved choices do not show an active process or grant; temporary once/process choices are not saved.");
  }
  printGuidance(ports);
  return modelsReady && routeReady && permissionsReady ? 0 : 1;
}

function printGuidance(ports: CliPorts): void {
  ports.stdout.line(
    "Permission lifetime: a once wake choice ends when standby capture releases and never rearms; " +
      "process allows rearming until this run exits; always remembers wake across launches and allows standby to resume. " +
      "A new question defaults to deny. Revoke saved wake with: jarvis permissions revoke wake",
  );
  ports.stdout.line("After prerequisites pass, pass the absolute path of your existing approved model directory: jarvis run --standby --wake-models <directory>");
  ports.stdout.line("Manual start remains available without wake models: jarvis run");
  ports.stdout.line("Jarvis does not download models. The Hey Jarvis model is restricted to non-commercial use; check its license.");
  ports.stdout.line("Ready files do not prove device operation, detection accuracy, false-wake rate or audio quality; those need a separate local trial and hardware checks.");
}

function modelFailure(error: unknown): string {
  if (!(error instanceof VoiceError) || (error.code !== "wake_model_unavailable" && error.code !== "wake_model_rejected")) {
    return "Model files: unavailable; the approved files could not be checked.";
  }
  const file = error.detail ?? "A required model";
  return error.code === "wake_model_unavailable"
    ? `Model files: unavailable; ${file} is missing, unreadable, a symbolic link or not a regular file.`
    : `Model files: rejected; ${file} is oversized or its SHA-256 digest is not approved.`;
}

/** A separately consented, one-shot detector trial under the same profile ownership lock as run. */
export async function wakeTest(ports: CliPorts, directory: string, threshold: number = WAKE_THRESHOLD.default): Promise<number> {
  const input = ports.stdin();
  if (!input.interactive) {
    ports.stderr.line("jarvis wake test needs a terminal: it asks for fresh consent before opening the microphone.");
    return 1;
  }
  // Discard input until the trusted question takes over; pasted-ahead consent never answers it.
  input.listen(() => undefined);
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    ports.stderr.line(location.message);
    return 1;
  }
  const result = await whileOwned(location, () => new WakeTrial(ports, input, directory, threshold).run());
  if (typeof result === "number") {
    return result;
  }
  ports.stderr.line(result.message);
  return 1;
}

type TrialOutcome = "detected" | "timeout" | "cancelled" | "denied" | "failed";

class WakeTrial {
  readonly #ports: CliPorts;
  readonly #input: TerminalInput;
  readonly #directory: string;
  readonly #threshold: number;
  readonly #scores = new WakeScoreAccumulator();
  readonly #stop = new AbortController();
  #fault: VoiceFaultCode | undefined;
  #startError: unknown;
  #settle: ((outcome: TrialOutcome) => void) | undefined;
  #warmups = 0;
  #drops = 0;
  #observed = false;

  constructor(ports: CliPorts, input: TerminalInput, directory: string, threshold: number) {
    this.#ports = ports;
    this.#input = input;
    this.#directory = directory;
    this.#threshold = threshold;
  }

  async run(): Promise<number> {
    const removeSignals = this.#watchSignals();
    let voice: LocalVoice | undefined;
    let closeVoice: (() => Promise<void>) | undefined;
    let stopListening: (() => void) | undefined;
    let outcome: TrialOutcome = "cancelled";
    let closeFailed = false;
    try {
      const source = this.#ports.voice({
        mode: "hey-jarvis",
        modelDirectory: this.#directory,
        threshold: this.#threshold,
      });
      if (source.kind === "linux") {
        // A detector trial never opts into saved input levels or applies volume.
        const voiceOptions = { ...source.options };
        delete voiceOptions.inputVolume;
        const linuxVoice = createLinuxVoice({
          ...voiceOptions,
          onFault: (fault) => {
            this.#fault = fault.code;
            this.#settle?.("failed");
          },
        });
        voice = linuxVoice;
        closeVoice = () => linuxVoice.close();
      } else {
        voice = source.voice;
        closeVoice = source.close;
      }
      if (!(await this.#consent())) {
        outcome = "denied";
      } else {
        stopListening = this.#input.listen((event) => {
          if (event.kind === "end") {
            this.#stop.abort();
          }
        });
        this.#ports.stdout.line("Warming up the local detector for at most 15 seconds. Wait for scoring readiness; Ctrl-C or Ctrl-D cancels.");
        outcome = await this.#listenOnce(voice);
      }
    } catch (error) {
      this.#startError = error;
      outcome = "failed";
    } finally {
      stopListening?.();
      try {
        await closeVoice?.();
      } catch {
        closeFailed = true;
      }
      removeSignals();
    }
    if (closeFailed) {
      this.#ports.stderr.line("The wake trial could not confirm that local audio closed.");
      return 1;
    }
    return this.#report(outcome);
  }

  async #consent(): Promise<boolean> {
    this.#ports.stdout.line(
      "This separate one-shot trial opens the microphone for local wake detection for up to 15 seconds. " +
        "It starts no conversation or provider, saves no permission or audio, and changes no volume or settings.",
    );
    const answered = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(ANSWER_MS)]);
    if (!(await this.#input.fresh()) || answered.aborted) {
      this.#ports.stdout.line("Wake trial cancelled. The microphone was not opened.");
      return false;
    }
    this.#ports.stdout.write("Open the microphone for this one local trial? Type yes to approve [deny]: ");
    const event = await this.#input.next(answered);
    if (event.kind === "line") {
      const approved = isYes(event.text) && !this.#stop.signal.aborted;
      if (!approved) {
        this.#ports.stdout.line("Not approved. The microphone was not opened and nothing was saved.");
      }
      return approved;
    }
    this.#ports.stdout.line();
    this.#ports.stdout.line(
      `${this.#stop.signal.aborted ? "Wake trial cancelled." : "Consent ended without approval."} ` +
        "The microphone was not opened and nothing was saved.",
    );
    return false;
  }

  async #listenOnce(voice: LocalVoice): Promise<TrialOutcome> {
    return new Promise((resolve) => {
      let listener: Releasable | undefined;
      let settled = false;
      const finish = (result: TrialOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.#settle = undefined;
        clearTimeout(timeout);
        this.#stop.signal.removeEventListener("abort", onAbort);
        listener?.release();
        resolve(result);
      };
      const onAbort = (): void => {
        finish("cancelled");
      };
      const timeout = setTimeout(() => {
        finish("timeout");
      }, LISTEN_MS);
      this.#settle = finish;
      this.#stop.signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (this.#stop.signal.aborted) {
          finish("cancelled");
          return;
        }
        listener = armWakeObserved(voice, () => {
          // Defer a synchronous injected callback until armWake has returned its handle.
          queueMicrotask(() => {
            finish("detected");
          });
        }, {
          onReady: () => {
            if (!settled) {
              this.#observed = true;
              this.#ports.stdout.line("Detector ready: the first valid score has completed. Listening for “Hey Jarvis”.");
            }
          },
          onWarming: () => {
            if (!settled) {
              this.#observed = true;
              this.#warmups++;
            }
          },
          onDrop: () => {
            if (!settled) {
              this.#observed = true;
              this.#drops++;
            }
          },
          onScore: (sample) => {
            if (!settled) {
              this.#observed = true;
              this.#scores.add(sample);
            }
          },
        });
        if (this.#fault !== undefined) {
          finish("failed");
        }
      } catch (error) {
        this.#startError = error;
        finish("failed");
      }
    });
  }

  #report(outcome: TrialOutcome): number {
    switch (outcome) {
      case "detected":
        this.#printMeasurements();
        this.#ports.stdout.line("Wake detected once. Local audio is closed; no conversation or provider was started and nothing was saved.");
        return 0;
      case "timeout":
        this.#printMeasurements();
        this.#ports.stdout.line("No wake detected within 15 seconds. Local audio is closed and the detector was not rearmed.");
        return 1;
      case "cancelled":
      case "denied":
        if (outcome === "cancelled") {
          this.#ports.stdout.line("Wake trial cancelled. Local audio is closed and the detector was not rearmed.");
        }
        return 1;
      case "failed":
        this.#ports.stderr.line(this.#failureText());
        return 1;
    }
  }

  #printMeasurements(): void {
    if (!this.#observed) {
      this.#ports.stdout.line(
        `Detector measurement: numeric observations unavailable from this adapter; applied threshold ${String(this.#threshold)}.`,
      );
      return;
    }
    const summary = this.#scores.summary(this.#warmups, this.#drops);
    const peak = summary.peakScore === null ? "none" : summary.peakScore.toFixed(3);
    const signal = summary.peakSignalDbfs === null ? "unavailable" : `${summary.peakSignalDbfs.toFixed(1)} dBFS`;
    this.#ports.stdout.line(
      `Detector measurement: peak score ${peak}; applied threshold ${String(this.#threshold)}; ` +
        `warmup replies ${String(summary.warmups)}; dropped chunks ${String(summary.drops)}; peak signal ${signal}.`,
    );
  }

  #failureText(): string {
    if (this.#startError instanceof VoiceError) {
      return VOICE_ERROR_TEXT[this.#startError.code];
    }
    if (this.#fault !== undefined) {
      return "Wake detection failed. Local audio is closed and the detector was not rearmed.";
    }
    return "The wake trial could not start. Local audio is closed and no conversation or provider was started.";
  }

  /** A signal cancels through normal cleanup; a second one exits at once. */
  #watchSignals(): () => void {
    let signalled = false;
    const onSignal = (): void => {
      if (signalled) {
        process.exit(EXIT_FORCED);
      }
      signalled = true;
      this.#stop.abort();
    };
    for (const signal of SIGNALS) {
      process.on(signal, onSignal);
    }
    return () => {
      for (const signal of SIGNALS) {
        process.removeListener(signal, onSignal);
      }
    };
  }
}
