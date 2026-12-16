import { isProxy } from "node:util/types";

import { callbackAdapter } from "./independent-callback.js";
import { fields, INDEPENDENT_JOB_LIMITS, type IndependentLocalAdapter } from "./independent-job.js";

/**
 * What an offline worker double is given for one issued call: plain frozen data plus the call's
 * own signal. The identity is the runner's already selected adapter identity, captured once.
 */
export interface OfflineWorkItem {
  readonly worker: { readonly id: string; readonly version: string };
  readonly operationId: string;
  /** The approved inputs, exactly as the runner froze them. */
  readonly inputs: Readonly<Record<string, string>>;
  readonly resultBytes: number;
  /** Aborted when the runner ends the call: cancellation, expiry, lock, shutdown or settlement. */
  readonly signal: AbortSignal;
}

/**
 * The only reply shape: exactly these four own data fields. `report` is checked by the runner's
 * existing report validation; the envelope carries no permission, tool, worker or retry choice.
 */
export interface OfflineWorkerReply {
  readonly operationId: string;
  readonly adapter: string;
  readonly version: string;
  readonly report: unknown;
}

export const OFFLINE_WORKER_REPLY_FIELDS: readonly (keyof OfflineWorkerReply)[] =
  Object.freeze(["operationId", "adapter", "version", "report"]);

/**
 * A trusted in-process double that behaves like an external worker: it receives a work item and
 * answers later through the reply bound to that call. Not a process, socket, webhook or real
 * worker integration, and it holds no grant, database, CLI or host authority.
 */
export interface OfflineWorker {
  readonly id: string;
  readonly version: string;
  readonly inputFields: readonly string[];
  accept(item: OfflineWorkItem, reply: (envelope: OfflineWorkerReply) => boolean): void | Promise<void>;
}

/**
 * Adapt an offline worker double to the runner through `callbackAdapter`. Each issued call gets
 * one reply function. It returns `true` only for the first exact envelope naming this adapter,
 * version and operation while the call is open; anything else returns `false` and leaves the
 * call open, so a wrong or crossed reply never consumes it. A matching envelope with a malformed
 * report settles once as `failed`, `invalid_result`. Claim, expiry, deduplication and recovery
 * stay with `IndependentJobRunner`; this adapter keeps no registry, store or timer.
 */
export function offlineWorkerAdapter(worker: OfflineWorker): IndependentLocalAdapter {
  const { id, version, inputFields } = worker;
  const accept = worker.accept.bind(worker);
  if (typeof id !== "string" || typeof version !== "string" ||
      !Array.isArray(inputFields) || inputFields.length > INDEPENDENT_JOB_LIMITS.maxFields) {
    throw new TypeError("offlineWorkerAdapter needs id, version, inputFields and accept");
  }
  const identity = Object.freeze({ id, version });
  return Object.freeze(callbackAdapter({
    id, version, inputFields: Object.freeze(Array.from<string>(inputFields)),
    begin: ({ complete, operationId, inputs, resultBytes, signal }) => {
      const reply = (envelope: unknown): boolean => {
        if (signal.aborted || isProxy(envelope)) return false;
        const received = fields(envelope, OFFLINE_WORKER_REPLY_FIELDS);
        if (received?.["adapter"] !== id || received["version"] !== version || typeof received["operationId"] !== "string") return false;
        return complete(received["operationId"], received["report"]);
      };
      return accept(Object.freeze({ worker: identity, operationId, inputs, resultBytes, signal }), reply);
    },
  }));
}
