import type { IndependentToolSource } from "@jarvis/agents";
import type { IndependentProcessDiscovery, IndependentToolStarted } from "@jarvis/mcp";
import type { ModuleStore } from "@jarvis/modules";

import { openReviewedInstalledAdapter, type InstalledAdapterSourceResult } from "../adapters/installed.js";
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
  | Extract<InstalledAdapterSourceResult, { readonly ok: false }>;

/** No text or progress can satisfy this exact receipt for the actual immutable invocation. */
const acceptElapsed: NonNullable<IndependentProcessDiscovery["acceptResult"]> = (receipt) => {
  const args = receipt.arguments;
  const content = receipt.structuredContent;
  const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  return receipt.isError === false && isObject(args) && Object.keys(args).length === 1
    && typeof args["seconds"] === "string" && parseTimerSeconds(args["seconds"]) === args["seconds"]
    && isObject(content) && Object.keys(content).length === 2
    && content["status"] === "elapsed" && content["seconds"] === args["seconds"];
};

/** Explicit discovery only. Every returned binding belongs to a fresh, dedicated executor. */
export function openReviewedTimer(request: TimerSourceRequest): Promise<TimerSourceResult> {
  return openReviewedInstalledAdapter({
    ...request,
    pin: Object.freeze({
      module: REVIEWED_TIMER.id,
      version: REVIEWED_TIMER.version,
      sha256: REVIEWED_TIMER.sha256,
      capability: "timer",
      server: "timer",
      tool: REVIEWED_TIMER.tool,
      fingerprint: REVIEWED_TIMER.fingerprint,
    }),
    id: REVIEWED_TIMER.id,
    inputFields: ["seconds"],
    maxResultBytes: 1024,
    acceptResult: acceptElapsed,
  });
}
