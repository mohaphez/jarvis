import type { ProviderFailure, Speaker } from "@jarvis/core";
import { utf8ByteLength } from "@jarvis/sdk";

/**
 * GPT-Live data-channel protocol: bounded decoding of server events and encoding of the two
 * client events Jarvis sends. Rules from docs/providers/typescript-live.md, "Rules for F2 and V2".
 */
export const WIRE_LIMITS = {
  /** Largest data-channel message accepted, in UTF-8 bytes. */
  messageBytes: 16 * 1024,
  /** Largest transcript delta, in UTF-16 code units. */
  deltaChars: 4_096,
  /** Largest identifier or error code. */
  idChars: 128,
} as const;

const EVENT_TYPE = /^[a-z][a-z0-9_.]{0,95}$/;
const IDENTIFIER = /^[\x21-\x7e]+$/;

/**
 * Error codes and types that end the session whatever their correlation fields say
 * (opencode `transport-machine.ts:91-94`). OpenAI publishes no closed list.
 */
const FATAL_ERRORS: ReadonlyMap<string, ProviderFailure> = new Map<string, ProviderFailure>([
  ["session_expired", "expired"],
  ["invalid_api_key", "authentication"],
  ["authentication_error", "authentication"],
  ["permission_error", "authentication"],
  ["insufficient_quota", "quota"],
  ["billing_hard_limit_reached", "quota"],
]);

/** Server events Jarvis reads; the provider is asked to send nothing else. */
export const ALLOWED_SERVER_EVENTS = [
  "session.started",
  "session.input_transcript.delta",
  "session.output_transcript.delta",
  "session.delegation.created",
  "session.input_audio.muted",
  "session.input_audio.unmuted",
  "session.usage.updated",
  "session.closed",
  "error",
] as const;

/** Client events Jarvis sends. */
export const ALLOWED_CLIENT_EVENTS = ["session.close", "session.commentary.append"] as const;

export type ServerEvent =
  | { readonly kind: "started"; readonly sessionId: string }
  /**
   * `startMs` is where the fragment starts on the session's audio timeline, when the provider
   * sent it. Arrival order is not speech order: fragments of one speaker may arrive late.
   */
  | {
      readonly kind: "transcript";
      readonly speaker: Speaker;
      readonly text: string;
      readonly startMs: number | undefined;
    }
  | { readonly kind: "delegation"; readonly id: string; readonly target: string }
  | { readonly kind: "closed" }
  /** Ends the session. Correlation fields are not read. */
  | { readonly kind: "fatal"; readonly failure: ProviderFailure }
  /** Rejects the client event named by `clientEventId`, or none when absent. */
  | { readonly kind: "error"; readonly clientEventId: string | undefined }
  /** A Responses envelope; never requested, so its arrival is a protocol violation. */
  | { readonly kind: "responses" }
  /** Known informational events (mute acknowledgments, usage); validated, then ignored. */
  | { readonly kind: "informational" }
  /** A well-formed event of a type Jarvis does not read. */
  | { readonly kind: "unknown" };

/** `undefined` means the message is malformed and the session must fail closed. */
export function decodeServerEvent(message: unknown): ServerEvent | undefined {
  if (typeof message !== "string" || message.length > WIRE_LIMITS.messageBytes) {
    return undefined;
  }
  if (utf8ByteLength(message) > WIRE_LIMITS.messageBytes) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  const type = parsed["type"];
  if (typeof type !== "string" || !EVENT_TYPE.test(type)) {
    return undefined;
  }
  switch (type) {
    case "session.started":
      return decodeStarted(parsed);
    case "session.input_transcript.delta":
      return decodeTranscript(parsed, "user");
    case "session.output_transcript.delta":
      return decodeTranscript(parsed, "assistant");
    case "session.delegation.created":
      return decodeDelegation(parsed);
    case "session.closed":
      return optionalUsage(parsed["usage"]) ? { kind: "closed" } : undefined;
    case "session.usage.updated":
      return optionalUsage(parsed["usage"]) ? { kind: "informational" } : undefined;
    case "session.input_audio.muted":
    case "session.input_audio.unmuted":
      return optionalId(parsed["client_event_id"]) ? { kind: "informational" } : undefined;
    case "error":
      return decodeError(parsed);
    case "response.event":
      return { kind: "responses" };
    default:
      return { kind: "unknown" };
  }
}

function decodeStarted(event: Record<string, unknown>): ServerEvent | undefined {
  const session = event["session"];
  if (!isRecord(session) || !isId(session["id"])) {
    return undefined;
  }
  return { kind: "started", sessionId: session["id"] };
}

function decodeTranscript(event: Record<string, unknown>, speaker: Speaker): ServerEvent | undefined {
  const delta = event["delta"];
  if (typeof delta !== "string" || delta.length > WIRE_LIMITS.deltaChars) {
    return undefined;
  }
  const start = event["start_ms"];
  const end = event["end_ms"];
  if (start === undefined && end === undefined) {
    return { kind: "transcript", speaker, text: delta, startMs: undefined };
  }
  if (!isOffset(start) || !isOffset(end) || start > end) {
    return undefined;
  }
  return { kind: "transcript", speaker, text: delta, startMs: start };
}

function decodeDelegation(event: Record<string, unknown>): ServerEvent | undefined {
  const delegation = event["delegation"];
  if (!isRecord(delegation) || !isId(delegation["id"]) || !isId(delegation["target"])) {
    return undefined;
  }
  return { kind: "delegation", id: delegation["id"], target: delegation["target"] };
}

function decodeError(event: Record<string, unknown>): ServerEvent | undefined {
  const error = event["error"];
  if (!isRecord(error)) {
    return undefined;
  }
  // A fatal code or type ends the session even when everything else is unreadable.
  for (const field of [error["code"], error["type"]]) {
    if (typeof field === "string") {
      const failure = FATAL_ERRORS.get(field);
      if (failure !== undefined) {
        return { kind: "fatal", failure };
      }
    }
  }
  for (const field of [error["code"], error["type"]]) {
    if (field !== undefined && field !== null && !isId(field)) {
      return undefined;
    }
  }
  // Every present correlation field must be valid and they must agree. The outer `event_id`
  // is the server's own identifier and never names a client event.
  let named: string | undefined;
  for (const field of [error["client_event_id"], error["event_id"], event["client_event_id"]]) {
    if (field === undefined || field === null) {
      continue;
    }
    if (!isId(field) || (named !== undefined && named !== field)) {
      return undefined;
    }
    named = field;
  }
  return { kind: "error", clientEventId: named };
}

/** Encode `session.close`. */
export function encodeClose(eventId: string): string {
  return JSON.stringify({ type: "session.close", event_id: eventId });
}

/** Encode a spoken note. A verified host event outside a delegation uses a null id. */
export function encodeCommentary(eventId: string, delegationId: string | null, content: string): string {
  return JSON.stringify({
    type: "session.commentary.append",
    event_id: eventId,
    delegation_id: delegationId,
    content,
  });
}

function optionalUsage(usage: unknown): boolean {
  if (usage === undefined || usage === null) {
    return true;
  }
  if (!isRecord(usage)) {
    return false;
  }
  const seconds = usage["seconds"];
  return seconds === undefined || (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0);
}

function optionalId(value: unknown): boolean {
  return value === undefined || value === null || isId(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length <= WIRE_LIMITS.idChars && IDENTIFIER.test(value);
}

function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
