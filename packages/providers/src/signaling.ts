import type { ProviderFailure } from "@jarvis/core";

import type { ResolvedRoute } from "./routes.js";
import { isAcceptableAnswer, SDP_MAX_BYTES } from "./sdp.js";
import { ALLOWED_CLIENT_EVENTS, ALLOWED_SERVER_EVENTS, WIRE_LIMITS } from "./wire.js";

/** Largest create-session response body read, in bytes. */
const RESPONSE_MAX_BYTES = SDP_MAX_BYTES + 4 * 1024;
/** Largest credential accepted from the secret reader. */
const SECRET_MAX_CHARS = 4_096;
/** Header-safe credential characters: visible ASCII, no whitespace. */
const SECRET = /^[\x21-\x7e]+$/;
const SESSION_ID = /^[\x21-\x7e]+$/;

export type Fetch = typeof fetch;

export type SignalingResult =
  | { readonly ok: true; readonly sessionId: string; readonly answer: string }
  | { readonly ok: false; readonly failure: ProviderFailure };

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
): Promise<SignalingResult> {
  const body = JSON.stringify({
    session: {
      model: resolved.model,
      instructions,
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
    return { ok: false, failure: "transport" };
  }
  if (response.status !== 200 && response.status !== 201) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, failure: failureForStatus(response.status) };
  }
  const text = await readBounded(response, RESPONSE_MAX_BYTES);
  if (text === undefined) {
    return { ok: false, failure: "protocol" };
  }
  return parseAnswer(text, resolved);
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

function parseAnswer(text: string, resolved: ResolvedRoute): SignalingResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, failure: "protocol" };
  }
  const session = field(value, "session");
  const transport = field(value, "transport");
  const id = field(session, "id");
  const type = field(transport, "type");
  const sdp = field(transport, "sdp");
  if (
    typeof id !== "string" ||
    id.length > WIRE_LIMITS.idChars ||
    !SESSION_ID.test(id) ||
    type !== "webrtc" ||
    typeof sdp !== "string" ||
    !isAcceptableAnswer(sdp, resolved.route.candidates)
  ) {
    return { ok: false, failure: "protocol" };
  }
  return { ok: true, sessionId: id, answer: sdp };
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Read the body as UTF-8, or `undefined` when it exceeds `maxBytes` or is not valid UTF-8. */
async function readBounded(response: Response, maxBytes: number): Promise<string | undefined> {
  const body = response.body;
  if (body === null) {
    return undefined;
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
        return undefined;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
}
