import { setImmediate } from "node:timers";
import { Readable, Writable } from "node:stream";

import type { ModuleLimits, ModuleManifest } from "@jarvis/sdk";
import type {
  DispatchResult,
  IndependentToolBinding,
  IndependentToolBindRefusal,
  Invocation,
  ModuleProcess,
  ProcessExit,
  ToolExecutor,
  ToolReference,
  ToolRegistration,
} from "@jarvis/security";

import { type EndReason, McpConnection } from "./connection.js";
import {
  callTool,
  describeTools,
  DISCOVERY_TIMEOUT_MS,
  type DiscoveredTool,
  effectiveLimits,
  handshake,
  listTools,
  stdioServer,
} from "./discovery.js";
import { LineDecoder, MAX_FRAME_BYTES } from "./framing.js";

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

/** One page is enough for one tool, and a cursor here means an unexpected server. */
const MAX_LIST_PAGES = 1;

/**
 * One declared local stdio tool, discovered over the pinned MCP subset from a trusted
 * in-memory peer and usable only through an independent job runner.
 *
 * Discovery approves nothing. The person reviews {@link review} and the trusted host passes the
 * approved fingerprint to {@link enable}; only the exact discovered fingerprint registers the tool
 * in the shared executor and returns its opaque independent binding. Each job is then approved
 * separately by the runner, which claims once and dispatches through the executor. There is no
 * call method, no session registration, no grant and no process.
 *
 * The tool ends for good on {@link close}, its signal or any connection end, including a
 * tool-list change or a protocol violation. Ending retires the binding first, which aborts any
 * call in flight, then closes the peer. When the executor retires the binding itself (module
 * removal, replacement, emergency stop) no call can reach the peer any more, but the idle peer
 * stays connected until `close` or the signal: the trusted host calls `close` on disable.
 */
export class OfflineMcpTool {
  readonly review: OfflineToolReview;
  readonly #manifest: ModuleManifest;
  readonly #registration: ToolRegistration;
  readonly #executor: ToolExecutor;
  readonly #connection: McpConnection;
  readonly #signal: AbortSignal;
  readonly #onAbort = (): void => {
    void this.close();
  };
  #binding: IndependentToolBinding | null = null;
  #ended = false;
  #closing: Promise<void> | null = null;
  readonly #dispatch = (invocation: Invocation, signal: AbortSignal): Promise<DispatchResult> => this.#call(invocation, signal);

  private constructor(
    review: OfflineToolReview,
    manifest: ModuleManifest,
    registration: ToolRegistration,
    owner: Pick<OfflineDiscovery, "executor" | "signal">,
    connection: McpConnection,
  ) {
    this.review = review;
    this.#manifest = manifest;
    this.#registration = registration;
    this.#executor = owner.executor;
    this.#connection = connection;
    this.#signal = owner.signal;
    Object.freeze(this);
  }

  /**
   * Connect the peer and read its one tool. Every failure closes the peer before returning.
   * Call only from trusted host code; nothing in the manifest or the peer's answers approves.
   */
  static async discover(request: OfflineDiscovery): Promise<OfflineDiscoveryResult> {
    const { module, server, tool: name } = request.tool;
    const owner = { executor: request.executor, signal: request.signal };
    const resolved = stdioServer(request.manifest, server);
    if (typeof resolved === "string") {
      return failure({ code: resolved });
    }
    const { manifest, declaration } = resolved;
    if (manifest.id !== module) {
      return failure({ code: "unknown_server" });
    }
    const declared = declaration.tools.find((tool) => tool.name === name);
    if (declared === undefined) {
      return failure({ code: "undeclared_tool" });
    }
    // Checked again by the executor at binding. Here it keeps a non-local tool's peer unconnected.
    if (manifest.capabilities.find((capability) => capability.id === declared.capability)?.kind !== "local") {
      return failure({ code: "not_local" });
    }
    const limits = effectiveLimits(manifest.limits, request.limits);
    if (owner.signal.aborted) {
      return failure({ code: "aborted" });
    }

    let ended: EndReason | null = null;
    let tool: OfflineMcpTool | null = null;
    const connection = new McpConnection(memoryProcess(request.peer), (reason) => {
      ended ??= reason;
      if (tool !== null) {
        tool.#connectionEnded();
      }
    });
    const deadline = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const signal = AbortSignal.any([owner.signal, deadline]);
    const settle = async (error: OfflineDiscoveryError): Promise<OfflineDiscoveryResult> => {
      await connection.close();
      return failure(error);
    };
    const interrupted = (): Promise<OfflineDiscoveryResult> => {
      if (ended !== null && ended !== "closed") {
        return settle({ code: "server_ended", reason: ended });
      }
      return settle(deadline.aborted ? { code: "timeout" } : { code: "aborted" });
    };

    const handshaken = await handshake(connection, signal);
    if (handshaken === "interrupted") {
      return interrupted();
    }
    if (handshaken !== "ok") {
      return settle({ code: handshaken });
    }
    const listed = await listTools(connection, signal, MAX_LIST_PAGES);
    if (listed === "interrupted") {
      return interrupted();
    }
    if (typeof listed === "string") {
      return settle({ code: listed });
    }
    const tools = describeTools(manifest, declaration, listed, limits);
    if (typeof tools === "string") {
      return settle({ code: tools });
    }
    const entry = tools.find((candidate) => candidate.discovered.identity.tool === name);
    if (entry === undefined) {
      return settle({ code: "missing_tool" });
    }
    // Ended, aborted or out of time while discovery awaited: offer nothing.
    if (connection.ended !== null || signal.aborted) {
      return interrupted();
    }
    const { identity, capability, summary, inputSchema, fingerprint } = entry.discovered;
    const review: OfflineToolReview = Object.freeze({ identity, capability, summary, inputSchema, fingerprint });
    tool = new OfflineMcpTool(review, manifest, entry.registration, owner, connection);
    owner.signal.addEventListener("abort", tool.#onAbort, { once: true });
    return { ok: true, tool };
  }

  get status(): OfflineToolStatus {
    if (this.#ended) {
      return "ended";
    }
    return this.#binding === null ? "needs_approval" : "enabled";
  }

  /**
   * Register the reviewed tool and bind it for independent jobs, only when `approvedFingerprint`
   * is exactly the discovered one. A changed schema or version is a different fingerprint and
   * needs a new discovery and review. The binding is opaque and holds no grant; pass it to
   * `IndependentJobRunner.open({ tool })`, which approves every job on its own.
   */
  enable(approvedFingerprint: string): OfflineEnableResult {
    if (this.#ended || this.#connection.ended !== null) {
      return refusal("ended");
    }
    if (this.#binding !== null) {
      return refusal("already_enabled");
    }
    if (approvedFingerprint !== this.review.fingerprint) {
      return refusal("not_approved");
    }
    const bound = this.#executor.bindIndependentTool(
      { manifest: this.#manifest, tool: this.review.identity, dispatch: this.#dispatch },
      this.#registration,
    );
    if (!bound.ok) {
      return refusal(bound.reason === "busy" ? "conflict" : bound.reason);
    }
    this.#binding = bound.binding;
    return { ok: true, binding: bound.binding };
  }

  /** Retire the binding (aborting any call in flight) and close the peer. Idempotent. */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      this.#retire();
      await this.#connection.close();
    })();
    return this.#closing;
  }

  /** The executor's private dispatcher for this tool's binding. Never exported. */
  #call(invocation: Invocation, signal: AbortSignal): Promise<DispatchResult> {
    const { tool } = invocation;
    const expected = this.review.identity;
    if (this.#ended || this.#connection.ended !== null) {
      return Promise.resolve({ applied: false, code: "server_unavailable" });
    }
    if (
      tool.module !== expected.module ||
      tool.version !== expected.version ||
      tool.server !== expected.server ||
      tool.tool !== expected.tool ||
      invocation.target.kind !== "local"
    ) {
      return Promise.resolve({ applied: false, code: "tool_unavailable" });
    }
    return callTool(this.#connection, tool.tool, invocation.arguments, signal);
  }

  #connectionEnded(): void {
    // As in the session host, messages take effect in arrival order: an answer that preceded
    // the end (a tool-list change, a protocol violation) settles first. The connection has
    // already ended, so nothing new can be sent meanwhile.
    setImmediate(() => {
      void this.close();
    });
  }

  #retire(): void {
    if (this.#ended) {
      return;
    }
    this.#ended = true;
    this.#signal.removeEventListener("abort", this.#onAbort);
    this.#binding?.close();
  }
}

function failure(error: OfflineDiscoveryError): OfflineDiscoveryResult {
  return { ok: false, error };
}

function refusal(reason: OfflineEnableRefusal): OfflineEnableResult {
  return { ok: false, reason };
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
