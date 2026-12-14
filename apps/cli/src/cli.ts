import { parseArgs } from "node:util";

import { audioCheck } from "./audio-check.js";
import { audioCalibrate, audioProfiles, audioReset, audioSaveCurrent } from "./audio-commands.js";
import { sendCommand } from "./client.js";
import { commandNamed, SESSION_COMMANDS } from "./contract.js";
import { run } from "./owner.js";
import { permissionSettings } from "./permission-settings.js";
import type { CliPorts } from "./ports.js";
import { listModels, removeKey, selectModel, setDiagnostics, setKey, setup } from "./setup.js";

export type { CliPorts, CredentialStore } from "./ports.js";
export { TerminalInput, type InputStream } from "./input.js";
export { TerminalOutput, type OutputStream } from "./output.js";

const EXIT_USAGE = 2;
/** A terminal output could not be opened nonblocking, so an interactive command was refused. */
const EXIT_UNSAFE_TERMINAL = 4;
/** Commands that show trusted prompts or run Jarvis: they need every terminal output writable without blocking. */
const INTERACTIVE = new Set(["setup", "key set", "run", "audio check", "audio save-current", "audio calibrate"]);

const HELP = [
  "Jarvis: a voice assistant for the Linux terminal. Plain conversation in English and Persian.",
  "No tools, browsing, accounts, timers or modules in this version.",
  "",
  "Usage: jarvis <command>",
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
  "  run [--standby --wake-models <directory>]",
  "                            Start Jarvis in this terminal. Press Enter to talk.",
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
  "  “sleep” / «بخواب»                ends the conversation.",
  "  “stop talking” / «حرف نزن»       stops the reply.",
  "",
  "Exit status: 0 success, 1 refused or failed, 2 usage error, 3 Jarvis is not running,",
  "4 the terminal cannot be written without blocking (setup, key set, run and interactive audio commands refuse to start).",
];

/**
 * Parse arguments and run one command. Arguments never carry a key and are never echoed
 * back: a usage error names the problem, not the text that caused it.
 */
export async function runCli(args: readonly string[], ports: CliPorts): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" },
        standby: { type: "boolean" },
        "wake-models": { type: "string" },
        playback: { type: "boolean" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    return usage(ports, "Unknown option or missing option value.");
  }
  const { positionals, values } = parsed;
  const [command, ...rest] = positionals;
  if (values.help === true || command === undefined || command === "help") {
    for (const line of HELP) {
      ports.stdout.line(line);
    }
    return 0;
  }
  const runOptions = values.standby === true || values["wake-models"] !== undefined;
  if (runOptions && command !== "run") {
    return usage(ports, "--standby and --wake-models apply to jarvis run only.");
  }

  const invocation = command === "key" || command === "audio" ? `${command} ${rest[0] ?? ""}` : command;
  if (values.playback === true && invocation !== "audio check") {
    return usage(ports, "--playback applies to jarvis audio check only.");
  }
  if (INTERACTIVE.has(invocation) && !(ports.stdout.available && ports.stderr.available)) {
    return refuseUnsafeTerminal(ports);
  }

  switch (command) {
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
    case "run":
      return rest.length === 0
        ? run(ports, { standby: values.standby === true, wakeModels: values["wake-models"] })
        : usage(ports, "jarvis run takes no arguments besides its options.");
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
