import { isAbsolute, normalize } from "node:path";

import { destinationOf, type ProviderDestination, type ProviderSelection } from "@jarvis/configuration";
import { ConversationHost } from "@jarvis/conversation";
import { voiceCapabilitiesFor } from "@jarvis/providers";
import { acquireProfileOwnership, type ConsentPrompt, serveControl } from "@jarvis/security";
import { VoiceError, type WakeOption } from "@jarvis/voice";

import {
  commandNamed,
  type CommandResponse,
  type CommandResult,
  diagnosticsView,
  parseControlRequest,
  SESSION_COMMANDS,
  type SessionCommand,
  statusView,
} from "./contract.js";
import { EVIDENCE_TEXT, PATH_ERROR_TEXT, REFUSAL_TEXT, VOICE_ERROR_TEXT } from "./copy.js";
import { isYes, type LineEvent, type TerminalInput } from "./input.js";
import type { CliPorts } from "./ports.js";
import { locateProfile, readProfile } from "./profile-access.js";
import { responseLines, routeLabel } from "./render.js";
import { Screen } from "./screen.js";

export interface RunOptions {
  /** Arm local wake detection at start. Needs `wakeModels`. */
  readonly standby: boolean;
  /** Absolute directory with the approved "Hey Jarvis" model files. */
  readonly wakeModels: string | undefined;
}

/** Longest wait for the whole shutdown; the host's own bounds are 3 s (provider) and 4 s (voice). */
const SHUTDOWN_MS = 10_000;
/** Longest wait for the event display to finish after the host closed its feed. */
const DISPLAY_DRAIN_MS = 1_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

type StopCause = "command" | "input_closed" | "signal" | "fault";

/** Exit status: 0 after a requested stop, 1 when shutdown overran, 70 after an internal fault. */
const EXIT_FAULT = 70;
const EXIT_FORCED = 130;

/**
 * `jarvis run`: own the profile and hold one conversation host until stopped.
 *
 * Order at start: refuse without a terminal (consent is asked there), take the profile lock,
 * read the profile, create the host, serve same-user control. Order at stop: shut the host
 * down (sessions end and close within their deadlines, then local voice), stop serving
 * control, then release the lock last.
 */
export async function run(ports: CliPorts, options: RunOptions): Promise<number> {
  const input = ports.stdin();
  if (!input.interactive) {
    ports.stderr.line("jarvis run needs a terminal: it asks you there before it connects to a provider.");
    return 1;
  }
  const wake = wakeOption(options);
  if (typeof wake === "string") {
    ports.stderr.line(wake);
    return 2;
  }
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    ports.stderr.line(location.message);
    return 1;
  }
  const owned = await acquireProfileOwnership(location.runtime, location.file);
  if (!owned.ok) {
    ports.stderr.line(PATH_ERROR_TEXT[owned.error.code]);
    return 1;
  }
  try {
    const loaded = await readProfile(location.file);
    if (!loaded.ok) {
      ports.stderr.line(loaded.message);
      return 1;
    }
    const profile = loaded.profile;
    const destination = destinationOf(profile, "voice");
    if (profile.voice === null || destination === null) {
      ports.stderr.line(REFUSAL_TEXT.not_configured);
      return 1;
    }
    if (voiceCapabilitiesFor(destination) === undefined) {
      ports.stderr.line(REFUSAL_TEXT.provider_unavailable);
      return 1;
    }
    const owner = new Owner(ports, input, profile.voice, wake.mode !== "manual");
    let host: ConversationHost;
    try {
      host = new ConversationHost({
        profile,
        voice: ports.voice(wake),
        providers: ports.providers(ports.credentials()),
        consentPrompt: owner.consentPrompt,
      });
    } catch (error) {
      ports.stderr.line(error instanceof VoiceError ? VOICE_ERROR_TEXT[error.code] : "Jarvis could not start its voice host.");
      return 1;
    }
    return await owner.serve(host, owned.ownership.controlPath, options.standby);
  } finally {
    await owned.ownership.release();
  }
}

function wakeOption(options: RunOptions): WakeOption | string {
  if (options.wakeModels === undefined) {
    return options.standby ? REFUSAL_TEXT.no_wake : { mode: "manual" };
  }
  if (!isAbsolute(options.wakeModels) || normalize(options.wakeModels) !== options.wakeModels) {
    return "--wake-models needs an absolute directory path.";
  }
  return { mode: "hey-jarvis", modelDirectory: options.wakeModels };
}

/** One running Jarvis: its terminal, its command handling and its stop. */
class Owner {
  readonly consentPrompt: ConsentPrompt;
  readonly #ports: CliPorts;
  readonly #input: TerminalInput;
  readonly #screen: Screen;
  readonly #voice: ProviderSelection;
  readonly #wakeAvailable: boolean;
  readonly #stopped: Promise<StopCause>;
  #requestStop: (cause: StopCause) => void = () => undefined;
  #host: ConversationHost | undefined;
  /** The open consent question: the next typed line answers it, nothing earlier. */
  #answer: ((event: LineEvent) => void) | undefined;

  constructor(ports: CliPorts, input: TerminalInput, voice: ProviderSelection, wakeAvailable: boolean) {
    this.#ports = ports;
    this.#input = input;
    this.#voice = voice;
    this.#wakeAvailable = wakeAvailable;
    this.#screen = new Screen(ports.stdout, voice);
    this.#stopped = new Promise((resolve) => {
      let requested = false;
      this.#requestStop = (cause) => {
        if (!requested) {
          requested = true;
          resolve(cause);
        }
      };
    });
    this.consentPrompt = {
      askConnection: (destination, signal) => this.#askConsent(destination, signal),
    };
  }

  async serve(host: ConversationHost, controlPath: string, standby: boolean): Promise<number> {
    this.#host = host;
    const display = this.#display(host);
    const served = await serveControl(controlPath, {
      parse: parseControlRequest,
      handle: (request) => this.execute(request.command),
    });
    if (!served.ok) {
      this.#ports.stderr.line(PATH_ERROR_TEXT[served.error.code]);
      await withDeadline(host.shutdown(), SHUTDOWN_MS);
      return 1;
    }
    const stopListening = this.#input.listen((event) => {
      this.#onLine(event);
    });
    const removeSignals = this.#watchProcess();
    this.#screen.line(`Jarvis is running with ${routeLabel(this.#voice)}.`);
    this.#screen.line("Press Enter to talk. Type help for commands, or quit to stop. Spoken: “sleep”, “stop talking”.");
    if (standby && !host.standby()) {
      this.#screen.line(REFUSAL_TEXT.busy);
    }

    const cause = await this.#stopped;
    this.#screen.line("Shutting down…");
    const closed = await withDeadline(host.shutdown(), SHUTDOWN_MS);
    await withDeadline(display, DISPLAY_DRAIN_MS);
    await served.server.close();
    stopListening();
    this.#input.close();
    removeSignals();
    if (!closed) {
      this.#screen.line("Shutdown did not finish in time. Jarvis is exiting anyway.");
      return 1;
    }
    this.#screen.line("Jarvis stopped.");
    return cause === "fault" ? EXIT_FAULT : 0;
  }

  /** The command contract, shared by the terminal and the control socket. */
  async execute(command: SessionCommand): Promise<CommandResponse> {
    const host = this.#host;
    if (host === undefined) {
      throw new Error("not serving");
    }
    const result = await this.#result(host, command);
    return { result, status: statusView(this.#voice, host.status()) };
  }

  async #result(host: ConversationHost, command: SessionCommand): Promise<CommandResult> {
    const done: CommandResult = { kind: "done" };
    switch (command) {
      case "start": {
        const started = host.start();
        return started.accepted ? { kind: "started", session: started.session } : { kind: "refused", reason: started.reason };
      }
      case "stop":
        await host.stop();
        return done;
      case "stop-talking":
        return host.stopTalking() ? done : { kind: "refused", reason: "no_conversation" };
      case "mute":
        await host.mute();
        return done;
      case "unmute":
        if (host.status().shutDown) {
          return { kind: "refused", reason: "shut_down" };
        }
        host.unmute();
        return done;
      case "standby": {
        if (!this.#wakeAvailable) {
          return { kind: "refused", reason: "no_wake" };
        }
        if (host.standby()) {
          return done;
        }
        const status = host.status();
        return { kind: "refused", reason: status.shutDown ? "shut_down" : status.muted ? "muted" : "busy" };
      }
      case "status":
        return done;
      case "diagnostics":
        return { kind: "diagnostics", diagnostics: diagnosticsView(host.diagnostics()) };
      case "shutdown":
        // After this answer is sent: the socket closes only once the host has shut down.
        setImmediate(() => {
          this.#requestStop("command");
        });
        return { kind: "shutting_down" };
    }
  }

  async #display(host: ConversationHost): Promise<void> {
    for await (const event of host.events()) {
      this.#screen.show(event);
    }
  }

  #onLine(event: LineEvent): void {
    const answer = this.#answer;
    if (answer !== undefined) {
      answer(event);
      return;
    }
    if (event.kind === "end") {
      this.#requestStop("input_closed");
      return;
    }
    if (event.kind === "overlong") {
      this.#screen.line("That line is too long. Type help for commands.");
      return;
    }
    const word = event.text.trim().toLowerCase();
    if (word === "help") {
      this.#screen.lines(Object.entries(SESSION_COMMANDS).map(([name, text]) => `  ${name.padEnd(13)} ${text}`));
      this.#screen.line("  Enter alone starts a conversation; quit stops Jarvis.");
      return;
    }
    const command = word === "" ? "start" : word === "quit" || word === "exit" ? "shutdown" : commandNamed(word);
    if (command === undefined) {
      this.#screen.line("Unknown command. Type help for commands.");
      return;
    }
    this.#host?.interact();
    void this.execute(command).then(
      (response) => {
        // A started conversation and a shutdown report themselves through their own events.
        if (response.result.kind !== "started" && response.result.kind !== "shutting_down") {
          this.#screen.lines(responseLines(command, response));
        }
      },
      () => {
        this.#screen.line("That command failed.");
      },
    );
  }

  /** Trusted local consent: the exact destination, asked in this terminal, answered only by a typed yes. */
  #askConsent(destination: ProviderDestination, signal: AbortSignal): Promise<boolean> {
    if (this.#answer !== undefined || signal.aborted) {
      return Promise.resolve(false);
    }
    const capabilities = voiceCapabilitiesFor(destination);
    this.#screen.line(`Jarvis wants to connect to the ${destination.role} model ${routeLabel(destination)}.`);
    this.#screen.line(
      `While the conversation is open, your microphone audio and the conversation go to ${destination.provider} ` +
        `(${destination.environment}). Model status: ${
          capabilities === undefined ? "unknown" : EVIDENCE_TEXT[capabilities.conversation]
        }.`,
    );
    this.#screen.line("Nothing is recorded on this computer. Approval lasts until Jarvis stops.");
    this.#screen.prompt("Connect? Type yes to allow [no]: ");
    return new Promise((resolve) => {
      const settle = (allowed: boolean): void => {
        this.#answer = undefined;
        signal.removeEventListener("abort", onAbort);
        resolve(allowed);
      };
      // Aborted by the start deadline, a mute, a stop or shutdown: the question is withdrawn.
      const onAbort = (): void => {
        this.#screen.withdrawn("The question closed without an answer (time ran out, or the conversation was stopped or muted). Nothing was sent.");
        settle(false);
      };
      this.#answer = (event) => {
        const allowed = event.kind === "line" && isYes(event.text);
        this.#screen.answered(allowed ? "Approved." : "Not approved. Nothing was sent.");
        settle(allowed);
        if (event.kind === "end") {
          this.#requestStop("input_closed");
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Signals and internal faults stop Jarvis; a second signal exits at once. */
  #watchProcess(): () => void {
    let signalled = false;
    const onSignal = (): void => {
      if (signalled) {
        process.exit(EXIT_FORCED);
      }
      signalled = true;
      this.#requestStop("signal");
    };
    const onFault = (): void => {
      // The error itself is not shown: it may quote provider or device data.
      this.#screen.line("Jarvis hit an internal error and is shutting down.");
      this.#requestStop("fault");
    };
    for (const signal of SIGNALS) {
      process.on(signal, onSignal);
    }
    process.on("uncaughtException", onFault);
    process.on("unhandledRejection", onFault);
    return () => {
      for (const signal of SIGNALS) {
        process.removeListener(signal, onSignal);
      }
      process.removeListener("uncaughtException", onFault);
      process.removeListener("unhandledRejection", onFault);
    };
  }
}

/** `true` when `promise` settled within `ms`. */
function withDeadline(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}
