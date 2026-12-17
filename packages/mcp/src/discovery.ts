import { createHash } from "node:crypto";

import {
  checkEngineCompatibility,
  ENGINE_VERSION,
  type McpServerDeclaration,
  type ModuleLimits,
  type ModuleManifest,
  parseModuleManifest,
} from "@jarvis/sdk";
import type { DispatchResult, ToolIdentity, ToolRegistration } from "@jarvis/security";

import type { McpConnection } from "./connection.js";
import { type McpToolOutput, negotiatedVersion, OFFERED_PROTOCOL_VERSION, parseToolOutput, parseToolPage } from "./protocol.js";
import { normalizeInputSchema, type ObjectSchema, validateArgumentsText } from "./schema.js";

/*
 * The discovery and call rules every MCP client path of this package shares: the pinned
 * handshake, the tool-list checks, the fingerprint, the effective limits, the registration and
 * how a `tools/call` answer becomes a dispatch report. Private to the package.
 */

/** Initialization and discovery together must finish within this time. */
export const DISCOVERY_TIMEOUT_MS = 10_000;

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

export interface ToolEntry {
  readonly discovered: DiscoveredTool;
  readonly registration: ToolRegistration;
}

export type StdioTransport = Extract<McpServerDeclaration["transport"], { type: "stdio" }>;

export type ResultAcceptance = (receipt: {
  readonly arguments: unknown;
  readonly isError: unknown;
  readonly structuredContent: unknown;
}) => boolean;

/**
 * Validate the manifest again, check engine compatibility and find the server, which must be a
 * `stdio` server: an `http` server's egress cannot be confined to the declared origin.
 */
export function stdioServer(
  input: unknown,
  server: string,
):
  | { readonly manifest: ModuleManifest; readonly declaration: McpServerDeclaration; readonly transport: StdioTransport }
  | "invalid_manifest"
  | "incompatible"
  | "unknown_server"
  | "remote_transport_unsupported" {
  const parsed = parseModuleManifest(input);
  if (!parsed.ok) {
    return "invalid_manifest";
  }
  const manifest = parsed.value;
  if (!checkEngineCompatibility(manifest).compatible) {
    return "incompatible";
  }
  const declaration = manifest.mcpServers.find((entry) => entry.id === server);
  if (declaration === undefined) {
    return "unknown_server";
  }
  const { transport } = declaration;
  if (transport.type !== "stdio") {
    return "remote_transport_unsupported";
  }
  return { manifest, declaration, transport };
}

/** The request got no answer: aborted, timed out or the connection ended. */
type Interrupted = "interrupted";

/** `initialize`, then `notifications/initialized` once the server's answer is supported. */
export async function handshake(
  connection: McpConnection,
  signal: AbortSignal,
): Promise<"ok" | Interrupted | "handshake_failed" | "unsupported_protocol_version"> {
  const initialized = await connection.request(
    "initialize",
    { protocolVersion: OFFERED_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "jarvis", version: ENGINE_VERSION } },
    signal,
  );
  if (initialized.kind === "unsent" || initialized.kind === "lost") {
    return "interrupted";
  }
  if (initialized.kind === "error") {
    return "handshake_failed";
  }
  if (negotiatedVersion(initialized.result) === null) {
    return "unsupported_protocol_version";
  }
  connection.notify("notifications/initialized");
  return "ok";
}

/**
 * Read `tools/list` pages, at most `maxPages`, as each listed name with its raw schema. A
 * duplicate name, a malformed page or a repeated cursor fails; a cursor after the last allowed
 * page is `too_many_pages`.
 */
export async function listTools(
  connection: McpConnection,
  signal: AbortSignal,
  maxPages: number,
): Promise<ReadonlyMap<string, unknown> | Interrupted | "discovery_failed" | "duplicate_tool" | "too_many_pages"> {
  const listed = new Map<string, unknown>();
  let cursor: string | undefined;
  const cursors = new Set<string>();
  for (let page = 0; ; page++) {
    if (page >= maxPages) {
      return "too_many_pages";
    }
    const response = await connection.request("tools/list", cursor === undefined ? {} : { cursor }, signal);
    if (response.kind === "unsent" || response.kind === "lost") {
      return "interrupted";
    }
    const parsed = response.kind === "result" ? parseToolPage(response.result) : null;
    if (parsed === null) {
      return "discovery_failed";
    }
    for (const tool of parsed.tools) {
      if (listed.has(tool.name)) {
        return "duplicate_tool";
      }
      listed.set(tool.name, tool.inputSchema);
    }
    cursor = parsed.nextCursor;
    if (cursor === undefined) {
      return listed;
    }
    if (cursors.has(cursor)) {
      return "discovery_failed";
    }
    cursors.add(cursor);
  }
}

/**
 * Match the listed tools with the server's declaration. Every listed tool must be declared and
 * have a supported schema; each becomes an unapproved entry with its local registration.
 */
export function describeTools(
  manifest: ModuleManifest,
  declaration: McpServerDeclaration,
  listed: ReadonlyMap<string, unknown>,
  limits: ModuleLimits,
): readonly ToolEntry[] | "undeclared_tool" | "unsupported_schema" {
  const capabilities = new Map(manifest.capabilities.map((capability) => [capability.id, capability]));
  const declared = new Map(declaration.tools.map((tool) => [tool.name, tool]));
  for (const name of listed.keys()) {
    if (!declared.has(name)) {
      return "undeclared_tool";
    }
  }
  const tools: ToolEntry[] = [];
  for (const [name, rawSchema] of listed) {
    const tool = declared.get(name);
    const capability = tool === undefined ? undefined : capabilities.get(tool.capability);
    const inputSchema = normalizeInputSchema(rawSchema);
    if (tool === undefined || capability === undefined) {
      return "undeclared_tool";
    }
    if (inputSchema === null) {
      return "unsupported_schema";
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
  return tools;
}

/**
 * Send one `tools/call` and turn its answer into the executor's report. Only a call that was
 * never written is "not applied"; no answer, a JSON-RPC error or a malformed result is unknown.
 */
export async function callTool(
  connection: McpConnection, name: string, args: unknown, signal: AbortSignal,
  onStarted?: (total: number) => void | Promise<void>,
  acceptResult?: ResultAcceptance,
): Promise<DispatchResult> {
  const response = await connection.request("tools/call", { name, arguments: args }, signal, onStarted);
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
      if (acceptResult !== undefined) {
        let accepted: unknown = false;
        if (response.result["isError"] === false) {
          try {
            accepted = acceptResult(Object.freeze({
              arguments: args,
              isError: response.result["isError"],
              structuredContent: response.result["structuredContent"],
            }));
          } catch {
            // A rejected receipt cannot prove that a sent operation had no effect.
          }
        }
        if (accepted instanceof Promise) void accepted.catch(() => undefined);
        if (accepted !== true) throw new Error("unaccepted result");
      }
      return { applied: true, result: output };
    }
  }
}

/** SHA-256 over the tool identity and its normalized schema, whose key order is fixed. */
export function fingerprint(identity: ToolIdentity, inputSchema: ObjectSchema): string {
  const text = JSON.stringify([identity.module, identity.version, identity.server, identity.tool, inputSchema]);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Per limit, the lower of the manifest's request and the local policy. */
export function effectiveLimits(requested: ModuleLimits, policy: ModuleLimits | undefined): ModuleLimits {
  return {
    callTimeoutSeconds: Math.min(requested.callTimeoutSeconds, policy?.callTimeoutSeconds ?? 60),
    maxResultBytes: Math.min(requested.maxResultBytes, policy?.maxResultBytes ?? requested.maxResultBytes),
    maxConcurrentCalls: Math.min(requested.maxConcurrentCalls, policy?.maxConcurrentCalls ?? requested.maxConcurrentCalls),
  };
}

export function toolKey(identity: Pick<ToolIdentity, "module" | "server" | "tool">): string {
  return `${identity.module}\u0000${identity.server}\u0000${identity.tool}`;
}
