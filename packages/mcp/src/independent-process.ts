import type { ModuleLimits, ModuleManifest } from "@jarvis/sdk";
import type { LaunchRefusal, ModuleLauncher, ToolExecutor, ToolReference } from "@jarvis/security";

import type { OfflineDiscoveryError } from "./offline.js";
import type { ResultAcceptance } from "./discovery.js";
import { currentAuthority, discoverSingleTool, SingleMcpTool, type ToolStarted } from "./single-tool.js";

/** A trusted host owns the verified installation and keeps it immutable until close settles. */
export interface IndependentInstallation {
  readonly manifest: ModuleManifest;
  readonly moduleDirectory: string;
}

export interface IndependentProcessDiscovery {
  readonly installation: IndependentInstallation;
  readonly tool: ToolReference;
  readonly executor: ToolExecutor;
  /** null fails closed. Only ModuleLauncher can start this process. */
  readonly launcher: ModuleLauncher | null;
  /** Explicit host approval of this installation's selected local capability, before launch. */
  readonly approvedCapability: string;
  /** Synchronous live check of installation integrity, enabled state and capability approval. */
  readonly isCurrent: () => boolean;
  /** Host withdrawal, lock or shutdown aborts this signal. It is independent of voice. */
  readonly signal: AbortSignal;
  /** Positive integer milliseconds, at most 2,147,483,647. Reopen after expiry. */
  readonly lifetimeMs: number;
  readonly limits?: ModuleLimits;
  /** Optional start evidence. Check the trusted operation's exact approved duration yourself. */
  readonly onStarted?: (event: IndependentToolStarted) => void | Promise<void>;
  /** Pure synchronous receipt check. Only literal true accepts; rejection after send is uncertain. */
  readonly acceptResult?: ResultAcceptance;
}

export type IndependentToolStarted = ToolStarted;

export type IndependentProcessError = OfflineDiscoveryError
  | { readonly code: "authority_unavailable" }
  | { readonly code: "launch_refused"; readonly refusal: LaunchRefusal };

export type IndependentProcessResult =
  | { readonly ok: true; readonly tool: IndependentMcpTool }
  | { readonly ok: false; readonly error: IndependentProcessError };

/** One sandboxed tool, reviewed once and dispatched only through an independent job runner. */
export class IndependentMcpTool extends SingleMcpTool {
  static async discover(request: IndependentProcessDiscovery): Promise<IndependentProcessResult> {
    const { installation, executor, launcher, approvedCapability, isCurrent, signal, lifetimeMs, limits, onStarted, acceptResult } = request;
    const moduleDirectory = installation.moduleDirectory;
    return discoverSingleTool<IndependentMcpTool, IndependentProcessError>({
      manifest: installation.manifest,
      tool: { ...request.tool }, executor, signal, isCurrent,
      ...(limits === undefined ? {} : { limits: { ...limits } }),
      ...(onStarted === undefined ? {} : { onStarted }),
      open: async ({ transport, capability }) => {
        if (capability.id !== approvedCapability || !currentAuthority(signal, isCurrent)) {
          return { ok: false, error: { code: "authority_unavailable" } };
        }
        if (launcher === null) {
          return { ok: false, error: { code: "launch_refused", refusal: { code: "isolation_unavailable" } } };
        }
        if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0 || lifetimeMs > 2_147_483_647) {
          return { ok: false, error: { code: "launch_refused", refusal: { code: "invalid_request" } } };
        }
        const launched = await launcher.launch({
          moduleDirectory, command: transport.command, args: transport.args,
          capabilities: [capability], lifetimeMs, signal,
        });
        return launched.ok ? launched : { ok: false, error: { code: "launch_refused", refusal: launched.refusal } };
      },
    }, (state) => new IndependentMcpTool(state), acceptResult);
  }
}
