import { randomUUID } from "node:crypto";

import type { ModuleProcess, ProcessExit } from "@jarvis/security";

import { encodeFrame, LineDecoder } from "./framing.js";
import { type Inbound, METHOD_NOT_FOUND, parseInbound, parseStartProgress } from "./protocol.js";

/** Requests the client may have open at once: one listing plus the largest call limit. */
const MAX_PENDING = 8;
/** Abandoned request identifiers remembered so their late responses are dropped, not errors. */
const MAX_ABANDONED = 32;
/** Server requests and notifications accepted over one connection's whole life. */
const MAX_UNSOLICITED = 1024;
/** Bytes queued to the server's standard input before the server counts as not reading. */
const MAX_QUEUED_WRITE_BYTES = 512 * 1024;
/** After a call is abandoned, the server must answer it within this time or be stopped. */
export const CANCEL_GRACE_MS = 1_000;
/** A closing server gets this long to exit after its input closes, then it is killed. */
export const CLOSE_GRACE_MS = 500;

export type EndReason =
  /** The client closed the connection. */
  | "closed"
  /** The server sent something outside the protocol subset, or too much of it. */
  | "protocol_violation"
  | "frame_too_large"
  | "invalid_utf8"
  /** The server stopped reading its input. */
  | "write_overflow"
  /** An abandoned call was not answered within {@link CANCEL_GRACE_MS}. */
  | "unresponsive"
  /** The server declared its tool list changed after discovery. */
  | "tools_changed"
  | "exited"
  /** The sandbox lifetime ended or its signal aborted. */
  | "lifetime";

export type RequestOutcome =
  | { readonly kind: "result"; readonly result: Record<string, unknown> }
  /** A JSON-RPC error response; the server's message text is discarded. */
  | { readonly kind: "error"; readonly code: number }
  /** Never written to the server: closed, already aborted, too large or too many open. */
  | { readonly kind: "unsent" }
  /** Written, but no response arrived before abort or the end of the connection. */
  | { readonly kind: "lost" };

interface Pending {
  readonly resolve: (outcome: RequestOutcome) => void;
  readonly signal: AbortSignal;
  readonly start?: { readonly token: string; readonly notify: (total: number) => void | Promise<void>; seen: boolean };
}

/**
 * One JSON-RPC session over a sandboxed module process: ordered, bounded framing, request
 * correlation and the server-message policy. The server gets no authority: its requests are
 * refused except `ping`, its notifications are ignored except a tool-list change, which ends
 * the connection. Any malformed or unexpected message ends it too, and the process with it.
 */
export class McpConnection {
  readonly #process: ModuleProcess;
  readonly #decoder = new LineDecoder();
  readonly #pending = new Map<number, Pending>();
  readonly #abandoned = new Map<number, ReturnType<typeof setTimeout>>();
  readonly #onEnd: (reason: EndReason) => void;
  readonly #exited: Promise<ProcessExit>;
  #nextId = 1;
  #unsolicited = 0;
  #ended: EndReason | null = null;
  #pipeTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #onLocalActionsEvent: ((params: unknown) => boolean) | undefined;

  constructor(process: ModuleProcess, onEnd: (reason: EndReason) => void, options: { readonly onLocalActionsEvent?: (params: unknown) => boolean } = {}) {
    this.#process = process;
    this.#onEnd = onEnd;
    this.#onLocalActionsEvent = options.onLocalActionsEvent;
    this.#exited = process.exited;
    process.stdout.on("data", (chunk: Buffer) => {
      this.#receive(chunk);
    });
    // A closed pipe usually means the sandbox is going away; its exit report names the cause.
    // A server that closes its output but keeps running is ended after the close grace.
    const pipeClosed = (): void => {
      this.#pipeTimer ??= setTimeout(() => {
        this.#end("exited");
      }, CLOSE_GRACE_MS);
    };
    process.stdout.once("end", pipeClosed);
    process.stdin.once("error", pipeClosed);
    void process.exited.then((exit) => {
      // `terminated` here was not this client (it ends first): the start signal aborted.
      this.#end(exit.reason === "lifetime" || exit.reason === "terminated" ? "lifetime" : "exited");
    });
  }

  get ended(): EndReason | null {
    return this.#ended;
  }

  /**
   * Send one request and wait for its response, abort or the end of the connection. An
   * aborted request is announced with `notifications/cancelled` and never sent again.
   */
  request(method: string, params: object, signal: AbortSignal, onStarted?: (total: number) => void | Promise<void>): Promise<RequestOutcome> {
    if (this.#ended !== null || signal.aborted || this.#pending.size >= MAX_PENDING) {
      return Promise.resolve({ kind: "unsent" });
    }
    const id = this.#nextId++;
    const start = method === "tools/call" && onStarted !== undefined ? { token: randomUUID(), notify: onStarted, seen: false } : undefined;
    if (!this.#write({
      jsonrpc: "2.0", id, method,
      params: start === undefined ? params : { ...params, _meta: { progressToken: start.token } },
    })) {
      return Promise.resolve({ kind: "unsent" });
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        this.#abandon(id);
      };
      this.#pending.set(id, {
        signal,
        ...(start === undefined ? {} : { start }),
        resolve: (outcome) => {
          signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  notify(method: string, params?: object): void {
    this.#write(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
  }

  /**
   * Close the server's input, give it {@link CLOSE_GRACE_MS} to exit, then kill the sandbox.
   * Settles once the whole sandbox is gone.
   */
  async close(): Promise<ProcessExit> {
    this.#end("closed");
    this.#process.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_GRACE_MS);
    });
    await Promise.race([this.#exited, grace]);
    clearTimeout(timer);
    this.#process.terminate();
    return this.#exited;
  }

  /** Kill the sandbox now. */
  terminate(reason: EndReason): void {
    this.#end(reason);
  }

  #abandon(id: number): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(id);
    pending.resolve({ kind: "lost" });
    this.notify("notifications/cancelled", { requestId: id });
    if (this.#abandoned.size >= MAX_ABANDONED) {
      // Too many unanswered cancellations: the server is not cooperating.
      this.#end("unresponsive");
      return;
    }
    this.#abandoned.set(
      id,
      setTimeout(() => {
        this.#end("unresponsive");
      }, CANCEL_GRACE_MS),
    );
  }

  #receive(chunk: Buffer): void {
    if (this.#ended !== null) {
      return;
    }
    const lines = this.#decoder.push(chunk);
    if (typeof lines === "string") {
      this.#end(lines);
      return;
    }
    for (const line of lines) {
      const message = parseInbound(line);
      if (message === null) {
        this.#end("protocol_violation");
        return;
      }
      this.#handle(message);
      if (this.ended !== null) {
        return;
      }
    }
  }

  #handle(message: Inbound): void {
    switch (message.kind) {
      case "result":
      case "error": {
        const id = message.id;
        if (typeof id !== "number") {
          this.#end("protocol_violation");
          return;
        }
        const abandoned = this.#abandoned.get(id);
        if (abandoned !== undefined) {
          // A late answer proves the server is responsive; its content is discarded.
          clearTimeout(abandoned);
          this.#abandoned.delete(id);
          return;
        }
        const pending = this.#pending.get(id);
        if (pending === undefined) {
          this.#end("protocol_violation");
          return;
        }
        this.#pending.delete(id);
        pending.resolve(message.kind === "result" ? { kind: "result", result: message.result } : { kind: "error", code: message.code });
        return;
      }
      case "request":
        if (!this.#countUnsolicited()) {
          return;
        }
        this.#write(
          message.method === "ping"
            ? { jsonrpc: "2.0", id: message.id, result: {} }
            : { jsonrpc: "2.0", id: message.id, error: { code: METHOD_NOT_FOUND, message: "Method not found" } },
        );
        return;
      case "notification":
        if (!this.#countUnsolicited()) {
          return;
        }
        if (message.method === "notifications/tools/list_changed") {
          this.#end("tools_changed");
        } else if (message.method === "notifications/progress") {
          this.#started(message.params);
        } else if (message.method === "notifications/jarvis.local-actions/1.event") {
          let valid = false;
          try {
            valid = this.#onLocalActionsEvent?.(message.params) === true;
          } catch {
            valid = false;
          }
          if (!valid) {
            this.#end("protocol_violation");
          }
        }
        return;
    }
  }

  #started(params: unknown): void {
    const progress = parseStartProgress(params);
    if (progress === null) return;
    for (const pending of this.#pending.values()) {
      const start = pending.start;
      if (start === undefined || start.seen || pending.signal.aborted || start.token !== progress.token) continue;
      start.seen = true;
      try {
        void Promise.resolve(start.notify(progress.total)).catch(() => undefined);
      } catch {
        // A host observer cannot change protocol settlement or cleanup.
      }
      return;
    }
  }

  #countUnsolicited(): boolean {
    this.#unsolicited += 1;
    if (this.#unsolicited > MAX_UNSOLICITED) {
      this.#end("protocol_violation");
      return false;
    }
    return true;
  }

  /** Queue one frame in order. False when it could not be queued; overflow ends the session. */
  #write(message: object): boolean {
    if (this.#ended !== null) {
      return false;
    }
    const frame = encodeFrame(message);
    if (frame === null) {
      return false;
    }
    if (this.#process.stdin.writableLength + frame.length > MAX_QUEUED_WRITE_BYTES) {
      this.#end("write_overflow");
      return false;
    }
    this.#process.stdin.write(frame);
    return true;
  }

  /**
   * End once: every open request resolves `lost`, late responses are ignored, timers
   * are cleared, the owner is told, and the sandbox is killed unless the client is closing it
   * gracefully.
   */
  #end(reason: EndReason): void {
    if (this.#ended !== null) {
      return;
    }
    this.#ended = reason;
    clearTimeout(this.#pipeTimer);
    for (const timer of this.#abandoned.values()) {
      clearTimeout(timer);
    }
    this.#abandoned.clear();
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) {
      entry.resolve({ kind: "lost" });
    }
    this.#process.stdout.removeAllListeners("data");
    this.#process.stdout.resume();
    if (reason !== "closed") {
      this.#process.terminate();
    }
    this.#onEnd(reason);
  }
}
