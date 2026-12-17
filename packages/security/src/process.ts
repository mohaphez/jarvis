import { spawn } from "node:child_process";

/**
 * One short helper run: an absolute executable, an argument vector (never a shell), an explicit
 * environment and optional standard input. Used for the Secret Service tool and the isolation
 * probe. Standard error is discarded so tool messages never reach logs.
 */
export interface HelperRun {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Written to standard input, which is then closed. Secrets travel only this way. */
  readonly input?: Buffer;
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export type HelperOutcome =
  | { readonly kind: "exited"; readonly code: number; readonly stdout: Buffer }
  | { readonly kind: "failed"; readonly reason: "spawn_failed" | "timeout" | "aborted" | "output_too_large" | "signaled" };

/**
 * Run a helper to completion with bounded output and time. The helper runs in its own process
 * group, which is killed on timeout, abort or oversized output. Settles exactly once, after the
 * process has closed its streams.
 */
export function runHelper(run: HelperRun): Promise<HelperOutcome> {
  if (run.signal.aborted) {
    return Promise.resolve({ kind: "failed", reason: "aborted" });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: "timeout" | "aborted" | "output_too_large" | undefined;
    let settled = false;

    const child = spawn(run.command, run.args, {
      env: run.env,
      shell: false,
      detached: true,
      stdio: [run.input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      windowsHide: true,
    });

    const kill = (reason: NonNullable<typeof failure>): void => {
      failure ??= reason;
      killGroup(child.pid);
    };
    const onAbort = (): void => {
      kill("aborted");
    };
    const timer = setTimeout(() => {
      kill("timeout");
    }, run.timeoutMs);
    run.signal.addEventListener("abort", onAbort, { once: true });

    const finish = (outcome: HelperOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      run.signal.removeEventListener("abort", onAbort);
      if (outcome.kind !== "exited") {
        wipe(chunks);
      }
      resolve(outcome);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (failure !== undefined) {
        chunk.fill(0);
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
      if (size > run.maxOutputBytes) {
        kill("output_too_large");
      }
    });
    child.stdin?.on("error", () => undefined);
    if (run.input !== undefined) {
      child.stdin?.end(run.input);
    }
    child.once("error", () => {
      killGroup(child.pid);
      finish({ kind: "failed", reason: "spawn_failed" });
    });
    child.once("close", (code, signal) => {
      if (failure !== undefined) {
        finish({ kind: "failed", reason: failure });
      } else if (code === null) {
        finish({ kind: "failed", reason: signal === null ? "spawn_failed" : "signaled" });
      } else {
        const stdout = Buffer.concat(chunks, size);
        wipe(chunks);
        finish({ kind: "exited", code, stdout });
      }
    });
  });
}

/** SIGKILL a process group created with `detached: true`. Ignores an already-gone group. */
export function killGroup(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

function wipe(chunks: Buffer[]): void {
  for (const chunk of chunks) {
    chunk.fill(0);
  }
  chunks.length = 0;
}
