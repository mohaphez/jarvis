import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";

import { type ArtifactPin, type InstalledModule, ModuleStore, packModule, readArtifact } from "@jarvis/modules";
import { checkEngineCompatibility, hasControlCharacters, isSemanticVersion } from "@jarvis/sdk";

import { PREVIOUS_TIMER } from "../timer/source.js";
import type { CliPorts } from "../ports.js";
import { confirmChange, trustedTerminal } from "./actions.js";
import { isSha256 } from "./input.js";
import { copyTimerVerification } from "./verification.js";
import { identity, moduleFailure, say } from "./view.js";

interface StarterSpec {
  readonly label: string;
  readonly capability: string | null;
  readonly optional: boolean;
  /** Whether this reviewed starter's declared local capability is approved by the same choice. */
  readonly approveCapability: boolean;
  readonly review: string;
  /** Previously approved active versions eligible for one reviewed in-place upgrade. */
  readonly upgradeFrom?: readonly { readonly version: string; readonly sha256: string }[];
}

const STARTER_SPECS: ReadonlyMap<string, StarterSpec> = new Map(Object.entries({
  timer: {
    label: "Timer",
    capability: "timer",
    optional: false,
    approveCapability: true,
    review: "Install and enable Timer. Approve only timer [local]. By default, hands-free voice can start countdowns with alerts even if desktop checks fail.",
    upgradeFrom: [PREVIOUS_TIMER],
  },
  "english-coach": {
    label: "English Coach",
    capability: null,
    optional: false,
    approveCapability: false,
    review: "Install and enable English Coach. No capabilities requested. Hands-free runs allow spoken lesson requests.",
  },
  "text-stats": {
    label: "Text Stats",
    capability: "text-stats",
    optional: true,
    approveCapability: false,
    review: "Install and enable Text Stats. It requests only one local capability, text-stats [local], for counting words and characters from one bounded piece of text in the local sandbox. No network, account or device access is requested; its private owner-only module work directory is used only for bounded idempotency receipts. This setup does not approve that capability automatically. After setup, quit and use jarvis modules status text-stats to review and approve it deliberately; hands-free and typed use remain unavailable until then.",
  },
} satisfies Record<string, StarterSpec>));

export async function offerStarterModules(ports: CliPorts, storePath: string, profilePath: string, directory: string, pins: readonly ArtifactPin[]): Promise<void> {
  if (!trustedTerminal(ports) || !safePath(directory) || !safePath(storePath) || pins.length > 32) return;
  const sidecar = await lstat(directory).catch(() => undefined);
  if (sidecar === undefined) return;
  if (!sidecar.isDirectory() || sidecar.isSymbolicLink()) {
    say(ports, "Starter modules unavailable. Use jarvis modules help to review local packages.");
    return;
  }
  const selected: { readonly pin: ArtifactPin; readonly spec: StarterSpec }[] = [];
  for (const pin of pins) {
    const spec = STARTER_SPECS.get(pin.module);
    if (spec !== undefined) selected.push({ pin: { ...pin }, spec });
  }
  if (new Set(selected.map((entry) => entry.pin.module)).size !== selected.length ||
      selected.some((entry) => !isSemanticVersion(entry.pin.version) || !isSha256(entry.pin.sha256))) return;
  let store: ModuleStore | undefined;
  for (const { pin, spec } of selected) {
    const artifactFile = join(directory, `${pin.module}-${pin.version}.jmod`);
    const staged = await lstat(artifactFile).catch(() => undefined);
    // Optional new starters stay quiet when an older Timer+Coach-only sidecar directory lacks them.
    if (staged === undefined && spec.optional) continue;
    const artifact = await readArtifact(artifactFile, pin);
    if (!artifact.ok) {
      moduleFailure(ports, artifact.error.code);
      continue;
    }
    const manifest = artifact.value.content.manifest;
    const expectedCapability = spec.capability;
    if (!checkEngineCompatibility(manifest).compatible ||
        (expectedCapability !== null
          ? manifest.capabilities.length !== 1 || manifest.capabilities[0]?.id !== expectedCapability || manifest.capabilities[0].kind !== "local"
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
      const capabilityApproved = expectedCapability === null ||
        current.capabilities.some((entry) => entry.capability.id === expectedCapability && entry.capability.kind === "local" && entry.approved);
      const upgradeSource = spec.upgradeFrom?.find((old) => old.version === current.version && old.sha256 === current.sha256);
      if (upgradeSource !== undefined && current.status === "active" && current.enabled && capabilityApproved &&
          expectedCapability !== null && current.version !== pin.version && current.sha256 !== pin.sha256) {
        await offerTimerUpgrade(ports, store, current, upgradeSource, { pin, spec, expectedCapability, storePath, profilePath, artifactFile });
      } else if (pin.module !== "text-stats" && pin.module !== "english-coach" &&
          (current.version !== pin.version || current.sha256 !== pin.sha256 || current.status !== "active" ||
            !current.enabled || (spec.approveCapability && !capabilityApproved))) {
        say(ports, `${spec.label} is already installed. Setup leaves it unchanged. Quit and use jarvis modules status ${pin.module}, then jarvis modules help to review enablement, capabilities or a pinned update.`);
      }
      continue;
    }
    const root = await lstat(storePath).catch(() => undefined);
    if (root === undefined || !root.isDirectory() || root.isSymbolicLink()) return;
    const review = `Set up ${spec.label}?\n${identity(pin)}\n${spec.review}\nOnly accept a package you trust. Press Enter to skip.`;
    if (!(await confirmChange(ports, review))) {
      if (ports.stdin().closed) return;
      say(ports, "Skipped.");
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
    if (spec.approveCapability && expectedCapability !== null) {
      if (!(await stillCurrent())) { stopped(ports, pin); continue; }
      const approved = await store.approve(pin.module, expectedCapability, pin.sha256);
      if (!approved.ok) { moduleFailure(ports, approved.error.code); stopped(ports, pin); continue; }
    }
    say(ports, expectedCapability === null || spec.approveCapability
      ? `${spec.label} configured.`
      : `${spec.label} installed and enabled. Its local capability was not approved automatically; review and approve it deliberately with jarvis modules.`);
  }
}

async function offerTimerUpgrade(
  ports: CliPorts,
  store: ModuleStore,
  current: InstalledModule,
  oldPin: { readonly version: string; readonly sha256: string },
  context: {
    readonly pin: ArtifactPin;
    readonly spec: StarterSpec;
    readonly expectedCapability: string;
    readonly storePath: string;
    readonly profilePath: string;
    readonly artifactFile: string;
  },
): Promise<void> {
  const { pin, spec, expectedCapability, storePath, profilePath, artifactFile } = context;
  const active = store.snapshot().modules.find((entry) => entry.id === current.id);
  const review = `Upgrade ${spec.label} to ${pin.version}?\n` +
    `Current ${oldPin.version} SHA-256 ${oldPin.sha256}\nNew ${pin.version} SHA-256 ${pin.sha256}\n` +
    "Enable named timers and local alarms. Approve only timer [local] for this version. " +
    "Timer names and events stay in private module storage. Keep verification settings and a rollback copy. " +
    "Skipping leaves Timer unavailable in this version of Jarvis.";
  if (!(await confirmChange(ports, review))) {
    if (ports.stdin().closed) return;
    say(ports, "Timer upgrade skipped. Timer is off for this run. Restart Jarvis to review the update.");
    return;
  }
  const unchanged = async (): Promise<boolean> => {
    if (!trustedTerminal(ports) || !(await store.refresh()).ok) return false;
    const installed = store.list().find((entry) => entry.id === pin.module);
    return trustedTerminal(ports) && JSON.stringify(installed) === JSON.stringify(current);
  };
  if (active === undefined || !await unchanged()) {
    say(ports, "Timer changed while the upgrade question was open. Nothing was changed; review again.");
    return;
  }
  const rollbackDirectory = join(storePath, "..", "module-rollback");
  const rollbackFile = join(rollbackDirectory, `${pin.module}-${oldPin.version}.jmod`);
  try {
    await mkdir(rollbackDirectory, { mode: 0o700, recursive: true });
    const info = await lstat(rollbackDirectory);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error("unsafe rollback directory");
    const existing = await lstat(rollbackFile).catch(() => undefined);
    if (existing === undefined) {
      const packed = await packModule(active.moduleDirectory, rollbackFile);
      if (!packed.ok || packed.value.sha256 !== oldPin.sha256) throw new Error("rollback pack failed");
    } else {
      const checked = await readArtifact(rollbackFile, { module: pin.module, version: oldPin.version, sha256: oldPin.sha256 });
      if (!checked.ok) throw new Error("rollback artifact mismatch");
    }
  } catch {
    say(ports, "Timer rollback artifact could not be retained safely. Setup leaves Timer unchanged; nothing was upgraded.");
    return;
  }
  // Do not approve new bytes with a weaker default if preserving the owner's rule fails.
  if (!await unchanged() || !await copyTimerVerification(profilePath, oldPin.sha256) || !await unchanged()) {
    say(ports, "Timer settings could not be preserved safely. The existing installation was left unchanged.");
    return;
  }
  const updated = await store.update({ ...pin, artifactFile, source: { kind: "local" } });
  if (!updated.ok) { moduleFailure(ports, updated.error.code); stopped(ports, pin); return; }
  const enabled = await store.enable(pin.module);
  if (!enabled.ok) { moduleFailure(ports, enabled.error.code); stopped(ports, pin); return; }
  const approved = await store.approve(pin.module, expectedCapability, pin.sha256);
  if (!approved.ok) { moduleFailure(ports, approved.error.code); stopped(ports, pin); return; }
  say(ports, `Timer upgraded to ${pin.version} and approved for timer [local]. Local rollback artifact: ${rollbackFile}`);
}

function safePath(value: string): boolean {
  return value.length <= 4096 && isAbsolute(value) && normalize(value) === value && !hasControlCharacters(value);
}

function stopped(ports: CliPorts, pin: ArtifactPin): void {
  say(ports, `Setup stopped for ${pin.module}. Earlier configuration steps may have completed. Quit and use jarvis modules status ${pin.module}, then jarvis modules help. No automatic retry or rollback was requested.`);
}
