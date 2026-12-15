import type { LocalVoice, Releasable } from "@jarvis/core";
import {
  armWakeObserved,
  createLinuxVoice,
  recommendWakeThreshold,
  VoiceError,
  WAKE_THRESHOLD,
  WakeScoreAccumulator,
  type VoiceFaultCode,
  type WakeScoreSummary,
} from "@jarvis/voice";

import { VOICE_ERROR_TEXT } from "./copy.js";
import { isYes, type LineEvent, type TerminalInput } from "./input.js";
import type { CliPorts } from "./ports.js";
import { locateProfile, whileOwned } from "./profile-access.js";

const ANSWER_MS = 60_000;
const QUIET_MS = 2_000;
const ATTEMPT_MS = 3_000;
const PHASE_DEADLINE_MS = 9_000;
const ATTEMPTS = 3;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const EXIT_FORCED = 130;

type PhaseOutcome = "done" | "timeout" | "cancelled" | "failed";
interface PhaseResult {
  readonly outcome: PhaseOutcome;
  readonly summary: WakeScoreSummary;
}

/** A finite, freshly consented local sensitivity measurement with no activation path. */
export async function wakeCalibrate(
  ports: CliPorts,
  directory: string,
  threshold: number = WAKE_THRESHOLD.default,
): Promise<number> {
  const input = ports.stdin();
  if (!input.interactive) {
    ports.stderr.line("jarvis wake calibrate needs a terminal: it asks for fresh consent before opening the microphone.");
    return 1;
  }
  input.listen(() => undefined);
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    ports.stderr.line(location.message);
    return 1;
  }
  const result = await whileOwned(location, () => new WakeCalibration(ports, input, directory, threshold).run());
  if (typeof result === "number") {
    return result;
  }
  ports.stderr.line(result.message);
  return 1;
}

class WakeCalibration {
  readonly #ports: CliPorts;
  readonly #input: TerminalInput;
  readonly #directory: string;
  readonly #threshold: number;
  readonly #stop = new AbortController();
  #stopListening: () => void = () => undefined;
  #settle: ((outcome: PhaseOutcome) => void) | undefined;
  #fault: VoiceFaultCode | undefined;
  #startError: unknown;
  #quiet: WakeScoreSummary | undefined;
  #attempts: WakeScoreSummary[] = [];
  #outcome: PhaseOutcome = "cancelled";

  constructor(ports: CliPorts, input: TerminalInput, directory: string, threshold: number) {
    this.#ports = ports;
    this.#input = input;
    this.#directory = directory;
    this.#threshold = threshold;
  }

  async run(): Promise<number> {
    const removeSignals = this.#watchSignals();
    this.#stopListening = this.#listenForEof();
    let voice: LocalVoice | undefined;
    let closeVoice: (() => Promise<void>) | undefined;
    let closeFailed = false;
    try {
      const source = this.#ports.voice({
        mode: "hey-jarvis",
        modelDirectory: this.#directory,
        threshold: this.#threshold,
      });
      if (source.kind === "linux") {
        const options = { ...source.options };
        delete options.inputVolume;
        const linuxVoice = createLinuxVoice({
          ...options,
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
        this.#outcome = "cancelled";
      } else {
        this.#ports.stdout.line(
          "This offline trial deliberately leaves input gain unchanged. Normal standby may apply a saved level while it owns capture.",
        );
        this.#ports.stdout.line("No sample can connect or start a conversation. Lower thresholds can open paid sessions accidentally.");
        const quiet = await this.#measure(
          voice,
          "Quiet control: stay quiet",
          QUIET_MS,
          "Scoring ready. Continue to stay quiet; measuring new scores now.",
        );
        this.#outcome = quiet.outcome;
        if (quiet.outcome === "done") {
          this.#quiet = quiet.summary;
          this.#reportSummary("Quiet control", quiet.summary);
          for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
            if (!(await this.#attemptPrompt(attempt))) {
              this.#outcome = "cancelled";
              break;
            }
            const measured = await this.#measure(
              voice,
              `Attempt ${String(attempt)}: wait for the speak-now cue`,
              ATTEMPT_MS,
              "Scoring ready. Say “Hey Jarvis” once now.",
            );
            this.#outcome = measured.outcome;
            if (measured.outcome !== "done") {
              break;
            }
            this.#attempts.push(measured.summary);
            this.#reportSummary(`Attempt ${String(attempt)}`, measured.summary);
          }
        }
      }
    } catch (error) {
      this.#startError = error;
      this.#outcome = "failed";
    } finally {
      this.#stopListening();
      try {
        await closeVoice?.();
      } catch {
        closeFailed = true;
      }
      removeSignals();
    }
    if (closeFailed) {
      this.#ports.stderr.line("Wake calibration could not confirm that local audio closed.");
      return 1;
    }
    return this.#report();
  }

  async #consent(): Promise<boolean> {
    this.#ports.stdout.line(
      "Calibration opens the microphone for at most 36 seconds total: one 2-second quiet control and three separately prompted " +
        "3-second attempts, including detector warmup bounds. It saves no permission, audio or settings and contacts no provider.",
    );
    const answered = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(ANSWER_MS)]);
    if (!(await this.#input.fresh()) || answered.aborted) {
      this.#ports.stdout.line("Wake calibration cancelled. The microphone was not opened.");
      return false;
    }
    this.#ports.stdout.write("Open the microphone for this bounded local calibration? Type yes to approve [deny]: ");
    const event = await this.#next(answered);
    if (event.kind === "line") {
      const approved = isYes(event.text) && !this.#stop.signal.aborted;
      if (!approved) {
        this.#ports.stdout.line("Not approved. The microphone was not opened and nothing was saved.");
      }
      return approved;
    }
    this.#ports.stdout.line();
    this.#ports.stdout.line("Wake calibration ended without approval. The microphone was not opened and nothing was saved.");
    return false;
  }

  async #attemptPrompt(attempt: number): Promise<boolean> {
    const answered = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(ANSWER_MS)]);
    if (!(await this.#input.fresh()) || answered.aborted) {
      return false;
    }
    this.#ports.stdout.write(`Attempt ${String(attempt)} of ${String(ATTEMPTS)}: press Enter to arm a fresh detector, then wait for the speak-now cue. Ctrl-C/D cancels. `);
    const event = await this.#next(answered);
    return event.kind === "line" && !this.#stop.signal.aborted;
  }

  #measure(voice: LocalVoice, instruction: string, durationMs: number, readyInstruction: string): Promise<PhaseResult> {
    this.#ports.stdout.line(`${instruction}. Warming a fresh detector; scoring must be ready before measurement starts.`);
    return new Promise((resolve) => {
      const scores = new WakeScoreAccumulator();
      const startedAt = Date.now();
      let listener: Releasable | undefined;
      let settled = false;
      let ready = false;
      let warmups = 0;
      let drops = 0;
      let durationTimer: NodeJS.Timeout | undefined;
      const finish = (outcome: PhaseOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.#settle = undefined;
        clearTimeout(deadline);
        clearTimeout(durationTimer);
        this.#stop.signal.removeEventListener("abort", onAbort);
        listener?.release();
        resolve({ outcome, summary: scores.summary(warmups, drops) });
      };
      const onAbort = (): void => {
        finish("cancelled");
      };
      const deadline = setTimeout(() => {
        finish("timeout");
      }, PHASE_DEADLINE_MS);
      this.#settle = finish;
      this.#stop.signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (this.#stop.signal.aborted) {
          finish("cancelled");
          return;
        }
        listener = armWakeObserved(
          voice,
          () => {
            // Measurement never accepts activation, including a synchronous injected callback.
            queueMicrotask(() => {
              finish("failed");
            });
          },
          {
            mode: "measure",
            onReady: () => {
              if (settled || ready) {
                return;
              }
              ready = true;
              this.#ports.stdout.line(readyInstruction);
              const remaining = Math.max(0, PHASE_DEADLINE_MS - (Date.now() - startedAt));
              durationTimer = setTimeout(() => {
                finish("done");
              }, Math.min(durationMs, remaining));
            },
            onWarming: () => {
              if (!settled) {
                warmups++;
              }
            },
            onDrop: () => {
              if (!settled) {
                drops++;
              }
            },
            onScore: (sample) => {
              if (!settled && ready) {
                scores.add(sample);
              }
            },
          },
        );
        if (this.#fault !== undefined) {
          finish("failed");
        }
      } catch (error) {
        this.#startError = error;
        finish("failed");
      }
    });
  }

  #reportSummary(label: string, summary: WakeScoreSummary): void {
    const peak = summary.peakScore === null ? "none" : summary.peakScore.toFixed(3);
    const signal = summary.peakSignalDbfs === null ? "unavailable" : `${summary.peakSignalDbfs.toFixed(1)} dBFS`;
    this.#ports.stdout.line(
      `${label}: score count ${String(summary.scores)}; peak ${peak}; applied threshold ${String(this.#threshold)}; ` +
        `warmup replies ${String(summary.warmups)}; dropped chunks ${String(summary.drops)}; peak signal ${signal}.`,
    );
  }

  #report(): number {
    if (this.#outcome !== "done") {
      if (this.#outcome === "cancelled") {
        this.#ports.stdout.line("Wake calibration cancelled. Local audio is closed and no threshold was changed or saved.");
      } else if (this.#outcome === "timeout") {
        this.#ports.stdout.line("Wake calibration timed out before a complete measurement. Local audio is closed; retry in a quieter setting.");
      } else {
        this.#ports.stderr.line(this.#failureText());
      }
      return 1;
    }
    if (this.#quiet === undefined || this.#attempts.length !== ATTEMPTS) {
      this.#ports.stderr.line("Wake calibration is incomplete. Local audio is closed and no threshold was saved.");
      return 1;
    }
    const recommendation = recommendWakeThreshold(this.#quiet, this.#attempts, this.#threshold);
    if (recommendation === null) {
      this.#ports.stdout.line(
        `No conservative threshold is supported by these measurements. Keep ${String(this.#threshold)}; ` +
          "retry with a quiet control and three clear, separate attempts. Missing scores, noise, drops or an outlier prevent a recommendation.",
      );
      this.#ports.stdout.line("Retry offline: jarvis wake calibrate --wake-models /absolute/path/to/models");
      return 1;
    }
    const value = String(recommendation);
    this.#ports.stdout.line(`Consistent local measurements support threshold ${value}. Nothing was saved and input gain was not changed.`);
    this.#ports.stdout.line(
      `Try it offline first: jarvis wake test --wake-models /absolute/path/to/models --wake-threshold ${value}`,
    );
    this.#ports.stdout.line(
      `Only after that trial: jarvis run --standby --wake-models /absolute/path/to/models --wake-threshold ${value}`,
    );
    this.#ports.stdout.line("A lower threshold can open paid sessions accidentally. Confirm the offline trial before enabling standby.");
    return 0;
  }

  #failureText(): string {
    if (this.#startError instanceof VoiceError) {
      return VOICE_ERROR_TEXT[this.#startError.code];
    }
    return "Wake calibration failed or detected an unexpected activation. Local audio is closed and no threshold was saved.";
  }

  async #next(signal: AbortSignal): Promise<LineEvent> {
    this.#stopListening();
    const event = await this.#input.next(signal);
    this.#stopListening = this.#listenForEof();
    return event;
  }

  #listenForEof(): () => void {
    return this.#input.listen((event) => {
      if (event.kind === "end") {
        this.#stop.abort();
      }
    });
  }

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
