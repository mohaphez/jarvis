import { INDEPENDENT_JOB_LIMITS, type IndependentToolSource } from "@jarvis/agents";
import { IndependentMcpTool, type IndependentProcessDiscovery, type IndependentToolStarted } from "@jarvis/mcp";
import type { ActiveModule, InstalledModule, ModuleStore } from "@jarvis/modules";
import { ModuleLauncher, ToolExecutor } from "@jarvis/security";

import { parseTimerSeconds } from "./proposal.js";

export const REVIEWED_TIMER = Object.freeze({
  id: "timer",
  version: "0.2.0",
  tool: "start_timer",
  sha256: "5ce3c21b0a7c0e3e40b3442c05d5c738569981ac0eb8ba6049b36b249c95743c",
  fingerprint: "a40847833809f034df25618d9fc388c28ce6221336fa6e6f994b74f8e178d410",
});

export interface TimerSourceRequest {
  readonly store: ModuleStore;
  /** Current trusted owner permission, separate from any transcript or conversation lifetime. */
  readonly isAllowed: () => boolean;
  /** The owner aborts on lock, withdrawal or shutdown. */
  readonly signal: AbortSignal;
  /** Includes verification and discovery, bounded by the independent job ceiling. */
  readonly lifetimeMs: number;
  readonly onStarted?: (event: IndependentToolStarted) => void | Promise<void>;
}

export interface ReviewedTimerSource {
  readonly tool: IndependentToolSource;
  readonly status: "ready" | "ended";
  /** Await immediately before accepting an exact job approval; false retires this source. */
  reverify(): Promise<boolean>;
  close(): Promise<void>;
}

export type TimerSourceResult =
  | { readonly ok: true; readonly source: ReviewedTimerSource }
  | { readonly ok: false; readonly code: "invalid_lifetime" | "authority_unavailable" | "installation_unavailable" | "isolation_unavailable" | "discovery_refused" | "fingerprint_mismatch" | "binding_refused" | "setup_failed" };

function allowed(request: TimerSourceRequest, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  try {
    const result: unknown = request.isAllowed();
    return result === true;
  } catch {
    return false;
  }
}

function reviewed(store: ModuleStore, record: InstalledModule): ActiveModule | null {
  if (record.id !== REVIEWED_TIMER.id || record.version !== REVIEWED_TIMER.version || record.sha256 !== REVIEWED_TIMER.sha256 || record.status !== "active" || record.manifest === null) return null;
  const active = store.snapshot().modules.find((entry) => entry.id === REVIEWED_TIMER.id);
  if (active?.version !== REVIEWED_TIMER.version || active.sha256 !== REVIEWED_TIMER.sha256 || !store.isCurrent(active)) return null;
  const capability = active.approvedCapabilities.find((entry) => entry.id === REVIEWED_TIMER.id);
  const server = active.mcpServers.find((entry) => entry.id === REVIEWED_TIMER.id);
  return capability?.kind === "local" && server?.transport.type === "stdio"
    && server.tools.length === 1 && server.tools[0]?.name === REVIEWED_TIMER.tool && server.tools[0].capability === REVIEWED_TIMER.id
    ? active : null;
}

function object(input: unknown): input is Readonly<Record<string, unknown>> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

/** No text or progress can satisfy this exact receipt for the actual immutable invocation. */
const acceptElapsed: NonNullable<IndependentProcessDiscovery["acceptResult"]> = (receipt) => {
  const args = receipt.arguments;
  const content = receipt.structuredContent;
  return receipt.isError === false && object(args) && Object.keys(args).length === 1
    && typeof args["seconds"] === "string" && parseTimerSeconds(args["seconds"]) === args["seconds"]
    && object(content) && Object.keys(content).length === 2
    && content["status"] === "elapsed" && content["seconds"] === args["seconds"];
};

/** Explicit discovery only. Every returned binding belongs to a fresh, dedicated executor. */
export async function openReviewedTimer(request: TimerSourceRequest): Promise<TimerSourceResult> {
  request = Object.freeze({ ...request });
  if (!Number.isSafeInteger(request.lifetimeMs) || request.lifetimeMs <= 0 || request.lifetimeMs > INDEPENDENT_JOB_LIMITS.maxTimeoutMs) return { ok: false, code: "invalid_lifetime" };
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
    const verified = await request.store.verify(REVIEWED_TIMER.id);
    if (!allowed(request, signal)) return { ok: false, code: "authority_unavailable" };
    active = verified.ok ? reviewed(request.store, verified.value) : null;
    if (active === null || !verified.ok || verified.value.manifest === null) return { ok: false, code: "installation_unavailable" };
    const installation = { manifest: verified.value.manifest, moduleDirectory: active.moduleDirectory };
    const liveSignal = AbortSignal.any([signal, active.signal]);
    const launcher = await ModuleLauncher.detect({ signal: liveSignal });
    if (!current()) return { ok: false, code: "authority_unavailable" };
    if (launcher === null) return { ok: false, code: "isolation_unavailable" };
    const repeated = await request.store.verify(REVIEWED_TIMER.id);
    if (!current()) return { ok: false, code: "authority_unavailable" };
    if (!repeated.ok || reviewed(request.store, repeated.value)?.signal !== active.signal) return { ok: false, code: "installation_unavailable" };
    const discovered = await IndependentMcpTool.discover({
      installation, executor: new ToolExecutor(), launcher,
      tool: { module: REVIEWED_TIMER.id, server: REVIEWED_TIMER.id, tool: REVIEWED_TIMER.tool },
      approvedCapability: REVIEWED_TIMER.id, isCurrent: current, signal: liveSignal,
      limits: { callTimeoutSeconds: Math.ceil(request.lifetimeMs / 1000), maxConcurrentCalls: 1, maxResultBytes: 1024 },
      lifetimeMs: request.lifetimeMs, acceptResult: acceptElapsed,
      ...(request.onStarted === undefined ? {} : { onStarted: request.onStarted }),
    });
    if (!discovered.ok) return { ok: false, code: "discovery_refused" };
    processTool = discovered.tool;
    if (!current()) return { ok: false, code: "authority_unavailable" };
    if (processTool.review.fingerprint !== REVIEWED_TIMER.fingerprint) return { ok: false, code: "fingerprint_mismatch" };
    const enabled = processTool.enable(REVIEWED_TIMER.fingerprint);
    if (!enabled.ok) return { ok: false, code: "binding_refused" };
    const liveTool = processTool;
    const liveActive = active;
    const usable = (): boolean => current() && liveTool.status === "enabled";
    const source: ReviewedTimerSource = Object.freeze({
      tool: Object.freeze({ id: REVIEWED_TIMER.id, version: "v1", inputFields: Object.freeze(["seconds"]), binding: enabled.binding }),
      get status(): "ready" | "ended" {
        if (usable()) return "ready";
        void close();
        return "ended";
      },
      async reverify(): Promise<boolean> {
        if (!usable()) { await close(); return false; }
        try {
          const checked = await request.store.verify(REVIEWED_TIMER.id);
          if (usable() && checked.ok && reviewed(request.store, checked.value)?.signal === liveActive.signal) return true;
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
