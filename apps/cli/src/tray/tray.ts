import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, unlink, type FileHandle } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { isAbsolute, join, normalize } from "node:path";

import { hasControlCharacters } from "@jarvis/sdk";
import { locateControl, privateRuntimeDirectory, sendControl } from "@jarvis/security";

import type { CliPorts } from "../ports.js";
import { locateProfile } from "../profile-access.js";
import { CONTROL_VERSION, type SessionCommand } from "../contract.js";

const MAX_LINE = 4096;
const HELP = [
  "Jarvis tray and startup",
  "jarvis tray starts a disowned tray process with a same-user private IPC socket under $XDG_RUNTIME_DIR/jarvis.",
  "jarvis tray status|pause|resume|emergency-stop|quit controls the running tray over that private socket.",
  "Pause sends the existing owner command mute (closes microphone and ends conversation); resume sends unmute; emergency-stop sends shutdown. Nothing is sent without the existing control-socket checks.",
  "jarvis tray autostart on|off|status manages only $XDG_CONFIG_HOME/autostart/jarvis-tray.desktop (or ~/.config/autostart). Opt-in is explicit and reversible; no system service is installed.",
].join("\n");

const TRAY_UI = String.raw`
imports.gi.versions.Gtk = '3.0';
const { Gtk, GLib, Gio, GioUnix } = imports.gi;
Gtk.init(null);
const loop = new GLib.MainLoop(null, false);
const icon = new Gtk.StatusIcon();
icon.set_title('Jarvis');
icon.set_tooltip_text('Jarvis tray: idle');
try { icon.set_from_icon_name('audio-input-microphone'); } catch (_) { icon.set_from_icon_name('dialog-information'); }
const menu = new Gtk.Menu();
function add(label, action) {
    const item = new Gtk.MenuItem({ label });
    item.connect('activate', () => { print(action); });
    menu.append(item);
}
add('Pause Jarvis (mute)', 'pause');
add('Resume Jarvis (unmute)', 'resume');
add('Status', 'status');
add('Emergency stop Jarvis', 'emergency-stop');
add('Quit tray', 'quit');
menu.show_all();
icon.connect('popup-menu', (_icon, button, time) => { menu.popup(null, null, icon, button, time); });
icon.connect('activate', () => { print('status'); });
icon.set_visible(true);
print('ready');
const input = new Gio.DataInputStream({ base_stream: new GioUnix.InputStream({ fd: 0, close_fd: false }) });
function readNext() {
    input.read_line_async(GLib.PRIORITY_DEFAULT, null, (source, result) => {
        try {
            const line = source.read_line_finish_utf8(result)[0];
            if (line === null) { loop.quit(); return; }
            if (line.startsWith('tooltip:')) icon.set_tooltip_text(line.slice(8));
        } catch (_) { loop.quit(); return; }
        readNext();
    });
}
readNext();
loop.run();
`;

interface TrayResponse {
  readonly ok: boolean;
  readonly message: string;
  readonly detail?: string;
}

export async function trayCommand(ports: CliPorts, args: readonly string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "help" || args[0] === "--help" || args[0] === "-h")) {
    for (const line of HELP.split("\n")) ports.stdout.line(line);
    return 0;
  }
  if (args.length === 0) return runTray(ports);
  if (args[0] === "autostart") return autostart(ports, args.slice(1));
  if (args.length === 1 && ["status", "pause", "resume", "emergency-stop", "quit"].includes(args[0] ?? "")) {
    const response = await trayRequest(ports.environment, args[0] ?? "status");
    if (!response.ok) { ports.stderr.line(response.message); return response.message.includes("not running") ? 3 : 1; }
    ports.stdout.line(response.message);
    return 0;
  }
  ports.stderr.line("Usage: jarvis tray [status|pause|resume|emergency-stop|quit|autostart on|off|status|help]");
  return 2;
}

async function trayPaths(environment: Readonly<Record<string, string | undefined>>): Promise<{ socket: string; profile: string } | string> {
  const runtime = await privateRuntimeDirectory(environment);
  if (!runtime.ok) return "Tray needs a private XDG_RUNTIME_DIR owned by this user.";
  const location = await locateProfile(environment);
  if (!location.ok) return location.message;
  const socket = join(runtime.path, "tray.sock");
  if (Buffer.byteLength(socket) > 107) return "Tray socket path is too long for a Unix socket.";
  return { socket, profile: location.file };
}

async function runTray(ports: CliPorts): Promise<number> {
  const paths = await trayPaths(ports.environment);
  if (typeof paths === "string") { ports.stderr.line(paths); return 1; }
  if ((ports.environment["DISPLAY"] ?? "").length === 0) {
    ports.stderr.line("Tray needs an X11 DISPLAY for its status icon. No implicit Wayland tray is offered.");
    return 1;
  }
  const existing = await lstat(paths.socket).catch(() => undefined);
  if (existing !== undefined) {
    const probe = await sendTrayRaw(paths.socket, { version: 1, action: "status" });
    if (probe !== null) { ports.stderr.line("A Jarvis tray is already running for this user."); return 1; }
    if (!existing.isSocket()) { ports.stderr.line("Tray IPC path exists and is not a private socket."); return 1; }
    await unlink(paths.socket).catch(() => undefined);
  }
  let child: ChildProcess | undefined;
  let server: Server | undefined;
  let closing = false;
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    try { child?.kill("SIGTERM"); } catch { /* already exited */ }
    child = undefined;
    if (server !== undefined) {
      server.close();
      server = undefined;
    }
    void unlink(paths.socket).catch(() => undefined).finally(() => { resolveClosed(); });
  };
  const onSignal = (): void => { shutdown(); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    server = createServer((connection) => {
      let buffer = "";
      let handled = false;
      connection.setTimeout(5_000, () => connection.destroy());
      connection.on("data", (chunk: Buffer) => {
        if (handled) return;
        buffer += chunk.toString("utf8");
        if (Buffer.byteLength(buffer) > MAX_LINE) { connection.destroy(); return; }
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        handled = true;
        const line = buffer.slice(0, newline);
        void handleIpc(ports.environment, paths.profile, line, child, shutdown).then((response) => {
          if (!connection.destroyed) connection.end(`${JSON.stringify(response)}\n`);
        }, () => {
          if (!connection.destroyed) connection.end(`${JSON.stringify({ ok: false, message: "Tray request failed safely." })}\n`);
        });
      });
      connection.on("error", () => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      server?.once("error", reject);
      server?.listen(paths.socket, () => { resolve(); });
    });
    const socketStats = await lstat(paths.socket);
    if (!socketStats.isSocket()) throw new Error("socket");
    await chmod(paths.socket, 0o600);
    const env = trayChildEnvironment(ports.environment);
    child = spawn("/usr/bin/gjs", ["-c", TRAY_UI], { env, shell: false, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        const action = line.trim();
        if (action === "" || action === "ready") continue;
        if (["status", "pause", "resume", "emergency-stop", "quit"].includes(action)) {
          void handleIpc(ports.environment, paths.profile, JSON.stringify({ version: 1, action }), child, shutdown);
        }
      }
    });
    child.once("exit", () => {
      if (!closing) {
        ports.stderr.line("Tray status icon stopped. Private IPC is closing.");
        shutdown();
      }
    });
    child.once("error", () => {
      if (!closing) {
        ports.stderr.line("Tray status icon could not start.");
        shutdown();
      }
    });
    ports.stdout.line("Jarvis tray running. Private IPC controls pause, resume, status, emergency-stop and quit.");
    await closed;
    return 0;
  } catch {
    ports.stderr.line("Jarvis tray could not start its private IPC or status icon. Nothing was left running.");
    shutdown();
    await closed;
    return 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

function trayChildEnvironment(environment: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const keys = ["DISPLAY", "XAUTHORITY", "HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "XDG_CONFIG_DIRS", "XDG_DATA_DIRS", "DBUS_SESSION_BUS_ADDRESS"] as const;
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", GDK_BACKEND: "x11" };
  for (const key of keys) {
    const value = environment[key];
    if (typeof value === "string" && value.length > 0 && value.length <= 1024 && !hasControlCharacters(value)) env[key] = value;
  }
  return env;
}

async function handleIpc(environment: Readonly<Record<string, string | undefined>>, profile: string, line: string, child: ChildProcess | undefined, shutdown: () => void): Promise<TrayResponse> {
  let request: unknown;
  try { request = JSON.parse(line); } catch { return { ok: false, message: "Malformed tray request." }; }
  if (typeof request !== "object" || request === null || Array.isArray(request)) return { ok: false, message: "Malformed tray request." };
  const record = request as Record<string, unknown>;
  if (record["version"] !== 1 || typeof record["action"] !== "string" || !["status", "pause", "resume", "emergency-stop", "quit"].includes(record["action"]) ||
      Object.keys(record).length !== 2) return { ok: false, message: "Unsupported tray request." };
  const action = record["action"];
  if (action === "status") {
    const response = await sendOwnerCommand(environment, profile, "status");
    const message = response.ok ? `Tray running. ${response.message}` : `Tray running. Jarvis owner: ${response.message}`;
    child?.stdin?.write(`tooltip:${message.slice(0, 120)}\n`);
    return { ok: true, message };
  }
  if (action === "quit") {
    setImmediate(shutdown);
    return { ok: true, message: "Tray stopping. Private IPC will close and no further control commands are sent." };
  }
  const command: SessionCommand = action === "pause" ? "mute" : action === "resume" ? "unmute" : "shutdown";
  const response = await sendOwnerCommand(environment, profile, command);
  return response.ok
    ? { ok: true, message: action === "pause" ? "Pause sent: running Jarvis mute closes the microphone and ends any conversation." : action === "resume" ? "Resume sent: running Jarvis unmute restores readiness without starting a conversation." : "Emergency stop sent: running Jarvis is shutting down." }
    : { ok: false, message: `Jarvis owner did not accept ${action}: ${response.message}` };
}

async function sendOwnerCommand(environment: Readonly<Record<string, string | undefined>>, profile: string, command: SessionCommand): Promise<{ readonly ok: boolean; readonly message: string }> {
  const location = await locateProfile(environment);
  if (!location.ok || location.file !== profile) return { ok: false, message: "Jarvis is not running for this profile." };
  const where = await locateControl(location.runtime, location.file);
  if (!where.ok) return { ok: false, message: where.error.code === "not_running" ? "Jarvis is not running." : `Control unavailable (${where.error.code}).` };
  const call = await sendControl(where.path, { version: CONTROL_VERSION, command }, AbortSignal.timeout(10_000));
  if (!call.ok) return { ok: false, message: call.error.code === "not_running" ? "Jarvis is not running." : `Control failed (${call.error.code}).` };
  if (!call.response.ok) return { ok: false, message: `Jarvis refused (${call.response.code}).` };
  return { ok: true, message: `Jarvis accepted ${command}.` };
}

async function trayRequest(environment: Readonly<Record<string, string | undefined>>, action: string): Promise<TrayResponse> {
  const paths = await trayPaths(environment);
  if (typeof paths === "string") return { ok: false, message: paths };
  const response = await sendTrayRaw(paths.socket, { version: 1, action });
  if (response === null) return { ok: false, message: "Jarvis tray is not running for this user." };
  const ok = response["ok"] === true;
  const message = typeof response["message"] === "string" && response["message"].length <= 300 ? response["message"] : "Tray request returned no usable response.";
  return { ok, message };
}

function sendTrayRaw(socket: string, request: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (value: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolve(value);
    };
    const client = connect(socket);
    const timer = setTimeout(() => { finish(null); }, 2_000);
    timer.unref();
    client.once("error", () => { finish(null); });
    client.once("connect", () => { client.write(`${JSON.stringify(request)}\n`); });
    client.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer) > MAX_LINE) { finish(null); return; }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const parsed: unknown = JSON.parse(buffer.slice(0, newline));
        finish(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null);
      } catch { finish(null); }
    });
    client.once("close", () => { finish(null); });
  });
}

const AUTOSTART_MARKER = "X-Jarvis-Managed-Tray=1";
const MAX_AUTOSTART_BYTES = 16 * 1024;

type AutostartEntry =
  | { readonly kind: "absent" }
  | { readonly kind: "owned"; readonly content: string }
  | { readonly kind: "foreign"; readonly reason: string };

async function autostart(ports: CliPorts, args: readonly string[]): Promise<number> {
  if (args.length !== 1 || !["on", "off", "status"].includes(args[0] ?? "")) {
    ports.stderr.line("Usage: jarvis tray autostart on|off|status");
    return 2;
  }
  const configHome = ports.environment["XDG_CONFIG_HOME"];
  const home = ports.environment["HOME"];
  const rawBase = configHome !== undefined && configHome.length > 0 ? configHome : home !== undefined && home.length > 0 ? join(home, ".config") : undefined;
  if (rawBase === undefined || !isAbsolute(rawBase) || normalize(rawBase) !== rawBase || rawBase === "/" || hasControlCharacters(rawBase)) {
    ports.stderr.line("Autostart needs a normalized absolute XDG_CONFIG_HOME or HOME.");
    return 1;
  }
  const directory = join(rawBase, "autostart");
  const file = join(directory, "jarvis-tray.desktop");
  const action = args[0];
  const existing = await inspectAutostartEntry(file);
  if (action === "status") {
    if (existing.kind === "absent") { ports.stdout.line("Tray autostart is off (no desktop entry)."); return 0; }
    if (existing.kind === "owned") { ports.stdout.line(`Tray autostart is on: ${file}`); return 0; }
    ports.stderr.line(`Tray autostart entry at ${file} is not a managed Jarvis entry (${existing.reason}); it was left unchanged.`);
    return 1;
  }
  if (action === "off") {
    if (existing.kind === "absent") { ports.stdout.line("Tray autostart is off. No desktop entry was present; nothing changed."); return 0; }
    if (existing.kind === "foreign") {
      ports.stderr.line(`Refused: ${file} is not a managed Jarvis autostart entry (${existing.reason}). It was left intact.`);
      return 1;
    }
    try { await unlink(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { ports.stderr.line("Tray autostart entry could not be removed."); return 1; }
    }
    await syncDirectory(directory);
    ports.stdout.line("Tray autostart is off. Only the managed desktop entry was removed; nothing else changed.");
    return 0;
  }
  if (existing.kind === "foreign") {
    ports.stderr.line(`Refused: ${file} already exists and is not a managed Jarvis autostart entry (${existing.reason}). It was left intact; move it yourself before enabling autostart.`);
    return 1;
  }
  const launcher = await stableInstalledLauncher();
  if (launcher === null) {
    ports.stderr.line("Tray autostart needs the stable installed Jarvis launcher (bin/jarvis). Run jarvis tray autostart from the installed Jarvis command.");
    return 1;
  }
  const content = autostartContent(launcher);
  if (existing.kind === "owned" && existing.content === content) {
    ports.stdout.line(`Tray autostart is already on for this XDG config only: ${file}. Nothing changed.`);
    return 0;
  }
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error("unsafe_directory");
    const temporary = join(directory, `.jarvis-tray.desktop.${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(content, "utf8"); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, file);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    await syncDirectory(directory);
  } catch { ports.stderr.line("Tray autostart entry could not be written. No unrelated file was changed."); return 1; }
  ports.stdout.line(`Tray autostart is on for this XDG config only: ${file}. It uses the stable installed launcher across upgrades. Turn it off with jarvis tray autostart off.`);
  return 0;
}

function autostartContent(launcher: string): string {
  const quote = (value: string): string => `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Jarvis Tray",
    "Comment=Private controls for Jarvis: pause, resume or emergency stop",
    `Exec=${quote(launcher)} tray`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    AUTOSTART_MARKER,
    "",
  ].join("\n");
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await handle.sync(); } finally { await handle.close(); }
  } catch { /* best effort after rename/unlink */ }
}

async function inspectAutostartEntry(file: string): Promise<AutostartEntry> {
  let stat;
  try { stat = await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "foreign", reason: "entry cannot be inspected" };
  }
  if (stat.isSymbolicLink()) return { kind: "foreign", reason: "symlink" };
  if (!stat.isFile()) return { kind: "foreign", reason: "not a regular file" };
  if (stat.size > MAX_AUTOSTART_BYTES) return { kind: "foreign", reason: "larger than the bounded entry size" };
  let handle: FileHandle | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return { kind: "foreign", reason: "entry changed while reading" };
    const buffer = Buffer.alloc(MAX_AUTOSTART_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const result = await handle.read(buffer, total, buffer.length - total, total);
      if (result.bytesRead === 0) break;
      total += result.bytesRead;
    }
    if (total > MAX_AUTOSTART_BYTES) return { kind: "foreign", reason: "larger than the bounded entry size" };
    const content = buffer.subarray(0, total).toString("utf8");
    if (!recognizedOwnedEntry(content)) return { kind: "foreign", reason: "missing managed Jarvis marker or required fields" };
    return { kind: "owned", content };
  } catch {
    return { kind: "foreign", reason: "entry cannot be read safely" };
  } finally { await handle?.close().catch(() => undefined); }
}

function recognizedOwnedEntry(content: string): boolean {
  const lines = content.split("\n");
  return lines[0] === "[Desktop Entry]" &&
    lines.includes("Type=Application") &&
    lines.includes("Name=Jarvis Tray") &&
    lines.includes("Terminal=false") &&
    lines.includes("X-GNOME-Autostart-enabled=true") &&
    lines.includes(AUTOSTART_MARKER) &&
    lines.some((line) => line.startsWith("Exec=") && line.endsWith(" tray") && line.length > 10);
}

/** Stable installed launcher path for this installation prefix; never a versioned runtime path. */
async function stableInstalledLauncher(): Promise<string | null> {
  const match = /^(.*)\/share\/jarvis\/versions\/[a-zA-Z0-9._-]+\/runtime\/node$/u.exec(process.execPath);
  if (match?.[1] === undefined) return null;
  const prefix = match[1];
  const launcher = join(prefix, "bin", "jarvis");
  try {
    const stat = await lstat(launcher);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o111) === 0) return null;
    const content = await readFile(launcher, "utf8");
    const root = join(prefix, "share", "jarvis");
    const quotedRoot = `'${root.replaceAll("'", "'\\''")}'`;
    const expected = `#!/bin/sh\nset -eu\nroot=${quotedRoot}\nIFS= read -r version < "$root/selection"\ncase "$version" in ''|*[!a-zA-Z0-9._-]*) echo 'Invalid Jarvis version selection.' >&2; exit 1;; esac\nrelease="$root/versions/$version"\nexec "$release/runtime/node" "$release/manage.mjs" launch "$@"\n`;
    return content === expected ? launcher : null;
  } catch { return null; }
}
