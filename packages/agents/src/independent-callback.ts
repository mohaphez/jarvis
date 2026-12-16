import { freezeReport, type IndependentLocalAdapter, type IndependentReport } from "./independent-job.js";

/** One issued call of a callback-style local lookup. Nothing here can select another job or profile. */
export interface IndependentCallbackCall {
  readonly inputs: Readonly<Record<string, string>>;
  readonly operationId: string;
  readonly resultBytes: number;
  /** Aborted when the runner ends this call: cancellation, expiry, lock, shutdown or settlement. */
  readonly signal: AbortSignal;
  /**
   * Settle this call once. Literal `true` only for the first report that names this exact
   * operation while the call is still open; a wrong operation, a later report or a report after
   * abort returns `false` and has no effect. The runner's existing validation applies: anything
   * malformed settles as a failed `invalid_result`, never as text.
   */
  readonly complete: (operationId: string, report: unknown) => boolean;
}

/**
 * A trusted, injected local lookup that answers later through a completion bound to the call it
 * was given, instead of returning a promise. Same rules as `IndependentLocalAdapter`: no module
 * code, shell, network or hosted model.
 */
export interface IndependentCallbackSource {
  readonly id: string;
  readonly version: string;
  readonly inputFields: readonly string[];
  begin(call: IndependentCallbackCall): void | Promise<void>;
}

const UNKNOWN: IndependentReport = Object.freeze({ status: "unknown" });

/**
 * Bridge a callback-style source to the runner's promise contract. Each call owns one completion
 * and one abort listener; both are released when the call settles or aborts, and the bridge keeps
 * no registry of calls, reports or text. Claim, expiry, deduplication and delivery stay with
 * `IndependentJobRunner`: a call that never completes expires there, unresolved.
 */
export function callbackAdapter(source: IndependentCallbackSource): IndependentLocalAdapter {
  if (typeof source.begin !== "function") {
    throw new TypeError("callbackAdapter needs a begin function");
  }
  const begin = source.begin.bind(source);
  return {
    id: source.id,
    version: source.version,
    inputFields: source.inputFields,
    run: (context) =>
      new Promise<IndependentReport>((resolve) => {
        const { signal, operationId, resultBytes } = context;
        let open = true;
        /** Ends the call once and detaches its abort listener; `false` when it already ended. */
        const end = (): boolean => {
          if (!open) {
            return false;
          }
          open = false;
          signal.removeEventListener("abort", finishUnknown);
          return true;
        };
        const finishUnknown = (): void => {
          if (end()) {
            resolve(UNKNOWN);
          }
        };
        if (signal.aborted) {
          finishUnknown();
          return;
        }
        signal.addEventListener("abort", finishUnknown, { once: true });
        const complete = (id: string, report: unknown): boolean => {
          if (id !== operationId || !end()) {
            return false;
          }
          resolve(freezeReport(report, resultBytes));
          return true;
        };
        try {
          const started = begin(Object.freeze({ inputs: context.inputs, operationId, resultBytes, signal, complete }));
          void Promise.resolve(started).catch(finishUnknown);
        } catch {
          finishUnknown();
        }
      }),
  };
}
