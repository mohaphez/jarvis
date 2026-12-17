import { chmod, lstat } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";

import { parseJsonText, rejected } from "@jarvis/sdk/validation";
import type { ParseResult } from "@jarvis/sdk";

import { errnoOf, type LocalPathError, verifiedDirectory } from "./local-paths.js";

/** Largest control request, in UTF-8 bytes. Control commands are tiny. */
export const CONTROL_REQUEST_MAX_BYTES = 4 * 1024;
/** Largest control response, in UTF-8 bytes. */
export const CONTROL_RESPONSE_MAX_BYTES = 16 * 1024;
const MAX_CONNECTIONS = 4;
const IO_TIMEOUT_MS = 2_000;
const HANDLER_TIMEOUT_MS = 5_000;
const NEWLINE = 0x0a;

/**
 * The command set a client may send and what it answers. Supplied by the CLI (U1); this
 * module only carries one validated request and one JSON response per connection.
 */
export interface ControlHandler<Request> {
  /** Validate a decoded request. A rejection is answered with its sanitized issues. */
  parse(input: unknown): ParseResult<Request>;
  /** Answer with a JSON-serializable value. `signal` aborts at the handler deadline. */
  handle(request: Request, signal: AbortSignal): Promise<unknown>;
}

export type ControlResponse =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: "rejected" | "failed" | "too_large" | "timeout" };

export interface ControlServer {
  /** Stop accepting and drop open connections. Idempotent. */
  close(): Promise<void>;
}

export type ServeResult =
  | { readonly ok: true; readonly server: ControlServer }
  | { readonly ok: false; readonly error: LocalPathError };

/**
 * Serve same-user local control on `path`, normally `ProfileOwnership.controlPath`.
 *
 * Same-user access is enforced by the filesystem: the socket lives in the owner-only runtime
 * directory, which is verified again here, and the socket itself is made owner-only. Each
 * connection carries one newline-terminated JSON request of at most 4 KiB, read within 2 s,
 * and receives one JSON response line. At most four connections are open at once; extra
 * connections are closed unanswered.
 */
export async function serveControl<Request>(path: string, handler: ControlHandler<Request>): Promise<ServeResult> {
  const directory = await verifiedDirectory(dirname(path), "private");
  if (!directory.ok) {
    return directory;
  }
  const open = new Set<Socket>();
  // Half-open: a client that ends its write side after the request still gets the reply.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (open.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    open.add(socket);
    socket.once("close", () => open.delete(socket));
    serveConnection(socket, handler);
  });
  const listening = await new Promise<string | null>((resolve) => {
    server.once("error", (error) => {
      resolve(errnoOf(error));
    });
    server.listen({ path, exclusive: true }, () => {
      resolve(null);
    });
  });
  if (listening !== null) {
    return { ok: false, error: { code: "io_error", errno: listening } };
  }
  try {
    await chmod(path, 0o600);
  } catch (error) {
    await closeAll(server, open);
    return { ok: false, error: { code: "io_error", errno: errnoOf(error) } };
  }
  let closed: Promise<void> | undefined;
  return { ok: true, server: { close: () => (closed ??= closeAll(server, open)) } };
}

export type ControlCallResult =
  | { readonly ok: true; readonly response: ControlResponse }
  | {
      readonly ok: false;
      readonly error:
        | LocalPathError
        | { readonly code: "not_running" | "timeout" | "aborted" | "too_large" | "invalid_response" };
    };

/**
 * Send one control request to the process serving `path` (see `locateControl`). Refuses a
 * socket that is not owned by the current user or lives outside a private directory.
 */
export async function sendControl(path: string, request: unknown, signal: AbortSignal): Promise<ControlCallResult> {
  const directory = await verifiedDirectory(dirname(path), "private");
  if (!directory.ok) {
    return directory;
  }
  try {
    const stats = await lstat(path);
    if (!stats.isSocket()) {
      return { ok: false, error: { code: "not_regular_file" } };
    }
    if (stats.uid !== process.getuid?.()) {
      return { ok: false, error: { code: "wrong_owner" } };
    }
  } catch (error) {
    return errnoOf(error) === "ENOENT"
      ? { ok: false, error: { code: "not_running" } }
      : { ok: false, error: { code: "io_error", errno: errnoOf(error) } };
  }
  const line = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(line) > CONTROL_REQUEST_MAX_BYTES) {
    return { ok: false, error: { code: "too_large" } };
  }
  if (signal.aborted) {
    return { ok: false, error: { code: "aborted" } };
  }
  return new Promise((resolve) => {
    let settled = false;
    const socket = connect({ path });
    const finish = (result: ControlCallResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(result);
    };
    const onAbort = (): void => {
      finish({ ok: false, error: { code: "aborted" } });
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: { code: "timeout" } });
    }, IO_TIMEOUT_MS + HANDLER_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("error", (error) => {
      const errno = errnoOf(error);
      finish(
        errno === "ECONNREFUSED" || errno === "ENOENT"
          ? { ok: false, error: { code: "not_running" } }
          : { ok: false, error: { code: "io_error", errno } },
      );
    });
    readLine(socket, CONTROL_RESPONSE_MAX_BYTES, (text) => {
      const response = text === null ? null : parseResponse(text);
      finish(response === null ? { ok: false, error: { code: "invalid_response" } } : { ok: true, response });
    });
    // Keep the write side open until the reply arrives; `finish` closes the socket.
    socket.write(line);
  });
}

function serveConnection<Request>(socket: Socket, handler: ControlHandler<Request>): void {
  socket.setTimeout(IO_TIMEOUT_MS, () => socket.destroy());
  socket.on("error", () => undefined);
  readLine(socket, CONTROL_REQUEST_MAX_BYTES, (text) => {
    if (text === null) {
      reply(socket, { ok: false, code: "too_large" });
      return;
    }
    const decoded = parseJsonText(text, CONTROL_REQUEST_MAX_BYTES);
    const parsed = decoded.ok ? safeParse(handler, decoded.value) : decoded;
    if (!parsed.ok) {
      reply(socket, { ok: false, code: "rejected" });
      return;
    }
    socket.setTimeout(0);
    void answer(handler, parsed.value).then((response) => {
      reply(socket, response);
    });
  });
}

async function answer<Request>(handler: ControlHandler<Request>, request: Request): Promise<ControlResponse> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<ControlResponse>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve({ ok: false, code: "timeout" });
    }, HANDLER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      handler.handle(request, abort.signal).then(
        (value): ControlResponse => ({ ok: true, value }),
        (): ControlResponse => ({ ok: false, code: "failed" }),
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function safeParse<Request>(handler: ControlHandler<Request>, input: unknown): ParseResult<Request> {
  try {
    return handler.parse(input);
  } catch {
    return rejected("", "invalid_request");
  }
}

function reply(socket: Socket, response: ControlResponse): void {
  let line: string;
  try {
    line = `${JSON.stringify(response)}\n`;
  } catch {
    line = `${JSON.stringify({ ok: false, code: "failed" })}\n`;
  }
  if (Buffer.byteLength(line) > CONTROL_RESPONSE_MAX_BYTES) {
    line = `${JSON.stringify({ ok: false, code: "too_large" })}\n`;
  }
  socket.end(line);
}

/**
 * Collect bytes until the first newline, at most `maxBytes` including it, then call `done`
 * once with the line, or `null` when the bound is exceeded or the peer ends early.
 */
function readLine(socket: Socket, maxBytes: number, done: (text: string | null) => void): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let finished = false;
  const finish = (text: string | null): void => {
    if (finished) {
      return;
    }
    finished = true;
    socket.removeListener("data", onData);
    socket.removeListener("end", onEnd);
    done(text);
  };
  const onData = (chunk: Buffer): void => {
    const newline = chunk.indexOf(NEWLINE);
    const used = newline === -1 ? chunk : chunk.subarray(0, newline);
    size += used.length;
    if (size >= maxBytes) {
      finish(null);
      return;
    }
    chunks.push(used);
    if (newline !== -1) {
      try {
        finish(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
      } catch {
        finish(null);
      }
    }
  };
  const onEnd = (): void => {
    finish(null);
  };
  socket.on("data", onData);
  socket.once("end", onEnd);
}

function parseResponse(text: string): ControlResponse | null {
  const decoded = parseJsonText(text, CONTROL_RESPONSE_MAX_BYTES);
  if (!decoded.ok || typeof decoded.value !== "object" || decoded.value === null) {
    return null;
  }
  const value = decoded.value as { ok?: unknown; value?: unknown; code?: unknown };
  if (value.ok === true) {
    return { ok: true, value: value.value };
  }
  return value.ok === false &&
    (value.code === "rejected" || value.code === "failed" || value.code === "too_large" || value.code === "timeout")
    ? { ok: false, code: value.code }
    : null;
}

function closeAll(server: Server, open: Set<Socket>): Promise<void> {
  for (const socket of open) {
    socket.destroy();
  }
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}
