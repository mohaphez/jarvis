import { createHash } from "node:crypto";

import type { ModuleManifest, RequestedCapability } from "@jarvis/sdk";
import type { LaunchRefusal, ModuleLauncher, ModuleProcess, ToolIdentity } from "@jarvis/security";
import { z } from "zod";

import { type EndReason, McpConnection } from "./connection.js";
import { describeTools, DISCOVERY_TIMEOUT_MS, handshake, listTools, stdioServer } from "./discovery.js";
import { parseToolOutput } from "./protocol.js";
import { validateArgumentsText, type ObjectSchema } from "./schema.js";

export const LOCAL_ACTIONS_CONTRACT = "jarvis.local-actions/1";
export const LOCAL_ACTIONS_EVENT = "notifications/jarvis.local-actions/1.event";
export const LOCAL_ACTIONS_MAX_RESULT_BYTES = 8192;
export const LOCAL_ACTIONS_MAX_EVENT_BYTES = 8192;

const IDENTITY = z.object({
  contract: z.literal(LOCAL_ACTIONS_CONTRACT),
  module: z.string().min(1).max(64),
  moduleVersion: z.string().min(1).max(32),
  action: z.string().min(1).max(64),
  state: z.string().min(1).max(32),
});
const receiptSchema = IDENTITY.extend({
  accepted: z.boolean(),
  code: z.string().min(1).max(64).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  requestId: z.string().min(1).max(64).optional(),
}).loose();
const eventSchema = z.object({
  contract: z.literal(LOCAL_ACTIONS_CONTRACT),
  eventId: z.string().min(1).max(64),
  action: z.string().min(1).max(64),
  state: z.string().min(1).max(32),
  at: z.string().min(1).max(40),
}).loose();

export type LocalReceipt = Readonly<Record<string, unknown>> & {
  readonly contract: typeof LOCAL_ACTIONS_CONTRACT;
  readonly module: string;
  readonly moduleVersion: string;
  readonly action: string;
  readonly accepted: boolean;
  readonly state: string;
  readonly code?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly requestId?: string | undefined;
};
export type LocalEvent = Readonly<Record<string, unknown>> & {
  readonly contract: typeof LOCAL_ACTIONS_CONTRACT;
  readonly eventId: string;
  readonly action: string;
  readonly state: string;
  readonly at: string;
};

export type LocalActionsCallOutcome =
  /** A validated receipt from the module. `accepted: false` is a refusal, not an effect. */
  | { readonly kind: "receipt"; readonly receipt: LocalReceipt }
  /** Not written to the module: the caller may know no effect was requested. */
  | { readonly kind: "not_sent"; readonly code: "server_unavailable" }
  /** Sent, but no trusted receipt arrived. Never replay blindly; reconcile by status/events. */
  | { readonly kind: "unknown"; readonly reason: "lost" | "error" | "malformed" };

export type LocalActionsOpenError =
  | { readonly code: "invalid_manifest" | "incompatible" | "unknown_server" | "remote_transport_unsupported" | "authority_unavailable" | "aborted" | "invalid_lifetime" }
  | { readonly code: "launch_refused"; readonly refusal: LaunchRefusal }
  | { readonly code: "timeout" | "handshake_failed" | "unsupported_protocol_version" | "discovery_failed" | "side_effect_refused" | "contract_unsupported" | "fingerprint_mismatch" | "server_ended" };

export interface LocalActionsOpenRequest {
  readonly installation: { readonly manifest: ModuleManifest; readonly moduleDirectory: string };
  readonly server: string;
  readonly approvedCapability: string;
  readonly launcher: ModuleLauncher | null;
  /** Private owner-only directory mounted as /work; required for modules with durable state. */
  readonly workDirectory?: string;
  readonly isCurrent: () => boolean;
  readonly signal: AbortSignal;
  readonly lifetimeMs: number;
  readonly onEvent: (event: LocalEvent) => void | Promise<void>;
  readonly onEnd?: (reason: EndReason) => void;
}

export interface LocalActionsSession {
  readonly module: string;
  readonly moduleVersion: string;
  readonly server: string;
  readonly capability: string;
  readonly actions: readonly string[];
  readonly fingerprints: Readonly<Record<string, string>>;
  readonly fingerprint: string;
  readonly ended: boolean;
  call(action: string, argumentsValue: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<LocalActionsCallOutcome>;
  close(): Promise<void>;
}

function boundedJson(value: unknown, max: number): boolean {
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" && Buffer.byteLength(text, "utf8") <= max;
  } catch {
    return false;
  }
}

export function parseLocalReceipt(value: unknown, expected?: { readonly module?: string; readonly moduleVersion?: string; readonly action?: string }): LocalReceipt | null {
  if (!boundedJson(value, LOCAL_ACTIONS_MAX_RESULT_BYTES)) return null;
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success) return null;
  const receipt = parsed.data;
  if (expected?.module !== undefined && receipt.module !== expected.module) return null;
  if (expected?.moduleVersion !== undefined && receipt.moduleVersion !== expected.moduleVersion) return null;
  if (expected?.action !== undefined && receipt.action !== expected.action) return null;
  return Object.freeze({ ...receipt });
}

export function parseLocalEvent(value: unknown): LocalEvent | null {
  if (!boundedJson(value, LOCAL_ACTIONS_MAX_EVENT_BYTES)) return null;
  const parsed = eventSchema.safeParse(value);
  return parsed.success ? Object.freeze({ ...parsed.data }) : null;
}

function schemaCarriesContract(schema: ObjectSchema): boolean {
  const contract = schema.properties["contract"];
  if (contract?.type !== "string" || contract.enum === undefined) return false;
  return schema.required.includes("contract") && contract.enum.length === 1 && contract.enum[0] === LOCAL_ACTIONS_CONTRACT;
}

/** Stable digest of the server's complete action set and schemas, including the capability. */
function aggregateFingerprint(identity: Omit<ToolIdentity, "tool">, tools: Readonly<Record<string, string>>, capability: string): string {
  const ordered = Object.keys(tools).sort().map((name) => [name, tools[name]] as const);
  return createHash("sha256")
    .update(JSON.stringify(["local-actions", identity.module, identity.version, identity.server, capability, ordered]), "utf8")
    .digest("hex");
}

function refusal(action: string, code: string, module = "unknown", version = "unknown"): LocalReceipt {
  return Object.freeze({
    contract: LOCAL_ACTIONS_CONTRACT, module, moduleVersion: version, action: action.slice(0, 64),
    accepted: false, state: "refused", code,
  });
}

/**
 * Open one sandboxed module server that speaks the versioned local-actions contract. The host
 * approves the capability and reviews action names, schemas and the aggregate fingerprint;
 * state and outcomes stay authoritative in the module. Notifications are validated, bounded and
 * deduplicated by event identity before they reach the host callback.
 */
export async function openLocalActionsSession(request: LocalActionsOpenRequest): Promise<{ readonly ok: true; readonly session: LocalActionsSession } | { readonly ok: false; readonly error: LocalActionsOpenError }> {
  const resolved = stdioServer(request.installation.manifest, request.server);
  if (typeof resolved === "string") return { ok: false, error: { code: resolved } };
  const { manifest, declaration, transport } = resolved;
  const capability = manifest.capabilities.find((entry) => entry.id === request.approvedCapability);
  if (capability?.kind !== "local") return { ok: false, error: { code: "authority_unavailable" } };
  if (!Number.isSafeInteger(request.lifetimeMs) || request.lifetimeMs <= 0 || request.lifetimeMs > 2_147_483_647) {
    return { ok: false, error: { code: "invalid_lifetime" } };
  }
  const authority = (): boolean => {
    if (request.signal.aborted) return false;
    try { return request.isCurrent(); } catch { return false; }
  };
  if (!authority()) return { ok: false, error: { code: "authority_unavailable" } };
  if (request.launcher === null) return { ok: false, error: { code: "launch_refused", refusal: { code: "isolation_unavailable" } } };

  const launched = await request.launcher.launch({
    moduleDirectory: request.installation.moduleDirectory,
    command: transport.command,
    args: transport.args,
    capabilities: [capability] as readonly RequestedCapability[],
    ...(request.workDirectory === undefined ? {} : { workDirectory: request.workDirectory }),
    lifetimeMs: request.lifetimeMs,
    signal: request.signal,
  });
  if (!launched.ok) return { ok: false, error: { code: "launch_refused", refusal: launched.refusal } };
  const process: ModuleProcess = launched.process;
  let endedReason: EndReason | null = null;
  let session: LiveLocalActionsSession | null = null;
  const eventDedupe = new Set<string>();
  let eventCount = 0;
  const connection = new McpConnection(process, (reason) => {
    endedReason ??= reason;
    session?.markEnded();
    request.onEnd?.(reason);
  }, {
    onLocalActionsEvent: (params) => {
      const event = parseLocalEvent(params);
      if (event === null) return false;
      const declaredModule: unknown = event["module"];
      if (declaredModule !== undefined && declaredModule !== manifest.id) return false;
      if (eventDedupe.has(event.eventId)) return true;
      if (eventCount >= 1024) return false;
      eventDedupe.add(event.eventId);
      eventCount++;
      if (eventDedupe.size > 512) {
        const first = eventDedupe.values().next().value;
        if (first !== undefined) eventDedupe.delete(first);
      }
      try {
        const result = request.onEvent(event);
        if (result instanceof Promise) void result.catch(() => undefined);
      } catch {
        // Host observation faults never change protocol settlement.
      }
      return true;
    },
  });
  const deadline = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const signal = AbortSignal.any([request.signal, deadline]);
  const fail = async (error: LocalActionsOpenError): Promise<{ readonly ok: false; readonly error: LocalActionsOpenError }> => {
    await connection.close();
    return { ok: false, error };
  };
  const interrupted = (): LocalActionsOpenError => ({
    code: endedReason !== null && endedReason !== "closed" ? "server_ended" : deadline.aborted ? "timeout" : "aborted",
  });
  const handshaken = await handshake(connection, signal);
  if (handshaken === "interrupted") return fail(interrupted());
  if (handshaken !== "ok") return fail({ code: handshaken });
  const listed = await listTools(connection, signal, 1);
  if (listed === "interrupted") return fail(interrupted());
  if (typeof listed === "string") return fail({ code: "discovery_failed" });
  const described = describeTools(manifest, declaration, listed, manifest.limits);
  if (typeof described === "string" || described.length === 0 ||
      described.length !== declaration.tools.length || described.length !== listed.size) {
    return fail({ code: "discovery_failed" });
  }
  const fingerprints: Record<string, string> = {};
  const schemas = new Map<string, ObjectSchema>();
  const actions: string[] = [];
  for (const entry of described) {
    if (entry.discovered.capability !== capability.id) return fail({ code: "side_effect_refused" });
    if (!schemaCarriesContract(entry.discovered.inputSchema)) return fail({ code: "contract_unsupported" });
    const action = entry.discovered.identity.tool;
    actions.push(action);
    fingerprints[action] = entry.discovered.fingerprint;
    schemas.set(action, entry.discovered.inputSchema);
  }
  actions.sort();
  if (!authority() || connection.ended !== null || signal.aborted) return fail(interrupted());
  const identity = { module: manifest.id, version: manifest.version, server: declaration.id };
  const aggregate = aggregateFingerprint(identity, fingerprints, capability.id);
  session = new LiveLocalActionsSession(connection, manifest.id, manifest.version, declaration.id, capability.id,
    Object.freeze(actions), Object.freeze(fingerprints), aggregate, schemas, authority);
  return { ok: true, session };
}

class LiveLocalActionsSession implements LocalActionsSession {
  readonly module: string;
  readonly moduleVersion: string;
  readonly server: string;
  readonly capability: string;
  readonly actions: readonly string[];
  readonly fingerprints: Readonly<Record<string, string>>;
  readonly fingerprint: string;
  readonly #connection: McpConnection;
  readonly #schemas: ReadonlyMap<string, ObjectSchema>;
  readonly #authority: () => boolean;
  #ended = false;
  #closed = false;

  constructor(connection: McpConnection, module: string, moduleVersion: string, server: string, capability: string,
    actions: readonly string[], fingerprints: Readonly<Record<string, string>>, aggregate: string,
    schemas: ReadonlyMap<string, ObjectSchema>, authority: () => boolean) {
    this.#connection = connection;
    this.#schemas = schemas;
    this.#authority = authority;
    this.module = module;
    this.moduleVersion = moduleVersion;
    this.server = server;
    this.capability = capability;
    this.actions = actions;
    this.fingerprints = fingerprints;
    this.fingerprint = aggregate;
  }

  markEnded(): void { this.#ended = true; }
  get ended(): boolean { return this.#ended || this.#connection.ended !== null; }

  async call(action: string, argumentsValue: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<LocalActionsCallOutcome> {
    if (!this.actions.includes(action)) return { kind: "receipt", receipt: refusal(action, "unknown_action", this.module, this.moduleVersion) };
    if (!this.#authority() || this.ended || signal.aborted) return { kind: "not_sent", code: "server_unavailable" };
    if (argumentsValue["contract"] !== LOCAL_ACTIONS_CONTRACT) {
      return { kind: "receipt", receipt: refusal(action, "unsupported_contract", this.module, this.moduleVersion) };
    }
    const schema = this.#schemas.get(action);
    if (schema === undefined) return { kind: "receipt", receipt: refusal(action, "unknown_action", this.module, this.moduleVersion) };
    let text: string;
    try { text = JSON.stringify(argumentsValue); } catch { return { kind: "receipt", receipt: refusal(action, "invalid_request", this.module, this.moduleVersion) }; }
    const checked = validateArgumentsText(schema, text);
    if (!checked.ok) return { kind: "receipt", receipt: refusal(action, "invalid_request", this.module, this.moduleVersion) };
    const response = await this.#connection.request("tools/call", { name: action, arguments: checked.value }, signal);
    if (!this.#authority()) return { kind: "not_sent", code: "server_unavailable" };
    switch (response.kind) {
      case "unsent": return { kind: "not_sent", code: "server_unavailable" };
      case "lost": return { kind: "unknown", reason: "lost" };
      case "error": return { kind: "unknown", reason: "error" };
      case "result": {
        const output = parseToolOutput(response.result);
        const receipt = output?.structuredContent === undefined ? null : parseLocalReceipt(output.structuredContent, {
          module: this.module, moduleVersion: this.moduleVersion, action,
        });
        if (output === null || receipt === null || output.isError !== !receipt.accepted) {
          this.#connection.terminate("protocol_violation");
          return { kind: "unknown", reason: "malformed" };
        }
        return { kind: "receipt", receipt };
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#connection.close();
  }
}
