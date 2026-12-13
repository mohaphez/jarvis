import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";

import { hasControlCharacters, isSafeModulePath, type RequestedCapability } from "@jarvis/sdk";

import { type LocalPathError, verifiedDirectory, verifiedFileBelow } from "./local-paths.js";
import { killGroup, runHelper } from "./process.js";

const BUBBLEWRAP = "/usr/bin/bwrap";
/** util-linux `setpriv`, used only to give bubblewrap a parent-death signal. */
const SETPRIV = "/usr/bin/setpriv";
const PARENT_DEATH = ["--pdeathsig", "KILL"] as const;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_ARGUMENTS = 16;
const MAX_ARGUMENT_BYTES = 256;
const MODULE_MOUNT = "/module";
const WORK_MOUNT = "/work";
/** Host system paths a module process may read. Nothing under /home, /etc (except below), /run or /var. */
const SYSTEM_ROOTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64"] as const;
const SYSTEM_FILES = ["/etc/ld.so.cache", "/etc/alternatives"] as const;
const SANDBOX_ENV = { PATH: "/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", LANG: "C.UTF-8" } as const;

export type LaunchRefusal =
  /** Bubblewrap is missing, untrusted, or user namespaces are unavailable. */
  | { readonly code: "isolation_unavailable" }
  /** The process would need network access, which cannot be restricted to declared origins. */
  | { readonly code: "network_restriction_unavailable" }
  | { readonly code: "invalid_request" }
  | { readonly code: "aborted" }
  | { readonly code: "unsafe_path"; readonly path: LocalPathError };

export type ProcessExit =
  | { readonly reason: "exited"; readonly code: number }
  | { readonly reason: "terminated" | "lifetime" | "signaled" | "spawn_failed" };

/**
 * A running module process. `stdin` and `stdout` are raw byte streams for the MCP client
 * (X1), which owns framing and output bounds. Standard error is discarded.
 */
export interface ModuleProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** Settles once, after the whole sandbox, descendants included, is gone. */
  readonly exited: Promise<ProcessExit>;
  /** Kill the sandbox and every descendant. Idempotent. */
  terminate(): void;
}

export type LaunchResult = { readonly ok: true; readonly process: ModuleProcess } | { readonly ok: false; readonly refusal: LaunchRefusal };

/**
 * One module MCP server process, from the manifest's stdio transport and the capabilities
 * granted to it.
 */
export interface ModuleLaunch {
  /** Absolute, normalized directory of the installed module; mounted read-only. */
  readonly moduleDirectory: string;
  /** Module-relative executable from the manifest. Never a shell command line. */
  readonly command: string;
  readonly args: readonly string[];
  /** Capabilities the module holds for this process. Network kinds are refused. */
  readonly capabilities: readonly RequestedCapability[];
  /** Optional absolute, owner-only job working directory, mounted read-write at /work. */
  readonly workDirectory?: string;
  /** The process is killed after this many milliseconds. */
  readonly lifetimeMs: number;
  /** Aborting kills the process. */
  readonly signal: AbortSignal;
}

/**
 * Starts module processes in a bubblewrap sandbox, or refuses.
 *
 * Every process gets new user, PID, network, IPC, UTS and cgroup namespaces, no capabilities,
 * no nested user namespaces, a new terminal session, an empty environment apart from a fixed
 * PATH, HOME, TMPDIR and LANG, a private /tmp, and read-only access to the module directory
 * and system libraries only. The user's home, runtime directory, D-Bus sockets, profile and
 * credentials are not mounted. There is no network interface besides loopback.
 *
 * Not enforced here: CPU, memory and process-count limits (no cgroup delegation is assumed)
 * and a system-call filter. Origin-restricted network access is not available, so a launch
 * whose capabilities need the network is refused rather than given the host network.
 */
export class ModuleLauncher {
  readonly #setpriv: string;
  readonly #bubblewrap: string;
  readonly #systemMounts: readonly string[];

  private constructor(setpriv: string, bubblewrap: string, systemMounts: readonly string[]) {
    this.#setpriv = setpriv;
    this.#bubblewrap = bubblewrap;
    this.#systemMounts = systemMounts;
  }

  /**
   * Check that bubblewrap and setpriv are installed as root-owned files nobody else can
   * modify, and that an isolated probe runs. Returns `null` when isolation is unavailable;
   * callers then refuse every module process.
   */
  static async detect(
    options: { readonly bubblewrap?: string; readonly setpriv?: string; readonly signal?: AbortSignal } = {},
  ): Promise<ModuleLauncher | null> {
    const bubblewrap = options.bubblewrap ?? BUBBLEWRAP;
    const setpriv = options.setpriv ?? SETPRIV;
    if (!(await isTrustedExecutable(bubblewrap)) || !(await isTrustedExecutable(setpriv))) {
      return null;
    }
    const launcher = new ModuleLauncher(setpriv, bubblewrap, await systemMounts());
    const probe = await runHelper({
      command: setpriv,
      args: launcher.#commandLine(null, null, ["/usr/bin/true"]),
      env: {},
      maxOutputBytes: 0,
      timeoutMs: PROBE_TIMEOUT_MS,
      signal: options.signal ?? new AbortController().signal,
    });
    return probe.kind === "exited" && probe.code === 0 ? launcher : null;
  }

  async launch(request: ModuleLaunch): Promise<LaunchResult> {
    if (request.signal.aborted) {
      return refuse({ code: "aborted" });
    }
    if (
      !isSafeModulePath(request.command) ||
      request.args.length > MAX_ARGUMENTS ||
      !request.args.every((arg) => typeof arg === "string" && Buffer.byteLength(arg) <= MAX_ARGUMENT_BYTES && !hasControlCharacters(arg)) ||
      !Number.isSafeInteger(request.lifetimeMs) ||
      request.lifetimeMs <= 0
    ) {
      return refuse({ code: "invalid_request" });
    }
    if (request.capabilities.some((capability) => capability.kind === "network" || capability.kind === "remote-effect")) {
      return refuse({ code: "network_restriction_unavailable" });
    }
    const moduleDirectory = await verifiedDirectory(request.moduleDirectory, "owned");
    if (!moduleDirectory.ok) {
      return refuse({ code: "unsafe_path", path: moduleDirectory.error });
    }
    const executable = await verifiedFileBelow(moduleDirectory.path, request.command);
    if (!executable.ok) {
      return refuse({ code: "unsafe_path", path: executable.error });
    }
    let workDirectory: string | null = null;
    if (request.workDirectory !== undefined) {
      const work = await verifiedDirectory(request.workDirectory, "private");
      if (!work.ok) {
        return refuse({ code: "unsafe_path", path: work.error });
      }
      workDirectory = work.path;
    }
    // Path checks awaited; the caller may have aborted meanwhile.
    if (isAborted(request.signal)) {
      return refuse({ code: "aborted" });
    }

    const child: ChildProcessByStdio<Writable, Readable, null> = spawn(
      this.#setpriv,
      this.#commandLine(moduleDirectory.path, workDirectory, [`${MODULE_MOUNT}/${request.command}`, ...request.args]),
      { env: {}, shell: false, detached: true, stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    return { ok: true, process: supervise(child, request) };
  }

  /**
   * `setpriv --pdeathsig KILL bwrap <isolation> -- <program>`: bubblewrap dies with the engine
   * process, and its sandbox dies with bubblewrap (--die-with-parent, PID namespace).
   */
  #commandLine(moduleDirectory: string | null, workDirectory: string | null, program: readonly string[]): string[] {
    const args = [
      ...PARENT_DEATH,
      this.#bubblewrap,
      "--unshare-all",
      // Required, not "try": --disable-userns needs a definite new user namespace.
      "--unshare-user",
      "--disable-userns",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--clearenv",
      "--hostname",
      "jarvis-module",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      ...this.#systemMounts,
    ];
    for (const [name, value] of Object.entries(SANDBOX_ENV)) {
      args.push("--setenv", name, value);
    }
    if (moduleDirectory !== null) {
      args.push("--ro-bind", moduleDirectory, MODULE_MOUNT);
    }
    if (workDirectory !== null) {
      args.push("--bind", workDirectory, WORK_MOUNT);
    }
    args.push("--chdir", workDirectory === null ? (moduleDirectory === null ? "/" : MODULE_MOUNT) : WORK_MOUNT, "--", ...program);
    return args;
  }
}

function supervise(child: ChildProcessByStdio<Writable, Readable, null>, request: ModuleLaunch): ModuleProcess {
  let ending: "terminated" | "lifetime" | undefined;
  const kill = (reason: "terminated" | "lifetime"): void => {
    ending ??= reason;
    killGroup(child.pid);
  };
  const onAbort = (): void => {
    kill("terminated");
  };
  const lifetime = setTimeout(() => {
    kill("lifetime");
  }, request.lifetimeMs);
  request.signal.addEventListener("abort", onAbort, { once: true });
  child.stdin.on("error", () => undefined);
  child.stdout.on("error", () => undefined);

  const exited = new Promise<ProcessExit>((resolve) => {
    let settled = false;
    const settle = (exit: ProcessExit): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(lifetime);
      request.signal.removeEventListener("abort", onAbort);
      // bubblewrap runs the module as PID 1's child in a new PID namespace with
      // --die-with-parent; killing the group ends the namespace and all descendants.
      killGroup(child.pid);
      resolve(exit);
    };
    child.once("error", () => {
      settle({ reason: "spawn_failed" });
    });
    child.once("close", (code, signal) => {
      if (ending !== undefined) {
        settle({ reason: ending });
      } else if (code !== null) {
        settle({ reason: "exited", code });
      } else {
        settle({ reason: signal === null ? "spawn_failed" : "signaled" });
      }
    });
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    exited,
    terminate: () => {
      kill("terminated");
    },
  };
}

/** Read-only system mounts mirroring the host layout: merged-/usr links stay links. */
async function systemMounts(): Promise<string[]> {
  const args: string[] = [];
  for (const root of SYSTEM_ROOTS) {
    const stats = await lstatOrNull(root);
    if (stats?.isSymbolicLink() === true) {
      args.push("--symlink", await readlink(root), root);
    } else if (stats?.isDirectory() === true) {
      args.push("--ro-bind", root, root);
    }
  }
  for (const file of SYSTEM_FILES) {
    args.push("--ro-bind-try", file, file);
  }
  return args;
}

async function isTrustedExecutable(path: string): Promise<boolean> {
  const stats = await lstatOrNull(path);
  return stats !== null && stats.isFile() && stats.uid === 0 && (stats.mode & 0o022) === 0 && (stats.mode & 0o111) !== 0;
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function refuse(refusal: LaunchRefusal): { ok: false; refusal: LaunchRefusal } {
  return { ok: false, refusal };
}
