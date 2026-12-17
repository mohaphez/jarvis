import { setImmediate } from "node:timers";
import { Readable, Writable } from "node:stream";

import type { ModuleLimits, ModuleManifest } from "@jarvis/sdk";
import type {
  IndependentToolBinding,
  IndependentToolBindRefusal,
  ModuleProcess,
  ProcessExit,
  ToolExecutor,
  ToolReference,
} from "@jarvis/security";

import type { EndReason } from "./connection.js";
import type { DiscoveredTool } from "./discovery.js";
import { LineDecoder, MAX_FRAME_BYTES } from "./framing.js";
import { discoverSingleTool, SingleMcpTool } from "./single-tool.js";

/**
 * The client side of a trusted in-memory MCP peer. Lines are whole JSON-RPC messages without
 * the newline; the client's framing, size bounds and message policy apply to every one.
 */
export interface OfflinePeerLink {
  /** Queue one line to the client. False once the link has ended. */
  send(line: string): boolean;
  /** Aborts when the client closes or stops the link. The peer then drops its work. */
  readonly signal: AbortSignal;
}

/**
 * A trusted in-memory MCP server written by the host itself, such as a synthetic fixture. It is
 * never module code, a process, an executable or a network endpoint, and it gains no authority:
 * everything it answers is checked like a sandboxed server's output.
 */
export interface OfflinePeer {
  /** Called once. Returns the handler for each line the client writes, in order. */
  connect(link: OfflinePeerLink): (line: string) => void;
}

export interface OfflineDiscovery {
  /** The installed module's manifest; validated again here. */
  readonly manifest: ModuleManifest;
  /** The one tool to offer. Its server must be `stdio` and its capability kind `local`. */
  readonly tool: ToolReference;
  readonly peer: OfflinePeer;
  /** The engine's one executor. Nothing is registered before {@link OfflineMcpTool.enable}. */
  readonly executor: ToolExecutor;
  /** Aborting cancels discovery, or later retires the tool and its peer. */
  readonly signal: AbortSignal;
  /** Local policy limits. The lower of these and the manifest's request applies. */
  readonly limits?: ModuleLimits;
}

export type OfflineDiscoveryError =
  | { readonly code: "invalid_manifest" | "incompatible" | "unknown_server" | "remote_transport_unsupported" }
  /** The manifest does not declare the tool on that server. */
  | { readonly code: "undeclared_tool" }
  /** The tool's capability is not of kind `local`. The peer was never connected. */
  | { readonly code: "not_local" }
  | { readonly code: "aborted" | "timeout" }
  | { readonly code: "handshake_failed" | "unsupported_protocol_version" | "discovery_failed" }
  /** More than one `tools/list` page: this path reads exactly one page without a cursor. */
  | { readonly code: "too_many_pages" }
  | { readonly code: "duplicate_tool" | "unsupported_schema" }
  /** The server did not list the requested tool. */
  | { readonly code: "missing_tool" }
  | { readonly code: "server_ended"; readonly reason: EndReason };

export type OfflineDiscoveryResult =
  | { readonly ok: true; readonly tool: OfflineMcpTool }
  | { readonly ok: false; readonly error: OfflineDiscoveryError };

/** What trusted review shows. `summary` and schema descriptions are module-written text. */
export type OfflineToolReview = Omit<DiscoveredTool, "status">;

export type OfflineEnableRefusal =
  /** The fingerprint is not exactly the discovered one: show the review again. */
  | "not_approved"
  | "already_enabled"
  /** The tool, its peer or its connection has ended. Discover again. */
  | "ended"
  /** The executor already has this tool from another path, or a live binding of it. */
  | "conflict"
  /** The executor refused the registration (full or invalid). */
  | "registration_refused"
  | Exclude<IndependentToolBindRefusal, "busy">;

export type OfflineEnableResult =
  | { readonly ok: true; readonly binding: IndependentToolBinding }
  | { readonly ok: false; readonly reason: OfflineEnableRefusal };

export type OfflineToolStatus = "needs_approval" | "enabled" | "ended";

/**
 * One reviewed local tool from a trusted in-memory peer. Each independent job is approved
 * and claimed by the runner. This adapter never starts module code or a process.
 */
export class OfflineMcpTool extends SingleMcpTool {
  static async discover(request: OfflineDiscovery): Promise<OfflineDiscoveryResult> {
    return discoverSingleTool(requestWithPeer(request), (state) => new OfflineMcpTool(state));
  }
}

function requestWithPeer(request: OfflineDiscovery) {
  return { ...request, open: () => Promise.resolve({ ok: true as const, process: memoryProcess(request.peer) }) };
}
/**
 * The byte streams {@link McpConnection} expects, joined to an in-memory peer. Client lines
 * reach the peer on a later turn of the event loop, as from a pipe, so a reply can never
 * arrive before its request is pending. The peer's lines go through the client's decoder and
 * its bounds. Ending, from either side, aborts the peer's signal and settles `exited` once.
 */
function memoryProcess(peer: OfflinePeer): ModuleProcess {
  const stop = new AbortController();
  let settle: (exit: ProcessExit) => void = () => undefined;
  const exited = new Promise<ProcessExit>((resolve) => {
    settle = resolve;
  });
  const stdout = new Readable({ read: () => undefined });
  let receive: ((line: string) => void) | null = null;
  const finish = (exit: ProcessExit): void => {
    if (stop.signal.aborted) {
      return;
    }
    receive = null;
    stop.abort();
    stdout.push(null);
    settle(exit);
  };
  const decoder = new LineDecoder();
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      setImmediate(() => {
        const lines = stop.signal.aborted ? [] : decoder.push(chunk);
        if (typeof lines === "string") {
          finish({ reason: "signaled" });
        } else {
          for (const line of lines) {
            try {
              receive?.(line);
            } catch {
              // A throwing peer is a crashed server.
              finish({ reason: "signaled" });
            }
          }
        }
        callback();
      });
    },
    final(callback) {
      setImmediate(() => {
        finish({ reason: "exited", code: 0 });
        callback();
      });
    },
  });
  const link: OfflinePeerLink = Object.freeze({
    signal: stop.signal,
    send: (line: string) => {
      if (stop.signal.aborted) {
        return false;
      }
      if (
        typeof line !== "string" ||
        line.length > MAX_FRAME_BYTES ||
        stdout.readableLength + Buffer.byteLength(line) > MAX_FRAME_BYTES ||
        line.includes("\n")
      ) {
        finish({ reason: "signaled" });
        return false;
      }
      stdout.push(Buffer.from(`${line}\n`, "utf8"));
      return true;
    },
  });
  try {
    receive = peer.connect(link);
  } catch {
    finish({ reason: "spawn_failed" });
  }
  return {
    stdin,
    stdout,
    exited,
    terminate: () => {
      finish({ reason: "terminated" });
    },
  };
}
