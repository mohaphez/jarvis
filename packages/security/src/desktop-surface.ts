import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { hasControlCharacters } from "@jarvis/sdk";

import { X11_HELPER } from "./desktop-surface/x11-helper.js";

export type DesktopSurfaceReason =
  | "ready"
  | "unsupported_platform"
  | "missing_display"
  | "wayland_unsupported"
  | "helper_failed"
  | "closed";

export interface DesktopSurfaceStatus {
  readonly available: boolean;
  readonly backend: "x11" | null;
  readonly reason: DesktopSurfaceReason;
}

export interface DesktopWindowInfo {
  readonly id: string;
  readonly title: string;
  readonly className: string;
  /** X11 _NET_WM_PID when the application provides it; never guessed. */
  readonly pid: number | null;
  readonly focused: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DesktopWindowTarget {
  readonly id: string;
  readonly title: string;
  readonly className: string;
}

export type DesktopSurfaceAction =
  | { readonly kind: "focus"; readonly target: DesktopWindowTarget }
  | { readonly kind: "click"; readonly target: DesktopWindowTarget; readonly x: number; readonly y: number }
  | { readonly kind: "type"; readonly target: DesktopWindowTarget; readonly text: string };

export type DesktopActionOutcome =
  | { readonly ok: true; readonly window: DesktopWindowInfo; readonly focused: boolean }
  | { readonly ok: false; readonly reason: "focus_drift" | "target_changed" | "window_missing" | "invalid_position" | "invalid_text" | "unsupported_character" | "helper_failed" };

/** One owner-curated, reviewed X11 application identity with fixed command and arguments. */
export interface AllowedDesktopApp {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly expectedTitle: string;
  readonly expectedClass: string;
}

/**
 * Fixed safe application identities. Owner configuration can select these ids only; it can
 * never supply an executable path, shell command or arbitrary arguments.
 */
export const CURATED_DESKTOP_APPS: readonly AllowedDesktopApp[] = Object.freeze([
  Object.freeze({
    id: "xmessage",
    label: "XMessage notice",
    command: "/usr/bin/xmessage",
    args: Object.freeze(["-title", "Jarvis XMessage", "Jarvis desktop session"]),
    expectedTitle: "Jarvis XMessage",
    expectedClass: "Xmessage",
  }),
]);

export function curatedDesktopApp(id: string): AllowedDesktopApp | undefined {
  return CURATED_DESKTOP_APPS.find((app) => app.id === id);
}

export function isCuratedDesktopApp(app: AllowedDesktopApp): boolean {
  const fixed = curatedDesktopApp(app.id);
  return fixed?.label === app.label && fixed.command === app.command &&
    fixed.expectedTitle === app.expectedTitle && fixed.expectedClass === app.expectedClass &&
    fixed.args.length === app.args.length && fixed.args.every((arg, index) => arg === app.args[index]);
}

export interface DesktopSurface {
  status(): DesktopSurfaceStatus;
  listWindows(signal: AbortSignal): Promise<readonly DesktopWindowInfo[]>;
  inspect(target: DesktopWindowTarget, signal: AbortSignal): Promise<DesktopWindowInfo>;
  act(action: DesktopSurfaceAction, signal: AbortSignal): Promise<DesktopActionOutcome>;
  openApp(app: AllowedDesktopApp, signal: AbortSignal): Promise<DesktopWindowInfo>;
  close(): Promise<void>;
}

const HELPER_TIMEOUT_MS = 3_000;
const MAX_HELPER_BYTES = 64 * 1024;
const DISPLAY = /^[A-Za-z0-9_.-]*:[0-9]+(?:\.[0-9]+)?$/u;

export type DesktopSurfaceErrorReason =
  | "helper_failed" | "display_unavailable" | "app_invalid" | "app_exited" | "app_timeout" | "closed"
  | "focus_drift" | "target_changed" | "window_missing" | "invalid_window" | "invalid_position"
  | "invalid_text" | "unsupported_character" | "query_failed" | "unsupported_action" | "invalid_request";

export class DesktopSurfaceError extends Error {
  readonly reason: DesktopSurfaceErrorReason;
  constructor(reason: DesktopSurfaceErrorReason) {
    super(reason);
    this.reason = reason;
  }
}

export function createX11DesktopSurface(environment: Readonly<Record<string, string | undefined>>): DesktopSurface {
  return new X11DesktopSurface(environment);
}

class X11DesktopSurface implements DesktopSurface {
  readonly #display: string | undefined;
  readonly #childEnv: Readonly<Record<string, string>>;
  #reason: DesktopSurfaceReason;
  readonly #children = new Set<ChildProcess>();
  #closed = false;

  constructor(environment: Readonly<Record<string, string | undefined>>) {
    const display = environment["DISPLAY"];
    if (process.platform !== "linux") this.#reason = "unsupported_platform";
    else if (display === undefined || display.length === 0) this.#reason = environment["WAYLAND_DISPLAY"] !== undefined ? "wayland_unsupported" : "missing_display";
    else if (display.length > 128 || !DISPLAY.test(display)) this.#reason = "missing_display";
    else {
      this.#display = display;
      this.#reason = "ready";
    }
    const allowed = ["PATH", "LANG", "LC_ALL", "XAUTHORITY", "HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
      "XDG_CONFIG_DIRS", "XDG_DATA_DIRS", "DBUS_SESSION_BUS_ADDRESS"] as const;
    const env: Record<string, string> = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", GDK_BACKEND: "x11" };
    for (const key of allowed) {
      const value = environment[key];
      if (typeof value === "string" && value.length > 0 && value.length <= 1024 && !hasControlCharacters(value)) env[key] = value;
    }
    if (this.#display !== undefined) env["DISPLAY"] = this.#display;
    this.#childEnv = Object.freeze(env);
  }

  status(): DesktopSurfaceStatus {
    if (this.#closed) return { available: false, backend: null, reason: "closed" };
    return { available: this.#reason === "ready", backend: this.#display === undefined ? null : "x11", reason: this.#reason };
  }

  async #helper(request: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (this.#closed) throw new DesktopSurfaceError("closed");
    if (this.#display === undefined || this.#reason !== "ready") throw new DesktopSurfaceError("display_unavailable");
    const child = spawn("/usr/bin/python3", ["-I", "-c", X11_HELPER], {
      env: this.#childEnv,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    try {
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let settled = false;
        let bytes = 0;
        const chunks: Buffer[] = [];
        const finish = (value: Record<string, unknown> | Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          if (value instanceof Error) reject(value);
          else resolve(value);
        };
        const onAbort = (): void => {
          child.kill("SIGTERM");
          finish(new DesktopSurfaceError(signal.aborted ? "closed" : "helper_failed"));
        };
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          finish(new DesktopSurfaceError("helper_failed"));
        }, HELPER_TIMEOUT_MS);
        timer.unref();
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        child.once("error", () => { finish(new DesktopSurfaceError("helper_failed")); });
        child.stdin.on("error", () => { finish(new DesktopSurfaceError("helper_failed")); });
        child.stdout.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_HELPER_BYTES) {
            child.kill("SIGTERM");
            finish(new DesktopSurfaceError("helper_failed"));
            return;
          }
          chunks.push(chunk);
        });
        child.stdout.once("end", () => {
          try {
            const text = Buffer.concat(chunks).toString("utf8").trim();
            const parsed: unknown = JSON.parse(text);
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("shape");
            finish(parsed as Record<string, unknown>);
          } catch {
            finish(new DesktopSurfaceError("helper_failed"));
          }
        });
        child.stdin.end(`${JSON.stringify({ version: 1, ...request })}\n`);
      });
      if (result["ok"] !== true) {
        const reason = typeof result["reason"] === "string" ? result["reason"] : "helper_failed";
        if (reason === "display_unavailable") {
          this.#reason = "helper_failed";
          throw new DesktopSurfaceError("display_unavailable");
        }
        if (reason === "helper_failed") throw new DesktopSurfaceError("helper_failed");
        if (["focus_drift", "target_changed", "window_missing", "invalid_window", "invalid_position", "invalid_text", "unsupported_character", "query_failed", "unsupported_action", "invalid_request"].includes(reason)) throw new DesktopSurfaceError(reason as DesktopSurfaceErrorReason);
        throw new DesktopSurfaceError("helper_failed");
      }
      return result;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
  }

  async listWindows(signal: AbortSignal): Promise<readonly DesktopWindowInfo[]> {
    const response = await this.#helper({ action: "list" }, signal);
    const raw = response["windows"];
    if (!Array.isArray(raw)) throw new DesktopSurfaceError("helper_failed");
    return raw.slice(0, 64).flatMap((item) => {
      const window = parseWindow(item);
      return window === null ? [] : [window];
    });
  }

  async inspect(target: DesktopWindowTarget, signal: AbortSignal): Promise<DesktopWindowInfo> {
    const response = await this.#helper({
      action: "inspect", windowId: target.id, expectedTitle: target.title, expectedClass: target.className,
    }, signal);
    const window = parseWindow(response["window"]);
    if (window === null) throw new DesktopSurfaceError("helper_failed");
    return window;
  }

  async act(action: DesktopSurfaceAction, signal: AbortSignal): Promise<DesktopActionOutcome> {
    const remote = action.kind === "click"
      ? { action: "click", windowId: action.target.id, expectedTitle: action.target.title, expectedClass: action.target.className, x: action.x, y: action.y }
      : action.kind === "type"
        ? { action: "type", windowId: action.target.id, expectedTitle: action.target.title, expectedClass: action.target.className, text: action.text }
        : { action: "focus", windowId: action.target.id, expectedTitle: action.target.title, expectedClass: action.target.className };
    try {
      const response = await this.#helper(remote, signal);
      const window = parseWindow(response["window"]);
      if (window === null) return { ok: false, reason: "helper_failed" };
      return { ok: true, window, focused: response["focused"] === true || window.focused };
    } catch (error) {
      if (error instanceof DesktopSurfaceError) {
        if (error.reason === "closed" || error.reason === "helper_failed" || error.reason === "display_unavailable") {
          return { ok: false, reason: "helper_failed" };
        }
        if (["focus_drift", "target_changed", "window_missing", "invalid_position", "invalid_text", "unsupported_character"].includes(error.reason)) {
          return { ok: false, reason: error.reason as Extract<DesktopActionOutcome, { ok: false }>["reason"] };
        }
      }
      throw error;
    }
  }

  async openApp(app: AllowedDesktopApp, signal: AbortSignal): Promise<DesktopWindowInfo> {
    if (this.#closed) throw new DesktopSurfaceError("closed");
    if (this.#display === undefined || this.#reason !== "ready") throw new DesktopSurfaceError("display_unavailable");
    if (!isCuratedDesktopApp(app)) throw new DesktopSurfaceError("app_invalid");
    try { await access(app.command, constants.X_OK); }
    catch { throw new DesktopSurfaceError("app_invalid"); }
    // Snapshot existing windows first: a preexisting matching-title window is never a launch result.
    const before = await this.listWindows(signal);
    const beforeIds = new Set(before.map((window) => window.id));
    const child = spawn(app.command, [...app.args], {
      env: this.#childEnv,
      shell: false, stdio: "ignore", windowsHide: true,
    });
    this.#children.add(child);
    const forget = (): void => { this.#children.delete(child); };
    child.once("exit", forget);
    child.once("error", forget);
    const deadline = Date.now() + 4_000;
    try {
      for (;;) {
        if (signal.aborted || this.status().reason === "closed") throw new DesktopSurfaceError("closed");
        if (child.exitCode !== null || child.signalCode !== null) throw new DesktopSurfaceError("app_exited");
        const windows = await this.listWindows(signal);
        const candidates = windows.filter((window) => !beforeIds.has(window.id) &&
          window.title === app.expectedTitle && window.className === app.expectedClass &&
          (window.pid === null || window.pid === child.pid));
        const bound = candidates.find((window) => window.pid === child.pid) ?? candidates[0];
        if (bound !== undefined) return bound;
        if (Date.now() >= deadline) throw new DesktopSurfaceError("app_timeout");
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
    } catch (error) {
      await stopOwnedChild(child);
      this.#children.delete(child);
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#closed = true;
    const children = [...this.#children];
    this.#children.clear();
    await Promise.all(children.map((child) => stopOwnedChild(child)));
  }
}

function parseWindow(value: unknown): DesktopWindowInfo | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { id, title, className, pid, focused, x, y, width, height } = record;
  if (typeof id !== "string" || !/^[0-9]{1,20}$/u.test(id) || typeof title !== "string" || title.length === 0 || title.length > 256 ||
      typeof className !== "string" || className.length > 128 || typeof focused !== "boolean" ||
      !(pid === null || (Number.isSafeInteger(pid) && (pid as number) > 0 && (pid as number) <= 0x7fffffff)) ||
      !Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height) ||
      (width as number) < 1 || (height as number) < 1 || (width as number) > 16384 || (height as number) > 16384 ||
      hasControlCharacters(title) || hasControlCharacters(className)) return null;
  return Object.freeze({ id, title, className, pid: pid as number | null, focused, x: x as number, y: y as number, width: width as number, height: height as number });
}

async function stopOwnedChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill("SIGTERM"); } catch { return; }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => { try { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); } catch { /* already gone */ } done(); }, 600);
    timer.unref();
    child.once("exit", done);
    child.once("error", done);
  });
}
