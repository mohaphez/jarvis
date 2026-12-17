import { lstat } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";

import { type ArtifactPin, type InstalledModule, ModuleStore, readArtifact } from "@jarvis/modules";
import { checkEngineCompatibility, hasControlCharacters, isSemanticVersion } from "@jarvis/sdk";

import type { CliPorts } from "../ports.js";
import { confirmChange, trustedTerminal } from "./actions.js";
import { isSha256 } from "./input.js";
import { identity, moduleFailure, say } from "./view.js";

/** Caller holds the validated profile's ownership lock throughout this local setup. */
export async function offerStarterModules(ports: CliPorts, storePath: string, directory: string, pins: readonly ArtifactPin[]): Promise<void> {
  if (!trustedTerminal(ports) || !safePath(directory) || !safePath(storePath) || pins.length > 32) return;
  const sidecar = await lstat(directory).catch(() => undefined);
  if (sidecar === undefined) return;
  if (!sidecar.isDirectory() || sidecar.isSymbolicLink()) {
    say(ports, "Starter modules unavailable. Use jarvis modules help to review local packages.");
    return;
  }
  const selected = pins.filter((pin) => pin.module === "timer" || pin.module === "english-coach").map((pin) => ({ ...pin }));
  if (new Set(selected.map((pin) => pin.module)).size !== selected.length || selected.some((pin) => !isSemanticVersion(pin.version) || !isSha256(pin.sha256))) return;
  let store: ModuleStore | undefined;
  for (const pin of selected) {
    const artifactFile = join(directory, `${pin.module}-${pin.version}.jmod`);
    const artifact = await readArtifact(artifactFile, pin);
    if (!artifact.ok) {
      moduleFailure(ports, artifact.error.code);
      continue;
    }
    const manifest = artifact.value.content.manifest;
    const timer = pin.module === "timer";
    if (!checkEngineCompatibility(manifest).compatible || (timer
      ? manifest.capabilities.length !== 1 || manifest.capabilities[0]?.id !== "timer" || manifest.capabilities[0].kind !== "local"
      : manifest.capabilities.length !== 0)) {
      say(ports, "Starter package is unsupported. Use jarvis modules help to review it separately.");
      continue;
    }
    if (store === undefined) {
      const opened = await ModuleStore.open(storePath);
      if (!opened.ok) { moduleFailure(ports, opened.error.code); return; }
      store = opened.value;
    }
    const refreshed = await store.refresh();
    if (!refreshed.ok) { moduleFailure(ports, refreshed.error.code); return; }
    const current = store.list().find((entry) => entry.id === pin.module);
    if (current !== undefined) {
      if (current.version !== pin.version || current.sha256 !== pin.sha256 || current.status !== "active" ||
        timer && !current.capabilities.some((entry) => entry.capability.id === "timer" && entry.approved)) {
        say(ports, `${timer ? "Timer" : "English Coach"} is already installed. Setup leaves it unchanged. Quit and use jarvis modules status ${pin.module}, then jarvis modules help to review enablement, capabilities or a pinned update.`);
      }
      continue;
    }
    const root = await lstat(storePath).catch(() => undefined);
    if (root === undefined || !root.isDirectory() || root.isSymbolicLink()) return;
    const review = `Set up ${timer ? "Timer" : "English Coach"}?\n${identity(pin)}\nInstall this exact local package and enable its skills.${timer
      ? "\nApprove only capability: timer [local]. It exposes the local countdown tool. Every later Timer job still needs its own owner review and runtime permission."
      : "\nNo capabilities are requested. Coach practice still needs its separate session review."}\nNo provider, microphone, speaker, network or paid permission is granted. Nothing runs now.\nA digest identifies bytes, not publisher trust.\nPress Enter to skip this module.`;
    if (!(await confirmChange(ports, review))) {
      say(ports, "Skipped. No starter module change was requested.");
      continue;
    }
    const currentStore = store;
    let expected: InstalledModule | undefined;
    const stillCurrent = async (): Promise<boolean> => {
      if (!trustedTerminal(ports)) return false;
      const directoryNow = await lstat(storePath).catch(() => undefined);
      if (directoryNow?.dev !== root.dev || directoryNow.ino !== root.ino || !directoryNow.isDirectory() || directoryNow.isSymbolicLink()) return false;
      const checked = await readArtifact(artifactFile, pin);
      if (!checked.ok) return false;
      const fresh = await currentStore.refresh();
      return fresh.ok && trustedTerminal(ports) && JSON.stringify(currentStore.list().find((entry) => entry.id === pin.module)) === JSON.stringify(expected);
    };
    if (!(await stillCurrent())) { stopped(ports, pin); continue; }
    const installed = await store.install({ ...pin, artifactFile, source: { kind: "local" } });
    if (!installed.ok) { moduleFailure(ports, installed.error.code); stopped(ports, pin); continue; }
    expected = installed.value;
    if (!(await stillCurrent())) { stopped(ports, pin); continue; }
    const enabled = await store.enable(pin.module);
    if (!enabled.ok) { moduleFailure(ports, enabled.error.code); stopped(ports, pin); continue; }
    expected = enabled.value;
    if (timer) {
      if (!(await stillCurrent())) { stopped(ports, pin); continue; }
      const approved = await store.approve(pin.module, "timer", pin.sha256);
      if (!approved.ok) { moduleFailure(ports, approved.error.code); stopped(ports, pin); continue; }
    }
    say(ports, `${timer ? "Timer" : "English Coach"} configured. No module was launched and no provider permission was granted.`);
  }
}

function safePath(value: string): boolean {
  return value.length <= 4096 && isAbsolute(value) && normalize(value) === value && !hasControlCharacters(value);
}

function stopped(ports: CliPorts, pin: ArtifactPin): void {
  say(ports, `Setup stopped for ${pin.module}. Earlier configuration steps may have completed. Quit and use jarvis modules status ${pin.module}, then jarvis modules help. No automatic retry or rollback was requested.`);
}
