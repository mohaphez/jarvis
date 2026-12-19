import { INDEPENDENT_JOB_LIMITS, type IndependentToolSource } from "@jarvis/agents";
import { IndependentMcpTool, type IndependentProcessDiscovery, type IndependentToolStarted } from "@jarvis/mcp";
import type { ActiveModule, InstalledModule, ModuleStore } from "@jarvis/modules";
import { ModuleLauncher, ToolExecutor } from "@jarvis/security";

import type { ReviewedAdapterPin } from "./registry.js";

export interface InstalledAdapterSourceRequest {
  readonly store: ModuleStore;
  readonly pin: ReviewedAdapterPin;
  readonly id: string;
  readonly inputFields: readonly string[];
  readonly maxResultBytes: number;
  readonly acceptResult: NonNullable<IndependentProcessDiscovery["acceptResult"]>;
  /** Current trusted owner permission, separate from any transcript or conversation lifetime. */
  readonly isAllowed: () => boolean;
  /** The owner aborts on lock, withdrawal or shutdown. */
  readonly signal: AbortSignal;
  /** Includes verification and discovery, bounded by the independent job ceiling. */
  readonly lifetimeMs: number;
  readonly onStarted?: (event: IndependentToolStarted) => void | Promise<void>;
}

export interface ReviewedInstalledSource {
  readonly tool: IndependentToolSource;
  readonly status: "ready" | "ended";
  /** Await immediately before accepting an exact job approval; false retires this source. */
  reverify(): Promise<boolean>;
  close(): Promise<void>;
}

export type InstalledAdapterSourceResult =
  | { readonly ok: true; readonly source: ReviewedInstalledSource }
  | { readonly ok: false; readonly code: "invalid_lifetime" | "authority_unavailable" | "installation_unavailable" | "isolation_unavailable" | "discovery_refused" | "fingerprint_mismatch" | "binding_refused" | "setup_failed" };

function allowed(request: InstalledAdapterSourceRequest, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  try {
    const result: unknown = request.isAllowed();
    return result === true;
  } catch {
    return false;
  }
}

function reviewed(store: ModuleStore, record: InstalledModule, pin: ReviewedAdapterPin): ActiveModule | null {
  if (record.id !== pin.module || record.version !== pin.version || record.sha256 !== pin.sha256 ||
      record.status !== "active" || record.manifest === null) return null;
  const active = store.snapshot().modules.find((entry) => entry.id === pin.module);
  if (active?.version !== pin.version || active.sha256 !== pin.sha256 || !store.isCurrent(active)) return null;
  const capability = active.approvedCapabilities.find((entry) => entry.id === pin.capability);
  const server = active.mcpServers.find((entry) => entry.id === pin.server);
  return capability?.kind === "local" && server?.transport.type === "stdio"
    && server.tools.length === 1 && server.tools[0]?.name === pin.tool && server.tools[0].capability === pin.capability
    ? active : null;
}

/** Explicit discovery only. Every returned binding belongs to a fresh, dedicated executor. */
export async function openReviewedInstalledAdapter(request: InstalledAdapterSourceRequest): Promise<InstalledAdapterSourceResult> {
  request = Object.freeze({ ...request });
  if (!Number.isSafeInteger(request.lifetimeMs) || request.lifetimeMs <= 0 || request.lifetimeMs > INDEPENDENT_JOB_LIMITS.maxTimeoutMs) {
    return { ok: false, code: "invalid_lifetime" };
  }
  const retirement = new AbortController();
  const signal = AbortSignal.any([request.signal, retirement.signal]);
  if (!allowed(request, signal)) return { ok: false, code: "authority_unavailable" };
  const expiry = setTimeout(() => { retirement.abort(); }, request.lifetimeMs);
  expiry.unref();
  let processTool: IndependentMcpTool | null = null;
  let active: ActiveModule | null = null;
  let closing: Promise<void> | null = null;
  let ready = false;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      clearTimeout(expiry);
      signal.removeEventListener("abort", onAbort);
      active?.signal.removeEventListener("abort", onAbort);
      retirement.abort();
      await processTool?.close();
    })();
    return closing;
  };
  const onAbort = (): void => { void close(); };
  const current = (): boolean => allowed(request, signal) && active !== null && request.store.isCurrent(active) && !active.signal.aborted;
  try {
    const verified = await request.store.verify(request.pin.module);
    if (!allowed(request, signal)) return { ok: false, code: "authority_unavailable" };
    active = verified.ok ? reviewed(request.store, verified.value, request.pin) : null;
    if (active === null || !verified.ok || verified.value.manifest === null) return { ok: false, code: "installation_unavailable" };
    const installation = { manifest: verified.value.manifest, moduleDirectory: active.moduleDirectory };
    const liveSignal = AbortSignal.any([signal, active.signal]);
    const launcher = await ModuleLauncher.detect({ signal: liveSignal });
    if (!current()) return { ok: false, code: "authority_unavailable" };
    if (launcher === null) return { ok: false, code: "isolation_unavailable" };
    const repeated = await request.store.verify(request.pin.module);
    if (!current()) return { ok: false, code: "authority_unavailable" };
    if (!repeated.ok || reviewed(request.store, repeated.value, request.pin)?.signal !== active.signal) return { ok: false, code: "installation_unavailable" };
    const discovered = await IndependentMcpTool.discover({
      installation, executor: new ToolExecutor(), launcher,
      tool: { module: request.pin.module, server: request.pin.server, tool: request.pin.tool },
      approvedCapability: request.pin.capability, isCurrent: current, signal: liveSignal,
      limits: { callTimeoutSeconds: Math.max(1, Math.ceil(request.lifetimeMs / 1000)), maxConcurrentCalls: 1, maxResultBytes: request.maxResultBytes },
      lifetimeMs: request.lifetimeMs, acceptResult: request.acceptResult,
      ...(request.onStarted === undefined ? {} : { onStarted: request.onStarted }),
    });
    if (!discovered.ok) return { ok: false, code: "discovery_refused" };
    processTool = discovered.tool;
    if (!current()) return { ok: false, code: "authority_unavailable" };
    if (processTool.review.fingerprint !== request.pin.fingerprint) return { ok: false, code: "fingerprint_mismatch" };
    const enabled = processTool.enable(request.pin.fingerprint);
    if (!enabled.ok) return { ok: false, code: "binding_refused" };
    const liveTool = processTool;
    const liveActive = active;
    const usable = (): boolean => current() && liveTool.status === "enabled";
    const source: ReviewedInstalledSource = Object.freeze({
      tool: Object.freeze({ id: request.id, version: "v1", inputFields: Object.freeze([...request.inputFields]), binding: enabled.binding }),
      get status(): "ready" | "ended" {
        if (usable()) return "ready";
        void close();
        return "ended";
      },
      async reverify(): Promise<boolean> {
        if (!usable()) { await close(); return false; }
        try {
          const checked = await request.store.verify(request.pin.module);
          if (usable() && checked.ok && reviewed(request.store, checked.value, request.pin)?.signal === liveActive.signal) return true;
        } catch {
          // Failed integrity checks withdraw the source, without exposing filesystem details.
        }
        await close();
        return false;
      },
      close,
    });
    signal.addEventListener("abort", onAbort, { once: true });
    active.signal.addEventListener("abort", onAbort, { once: true });
    if (!current()) return { ok: false, code: "authority_unavailable" };
    ready = true;
    return { ok: true, source };
  } catch {
    return { ok: false, code: "setup_failed" };
  } finally {
    if (!ready) await close();
  }
}
