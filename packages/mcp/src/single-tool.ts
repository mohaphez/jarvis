import { setImmediate } from "node:timers";

import type { ModuleManifest, RequestedCapability } from "@jarvis/sdk";
import type { DispatchResult, IndependentToolBinding, Invocation, ModuleProcess, ToolExecutor, ToolRegistration } from "@jarvis/security";

import { type EndReason, McpConnection } from "./connection.js";
import { callTool, describeTools, DISCOVERY_TIMEOUT_MS, effectiveLimits, handshake, listTools, stdioServer, type ResultAcceptance, type StdioTransport } from "./discovery.js";
import type { OfflineDiscovery, OfflineDiscoveryError, OfflineEnableRefusal, OfflineEnableResult, OfflineToolReview, OfflineToolStatus } from "./offline.js";

export interface ToolStarted {
  readonly operationId: string;
  readonly total: number;
}

export interface SingleToolOwner {
  readonly executor: ToolExecutor;
  readonly signal: AbortSignal;
  readonly isCurrent?: () => boolean;
  readonly onStarted?: (event: ToolStarted) => void | Promise<void>;
  readonly acceptResult?: ResultAcceptance;
}

export interface SingleToolState {
  readonly review: OfflineToolReview;
  readonly manifest: ModuleManifest;
  readonly registration: ToolRegistration;
  readonly owner: SingleToolOwner;
  readonly connection: McpConnection;
}

interface SingleDiscovery<E> extends Omit<OfflineDiscovery, "peer">, Omit<SingleToolOwner, "acceptResult"> {
  readonly open: (validated: { readonly manifest: ModuleManifest; readonly transport: StdioTransport; readonly capability: RequestedCapability }) =>
    Promise<{ readonly ok: true; readonly process: ModuleProcess } | { readonly ok: false; readonly error: E }>;
}

const MAX_LIST_PAGES = 1;

const offlineAuthority = (): boolean => true;

export function currentAuthority(signal: AbortSignal, check: () => boolean): boolean {
  if (signal.aborted) return false;
  try {
    const allowed: unknown = check();
    return allowed === true;
  } catch {
    return false;
  }
}

type SingleToolResult<T, E> =
  | { readonly ok: true; readonly tool: T }
  | { readonly ok: false; readonly error: OfflineDiscoveryError | E };

export async function discoverSingleTool<T extends SingleMcpTool, E>(
  request: SingleDiscovery<E>, create: (state: SingleToolState) => T,
  acceptResult?: ResultAcceptance,
): Promise<SingleToolResult<T, E>> {
  const { module, server, tool: name } = request.tool;
  const owner = { executor: request.executor, signal: request.signal,
    ...(request.isCurrent === undefined ? {} : { isCurrent: request.isCurrent }),
    ...(request.onStarted === undefined ? {} : { onStarted: request.onStarted }),
    ...(acceptResult === undefined ? {} : { acceptResult }) };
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
  const capability = manifest.capabilities.find((capability) => capability.id === declared.capability);
  if (capability?.kind !== "local") {
    return failure({ code: "not_local" });
  }
  const limits = effectiveLimits(manifest.limits, request.limits);
  if (owner.signal.aborted) {
    return failure({ code: "aborted" });
  }

  const opened = await request.open({ manifest, transport: resolved.transport, capability });
  if (!opened.ok) return failure(opened.error);
  let ended: EndReason | null = null;
  let tool: T | null = null;
  const connection = new McpConnection(opened.process, (reason) => {
    ended ??= reason;
    if (tool !== null) {
      setImmediate(() => { void tool?.close(); });
    }
  });
  const deadline = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const signal = AbortSignal.any([owner.signal, deadline]);
  const settle = async (error: OfflineDiscoveryError): Promise<SingleToolResult<T, E>> => {
    await connection.close();
    return failure(error);
  };
  const interrupted = (): Promise<SingleToolResult<T, E>> => {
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
  const { identity, capability: capabilityId, summary, inputSchema, fingerprint } = entry.discovered;
  const review: OfflineToolReview = Object.freeze({ identity, capability: capabilityId, summary, inputSchema, fingerprint });
  if (!currentAuthority(owner.signal, owner.isCurrent ?? offlineAuthority)) return settle({ code: "aborted" });
  tool = create({ review, manifest, registration: entry.registration, owner, connection });
  return { ok: true, tool };
}

export class SingleMcpTool {
  readonly review: OfflineToolReview;
  readonly #manifest: ModuleManifest;
  readonly #registration: ToolRegistration;
  readonly #executor: ToolExecutor;
  readonly #connection: McpConnection;
  readonly #owner: SingleToolOwner;
  readonly #onAbort = (): void => {
    void this.close();
  };
  #binding: IndependentToolBinding | null = null;
  #ended = false;
  #closing: Promise<void> | null = null;
  readonly #dispatch = (invocation: Invocation, signal: AbortSignal): Promise<DispatchResult> => this.#call(invocation, signal);

  protected constructor({ review, manifest, registration, owner, connection }: SingleToolState) {
    this.review = review;
    this.#manifest = manifest;
    this.#registration = registration;
    this.#executor = owner.executor;
    this.#connection = connection;
    this.#owner = owner;
    Object.freeze(this);
    this.#owner.signal.addEventListener("abort", this.#onAbort, { once: true });
    if (this.#owner.signal.aborted) void this.close();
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
    if (this.#ended || this.#connection.ended !== null || !currentAuthority(this.#owner.signal, this.#owner.isCurrent ?? offlineAuthority)) {
      void this.close();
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
    if (this.#ended || this.#connection.ended !== null || !currentAuthority(this.#owner.signal, this.#owner.isCurrent ?? offlineAuthority)) {
      void this.close();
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
    const operationId = invocation.id;
    const onStarted = this.#owner.onStarted;
    return callTool(this.#connection, tool.tool, invocation.arguments, signal, onStarted === undefined ? undefined : (total) => {
      const current = currentAuthority(this.#owner.signal, this.#owner.isCurrent ?? offlineAuthority);
      if (this.#ended || signal.aborted || this.#connection.ended !== null || !current) {
        if (!current) void this.close();
        return;
      }
      return onStarted(Object.freeze({ operationId, total }));
    }, this.#owner.acceptResult);
  }

  #retire(): void {
    if (this.#ended) {
      return;
    }
    this.#ended = true;
    this.#owner.signal.removeEventListener("abort", this.#onAbort);
    this.#binding?.close();
  }
}

function failure<E>(error: E): { readonly ok: false; readonly error: E } {
  return { ok: false, error };
}

function refusal(reason: OfflineEnableRefusal): OfflineEnableResult {
  return { ok: false, reason };
}
