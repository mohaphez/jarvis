import type { ProviderSelection } from "@jarvis/configuration";
import type { EndReason, Finalization, ProviderFailure } from "@jarvis/core";
import { attemptOutcomeName, attemptStageName } from "@jarvis/providers";

import type { CommandResponse, Diagnostics, SessionCommand, StatusView } from "./contract.js";
import {
  ATTEMPT_OUTCOME_TEXT,
  ATTEMPT_STAGE_TEXT,
  END_TEXT,
  FAILURE_TEXT,
  FINALIZATION_TEXT,
  MICROPHONE_TEXT,
  REFUSAL_TEXT,
  STATE_TEXT,
} from "./copy.js";
import { usageLines } from "./usage.js";

/** How a route appears everywhere: `provider / environment / model`. */
export function routeLabel(selection: ProviderSelection): string {
  return `${selection.provider} / ${selection.environment} / ${selection.model}`;
}

/** The route identifier `jarvis select` accepts: `provider/environment/model`. */
export function routeId(selection: ProviderSelection): string {
  return `${selection.provider}/${selection.environment}/${selection.model}`;
}

/** One sentence for how a conversation ended, plus the close warning when there is one. */
export function endLines(end: {
  readonly reason: EndReason;
  readonly failure: ProviderFailure | null;
  readonly finalization: Finalization;
  readonly connectedMs: number;
}): string[] {
  const failure = end.failure === null ? "" : ` (${FAILURE_TEXT[end.failure]})`;
  const lines = [`Conversation ended: ${END_TEXT[end.reason]}${failure}.`];
  if (end.reason === "connect_failed" && end.failure === null) {
    lines.push("Check that a key is stored (jarvis key set) and that the network is reachable.");
  }
  if (end.reason === "provider_failed" || end.reason === "protocol_violation") {
    lines.push("With diagnostics on, jarvis diagnostics shows where the connection stopped.");
  }
  lines.push(`Connected time: ${(end.connectedMs / 1000).toFixed(1)} seconds.`);
  lines.push(FINALIZATION_TEXT[end.finalization]);
  return lines;
}

function statusLines(status: StatusView): string[] {
  const lines = [
    status.shutDown ? "Jarvis is shutting down." : "Jarvis is running.",
    `  Voice model: ${status.voice === null ? "none selected" : routeLabel(status.voice)}`,
    `  State: ${STATE_TEXT[status.state]}${status.session === null ? "" : ` (conversation ${String(status.session)})`}`,
    `  Microphone: ${microphoneText(status)}`,
    `  Standby: ${status.standby ? "on" : "off"}`,
  ];
  if (status.waitingForReply) {
    lines.push("  Waiting for a reply.");
  }
  if (status.lastEnd !== null) {
    lines.push(...endLines(status.lastEnd).map((line) => `  Last: ${line}`));
  }
  return lines;
}

/** What the microphone is doing, from state alone: muted wins over any state it is leaving. */
function microphoneText(status: StatusView): string {
  return status.muted ? MICROPHONE_TEXT.muted : MICROPHONE_TEXT[status.state];
}

/** The plain meaning of a provider attempt code, for `stage` and `outcome`; otherwise none. */
function attemptCodeText(key: string, value: number): string | undefined {
  if (key === "stage") {
    const stage = attemptStageName(value);
    return stage === undefined ? (value === 0 ? "nothing yet" : "unknown stage") : ATTEMPT_STAGE_TEXT[stage];
  }
  if (key === "outcome") {
    const outcome = attemptOutcomeName(value);
    return outcome === undefined ? "unknown outcome" : ATTEMPT_OUTCOME_TEXT[outcome];
  }
  return undefined;
}

function diagnosticsLines(diagnostics: Diagnostics): string[] {
  const lines: string[] = [];
  const section = (
    name: string,
    values: Readonly<Record<string, number | Readonly<Record<string, number>>>> | null,
    explain: (key: string, value: number) => string | undefined = () => undefined,
  ): void => {
    lines.push(`${name}:`);
    if (values === null) {
      lines.push("  (none yet)");
      return;
    }
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === "number") {
        const meaning = explain(key, value);
        lines.push(`  ${key}: ${String(value)}${meaning === undefined ? "" : ` (${meaning})`}`);
      } else {
        for (const [inner, count] of Object.entries(value)) {
          lines.push(`  ${key}.${inner}: ${String(count)}`);
        }
      }
    }
  };
  section("engine", diagnostics.engine);
  section("voice", diagnostics.voice);
  section("provider (latest connection attempt)", diagnostics.provider, attemptCodeText);
  section("host", diagnostics.host);
  return lines;
}

/** What a command's answer means, in the words both the running terminal and a client show. */
export function responseLines(command: SessionCommand, response: CommandResponse): string[] {
  const { result } = response;
  switch (result.kind) {
    case "started":
      return [`Starting conversation ${String(result.session)}.`];
    case "refused":
      return [REFUSAL_TEXT[result.reason]];
    case "shutting_down":
      return ["Jarvis is shutting down."];
    case "diagnostics":
      return result.diagnostics === null
        ? ["Diagnostics are off. Turn them on with: jarvis diagnostics on (then restart Jarvis)."]
        : diagnosticsLines(result.diagnostics);
    case "usage":
      return [...usageLines(result.usage), ...(result.usage.lastEnd === null
        ? ["No completed closure evidence yet."]
        : endLines(result.usage.lastEnd).map((line) => `  Latest closure: ${line}`))];
    case "done":
      return command === "status" ? statusLines(response.status) : [doneText(command, response.status)];
  }
}

function doneText(command: SessionCommand, status: StatusView): string {
  switch (command) {
    case "mute":
      return "Microphone muted.";
    case "unmute":
      return `Unmuted. Microphone: ${microphoneText(status)}.`;
    case "stop":
      return "No conversation is open.";
    case "stop-talking":
      return "Stopped any reply that was playing.";
    case "standby":
      return "Standby on. Wait for the ready message before saying “Hey Jarvis”.";
    case "start":
    case "status":
    case "diagnostics":
    case "usage":
    case "shutdown":
      return `State: ${STATE_TEXT[status.state]}.`;
  }
}
