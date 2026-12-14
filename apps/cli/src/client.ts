import { locateControl, sendControl } from "@jarvis/security";

import { CONTROL_VERSION, type ControlRequest, parseCommandResponse, type SessionCommand } from "./contract.js";
import { CONTROL_ERROR_TEXT, PATH_ERROR_TEXT } from "./copy.js";
import type { CliPorts } from "./ports.js";
import { locateProfile } from "./profile-access.js";
import { responseLines } from "./render.js";

/** One request and its answer: the control transport's 2 s read plus 5 s handler bounds, with margin. */
const CLIENT_MS = 10_000;
/** Exit status when no Jarvis is running for this profile. */
const EXIT_NOT_RUNNING = 3;
/** Every way a control call can fail: local path checks, then the transport and the owner's answer. */
const CALL_ERROR_TEXT = { ...PATH_ERROR_TEXT, ...CONTROL_ERROR_TEXT };

/** Send one command to the Jarvis that owns this user's profile and show its answer. */
export async function sendCommand(ports: CliPorts, command: SessionCommand): Promise<number> {
  const location = await locateProfile(ports.environment);
  if (!location.ok) {
    ports.stderr.line(location.message);
    return 1;
  }
  const where = await locateControl(location.runtime, location.file);
  if (!where.ok) {
    ports.stderr.line(PATH_ERROR_TEXT[where.error.code]);
    return where.error.code === "not_running" ? EXIT_NOT_RUNNING : 1;
  }
  const request: ControlRequest = { version: CONTROL_VERSION, command };
  const call = await sendControl(where.path, request, AbortSignal.timeout(CLIENT_MS));
  if (!call.ok) {
    const code = call.error.code;
    ports.stderr.line(CALL_ERROR_TEXT[code]);
    return code === "not_running" ? EXIT_NOT_RUNNING : 1;
  }
  if (!call.response.ok) {
    ports.stderr.line(CONTROL_ERROR_TEXT[call.response.code]);
    return 1;
  }
  const parsed = parseCommandResponse(call.response.value);
  if (!parsed.ok) {
    ports.stderr.line(CONTROL_ERROR_TEXT.invalid_response);
    return 1;
  }
  const lines = responseLines(command, parsed.value);
  const target = parsed.value.result.kind === "refused" ? ports.stderr : ports.stdout;
  for (const line of lines) {
    target.line(line);
  }
  return parsed.value.result.kind === "refused" ? 1 : 0;
}
