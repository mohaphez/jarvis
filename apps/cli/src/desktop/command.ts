import { hasControlCharacters } from "@jarvis/sdk";
import {
  createX11DesktopSurface,
  type DesktopSurface,
  type DesktopSurfaceAction,
  type DesktopWindowInfo,
  type DesktopWindowTarget,
} from "@jarvis/security";

import { menuLine, pickMenu } from "../menu-view.js";
import { trustedTerminal } from "../modules/actions.js";
import type { CliPorts } from "../ports.js";
import { locateProfile, whileOwned } from "../profile-access.js";
import { curatedDesktopChoices, enabledDesktopApps, parseDesktopApp, readDesktopConfig, writeDesktopConfig, type DesktopConfig } from "./config.js";
import type { ProfileLocation } from "../profile-access.js";
import { isAborted, waitForDesktopUnlock } from "./lock-wait.js";

const TIMEOUT = () => AbortSignal.timeout(120_000);

const HELP = [
  "Desktop actions (X11 only; no Wayland backend)",
  "jarvis desktop opens a private terminal session for one explicitly approved X11 window at a time.",
  "It waits boundedly for a verified unlocked desktop lock observer on this session and requires a private terminal. DISPLAY must name an X11 server.",
  "Actions are limited to listing titled windows, opening one owner-enabled curated app identity with fixed arguments, focusing, clicking and typing bounded ASCII text into the selected window.",
  "Focus, click and type use an explicit confirmation and controlled focus handoff, then recheck exact window identity and focus immediately before input. Focus drift, a lock change, withdrawal or emergency stop aborts without sending input.",
  "No screen capture, OCR, clipboard, shell command, arbitrary executable or arbitrary argument launcher is offered. A launch binds only a newly created window of that curated app.",
].join("\n");

interface SelectedWindow extends DesktopWindowTarget {
  readonly width: number;
  readonly height: number;
}

export async function desktopCommand(ports: CliPorts, args: readonly string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "help" || args[0] === "--help" || args[0] === "-h")) {
    for (const line of HELP.split("\n")) menuLine(ports, line);
    return 0;
  }
  if (args.length !== 0) {
    ports.stderr.line("jarvis desktop takes no arguments. Use jarvis desktop help.");
    return 2;
  }
  if (!trustedTerminal(ports) || !ports.stdout.privateTerminal) {
    ports.stderr.line("Desktop actions need a private terminal and verified local input. Open a local terminal and run jarvis desktop.");
    return 1;
  }
  const location = await locateProfile(ports.environment);
  if (!location.ok) { menuLine(ports, location.message); return 1; }
  const observer = ports.desktopLock?.();
  if (observer === undefined) {
    menuLine(ports, "Desktop actions need trusted desktop lock observation in this host. Nothing was opened or sent.");
    return 1;
  }
  const wait = await waitForDesktopUnlock(ports, observer);
  if (!wait.ok) {
    await observer.close().catch(() => undefined);
    if (wait.message !== undefined) menuLine(ports, wait.message);
    return 1;
  }
  const surface = createX11DesktopSurface(ports.environment);
  const status = surface.status();
  if (!status.available) {
    menuLine(ports, `Desktop actions unavailable (${status.reason}). X11 DISPLAY is required; Wayland is not implicitly supported. Nothing was opened or sent.`);
    await observer.close().catch(() => undefined);
    return 1;
  }
  const sessionAbort = new AbortController();
  let selected: SelectedWindow | undefined;
  let withdrawReason: string | undefined;
  const withdraw = (message: string): void => {
    if (withdrawReason !== undefined) return;
    withdrawReason = message;
    selected = undefined;
    sessionAbort.abort();
    void surface.close();
  };
  const unsubscribe = observer.subscribe((sample) => {
    if (!sample.available || sample.reason !== "unlocked") withdraw("Desktop locked or authority changed. Desktop session ended; no further input will be sent.");
  });
  const signal = (): AbortSignal => AbortSignal.any([TIMEOUT(), sessionAbort.signal]);
  try {
    for (;;) {
      if (isAborted(sessionAbort.signal)) break;
      let config: DesktopConfig;
      const loaded = await readDesktopConfig(location.file);
      if (!loaded.ok) {
        menuLine(ports, "Desktop allowed-app configuration is invalid; no app can be opened until it is corrected.");
        config = { version: 2, apps: [] };
      } else config = loaded.config;
      if (selected === undefined) {
        menuLine(ports, `Desktop actions | X11 ${ports.environment["DISPLAY"] ?? ""} | no approved window selected | ${String(config.apps.length)} curated app(s) enabled`);
        const choice = await pickMenu(ports, signal(), "Desktop actions", [
          { id: "list", label: "List and approve one window", help: "Choose one titled X11 window to scope every subsequent action in this visit." },
          { id: "open", label: "Open a curated allowed app", help: "Launch one owner-enabled fixed app identity and bind only its newly created window." },
          { id: "configure", label: "Configure curated allowed apps", help: "Enable or disable reviewed app identities; arbitrary commands and arguments are refused." },
          { id: "stop", label: "Emergency stop and exit", help: "Stop this desktop session and ask only app processes it started to stop." },
          { id: "exit", label: "Exit", help: "Leave this desktop session." },
        ]);
        if (isAborted(sessionAbort.signal)) break;
        if (choice === undefined || choice === "exit") break;
        if (choice === "stop") {
          withdraw("Emergency stop selected. Desktop session ended; no further input will be sent. Only app processes started by this session were asked to stop.");
          break;
        }
        if (choice === "list") selected = await chooseWindow(ports, surface, signal());
        else if (choice === "open") await openAllowed(ports, surface, config, location.file, signal());
        else if (choice === "configure") await configureApps(ports, location, config, signal());
        continue;
      }
      const current = selected;
      menuLine(ports, `Desktop actions | selected window: ${current.title} (${current.id})`);
      const choice = await pickMenu(ports, signal(), "Approved X11 window", [
        { id: "inspect", label: "Inspect selected window", help: "Read only its identity, geometry and focus state. No screen capture." },
        { id: "focus", label: "Focus selected window", help: "Raise and focus this exact window, then verify focus." },
        { id: "click", label: "Click in selected window", help: "Confirm this target, hand focus to it, then check identity and focus before one left click at relative x,y." },
        { id: "type", label: "Type into selected window", help: "Confirm this target, hand focus to it, then check identity and focus before typing bounded printable ASCII." },
        { id: "change", label: "Choose a different approved window", help: "Clear the current selection and approve one new window." },
        { id: "stop", label: "Emergency stop and exit", help: "Stop this desktop session and ask only app processes it started to stop." },
        { id: "back", label: "Exit", help: "Leave this desktop session." },
      ]);
      if (isAborted(sessionAbort.signal)) break;
      if (choice === undefined || choice === "back") break;
      if (choice === "stop") {
        withdraw("Emergency stop selected. Desktop session ended; no further input will be sent. Only app processes started by this session were asked to stop.");
        break;
      }
      if (choice === "change") { selected = undefined; continue; }
      if (choice === "inspect") await inspectSelected(ports, surface, current, signal(), sessionAbort.signal);
      else if (choice === "focus") await focusSelected(ports, surface, current, signal(), sessionAbort.signal);
      else if (choice === "click") await clickSelected(ports, surface, current, signal(), sessionAbort.signal);
      else if (choice === "type") await typeSelected(ports, surface, current, signal(), sessionAbort.signal);
    }
  } finally {
    unsubscribe();
    await surface.close();
    await observer.close().catch(() => undefined);
    if (withdrawReason !== undefined) menuLine(ports, withdrawReason);
    else menuLine(ports, "Desktop session ended. No further input will be sent. Only app processes started by this session were asked to stop.");
  }
  return 0;
}

async function chooseWindow(ports: CliPorts, surface: DesktopSurface, signal: AbortSignal): Promise<SelectedWindow | undefined> {
  let windows: readonly DesktopWindowInfo[];
  try { windows = await surface.listWindows(signal); }
  catch { menuLine(ports, "Window listing failed. Nothing was selected."); return undefined; }
  if (windows.length === 0) { menuLine(ports, "No titled X11 windows are available. Nothing was selected."); return undefined; }
  const shown = windows.slice(0, 8);
  if (windows.length > shown.length) menuLine(ports, `Showing ${String(shown.length)} of ${String(windows.length)} windows; close or minimize others to narrow the list.`);
  const choice = await pickMenu(ports, signal, "Choose one window to approve", [
    ...shown.map((window) => ({ id: window.id, label: `${window.title} · ${window.className || "unknown class"} · ${window.id}`, help: `Position ${String(window.x)},${String(window.y)} size ${String(window.width)}x${String(window.height)}` })),
    { id: "back", label: "Back", help: "Select nothing." },
  ]);
  const window = shown.find((candidate) => candidate.id === choice);
  if (window === undefined) return undefined;
  const confirm = await pickMenu(ports, signal, `Approve this single window? Title: ${window.title} · Class: ${window.className || "unknown"} · ID: ${window.id} · Size: ${String(window.width)}x${String(window.height)}. All actions in this visit are limited to this exact identity; focus drift or lock aborts.`, [
    { id: "back", label: "Cancel", help: "Approve no window." },
    { id: "approve", label: "Approve this exact window", help: "Only this window id and title/class are in scope." },
  ]);
  if (confirm !== "approve") return undefined;
  menuLine(ports, `Approved window ${window.title} (${window.id}).`);
  return { id: window.id, title: window.title, className: window.className, width: window.width, height: window.height };
}

async function openAllowed(ports: CliPorts, surface: DesktopSurface, config: DesktopConfig, profile: string, signal: AbortSignal): Promise<void> {
  const apps = enabledDesktopApps(config);
  if (apps.length === 0) {
    menuLine(ports, "No curated allowed apps are enabled. Use Configure curated allowed apps first; arbitrary commands and arguments are refused.");
    return;
  }
  const shown = apps.slice(0, 8);
  const choice = await pickMenu(ports, signal, "Choose a curated allowed app to open", [
    ...shown.map((app) => ({ id: app.id, label: `${app.label} (${app.id})`, help: `Fixed command ${app.command}; expected window title ${app.expectedTitle}` })),
    { id: "back", label: "Back", help: "Open nothing." },
  ]);
  const app = shown.find((candidate) => candidate.id === choice);
  if (app === undefined) return;
  const confirm = await pickMenu(ports, signal, `Launch curated allowed app ${app.label} (${app.id})? Fixed command: ${app.command} ${app.args.join(" ")}. Expected new window title: ${app.expectedTitle}, class: ${app.expectedClass}. A preexisting matching window is never bound.`, [
    { id: "back", label: "Cancel", help: "Launch nothing." },
    { id: "open", label: "Launch this curated app", help: "The app stays open until this desktop session ends or emergency stop." },
  ]);
  if (confirm !== "open" || isAborted(signal)) return;
  try {
    const window = await surface.openApp({
      id: app.id, label: app.label, command: app.command, args: [...app.args],
      expectedTitle: app.expectedTitle, expectedClass: app.expectedClass,
    }, signal);
    menuLine(ports, `Opened curated app ${app.label}: new window ${window.id} “${window.title}”. Use List and approve one window to select it.`);
  } catch {
    const configCheck = await readDesktopConfig(profile);
    menuLine(ports, configCheck.ok
      ? "The curated app did not create its own new expected window. No preexisting window was bound and nothing is retried."
      : "The curated app did not open; its configuration changed.");
  }
}

async function inspectSelected(ports: CliPorts, surface: DesktopSurface, target: DesktopWindowTarget, signal: AbortSignal, session: AbortSignal): Promise<void> {
  try {
    const window = await surface.inspect(target, signal);
    if (isAborted(session)) return;
    menuLine(ports, `Window ${window.id} “${window.title}” class ${window.className || "unknown"} at ${String(window.x)},${String(window.y)} size ${String(window.width)}x${String(window.height)}; focused: ${window.focused ? "yes" : "no"}.`);
  } catch { if (!isAborted(session)) menuLine(ports, "The selected window is missing or changed. No action was taken; choose a fresh window."); }
}

/** Explicit target confirmation before any focus handoff or input into an approved window. */
async function confirmTargetAction(ports: CliPorts, target: DesktopWindowTarget, action: string, signal: AbortSignal): Promise<boolean> {
  const choice = await pickMenu(ports, signal, `Confirm ${action} for this exact window? Title: ${target.title} · Class: ${target.className || "unknown"} · ID: ${target.id}. Focus will be handed from this terminal to that window; identity and focus are rechecked before input.`, [
    { id: "back", label: "Cancel", help: "Send nothing and keep focus in this terminal." },
    { id: "confirm", label: `Hand off focus and ${action}`, help: "Raises and focuses only this approved window, then rechecks identity and focus." },
  ]);
  return choice === "confirm" && !isAborted(signal);
}

async function handoffFocus(ports: CliPorts, surface: DesktopSurface, target: DesktopWindowTarget, signal: AbortSignal, session: AbortSignal): Promise<boolean> {
  const outcome = await surface.act({ kind: "focus", target }, signal);
  if (isAborted(session)) return false;
  if (!outcome.ok) { reportActionFailure(ports, outcome.reason); return false; }
  const after = outcome.window;
  if (!outcome.focused || after.id !== target.id || after.title !== target.title || after.className !== target.className) {
    menuLine(ports, "Focus could not be verified on the approved window; no input was sent. Focus the selected window again and retry, or choose another window.");
    return false;
  }
  return true;
}

async function focusSelected(ports: CliPorts, surface: DesktopSurface, target: DesktopWindowTarget, signal: AbortSignal, session: AbortSignal): Promise<void> {
  if (!(await handoffFocus(ports, surface, target, signal, session))) return;
  try {
    const after = await surface.inspect(target, signal);
    if (isAborted(session)) return;
    menuLine(ports, after.focused ? `Focused ${after.title} (${after.id}).` : `Focus was not verified for ${after.title}; no further input was sent.`);
  } catch { if (!isAborted(session)) menuLine(ports, "The selected window changed after focus. No further input was sent; choose a fresh window."); }
}

async function clickSelected(ports: CliPorts, surface: DesktopSurface, target: DesktopWindowTarget, signal: AbortSignal, session: AbortSignal): Promise<void> {
  const x = await readInteger(ports, "Relative x position inside the selected window: ", signal);
  if (x === undefined || isAborted(signal)) return;
  const y = await readInteger(ports, "Relative y position inside the selected window: ", signal);
  if (y === undefined || isAborted(signal)) return;
  if (!(await confirmTargetAction(ports, target, `click at ${String(x)},${String(y)}`, signal)) || isAborted(signal)) return;
  if (!(await handoffFocus(ports, surface, target, signal, session))) return;
  const action: DesktopSurfaceAction = { kind: "click", target, x, y };
  const outcome = await surface.act(action, signal);
  if (isAborted(session)) return;
  if (!outcome.ok) { reportActionFailure(ports, outcome.reason); return; }
  try {
    const after = await surface.inspect(target, signal);
    if (isAborted(session)) return;
    if (after.title !== target.title || after.className !== target.className) throw new Error("changed");
    menuLine(ports, `Click sent to ${target.title} at ${String(x)},${String(y)}; window identity verified after click.`);
  } catch { if (!isAborted(session)) menuLine(ports, "The selected window changed around the click; no further input was sent; choose a fresh window."); }
}

async function typeSelected(ports: CliPorts, surface: DesktopSurface, target: DesktopWindowTarget, signal: AbortSignal, session: AbortSignal): Promise<void> {
  const text = await readLine(ports, "Text to type (printable ASCII, 1-200 characters; not echoed): ", 200, signal);
  if (text === undefined || isAborted(signal)) return;
  if (!(await confirmTargetAction(ports, target, `type ${String(text.length)} character(s)`, signal)) || isAborted(signal)) return;
  if (!(await handoffFocus(ports, surface, target, signal, session))) return;
  const outcome = await surface.act({ kind: "type", target, text }, signal);
  if (isAborted(session)) return;
  if (!outcome.ok) { reportActionFailure(ports, outcome.reason); return; }
  try {
    const after = await surface.inspect(target, signal);
    if (isAborted(session)) return;
    if (after.title !== target.title || after.className !== target.className) throw new Error("changed");
    menuLine(ports, `Typed ${String(text.length)} character(s) into ${target.title}; window identity verified after typing.`);
  } catch { if (!isAborted(session)) menuLine(ports, "The selected window changed around typing; no further input was sent; choose a fresh window."); }
}

function reportActionFailure(ports: CliPorts, reason: string): void {
  if (reason === "focus_drift") menuLine(ports, "Focus changed; no input was sent. Focus the selected window again and retry, or choose another window.");
  else if (reason === "target_changed" || reason === "window_missing") menuLine(ports, "The selected window changed or disappeared; no input was sent. Choose a fresh window.");
  else if (reason === "invalid_position") menuLine(ports, "Position refused: use integers inside the selected window.");
  else if (reason === "invalid_text" || reason === "unsupported_character") menuLine(ports, "Text refused: only printable ASCII up to 200 characters is supported.");
  else menuLine(ports, "Desktop action failed safely; nothing is retried.");
}

async function configureApps(ports: CliPorts, location: ProfileLocation, config: DesktopConfig, signal: AbortSignal): Promise<void> {
  let current = config;
  for (;;) {
    if (isAborted(signal)) return;
    const choice = await pickMenu(ports, signal, "Curated allowed desktop apps", [
      { id: "enable", label: "Enable a curated app", help: "Select one reviewed app identity with fixed command and arguments." },
      { id: "disable", label: "Disable an enabled app", help: "Remove one curated identity from the enabled list." },
      { id: "back", label: "Back", help: "Keep the current list." },
    ]);
    if (isAborted(signal) || choice === undefined || choice === "back") return;
    if (choice === "enable") {
      const available = curatedDesktopChoices().filter((app) => !current.apps.some((entry) => entry.id === app.id)).slice(0, 8);
      if (available.length === 0) { menuLine(ports, "Every curated app identity is already enabled."); continue; }
      const id = await pickMenu(ports, signal, "Enable which curated app identity?", [
        ...available.map((app) => ({ id: app.id, label: `${app.label} (${app.id})`, help: `Fixed command ${app.command} ${app.args.join(" ")}; expected window ${app.expectedTitle}` })),
        { id: "back", label: "Back", help: "Change nothing." },
      ]);
      const app = available.find((candidate) => candidate.id === id);
      if (app === undefined || isAborted(signal)) continue;
      if (parseDesktopApp({ id: app.id }) === null) { menuLine(ports, "Curated app identity refused. Nothing changed."); continue; }
      const confirm = await pickMenu(ports, signal, `Save curated allowed app ${app.label} (${app.id})? Fixed command: ${app.command} ${app.args.join(" ")} · expected title: ${app.expectedTitle}, class: ${app.expectedClass}. No arbitrary executable or argument input is accepted.`, [
        { id: "back", label: "Cancel", help: "Do not save." },
        { id: "save", label: "Save curated app", help: "Saving only allows this fixed identity to be chosen; each launch is confirmed separately." },
      ]);
      if (confirm !== "save" || isAborted(signal)) continue;
      const next: DesktopConfig = { version: 2, apps: [...current.apps, { id: app.id }] };
      if (!(await writeOwned(location, next))) menuLine(ports, "Allowed app could not be saved. Nothing changed.");
      else { current = next; menuLine(ports, `Saved curated allowed app ${app.label}.`); }
    } else if (choice === "disable") {
      const shown = enabledDesktopApps(current).slice(0, 8);
      if (shown.length === 0) { menuLine(ports, "No curated allowed apps are enabled."); continue; }
      const id = await pickMenu(ports, signal, "Disable which curated allowed app?", [
        ...shown.map((app) => ({ id: app.id, label: `${app.label} (${app.id})`, help: app.expectedTitle })),
        { id: "back", label: "Back", help: "Keep all." },
      ]);
      const app = shown.find((candidate) => candidate.id === id);
      if (app === undefined || isAborted(signal)) continue;
      const confirm = await pickMenu(ports, signal, `Disable curated allowed app ${app.label} (${app.id})?`, [
        { id: "back", label: "Cancel", help: "Keep it." }, { id: "disable", label: "Disable", help: "Future visits cannot choose it." },
      ]);
      if (confirm !== "disable" || isAborted(signal)) continue;
      const next: DesktopConfig = { version: 2, apps: current.apps.filter((entry) => entry.id !== app.id) };
      if (!(await writeOwned(location, next))) menuLine(ports, "Allowed app could not be disabled. Nothing changed.");
      else { current = next; menuLine(ports, `Disabled curated allowed app ${app.label}.`); }
    }
  }
}

async function writeOwned(location: ProfileLocation, config: DesktopConfig): Promise<boolean> {
  const result = await whileOwned(location, async () => writeDesktopConfig(location.file, config));
  return result === true;
}

async function readInteger(ports: CliPorts, prompt: string, signal: AbortSignal): Promise<number | undefined> {
  const text = await readLine(ports, prompt, 5, signal);
  if (text === undefined || !/^-?[0-9]{1,4}$/u.test(text)) return undefined;
  return Number(text);
}

async function readLine(ports: CliPorts, prompt: string, maxBytes: number, signal: AbortSignal): Promise<string | undefined> {
  if (!(await ports.stdin().fresh()) || isAborted(signal)) return undefined;
  ports.stdout.write(prompt);
  const event = await ports.stdin().next(signal);
  ports.stdout.line();
  if (event.kind !== "line") return undefined;
  if (Buffer.byteLength(event.text, "utf8") > maxBytes || hasControlCharacters(event.text)) {
    menuLine(ports, "Input refused: too long or contained control characters. Nothing changed.");
    return undefined;
  }
  return event.text.trim();
}
