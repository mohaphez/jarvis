import type { ProviderFailure } from "@jarvis/core";

import type { AttemptOutcome } from "./attempt.js";
import type { ResolvedRoute } from "./routes.js";
import { type CandidateCounts, checkAnswer, SDP_MAX_BYTES } from "./sdp.js";
import { ALLOWED_CLIENT_EVENTS, ALLOWED_SERVER_EVENTS, WIRE_LIMITS } from "./wire.js";

/** Largest create-session response body read, in bytes. */
const RESPONSE_MAX_BYTES = SDP_MAX_BYTES + 4 * 1024;
/** Largest credential accepted from the secret reader. */
const SECRET_MAX_CHARS = 4_096;
/** Header-safe credential characters: visible ASCII, no whitespace. */
const SECRET = /^[\x21-\x7e]+$/;
const SESSION_ID = /^[\x21-\x7e]+$/;

export type Fetch = typeof fetch;

/**
 * What one create-session request produced. Numbers and codes only: nothing here holds the
 * response body, the descriptions or the session identity beyond the accepted answer.
 * - `httpStatus`: the response status, or `0` when no response arrived.
 * - `candidates`: ICE candidate counts of the answer, or `null` when no answer was checked.
 */
export type SignalingResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly answer: string;
      readonly httpStatus: number;
      readonly candidates: CandidateCounts;
    }
  | {
      readonly ok: false;
      readonly failure: ProviderFailure;
      readonly outcome: AttemptOutcome;
      readonly httpStatus: number;
      readonly candidates: CandidateCounts | null;
    };

/** Whether `value` can be sent as a bearer credential. Never echoes it. */
export function isUsableSecret(value: unknown): value is string {
  return typeof value === "string" && value.length <= SECRET_MAX_CHARS && SECRET.test(value);
}

/**
 * Create one GPT-Live session with client delegation: `POST <route>/live/sessions`. No retry
 * and no redirect. The credential exists only in this request's header; nothing here logs or
 * returns it, the request body or the descriptions.
 */
export async function createSession(
  fetchImpl: Fetch,
  resolved: ResolvedRoute,
  instructions: string,
  offer: string,
  secret: string,
  signal: AbortSignal,
  onResponse: (status: number) => void,
  opening?: "timer-finished",
): Promise<SignalingResult> {
  const body = JSON.stringify({
    session: {
      model: resolved.model,
      instructions,
      ...(opening === "timer-finished" ? { input: [{
        type: "message", role: "developer",
        content: [{ type: "input_text", text: "Verified Timer event. A timer just finished. Speak first now in English. Tell the user their timer is up and ask what else you can help with. Then pause and listen. No introduction or new action." }],
      }] } : {}),
      // Jarvis handles any delegation itself; no provider-side reasoning model runs.
      delegation: { type: "client" },
      client: {
        data_channel: {
          allowed_client_events: ALLOWED_CLIENT_EVENTS,
          allowed_server_events: ALLOWED_SERVER_EVENTS.map((type) => ({ type })),
        },
      },
    },
    transport: { type: "webrtc", sdp: offer },
  });
  let response: Response;
  try {
    response = await fetchImpl(resolved.route.sessionsUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body,
      redirect: "error",
      signal,
    });
  } catch {
    return refused("transport", "request_failed", 0);
  }
  const status = response.status;
  if (!signal.aborted) {
    onResponse(status);
  }
  if (status !== 200 && status !== 201) {
    await response.body?.cancel().catch(() => undefined);
    return refused(failureForStatus(status), "http_rejected", status);
  }
  const text = await readBounded(response, RESPONSE_MAX_BYTES);
  if (typeof text !== "string") {
    return refused("protocol", text.outcome, status);
  }
  return parseAnswer(text, resolved, status);
}

function refused(
  failure: ProviderFailure,
  outcome: AttemptOutcome,
  httpStatus: number,
  candidates: CandidateCounts | null = null,
): SignalingResult {
  return { ok: false, failure, outcome, httpStatus, candidates };
}

function failureForStatus(status: number): ProviderFailure {
  if (status === 401 || status === 403) {
    return "authentication";
  }
  if (status === 402 || status === 429) {
    return "quota";
  }
  return status >= 500 ? "transport" : "unavailable";
}

function parseAnswer(text: string, resolved: ResolvedRoute, httpStatus: number): SignalingResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refused("protocol", "json_invalid", httpStatus);
  }
  const id = field(field(value, "session"), "id");
  if (typeof id !== "string" || id.length > WIRE_LIMITS.idChars || !SESSION_ID.test(id)) {
    return refused("protocol", "metadata_invalid", httpStatus);
  }
  const transport = field(value, "transport");
  const sdp = field(transport, "sdp");
  if (field(transport, "type") !== "webrtc" || typeof sdp !== "string") {
    return refused("protocol", "transport_invalid", httpStatus);
  }
  const checked = checkAnswer(sdp, resolved.route.candidates);
  if (!checked.ok) {
    return refused("protocol", checked.rejection, httpStatus, checked.candidates);
  }
  return { ok: true, sessionId: id, answer: checked.sdp, httpStatus, candidates: checked.candidates };
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

interface BodyFailure {
  readonly outcome: "body_unreadable" | "body_too_large";
}

const UNREADABLE: BodyFailure = { outcome: "body_unreadable" };
const TOO_LARGE: BodyFailure = { outcome: "body_too_large" };

/** Read the body as UTF-8 within `maxBytes`, or say why it could not be read. */
async function readBounded(response: Response, maxBytes: number): Promise<string | BodyFailure> {
  const body = response.body;
  if (body === null) {
    return UNREADABLE;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) {
        break;
      }
      const value: unknown = read.value;
      if (!(value instanceof Uint8Array)) {
        await reader.cancel().catch(() => undefined);
        return UNREADABLE;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return TOO_LARGE;
      }
      chunks.push(value);
    }
  } catch {
    return UNREADABLE;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return UNREADABLE;
  }
}
