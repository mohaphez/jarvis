import { createHash } from "node:crypto";

import {
  checkEngineCompatibility,
  ENGINE_VERSION,
  type McpServerDeclaration,
  type ModuleLimits,
  type ModuleManifest,
  parseModuleManifest,
  type RequestedCapability,
} from "@jarvis/sdk";
import type {
  DispatchResult,
  ExecutionOutcome,
  Invocation,
  LaunchRefusal,
  ModuleLauncher,
  ToolExecutor,
  ToolIdentity,
} from "@jarvis/security";

import { type EndReason, McpConnection } from "./connection.js";
import { type McpToolOutput, negotiatedVersion, OFFERED_PROTOCOL_VERSION, parseToolOutput, parseToolPage } from "./protocol.js";
import { normalizeInputSchema, type ObjectSchema, validateArgumentsText } from "./schema.js";

/** Initialization and discovery together must finish within this time. */
export const DISCOVERY_TIMEOUT_MS = 10_000;
/** `tools/list` pages read per discovery. More means a misbehaving server. */
const MAX_LIST_PAGES = 4;
/** Servers running at once across every module. */
const MAX_RUNNING_SERVERS = 16;

/** Which server of which installed module. */
export interface ServerReference {
  readonly module: string;
  readonly server: string;
}

/**
 * Start one declared stdio server. Call only from the trusted flow that enabled the module
 * for this session: nothing in a manifest or server enables a module, grants a capability or
 * approves a tool.
 */
export interface ServerStart {
  /** The installed module's manifest; validated again here. */
  readonly manifest: ModuleManifest;
  /** Absolute, normalized directory of the installed module. */
  readonly moduleDirectory: string;
  /** The `mcpServers[].id` to start. */
  readonly server: string;
  /** Engine session generation the server belongs to; it stops when the session ends. */
  readonly session: number;
  /** The sandbox is killed after this many milliseconds. */
  readonly lifetimeMs: number;
  /** Aborting cancels the start, or stops the running server. */
  readonly signal: AbortSignal;
  /**
   * Tool fingerprints the person approved earlier (persisted by the caller). A discovered
   * tool whose fingerprint is listed is registered without asking again.
   */
  readonly approved?: readonly string[];
  /** Local policy limits. The lower of these and the manifest's request applies. */
  readonly limits?: ModuleLimits;
}

/**
 * A tool the server listed and the manifest declares. `fingerprint` covers module, version,
 * server, tool name and the normalized input schema: approve it, not the name. `summary` is
 * the manifest's text, and `inputSchema` descriptions are server text; both are module-written
 * and untrusted.
 */
export interface DiscoveredTool {
  readonly identity: ToolIdentity;
  readonly capability: string;
  readonly summary: string;
  readonly inputSchema: ObjectSchema;
  readonly fingerprint: string;
  /** `registered`: callable through the executor once a grant covers its capability. */
  readonly status: "registered" | "needs_approval";
}

export type StartError =
  | { readonly code: "invalid_manifest" | "incompatible" | "unknown_server" | "already_running" | "capacity" | "aborted" }
  /** The session is older than one this host already serves. */
  | { readonly code: "stale_session" }
  /** An `http` server. Its egress cannot be confined to the declared origin, so it never connects. */
  | { readonly code: "remote_transport_unsupported" }
  | { readonly code: "launch_refused"; readonly refusal: LaunchRefusal }
  | { readonly code: "handshake_failed" | "unsupported_protocol_version" | "discovery_failed" | "timeout" }
  | { readonly code: "undeclared_tool" | "duplicate_tool" | "unsupported_schema" | "too_many_pages" }
  | { readonly code: "server_ended"; readonly reason: EndReason };

export type StartResult =
  | {
      readonly ok: true;
      readonly tools: readonly DiscoveredTool[];
      /** Declared tools the server did not list; they are not callable. */
      readonly missing: readonly string[];
      /**
       * True when a tool this host had registered changed or disappeared. Every tool and grant
       * of the module was then removed from the executor and needs fresh approval and grants.
       */
      readonly invalidated: boolean;
    }
  | { readonly ok: false; readonly error: StartError };

export interface ServerEnded extends ServerReference {
  readonly session: number;
  readonly reason: EndReason;
}

export interface McpHostOptions {
  readonly executor: ToolExecutor;
  /** `null` when isolation is unavailable: every start is then refused. */
  readonly launcher: ModuleLauncher | null;
  /** Told once per server that stops after a successful start, for any reason. */
  readonly onServerEnded?: (event: ServerEnded) => void;
}

type StdioTransport = Extract<McpServerDeclaration["transport"], { type: "stdio" }>;

interface ToolEntry {
  readonly discovered: DiscoveredTool;
  readonly registration: Parameters<ToolExecutor["register"]>[0];
}

interface RunningServer {
  readonly module: string;
  readonly version: string;
  readonly server: string;
  readonly session: number;
  readonly stop: AbortController;
  connection: McpConnection | null;
  tools: ReadonlyMap<string, ToolEntry>;
  started: boolean;
  closing: Promise<void> | null;
}

/**
 * Runs installed modules' MCP servers and connects their declared tools to the one
 * {@link ToolExecutor}. It holds no grants and approves nothing: it registers a tool only
 * when its fingerprint was approved, and its tools run only through `execute`, which hands
 * the executor a private dispatcher. There is no direct call path.
 *
 * Nothing starts on construction, import, listing or ordinary chat; `start` is the only way a
 * process begins. A server stops on `stop`, `disable`, `endSession`, `close`, its lifetime, its
 * start signal, an abandoned call it does not answer, a tool-list change or any protocol
 * violation.
 */
export class McpHost {
  readonly #executor: ToolExecutor;
  readonly #launcher: ModuleLauncher | null;
  readonly #onServerEnded: ((event: ServerEnded) => void) | undefined;
  readonly #servers = new Map<string, RunningServer>();
  /** Fingerprint of every tool this host registered in the executor, by tool identity key. */
  readonly #registered = new Map<string, string>();
  /**
   * The newest engine session this host serves. Every registration and running server belongs
   * to it; a newer session retires them first, so older authority never reaches a newer process.
   */
  #session: number | undefined;
  readonly #dispatch = (invocation: Invocation, signal: AbortSignal): Promise<DispatchResult> =>
    this.#call(invocation, signal);

  constructor(options: McpHostOptions) {
    this.#executor = options.executor;
    this.#launcher = options.launcher;
    this.#onServerEnded = options.onServerEnded;
  }

  async start(request: ServerStart): Promise<StartResult> {
    const parsed = parseModuleManifest(request.manifest);
    if (!parsed.ok) {
      return failure({ code: "invalid_manifest" });
    }
    const manifest = parsed.value;
    if (!checkEngineCompatibility(manifest).compatible) {
      return failure({ code: "incompatible" });
    }
    const declaration = manifest.mcpServers.find((server) => server.id === request.server);
    if (declaration === undefined) {
      return failure({ code: "unknown_server" });
    }
    const { transport } = declaration;
    if (transport.type !== "stdio") {
      return failure({ code: "remote_transport_unsupported" });
    }
    if (request.signal.aborted) {
      return failure({ code: "aborted" });
    }
    if (!Number.isSafeInteger(request.session) || (this.#session !== undefined && request.session < this.#session)) {
      return failure({ code: "stale_session" });
    }
    if (request.session !== this.#session) {
      // Synchronous up to the await: older registrations and grants are gone and older servers
      // are ending before anything of the new session can register.
      this.#session = request.session;
      await this.#retireOlderSessions(request.session);
      if (this.#session !== request.session) {
        return failure({ code: "stale_session" });
      }
    }
    const key = serverKey(manifest.id, declaration.id);
    const previous = this.#servers.get(key);
    if (previous !== undefined) {
      if (previous.session === request.session && previous.closing === null) {
        return failure({ code: "already_running" });
      }
      // Session replacement (or a stop in progress): the old server goes first.
      await this.#close(previous);
      if (this.#servers.has(key)) {
        return failure({ code: "already_running" });
      }
    }
    if (this.#launcher === null) {
      return failure({ code: "launch_refused", refusal: { code: "isolation_unavailable" } });
    }
    if (this.#servers.size >= MAX_RUNNING_SERVERS) {
      return failure({ code: "capacity" });
    }

    const entry: RunningServer = {
      module: manifest.id,
      version: manifest.version,
      server: declaration.id,
      session: request.session,
      stop: new AbortController(),
      connection: null,
      tools: new Map(),
      started: false,
      closing: null,
    };
    // Reserved before any await, so concurrent starts of the same server cannot both run.
    this.#servers.set(key, entry);
    const result = await this.#launchAndDiscover(entry, manifest, declaration, transport, request);
    if (!result.ok) {
      this.#forget(entry);
      await entry.connection?.close();
      entry.stop.abort();
      return result;
    }
    entry.started = true;
    if (entry.connection?.ended != null) {
      // Ended between discovery and now; report it like any other end.
      const reason = entry.connection.ended;
      this.#forget(entry);
      return failure({ code: "server_ended", reason });
    }
    return result;
  }

  /**
   * Register discovered tools of a running server whose fingerprints the person approved
   * through a trusted local interface. Returns the identities now registered.
   */
  approve(reference: ServerReference, fingerprints: readonly string[]): readonly ToolIdentity[] {
    const entry = this.#servers.get(serverKey(reference.module, reference.server));
    if (entry?.started !== true || entry.session !== this.#session || entry.closing !== null || entry.connection?.ended !== null) {
      return [];
    }
    const approved = new Set(fingerprints);
    const registered: ToolIdentity[] = [];
    const tools = new Map(entry.tools);
    for (const [name, tool] of entry.tools) {
      if (approved.has(tool.discovered.fingerprint) && this.#register(tool)) {
        tools.set(name, withStatus(tool, "registered"));
        registered.push(tool.discovered.identity);
      }
    }
    entry.tools = tools;
    return registered;
  }

  /**
   * Execute a proposed operation (from `executor.propose`) on its module server. The
   * executor rechecks authorization, claims once and decides the outcome; this host only
   * delivers the frozen invocation.
   */
  execute(operationId: string): Promise<ExecutionOutcome> {
    return this.#executor.execute(operationId, this.#dispatch);
  }

  /** Stop one server. Its registrations stay, but its tools report `server_unavailable`. */
  async stop(reference: ServerReference): Promise<void> {
    const entry = this.#servers.get(serverKey(reference.module, reference.server));
    if (entry !== undefined) {
      await this.#close(entry);
    }
  }

  /** The module was disabled, removed or updated: unregister it, revoke its grants, stop it. */
  async disable(module: string): Promise<void> {
    this.#invalidate(module);
    await Promise.all([...this.#servers.values()].filter((entry) => entry.module === module).map((entry) => this.#close(entry)));
  }

  /** The engine session ended: stop every server that belongs to it. */
  async endSession(session: number): Promise<void> {
    await Promise.all([...this.#servers.values()].filter((entry) => entry.session === session).map((entry) => this.#close(entry)));
  }

  /** Stop every server. */
  async close(): Promise<void> {
    await Promise.all([...this.#servers.values()].map((entry) => this.#close(entry)));
  }

  /** Running servers, for status display. */
  running(): readonly (ServerReference & { readonly session: number })[] {
    return [...this.#servers.values()]
      .filter((entry) => entry.started)
      .map((entry) => ({ module: entry.module, server: entry.server, session: entry.session }));
  }

  // Start ---------------------------------------------------------------------------------

  async #launchAndDiscover(
    entry: RunningServer,
    manifest: ModuleManifest,
    declaration: McpServerDeclaration,
    transport: StdioTransport,
    request: ServerStart,
  ): Promise<StartResult> {
    const capabilities = new Map(manifest.capabilities.map((capability) => [capability.id, capability]));
    const used = new Map<string, RequestedCapability>();
    for (const tool of declaration.tools) {
      const capability = capabilities.get(tool.capability);
      if (capability !== undefined) {
        used.set(capability.id, capability);
      }
    }
    const launcher = this.#launcher;
    if (launcher === null) {
      return failure({ code: "launch_refused", refusal: { code: "isolation_unavailable" } });
    }
    const lifetime = AbortSignal.any([request.signal, entry.stop.signal]);
    const launched = await launcher.launch({
      moduleDirectory: request.moduleDirectory,
      command: transport.command,
      args: transport.args,
      capabilities: [...used.values()],
      lifetimeMs: request.lifetimeMs,
      signal: lifetime,
    });
    if (!launched.ok) {
      return failure(launched.refusal.code === "aborted" ? { code: "aborted" } : { code: "launch_refused", refusal: launched.refusal });
    }
    const connection = new McpConnection(launched.process, (reason) => {
      this.#ended(entry, reason);
    });
    entry.connection = connection;

    const deadline = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const signal = AbortSignal.any([lifetime, deadline]);
    const interrupted = (): StartResult => {
      const ended = connection.ended;
      if (ended !== null && ended !== "closed") {
        return failure({ code: "server_ended", reason: ended });
      }
      return failure(deadline.aborted ? { code: "timeout" } : { code: "aborted" });
    };

    const initialized = await connection.request(
      "initialize",
      { protocolVersion: OFFERED_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "jarvis", version: ENGINE_VERSION } },
      signal,
    );
    if (initialized.kind === "unsent" || initialized.kind === "lost") {
      return interrupted();
    }
    if (initialized.kind === "error") {
      return failure({ code: "handshake_failed" });
    }
    if (negotiatedVersion(initialized.result) === null) {
      return failure({ code: "unsupported_protocol_version" });
    }
    connection.notify("notifications/initialized");

    const listed = new Map<string, unknown>();
    let cursor: string | undefined;
    const cursors = new Set<string>();
    for (let page = 0; ; page++) {
      if (page >= MAX_LIST_PAGES) {
        return failure({ code: "too_many_pages" });
      }
      const response = await connection.request("tools/list", cursor === undefined ? {} : { cursor }, signal);
      if (response.kind === "unsent" || response.kind === "lost") {
        return interrupted();
      }
      const parsed = response.kind === "result" ? parseToolPage(response.result) : null;
      if (parsed === null) {
        return failure({ code: "discovery_failed" });
      }
      for (const tool of parsed.tools) {
        if (listed.has(tool.name)) {
          return failure({ code: "duplicate_tool" });
        }
        listed.set(tool.name, tool.inputSchema);
      }
      cursor = parsed.nextCursor;
      if (cursor === undefined) {
        break;
      }
      if (cursors.has(cursor)) {
        return failure({ code: "discovery_failed" });
      }
      cursors.add(cursor);
    }

    const declared = new Map(declaration.tools.map((tool) => [tool.name, tool]));
    for (const name of listed.keys()) {
      if (!declared.has(name)) {
        return failure({ code: "undeclared_tool" });
      }
    }
    const limits = effectiveLimits(manifest.limits, request.limits);
    const tools: ToolEntry[] = [];
    for (const [name, rawSchema] of listed) {
      const tool = declared.get(name);
      const capability = tool === undefined ? undefined : capabilities.get(tool.capability);
      const inputSchema = normalizeInputSchema(rawSchema);
      if (tool === undefined || capability === undefined) {
        return failure({ code: "undeclared_tool" });
      }
      if (inputSchema === null) {
        return failure({ code: "unsupported_schema" });
      }
      const identity: ToolIdentity = Object.freeze({ module: manifest.id, version: manifest.version, server: declaration.id, tool: name });
      const discovered: DiscoveredTool = {
        identity,
        capability: capability.id,
        summary: tool.summary,
        inputSchema,
        fingerprint: fingerprint(identity, inputSchema),
        status: "needs_approval",
      };
      tools.push({
        discovered,
        registration: {
          identity,
          capability,
          target: { kind: "local" },
          limits,
          // MCP arguments arrive as bounded JSON text; see validateArgumentsText.
          validateArguments: (input) => validateArgumentsText(inputSchema, input),
        },
      });
    }
    const missing = declaration.tools.map((tool) => tool.name).filter((name) => !listed.has(name));
    // Closed, replaced by a newer session or ended while discovery awaited: register nothing.
    if (entry.closing !== null || entry.session !== this.#session || connection.ended !== null) {
      return interrupted();
    }
    return this.#settleRegistrations(entry, tools, missing, new Set(request.approved ?? []));
  }

  /**
   * Compare discovery with what this host registered before. A changed or vanished tool
   * invalidates the whole module; otherwise previously registered and approved tools are
   * (re)registered against this process.
   */
  #settleRegistrations(
    entry: RunningServer,
    tools: readonly ToolEntry[],
    missing: readonly string[],
    approved: ReadonlySet<string>,
  ): StartResult {
    const changed =
      tools.some((tool) => {
        const prior = this.#registered.get(toolKey(tool.discovered.identity));
        return prior !== undefined && prior !== tool.discovered.fingerprint;
      }) || missing.some((name) => this.#registered.has(toolKey({ ...entry, tool: name })));
    if (changed) {
      this.#invalidate(entry.module);
    }
    const settled = new Map<string, ToolEntry>();
    for (const tool of tools) {
      const { fingerprint: value, identity } = tool.discovered;
      const known = this.#registered.get(toolKey(identity)) === value || approved.has(value);
      const status = known && this.#register(tool) ? "registered" : "needs_approval";
      settled.set(identity.tool, withStatus(tool, status));
    }
    entry.tools = settled;
    return {
      ok: true,
      tools: [...settled.values()].map((tool) => tool.discovered),
      missing: Object.freeze([...missing]),
      invalidated: changed,
    };
  }

  #register(tool: ToolEntry): boolean {
    if (!this.#executor.register(tool.registration)) {
      return false;
    }
    this.#registered.set(toolKey(tool.discovered.identity), tool.discovered.fingerprint);
    return true;
  }

  /** Remove the module's tools and grants from the executor and forget its fingerprints. */
  #invalidate(module: string): void {
    this.#executor.removeModule(module);
    for (const key of [...this.#registered.keys()]) {
      if (key.startsWith(`${module}\u0000`)) {
        this.#registered.delete(key);
      }
    }
    for (const entry of this.#servers.values()) {
      if (entry.module === module) {
        entry.tools = new Map([...entry.tools].map(([name, tool]) => [name, withStatus(tool, "needs_approval")]));
      }
    }
  }

  // Calls ---------------------------------------------------------------------------------

  async #call(invocation: Invocation, signal: AbortSignal): Promise<DispatchResult> {
    const { tool } = invocation;
    const entry = this.#servers.get(serverKey(tool.module, tool.server));
    const connection = entry?.connection;
    if (entry?.started !== true || entry.session !== this.#session || entry.closing !== null || connection?.ended !== null) {
      return { applied: false, code: "server_unavailable" };
    }
    const local = entry.tools.get(tool.tool);
    if (
      entry.version !== tool.version ||
      invocation.target.kind !== "local" ||
      local?.discovered.status !== "registered" ||
      this.#registered.get(toolKey(tool)) !== local.discovered.fingerprint
    ) {
      // The executor's registration does not match what this process offers: never send.
      return { applied: false, code: "tool_unavailable" };
    }
    const response = await connection.request("tools/call", { name: tool.tool, arguments: invocation.arguments }, signal);
    switch (response.kind) {
      case "unsent":
        return { applied: false, code: "server_unavailable" };
      case "lost":
        // Sent without an answer: the effect may have happened. The executor records `unknown`.
        throw new Error("no response");
      case "error":
        // No JSON-RPC error proves the tool did not run (an internal or server-defined error
        // may follow an effect), so the outcome is unknown and needs reconciliation.
        throw new Error("error response");
      case "result": {
        const output: McpToolOutput | null = parseToolOutput(response.result);
        if (output === null) {
          connection.terminate("protocol_violation");
          throw new Error("malformed result");
        }
        return { applied: true, result: output };
      }
    }
  }

  // Lifecycle -----------------------------------------------------------------------------

  /**
   * A newer session began: remove every module this host registered from the executor (its
   * tools and all grants, whatever session they name) and stop every older server.
   */
  #retireOlderSessions(session: number): Promise<unknown> {
    const modules = new Set([...this.#registered.keys()].map((key) => key.slice(0, key.indexOf("\u0000"))));
    for (const module of modules) {
      this.#invalidate(module);
    }
    return Promise.all([...this.#servers.values()].filter((entry) => entry.session < session).map((entry) => this.#close(entry)));
  }

  #close(entry: RunningServer): Promise<void> {
    entry.closing ??= (async () => {
      // A graceful close first; aborting the lifetime signal afterwards only releases listeners.
      await entry.connection?.close();
      entry.stop.abort();
      this.#forget(entry);
    })();
    return entry.closing;
  }

  #ended(entry: RunningServer, reason: EndReason): void {
    if (reason !== "closed") {
      entry.stop.abort();
      this.#forget(entry);
    }
    if (reason === "tools_changed" && entry.started) {
      // Messages take effect in arrival order: responses that preceded the notice are
      // delivered first (their settlement runs on microtasks), then the module is invalidated.
      // The connection is already ended, so nothing new can be sent meanwhile.
      setImmediate(() => {
        this.#invalidate(entry.module);
      });
    }
    // Last, after the host's own state is consistent.
    if (entry.started) {
      this.#onServerEnded?.({ module: entry.module, server: entry.server, session: entry.session, reason });
    }
  }

  #forget(entry: RunningServer): void {
    const key = serverKey(entry.module, entry.server);
    if (this.#servers.get(key) === entry) {
      this.#servers.delete(key);
    }
  }
}

function withStatus(tool: ToolEntry, status: DiscoveredTool["status"]): ToolEntry {
  return { ...tool, discovered: Object.freeze({ ...tool.discovered, status }) };
}

function failure(error: StartError): StartResult {
  return { ok: false, error };
}

function serverKey(module: string, server: string): string {
  return `${module}\u0000${server}`;
}

function toolKey(identity: Pick<ToolIdentity, "module" | "server" | "tool">): string {
  return `${identity.module}\u0000${identity.server}\u0000${identity.tool}`;
}

/** SHA-256 over the tool identity and its normalized schema, whose key order is fixed. */
function fingerprint(identity: ToolIdentity, inputSchema: ObjectSchema): string {
  const text = JSON.stringify([identity.module, identity.version, identity.server, identity.tool, inputSchema]);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function effectiveLimits(requested: ModuleLimits, policy: ModuleLimits | undefined): ModuleLimits {
  if (policy === undefined) {
    return requested;
  }
  return {
    callTimeoutSeconds: Math.min(requested.callTimeoutSeconds, policy.callTimeoutSeconds),
    maxResultBytes: Math.min(requested.maxResultBytes, policy.maxResultBytes),
    maxConcurrentCalls: Math.min(requested.maxConcurrentCalls, policy.maxConcurrentCalls),
  };
}
