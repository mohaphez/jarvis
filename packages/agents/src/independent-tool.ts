import type { IndependentToolBinding } from "@jarvis/security";

import type { IndependentToolOutcome } from "../../security/dist/independent-tool.js";
import { CODE, type IndependentReport } from "./independent-job.js";

/**
 * The trusted host's executor-backed source for `IndependentJobRunner.open({ tool })`. `id` and
 * `version` are the short codes recorded with each job, as for a local adapter; `inputFields`
 * is the same fixed allowlist of string fields. The binding comes from
 * `ToolExecutor.bindIndependentTool` and fixes the tool, its implementation and limits.
 */
export interface IndependentToolSource {
  readonly id: string;
  readonly version: string;
  readonly inputFields: readonly string[];
  readonly binding: IndependentToolBinding;
}

/**
 * The executor's settled outcome as the runner's report. A result is inert data: its canonical
 * JSON text, still subject to the runner's own text validation and byte bound. A stale report
 * keeps the session tool job's codes.
 */
export function toolReport(outcome: IndependentToolOutcome): IndependentReport {
  switch (outcome.status) {
    case "succeeded":
      if (outcome.omitted !== undefined) {
        return { status: "failed", code: outcome.omitted === "too_large" ? "result_too_large" : "invalid_result" };
      }
      return { status: "succeeded", text: JSON.stringify(outcome.result) };
    case "failed":
      return { status: "failed", code: CODE.test(outcome.code) ? outcome.code : "failed" };
    case "unknown":
      return { status: "unknown" };
    case "stale":
      return { status: "failed", code: outcome.applied ? "stale_applied" : "stale" };
  }
}
