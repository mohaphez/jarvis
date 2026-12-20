import { isAbsolute, join, normalize } from "node:path";
import { parseArgs } from "node:util";

import { SESSION_LIMITS } from "@jarvis/configuration";
import { VOICE_START_LIMITS } from "@jarvis/core";
import { WAKE_THRESHOLD } from "@jarvis/voice";

import { agentCommand } from "./agent/command.js";
import { desktopCommand } from "./desktop/command.js";
import { connectorsCommand } from "./connectors/command.js";
import { remindersCommand } from "./reminders/command.js";
import { trayCommand } from "./tray/tray.js";
import { audioCheck } from "./audio-check.js";
import { audioCalibrate, audioProfiles, audioReset, audioSaveCurrent } from "./audio-commands.js";
import { sendCommand } from "./client.js";
import { commandNamed, SESSION_COMMANDS } from "./contract.js";
import { doctor } from "./doctor.js";
import { MENU_COPY as copy } from "./menu-copy.js";
import { menu } from "./menu.js";
import { memoryCommand } from "./memory/menu.js";
import { conversationsCommand } from "./memory/conversations.js";
import { modulesCommand } from "./modules/commands.js";
import { run } from "./owner.js";
import { permissionSettings } from "./permission-settings.js";
import type { CliPorts } from "./ports.js";
import { listModels, removeKey, selectModel, setDiagnostics, setKey, setup } from "./setup.js";
import { parseUsageInteger, parseWakeThreshold } from "./usage.js";
import { wakeCheck, wakeTest } from "./wake-commands.js";
import { wakeCalibrate } from "./wake-calibration.js";

export type { CliPorts, CredentialStore } from "./ports.js";
export { TerminalInput, type InputStream } from "./input.js";
export { TerminalOutput, type OutputStream } from "./output.js";

const EXIT_USAGE = 2;
/** A terminal output could not be opened nonblocking, so an interactive command was refused. */
const EXIT_UNSAFE_TERMINAL = 4;
/** Commands that show trusted prompts or run Jarvis: they need every terminal output writable without blocking. */
const INTERACTIVE = new Set(["settings", "setup", "key set", "run", "wake test", "wake calibrate", "audio check", "audio save-current", "audio calibrate"]);
const RUN_OPTIONS = new Set(["hands-free", "timer-reconnect", "standby", "wake-models", "wake-threshold", "idle-seconds", "check-in", "max-starts", "max-session-seconds"]);

const HELP = [
  "Jarvis: a voice assistant for the Linux terminal. Conversation languages depend on the selected model.",
  "Run jarvis run and press 2 for each starter module you want. Enter skips it.",
  "Say ‘Set a timer for one minute’ or type timer 55. Type jobs help for private history.",
  "Hands-free voice Timer needs no desktop verification by default. Typed Timer and jobs require it.",
  "Timer accepts 1 second to 24 hours. Install, enable and approve its local capability first.",
  "By default, confirm each operation locally with a fresh code and choose alerts for that countdown.",
  "For English practice, enable English Coach. Say ‘Start English Coach’ or type coach while idle.",
  "Coach requires desktop verification by default. Change voice action settings under modules > Installed modules.",
  "",
  "Usage: jarvis <command>",
  "  (no arguments)            Open Home in a terminal; show this help in a pipe.",
  "  settings                  Change preferences in one terminal visit.",
  "  doctor                    Read-only local configuration diagnostics; no key, network or devices.",
  "  modules [help]            Browse local catalogs, manage pinned modules or author new modules.",
  "  agent [help]              Configure and consent to one local loopback agent endpoint for bounded delegated tasks.",
  "  desktop [help]            Private X11 session for one approved window: open allowed app, inspect, focus, click or type.",
  "  connectors [help]         Local-only mail/calendar/browser/files routes with previews, confirmation and reconciliation.",
  "  reminders [help]          Add, list, cancel or reschedule local reminders with consent and quiet hours.",
  "  tray [help]               Run the Linux X11 tray with private IPC, pause/resume/emergency-stop and opt-in XDG autostart.",
  "  memory [help]             Review local notes in a private terminal visit; access starts off.",
  "  conversations             Save, search and delete local voice transcripts.",
  "",
  "Set up (refused while Jarvis is running):",
  "  setup                     Introduction, voice model choice and optional key entry.",
  "  models                    List the voice models.",
  "  select <choice>           Select a voice model by number or provider/environment/model.",
  "  key set                   Store the selected provider's key in the system keyring (typed hidden).",
  "  key remove                Remove that key from the keyring.",
  "  diagnostics on|off        Numeric diagnostics for the next run (off by default).",
  "  permissions list          Show saved local microphone and exact hosted voice permissions.",
  "  permissions revoke <scope>",
  "                            Return microphone-check, conversation, wake, connections or all to ask.",
  "",
  "Run:",
  "  run --hands-free --timer-reconnect  Share verified Timer events and reopen the mic and paid voice on finish for this run",
  "  run --hands-free          Start standby and allow nearby speakers to start installed Timers with alerts",
  "                            and English Coach sessions on your voice route without codes until quit. Charges may apply.",
  "  run [--standby] [--wake-models <directory>] [--wake-threshold <decimal>] [--idle-seconds <10..60>] [--check-in]",
  "                            --standby listens for ‘Hey Jarvis’ using ~/.local/share/jarvis/wake-models unless overridden.",
  "                            Start Jarvis. Default idle is 20 s; a shorter profile limit still wins.",
  "                            --check-in gives one local cue 5 s before idle close (off by default).",
  "                            --max-starts <1..10000> caps accepted starts for this run only (default uncapped).",
  "                            --max-session-seconds <60..900> shortens each attempt's maximum, including setup.",
  "  start <run options>       Alias for run only when an explicit run option is supplied.",
  "                            Bare jarvis start starts a conversation in an already running Jarvis.",
  "",
  "Prepare local wake (no provider, credential or hosted connection):",
  "  wake check --wake-models <directory>",
  "                            Offline read-only model, route and saved-choice preflight; microphone closed.",
  "  wake test --wake-models <directory>",
  "                            Freshly consented one-shot local detector trial, at most 15 s; no rearm.",
  "  wake calibrate --wake-models <directory>",
  "                            Guided quiet/control and three local attempts; recommends only consistent thresholds.",
  "                            --wake-threshold applies to run/test/calibrate. Lower values can open paid sessions accidentally.",
  "                            Approved models are not downloaded; Hey Jarvis is non-commercial only.",
  "",
  "Check the microphone (no setup or key needed; no audio is sent or saved):",
  "  audio check [--playback]  Measure background noise, speech level and clipping on this computer.",
  "                            --playback plays the speech part back once from memory.",
  "  audio save-current        Read and optionally save the current input level; separately choose automation.",
  "  audio calibrate           Guide local quiet/speech measurements and bounded input-volume steps.",
  "  audio profiles            Show saved per-input levels and whether automatic volume is on (no device access).",
  "  audio reset               Forget saved levels and disable automation (current system volume is unchanged).",
  "",
  "Control a running Jarvis from another terminal:",
  ...Object.entries(SESSION_COMMANDS).map(([name, text]) => `  ${name.padEnd(26)}${text}`),
  "",
  "Spoken controls during a conversation:",
  "  sleep                     Ends the conversation.",
  "  stop talking              Stops the reply.",
  "  Local controls match supported whole phrases only; model language support does not extend them.",
  "  Speech never grants microphone or hosted connection permission.",
  "",
  "Exit status: 0 success, 1 refused or failed, 2 usage error, 3 Jarvis is not running,",
  "4 the terminal cannot be written without blocking (setup, key set, run, wake test/calibrate and interactive audio commands refuse to start).",
];

/**
 * Parse arguments and run one command. Arguments never carry a key and are never echoed
 * back: a usage error names the problem, not the text that caused it.
 */
export async function runCli(args: readonly string[], ports: CliPorts): Promise<number> {
  if (args[0] === "conversations" && args.length === 1) return conversationsCommand(ports);
  if (args[0] === "agent") return agentCommand(ports, args.slice(1));
  if (args[0] === "desktop") return desktopCommand(ports, args.slice(1));
  if (args[0] === "connectors") return connectorsCommand(ports, args.slice(1));
  if (args[0] === "reminders") return remindersCommand(ports, args.slice(1));
  if (args[0] === "tray") return trayCommand(ports, args.slice(1));
  if (args[0] === "modules") return modulesCommand(ports, args.slice(1));
  if (args[0] === "memory") return memoryCommand(ports, args.slice(1));
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" },
        standby: { type: "boolean" },
        "hands-free": { type: "boolean" },
        "timer-reconnect": { type: "boolean" },
        "wake-models": { type: "string" },
        "wake-threshold": { type: "string" },
        "idle-seconds": { type: "string" },
        "check-in": { type: "boolean" },
        "max-starts": { type: "string" },
        "max-session-seconds": { type: "string" },
        playback: { type: "boolean" },
      },
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch {
    return usage(ports, "Unknown option or missing option value.");
  }
  const { positionals, values } = parsed;
  const [requestedCommand, ...rest] = positionals;
  const command = requestedCommand === "start" && parsed.tokens.some((token) => token.kind === "option" && RUN_OPTIONS.has(token.name))
    ? "run" : requestedCommand;
  const options = parsed.tokens.filter((token) => token.kind === "option").map((token) => token.name);
  if (new Set(options).size !== options.length) {
    return usage(ports, "Specify each option only once.");
  }
  if (values.help === true || command === "help") {
    for (const line of HELP) {
      ports.stdout.line(line);
    }
    return 0;
  }
  if (values["timer-reconnect"] === true && values["hands-free"] !== true) {
    return usage(ports, "--timer-reconnect requires run --hands-free.");
  }
  const standby = values.standby === true || values["hands-free"] === true;
  const runOnly = standby || values["idle-seconds"] !== undefined || values["check-in"] === true ||
    values["max-starts"] !== undefined || values["max-session-seconds"] !== undefined;
  if (runOnly && command !== "run") {
    return usage(ports, "--hands-free, --timer-reconnect, --standby, --idle-seconds, --check-in, --max-starts and --max-session-seconds apply to jarvis run only.");
  }
  if (values["wake-models"] !== undefined && command !== "run" && command !== "wake") {
    return usage(ports, "--wake-models applies to jarvis run and jarvis wake check/test/calibrate only.");
  }
  if (values["wake-threshold"] !== undefined && command !== "run" && command !== "wake") {
    return usage(ports, "--wake-threshold applies to jarvis run and wake test/calibrate only.");
  }

  if (command === undefined) {
    if (values.playback === true) return usage(ports, "--playback applies to jarvis audio check only.");
    if (ports.stdout.interactive && !(ports.stdout.available && ports.stderr.available)) return refuseUnsafeTerminal(ports);
    if (!ports.stdout.interactive || !ports.stdin().interactive) {
      for (const line of HELP) ports.stdout.line(line);
      return 0;
    }
    return menu(ports, "home", runCli);
  }

  const invocation =
    command === "key" || command === "audio" || command === "wake" ? `${command} ${rest[0] ?? ""}` : command;
  if (values.playback === true && invocation !== "audio check") {
    return usage(ports, "--playback applies to jarvis audio check only.");
  }
  if (INTERACTIVE.has(invocation) && !(ports.stdout.available && ports.stderr.available)) {
    return refuseUnsafeTerminal(ports);
  }

  switch (command) {
    case "settings":
      return rest.length === 0 ? menu(ports, "settings", runCli) : usage(ports, copy.settingsArgs);
    case "doctor":
      return rest.length === 0 ? doctor(ports) : usage(ports, copy.doctorArgs);
    case "setup":
      return rest.length === 0 ? setup(ports) : usage(ports, "jarvis setup takes no arguments.");
    case "models":
      return rest.length === 0 ? listModels(ports) : usage(ports, "jarvis models takes no arguments.");
    case "select":
      return rest.length === 1 && rest[0] !== undefined
        ? selectModel(ports, rest[0])
        : usage(ports, "Usage: jarvis select <number or provider/environment/model>");
    case "key":
      if (rest.length === 1 && rest[0] === "set") {
        return setKey(ports);
      }
      if (rest.length === 1 && rest[0] === "remove") {
        return removeKey(ports);
      }
      return usage(ports, "Usage: jarvis key set | jarvis key remove. Keys are typed at the prompt, never given as arguments.");
    case "run": {
      if (rest.length !== 0) {
        return usage(ports, "jarvis run takes no arguments besides its options.");
      }
      const idleSeconds = values["idle-seconds"] === undefined
        ? undefined : parseUsageInteger(values["idle-seconds"], SESSION_LIMITS.idleSeconds);
      if (idleSeconds === null) {
        return usage(
          ports,
          `--idle-seconds needs a whole number from ${String(SESSION_LIMITS.idleSeconds.minimum)} to ${String(SESSION_LIMITS.idleSeconds.maximum)}.`,
        );
      }
      const maxStarts = values["max-starts"] === undefined ? undefined : parseUsageInteger(values["max-starts"], VOICE_START_LIMITS);
      const maxSessionSeconds = values["max-session-seconds"] === undefined
        ? undefined : parseUsageInteger(values["max-session-seconds"], SESSION_LIMITS.maxSessionSeconds);
      if (maxStarts === null || maxSessionSeconds === null) {
        return usage(ports,
          `--max-starts needs a whole number from ${String(VOICE_START_LIMITS.minimum)} to ${String(VOICE_START_LIMITS.maximum)}; ` +
          `--max-session-seconds needs a whole number from ${String(SESSION_LIMITS.maxSessionSeconds.minimum)} to ${String(SESSION_LIMITS.maxSessionSeconds.maximum)}.`,
        );
      }
      const wakeThreshold = values["wake-threshold"] === undefined ? undefined : parseWakeThreshold(values["wake-threshold"]);
      if (wakeThreshold === null) {
        return usage(ports, thresholdUsage());
      }
      const home = ports.environment["HOME"];
      const wakeModels = values["wake-models"] ?? (standby && home !== undefined && isAbsolute(home)
        ? join(home, ".local/share/jarvis/wake-models") : undefined);
      if (wakeThreshold !== undefined && wakeModels === undefined) {
        return usage(ports, "--wake-threshold requires --wake-models.");
      }
      const options = {
        standby,
        handsFree: values["hands-free"] === true,
        timerReconnect: values["timer-reconnect"] === true,
        wakeModels,
        ...(wakeThreshold === undefined ? {} : { wakeThreshold }),
        ...(idleSeconds === undefined ? {} : { idleSeconds }),
        ...(values["check-in"] === true ? { checkIn: true } : {}),
        ...(maxStarts === undefined ? {} : { maxStarts }),
        ...(maxSessionSeconds === undefined ? {} : { maxSessionSeconds }),
      };
      return run(ports, options);
    }
    case "wake": {
      const directory = values["wake-models"];
      const threshold = values["wake-threshold"] === undefined ? undefined : parseWakeThreshold(values["wake-threshold"]);
      if (threshold === null) {
        return usage(ports, thresholdUsage());
      }
      if (
        rest.length === 1 &&
        (rest[0] === "check" || rest[0] === "test" || rest[0] === "calibrate") &&
        directory !== undefined &&
        isAbsolute(directory) &&
        normalize(directory) === directory &&
        !(rest[0] === "check" && threshold !== undefined)
      ) {
        if (rest[0] === "check") {
          return wakeCheck(ports, directory);
        }
        return rest[0] === "test" ? wakeTest(ports, directory, threshold) : wakeCalibrate(ports, directory, threshold);
      }
      return usage(
        ports,
        "Usage: jarvis wake check --wake-models <absolute-directory> | jarvis wake test/calibrate --wake-models <absolute-directory> [--wake-threshold <decimal>]",
      );
    }
    case "permissions":
      return permissionSettings(ports, rest);
    case "audio":
      if (rest.length === 1) {
        switch (rest[0]) {
          case "check":
            return audioCheck(ports, { playback: values.playback === true });
          case "save-current":
            return audioSaveCurrent(ports);
          case "calibrate":
            return audioCalibrate(ports);
          case "profiles":
            return audioProfiles(ports);
          case "reset":
            return audioReset(ports);
          case undefined:
          default:
            break;
        }
      }
      return usage(ports, "Usage: jarvis audio check [--playback] | save-current | calibrate | profiles | reset");
    case "diagnostics":
      if (rest.length === 1 && (rest[0] === "on" || rest[0] === "off")) {
        return setDiagnostics(ports, rest[0] === "on");
      }
      break;
    default:
      break;
  }
  const session = commandNamed(command);
  if (session === undefined) {
    return usage(ports, "Unknown command. See: jarvis help");
  }
  return rest.length === 0 ? sendCommand(ports, session) : usage(ports, `jarvis ${session} takes no arguments.`);
}

function thresholdUsage(): string {
  return `--wake-threshold needs a decimal from ${String(WAKE_THRESHOLD.minimum)} to ${String(WAKE_THRESHOLD.maximum)}.`;
}

/**
 * Refuse before any input, profile, lock, device or provider work. The notice goes only to an
 * output that is safe to write; with none, the exit status alone reports it.
 */
function refuseUnsafeTerminal(ports: CliPorts): number {
  const notice =
    "Jarvis cannot write to this terminal without risking a hang, so it will not start. " +
    "A running Jarvis can still be stopped with: jarvis shutdown";
  (ports.stderr.available ? ports.stderr : ports.stdout).line(notice);
  return EXIT_UNSAFE_TERMINAL;
}

function usage(ports: CliPorts, message: string): number {
  ports.stderr.line(message);
  return EXIT_USAGE;
}
