import { isAbsolute, normalize } from "node:path";

import { hasControlCharacters } from "@jarvis/sdk";

import { menuLine, pickMenu } from "../menu-view.js";
import { trustedTerminal } from "../modules/actions.js";
import type { CliPorts } from "../ports.js";
import { locateProfile, whileOwned } from "../profile-access.js";
import {
  AGENT_DEFAULTS,
  agentConfigInput,
  parseAgentConfig,
  readAgentConfig,
  writeAgentConfig,
  type AgentConfig,
} from "./config.js";

const TIMEOUT = () => AbortSignal.timeout(120_000);

const HELP = [
  "Local agent delegation",
  "jarvis agent opens a private terminal menu for one configured loopback HTTP endpoint.",
  "Nothing is enabled by default. Saving alone grants no consent; Enable separately approves the exact endpoint and model.",
  "Delegation runs through the same independent job store as local tools: one task per approval, bounded output/time, visible status, cancellation and untrusted result.",
  "Commands while Jarvis runs: agent status | agent result | agent cancel | agent <objective> | agent follow <objective>.",
  "Only http://127.0.0.1:<port>/<path> endpoints are accepted. No cloud, account or arbitrary command route is offered.",
].join("\n");

export async function agentCommand(ports: CliPorts, args: readonly string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "help" || args[0] === "--help" || args[0] === "-h")) {
    for (const line of HELP.split("\n")) menuLine(ports, line);
    return 0;
  }
  if (args.length !== 0) {
    ports.stderr.line("jarvis agent takes no arguments. Use jarvis agent help.");
    return 2;
  }
  if (!trustedTerminal(ports) || !ports.stdout.privateTerminal) {
    ports.stderr.line("Local agent configuration needs a private terminal. Open a local terminal and run jarvis agent.");
    return 1;
  }
  const location = await locateProfile(ports.environment);
  if (!location.ok) { menuLine(ports, location.message); return 1; }
  const result = await whileOwned(location, async () => {
    try {
      for (;;) {
        const loaded = await readAgentConfig(location.file);
        if (!loaded.ok) {
          menuLine(ports, "Local agent configuration is invalid or unreadable. Configure it again; nothing is enabled.");
        } else if (loaded.config === null) {
          menuLine(ports, "Local agent delegation: not configured. Nothing is enabled.");
        } else {
          showConfig(ports, loaded.config);
        }
        const config = loaded.ok ? loaded.config : null;
        const choice = await pickMenu(ports, TIMEOUT(), "Local agent delegation", [
          { id: "configure", label: config === null ? "Configure loopback endpoint" : "Change endpoint, scope or budget", help: "Enter a loopback URL, model, workspace, allowed operations and bounds." },
          ...(config === null ? [] : [{
            id: "toggle", label: config.enabled ? "Disable delegation" : "Enable delegation for this exact endpoint",
            help: config.enabled ? "Stop accepting new agent tasks for this run." : "Explicitly consent to this exact reasoning destination and scope.",
          }]),
          { id: "back", label: "Back", help: "Leave the configuration unchanged." },
        ]);
        if (choice === undefined || choice === "back") return 0;
        if (choice === "configure") {
          const next = await configure(ports, config);
          if (next === null) continue;
          if (!(await writeAgentConfig(location.file, next))) {
            menuLine(ports, "Agent configuration could not be saved. Nothing changed.");
            continue;
          }
          menuLine(ports, next.enabled ? "Agent configuration saved and enabled." : "Agent configuration saved disabled. Enable it separately when ready.");
        } else if (choice === "toggle" && config !== null) {
          const enabled = !config.enabled;
          if (enabled) {
            const confirm = await pickMenu(ports, TIMEOUT(), `Enable delegated tasks to this exact loopback endpoint and model? ${config.endpoint} · ${config.model} · workspace ${config.workspace} · operations ${config.allowedOperations.join(", ")} · budget ${String(config.maxCalls)} call(s), ${String(config.maxOutputBytes)} output bytes, ${String(config.timeoutSeconds)} s?`, [
              { id: "back", label: "Cancel", help: "Keep delegation disabled." },
              { id: "enable", label: "Enable this exact agent destination", help: "Tasks still require one fresh owner confirmation for each objective." },
            ]);
            if (confirm !== "enable") continue;
          }
          if (!(await writeAgentConfig(location.file, { ...config, enabled }))) {
            menuLine(ports, "Agent configuration could not be saved. Nothing changed.");
            continue;
          }
          menuLine(ports, enabled ? "Local agent delegation enabled. Each task still needs fresh owner confirmation." : "Local agent delegation disabled.");
        }
      }
    } catch {
      menuLine(ports, "Local agent configuration failed. Nothing was enabled or sent.");
      return 1;
    }
  });
  return typeof result === "number" ? result : 1;
}

function showConfig(ports: CliPorts, config: AgentConfig): void {
  menuLine(ports, `Local agent delegation: ${config.enabled ? "enabled" : "disabled"}.`);
  menuLine(ports, `Endpoint: ${config.endpoint}`);
  menuLine(ports, `Destination: local-agent / loopback / ${config.model}`);
  menuLine(ports, `Workspace: ${config.workspace}`);
  menuLine(ports, `Allowed operations: ${config.allowedOperations.join(", ")}`);
  menuLine(ports, `Budget per run: ${String(config.maxCalls)} call(s), output up to ${String(config.maxOutputBytes)} bytes, timeout ${String(config.timeoutSeconds)} s.`);
}

async function configure(ports: CliPorts, current: AgentConfig | null): Promise<AgentConfig | null> {
  const endpoint = await readLine(ports, `Loopback agent endpoint URL (http://127.0.0.1:PORT/path): `, 512);
  if (endpoint === undefined) return null;
  const model = await readLine(ports, `Agent model identifier [${current?.model ?? AGENT_DEFAULTS.model}]: `, 128);
  if (model === undefined) return null;
  const workspace = await readLine(ports, `Absolute allowed workspace path${current === null ? "" : ` [${current.workspace}]`}: `, 512);
  if (workspace === undefined) return null;
  const operations = await readLine(ports, `Allowed operations, comma-separated [${(current?.allowedOperations ?? AGENT_DEFAULTS.allowedOperations).join(",")}]: `, 512);
  if (operations === undefined) return null;
  const calls = await readLine(ports, `Maximum calls per run, 1-8 [${String(current?.maxCalls ?? AGENT_DEFAULTS.maxCalls)}]: `, 8);
  if (calls === undefined) return null;
  const bytes = await readLine(ports, `Maximum output bytes, 1-4096 [${String(current?.maxOutputBytes ?? AGENT_DEFAULTS.maxOutputBytes)}]: `, 8);
  if (bytes === undefined) return null;
  const timeout = await readLine(ports, `Task timeout seconds, 1-60 [${String(current?.timeoutSeconds ?? AGENT_DEFAULTS.timeoutSeconds)}]: `, 8);
  if (timeout === undefined) return null;
  const parsedOperations = (operations === "" ? (current?.allowedOperations ?? AGENT_DEFAULTS.allowedOperations) : operations.split(","))
    .map((item) => item.trim()).filter((item) => item.length > 0);
  const chosenWorkspace = workspace === "" ? current?.workspace ?? "" : workspace;
  const config = agentConfigInput({
    endpoint,
    model: model === "" ? current?.model ?? AGENT_DEFAULTS.model : model,
    workspace: chosenWorkspace,
    allowedOperations: parsedOperations,
    maxCalls: parseInteger(calls, current?.maxCalls ?? AGENT_DEFAULTS.maxCalls),
    maxOutputBytes: parseInteger(bytes, current?.maxOutputBytes ?? AGENT_DEFAULTS.maxOutputBytes),
    timeoutSeconds: parseInteger(timeout, current?.timeoutSeconds ?? AGENT_DEFAULTS.timeoutSeconds),
    enabled: false,
  });
  if (config === null) {
    menuLine(ports, "Agent configuration refused: use a loopback URL, absolute normalized workspace, 1-16 unique lowercase operation ids and in-range bounds. Nothing changed.");
    return null;
  }
  const review = await pickMenu(ports, TIMEOUT(), "Save this disabled agent configuration?", [
    { id: "back", label: "Cancel", help: "Change nothing." },
    { id: "save", label: "Save configuration", help: "Saved disabled; enabling is a separate explicit choice." },
  ]);
  if (review !== "save") return null;
  if (parseAgentConfig(config) === null || !isAbsolute(config.workspace) || normalize(config.workspace) !== config.workspace) return null;
  return config;
}

function parseInteger(text: string, fallback: number): number {
  if (text === "") return fallback;
  return /^[0-9]{1,4}$/u.test(text) ? Number(text) : Number.NaN;
}

async function readLine(ports: CliPorts, prompt: string, maxBytes: number): Promise<string | undefined> {
  if (!(await ports.stdin().fresh())) return undefined;
  ports.stdout.write(prompt);
  const event = await ports.stdin().next(AbortSignal.timeout(120_000));
  ports.stdout.line();
  if (event.kind !== "line") return undefined;
  if (Buffer.byteLength(event.text, "utf8") > maxBytes || hasControlCharacters(event.text)) {
    menuLine(ports, "Input refused: too long or contained control characters. Nothing changed.");
    return undefined;
  }
  return event.text.trim();
}
