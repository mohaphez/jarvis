import type { ExecutionOutcome, ToolExecutor, ToolReference } from "@jarvis/security";

import type { JobContext, JobSpec, WorkReport } from "./jobs.js";

/**
 * Executes a proposed operation through the module's server. `McpHost` from `@jarvis/mcp`
 * implements it: `execute` hands the executor a private dispatcher, so there is no other
 * call path.
 */
export interface OperationHost {
  execute(operationId: string): Promise<ExecutionOutcome>;
}

/** The executor operations a tool job uses. `ToolExecutor` from `@jarvis/security`. */
export type JobExecutor = Pick<ToolExecutor, "delegate" | "propose" | "endJob" | "unresolved">;

/**
 * One MCP tool call as a job. Everything here comes from trusted local code except `tool`
 * and `argumentsText`, which come from the provider's structured call and are checked by the
 * executor against the registered tool and its schema.
 */
export interface ToolJobOptions {
  readonly executor: JobExecutor;
  readonly host: OperationHost;
  readonly tool: ToolReference;
  /** The call's arguments exactly as the provider delivered them: JSON text, never re-encoded. */
  readonly argumentsText: string;
  /**
   * A session grant issued through a trusted local interface. The job receives a delegated
   * grant that is no broader: same capability, bound to this session and job, expiring at the
   * job deadline. Nothing here creates a grant.
   */
  readonly parentGrant: string;
  /** Narrows a network grant's origins; omitted keeps the parent's. */
  readonly origins?: readonly string[];
}

/**
 * Build the job for one tool call. When it runs:
 *
 * 1. It ties `executor.endJob(session, job)` to the job signal, which aborts on every terminal
 *    path: success, failure, cancel, deadline, session end and runner close. That cancels the
 *    job's open operation and revokes its delegated grant.
 * 2. Refuses with `reconcile_required` while any operation of the same tool has an unknown
 *    outcome. The executor's own replay check compares a fingerprint that includes the job,
 *    and every job has a new identity, so without this a new job could resend the call.
 *    Unresolved summaries carry no arguments, so the whole tool waits for `reconcile`.
 * 3. Checks `context.isCurrent()`, then
 *    `executor.delegate(parentGrant, { job, expiresAt: deadlineAt })`.
 * 4. A separate operation ticket from `beginOperation`, handed to `executor.propose` with the
 *    raw arguments text, the session and the job. The executor owns that ticket from then on.
 * 5. `host.execute(operation.id)`. The executor rechecks, claims once and decides the outcome.
 *
 * The job never retries. An `unknown` outcome stays in `executor.unresolved()` and the executor
 * refuses the same call until `reconcile`. When the job ends while the call is in flight, the
 * job settles at once (`cancelled`, `expired` or `ended`); the executor records the call as
 * `unknown`, and that record, not the job outcome, is what the person reconciles.
 */
export function toolJob(options: ToolJobOptions): JobSpec {
  const { executor, host, tool, argumentsText, parentGrant, origins } = options;
  return {
    label: "tool_call",
    source: { kind: "tool", tool },
    work: async (context: JobContext): Promise<WorkReport> => {
      const { session, job, signal } = context;
      signal.addEventListener(
        "abort",
        () => {
          try {
            executor.endJob(session, job);
          } catch {
            // The executor contains its own failures; a listener must never throw.
          }
        },
        { once: true },
      );
      if (executor.unresolved().some((operation) => sameTool(operation.tool, tool))) {
        return { status: "failed", code: "reconcile_required" };
      }
      if (!context.isCurrent()) {
        return { status: "failed", code: "not_current" };
      }
      const delegated = executor.delegate(parentGrant, {
        job,
        expiresAt: context.deadlineAt,
        ...(origins === undefined ? {} : { origins }),
      });
      if (!delegated.ok) {
        return { status: "failed", code: `grant_${delegated.reason}` };
      }
      const ticket = context.beginOperation();
      if (ticket === undefined) {
        return { status: "failed", code: "no_work_ticket" };
      }
      const proposal = executor.propose({ tool, arguments: argumentsText, session, job, ticket });
      if (!proposal.ok) {
        return { status: "failed", code: proposal.reason };
      }
      context.progress({ stage: "dispatching" });
      return reportOf(await host.execute(proposal.operation.id));
    },
  };
}

function sameTool(a: ToolReference, b: ToolReference): boolean {
  return a.module === b.module && a.server === b.server && a.tool === b.tool;
}

function reportOf(outcome: ExecutionOutcome): WorkReport {
  switch (outcome.status) {
    case "succeeded":
      return {
        status: "succeeded",
        content: outcome.omitted === undefined ? { type: "data", value: outcome.result } : { type: "omitted", reason: outcome.omitted },
      };
    case "failed":
      return { status: "failed", code: outcome.code };
    case "unknown":
      return { status: "unknown" };
    case "stale":
      return { status: "failed", code: outcome.applied ? "stale_applied" : "stale" };
    case "denied":
      return { status: "failed", code: outcome.reason };
  }
}
